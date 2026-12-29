import { AuthError } from "../auth/identity";
import { assertSpaceWrite } from "../auth/spaces";
import { formatDateInTimeZone, isValidCalendarDate } from "../platform/clock";
import type { LedgerDb } from "../platform/sqlite";
import { assertKeys, optionalText, readEnum, readText } from "./bill-model";
import { resolveActiveSpace, type ActorContext } from "./dictionaries";
import { executeIdempotentCommand, parseIdempotencyKey } from "./idempotency";

const actions = [
  "list",
  "get",
  "create",
  "claim",
  "restock",
  "open",
  "finish",
  "archive",
  "restore",
  "calibrate",
] as const;
const text = { type: "string" };
const count = { type: "integer", minimum: 0 };
export const consumableSchema = {
  type: "object",
  additionalProperties: false,
  required: ["action"],
  properties: {
    action: { type: "string", enum: actions },
    space_id: text,
    consumable_id: text,
    order_item_id: text,
    order_item_ids: { type: "array", items: text },
    idempotency_key: text,
    new_consumable_name: text,
    name: text,
    category: text,
    unit_label: text,
    notes: text,
    unopened_stock: count,
    low_stock_threshold: count,
    quantity: count,
    occurred_on: text,
    status: { type: "string", enum: ["active", "low", "archived", "all"] },
  },
};
type Input = Record<string, unknown>;
type Event =
  "purchase" | "return" | "shortfall" | "open" | "finish" | "restock" | "archive" | "restore" | "calibrate";
interface Log {
  id: number;
  event: Event;
  occurred_on: string;
  stock_delta: number;
  order_item_id: string | null;
}
interface Row {
  id: string;
  space_id: string;
  name: string;
  category: string | null;
  unit_label: string | null;
  notes: string | null;
  unopened_stock: number;
  low_stock_threshold: number;
  status: "active" | "archived";
  opened_on: string | null;
  last_finished_on: string | null;
  average_days: number | null;
  needs_calibration: number;
}
const select = `SELECT c.*, h.last_finished_on,h.average_days,
 coalesce(h.shortfall,0)>coalesce(h.calibration,0) needs_calibration
 FROM consumables c LEFT JOIN (
 SELECT consumable_id, max(CASE WHEN event='finish' THEN occurred_on END) last_finished_on,
 round(avg(CASE WHEN event='finish' THEN max(1,julianday(occurred_on)-julianday(opened_on)) END)) average_days,
 max(CASE WHEN event='shortfall' THEN id END) shortfall,
 max(CASE WHEN event='calibrate' THEN id END) calibration
 FROM consumable_logs WHERE space_id=? GROUP BY consumable_id
 ) h ON h.consumable_id=c.id WHERE c.space_id=?`;
const day = 86400000;
function describe(row: Row, today: string) {
  const end = row.opened_on && row.average_days ? Date.parse(row.opened_on) + row.average_days * day : null;
  return {
    ...row,
    low_stock: row.status === "active" && row.unopened_stock <= row.low_stock_threshold,
    needs_calibration: !!row.needs_calibration,
    expected_finish_on: end === null ? null : new Date(end).toISOString().split("T")[0]!,
    remaining_days: end === null ? null : (end - Date.parse(today)) / day,
  };
}
export type Consumable = ReturnType<typeof describe>;
function integer(value: unknown, min = 0) {
  if (typeof value !== "number" || !Number.isSafeInteger(value) || value < min)
    throw new AuthError(400, "invalid_stock");
  return value;
}
function create(db: LedgerDb, space: string, input: Input, now: string) {
  const id = crypto.randomUUID();
  db.run(
    `INSERT INTO consumables(id,space_id,name,category,unit_label,notes,low_stock_threshold,created_at,updated_at)
     VALUES(?,?,?,?,?,?,?,?,?)`,
    id,
    space,
    readText(input.name, "name", 200),
    optionalText(input.category, "category"),
    optionalText(input.unit_label, "unit_label"),
    optionalText(input.notes, "notes", 500),
    integer(input.low_stock_threshold ?? 1),
    now,
    now,
  );
  return id;
}
function append(
  db: LedgerDb,
  space: string,
  id: string,
  event: Event,
  date: string,
  delta: number,
  now: string,
  item: string | null = null,
  opened: string | null = null,
) {
  const result = db.run(
    `UPDATE consumables SET unopened_stock=unopened_stock+?,updated_at=?,
     opened_on=CASE ? WHEN 'open' THEN ? WHEN 'finish' THEN NULL ELSE opened_on END,
     status=CASE ? WHEN 'archive' THEN 'archived' WHEN 'restore' THEN 'active' ELSE status END
     WHERE space_id=? AND id=? AND unopened_stock+? BETWEEN 0 AND 9007199254740991`,
    delta,
    now,
    event,
    date,
    event,
    space,
    id,
    delta,
  );
  if (!result.changes) throw new AuthError(409, "invalid_stock");
  db.run(
    `INSERT INTO consumable_logs(space_id,consumable_id,event,occurred_on,stock_delta,created_at,order_item_id,opened_on)
     VALUES(?,?,?,?,?,?,?,?)`,
    space,
    id,
    event,
    date,
    delta,
    now,
    item,
    opened,
  );
}

export function syncConsumableRefundInTx(db: LedgerDb, space: string, item: string, now: string) {
  const row = db.get<{
    consumable_id: string;
    stock_delta: number;
    unopened_stock: number;
    refunded_on: string;
  }>(
    `
     SELECT l.consumable_id,l.stock_delta,c.unopened_stock,max(r.refunded_on) refunded_on
     FROM consumable_logs l JOIN consumables c ON c.space_id=l.space_id AND c.id=l.consumable_id
     JOIN order_items i ON i.space_id=l.space_id AND i.id=l.order_item_id
     JOIN refunds r ON r.space_id=i.space_id AND r.order_item_id=i.id AND r.reconcile_status!='draft_import'
     WHERE l.space_id=? AND l.order_item_id=? AND l.event='purchase'
     AND NOT EXISTS (SELECT 1 FROM consumable_logs x WHERE x.space_id=l.space_id AND x.order_item_id=l.order_item_id AND x.event IN ('return','shortfall'))
     GROUP BY l.id HAVING sum(r.amount_cents)=i.allocated_order_cents AND sum(r.amount_cents)>0`,
    space,
    item,
  );
  if (!row) return;
  const enough = row.unopened_stock >= row.stock_delta;
  append(
    db,
    space,
    row.consumable_id,
    enough ? "return" : "shortfall",
    row.refunded_on,
    enough ? -row.stock_delta : 0,
    now,
    item,
  );
}

const pending = `SELECT i.id order_item_id,i.title,i.quantity,p.paid_on,o.merchant_name FROM order_items i
 JOIN orders o ON o.space_id=i.space_id AND o.id=i.order_id
 JOIN payments p ON p.space_id=o.space_id AND p.id=o.payment_id
 WHERE i.space_id=? AND i.accounting_type='consumable_purchase' AND i.reconcile_status!='draft_import'
 AND NOT EXISTS (SELECT 1 FROM consumable_logs l WHERE l.space_id=i.space_id AND l.order_item_id=i.id AND l.event='purchase')`;
interface Purchase {
  order_item_id: string;
  title: string;
  quantity: number;
  paid_on: string;
  merchant_name: string;
}
export function claimInTx(db: LedgerDb, space: string, items: string[], input: Input, now: string) {
  if (
    !items.length ||
    new Set(items).size !== items.length ||
    (input.consumable_id === undefined) === (input.new_consumable_name === undefined)
  )
    throw new AuthError(400, "invalid_consumable_claim");
  const id =
    input.consumable_id === undefined
      ? create(db, space, { name: input.new_consumable_name }, now)
      : readText(input.consumable_id, "consumable_id");
  if (!db.get("SELECT 1 FROM consumables WHERE space_id=? AND id=? AND status='active'", space, id))
    throw new AuthError(404, "consumable_not_found");
  for (const item of items) {
    const line = db.get<Purchase>(pending + " AND i.id=?", space, item);
    if (!line) throw new AuthError(409, "consumable_purchase_unavailable");
    append(db, space, id, "purchase", line.paid_on, line.quantity, now, item);
    syncConsumableRefundInTx(db, space, item, now);
  }
  return id;
}

export function consumableCommand<T>(
  ctx: ActorContext,
  spaceId: string,
  input: Input,
  run: () => { resourceId: string; result: T },
) {
  const { db, clock, userId } = ctx;
  const { idempotency_key, space_id, ...canonicalPayload } = input;
  return executeIdempotentCommand({
    db,
    clock,
    spaceId,
    scope: "log_consumable_event",
    idempotencyKey: parseIdempotencyKey(idempotency_key),
    actorUserId: userId,
    credentialNamespace: ctx.credentialNamespace,
    canonicalPayload,
    verifyAccess() {
      ctx.assertCredential();
      assertSpaceWrite(db, spaceId, userId);
    },
    run,
  });
}

export function manageConsumable(ctx: ActorContext, input: Input) {
  const { db, clock, userId } = ctx;
  const space = resolveActiveSpace(db, userId, input.space_id);
  const today = formatDateInTimeZone(clock.now(), space.timezone);
  const action = readEnum(input.action, actions, "action");
  const keys = (...fields: string[]) => assertKeys(input, ["action", "space_id", ...fields]);
  function get(id: string) {
    const row = db.get<Row>(select + " AND c.id=?", space.id, space.id, id);
    if (!row) throw new AuthError(404, "consumable_not_found");
    return describe(row, today);
  }
  if (action === "list") {
    keys("status");
    const status = readEnum(
      input.status ?? "active",
      ["active", "low", "archived", "all"] as const,
      "status",
    );
    const all = db
      .all<Row>(select + " ORDER BY c.created_at DESC,c.id", space.id, space.id)
      .map((r) => describe(r, today));
    const active = all.filter((r) => r.status === "active");
    const unclaimed = db.all<Purchase>(pending + " ORDER BY p.paid_on DESC,i.id", space.id);
    return {
      today,
      space_id: space.id,
      consumables: all.filter(
        (r) => status === "all" || status === r.status || (status === "low" && r.low_stock),
      ),
      unclaimed,
      summary: {
        in_use: active.filter((r) => r.opened_on).length,
        due_soon: active.filter((r) => r.remaining_days !== null && r.remaining_days <= 7).length,
        low_stock: active.filter((r) => r.low_stock).length,
        unclaimed: unclaimed.length,
      },
    };
  }
  if (action === "get") {
    keys("consumable_id");
    const consumable = get(readText(input.consumable_id, "consumable_id"));
    return {
      consumable,
      logs: db.all<Log>(
        "SELECT * FROM consumable_logs WHERE space_id=? AND consumable_id=? ORDER BY id DESC",
        space.id,
        consumable.id,
      ),
    };
  }
  const command = consumableCommand(ctx, space.id, input, () => {
    const now = clock.nowIso();
    let id: string;
    if (action === "claim") {
      keys("idempotency_key", "order_item_id", "order_item_ids", "consumable_id", "new_consumable_name");
      const items = input.order_item_ids === undefined ? [input.order_item_id] : input.order_item_ids;
      if (
        !Array.isArray(items) ||
        items.length > 500 ||
        (input.order_item_ids !== undefined && input.order_item_id !== undefined)
      )
        throw new AuthError(400, "invalid_consumable_claim");
      id = claimInTx(
        db,
        space.id,
        items.map((i) => readText(i, "order_item_id")),
        input,
        now,
      );
    } else if (action === "create") {
      keys(
        "idempotency_key",
        "name",
        "unit_label",
        "category",
        "notes",
        "low_stock_threshold",
        "unopened_stock",
      );
      id = create(db, space.id, input, now);
      const stock = integer(input.unopened_stock ?? 0);
      if (stock) append(db, space.id, id, "restock", today, stock, now);
    } else {
      keys(
        "idempotency_key",
        "consumable_id",
        ...(action === "restock"
          ? ["quantity"]
          : action === "calibrate"
            ? ["unopened_stock"]
            : action === "open" || action === "finish"
              ? ["occurred_on"]
              : []),
      );
      id = readText(input.consumable_id, "consumable_id");
      const row = get(id);
      if ((row.status === "archived") !== (action === "restore"))
        throw new AuthError(409, "invalid_consumable_status");
      const date = input.occurred_on === undefined ? today : input.occurred_on;
      if (
        typeof date !== "string" ||
        !isValidCalendarDate(date) ||
        ((action === "open" || action === "finish") &&
          (date < (row.last_finished_on ?? "") || date < (row.opened_on ?? "")))
      ) {
        throw new AuthError(400, "invalid_consumable_date");
      }
      if (action === "open" && row.opened_on) throw new AuthError(409, "consumable_already_open");
      if (action === "open" && !row.unopened_stock) throw new AuthError(409, "consumable_out_of_stock");
      if (action === "finish" && !row.opened_on) throw new AuthError(409, "consumable_not_open");
      const delta =
        action === "open"
          ? -1
          : action === "restock"
            ? integer(input.quantity, 1)
            : action === "calibrate"
              ? integer(input.unopened_stock) - row.unopened_stock
              : 0;
      append(db, space.id, id, action, date, delta, now, null, action === "finish" ? row.opened_on : null);
    }
    const row = get(id);
    return {
      resourceId: id,
      result: {
        consumable_id: id,
        unopened_stock: row.unopened_stock,
        status: row.status,
        opened_on: row.opened_on,
      },
    };
  });
  return { ...command.result, idempotent_replay: command.replayed };
}
