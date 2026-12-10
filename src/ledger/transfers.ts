import { AuthError } from "../auth/identity";
import { spaceWriteGuard } from "../auth/spaces";
import { isValidCalendarDate, type CalendarDate, type UtcTimestamp } from "../platform/clock";
import { batchGuardStatement } from "../platform/d1";
import {
  parseCurrency,
  resolveActiveSpace,
  type ActiveSpace,
  type ActorContext,
} from "./dictionaries";
import { executeIdempotentCommand, parseIdempotencyKey } from "./idempotency";

export const TRANSFER_TYPES = [
  "bank_transfer",
  "credit_repayment",
  "top_up",
  "withdrawal",
  "investment_purchase",
  "investment_redeem",
  "other",
] as const;
export type TransferType = (typeof TRANSFER_TYPES)[number];

export type FxSource = "same_currency" | "actual_settlement" | "manual_ratio";

export interface TransferRecord {
  readonly id: string;
  readonly space_id: string;
  readonly from_account_id: string;
  readonly to_account_id: string;
  readonly from_account_name?: string;
  readonly to_account_name?: string;
  readonly transfer_type: TransferType;
  readonly currency: string;
  readonly amount_cents: number;
  readonly base_amount_cents: number;
  readonly fx_rate_num: number | null;
  readonly fx_rate_den: number | null;
  readonly fx_source: FxSource;
  readonly transferred_on: CalendarDate;
  readonly idempotency_key: string;
  readonly import_batch_id: string | null;
  readonly note: string | null;
  readonly created_by_user_id: string;
  readonly created_at: UtcTimestamp;
  readonly updated_at: UtcTimestamp;
}

/**
 * Whitelisted stable business fields persisted in `idempotency_records.response_json`.
 * Explicitly excludes free-text fields (such as `note` or mutable account names) and
 * any short-lived capability URLs or tokens (architecture §4.2).
 */
export interface CachedTransferSummary {
  readonly id: string;
  readonly space_id: string;
  readonly from_account_id: string;
  readonly to_account_id: string;
  readonly transfer_type: TransferType;
  readonly currency: string;
  readonly amount_cents: number;
  readonly base_amount_cents: number;
  readonly fx_rate_num: number | null;
  readonly fx_rate_den: number | null;
  readonly fx_source: FxSource;
  readonly transferred_on: CalendarDate;
  readonly idempotency_key: string;
  readonly import_batch_id: string | null;
  readonly created_by_user_id: string;
  readonly created_at: UtcTimestamp;
  readonly updated_at: UtcTimestamp;
}

function toCachedTransferSummary(source: CachedTransferSummary): CachedTransferSummary {
  return {
    id: source.id,
    space_id: source.space_id,
    from_account_id: source.from_account_id,
    to_account_id: source.to_account_id,
    transfer_type: source.transfer_type,
    currency: source.currency,
    amount_cents: source.amount_cents,
    base_amount_cents: source.base_amount_cents,
    fx_rate_num: source.fx_rate_num,
    fx_rate_den: source.fx_rate_den,
    fx_source: source.fx_source,
    transferred_on: source.transferred_on,
    idempotency_key: source.idempotency_key,
    import_batch_id: source.import_batch_id,
    created_by_user_id: source.created_by_user_id,
    created_at: source.created_at,
    updated_at: source.updated_at,
  };
}

interface TransferRow {
  id: string;
  space_id: string;
  from_account_id: string;
  to_account_id: string;
  from_account_name: string;
  to_account_name: string;
  transfer_type: TransferType;
  currency: string;
  amount_cents: number;
  base_amount_cents: number;
  fx_rate_num: number | null;
  fx_rate_den: number | null;
  fx_source: FxSource;
  transferred_on: string;
  idempotency_key: string;
  import_batch_id: string | null;
  note: string | null;
  created_by_user_id: string;
  created_at: string;
  updated_at: string;
}

interface StoredTransferResult {
  readonly transfer: CachedTransferSummary;
}

function parsePositiveSafeInt(value: unknown, errorCode: string): number {
  if (
    typeof value !== "number" ||
    !Number.isSafeInteger(value) ||
    value < 1 ||
    value > Number.MAX_SAFE_INTEGER
  ) {
    throw new AuthError(400, errorCode);
  }
  return value;
}

function parseTransferType(value: unknown): TransferType {
  if (typeof value !== "string" || !(TRANSFER_TYPES as readonly string[]).includes(value)) {
    throw new AuthError(400, "invalid_transfer_type");
  }
  return value as TransferType;
}

function parseAccountId(value: unknown): string {
  if (typeof value !== "string" || !value.trim() || value.length > 128) {
    throw new AuthError(400, "invalid_account_id");
  }
  return value.trim();
}

function parseOptionalCalendarDate(value: unknown): CalendarDate | null {
  if (value === undefined || value === null || value === "") return null;
  if (typeof value !== "string" || !isValidCalendarDate(value)) {
    throw new AuthError(400, "invalid_calendar_date");
  }
  return value;
}

function parseOptionalNote(value: unknown): string | null {
  if (value === undefined || value === null) return null;
  if (typeof value !== "string") throw new AuthError(400, "invalid_note");
  const trimmed = value.trim();
  if (!trimmed) return null;
  if (trimmed.length > 500) throw new AuthError(400, "invalid_note");
  return trimmed;
}

/**
 * Exact BigInt half-up integer ratio conversion (architecture §1.1 & §4.3).
 * Never uses floating-point arithmetic; validates result fits in JS safe integer range.
 */
export function convertByIntegerRatio(amountCents: number, num: number, den: number): number {
  const product = BigInt(amountCents) * BigInt(num);
  const denBig = BigInt(den);
  const rounded = (product + denBig / 2n) / denBig;
  if (rounded < 1n || rounded > BigInt(Number.MAX_SAFE_INTEGER)) {
    throw new AuthError(400, "invalid_fx_conversion");
  }
  return Number(rounded);
}

interface ResolvedFx {
  readonly baseAmountCents: number;
  readonly fxRateNum: number | null;
  readonly fxRateDen: number | null;
  readonly fxSource: FxSource;
}

function resolveTransferFx(
  currency: string,
  baseCurrency: string,
  amountCents: number,
  input: Record<string, unknown>,
): ResolvedFx {
  const hasNum = input.fx_rate_num !== undefined && input.fx_rate_num !== null;
  const hasDen = input.fx_rate_den !== undefined && input.fx_rate_den !== null;
  if (hasNum !== hasDen) {
    throw new AuthError(400, "invalid_fx_conversion");
  }
  const hasBase = input.base_amount_cents !== undefined && input.base_amount_cents !== null;

  if (currency === baseCurrency) {
    if (hasNum || hasDen) {
      throw new AuthError(400, "invalid_fx_conversion");
    }
    if (hasBase) {
      const providedBase = parsePositiveSafeInt(input.base_amount_cents, "invalid_amount");
      if (providedBase !== amountCents) {
        throw new AuthError(400, "invalid_fx_conversion");
      }
    }
    return {
      baseAmountCents: amountCents,
      fxRateNum: null,
      fxRateDen: null,
      fxSource: "same_currency",
    };
  }

  if (hasNum && hasDen) {
    const num = parsePositiveSafeInt(input.fx_rate_num, "invalid_fx_conversion");
    const den = parsePositiveSafeInt(input.fx_rate_den, "invalid_fx_conversion");
    const computed = convertByIntegerRatio(amountCents, num, den);
    if (hasBase) {
      const providedBase = parsePositiveSafeInt(input.base_amount_cents, "invalid_amount");
      if (providedBase !== computed) {
        throw new AuthError(400, "invalid_fx_conversion");
      }
    }
    return {
      baseAmountCents: computed,
      fxRateNum: num,
      fxRateDen: den,
      fxSource: "manual_ratio",
    };
  }

  if (hasBase) {
    return {
      baseAmountCents: parsePositiveSafeInt(input.base_amount_cents, "invalid_amount"),
      fxRateNum: null,
      fxRateDen: null,
      fxSource: "actual_settlement",
    };
  }

  throw new AuthError(400, "invalid_fx_conversion");
}

export async function recordTransfer(
  ctx: ActorContext,
  requestedSpaceId: unknown,
  input: Record<string, unknown>,
): Promise<{ space: ActiveSpace; transfer: CachedTransferSummary; idempotent_replay: boolean }> {
  const space = await resolveActiveSpace(ctx.db, ctx.userId, requestedSpaceId);

  const idempotencyKey = parseIdempotencyKey(input.idempotency_key);
  const fromAccountId = parseAccountId(input.from_account_id);
  const toAccountId = parseAccountId(input.to_account_id);
  if (fromAccountId === toAccountId) {
    throw new AuthError(400, "same_transfer_account");
  }

  const transferType = parseTransferType(input.transfer_type);
  const amountCents = parsePositiveSafeInt(input.amount_cents, "invalid_amount");
  const currency = parseCurrency(input.currency, space.base_currency);
  const fx = resolveTransferFx(currency, space.base_currency, amountCents, input);
  const explicitTransferredOn = parseOptionalCalendarDate(input.transferred_on);
  const note = parseOptionalNote(input.note);

  const canonicalPayload = {
    from_account_id: fromAccountId,
    to_account_id: toAccountId,
    transfer_type: transferType,
    currency,
    amount_cents: amountCents,
    base_amount_cents: fx.baseAmountCents,
    fx_rate_num: fx.fxRateNum,
    fx_rate_den: fx.fxRateDen,
    fx_source: fx.fxSource,
    transferred_on: explicitTransferredOn,
    note,
  };

  const outcome = await executeIdempotentCommand<StoredTransferResult>({
    db: ctx.db,
    clock: ctx.clock,
    spaceId: space.id,
    scope: "record_transfer",
    idempotencyKey,
    actorUserId: ctx.userId,
    credentialNamespace: ctx.credentialNamespace,
    canonicalPayload,
    async verifyAccess() {
      await resolveActiveSpace(ctx.db, ctx.userId, space.id);
    },
    async prepareCommit({ insertIdempotencyStatement, pruneExpiredIdempotencyStatement }) {
      const accountRows = await ctx.db
        .prepare(
          `SELECT id, name, account_kind, is_archived
           FROM accounts
           WHERE space_id = ? AND id IN (?, ?)`,
        )
        .bind(space.id, fromAccountId, toAccountId)
        .all<{ id: string; name: string; account_kind: string; is_archived: number }>();

      const byId = new Map(accountRows.results.map((row) => [row.id, row]));
      const fromAccount = byId.get(fromAccountId);
      const toAccount = byId.get(toAccountId);

      if (!fromAccount || !toAccount) {
        throw new AuthError(404, "account_not_found");
      }
      if (fromAccount.account_kind !== "funding_account" || toAccount.account_kind !== "funding_account") {
        throw new AuthError(400, "funding_account_required");
      }
      if (fromAccount.is_archived === 1 || toAccount.is_archived === 1) {
        throw new AuthError(409, "account_archived");
      }

      const id = crypto.randomUUID();
      const nowIso = ctx.clock.nowIso();
      const transferredOn = explicitTransferredOn ?? ctx.clock.todayInTimeZone(space.timezone);

      const transfer = toCachedTransferSummary({
        id,
        space_id: space.id,
        from_account_id: fromAccountId,
        to_account_id: toAccountId,
        transfer_type: transferType,
        currency,
        amount_cents: amountCents,
        base_amount_cents: fx.baseAmountCents,
        fx_rate_num: fx.fxRateNum,
        fx_rate_den: fx.fxRateDen,
        fx_source: fx.fxSource,
        transferred_on: transferredOn,
        idempotency_key: idempotencyKey,
        import_batch_id: null,
        created_by_user_id: ctx.userId,
        created_at: nowIso,
        updated_at: nowIso,
      });

      const sanitizedResult: StoredTransferResult = { transfer };

      return {
        resourceId: id,
        result: sanitizedResult,
        guardFailure: new AuthError(409, "space_access_changed"),
        statements: [
          ctx.credentialGuard(),
          spaceWriteGuard(ctx.db, space.id, ctx.userId),
          batchGuardStatement(
            ctx.db,
            `EXISTS (
               SELECT 1 FROM spaces
               WHERE id = ? AND status = 'active' AND base_currency = ?
             ) AND EXISTS (
               SELECT 1 FROM accounts
               WHERE space_id = ? AND id = ? AND account_kind = 'funding_account' AND is_archived = 0
             ) AND EXISTS (
               SELECT 1 FROM accounts
               WHERE space_id = ? AND id = ? AND account_kind = 'funding_account' AND is_archived = 0
             )`,
            [space.id, space.base_currency, space.id, fromAccountId, space.id, toAccountId],
          ),
          pruneExpiredIdempotencyStatement,
          ctx.db
            .prepare(
              `INSERT INTO transfers (
                 id, space_id, from_account_id, to_account_id, funding_account_kind,
                 transfer_type, currency, amount_cents, base_amount_cents,
                 fx_rate_num, fx_rate_den, fx_source, transferred_on,
                 idempotency_key, import_batch_id, version, note,
                 created_by_user_id, created_at, updated_at
               ) VALUES (?, ?, ?, ?, 'funding_account', ?, ?, ?, ?, ?, ?, ?, ?, ?, NULL, 1, ?, ?, ?, ?)`,
            )
            .bind(
              id,
              space.id,
              fromAccountId,
              toAccountId,
              transferType,
              currency,
              amountCents,
              fx.baseAmountCents,
              fx.fxRateNum,
              fx.fxRateDen,
              fx.fxSource,
              transferredOn,
              idempotencyKey,
              note,
              ctx.userId,
              nowIso,
              nowIso,
            ),
          ctx.db
            .prepare(
              `UPDATE spaces
               SET base_currency_locked = 1, updated_at = ?
               WHERE id = ? AND base_currency = ? AND base_currency_locked = 0`,
            )
            .bind(nowIso, space.id, space.base_currency),
          insertIdempotencyStatement(id, sanitizedResult),
        ],
      };
    },
  });

  return {
    space,
    transfer: outcome.result.transfer,
    idempotent_replay: outcome.replayed,
  };
}

export async function listTransfers(
  ctx: ActorContext,
  requestedSpaceId?: unknown,
  options: {
    fromOn?: unknown;
    toOn?: unknown;
    accountId?: unknown;
    limit?: unknown;
  } = {},
): Promise<{ space: ActiveSpace; transfers: TransferRecord[] }> {
  const space = await resolveActiveSpace(ctx.db, ctx.userId, requestedSpaceId);
  const fromOn = parseOptionalCalendarDate(options.fromOn);
  const toOn = parseOptionalCalendarDate(options.toOn);
  if (fromOn && toOn && fromOn > toOn) {
    throw new AuthError(400, "invalid_date_range");
  }

  let accountId: string | null = null;
  if (options.accountId !== undefined && options.accountId !== null && options.accountId !== "") {
    accountId = parseAccountId(options.accountId);
  }

  let limit = 50;
  if (options.limit !== undefined && options.limit !== null && options.limit !== "") {
    const parsedLimit = typeof options.limit === "string" ? Number(options.limit) : options.limit;
    if (typeof parsedLimit !== "number" || !Number.isSafeInteger(parsedLimit) || parsedLimit < 1 || parsedLimit > 200) {
      throw new AuthError(400, "invalid_limit");
    }
    limit = parsedLimit;
  }

  const { results } = await ctx.db
    .prepare(
      `SELECT t.id, t.space_id, t.from_account_id, t.to_account_id,
              af.name AS from_account_name, at.name AS to_account_name,
              t.transfer_type, t.currency, t.amount_cents, t.base_amount_cents,
              t.fx_rate_num, t.fx_rate_den, t.fx_source, t.transferred_on,
              t.idempotency_key, t.import_batch_id, t.note,
              t.created_by_user_id, t.created_at, t.updated_at
       FROM transfers t
       JOIN accounts af ON af.space_id = t.space_id AND af.id = t.from_account_id
       JOIN accounts at ON at.space_id = t.space_id AND at.id = t.to_account_id
       WHERE t.space_id = ?
         AND (? IS NULL OR t.transferred_on >= ?)
         AND (? IS NULL OR t.transferred_on <= ?)
         AND (? IS NULL OR t.from_account_id = ? OR t.to_account_id = ?)
       ORDER BY t.transferred_on DESC, t.created_at DESC, t.id DESC
       LIMIT ?`,
    )
    .bind(space.id, fromOn, fromOn, toOn, toOn, accountId, accountId, accountId, limit)
    .all<TransferRow>();

  return {
    space,
    transfers: results.map((row) => ({
      id: row.id,
      space_id: row.space_id,
      from_account_id: row.from_account_id,
      to_account_id: row.to_account_id,
      from_account_name: row.from_account_name,
      to_account_name: row.to_account_name,
      transfer_type: row.transfer_type,
      currency: row.currency,
      amount_cents: row.amount_cents,
      base_amount_cents: row.base_amount_cents,
      fx_rate_num: row.fx_rate_num,
      fx_rate_den: row.fx_rate_den,
      fx_source: row.fx_source,
      transferred_on: row.transferred_on,
      idempotency_key: row.idempotency_key,
      import_batch_id: row.import_batch_id,
      note: row.note,
      created_by_user_id: row.created_by_user_id,
      created_at: row.created_at,
      updated_at: row.updated_at,
    })),
  };
}
