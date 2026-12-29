import { AuthError } from "../auth/identity";
import { assertSpaceWrite } from "../auth/spaces";
import { formatDateInTimeZone, isValidCalendarDate } from "../platform/clock";
import type { LedgerDb } from "../platform/sqlite";
import { assertKeys, optionalText, readEnum, readText } from "./bill-model";
import { resolveActiveSpace, type ActorContext } from "./dictionaries";
import { recordIncome } from "./incomes";
import { safeSignedMinorUnits } from "./purchase-amounts";

const statuses = ["active", "idle", "sold", "scrapped", "returned"] as const;
const actions = ["list", "get", "create", "update", "dispose"] as const;
const text = { type: "string" };
const nullable = { type: ["string", "null"] };
export const fixedAssetSchema = {
  type: "object",
  additionalProperties: false,
  required: ["action"],
  properties: {
    action: { type: "string", enum: actions },
    space_id: text,
    fixed_asset_id: text,
    name: text,
    category: nullable,
    notes: nullable,
    status: { type: "string", enum: statuses },
    original_cost_cents: { type: ["integer", "null"], minimum: 0 },
    purchased_on: text,
    warranty_until: nullable,
    disposed_on: text,
    disposal_proceeds_cents: { type: "integer", minimum: 0 },
    record_income: { type: "boolean" },
    destination_account_id: text,
    category_id: text,
  },
};

export function syncAssetRefundInTx(db: LedgerDb, space: string, item: string, now: string, date?: string) {
  const asset = db.get<{ id: string; purchased_on: string; status: string; allocated_order_cents: number }>(
    `SELECT a.id,a.purchased_on,a.status,i.allocated_order_cents FROM fixed_assets a
     JOIN order_items i ON i.space_id=a.space_id AND i.id=a.order_item_id
     WHERE a.space_id=? AND a.order_item_id=?`,
    space,
    item,
  );
  if (!asset) return;
  const sums = db.get<{ principal: number; amount: number; latest: string }>(
    `SELECT coalesce(sum(principal_base_cents),0) principal, coalesce(sum(amount_cents),0) amount,
     max(refunded_on) latest FROM refunds WHERE space_id=? AND order_item_id=? AND reconcile_status!='draft_import'`,
    space,
    item,
  )!;
  const returned =
    ["active", "idle"].includes(asset.status) && sums.amount > 0 && sums.amount === asset.allocated_order_cents;
  const disposed = returned ? (date ?? sums.latest) : null;
  if (disposed && disposed < asset.purchased_on) throw new AuthError(400, "invalid_disposed_on");
  db.run(
    `UPDATE fixed_assets SET refunded_cents=?, status=CASE WHEN ? THEN 'returned' ELSE status END,
    disposed_on=coalesce(?,disposed_on),updated_at=? WHERE space_id=? AND id=?`,
    sums.principal,
    Number(returned),
    disposed,
    now,
    space,
    asset.id,
  );
}

export function registerAssetInTx(db: LedgerDb, space: string, item: string, now: string) {
  const result = db.run(
    `INSERT INTO fixed_assets(id,space_id,order_item_id,name,original_cost_cents,purchased_on,created_at,updated_at)
    SELECT ?,i.space_id,i.id,i.title,i.allocated_base_cents,p.paid_on,?,? FROM order_items i
    JOIN orders o ON o.space_id=i.space_id AND o.id=i.order_id
    JOIN payments p ON p.space_id=o.space_id AND p.id=o.payment_id
    WHERE i.space_id=? AND i.id=? AND i.accounting_type='asset_purchase' AND i.reconcile_status!='draft_import'
    ON CONFLICT(space_id,order_item_id) DO NOTHING`,
    crypto.randomUUID(),
    now,
    now,
    space,
    item,
  );
  if (result.changes) syncAssetRefundInTx(db, space, item, now);
}

interface AssetRow {
  id: string;
  space_id: string;
  name: string;
  status: (typeof statuses)[number];
  category: string | null;
  notes: string | null;
  order_item_id: string | null;
  order_id: string | null;
  merchant_name: string | null;
  original_cost_cents: number | null;
  refunded_cents: number;
  purchased_on: string;
  warranty_until: string | null;
  disposed_on: string | null;
  disposal_proceeds_cents: number;
  disposal_income_id: string | null;
}

function date(value: unknown, field: string) {
  if (typeof value !== "string" || !isValidCalendarDate(value)) throw new AuthError(400, "invalid_" + field);
  return value;
}
function cents(value: unknown) {
  if (typeof value !== "number" || !Number.isSafeInteger(value) || value < 0)
    throw new AuthError(400, "invalid_amount");
  return value;
}
function days(from: string, to: string) {
  return (Date.parse(to) - Date.parse(from)) / 86400000;
}

function describe(row: AssetRow, today: string) {
  const holding_days = Math.max(1, days(row.purchased_on, row.disposed_on ?? today) + 1);
  const net = row.original_cost_cents === null ? null : Math.max(0, row.original_cost_cents - row.refunded_cents);
  const remaining = row.warranty_until ? days(today, row.warranty_until) : null;
  const cost = net === null ? null : BigInt(net) - BigInt(row.disposal_proceeds_cents);
  const divisor = BigInt(holding_days);
  // Round once to the nearest cent, including profitable sales.
  const daily =
    cost === null ? null : safeSignedMinorUnits((cost + (cost < 0n ? -1n : 1n) * (divisor / 2n)) / divisor);
  return {
    ...row,
    holding_days,
    net_cost_cents: net,
    daily_cost_cents: daily,
    warranty_days_remaining: remaining,
    warranty_status:
      remaining === null ? "unknown" : remaining < 0 ? "expired" : remaining <= 30 ? "expiring" : "covered",
  };
}
export type FixedAsset = ReturnType<typeof describe>;

export function manageFixedAsset(ctx: ActorContext, input: Record<string, unknown>) {
  const { db, clock, userId } = ctx;
  const space = resolveActiveSpace(db, userId, input.space_id);
  const today = formatDateInTimeZone(clock.now(), space.timezone);
  const action = readEnum(input.action, actions, "action");
  const keys = (...fields: string[]) => assertKeys(input, ["space_id", "action", ...fields]);
  const select = `SELECT a.*,i.order_id,o.merchant_name FROM fixed_assets a
    LEFT JOIN order_items i ON i.space_id=a.space_id AND i.id=a.order_item_id
    LEFT JOIN orders o ON o.space_id=i.space_id AND o.id=i.order_id WHERE a.space_id=?`;
  if (action === "list") {
    keys("status");
    const status = input.status === undefined ? null : readEnum(input.status, statuses, "status");
    const all = db
      .all<AssetRow>(select + " ORDER BY a.created_at DESC,a.id", space.id)
      .map((row) => describe(row, today));
    const held = all.filter((a) => !a.disposed_on);
    const active = held.filter((a) => a.status === "active");
    const sum = (rows: FixedAsset[], field: "net_cost_cents" | "daily_cost_cents") =>
      rows.length && rows.every((a) => a[field] === null)
        ? null
        : safeSignedMinorUnits(rows.reduce((n, a) => n + BigInt(a[field] ?? 0), 0n));
    return {
      space_id: space.id,
      today,
      assets: all.filter((a) => !status || a.status === status),
      summary: {
        active_count: active.length,
        net_cost_cents: sum(held, "net_cost_cents"),
        daily_cost_cents: sum(active, "daily_cost_cents"),
        unknown_count: held.filter((a) => a.net_cost_cents === null).length,
        expiring_count: held.filter((a) => a.warranty_status === "expiring").length,
      },
    };
  }
  const id = action === "create" ? crypto.randomUUID() : readText(input.fixed_asset_id, "fixed_asset_id");
  function get() {
    const row = db.get<AssetRow>(select + " AND a.id=?", space.id, id);
    if (!row) throw new AuthError(404, "fixed_asset_not_found");
    return describe(row, today);
  }
  if (action === "get") {
    keys("fixed_asset_id");
    return { asset: get() };
  }
  return db.tx(() => {
    ctx.assertCredential();
    assertSpaceWrite(db, space.id, userId);
    const now = clock.nowIso();
    if (action === "dispose") {
      keys(
        "fixed_asset_id",
        "status",
        "disposed_on",
        "disposal_proceeds_cents",
        "record_income",
        "destination_account_id",
        "category_id",
      );
      const asset = get();
      if (asset.disposed_on) throw new AuthError(409, "asset_already_disposed");
      const status = readEnum(input.status, ["sold", "scrapped", "returned"] as const, "status");
      const disposed = date(input.disposed_on, "disposed_on");
      if (disposed < asset.purchased_on) throw new AuthError(400, "invalid_disposed_on");
      if (input.record_income !== undefined && typeof input.record_income !== "boolean")
        throw new AuthError(400, "invalid_arguments");
      if (status !== "sold" && (input.disposal_proceeds_cents !== undefined || input.record_income))
        throw new AuthError(400, "invalid_arguments");
      const proceeds = input.disposal_proceeds_cents === undefined ? 0 : cents(input.disposal_proceeds_cents);
      let income: string | null = null;
      if (input.record_income) {
        if (!proceeds) throw new AuthError(400, "invalid_amount");
        const category =
          input.category_id ??
          db.value<string>(
            `SELECT id FROM categories WHERE space_id=? AND direction='income' AND is_archived=0
           AND name IN ('二手出售','闲置变现') ORDER BY level DESC,id LIMIT 1`,
            "id",
            space.id,
          );
        if (!category) throw new AuthError(400, "asset_sale_category_required");
        const destination = readText(input.destination_account_id, "destination_account_id");
        if (!db.get("SELECT 1 FROM accounts WHERE space_id=? AND id=? AND currency=?", space.id, destination, space.base_currency)) {
          throw new AuthError(400, "invalid_funding_account_id");
        }
        income = recordIncome(ctx, {
          space_id: space.id,
          idempotency_key: crypto.randomUUID(),
          category_id: category,
          destination_account_id: destination,
          income_type: "asset_sale_proceeds",
          title: asset.name,
          counterparty_name: "闲置变现",
          amount_cents: proceeds,
          received_on: disposed,
        }).income.id;
      }
      db.run(
        `UPDATE fixed_assets SET status=?,disposed_on=?,disposal_proceeds_cents=?,disposal_income_id=?,updated_at=?
        WHERE space_id=? AND id=?`,
        status,
        disposed,
        proceeds,
        income,
        now,
        space.id,
        id,
      );
    } else {
      keys(
        "name",
        "category",
        "notes",
        "warranty_until",
        "status",
        ...(action === "create" ? ["original_cost_cents", "purchased_on"] : ["fixed_asset_id"]),
      );
      const old = action === "update" ? get() : null;
      const name = old && input.name === undefined ? old.name : readText(input.name, "name", 200);
      const category =
        input.category === undefined ? (old?.category ?? null) : optionalText(input.category, "category");
      const notes = input.notes === undefined ? (old?.notes ?? null) : optionalText(input.notes, "notes", 500);
      const warranty =
        input.warranty_until === undefined
          ? (old?.warranty_until ?? null)
          : input.warranty_until === null
            ? null
            : date(input.warranty_until, "warranty_until");
      if (old?.disposed_on && input.status !== undefined) throw new AuthError(409, "asset_already_disposed");
      const status =
        input.status === undefined
          ? (old?.status ?? "active")
          : readEnum(input.status, ["active", "idle"] as const, "status");
      if (old) {
        db.run(
          "UPDATE fixed_assets SET name=?,category=?,notes=?,warranty_until=?,status=?,updated_at=? WHERE space_id=? AND id=?",
          name,
          category,
          notes,
          warranty,
          status,
          now,
          space.id,
          id,
        );
      } else {
        const cost = input.original_cost_cents === null ? null : cents(input.original_cost_cents);
        db.run(
          `INSERT INTO fixed_assets(id,space_id,name,category,notes,warranty_until,status,original_cost_cents,purchased_on,created_at,updated_at)
          VALUES(?,?,?,?,?,?,?,?,?,?,?)`,
          id,
          space.id,
          name,
          category,
          notes,
          warranty,
          status,
          cost,
          date(input.purchased_on, "purchased_on"),
          now,
          now,
        );
        if (cost !== null)
          db.run(
            "UPDATE spaces SET base_currency_locked=1,updated_at=? WHERE id=? AND base_currency_locked=0",
            now,
            space.id,
          );
      }
    }
    return { asset: get() };
  });
}
