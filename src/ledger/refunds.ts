import { syncConsumableRefundInTx } from "./consumables";
import { syncAssetRefundInTx } from "./fixed-assets";
import { AuthError } from "../auth/identity";
import { assertSpaceWrite } from "../auth/spaces";
import { formatDateInTimeZone, isValidCalendarDate, normalizeUtcTimestamp } from "../platform/clock";
import { sqliteErrorMessage, type LedgerDb, type SqlParam } from "../platform/sqlite";
import { assertBillReferences, assertKeys } from "./bill-model";
import { parseCurrency, resolveActiveSpace, type ActiveSpace, type ActorContext } from "./dictionaries";
import { executeIdempotentCommand, parseIdempotencyKey } from "./idempotency";
import { assertPaymentFundingConservedInTx, hasReconciliableFunding } from "./payment-legs";
import {
  calculateRefundPrincipalBase,
  computePaymentReconcileStatus,
  resolveReceiptFx,
  roundHalfUp,
  safeMinorUnits,
  safeSignedMinorUnits,
  type Ratio,
  type ReallocationItemInput,
  type ReallocationOrderInput,
  type ReconcileStatus,
} from "./purchase-amounts";
import {
  applyOrderItemReimbursementImpactInTx,
  type AffectedReimbursementSummary,
} from "./reimbursements";
import { posted, recordDecisionInTx } from "./review-decisions";

const idSchema = { type: "string", minLength: 1, maxLength: 128 };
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
    space_id: idSchema,
    order_item_id: idSchema,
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

function isRefundExternalUniqueError(error: unknown): boolean {
  const msg = sqliteErrorMessage(error);
  return msg.includes("UNIQUE constraint failed") && (msg.includes("external_refund_no") || msg.includes("uq_refunds_unmatched_external_no"));
}

function loadRefundTarget(db: LedgerDb, spaceId: string, orderItemId: string): RefundTargetRow | undefined {
  return db.get<RefundTargetRow>(
    `SELECT
       oi.id AS item_id, oi.order_id,
       oi.allocated_order_cents, oi.allocated_payment_cents, oi.allocated_base_cents,
       oi.refund_basis_anchor_order_cents, oi.refund_basis_anchor_base_cents,
       oi.allocation_frozen, oi.reconcile_status AS item_reconcile_status,
       o.currency AS order_currency, o.reconcile_status AS order_reconcile_status,
       p.id AS payment_id, p.currency AS payment_currency,
       p.amount_cents AS payment_amount_cents, p.base_amount_cents AS payment_base_amount_cents,
       p.platform_discount_cents, p.platform_fee_cents,
       p.version AS payment_version, p.reconcile_status AS payment_reconcile_status
     FROM order_items oi
     JOIN orders o ON o.space_id = oi.space_id AND o.id = oi.order_id
     JOIN payments p ON p.space_id = o.space_id AND p.id = o.payment_id
     WHERE oi.space_id = ? AND oi.id = ?`,
    spaceId,
    orderItemId,
  );
}

function loadRefundSums(db: LedgerDb, spaceId: string, orderItemId: string) {
  const row = db.get<RefundSumsRow>(
    `SELECT
       COALESCE(SUM(amount_cents), 0) AS refunded_order_cents,
       COALESCE(SUM(principal_base_cents), 0) AS refunded_principal_base_cents
     FROM refunds
     WHERE space_id = ? AND order_item_id = ? AND reconcile_status != 'draft_import'`,
    spaceId,
    orderItemId,
  );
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
    match_status: "matched";
    reconcile_status: "reconciled";
    version: number;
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

function applyMatchedRefundInTx(
  ctx: ActorContext,
  space: ActiveSpace,
  input: MatchedRefundInput,
  existing?: OrphanRefundRow,
  importing = false,
): RefundResult {
  const { db, clock, userId } = ctx;
  const {
    orderItemId,
    refundAmount,
    suppliedBase,
    fxRatio,
    suppliedDate,
    externalRefundNo,
    note,
    explicitCurrency,
    idempotencyKey,
    metadata,
  } = input;

  const target = loadRefundTarget(db, space.id, orderItemId);
  if (!target) throw new AuthError(404, "order_item_not_found");
  if (
    target.item_reconcile_status === "draft_import" ||
    target.order_reconcile_status === "draft_import" ||
    target.payment_reconcile_status === "draft_import"
  ) {
    throw new AuthError(409, "order_item_not_refundable");
  }

  const refundCurrency = explicitCurrency ?? target.order_currency;
  if (refundCurrency !== target.order_currency) {
    throw new AuthError(400, "refund_currency_mismatch");
  }

  if (externalRefundNo !== null) {
    const dup = db.get(
      "SELECT 1 FROM refunds WHERE space_id = ? AND order_item_id = ? AND external_refund_no = ?",
      space.id,
      orderItemId,
      externalRefundNo,
    );
    if (dup) throw new AuthError(409, "external_refund_already_recorded");
  }

  const { refundedOrder: cPrev, refundedPrincipalBase: pPrev } = loadRefundSums(db, space.id, orderItemId);
  const allocatedOrder = BigInt(target.allocated_order_cents);
  const allocatedBase = BigInt(target.allocated_base_cents);
  const anchorOrder = BigInt(target.refund_basis_anchor_order_cents);
  const anchorBase = BigInt(target.refund_basis_anchor_base_cents);

  const cCurr = cPrev + refundAmount;
  if (cCurr > allocatedOrder) throw new AuthError(409, "refund_exceeds_allocated_order");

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
  const actualBase = existing
    ? BigInt(existing.base_amount_cents)
    : sameCurrency
      ? refundAmount
      : appliedRatio
        ? roundHalfUp(refundAmount, appliedRatio)
        : suppliedBase!;
  safeMinorUnits(actualBase);

  const fxSource =
    existing?.fx_source ??
    (sameCurrency ? "same_currency" : suppliedBase !== null ? "actual_settlement" : "manual_ratio");
  const fxGainLossNum = safeSignedMinorUnits(actualBase - principalBase);

  const now = clock.now();
  const nowIso = normalizeUtcTimestamp(now);
  const refundedOn = suppliedDate ?? formatDateInTimeZone(now, space.timezone);
  const refundId = existing?.id ?? crypto.randomUUID();
  const createdAt = existing?.created_at ?? nowIso;
  const nextPaymentVersion = target.payment_version + 1;
  const pCurr = pPrev + principalBase;
  const nextPostRefundBase = allocatedBase - pCurr;

  const principalNum = safeMinorUnits(principalBase);
  const actualNum = safeMinorUnits(actualBase);

  db.run(
    "UPDATE payments SET version = ?, updated_at = ? WHERE space_id = ? AND id = ?",
    nextPaymentVersion,
    nowIso,
    space.id,
    target.payment_id,
  );

  if (existing) {
    db.run(
      `UPDATE refunds
       SET match_status = 'matched', order_item_id = ?, candidate_order_item_id = NULL,
           reconcile_status = 'reconciled', principal_base_cents = ?, fx_gain_loss_base_cents = ?,
           version = version + 1, manually_edited_at = ?, updated_at = ?
       WHERE space_id = ? AND id = ?`,
      target.item_id,
      principalNum,
      fxGainLossNum,
      importing ? null : nowIso,
      nowIso,
      space.id,
      refundId,
    );
  } else {
    db.run(
      `INSERT INTO refunds (
         id, space_id, order_item_id, currency, amount_cents, principal_base_cents,
         base_amount_cents, fx_gain_loss_base_cents, fx_rate_num, fx_rate_den, fx_source,
         refunded_on, external_refund_no, idempotency_key, note, created_by_user_id, created_at,
         channel_account_id, destination_account_id, counterparty_name, original_external_order_no, updated_at
       ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
      refundId,
      space.id,
      target.item_id,
      refundCurrency,
      safeMinorUnits(refundAmount),
      principalNum,
      actualNum,
      fxGainLossNum,
      appliedRatio ? Number(appliedRatio.num) : null,
      appliedRatio ? Number(appliedRatio.den) : null,
      fxSource,
      refundedOn,
      externalRefundNo,
      idempotencyKey!,
      note,
      userId,
      nowIso,
      metadata.channel_account_id,
      metadata.destination_account_id,
      metadata.counterparty_name,
      metadata.original_external_order_no,
      nowIso,
    );
  }

  db.run(
    "UPDATE order_items SET allocation_frozen = 1, version = version + 1, updated_at = ? WHERE space_id = ? AND id = ?",
    nowIso,
    space.id,
    target.item_id,
  );

  syncConsumableRefundInTx(db, space.id, target.item_id, nowIso);
  syncAssetRefundInTx(db, space.id, target.item_id, nowIso, refundedOn);

  const affectedReimbursements = applyOrderItemReimbursementImpactInTx(db, {
    spaceId: space.id,
    orderItemId: target.item_id,
    nextPostRefundBase,
    nowIso,
  });

  db.run(
    "UPDATE spaces SET base_currency_locked = 1, updated_at = ? WHERE id = ? AND base_currency_locked = 0",
    nowIso,
    space.id,
  );

  return {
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
      principal_base_cents: principalNum,
      base_amount_cents: actualNum,
      fx_gain_loss_base_cents: fxGainLossNum,
      fx_rate_num: existing ? existing.fx_rate_num : appliedRatio ? Number(appliedRatio.num) : null,
      fx_rate_den: existing ? existing.fx_rate_den : appliedRatio ? Number(appliedRatio.den) : null,
      fx_source: fxSource,
      refunded_on: refundedOn,
      created_at: createdAt,
      match_status: "matched",
      reconcile_status: "reconciled",
      version: (existing?.version ?? 0) + 1,
    },
    affected_reimbursements: affectedReimbursements,
  };
}

/** Reuse matched refund logic synchronously while posting a staged Refund in an import commit transaction. */
export function applyImportMatchedRefundInTx(
  ctx: ActorContext,
  space: ActiveSpace,
  refundId: string,
  orderItemId: string,
): RefundResult {
  const existing = ctx.db.get<OrphanRefundRow>(
    `${ORPHAN_REFUND_SELECT} WHERE r.space_id = ? AND r.id = ? AND r.reconcile_status = 'draft_import'`,
    space.id,
    refundId,
  );
  if (!existing) throw new AuthError(409, "draft_refund_missing");
  return applyMatchedRefundInTx(
    ctx,
    space,
    {
      orderItemId,
      refundAmount: BigInt(existing.amount_cents),
      suppliedBase: BigInt(existing.base_amount_cents),
      fxRatio: null,
      suppliedDate: existing.refunded_on,
      externalRefundNo: existing.external_refund_no,
      note: null,
      explicitCurrency: existing.currency,
      idempotencyKey: null,
      metadata: existing,
    },
    existing,
    true,
  );
}

function applyOrphanRefundInTx(
  ctx: ActorContext,
  space: ActiveSpace,
  input: Record<string, unknown>,
  metadata: RefundMetadata,
  candidateId: string | null,
  date: string | null,
  externalNo: string | null,
  note: string | null,
  explicitCurrency: string | null,
  key: string,
) {
  const { db, clock, userId } = ctx;
  assertBillReferences(
    db,
    space.id,
    { channelId: metadata.channel_account_id, fundingId: metadata.destination_account_id, itemId: candidateId },
    "active",
  );
  const now = clock.now();
  const nowIso = normalizeUtcTimestamp(now);
  const currency = explicitCurrency ?? space.base_currency;
  const fx = resolveReceiptFx(input, currency === space.base_currency);
  const refund = {
    id: crypto.randomUUID(),
    match_status: candidateId ? ("candidate" as const) : ("unmatched" as const),
    order_item_id: null,
    candidate_order_item_id: candidateId,
    currency,
    ...fx,
    principal_base_cents: fx.base_amount_cents,
    fx_gain_loss_base_cents: 0,
    reconcile_status: "needs_review" as const,
    version: 1,
    refunded_on: date ?? formatDateInTimeZone(now, space.timezone),
    created_at: nowIso,
    channel_account_id: metadata.channel_account_id,
    destination_account_id: metadata.destination_account_id,
  };
  db.run(
    `INSERT INTO refunds (
       space_id, ${Object.keys(refund).join(", ")}, external_refund_no,
       counterparty_name, original_external_order_no, note, idempotency_key, created_by_user_id, updated_at
     ) VALUES (?, ${Object.keys(refund).map(() => "?").join(", ")}, ?, ?, ?, ?, ?, ?, ?)`,
    space.id,
    ...(Object.values(refund) as SqlParam[]),
    externalNo,
    metadata.counterparty_name,
    metadata.original_external_order_no,
    note,
    key,
    userId,
    nowIso,
  );
  db.run(
    "UPDATE spaces SET base_currency_locked = 1, updated_at = ? WHERE id = ? AND base_currency_locked = 0",
    nowIso,
    space.id,
  );
  return {
    resourceId: refund.id,
    result: {
      space_id: space.id,
      refund: { ...refund, base_currency: space.base_currency },
      payment_id: null,
      payment_version: null,
      order_id: null,
      order_item: null,
      affected_reimbursements: [] as readonly AffectedReimbursementSummary[],
    },
  };
}

export function recordRefund(ctx: ActorContext, input: Record<string, unknown>) {
  validateFields(input, refundInputSchema.properties);
  const idempotencyKey = parseIdempotencyKey(input.idempotency_key);
  const { db, clock, userId } = ctx;
  const orderItemId = readOptionalText(input.order_item_id, "order_item_id");
  const candidateId = readOptionalText(input.candidate_order_item_id, "candidate_order_item_id");
  const metadata = refundMetadata(input);
  if (candidateId && orderItemId) throw new AuthError(400, "invalid_arguments");

  const refundAmount = readAmount(input.amount_cents, 1);
  const suppliedBase = input.base_amount_cents == null ? null : readAmount(input.base_amount_cents);
  const fxRatio = readRatio(input.fx_rate_num, input.fx_rate_den);
  const suppliedDate = readDate(input.refunded_on);
  const externalRefundNo = readOptionalText(input.external_refund_no, "external_refund_no");
  const note = readOptionalText(input.note, "note", 500);
  const explicitCurrency = input.currency == null ? null : parseCurrency(input.currency);
  const { space_id, idempotency_key: _ik, ...canonicalPayload } = input;
  const space = resolveActiveSpace(db, userId, space_id);

  try {
    const command = executeIdempotentCommand<RefundResult | ReturnType<typeof applyOrphanRefundInTx>["result"]>({
      db,
      clock,
      spaceId: space.id,
      scope: "record_refund",
      idempotencyKey,
      actorUserId: userId,
      credentialNamespace: ctx.credentialNamespace,
      canonicalPayload,
      verifyAccess: () => {
        ctx.assertCredential();
        assertSpaceWrite(db, space.id, userId);
      },
      run: () => {
        const liveSpace = resolveActiveSpace(db, userId, space.id);
        if (orderItemId) {
          assertBillReferences(db, liveSpace.id, {
            channelId: metadata.channel_account_id,
            fundingId: metadata.destination_account_id,
          });
          const res = applyMatchedRefundInTx(ctx, liveSpace, {
            orderItemId,
            refundAmount,
            suppliedBase,
            fxRatio,
            suppliedDate,
            externalRefundNo,
            note,
            explicitCurrency,
            idempotencyKey,
            metadata,
          });
          return { resourceId: res.refund.id, result: res };
        }
        return applyOrphanRefundInTx(
          ctx,
          liveSpace,
          input,
          metadata,
          candidateId,
          suppliedDate,
          externalRefundNo,
          note,
          explicitCurrency,
          idempotencyKey,
        );
      },
    });
    return { ...command.result, idempotent_replay: command.replayed };
  } catch (error) {
    if (isRefundExternalUniqueError(error)) throw new AuthError(409, "external_refund_already_recorded");
    throw error;
  }
}

export function reviewOrphanRefund(
  ctx: ActorContext,
  spaceId: unknown,
  action: "link_orphan_refund" | "reject_refund_candidate" | "confirm_orphan_refund",
  input: Record<string, unknown>,
  review?: { paymentVersion: number | null },
) {
  assertKeys(
    input,
    action === "link_orphan_refund"
      ? ["refund_id", "order_item_id", "idempotency_key", "expected_version"]
      : ["refund_id", "expected_version"],
  );
  const refundId = readText(input.refund_id, "refund_id");
  const expected = input.expected_version === undefined ? null : Number(readAmount(input.expected_version, 1));
  const key = input.idempotency_key === undefined ? null : parseIdempotencyKey(input.idempotency_key);
  const suppliedTarget = readOptionalText(input.order_item_id, "order_item_id");
  const { db, clock, userId } = ctx;
  const conflict = new AuthError(409, "refund_write_conflict");
  const space = resolveActiveSpace(db, userId, spaceId);

  const readRefundInTx = () => {
    const row = db.get<OrphanRefundRow>("SELECT * FROM refunds WHERE space_id = ? AND id = ?", space.id, refundId);
    if (!row) throw new AuthError(404, "refund_not_found");
    if (row.match_status === "matched" || row.reconcile_status === "draft_import" ||
        (expected !== null && expected !== row.version)) {
      throw conflict;
    }
    return row;
  };

  try {
    if (action === "link_orphan_refund") {
      const executeLink = (): RefundResult => {
        const liveSpace = resolveActiveSpace(db, userId, space.id);
        const row = readRefundInTx();
        const orderItemId = suppliedTarget ?? row.candidate_order_item_id;
        if (!orderItemId) throw new AuthError(400, "invalid_order_item_id");

        if (review) {
          if (row.reconcile_status !== "needs_review") throw conflict;
          const postedOk = db.get(
            `SELECT 1 FROM refunds r WHERE r.space_id = ? AND r.id = ? AND ${posted("r")}`,
            liveSpace.id,
            refundId,
          );
          const targetPosted = db.get(
            `SELECT p.version FROM order_items i
             JOIN orders o ON o.space_id = i.space_id AND o.id = i.order_id
             JOIN payments p ON p.space_id = o.space_id AND p.id = o.payment_id
             WHERE i.space_id = ? AND i.id = ? AND ${posted("i")} AND ${posted("o")} AND ${posted("p")}`,
            liveSpace.id,
            orderItemId,
          ) as { version: number } | undefined;
          if (!postedOk || !targetPosted || targetPosted.version !== review.paymentVersion) throw conflict;
        }

        const result = applyMatchedRefundInTx(
          ctx,
          liveSpace,
          {
            orderItemId,
            refundAmount: BigInt(row.amount_cents),
            suppliedBase: BigInt(row.base_amount_cents),
            fxRatio: null,
            suppliedDate: row.refunded_on,
            externalRefundNo: row.external_refund_no,
            note: null,
            explicitCurrency: row.currency,
            idempotencyKey: null,
            metadata: row,
          },
          row,
        );

        if (review) {
          recordDecisionInTx(ctx, liveSpace.id, "link", refundId, {
            version: row.version + 1,
            item: orderItemId,
            candidate: row.candidate_order_item_id,
            payment: result.payment_id,
            paymentVersion: result.payment_version,
            amount: row.amount_cents,
            currency: row.currency,
          });
        }
        return result;
      };

      if (key) {
        const command = executeIdempotentCommand<RefundResult>({
          db,
          clock,
          spaceId: space.id,
          scope: "link_unmatched_refund",
          idempotencyKey: key,
          actorUserId: userId,
          credentialNamespace: ctx.credentialNamespace,
          canonicalPayload: { refundId, orderItemId: suppliedTarget, expected, ...(review ? { review } : {}) },
          verifyAccess: () => {
            ctx.assertCredential();
            assertSpaceWrite(db, space.id, userId, null, null, conflict);
          },
          run: () => {
            const res = executeLink();
            return { resourceId: refundId, result: res };
          },
        });
        return { action, ...command.result, idempotent_replay: command.replayed };
      }

      const res = db.tx(() => {
        ctx.assertCredential();
        assertSpaceWrite(db, space.id, userId, null, null, conflict);
        return executeLink();
      });
      return { action, ...res, idempotent_replay: false };
    }

    return db.tx(() => {
      ctx.assertCredential();
      assertSpaceWrite(db, space.id, userId, null, null, conflict);
      const row = readRefundInTx();
      if (
        row.reconcile_status !== "needs_review" ||
        row.match_status !== (action === "reject_refund_candidate" ? "candidate" : "unmatched")
      ) {
        throw conflict;
      }
      if (review) {
        const ok = db.get(
          `SELECT 1 FROM refunds r WHERE r.space_id = ? AND r.id = ? AND ${posted("r")}`,
          space.id,
          refundId,
        );
        if (!ok) throw conflict;
      }
      const status = action === "reject_refund_candidate" ? ("needs_review" as const) : ("reconciled" as const);
      const now = clock.nowIso();
      db.run(
        `UPDATE refunds
         SET match_status = 'unmatched', candidate_order_item_id = NULL,
             reconcile_status = ?, version = version + 1, updated_at = ?, manually_edited_at = ?
         WHERE space_id = ? AND id = ? AND version = ?`,
        status,
        now,
        now,
        space.id,
        refundId,
        row.version,
      );
      if (review) {
        recordDecisionInTx(ctx, space.id, status === "needs_review" ? "reject" : "orphan", refundId, {
          version: row.version + 1,
          candidate: row.candidate_order_item_id,
          amount: row.amount_cents,
          currency: row.currency,
        });
      }
      return {
        action,
        space_id: space.id,
        refund: {
          id: refundId,
          match_status: "unmatched" as const,
          candidate_order_item_id: null,
          reconcile_status: status,
          version: row.version + 1,
        },
      };
    });
  } catch (error) {
    if (isRefundExternalUniqueError(error)) throw new AuthError(409, "external_refund_already_recorded");
    throw error;
  }
}

export type AdjustAllocationResult = {
  space_id: string;
  payment: { id: string; version: number; reconcile_status: ReconcileStatus };
  order: { id: string; allocated_payment_cents: number; allocated_base_cents: number; reconcile_status: ReconcileStatus };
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
  if (order === refundedOrder && base !== refundedBase) throw new AuthError(400, "invalid_allocation_adjustment");
}

type ExplicitImportAllocation = {
  allocated_order_cents: number;
  allocated_payment_cents: number;
  allocated_base_cents: number;
};

export function applyImportAllocationAdjustmentInTx(
  ctx: ActorContext,
  space: string,
  itemId: string,
  amounts: ExplicitImportAllocation,
  reason: string,
  now: string,
): void {
  const { db } = ctx;
  const target = loadRefundTarget(db, space, itemId);
  if (!target || !target.allocation_frozen) throw new AuthError(409, "allocation_adjustment_conflict");
  const { refundedOrder, refundedPrincipalBase } = loadRefundSums(db, space, itemId);
  const { allocated_order_cents: order, allocated_payment_cents: payment, allocated_base_cents: base } = amounts;
  assertRefundAllocationFloor(BigInt(order), BigInt(base), refundedOrder, refundedPrincipalBase);
  const orderAnchor = safeMinorUnits(refundedOrder);
  const baseAnchor = safeMinorUnits(refundedPrincipalBase);

  db.run(
    `UPDATE order_items
     SET allocated_order_cents = ?, allocated_payment_cents = ?, allocated_base_cents = ?,
         refund_basis_anchor_order_cents = ?, refund_basis_anchor_base_cents = ?,
         version = version + 1, updated_at = ?, manually_edited_at = ?
     WHERE space_id = ? AND id = ?`,
    order,
    payment,
    base,
    orderAnchor,
    baseAnchor,
    now,
    now,
    space,
    itemId,
  );
  db.run(
    `INSERT INTO allocation_adjustments (
       id, space_id, order_item_id, old_allocated_order_cents, new_allocated_order_cents,
       old_allocated_payment_cents, new_allocated_payment_cents, old_allocated_base_cents, new_allocated_base_cents,
       refund_basis_anchor_order_cents, refund_basis_anchor_base_cents, reason, adjusted_by_user_id, created_at
     ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
    crypto.randomUUID(),
    space,
    itemId,
    target.allocated_order_cents,
    order,
    target.allocated_payment_cents,
    payment,
    target.allocated_base_cents,
    base,
    orderAnchor,
    baseAnchor,
    reason,
    ctx.userId,
    now,
  );
  applyOrderItemReimbursementImpactInTx(db, {
    spaceId: space,
    orderItemId: itemId,
    nextPostRefundBase: BigInt(base) - refundedPrincipalBase,
    nowIso: now,
  });
}

export interface AdjustAllocationOptions {
  readonly clearItemReviewOnAdjust?: boolean;
}

export function adjustFrozenAllocation(
  ctx: ActorContext,
  input: Record<string, unknown>,
  options: AdjustAllocationOptions = {},
): AdjustAllocationResult {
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
  const space = resolveActiveSpace(db, userId, input.space_id);

  return db.tx(() => {
    ctx.assertCredential();
    assertSpaceWrite(db, space.id, userId, null, null, conflictError);
    const liveSpace = resolveActiveSpace(db, userId, space.id);
    const target = loadRefundTarget(db, liveSpace.id, orderItemId);
    if (!target) throw new AuthError(404, "order_item_not_found");
    if (
      target.item_reconcile_status === "draft_import" ||
      target.order_reconcile_status === "draft_import" ||
      target.payment_reconcile_status === "draft_import"
    ) {
      throw new AuthError(409, "order_item_not_adjustable");
    }
    if (expectedPaymentVersion !== null && target.payment_version !== expectedPaymentVersion) {
      throw conflictError;
    }

    const { refundedOrder, refundedPrincipalBase } = loadRefundSums(db, liveSpace.id, orderItemId);
    const siblingOrders = db.all<SiblingOrderRow>(
      `SELECT id, currency, order_to_payment_rate_num, order_to_payment_rate_den,
              subtotal_cents, order_discount_cents, shipping_cents,
              allocated_payment_cents, allocated_base_cents, reconcile_status
       FROM orders WHERE space_id = ? AND payment_id = ? ORDER BY id ASC`,
      liveSpace.id,
      target.payment_id,
    );
    const siblingItems = db.all<SiblingItemRow>(
      `SELECT oi.id, oi.order_id, oi.gross_order_cents, oi.allocated_discount_cents,
              oi.allocated_shipping_cents, oi.allocated_order_cents, oi.allocated_payment_cents,
              oi.allocated_base_cents, oi.allocation_frozen, oi.is_estimated, oi.reconcile_status
       FROM order_items oi
       JOIN orders o ON o.space_id = oi.space_id AND o.id = oi.order_id
       WHERE oi.space_id = ? AND o.payment_id = ? ORDER BY oi.id ASC`,
      liveSpace.id,
      target.payment_id,
    );

    const newOrder = requestedOrder ?? BigInt(target.allocated_order_cents);
    const newPayment = requestedPayment ?? BigInt(target.allocated_payment_cents);
    const newBase = requestedBase ?? BigInt(target.allocated_base_cents);

    assertRefundAllocationFloor(newOrder, newBase, refundedOrder, refundedPrincipalBase);

    const newOrderNum = safeMinorUnits(newOrder);
    const newPaymentNum = safeMinorUnits(newPayment);
    const newBaseNum = safeMinorUnits(newBase);
    const anchorOrderNum = safeMinorUnits(refundedOrder);
    const anchorBaseNum = safeMinorUnits(refundedPrincipalBase);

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
      spaceBaseCurrency: liveSpace.base_currency,
      platformDiscount: BigInt(target.platform_discount_cents),
      platformFee: BigInt(target.platform_fee_cents),
      orders: orderInputs,
      items: itemInputs,
    });
    const nextPaymentStatus: ReconcileStatus = !hasReconciliableFunding(db, liveSpace.id, target.payment_id)
      ? "needs_review"
      : nextReconcileStatus;
    const nextTargetItemReconcileStatus: ReconcileStatus = clearItemReview ? "reconciled" : nextReconcileStatus;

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

    db.run(
      "UPDATE payments SET version = ?, reconcile_status = ?, updated_at = ? WHERE space_id = ? AND id = ?",
      nextPaymentVersion,
      nextPaymentStatus,
      nowIso,
      liveSpace.id,
      target.payment_id,
    );

    db.run(
      `UPDATE order_items
       SET allocated_order_cents = ?, allocated_payment_cents = ?, allocated_base_cents = ?,
           refund_basis_anchor_order_cents = ?, refund_basis_anchor_base_cents = ?,
           allocation_frozen = 1, is_estimated = CASE WHEN ? = 1 THEN 0 ELSE is_estimated END,
           reconcile_status = ?, version = version + 1, manually_edited_at = ?, updated_at = ?
       WHERE space_id = ? AND id = ?`,
      newOrderNum,
      newPaymentNum,
      newBaseNum,
      anchorOrderNum,
      anchorBaseNum,
      clearItemReview ? 1 : 0,
      nextTargetItemReconcileStatus,
      nowIso,
      nowIso,
      liveSpace.id,
      target.item_id,
    );

    db.run(
      `INSERT INTO allocation_adjustments (
         id, space_id, order_item_id,
         old_allocated_order_cents, new_allocated_order_cents,
         old_allocated_payment_cents, new_allocated_payment_cents,
         old_allocated_base_cents, new_allocated_base_cents,
         refund_basis_anchor_order_cents, refund_basis_anchor_base_cents,
         reason, adjusted_by_user_id, created_at
       ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
      adjustmentId,
      liveSpace.id,
      target.item_id,
      target.allocated_order_cents,
      newOrderNum,
      target.allocated_payment_cents,
      newPaymentNum,
      target.allocated_base_cents,
      newBaseNum,
      anchorOrderNum,
      anchorBaseNum,
      reason,
      userId,
      nowIso,
    );

    for (const order of siblingOrders) {
      if (order.id === target.order_id) {
        db.run(
          `UPDATE orders SET allocated_payment_cents = ?, allocated_base_cents = ?,
             reconcile_status = ?, version = version + 1, updated_at = ?
           WHERE space_id = ? AND id = ?`,
          nextParentOrderPayment,
          nextParentOrderBase,
          nextReconcileStatus,
          nowIso,
          liveSpace.id,
          order.id,
        );
      } else if (order.reconcile_status !== nextReconcileStatus) {
        db.run(
          "UPDATE orders SET reconcile_status = ?, version = version + 1, updated_at = ? WHERE space_id = ? AND id = ?",
          nextReconcileStatus,
          nowIso,
          liveSpace.id,
          order.id,
        );
      }
    }

    for (const item of siblingItems) {
      if (item.id === orderItemId) continue;
      if (clearItemReview && nextReconcileStatus !== "reconciled") continue;
      if (item.reconcile_status !== nextReconcileStatus) {
        db.run(
          "UPDATE order_items SET reconcile_status = ?, version = version + 1, updated_at = ? WHERE space_id = ? AND id = ?",
          nextReconcileStatus,
          nowIso,
          liveSpace.id,
          item.id,
        );
      }
    }

    assertPaymentFundingConservedInTx(db, liveSpace.id, target.payment_id, conflictError);
    const affectedReimbursements = applyOrderItemReimbursementImpactInTx(db, {
      spaceId: liveSpace.id,
      orderItemId: target.item_id,
      nextPostRefundBase: newBase - refundedPrincipalBase,
      nowIso,
    });

    return {
      space_id: liveSpace.id,
      payment: { id: target.payment_id, version: nextPaymentVersion, reconcile_status: nextPaymentStatus },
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
      affected_reimbursements: affectedReimbursements,
    };
  });
}
