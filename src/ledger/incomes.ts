import { AuthError, guardedBatch } from "../auth/identity";
import { spaceWriteGuard } from "../auth/spaces";
import { formatDateInTimeZone, isValidCalendarDate, normalizeUtcTimestamp } from "../platform/clock";
import { batchGuardStatement, OptimisticLockConflictError, runWithOptimisticLockRetry } from "../platform/d1";
import { assertKeys, checkBillReferences, hasBillModel, optionalText, readEnum, readText } from "./bill-model";
import { parseCurrency, resolveActiveSpace, type ActiveSpace, type ActorContext } from "./dictionaries";
import { executeIdempotentCommand, parseIdempotencyKey } from "./idempotency";
import { resolveReceiptFx } from "./purchase-amounts";

export const INCOME_TYPES = ["real_income", "asset_sale_proceeds", "shared_recovery", "investment_income"] as const;
type IncomeType = (typeof INCOME_TYPES)[number];
const TEXT = { type: "string" };
const NULLABLE_TEXT = { type: ["string", "null"] };
const INTEGER = { type: "integer" };

const incomeRecordProperties = {
  income_type: { type: "string", enum: INCOME_TYPES },
  idempotency_key: TEXT,
  category_id: TEXT,
  channel_account_id: NULLABLE_TEXT,
  destination_account_id: NULLABLE_TEXT,
  recipient_user_id: NULLABLE_TEXT,
  beneficiary_id: NULLABLE_TEXT,
  counterparty_name: TEXT,
  title: TEXT,
  linked_order_item_id: NULLABLE_TEXT,
  currency: TEXT,
  amount_cents: INTEGER,
  base_amount_cents: INTEGER,
  fx_rate_num: INTEGER,
  fx_rate_den: INTEGER,
  received_on: TEXT,
  received_at: TEXT,
  external_income_no: NULLABLE_TEXT,
  note: NULLABLE_TEXT,
  reconcile_note: NULLABLE_TEXT,
};

const incomeListProperties = {
  from_on: TEXT,
  to_on: TEXT,
  income_type: incomeRecordProperties.income_type,
  category_id: TEXT,
  channel_account_id: TEXT,
  destination_account_id: TEXT,
  beneficiary_id: TEXT,
  recipient_user_id: TEXT,
  exclude_needs_review: { type: "boolean" },
  limit: INTEGER,
  offset: INTEGER,
};

export const incomeInputSchema = {
  type: "object",
  properties: {
    ...incomeListProperties,
    ...incomeRecordProperties,
    action: { type: "string", enum: ["record", "list"] },
    space_id: TEXT,
  },
  required: ["action"],
  additionalProperties: false,
};

function readDate(value: unknown, field: string) {
  if (value === undefined) return null;
  if (typeof value !== "string" || !isValidCalendarDate(value)) throw new AuthError(400, `invalid_${field}`);
  return value;
}

function readReceivedAt(value: unknown, fallback: Date) {
  if (value === undefined) return normalizeUtcTimestamp(fallback);
  if (typeof value !== "string" || !/^\d{4}-\d\d-\d\dT\d\d:\d\d:\d\d(?:\.\d{1,3})?(?:Z|[+-]\d\d:\d\d)$/.test(value)
    || !isValidCalendarDate(value.slice(0, 10)) || Number(value.slice(11, 13)) > 23
    || !Number.isFinite(Date.parse(value))) throw new AuthError(400, "invalid_received_at");
  return normalizeUtcTimestamp(new Date(value));
}

type RecordedIncome = ReturnType<typeof resolveReceiptFx> & {
  id: string;
  income_type: IncomeType;
  category_id: string;
  channel_account_id: string | null;
  destination_account_id: string | null;
  recipient_user_id: string;
  beneficiary_id: string | null;
  linked_order_item_id: string | null;
  currency: string;
  received_at: string;
  received_on: string;
  reconcile_status: "reconciled" | "needs_review";
  version: number;
};

export async function recordIncome(ctx: ActorContext, input: Record<string, unknown>) {
  assertKeys(input, ["space_id", ...Object.keys(incomeRecordProperties)]);
  const { db, clock, userId } = ctx;
  const { space_id, idempotency_key, ...canonicalPayload } = input;
  const space = await resolveActiveSpace(db, userId, space_id);
  if (!await hasBillModel(db)) throw new AuthError(400, "incomes_unavailable");
  const key = parseIdempotencyKey(idempotency_key);
  try {
    const result = await executeIdempotentCommand<{ space_id: string; income: RecordedIncome }>({
      db, clock, spaceId: space.id, scope: "record_income", idempotencyKey: key,
      actorUserId: userId, credentialNamespace: ctx.credentialNamespace, canonicalPayload,
      async verifyAccess() { await resolveActiveSpace(db, userId, space.id); },
      async prepareCommit({ insertIdempotencyStatement, pruneExpiredIdempotencyStatement }) {
        const incomeType = readEnum(input.income_type, INCOME_TYPES, "income_type");
        const categoryId = readText(input.category_id, "category_id");
        const channelId = optionalText(input.channel_account_id, "channel_account_id");
        const fundingId = optionalText(input.destination_account_id, "destination_account_id");
        const beneficiaryId = optionalText(input.beneficiary_id, "beneficiary_id");
        const itemId = optionalText(input.linked_order_item_id, "linked_order_item_id");
        const recipientId = optionalText(input.recipient_user_id, "recipient_user_id") ?? userId;
        if (itemId && incomeType !== "shared_recovery") throw new AuthError(400, "invalid_linked_order_item_id");
        const referenceGuards = await checkBillReferences(db, space.id, {
          categoryId, direction: "income", channelId, fundingId, beneficiaryId, itemId,
        }, "active");
        if (!await db.prepare("SELECT 1 FROM space_members WHERE space_id = ? AND user_id = ?")
          .bind(space.id, recipientId).first()) throw new AuthError(400, "invalid_recipient_user_id");

        const now = clock.now();
        const nowIso = normalizeUtcTimestamp(now);
        const receivedAt = readReceivedAt(input.received_at, now);
        const id = crypto.randomUUID();
        const currency = parseCurrency(input.currency, space.base_currency);
        const fx = resolveReceiptFx(input, currency === space.base_currency);
        const income: RecordedIncome = {
          id,
          income_type: incomeType,
          category_id: categoryId,
          channel_account_id: channelId,
          destination_account_id: fundingId,
          recipient_user_id: recipientId,
          beneficiary_id: beneficiaryId,
          linked_order_item_id: itemId,
          currency,
          ...fx,
          received_at: receivedAt,
          received_on: readDate(input.received_on, "received_on") ?? formatDateInTimeZone(new Date(receivedAt), space.timezone),
          reconcile_status: fundingId ? "reconciled" : "needs_review",
          version: 1,
        };
        const result = { space_id: space.id, income };
        return {
          resourceId: id,
          result,
          guardFailure: new AuthError(409, "income_write_conflict"),
          statements: [
            ctx.credentialGuard(),
            spaceWriteGuard(db, space.id, userId),
            ...referenceGuards,
            batchGuardStatement(db, `EXISTS (SELECT 1 FROM spaces WHERE id = ? AND base_currency = ? AND timezone = ?)
              AND EXISTS (SELECT 1 FROM space_members WHERE space_id = ? AND user_id = ?)`,
            [space.id, space.base_currency, space.timezone, space.id, recipientId]),
            pruneExpiredIdempotencyStatement,
            insertIdempotencyStatement(id, result),
            db.prepare(`INSERT INTO incomes (space_id, ${Object.keys(income).join(", ")}, counterparty_name, title,
                       external_income_no, note, reconcile_note, idempotency_key, last_write_token, created_by_user_id, created_at, updated_at)
                       VALUES (?, ${Object.keys(income).map(() => "?").join(", ")}, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`)
              .bind(space.id, ...Object.values(income), readText(input.counterparty_name, "counterparty_name", 200),
                readText(input.title, "title", 200), optionalText(input.external_income_no, "external_income_no"),
                optionalText(input.note, "note", 500), optionalText(input.reconcile_note, "reconcile_note", 500),
                key, crypto.randomUUID(), userId, nowIso, nowIso),
            db.prepare("UPDATE spaces SET base_currency_locked = 1, updated_at = ? WHERE id = ? AND base_currency_locked = 0")
              .bind(nowIso, space.id),
          ],
        };
      },
    });
    return { ...result.result, idempotent_replay: result.replayed };
  } catch (error) {
    if (String(error).includes("uq_incomes_external_no")) throw new AuthError(409, "external_income_already_recorded");
    throw error;
  }
}

export interface IncomeRow {
  id: string;
  income_type: IncomeType;
  category_id: string;
  category_name: string;
  parent_category_id: string | null;
  parent_category_name: string | null;
  destination_account_id: string | null;
  beneficiary_id: string | null;
  base_amount_cents: number;
  reconcile_status: "reconciled" | "needs_review" | "draft_import";
  version: number;
}

export const INCOME_SELECT = `SELECT i.id, i.space_id, i.income_type, i.category_id, c.name AS category_name,
  c.parent_id AS parent_category_id, parent.name AS parent_category_name,
  i.channel_account_id, i.destination_account_id, i.recipient_user_id, i.beneficiary_id, i.counterparty_name,
  i.title, i.linked_order_item_id, i.currency, i.amount_cents, i.base_amount_cents, i.fx_rate_num, i.fx_rate_den,
  i.fx_source, i.received_at, i.received_on, i.external_income_no, i.reconcile_status, i.reconcile_note, i.note, i.version
  FROM incomes i JOIN categories c ON c.space_id = i.space_id AND c.id = i.category_id
  LEFT JOIN categories parent ON parent.space_id = c.space_id AND parent.id = c.parent_id`;

export function incomeWhere(space: ActiveSpace, input: Record<string, unknown>) {
  const terms = ["i.space_id = ?", "i.reconcile_status != 'draft_import'"];
  const bindings: unknown[] = [space.id];
  function where(term: string, value: unknown) {
    if (value === null) return;
    terms.push(term);
    bindings.push(value);
  }
  const from = readDate(input.from_on, "from_on");
  const to = readDate(input.to_on, "to_on");
  if (from && to && from > to) throw new AuthError(400, "invalid_date_range");
  where("i.received_on >= ?", from);
  where("i.received_on <= ?", to);
  for (const key of ["channel_account_id", "destination_account_id", "beneficiary_id", "recipient_user_id"] as const) {
    where(`i.${key} = ?`, optionalText(input[key], key));
  }
  const category = optionalText(input.category_id, "category_id");
  if (category) {
    terms.push("(i.category_id = ? OR c.parent_id = ?)");
    bindings.push(category, category);
  }
  if (input.income_type !== undefined) where("i.income_type = ?", readEnum(input.income_type, INCOME_TYPES, "income_type"));
  return { sql: terms.join(" AND "), bindings };
}

export function readPageInt(value: unknown, field: string, min: number, max: number, fallback: number) {
  if (value === undefined) return fallback;
  if (typeof value !== "number" || !Number.isSafeInteger(value) || value < min || value > max) {
    throw new AuthError(400, `invalid_${field}`);
  }
  return value;
}

export async function listIncomes(ctx: ActorContext, input: Record<string, unknown>) {
  assertKeys(input, ["space_id", ...Object.keys(incomeListProperties)]);
  const space = await resolveActiveSpace(ctx.db, ctx.userId, input.space_id);
  if (input.exclude_needs_review !== undefined && typeof input.exclude_needs_review !== "boolean") {
    throw new AuthError(400, "invalid_exclude_needs_review");
  }
  const limit = readPageInt(input.limit, "limit", 1, 200, 50);
  const offset = readPageInt(input.offset, "offset", 0, Number.MAX_SAFE_INTEGER, 0);
  const where = incomeWhere(space, input);
  const rows = await hasBillModel(ctx.db)
    ? (await ctx.db.prepare(`${INCOME_SELECT} WHERE ${where.sql}
         ${input.exclude_needs_review ? "AND i.reconcile_status = 'reconciled'" : ""}
         ORDER BY i.received_on DESC, i.id DESC LIMIT ? OFFSET ?`)
      .bind(...where.bindings, limit + 1, offset).all<IncomeRow>()).results
    : [];
  return { space_id: space.id, base_currency: space.base_currency, incomes: rows.slice(0, limit),
    limit, offset, has_more: rows.length > limit };
}

export async function completeIncomeAccount(
  ctx: ActorContext, requestSpace: unknown, input: Record<string, unknown>,
) {
  assertKeys(input, ["income_id", "destination_account_id", "category_id", "beneficiary_id", "reconcile_note", "expected_version"]);
  const id = readText(input.income_id, "income_id");
  const fundingId = readText(input.destination_account_id, "destination_account_id");
  const expectedVersion = readPageInt(input.expected_version, "expected_version", 1, Number.MAX_SAFE_INTEGER, 0);
  const { db, userId } = ctx;
  const space = await resolveActiveSpace(db, userId, requestSpace);
  if (!await hasBillModel(db)) throw new AuthError(404, "income_not_found");
  const conflict = new AuthError(409, "income_write_conflict");
  try {
    const { value } = await runWithOptimisticLockRetry(async ({ attemptToken }) => {
      const row = await db.prepare(`SELECT category_id, beneficiary_id, channel_account_id, linked_order_item_id,
        reconcile_note, reconcile_status, version FROM incomes WHERE space_id = ? AND id = ?`)
        .bind(space.id, id).first<Pick<IncomeRow, "category_id" | "beneficiary_id" | "reconcile_status" | "version"> & {
          channel_account_id: string | null;
          linked_order_item_id: string | null;
          reconcile_note: string | null;
        }>();
      if (!row) throw new AuthError(404, "income_not_found");
      if ((expectedVersion && row.version !== expectedVersion) || row.reconcile_status !== "needs_review") throw conflict;
      const categoryId = input.category_id === undefined ? row.category_id : readText(input.category_id, "category_id");
      const beneficiaryId = input.beneficiary_id === undefined ? row.beneficiary_id : optionalText(input.beneficiary_id, "beneficiary_id");
      const note = input.reconcile_note === undefined ? row.reconcile_note : optionalText(input.reconcile_note, "reconcile_note", 500);
      const referenceGuards = await checkBillReferences(db, space.id, {
        categoryId, direction: "income", beneficiaryId, fundingId, channelId: row.channel_account_id, itemId: row.linked_order_item_id,
      }, "active");
      const now = ctx.clock.nowIso();
      await guardedBatch(db, [
        ctx.credentialGuard(), spaceWriteGuard(db, space.id, userId),
        ...referenceGuards,
        db.prepare(`UPDATE incomes SET destination_account_id = ?, category_id = ?, beneficiary_id = ?, reconcile_note = ?,
          reconcile_status = 'reconciled', version = version + 1, last_write_token = ?, manually_edited_at = ?, updated_at = ?
          WHERE space_id = ? AND id = ? AND version = ? AND reconcile_status = 'needs_review'`)
          .bind(fundingId, categoryId, beneficiaryId, note, attemptToken, now, now, space.id, id, row.version),
        batchGuardStatement(db, "EXISTS (SELECT 1 FROM incomes WHERE space_id = ? AND id = ? AND last_write_token = ?)",
          [space.id, id, attemptToken]),
      ], conflict);
      return { action: "complete_income_account" as const, space_id: space.id,
        income: { id, destination_account_id: fundingId, category_id: categoryId, beneficiary_id: beneficiaryId,
          reconcile_status: "reconciled" as const, version: row.version + 1 } };
    }, { isConflictError: (error) => error === conflict });
    return value;
  } catch (error) {
    if (error instanceof OptimisticLockConflictError) throw conflict;
    throw error;
  }
}
