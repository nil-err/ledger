import { decision, posted } from "./review-decisions";
import { hasReconciliableFunding, paymentFundingGuard } from "./payment-legs";
import { assertKeys, checkBillReferences, hasBillModel } from "./bill-model";
import { AuthError, guardedBatch } from "../auth/identity";
import { spaceWriteGuard } from "../auth/spaces";
import { formatDateInTimeZone, isValidCalendarDate, normalizeUtcTimestamp } from "../platform/clock";
import { batchGuardStatement, OptimisticLockConflictError, runWithOptimisticLockRetry } from "../platform/d1";
import { parseCurrency, resolveActiveSpace, type ActorContext, type ActiveSpace } from "./dictionaries";
import { executeIdempotentCommand, parseIdempotencyKey } from "./idempotency";
import {
  hasReimbursementsTable,
  planOrderItemReimbursementImpact,
  type AffectedReimbursementSummary,
} from "./reimbursements";
import {
  calculateRefundPrincipalBase,
  computePaymentReconcileStatus,
  roundHalfUp,
  resolveReceiptFx,
  safeMinorUnits,
  safeSignedMinorUnits,
  type Ratio,
  type ReallocationItemInput,
  type ReallocationOrderInput,
  type ReconcileStatus,
} from "./purchase-amounts";

const id = { type: "string", minLength: 1, maxLength: 128 };
const minorUnits = { type: "integer", minimum: 0, maximum: Number.MAX_SAFE_INTEGER };
const positiveMinorUnits = { type: "integer", minimum: 1, maximum: Number.MAX_SAFE_INTEGER };

export const refundInputSchema = {
  type: "object",
  properties: {
    space_id: { type: "string" },
    idempotency_key: { type: "string" },
    order_item_id: { type: "string" },
    candidate_order_item_id: { type: "string" },
    channel_account_id: { type: "string" },
    destination_account_id: { type: "string" },
    counterparty_name: { type: "string" },
    original_external_order_no: { type: "string" },
    currency: { type: "string" },
    amount_cents: { type: "integer" },
    base_amount_cents: { type: "integer" },
    fx_rate_num: { type: "integer" },
    fx_rate_den: { type: "integer" },
    refunded_on: { type: "string" },
    external_refund_no: { type: "string" },
    note: { type: "string" },
  },
  required: ["idempotency_key", "amount_cents"],
  additionalProperties: false,
};

export const adjustAllocationInputSchema = {
  type: "object",
  properties: {
    space_id: id,
    order_item_id: id,
    allocated_order_cents: minorUnits,
    allocated_payment_cents: minorUnits,
    allocated_base_cents: minorUnits,
    reason: { type: "string", minLength: 1, maxLength: 500 },
    expected_payment_version: positiveMinorUnits,
  },
  required: ["order_item_id", "reason"],
  additionalProperties: false,
};

interface RefundTargetRow {
  item_id: string;
  order_id: string;
  allocated_order_cents: number;
  allocated_payment_cents: number;
  allocated_base_cents: number;
  refund_basis_anchor_order_cents: number;
  refund_basis_anchor_base_cents: number;
  allocation_frozen: number;
  order_reconcile_status: "reconciled" | "needs_review" | "draft_import";
  item_reconcile_status: "reconciled" | "needs_review" | "draft_import";
  order_currency: string;
  payment_id: string;
  payment_currency: string;
  payment_amount_cents: number;
  payment_base_amount_cents: number;
  platform_discount_cents: number;
  platform_fee_cents: number;
  payment_version: number;
  payment_reconcile_status: "reconciled" | "needs_review" | "draft_import";
}

interface RefundSumsRow {
  refunded_order_cents: number;
  refunded_principal_base_cents: number;
}

interface SiblingOrderRow {
  id: string;
  currency: string;
  order_to_payment_rate_num: number | null;
  order_to_payment_rate_den: number | null;
  subtotal_cents: number;
  order_discount_cents: number;
  shipping_cents: number;
  allocated_payment_cents: number;
  allocated_base_cents: number;
  reconcile_status: "reconciled" | "needs_review" | "draft_import";
}

interface SiblingItemRow {
  id: string;
  order_id: string;
  gross_order_cents: number;
  allocated_discount_cents: number;
  allocated_shipping_cents: number;
  allocated_order_cents: number;
  allocated_payment_cents: number;
  allocated_base_cents: number;
  allocation_frozen: number;
  is_estimated: number;
  reconcile_status: "reconciled" | "needs_review" | "draft_import";
}

function validateFields(value: unknown, properties: object): Record<string, unknown> {
  if (!value || typeof value !== "object" || Array.isArray(value) ||
      Object.keys(value).some((key) => !Object.hasOwn(properties, key))) {
    throw new AuthError(400, "invalid_arguments");
  }
  return value as Record<string, unknown>;
}

function readText(value: unknown, field: string, maxLength = 128): string {
  if (typeof value !== "string" || !value.trim() || value.trim().length > maxLength) {
    throw new AuthError(400, `invalid_${field}`);
  }
  return value.trim();
}

function readOptionalText(value: unknown, field: string, maxLength = 128): string | null {
  return value == null ? null : readText(value, field, maxLength);
}

function readAmount(value: unknown, min = 0, max = Number.MAX_SAFE_INTEGER): bigint {
  if (typeof value !== "number" || !Number.isSafeInteger(value) || value < min || value > max) {
    throw new AuthError(400, "invalid_amount");
  }
  return BigInt(value);
}

function readRatio(num: unknown, den: unknown): Ratio | null {
  if (num == null && den == null) return null;
  try {
    return { num: readAmount(num, 1), den: readAmount(den, 1) };
  } catch {
    throw new AuthError(400, "invalid_fx_conversion");
  }
}

function readDate(value: unknown): string | null {
  if (value == null) return null;
  if (typeof value !== "string" || !isValidCalendarDate(value)) {
    throw new AuthError(400, "invalid_calendar_date");
  }
  return value;
}

function errorMessageOf(error: unknown): string {
  if (error instanceof Error) {
    return error.cause instanceof Error ? `${error.message} | ${error.cause.message}` : error.message;
  }
  return String(error);
}

function isRefundExternalUniqueError(error: unknown): boolean {
  const msg = errorMessageOf(error);
  return msg.includes("UNIQUE constraint failed") && (msg.includes("external_refund_no") || msg.includes("uq_refunds_unmatched_external_no"));
}

async function loadRefundTarget(
  db: D1Database,
  spaceId: string,
  orderItemId: string,
): Promise<RefundTargetRow | null> {
  return db.prepare(
    `SELECT
       oi.id AS item_id,
       oi.order_id,
       oi.allocated_order_cents,
       oi.allocated_payment_cents,
       oi.allocated_base_cents,
       oi.refund_basis_anchor_order_cents,
       oi.refund_basis_anchor_base_cents,
       oi.allocation_frozen,
       oi.reconcile_status AS item_reconcile_status,
       o.currency AS order_currency,
       o.reconcile_status AS order_reconcile_status,
       p.id AS payment_id,
       p.currency AS payment_currency,
       p.amount_cents AS payment_amount_cents,
       p.base_amount_cents AS payment_base_amount_cents,
       p.platform_discount_cents,
       p.platform_fee_cents,
       p.version AS payment_version,
       p.reconcile_status AS payment_reconcile_status
     FROM order_items oi
     JOIN orders o ON o.space_id = oi.space_id AND o.id = oi.order_id
     JOIN payments p ON p.space_id = o.space_id AND p.id = o.payment_id
     WHERE oi.space_id = ? AND oi.id = ?`,
  ).bind(spaceId, orderItemId).first<RefundTargetRow>();
}

async function loadRefundSums(
  db: D1Database,
  spaceId: string,
  orderItemId: string,
  m1: boolean,
): Promise<{ refundedOrder: bigint; refundedPrincipalBase: bigint }> {
  const row = await db.prepare(
    `SELECT
       COALESCE(SUM(amount_cents), 0) AS refunded_order_cents,
       COALESCE(SUM(principal_base_cents), 0) AS refunded_principal_base_cents
     FROM refunds
     WHERE space_id = ? AND order_item_id = ?${m1 ? " AND reconcile_status != 'draft_import'" : ""}`,
  ).bind(spaceId, orderItemId).first<RefundSumsRow>();
  return {
    refundedOrder: BigInt(row?.refunded_order_cents ?? 0),
    refundedPrincipalBase: BigInt(row?.refunded_principal_base_cents ?? 0),
  };
}

export type RefundResult = {
  space_id: string;
  payment_id: string;
  payment_version: number;
  order_id: string;
  order_item: {
    id: string;
    allocation_frozen: boolean;
    allocated_order_cents: number;
    allocated_base_cents: number;
    refund_basis_anchor_order_cents: number;
    refund_basis_anchor_base_cents: number;
    cumulative_refunded_order_cents: number;
    cumulative_refunded_principal_base_cents: number;
    remaining_refundable_order_cents: number;
  };
  refund: {
    id: string;
    order_item_id: string;
    currency: string;
    base_currency: string;
    amount_cents: number;
    principal_base_cents: number;
    base_amount_cents: number;
    fx_gain_loss_base_cents: number;
    fx_rate_num: number | null;
    fx_rate_den: number | null;
    fx_source: "same_currency" | "actual_settlement" | "manual_ratio";
    refunded_on: string;
    created_at: string;
    match_status?: "matched";
    reconcile_status?: "reconciled";
    version?: number;
  };
  affected_reimbursements: readonly AffectedReimbursementSummary[];
};

type RefundMetadata = {
  channel_account_id: string | null;
  destination_account_id: string | null;
  counterparty_name: string | null;
  original_external_order_no: string | null;
};

function refundMetadata(input: Record<string, unknown>): RefundMetadata {
  return {
    channel_account_id: readOptionalText(input.channel_account_id, "channel_account_id"),
    destination_account_id: readOptionalText(input.destination_account_id, "destination_account_id"),
    counterparty_name: readOptionalText(input.counterparty_name, "counterparty_name", 200),
    original_external_order_no: readOptionalText(input.original_external_order_no, "original_external_order_no"),
  };
}

function lockBaseCurrency(db: D1Database, spaceId: string, nowIso: string) {
  return db.prepare("UPDATE spaces SET base_currency_locked = 1, updated_at = ? WHERE id = ? AND base_currency_locked = 0")
    .bind(nowIso, spaceId);
}

interface OrphanRefundRow extends RefundMetadata {
  id: string;
  order_item_id: null;
  candidate_order_item_id: string | null;
  match_status: "unmatched" | "candidate" | "matched";
  reconcile_status: "needs_review" | "reconciled" | "draft_import";
  version: number;
  currency: string;
  amount_cents: number;
  base_amount_cents: number;
  fx_rate_num: number | null;
  fx_rate_den: number | null;
  fx_source: "same_currency" | "actual_settlement" | "manual_ratio";
  refunded_on: string;
  created_at: string;
  external_refund_no: string | null;
}

export const ORPHAN_REFUND_SELECT = `SELECT r.id, r.space_id, r.order_item_id, r.candidate_order_item_id,
  r.match_status, r.reconcile_status, r.reconcile_note, r.version, r.currency, r.amount_cents, r.base_amount_cents,
  r.principal_base_cents, r.fx_gain_loss_base_cents, r.fx_rate_num, r.fx_rate_den, r.fx_source, r.refunded_on,
  r.created_at, r.external_refund_no, r.original_external_order_no, r.counterparty_name, r.channel_account_id,
  r.destination_account_id, r.note, oi.title AS candidate_title, o.merchant_name AS candidate_merchant_name,
  o.currency AS candidate_currency, oi.allocated_order_cents AS candidate_allocated_order_cents
  FROM refunds r LEFT JOIN order_items oi ON oi.space_id = r.space_id AND oi.id = r.candidate_order_item_id
  LEFT JOIN orders o ON o.space_id = oi.space_id AND o.id = oi.order_id`;

type MatchedRefundInput = {
  orderItemId: string;
  refundAmount: bigint;
  suppliedBase: bigint | null;
  fxRatio: Ratio | null;
  suppliedDate: string | null;
  externalRefundNo: string | null;
  note: string | null;
  explicitCurrency: string | null;
  idempotencyKey: string | null;
  metadata: RefundMetadata;
};

async function planMatchedRefund(
  ctx: ActorContext,
  space: ActiveSpace,
  input: MatchedRefundInput,
  attemptToken: string,
  retryConflict: AuthError,
  m1: boolean,
  existing?: OrphanRefundRow,
  importing = false,
  postedInTransaction = false,
) {
  const { db, clock, userId } = ctx;
  const { orderItemId, refundAmount, suppliedBase, fxRatio, suppliedDate,
    externalRefundNo, note, explicitCurrency, idempotencyKey, metadata } = input;
  const target = await loadRefundTarget(db, space.id, orderItemId);
  if (!target) {
    throw new AuthError(404, "order_item_not_found");
  }
  if (!postedInTransaction && (target.item_reconcile_status === "draft_import" || target.order_reconcile_status === "draft_import" ||
    target.payment_reconcile_status === "draft_import")) {
    throw new AuthError(409, "order_item_not_refundable");
  }

  const refundCurrency = explicitCurrency ?? target.order_currency;
  if (refundCurrency !== target.order_currency) {
    throw new AuthError(400, "refund_currency_mismatch");
  }

  if (externalRefundNo !== null) {
    const dup = await db.prepare(
      `SELECT 1 FROM refunds WHERE space_id = ? AND order_item_id = ? AND external_refund_no = ?`,
    ).bind(space.id, orderItemId, externalRefundNo).first();
    if (dup) throw new AuthError(409, "external_refund_already_recorded");
  }

  const { refundedOrder: cPrev, refundedPrincipalBase: pPrev } = await loadRefundSums(
    db,
    space.id,
    orderItemId,
    m1,
  );

  const allocatedOrder = BigInt(target.allocated_order_cents);
  const allocatedBase = BigInt(target.allocated_base_cents);
  const anchorOrder = BigInt(target.refund_basis_anchor_order_cents);
  const anchorBase = BigInt(target.refund_basis_anchor_base_cents);

  const cCurr = cPrev + refundAmount;
  if (cCurr > allocatedOrder) {
    throw new AuthError(409, "refund_exceeds_allocated_order");
  }

  const principalBase = calculateRefundPrincipalBase({
    allocatedOrder,
    allocatedBase,
    anchorOrder,
    anchorBase,
    previousRefundedOrder: cPrev,
    previousRefundedPrincipalBase: pPrev,
    refundOrderAmount: refundAmount,
  });
  safeMinorUnits(principalBase);

  const sameCurrency = refundCurrency === space.base_currency;
  if (!existing && sameCurrency && (fxRatio !== null || (suppliedBase !== null && suppliedBase !== refundAmount))) {
    throw new AuthError(400, "invalid_fx_conversion");
  }
  if (!sameCurrency && suppliedBase === null && fxRatio === null) {
    throw new AuthError(400, "invalid_fx_conversion");
  }

  const appliedRatio = suppliedBase === null ? fxRatio : null;
  const actualBase = existing ? BigInt(existing.base_amount_cents) : sameCurrency
    ? refundAmount
    : appliedRatio
      ? roundHalfUp(refundAmount, appliedRatio)
      : suppliedBase!;
  safeMinorUnits(actualBase);

  const fxSource = existing?.fx_source ?? (sameCurrency
    ? "same_currency"
    : suppliedBase !== null
      ? "actual_settlement"
      : "manual_ratio");
  const fxGainLossBase = actualBase - principalBase;
  const fxGainLossNum = safeSignedMinorUnits(fxGainLossBase);

  const now = clock.now();
  const nowIso = normalizeUtcTimestamp(now);
  const refundedOn = suppliedDate ?? formatDateInTimeZone(now, space.timezone);
  const refundId = existing?.id ?? crypto.randomUUID();
  const createdAt = existing?.created_at ?? nowIso;
  const expectedPaymentVersion = target.payment_version + Number(postedInTransaction);
  const nextPaymentVersion = expectedPaymentVersion + 1;
  const pCurr = pPrev + principalBase;
  const nextPostRefundBase = allocatedBase - pCurr;
  const reimbPlan = (await hasReimbursementsTable(db))
    ? await planOrderItemReimbursementImpact(db, {
        spaceId: space.id,
        orderItemId: target.item_id,
        nextPostRefundBase,
        attemptToken,
        nowIso,
      })
    : null;

  // Only sanitized stable business fields are persisted in idempotency_records.
  const result: RefundResult = {
    space_id: space.id,
    payment_id: target.payment_id,
    payment_version: nextPaymentVersion,
    order_id: target.order_id,
    order_item: {
      id: target.item_id,
      allocation_frozen: true,
      allocated_order_cents: target.allocated_order_cents,
      allocated_base_cents: target.allocated_base_cents,
      refund_basis_anchor_order_cents: target.refund_basis_anchor_order_cents,
      refund_basis_anchor_base_cents: target.refund_basis_anchor_base_cents,
      cumulative_refunded_order_cents: safeMinorUnits(cCurr),
      cumulative_refunded_principal_base_cents: safeMinorUnits(pCurr),
      remaining_refundable_order_cents: safeMinorUnits(allocatedOrder - cCurr),
    },
    refund: {
      id: refundId,
      order_item_id: target.item_id,
      currency: refundCurrency,
      base_currency: space.base_currency,
      amount_cents: safeMinorUnits(refundAmount),
      principal_base_cents: safeMinorUnits(principalBase),
      base_amount_cents: safeMinorUnits(actualBase),
      fx_gain_loss_base_cents: fxGainLossNum,
      fx_rate_num: existing ? existing.fx_rate_num : appliedRatio ? Number(appliedRatio.num) : null,
      fx_rate_den: existing ? existing.fx_rate_den : appliedRatio ? Number(appliedRatio.den) : null,
      fx_source: fxSource,
      refunded_on: refundedOn,
      created_at: createdAt,
      ...(m1 ? { match_status: "matched" as const, reconcile_status: "reconciled" as const,
        version: (existing?.version ?? 0) + 1 } : {}),
    },
    affected_reimbursements: reimbPlan ? reimbPlan.affectedReimbursements : [],
  };

  return {
    resourceId: refundId,
    result,
    guardFailure: retryConflict,
    statements: [
      ctx.credentialGuard(),
      spaceWriteGuard(db, space.id, userId),
      batchGuardStatement(
        db,
        `EXISTS (SELECT 1 FROM spaces WHERE id = ? AND base_currency = ? AND timezone = ?)`,
        [space.id, space.base_currency, space.timezone],
      ),
      db.prepare(
        `UPDATE payments
         SET version = version + 1,
             last_write_token = ?,
             updated_at = ?
         WHERE space_id = ? AND id = ? AND version = ? AND reconcile_status != 'draft_import'`,
      ).bind(attemptToken, nowIso, space.id, target.payment_id, expectedPaymentVersion),
      ...(existing ? [db.prepare(`UPDATE refunds SET version = version + 1, last_write_token = ?, updated_at = ?
        WHERE space_id = ? AND id = ? AND version = ? AND match_status != 'matched' AND reconcile_status ${importing ? '=' : '!='} 'draft_import'`)
        .bind(attemptToken, nowIso, space.id, existing.id, existing.version)] : []),
      ...(reimbPlan ? reimbPlan.lockStatements : []),
      batchGuardStatement(
        db,
        `EXISTS (
           SELECT 1 FROM payments
           WHERE space_id = ? AND id = ? AND version = ? AND last_write_token = ?
         )
         AND EXISTS (
           SELECT 1 FROM order_items
           WHERE space_id = ? AND id = ? AND order_id = ?
             AND allocated_order_cents = ?
             AND allocated_base_cents = ?
             AND refund_basis_anchor_order_cents = ?
             AND refund_basis_anchor_base_cents = ?
             AND reconcile_status != 'draft_import'
         )
         AND COALESCE((SELECT SUM(amount_cents) FROM refunds WHERE space_id = ? AND order_item_id = ?${m1 ? " AND reconcile_status != 'draft_import'" : ""}), 0) = ?
         AND COALESCE((SELECT SUM(principal_base_cents) FROM refunds WHERE space_id = ? AND order_item_id = ?${m1 ? " AND reconcile_status != 'draft_import'" : ""}), 0) = ?`,
        [
          space.id, target.payment_id, nextPaymentVersion, attemptToken,
          space.id, target.item_id, target.order_id,
          target.allocated_order_cents, target.allocated_base_cents,
          target.refund_basis_anchor_order_cents, target.refund_basis_anchor_base_cents,
          space.id, target.item_id, safeMinorUnits(cPrev),
          space.id, target.item_id, safeMinorUnits(pPrev),
        ],
      ),
      ...(reimbPlan ? reimbPlan.guardStatements : []),
      ...(existing ? [
        batchGuardStatement(db, "EXISTS (SELECT 1 FROM refunds WHERE space_id = ? AND id = ? AND last_write_token = ?)",
          [space.id, refundId, attemptToken]),
        db.prepare(`UPDATE refunds SET match_status = 'matched', order_item_id = ?, candidate_order_item_id = NULL,
          reconcile_status = 'reconciled', principal_base_cents = ?, fx_gain_loss_base_cents = ?, manually_edited_at = ?
          WHERE space_id = ? AND id = ? AND last_write_token = ?`)
          .bind(target.item_id, result.refund.principal_base_cents, result.refund.fx_gain_loss_base_cents,
            importing ? null : nowIso, space.id, refundId, attemptToken),
      ] : [db.prepare(
        `INSERT INTO refunds (
           id, space_id, order_item_id, currency, amount_cents, principal_base_cents,
           base_amount_cents, fx_gain_loss_base_cents, fx_rate_num, fx_rate_den, fx_source,
           refunded_on, external_refund_no, idempotency_key, note, created_by_user_id, created_at
           ${m1 ? ", channel_account_id, destination_account_id, counterparty_name, original_external_order_no, last_write_token, updated_at" : ""}
         ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?${m1 ? ", ?, ?, ?, ?, ?, ?" : ""})`,
      ).bind(
        refundId, space.id, target.item_id, refundCurrency,
        result.refund.amount_cents, result.refund.principal_base_cents,
        result.refund.base_amount_cents, result.refund.fx_gain_loss_base_cents,
        result.refund.fx_rate_num, result.refund.fx_rate_den, result.refund.fx_source,
        refundedOn, externalRefundNo, idempotencyKey, note, userId, nowIso,
        ...(m1 ? [metadata.channel_account_id, metadata.destination_account_id, metadata.counterparty_name,
          metadata.original_external_order_no, attemptToken, nowIso] : []),
      )]),
      db.prepare(
        `UPDATE order_items
         SET allocation_frozen = 1,
             version = version + 1,
             updated_at = ?
         WHERE space_id = ? AND id = ?`,
      ).bind(nowIso, space.id, target.item_id),
      ...(reimbPlan ? reimbPlan.mutationStatements : []),
      ...(m1 ? [lockBaseCurrency(db, space.id, nowIso)] : []),
    ],
  };
}

/** Reuse T7/T9 refund planning while posting a staged Refund in the import transaction. */
export async function planImportMatchedRefund(ctx: ActorContext, space: ActiveSpace, refundId: string, orderItemId: string,
  postedInTransaction: boolean,
) {
  const existing = await ctx.db.prepare(`${ORPHAN_REFUND_SELECT} WHERE r.space_id = ? AND r.id = ?
    AND r.reconcile_status = 'draft_import'`).bind(space.id, refundId).first<OrphanRefundRow>();
  if (!existing) throw new AuthError(409, "draft_refund_missing");
  return planMatchedRefund(ctx, space, {
    orderItemId, refundAmount: BigInt(existing.amount_cents), suppliedBase: BigInt(existing.base_amount_cents),
    fxRatio: null, suppliedDate: existing.refunded_on, externalRefundNo: existing.external_refund_no,
    note: null, explicitCurrency: existing.currency, idempotencyKey: null, metadata: existing,
  }, crypto.randomUUID(), new AuthError(409, "refund_write_conflict"), true, existing, true, postedInTransaction);
}

export async function recordRefund(ctx: ActorContext, input: Record<string, unknown>) {
  validateFields(input, refundInputSchema.properties);
  const idempotencyKey = parseIdempotencyKey(input.idempotency_key);
  const { db, clock, userId } = ctx;
  const m1 = await hasBillModel(db);
  const orderItemId = m1 ? readOptionalText(input.order_item_id, "order_item_id") : readText(input.order_item_id, "order_item_id");
  const candidateId = readOptionalText(input.candidate_order_item_id, "candidate_order_item_id");
  const metadata = refundMetadata(input);
  if ((!m1 && (candidateId || Object.values(metadata).some(Boolean))) || (candidateId && orderItemId)) {
    throw new AuthError(400, "invalid_arguments");
  }
  const refundAmount = readAmount(input.amount_cents, 1);
  const suppliedBase = input.base_amount_cents == null ? null : readAmount(input.base_amount_cents);
  const fxRatio = readRatio(input.fx_rate_num, input.fx_rate_den);
  const suppliedDate = readDate(input.refunded_on);
  const externalRefundNo = readOptionalText(input.external_refund_no, "external_refund_no");
  const note = readOptionalText(input.note, "note", 500);
  const explicitCurrency = input.currency == null ? null : parseCurrency(input.currency);
  const retryConflict = new AuthError(409, "refund_write_conflict");
  const { space_id, idempotency_key, ...canonicalPayload } = input;

  try {
    const { value: command } = await runWithOptimisticLockRetry(async ({ attemptToken }) => {
      const space = await resolveActiveSpace(db, userId, space_id);
      return executeIdempotentCommand<RefundResult | Awaited<ReturnType<typeof planOrphanRefund>>["result"]>({
        db, clock, spaceId: space.id, scope: "record_refund", idempotencyKey,
        actorUserId: userId, credentialNamespace: ctx.credentialNamespace, canonicalPayload,
        async verifyAccess() { await resolveActiveSpace(db, userId, space.id); },
        async prepareCommit({ insertIdempotencyStatement, pruneExpiredIdempotencyStatement }) {
          if (m1 && orderItemId) await checkBillReferences(db, space.id, {
            channelId: metadata.channel_account_id, fundingId: metadata.destination_account_id,
          });
          const plan = orderItemId
            ? await planMatchedRefund(ctx, space, { orderItemId, refundAmount, suppliedBase, fxRatio, suppliedDate,
              externalRefundNo, note, explicitCurrency, idempotencyKey, metadata }, attemptToken, retryConflict, m1)
            : await planOrphanRefund(ctx, space, input, metadata, candidateId, suppliedDate, externalRefundNo, note,
              explicitCurrency, idempotencyKey, attemptToken, retryConflict);
          return { ...plan, statements: [pruneExpiredIdempotencyStatement,
            insertIdempotencyStatement(plan.resourceId, plan.result), ...plan.statements] };
        },
      });
    }, { isConflictError: (error) => error === retryConflict });
    return { ...command.result, idempotent_replay: command.replayed };
  } catch (error) {
    if (error instanceof OptimisticLockConflictError) throw retryConflict;
    if (isRefundExternalUniqueError(error)) throw new AuthError(409, "external_refund_already_recorded");
    throw error;
  }
}

async function planOrphanRefund(
  ctx: ActorContext, space: ActiveSpace, input: Record<string, unknown>, metadata: RefundMetadata,
  candidateId: string | null, date: string | null, externalNo: string | null, note: string | null,
  explicitCurrency: string | null, key: string, token: string, guardFailure: AuthError,
) {
  const { db, clock, userId } = ctx;
  const referenceGuards = await checkBillReferences(db, space.id, {
    channelId: metadata.channel_account_id, fundingId: metadata.destination_account_id, itemId: candidateId,
  }, "active");
  const now = clock.now();
  const nowIso = normalizeUtcTimestamp(now);
  const currency = explicitCurrency ?? space.base_currency;
  const fx = resolveReceiptFx(input, currency === space.base_currency);
  const refund = {
    id: crypto.randomUUID(), match_status: candidateId ? "candidate" as const : "unmatched" as const,
    order_item_id: null, candidate_order_item_id: candidateId, currency, ...fx,
    principal_base_cents: fx.base_amount_cents, fx_gain_loss_base_cents: 0,
    reconcile_status: "needs_review" as const, version: 1,
    refunded_on: date ?? formatDateInTimeZone(now, space.timezone), created_at: nowIso,
    channel_account_id: metadata.channel_account_id, destination_account_id: metadata.destination_account_id,
  };
  return {
    resourceId: refund.id, result: { space_id: space.id, refund: { ...refund, base_currency: space.base_currency },
      payment_id: null, payment_version: null, order_id: null, order_item: null, affected_reimbursements: [] },
    guardFailure,
    statements: [
      ctx.credentialGuard(), spaceWriteGuard(db, space.id, userId),
      ...referenceGuards,
      batchGuardStatement(db, "EXISTS (SELECT 1 FROM spaces WHERE id = ? AND base_currency = ? AND timezone = ?)",
        [space.id, space.base_currency, space.timezone]),
      db.prepare(`INSERT INTO refunds (space_id, ${Object.keys(refund).join(", ")}, external_refund_no,
        counterparty_name, original_external_order_no, note, idempotency_key, last_write_token, created_by_user_id, updated_at)
        VALUES (?, ${Object.keys(refund).map(() => "?").join(", ")}, ?, ?, ?, ?, ?, ?, ?, ?)`)
        .bind(space.id, ...Object.values(refund), externalNo, metadata.counterparty_name,
          metadata.original_external_order_no, note, key, token, userId, nowIso),
      lockBaseCurrency(db, space.id, nowIso),
    ],
  };
}

export async function reviewOrphanRefund(
  ctx: ActorContext,
  spaceId: unknown,
  action: "link_orphan_refund" | "reject_refund_candidate" | "confirm_orphan_refund",
  input: Record<string, unknown>,
  review?: { paymentVersion: number | null },
) {
  assertKeys(input, action === "link_orphan_refund"
    ? ["refund_id", "order_item_id", "idempotency_key", "expected_version"]
    : ["refund_id", "expected_version"]);
  const refundId = readText(input.refund_id, "refund_id");
  const expected = input.expected_version === undefined ? null : Number(readAmount(input.expected_version, 1));
  const key = input.idempotency_key === undefined ? null : parseIdempotencyKey(input.idempotency_key);
  const suppliedTarget = readOptionalText(input.order_item_id, "order_item_id");
  const { db, clock, userId } = ctx;
  const conflict = new AuthError(409, "refund_write_conflict");
  if (!await hasBillModel(db)) throw new AuthError(404, "refund_not_found");
  try {
    const { value } = await runWithOptimisticLockRetry(async ({ attemptToken }) => {
      const space = await resolveActiveSpace(db, userId, spaceId);
      const readRefund = async () => {
        const row = await db.prepare("SELECT * FROM refunds WHERE space_id = ? AND id = ?")
          .bind(space.id, refundId).first<OrphanRefundRow>();
        if (!row) throw new AuthError(404, "refund_not_found");
        if (row.match_status === "matched" || row.reconcile_status === "draft_import" ||
          (expected !== null && expected !== row.version)) throw conflict;
        return row;
      };
      if (action === "link_orphan_refund") {
        const prepare = async () => {
          const row = await readRefund();
          const orderItemId = suppliedTarget ?? row.candidate_order_item_id;
          if (!orderItemId) throw new AuthError(400, "invalid_order_item_id");
          const plan = await planMatchedRefund(ctx, space, {
            orderItemId, refundAmount: BigInt(row.amount_cents), suppliedBase: BigInt(row.base_amount_cents),
            fxRatio: null, suppliedDate: row.refunded_on, externalRefundNo: row.external_refund_no,
            note: null, explicitCurrency: row.currency, idempotencyKey: null, metadata: row,
          }, attemptToken, conflict, true, row);
          if (review) {
            const result = plan.result;
            if (row.reconcile_status !== "needs_review" || result.payment_version !== review.paymentVersion! + 1) throw conflict;
            plan.statements.unshift(batchGuardStatement(db, `EXISTS (SELECT 1 FROM refunds r WHERE r.space_id=? AND r.id=? AND ${posted("r")})
              AND EXISTS (SELECT 1 FROM order_items i JOIN orders o ON o.space_id=i.space_id AND o.id=i.order_id
                JOIN payments p ON p.space_id=o.space_id AND p.id=o.payment_id
                WHERE i.space_id=? AND i.id=? AND ${posted("i")} AND ${posted("o")} AND ${posted("p")})`,
              [space.id, refundId, space.id, orderItemId]));
            plan.statements.push(decision(ctx,space.id,"link",refundId,{
              version:row.version+1, item:orderItemId, candidate:row.candidate_order_item_id,
              payment:result.payment_id, paymentVersion:result.payment_version, amount:row.amount_cents, currency:row.currency,
            }));
          }
          return plan;
        };
        if (key) {
          const command = await executeIdempotentCommand<RefundResult>({
            db, clock, spaceId: space.id, scope: "link_unmatched_refund", idempotencyKey: key,
            actorUserId: userId, credentialNamespace: ctx.credentialNamespace,
            canonicalPayload: { refundId, orderItemId: suppliedTarget, expected, ...(review ? { review } : {}) },
            async verifyAccess() { await resolveActiveSpace(db, userId, space.id); },
            async prepareCommit({ insertIdempotencyStatement, pruneExpiredIdempotencyStatement }) {
              const plan = await prepare();
              return { ...plan, statements: [pruneExpiredIdempotencyStatement,
                insertIdempotencyStatement(refundId, plan.result), ...plan.statements] };
            },
          });
          return { action, ...command.result, idempotent_replay: command.replayed };
        }
        const plan = await prepare();
        await guardedBatch(db, plan.statements, conflict);
        return { action, ...plan.result, idempotent_replay: false };
      }
      const row = await readRefund();
      if (row.reconcile_status !== "needs_review" || row.match_status !==
        (action === "reject_refund_candidate" ? "candidate" : "unmatched")) throw conflict;
      const status = action === "reject_refund_candidate" ? "needs_review" : "reconciled";
      const now = clock.nowIso();
      await guardedBatch(db, [
        ctx.credentialGuard(), spaceWriteGuard(db, space.id, userId),
        ...(review ? [
          batchGuardStatement(db,`EXISTS (SELECT 1 FROM refunds r WHERE r.space_id=? AND r.id=? AND ${posted("r")})`,[space.id,refundId]),
          decision(ctx,space.id,status==="needs_review" ? "reject" : "orphan",refundId,{
            version:row.version+1,candidate:row.candidate_order_item_id,amount:row.amount_cents,currency:row.currency,
          }),
        ] : []),
        db.prepare(`UPDATE refunds SET match_status = 'unmatched', candidate_order_item_id = NULL,
          reconcile_status = ?, version = version + 1, last_write_token = ?, updated_at = ?, manually_edited_at = ?
          WHERE space_id = ? AND id = ? AND version = ?`).bind(status, attemptToken, now, now, space.id, refundId, row.version),
        batchGuardStatement(db, "EXISTS (SELECT 1 FROM refunds WHERE space_id = ? AND id = ? AND last_write_token = ?)",
          [space.id, refundId, attemptToken]),
      ], conflict);
      return { action, space_id: space.id,
        refund: { id: refundId, match_status: "unmatched" as const, candidate_order_item_id: null,
          reconcile_status: status, version: row.version + 1 } };
    }, { isConflictError: (error) => error === conflict });
    return value;
  } catch (error) {
    if (error instanceof OptimisticLockConflictError) throw conflict;
    if (isRefundExternalUniqueError(error)) throw new AuthError(409, "external_refund_already_recorded");
    throw error;
  }
}

export type AdjustAllocationResult = {
  space_id: string;
  payment: {
    id: string;
    version: number;
    reconcile_status: ReconcileStatus;
  };
  order: {
    id: string;
    allocated_payment_cents: number;
    allocated_base_cents: number;
    reconcile_status: ReconcileStatus;
  };
  order_item: {
    id: string;
    allocated_order_cents: number;
    allocated_payment_cents: number;
    allocated_base_cents: number;
    refund_basis_anchor_order_cents: number;
    refund_basis_anchor_base_cents: number;
    allocation_frozen: boolean;
    reconcile_status: ReconcileStatus;
    manually_edited_at: string;
  };
  adjustment: {
    id: string;
    order_item_id: string;
    old_allocated_order_cents: number;
    new_allocated_order_cents: number;
    old_allocated_payment_cents: number;
    new_allocated_payment_cents: number;
    old_allocated_base_cents: number;
    new_allocated_base_cents: number;
    refund_basis_anchor_order_cents: number;
    refund_basis_anchor_base_cents: number;
    reason: string;
    adjusted_by_user_id: string;
    created_at: string;
  };
  affected_reimbursements: readonly AffectedReimbursementSummary[];
};

function assertRefundAllocationFloor(order: bigint, base: bigint, refundedOrder: bigint, refundedBase: bigint) {
  if (order < refundedOrder || base < refundedBase) throw new AuthError(409, "allocation_below_refunded_minimum");
  // An exhausted Order balance cannot retain unrefundable base principal.
  if (order === refundedOrder && base !== refundedBase) throw new AuthError(400, "invalid_allocation_adjustment");
}

type ExplicitImportAllocation = {
  allocated_order_cents: number; allocated_payment_cents: number; allocated_base_cents: number;
};

export async function planImportAllocationAdjustment(
  ctx: ActorContext, space: string, itemId: string, amounts: ExplicitImportAllocation, reason: string, now: string,
) {
  const target = await loadRefundTarget(ctx.db, space, itemId);
  if (!target || !target.allocation_frozen) throw new AuthError(409, "allocation_adjustment_conflict");
  const { db } = ctx;
  const { refundedOrder, refundedPrincipalBase } = await loadRefundSums(db, space, itemId, true);
  const { allocated_order_cents: order, allocated_payment_cents: payment, allocated_base_cents: base } = amounts;
  assertRefundAllocationFloor(BigInt(order), BigInt(base), refundedOrder, refundedPrincipalBase);
  const orderAnchor = safeMinorUnits(refundedOrder);
  const baseAnchor = safeMinorUnits(refundedPrincipalBase);
  const reimbursement = await planOrderItemReimbursementImpact(db, {
    spaceId: space, orderItemId: itemId, nextPostRefundBase: BigInt(base) - refundedPrincipalBase,
    attemptToken: crypto.randomUUID(), nowIso: now, rejectIfBelowReservedOffset: true,
  });
  return [
    ...reimbursement.lockStatements, ...reimbursement.guardStatements,
    batchGuardStatement(db, `EXISTS (SELECT 1 FROM order_items WHERE space_id = ?1 AND id = ?2
      AND allocation_frozen = 1 AND allocated_order_cents = ?3 AND allocated_payment_cents = ?4 AND allocated_base_cents = ?5)
      AND ?6 = (SELECT COALESCE(SUM(amount_cents),0) FROM refunds WHERE space_id = ?1 AND order_item_id = ?2 AND reconcile_status != 'draft_import')
      AND ?7 = (SELECT COALESCE(SUM(principal_base_cents),0) FROM refunds WHERE space_id = ?1 AND order_item_id = ?2 AND reconcile_status != 'draft_import')`,
      [space, itemId, target.allocated_order_cents, target.allocated_payment_cents, target.allocated_base_cents, orderAnchor, baseAnchor]),
    db.prepare(`UPDATE order_items SET allocated_order_cents = ?, allocated_payment_cents = ?, allocated_base_cents = ?,
      refund_basis_anchor_order_cents = ?, refund_basis_anchor_base_cents = ?, version = version + 1,
      updated_at = ?, manually_edited_at = ? WHERE space_id = ? AND id = ?`)
      .bind(order, payment, base, orderAnchor, baseAnchor, now, now, space, itemId),
    db.prepare(`INSERT INTO allocation_adjustments (
      id, space_id, order_item_id, old_allocated_order_cents, new_allocated_order_cents,
      old_allocated_payment_cents, new_allocated_payment_cents, old_allocated_base_cents, new_allocated_base_cents,
      refund_basis_anchor_order_cents, refund_basis_anchor_base_cents, reason, adjusted_by_user_id, created_at
    ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`)
      .bind(crypto.randomUUID(), space, itemId, target.allocated_order_cents, order, target.allocated_payment_cents, payment,
        target.allocated_base_cents, base, orderAnchor, baseAnchor, reason, ctx.userId, now),
    ...reimbursement.mutationStatements,
  ];
}

export interface AdjustAllocationOptions {
  readonly clearItemReviewOnAdjust?: boolean;
}

export async function adjustFrozenAllocation(
  ctx: ActorContext,
  input: Record<string, unknown>,
  options: AdjustAllocationOptions = {},
): Promise<AdjustAllocationResult> {
  const clearItemReview = options.clearItemReviewOnAdjust === true;
  validateFields(input, adjustAllocationInputSchema.properties);
  const orderItemId = readText(input.order_item_id, "order_item_id");
  const reason = readText(input.reason, "reason", 500);
  const hasOrderUpdate = input.allocated_order_cents !== undefined;
  const hasPaymentUpdate = input.allocated_payment_cents !== undefined;
  const hasBaseUpdate = input.allocated_base_cents !== undefined;
  if (!hasOrderUpdate && !hasPaymentUpdate && !hasBaseUpdate) {
    throw new AuthError(400, "missing_allocation_updates");
  }
  const requestedOrder = hasOrderUpdate ? readAmount(input.allocated_order_cents, 0) : null;
  const requestedPayment = hasPaymentUpdate ? readAmount(input.allocated_payment_cents, 0) : null;
  const requestedBase = hasBaseUpdate ? readAmount(input.allocated_base_cents, 0) : null;
  let expectedPaymentVersion: number | null = null;
  if (input.expected_payment_version !== undefined) {
    if (
      typeof input.expected_payment_version !== "number" ||
      !Number.isSafeInteger(input.expected_payment_version) ||
      input.expected_payment_version < 1
    ) {
      throw new AuthError(400, "invalid_expected_payment_version");
    }
    expectedPaymentVersion = input.expected_payment_version;
  }

  const { db, clock, userId } = ctx;
  const conflictError = new AuthError(409, "allocation_adjustment_conflict");

  try {
    const { value } = await runWithOptimisticLockRetry(
      async ({ attemptToken }) => {
        const space = await resolveActiveSpace(db, userId, input.space_id);
        const target = await loadRefundTarget(db, space.id, orderItemId);
        if (!target) {
          throw new AuthError(404, "order_item_not_found");
        }
        if (target.item_reconcile_status === "draft_import" || target.order_reconcile_status === "draft_import" ||
    target.payment_reconcile_status === "draft_import") {
          throw new AuthError(409, "order_item_not_adjustable");
        }
        if (expectedPaymentVersion !== null && target.payment_version !== expectedPaymentVersion) {
          throw conflictError;
        }

        const m1 = await hasBillModel(db);
        const [{ refundedOrder, refundedPrincipalBase }, siblingOrdersRes, siblingItemsRes] = await Promise.all([
          loadRefundSums(db, space.id, orderItemId, m1),
          db.prepare(
            `SELECT id, currency, order_to_payment_rate_num, order_to_payment_rate_den,
                    subtotal_cents, order_discount_cents, shipping_cents,
                    allocated_payment_cents, allocated_base_cents, reconcile_status
             FROM orders
             WHERE space_id = ? AND payment_id = ?
             ORDER BY id ASC`,
          ).bind(space.id, target.payment_id).all<SiblingOrderRow>(),
          db.prepare(
            `SELECT oi.id, oi.order_id, oi.gross_order_cents, oi.allocated_discount_cents,
                    oi.allocated_shipping_cents, oi.allocated_order_cents, oi.allocated_payment_cents,
                    oi.allocated_base_cents, oi.allocation_frozen, oi.is_estimated, oi.reconcile_status
             FROM order_items oi
             JOIN orders o ON o.space_id = oi.space_id AND o.id = oi.order_id
             WHERE oi.space_id = ? AND o.payment_id = ?
             ORDER BY oi.id ASC`,
          ).bind(space.id, target.payment_id).all<SiblingItemRow>(),
        ]);

        const newOrder = requestedOrder ?? BigInt(target.allocated_order_cents);
        const newPayment = requestedPayment ?? BigInt(target.allocated_payment_cents);
        const newBase = requestedBase ?? BigInt(target.allocated_base_cents);

        assertRefundAllocationFloor(newOrder, newBase, refundedOrder, refundedPrincipalBase);

        const newOrderNum = safeMinorUnits(newOrder);
        const newPaymentNum = safeMinorUnits(newPayment);
        const newBaseNum = safeMinorUnits(newBase);
        const anchorOrderNum = safeMinorUnits(refundedOrder);
        const anchorBaseNum = safeMinorUnits(refundedPrincipalBase);

        const siblingOrders = siblingOrdersRes.results;
        const siblingItems = siblingItemsRes.results;

        const orderInputs: ReallocationOrderInput[] = siblingOrders.map((order) => ({
          id: order.id,
          currency: order.currency,
          orderRatio:
            order.order_to_payment_rate_num !== null && order.order_to_payment_rate_den !== null
              ? { num: BigInt(order.order_to_payment_rate_num), den: BigInt(order.order_to_payment_rate_den) }
              : null,
          subtotal: BigInt(order.subtotal_cents),
          orderDiscount: BigInt(order.order_discount_cents),
          shipping: BigInt(order.shipping_cents),
        }));

        const itemInputs: ReallocationItemInput[] = siblingItems.map((item) => ({
          id: item.id,
          orderId: item.order_id,
          grossOrder: BigInt(item.gross_order_cents),
          allocatedDiscount: BigInt(item.allocated_discount_cents),
          allocatedShipping: BigInt(item.allocated_shipping_cents),
          allocatedOrder: item.id === orderItemId ? newOrder : BigInt(item.allocated_order_cents),
          allocatedPayment: item.id === orderItemId ? newPayment : BigInt(item.allocated_payment_cents),
          allocatedBase: item.id === orderItemId ? newBase : BigInt(item.allocated_base_cents),
          allocationFrozen: item.id === orderItemId ? true : item.allocation_frozen === 1,
          isEstimated: item.id === orderItemId && clearItemReview ? false : item.is_estimated === 1,
        }));

        const nextReconcileStatus = computePaymentReconcileStatus({
          paymentAmount: BigInt(target.payment_amount_cents),
          paymentBaseAmount: BigInt(target.payment_base_amount_cents),
          paymentCurrency: target.payment_currency,
          spaceBaseCurrency: space.base_currency,
          platformDiscount: BigInt(target.platform_discount_cents),
          platformFee: BigInt(target.platform_fee_cents),
          orders: orderInputs,
          items: itemInputs,
        });
        const nextPaymentStatus = m1 && !await hasReconciliableFunding(db, space.id, target.payment_id)
          ? "needs_review" : nextReconcileStatus;
        const nextTargetItemReconcileStatus: ReconcileStatus = clearItemReview
          ? "reconciled"
          : nextReconcileStatus;

        let parentOrderPaymentSum = 0n;
        let parentOrderBaseSum = 0n;
        for (const item of itemInputs) {
          if (item.orderId === target.order_id) {
            parentOrderPaymentSum += item.allocatedPayment;
            parentOrderBaseSum += item.allocatedBase;
          }
        }
        const nextParentOrderPayment = safeMinorUnits(parentOrderPaymentSum);
        const nextParentOrderBase = safeMinorUnits(parentOrderBaseSum);

        const nowIso = normalizeUtcTimestamp(clock.now());
        const adjustmentId = crypto.randomUUID();
        const nextPaymentVersion = target.payment_version + 1;
        const nextPostRefundBase = newBase - refundedPrincipalBase;
        const reimbPlan = (await hasReimbursementsTable(db))
          ? await planOrderItemReimbursementImpact(db, {
              spaceId: space.id,
              orderItemId: target.item_id,
              nextPostRefundBase,
              attemptToken,
              nowIso,
              rejectIfBelowReservedOffset: true,
            })
          : null;

        const siblingOrderUpdates: D1PreparedStatement[] = [];
        for (const order of siblingOrders) {
          if (order.id === target.order_id) {
            siblingOrderUpdates.push(
              db.prepare(
                `UPDATE orders
                 SET allocated_payment_cents = ?,
                     allocated_base_cents = ?,
                     reconcile_status = ?,
                     version = version + 1,
                     updated_at = ?
                 WHERE space_id = ? AND id = ?`,
              ).bind(nextParentOrderPayment, nextParentOrderBase, nextReconcileStatus, nowIso, space.id, order.id),
            );
          } else if (order.reconcile_status !== nextReconcileStatus) {
            siblingOrderUpdates.push(
              db.prepare(
                `UPDATE orders
                 SET reconcile_status = ?,
                     version = version + 1,
                     updated_at = ?
                 WHERE space_id = ? AND id = ?`,
              ).bind(nextReconcileStatus, nowIso, space.id, order.id),
            );
          }
        }

        const siblingItemStatusUpdates: D1PreparedStatement[] = [];
        for (const item of siblingItems) {
          if (item.id === orderItemId) continue;
          if (clearItemReview && nextReconcileStatus !== "reconciled") continue;
          if (item.reconcile_status !== nextReconcileStatus) {
            siblingItemStatusUpdates.push(
              db.prepare(
                `UPDATE order_items
                 SET reconcile_status = ?,
                     version = version + 1,
                     updated_at = ?
                 WHERE space_id = ? AND id = ?`,
              ).bind(nextReconcileStatus, nowIso, space.id, item.id),
            );
          }
        }

        const statements: D1PreparedStatement[] = [
          ctx.credentialGuard(),
          spaceWriteGuard(db, space.id, userId),
          batchGuardStatement(
            db,
            `EXISTS (SELECT 1 FROM spaces WHERE id = ? AND base_currency = ?)`,
            [space.id, space.base_currency],
          ),
          db.prepare(
            `UPDATE payments
             SET version = version + 1,
                 last_write_token = ?,
                 reconcile_status = ?,
                 updated_at = ?
             WHERE space_id = ? AND id = ? AND version = ? AND reconcile_status != 'draft_import'`,
          ).bind(attemptToken, nextPaymentStatus, nowIso, space.id, target.payment_id, target.payment_version),
          ...(reimbPlan ? reimbPlan.lockStatements : []),
          batchGuardStatement(
            db,
            `EXISTS (
               SELECT 1 FROM payments
               WHERE space_id = ? AND id = ? AND version = ? AND last_write_token = ?
             )
             AND EXISTS (
               SELECT 1 FROM order_items
               WHERE space_id = ? AND id = ? AND order_id = ?
                 AND allocated_order_cents = ?
                 AND allocated_payment_cents = ?
                 AND allocated_base_cents = ?
                 AND reconcile_status != 'draft_import'
             )
             AND COALESCE((SELECT SUM(amount_cents) FROM refunds WHERE space_id = ? AND order_item_id = ?${m1 ? " AND reconcile_status != 'draft_import'" : ""}), 0) = ?
             AND COALESCE((SELECT SUM(principal_base_cents) FROM refunds WHERE space_id = ? AND order_item_id = ?${m1 ? " AND reconcile_status != 'draft_import'" : ""}), 0) = ?
             AND ? >= COALESCE((SELECT SUM(amount_cents) FROM refunds WHERE space_id = ? AND order_item_id = ?${m1 ? " AND reconcile_status != 'draft_import'" : ""}), 0)
             AND ? >= COALESCE((SELECT SUM(principal_base_cents) FROM refunds WHERE space_id = ? AND order_item_id = ?${m1 ? " AND reconcile_status != 'draft_import'" : ""}), 0)
             AND (
               ? > COALESCE((SELECT SUM(amount_cents) FROM refunds WHERE space_id = ? AND order_item_id = ?${m1 ? " AND reconcile_status != 'draft_import'" : ""}), 0)
               OR ? = COALESCE((SELECT SUM(principal_base_cents) FROM refunds WHERE space_id = ? AND order_item_id = ?${m1 ? " AND reconcile_status != 'draft_import'" : ""}), 0)
             )`,
            [
              space.id, target.payment_id, nextPaymentVersion, attemptToken,
              space.id, target.item_id, target.order_id,
              target.allocated_order_cents, target.allocated_payment_cents, target.allocated_base_cents,
              space.id, target.item_id, anchorOrderNum,
              space.id, target.item_id, anchorBaseNum,
              newOrderNum, space.id, target.item_id,
              newBaseNum, space.id, target.item_id,
              newOrderNum, space.id, target.item_id,
              newBaseNum, space.id, target.item_id,
            ],
          ),
          ...(reimbPlan ? reimbPlan.guardStatements : []),
          db.prepare(
            `UPDATE order_items
             SET allocated_order_cents = ?,
                 allocated_payment_cents = ?,
                 allocated_base_cents = ?,
                 refund_basis_anchor_order_cents = ?,
                 refund_basis_anchor_base_cents = ?,
                 allocation_frozen = 1,
                 is_estimated = CASE WHEN ? = 1 THEN 0 ELSE is_estimated END,
                 reconcile_status = ?,
                 version = version + 1,
                 manually_edited_at = ?,
                 updated_at = ?
             WHERE space_id = ? AND id = ?`,
          ).bind(
            newOrderNum, newPaymentNum, newBaseNum,
            anchorOrderNum, anchorBaseNum,
            clearItemReview ? 1 : 0,
            nextTargetItemReconcileStatus, nowIso, nowIso,
            space.id, target.item_id,
          ),
          db.prepare(
            `INSERT INTO allocation_adjustments (
               id, space_id, order_item_id,
               old_allocated_order_cents, new_allocated_order_cents,
               old_allocated_payment_cents, new_allocated_payment_cents,
               old_allocated_base_cents, new_allocated_base_cents,
               refund_basis_anchor_order_cents, refund_basis_anchor_base_cents,
               reason, adjusted_by_user_id, created_at
             ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
          ).bind(
            adjustmentId, space.id, target.item_id,
            target.allocated_order_cents, newOrderNum,
            target.allocated_payment_cents, newPaymentNum,
            target.allocated_base_cents, newBaseNum,
            anchorOrderNum, anchorBaseNum,
            reason, userId, nowIso,
          ),
          ...siblingOrderUpdates,
          ...siblingItemStatusUpdates,
          ...(m1 ? [paymentFundingGuard(db, space.id, target.payment_id)] : []),
          ...(reimbPlan ? reimbPlan.mutationStatements : []),
        ];

        await guardedBatch(db, statements, conflictError);

        return {
          space_id: space.id,
          payment: {
            id: target.payment_id,
            version: nextPaymentVersion,
            reconcile_status: nextPaymentStatus,
          },
          order: {
            id: target.order_id,
            allocated_payment_cents: nextParentOrderPayment,
            allocated_base_cents: nextParentOrderBase,
            reconcile_status: nextReconcileStatus,
          },
          order_item: {
            id: target.item_id,
            allocated_order_cents: newOrderNum,
            allocated_payment_cents: newPaymentNum,
            allocated_base_cents: newBaseNum,
            refund_basis_anchor_order_cents: anchorOrderNum,
            refund_basis_anchor_base_cents: anchorBaseNum,
            allocation_frozen: true,
            reconcile_status: nextTargetItemReconcileStatus,
            manually_edited_at: nowIso,
          },
          adjustment: {
            id: adjustmentId,
            order_item_id: target.item_id,
            old_allocated_order_cents: target.allocated_order_cents,
            new_allocated_order_cents: newOrderNum,
            old_allocated_payment_cents: target.allocated_payment_cents,
            new_allocated_payment_cents: newPaymentNum,
            old_allocated_base_cents: target.allocated_base_cents,
            new_allocated_base_cents: newBaseNum,
            refund_basis_anchor_order_cents: anchorOrderNum,
            refund_basis_anchor_base_cents: anchorBaseNum,
            reason,
            adjusted_by_user_id: userId,
            created_at: nowIso,
          },
          affected_reimbursements: reimbPlan ? reimbPlan.affectedReimbursements : [],
        };
      },
      {
        maxAttempts: expectedPaymentVersion !== null ? 1 : 3,
        isConflictError: (error) => error === conflictError,
      },
    );
    return value;
  } catch (error) {
    if (error instanceof OptimisticLockConflictError) {
      throw conflictError;
    }
    throw error;
  }
}
