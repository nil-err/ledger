import { hasImportReconcileSchema, listSourceRecords, resolveSourceConflict } from "./import-batches";
import { assertKeys, hasBillModel, optionalText, readText } from "./bill-model";
import { completeIncomeAccount, INCOME_SELECT, type IncomeRow } from "./incomes";
import {
  buildPaymentLegs, fundingAccountsGuard, insertPaymentLegs, legTotals, loadPaymentLegs, parsePaymentLegs,
  hasReconciliableFunding, paymentFundingGuard, type PaymentLeg,
} from "./payment-legs";
import { AuthError, guardedBatch } from "../auth/identity";
import { spaceWriteGuard } from "../auth/spaces";
import { normalizeUtcTimestamp, type CalendarDate } from "../platform/clock";
import {
  batchGuardStatement,
  OptimisticLockConflictError,
  runWithOptimisticLockRetry,
} from "../platform/d1";
import { resolveActiveSpace, type ActorContext } from "./dictionaries";
import {
  computeExpectedPayment,
  computePaymentReconcileStatus,
  safeMinorUnits,
  safeSignedMinorUnits,
  type ReallocationItemInput,
  type ReallocationOrderInput,
  type ReconcileStatus,
} from "./purchase-amounts";
import { ACCOUNTING_TYPES, type AccountingType } from "./queries";
import {
  adjustFrozenAllocation,
  ORPHAN_REFUND_SELECT,
  reviewOrphanRefund,
  type AdjustAllocationResult,
} from "./refunds";
import {
  getReimbursement,
  hasReimbursementsTable,
  planOrderItemReimbursementImpact,
  updateReimbursement,
  type AffectedReimbursementSummary,
  type ReimbursementRecord,
  type ReimbursementStatus,
} from "./reimbursements";

export const REVIEW_QUEUE_TYPES = [
  "order_items",
  "payments",
  "reimbursements",
  "refunds",
  "incomes",
  "source_conflicts",
] as const;
export type ReviewQueueType = (typeof REVIEW_QUEUE_TYPES)[number];

export const REVIEW_ACTIONS = [
  "list",
  "resolve_item",
  "adjust_frozen_allocation",
  "confirm_payment_reconciled",
  "resolve_reimbursement_excess_hint",
  "link_orphan_refund",
  "reject_refund_candidate",
  "confirm_orphan_refund",
  "complete_income_account",
  "complete_payment_funding",
  "resolve_source_conflict",
] as const;
export type ReviewAction = (typeof REVIEW_ACTIONS)[number];

export type ReviewItemReason =
  | "estimated_item"
  | "frozen_allocation_review"
  | "payment_allocation_mismatch"
  | "order_needs_review"
  | "item_needs_review";

export type ReviewPaymentReason =
  | "allocation_sum_mismatch"
  | "expected_payment_mismatch"
  | "has_estimated_items"
  | "has_frozen_items"
  | "manual_review_required"
  | "missing_funding_account";

export type ReviewReimbursementAlertKind =
  | "draft_claim_excess"
  | "submitted_claim_excess"
  | "over_reimbursed";

const SQL_IN_CHUNK_SIZE = 40;
export const resolveReviewItemInputSchema = {
  type: "object",
  properties: {
    action: { type: "string", enum: [...REVIEW_ACTIONS] },
    space_id: { type: "string" },
    type: { type: "string", enum: [...REVIEW_QUEUE_TYPES] },
    order_item_id: { type: "string" },
    payment_id: { type: "string" },
    reimbursement_id: { type: "string" },
    title: { type: "string" },
    category_id: { type: "string" },
    accounting_type: { type: "string", enum: [...ACCOUNTING_TYPES] },
    note: { type: ["string", "null"] },
    reason: { type: "string" },
    allocated_order_cents: { type: "integer" },
    allocated_payment_cents: { type: "integer" },
    allocated_base_cents: { type: "integer" },
    expected_payment_version: { type: "integer" },
    items: { type: "array", items: { type: "object" } },
    expected_version: { type: "integer" },
    refund_id: { type: "string" },
    income_id: { type: "string" },
    idempotency_key: { type: "string" },
    destination_account_id: { type: "string" },
    beneficiary_id: { type: ["string", "null"] },
    reconcile_note: { type: ["string", "null"] },
    funding_account_id: { type: "string" },
    payment_legs: { type: "array", items: { type: "object" } },
    source_record_id: { type: "string" },
    resolution: { type: "string", enum: ["keep_existing", "apply_incoming"] },
  },
  required: ["action"],
  additionalProperties: false,
} as const;

export interface ReviewQueueOrderItem {
  readonly order_item_id: string;
  readonly order_id: string;
  readonly payment_id: string;
  readonly payment_version: number;
  readonly merchant_name: string;
  readonly title: string;
  readonly category_id: string;
  readonly category_name: string;
  readonly parent_category_id: string | null;
  readonly parent_category_name: string | null;
  readonly accounting_type: AccountingType;
  readonly quantity: number;
  readonly order_currency: string;
  readonly payment_currency: string;
  readonly base_currency: string;
  readonly gross_order_cents: number;
  readonly allocated_order_cents: number;
  readonly allocated_payment_cents: number;
  readonly allocated_base_cents: number;
  readonly refund_basis_anchor_order_cents: number;
  readonly refund_basis_anchor_base_cents: number;
  readonly refunded_order_cents: number;
  readonly refunded_principal_base_cents: number;
  readonly allocation_frozen: boolean;
  readonly is_estimated: boolean;
  readonly reconcile_status: ReconcileStatus;
  readonly item_reconcile_status: ReconcileStatus;
  readonly order_reconcile_status: ReconcileStatus;
  readonly payment_reconcile_status: ReconcileStatus;
  readonly paid_on: CalendarDate;
  readonly ordered_on: CalendarDate;
  readonly note: string | null;
  readonly reconcile_note: string | null;
  readonly reasons: readonly ReviewItemReason[];
  readonly reason_labels: readonly string[];
  readonly recommended_actions: readonly ("resolve_item" | "adjust_frozen_allocation")[];
}

export interface ReviewQueuePaymentItemSummary {
  readonly order_item_id: string;
  readonly order_id: string;
  readonly merchant_name: string;
  readonly title: string;
  readonly category_id: string;
  readonly category_name: string;
  readonly accounting_type: AccountingType;
  readonly order_currency: string;
  readonly allocated_order_cents: number;
  readonly allocated_payment_cents: number;
  readonly allocated_base_cents: number;
  readonly refunded_order_cents: number;
  readonly refunded_principal_base_cents: number;
  readonly allocation_frozen: boolean;
  readonly is_estimated: boolean;
  readonly reconcile_status: ReconcileStatus;
}

export interface ReviewQueuePayment {
  readonly payment_legs?: readonly PaymentLeg[];
  readonly payment_id: string;
  readonly version: number;
  readonly paid_on: CalendarDate;
  readonly paid_at: string;
  readonly funding_account_id: string | null;
  readonly funding_account_name: string | null;
  readonly channel_account_id: string | null;
  readonly channel_account_name: string | null;
  readonly external_payment_no: string | null;
  readonly currency: string;
  readonly base_currency: string;
  readonly amount_cents: number;
  readonly base_amount_cents: number;
  readonly platform_discount_cents: number;
  readonly platform_fee_cents: number;
  readonly expected_payment_cents: number;
  readonly items_allocated_payment_cents: number;
  readonly items_allocated_base_cents: number;
  readonly payment_diff_cents: number;
  readonly base_diff_cents: number;
  readonly expected_payment_diff_cents: number;
  readonly order_count: number;
  readonly estimated_item_count: number;
  readonly frozen_item_count: number;
  readonly can_confirm_reconciled: boolean;
  readonly reconcile_status: "needs_review";
  readonly reconcile_note: string | null;
  readonly reasons: readonly ReviewPaymentReason[];
  readonly reason_labels: readonly string[];
  readonly items: readonly ReviewQueuePaymentItemSummary[];
}

export interface ReviewQueueReimbursementItem {
  readonly order_item_id: string;
  readonly order_item_title: string;
  readonly merchant_name: string;
  readonly paid_on: CalendarDate;
  readonly allocated_base_cents: number;
  readonly refunded_principal_base_cents: number;
  readonly post_refund_base_cents: number;
  readonly claimed_base_cents: number;
  readonly reimbursed_base_cents: number;
  readonly over_reimbursed_base_cents: number;
  readonly unapplied_reserved_offset_base_cents: number;
  readonly available_over_reimbursed_base_cents: number;
  readonly other_non_draft_claimed_base_cents: number;
  readonly max_claimable_base_cents: number;
}

export interface ReviewQueueReimbursement {
  readonly reimbursement_id: string;
  readonly title: string;
  readonly status: ReimbursementStatus;
  readonly version: number;
  readonly claimant_user_id: string;
  readonly claimant_display_name: string;
  readonly base_currency: string;
  readonly claim_excess_flagged: boolean;
  readonly over_reimbursed_base_cents: number;
  readonly unapplied_reserved_offset_base_cents: number;
  readonly available_over_reimbursed_base_cents: number;
  readonly total_claimed_base_cents: number;
  readonly total_reimbursed_base_cents: number;
  readonly alert_kind: ReviewReimbursementAlertKind;
  readonly guidance: string;
  readonly recommended_tool: "resolve_review_item" | "manage_reimbursement";
  readonly recommended_action:
    | "resolve_reimbursement_excess_hint"
    | "return_to_draft"
    | "record_adjustment";
  readonly items: readonly ReviewQueueReimbursementItem[];
}

export interface ReviewQueueCounts {
  readonly order_items: number;
  readonly source_conflicts?: number;
  readonly refunds?: number;
  readonly incomes?: number;
  readonly estimated_items: number;
  readonly frozen_items: number;
  readonly payments: number;
  readonly reimbursements: number;
  readonly claim_excess_reimbursements: number;
  readonly over_reimbursed_reimbursements: number;
}

export type ReviewQueueResult = {
  readonly space_id: string;
  readonly base_currency: string;
  readonly timezone: string;
  readonly filter_type: ReviewQueueType | null;
  readonly total_count: number;
  readonly counts: ReviewQueueCounts;
  readonly order_items: readonly ReviewQueueOrderItem[];
  readonly payments: readonly ReviewQueuePayment[];
  readonly reimbursements: readonly ReviewQueueReimbursement[];
  readonly source_conflicts?: readonly Record<string, unknown>[];
  readonly refunds?: readonly Record<string, unknown>[];
  readonly incomes?: readonly IncomeRow[];
};

export type ResolveItemResult = {
  readonly action: "resolve_item";
  readonly space_id: string;
  readonly payment: {
    readonly id: string;
    readonly version: number;
    readonly reconcile_status: ReconcileStatus;
  };
  readonly order: {
    readonly id: string;
    readonly allocated_payment_cents: number;
    readonly allocated_base_cents: number;
    readonly reconcile_status: ReconcileStatus;
  };
  readonly order_item: {
    readonly id: string;
    readonly order_id: string;
    readonly title: string;
    readonly category_id: string;
    readonly accounting_type: AccountingType;
    readonly note: string | null;
    readonly allocated_order_cents: number;
    readonly allocated_payment_cents: number;
    readonly allocated_base_cents: number;
    readonly allocation_frozen: boolean;
    readonly is_estimated: boolean;
    readonly reconcile_status: ReconcileStatus;
    readonly manually_edited_at: string;
  };
  readonly cleared_order_ids: readonly string[];
  readonly payment_cleared: boolean;
  readonly affected_reimbursements: readonly AffectedReimbursementSummary[];
};

export type AdjustFrozenAllocationReviewResult = AdjustAllocationResult & {
  readonly action: "adjust_frozen_allocation";
};

export type ConfirmPaymentReconciledResult = {
  readonly action: "confirm_payment_reconciled";
  readonly space_id: string;
  readonly payment: {
    readonly id: string;
    readonly version: number;
    readonly reconcile_status: "reconciled";
    readonly reconcile_note: string;
    readonly manually_edited_at: string;
  };
  readonly cleared_order_count: number;
  readonly cleared_item_count: number;
};

export type ResolveReimbursementExcessHintResult = {
  readonly action: "resolve_reimbursement_excess_hint";
  readonly space_id: string;
  readonly updated: boolean;
  readonly resolved: boolean;
  readonly guidance: string;
  readonly next_step: {
    readonly tool: "manage_reimbursement" | "resolve_review_item" | null;
    readonly action: string | null;
    readonly params: Record<string, unknown>;
  };
  readonly reimbursement: ReimbursementRecord;
};

export type ResolveReviewItemResult =
  | Awaited<ReturnType<typeof resolveSourceConflict>>
  | ResolveItemResult
  | AdjustFrozenAllocationReviewResult
  | ConfirmPaymentReconciledResult
  | ResolveReimbursementExcessHintResult
  | Awaited<ReturnType<typeof reviewOrphanRefund>>
  | Awaited<ReturnType<typeof completeIncomeAccount>>
  | Awaited<ReturnType<typeof completePaymentFunding>>;

interface ReviewItemDbRow {
  order_item_id: string;
  order_id: string;
  payment_id: string;
  payment_version: number;
  merchant_name: string;
  title: string;
  category_id: string;
  category_name: string;
  parent_category_id: string | null;
  parent_category_name: string | null;
  accounting_type: AccountingType;
  quantity: number;
  order_currency: string;
  payment_currency: string;
  gross_order_cents: number;
  allocated_order_cents: number;
  allocated_payment_cents: number;
  allocated_base_cents: number;
  refund_basis_anchor_order_cents: number;
  refund_basis_anchor_base_cents: number;
  refunded_order_cents: number;
  refunded_principal_base_cents: number;
  allocation_frozen: number;
  is_estimated: number;
  item_reconcile_status: ReconcileStatus;
  order_reconcile_status: ReconcileStatus;
  payment_reconcile_status: ReconcileStatus;
  paid_on: string;
  ordered_on: string;
  note: string | null;
  reconcile_note: string | null;
}

interface PaymentHeadDbRow {
  id: string;
  version: number;
  paid_on: string;
  paid_at: string;
  funding_account_id: string | null;
  funding_account_name: string | null;
  channel_account_id: string | null;
  channel_account_name: string | null;
  external_payment_no: string | null;
  currency: string;
  amount_cents: number;
  base_amount_cents: number;
  platform_discount_cents: number;
  platform_fee_cents: number;
  reconcile_status: "reconciled" | "needs_review" | "draft_import";
  reconcile_note: string | null;
}

interface PaymentOrderDbRow {
  id: string;
  payment_id: string;
  merchant_name: string;
  currency: string;
  order_to_payment_rate_num: number | null;
  order_to_payment_rate_den: number | null;
  subtotal_cents: number;
  order_discount_cents: number;
  shipping_cents: number;
  allocated_payment_cents: number;
  allocated_base_cents: number;
  reconcile_status: ReconcileStatus;
}

interface PaymentOrderItemDbRow {
  id: string;
  order_id: string;
  payment_id: string;
  merchant_name: string;
  title: string;
  category_id: string;
  category_name: string;
  accounting_type: AccountingType;
  order_currency: string;
  gross_order_cents: number;
  allocated_discount_cents: number;
  allocated_shipping_cents: number;
  allocated_order_cents: number;
  allocated_payment_cents: number;
  allocated_base_cents: number;
  refunded_order_cents: number;
  refunded_principal_base_cents: number;
  allocation_frozen: number;
  is_estimated: number;
  reconcile_status: ReconcileStatus;
}

interface ReimbHeadDbRow {
  id: string;
  title: string;
  status: ReimbursementStatus;
  version: number;
  claimant_user_id: string;
  claimant_display_name: string;
  claim_excess_flagged: number;
  over_reimbursed_base_cents: number;
}

interface ReimbItemDbRow {
  reimbursement_id: string;
  order_item_id: string;
  order_item_title: string;
  merchant_name: string;
  paid_on: string;
  allocated_base_cents: number;
  refunded_principal_base_cents: number;
  claimed_base_cents: number;
  reimbursed_base_cents: number;
  over_reimbursed_base_cents: number;
}

interface ReimbAdjDbRow {
  reimbursement_id: string;
  order_item_id: string;
  adjustment_type: "cash_return" | "next_claim_offset";
  status: "reserved" | "applied" | "cancelled";
  amount_base_cents: number;
  applied_base_cents: number;
}

interface LinkedNonDraftClaimDbRow {
  reimbursement_id: string;
  order_item_id: string;
  status: ReimbursementStatus;
  claimed_base_cents: number;
}

interface ResolveItemTargetRow {
  item_id: string;
  order_id: string;
  title: string;
  category_id: string;
  accounting_type: AccountingType;
  note: string | null;
  gross_order_cents: number;
  allocated_discount_cents: number;
  allocated_shipping_cents: number;
  allocated_order_cents: number;
  allocated_payment_cents: number;
  allocated_base_cents: number;
  refund_basis_anchor_order_cents: number;
  refund_basis_anchor_base_cents: number;
  allocation_frozen: number;
  is_estimated: number;
  item_reconcile_status: "reconciled" | "needs_review" | "draft_import";
  order_reconcile_status: "reconciled" | "needs_review" | "draft_import";
  payment_id: string;
  payment_currency: string;
  payment_amount_cents: number;
  payment_base_amount_cents: number;
  platform_discount_cents: number;
  platform_fee_cents: number;
  payment_version: number;
  payment_reconcile_status: "reconciled" | "needs_review" | "draft_import";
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

const ITEM_REASON_LABELS: Readonly<Record<ReviewItemReason, string>> = {
  estimated_item: "估算明细待补齐确认",
  frozen_allocation_review: "分摊已冻结，调整分摊额须走显式审计调整",
  payment_allocation_mismatch: "所属支付存在分摊差额",
  order_needs_review: "所属订单待核对",
  item_needs_review: "明细待人工核对",
};

const PAYMENT_REASON_LABELS: Readonly<Record<ReviewPaymentReason, string>> = {
  allocation_sum_mismatch: "支付实付额与子明细合计存在差额",
  expected_payment_mismatch: "支付实付额与订单理论应付额不一致",
  has_estimated_items: "包含未转精确的估算明细",
  has_frozen_items: "包含已冻结分摊的明细",
  missing_funding_account: "待补资金账户",
  manual_review_required: "待人工复核确认",
};

function assertAllowedKeys(
  value: unknown,
  allowed: readonly string[],
): Record<string, unknown> {
  if (!value || typeof value !== "object" || Array.isArray(value)) {
    throw new AuthError(400, "invalid_arguments");
  }
  const set = new Set(allowed);
  for (const key of Object.keys(value)) {
    if (!set.has(key)) {
      throw new AuthError(400, "invalid_arguments");
    }
  }
  return value as Record<string, unknown>;
}

function readRequiredText(value: unknown, errorCode: string, maxLength = 128): string {
  if (typeof value !== "string" || !value.trim() || value.trim().length > maxLength) {
    throw new AuthError(400, errorCode);
  }
  return value.trim();
}

function readOptionalNullableNote(value: unknown): string | null | undefined {
  if (value === undefined) return undefined;
  if (value === null) return null;
  if (typeof value !== "string") throw new AuthError(400, "invalid_note");
  const trimmed = value.trim();
  if (trimmed.length > 500) throw new AuthError(400, "invalid_note");
  return trimmed || null;
}

function readAmount(value: unknown): bigint {
  if (typeof value !== "number" || !Number.isSafeInteger(value) || value < 0) {
    throw new AuthError(400, "invalid_amount");
  }
  return BigInt(value);
}

function readOptionalPositiveInt(value: unknown, errorCode: string): number | null {
  if (value === undefined) return null;
  if (typeof value !== "number" || !Number.isSafeInteger(value) || value < 1) {
    throw new AuthError(400, errorCode);
  }
  return value;
}

function readAccountingType(value: unknown): AccountingType {
  const matched = ACCOUNTING_TYPES.find((candidate) => candidate === value);
  if (!matched) throw new AuthError(400, "invalid_accounting_type");
  return matched;
}

function parseOptionalReviewType(value: unknown): ReviewQueueType | null {
  if (value === undefined || value === null || value === "") return null;
  if (typeof value !== "string" || !(REVIEW_QUEUE_TYPES as readonly string[]).includes(value)) {
    throw new AuthError(400, "invalid_review_type");
  }
  return value as ReviewQueueType;
}

function uniqueSorted(values: readonly string[]): string[] {
  return [...new Set(values)].sort((a, b) => (a < b ? -1 : a > b ? 1 : 0));
}

function itemAdjKey(reimbursementId: string, orderItemId: string): string {
  return `${reimbursementId}\u0000${orderItemId}`;
}

export async function loadPaymentOrdersAndItems(
  db: D1Database,
  spaceId: string,
  paymentIds: readonly string[],
  m1: boolean,
): Promise<{
  ordersByPayment: Map<string, PaymentOrderDbRow[]>;
  itemsByPayment: Map<string, PaymentOrderItemDbRow[]>;
}> {
  const ordersByPayment = new Map<string, PaymentOrderDbRow[]>();
  const itemsByPayment = new Map<string, PaymentOrderItemDbRow[]>();
  const unique = uniqueSorted(paymentIds);
  if (unique.length === 0) return { ordersByPayment, itemsByPayment };

  for (let start = 0; start < unique.length; start += SQL_IN_CHUNK_SIZE) {
    const chunk = unique.slice(start, start + SQL_IN_CHUNK_SIZE);
    const slots = chunk.map(() => "?").join(", ");
    const [ordersRes, itemsRes] = await Promise.all([
      db
        .prepare(
          `SELECT
             id, payment_id, merchant_name, currency,
             order_to_payment_rate_num, order_to_payment_rate_den,
             subtotal_cents, order_discount_cents, shipping_cents,
             allocated_payment_cents, allocated_base_cents, reconcile_status
           FROM orders
           WHERE space_id = ?
             AND payment_id IN (${slots})
             AND reconcile_status != 'draft_import'
           ORDER BY id ASC`,
        )
        .bind(spaceId, ...chunk)
        .all<PaymentOrderDbRow>(),
      db
        .prepare(
          `SELECT
             oi.id,
             oi.order_id,
             o.payment_id,
             o.merchant_name,
             oi.title,
             oi.category_id,
             c.name AS category_name,
             oi.accounting_type,
             o.currency AS order_currency,
             oi.gross_order_cents,
             oi.allocated_discount_cents,
             oi.allocated_shipping_cents,
             oi.allocated_order_cents,
             oi.allocated_payment_cents,
             oi.allocated_base_cents,
             COALESCE(rf.refunded_order_cents, 0) AS refunded_order_cents,
             COALESCE(rf.refunded_principal_base_cents, 0) AS refunded_principal_base_cents,
             oi.allocation_frozen,
             oi.is_estimated,
             oi.reconcile_status
           FROM order_items oi
           JOIN orders o ON o.space_id = oi.space_id AND o.id = oi.order_id
           JOIN categories c ON c.space_id = oi.space_id AND c.id = oi.category_id
           LEFT JOIN (
             SELECT
               order_item_id,
               SUM(amount_cents) AS refunded_order_cents,
               SUM(principal_base_cents) AS refunded_principal_base_cents
             FROM refunds
             WHERE space_id = ? ${m1 ? "AND reconcile_status != 'draft_import'" : ""}
             GROUP BY order_item_id
           ) rf ON rf.order_item_id = oi.id
           WHERE oi.space_id = ?
             AND o.payment_id IN (${slots})
             AND o.reconcile_status != 'draft_import'
             AND oi.reconcile_status != 'draft_import'
           ORDER BY o.id ASC, oi.id ASC`,
        )
        .bind(spaceId, spaceId, ...chunk)
        .all<PaymentOrderItemDbRow>(),
    ]);

    for (const row of ordersRes.results) {
      const list = ordersByPayment.get(row.payment_id) ?? [];
      list.push(row);
      ordersByPayment.set(row.payment_id, list);
    }
    for (const row of itemsRes.results) {
      const list = itemsByPayment.get(row.payment_id) ?? [];
      list.push(row);
      itemsByPayment.set(row.payment_id, list);
    }
  }

  return { ordersByPayment, itemsByPayment };
}

export function buildPaymentBalanceMetrics(
  payment: {
    currency: string;
    amount_cents: number;
    base_amount_cents: number;
    platform_discount_cents: number;
    platform_fee_cents: number;
  },
  orders: readonly PaymentOrderDbRow[],
  items: readonly PaymentOrderItemDbRow[],
) {
  const orderInputs: ReallocationOrderInput[] = orders.map((order) => ({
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

  const expectedPayment = computeExpectedPayment(
    orderInputs,
    BigInt(payment.platform_discount_cents),
    BigInt(payment.platform_fee_cents),
  );
  let itemsAllocatedPayment = 0n;
  let itemsAllocatedBase = 0n;
  let hasOrderCurrencyMismatch = false;
  let estimatedItemCount = 0;
  let frozenItemCount = 0;
  for (const item of items) {
    itemsAllocatedPayment += BigInt(item.allocated_payment_cents);
    itemsAllocatedBase += BigInt(item.allocated_base_cents);
    if (item.is_estimated === 1) estimatedItemCount += 1;
    if (item.allocation_frozen === 1) frozenItemCount += 1;
    if (item.order_currency === payment.currency && item.allocated_order_cents !== item.allocated_payment_cents) {
      hasOrderCurrencyMismatch = true;
    }
  }

  const paymentAmount = BigInt(payment.amount_cents);
  const paymentBase = BigInt(payment.base_amount_cents);
  const paymentDiff = paymentAmount - itemsAllocatedPayment;
  const baseDiff = paymentBase - itemsAllocatedBase;
  const expectedDiff = paymentAmount - expectedPayment;
  const hasAllocationMismatch =
    paymentDiff !== 0n || baseDiff !== 0n || expectedDiff !== 0n || hasOrderCurrencyMismatch;

  return {
    expectedPayment,
    itemsAllocatedPayment,
    itemsAllocatedBase,
    paymentDiff,
    baseDiff,
    expectedDiff,
    estimatedItemCount,
    frozenItemCount,
    hasAllocationMismatch,
  };
}

function buildReimbursementGuidance(
  alertKind: ReviewReimbursementAlertKind,
): {
  readonly guidance: string;
  readonly recommended_tool: "resolve_review_item" | "manage_reimbursement";
  readonly recommended_action:
    | "resolve_reimbursement_excess_hint"
    | "return_to_draft"
    | "record_adjustment";
} {
  switch (alertKind) {
    case "draft_claim_excess":
      return {
        guidance:
          "草稿报销申报额超出关联明细剩余可报销净额，当前已阻塞提交。请调低申报额或移除超额明细（可直接调用 resolve_review_item(action='resolve_reimbursement_excess_hint') 更新草稿 items，或前往报销管理页编辑）。",
        recommended_tool: "resolve_review_item",
        recommended_action: "resolve_reimbursement_excess_hint",
      };
    case "submitted_claim_excess":
      return {
        guidance:
          "已提交报销单申报额因后续退款或分摊调整超出明细可报销净额。请先调用 manage_reimbursement(action='return_to_draft') 退回草稿，再调低申报额后重新提交。",
        recommended_tool: "manage_reimbursement",
        recommended_action: "return_to_draft",
      };
    case "over_reimbursed":
      return {
        guidance:
          "已打款报销单存在超额报销待冲抵余额。请调用 manage_reimbursement(action='record_adjustment') 登记现金退回（cash_return）或下期冲抵（next_claim_offset），或前往报销管理页处理。",
        recommended_tool: "manage_reimbursement",
        recommended_action: "record_adjustment",
      };
  }
}

async function loadReimbursementReviewAlerts(
  db: D1Database,
  spaceId: string,
  baseCurrency: string,
  m1: boolean,
): Promise<ReviewQueueReimbursement[]> {
  if (!(await hasReimbursementsTable(db))) {
    return [];
  }

  const headRes = await db
    .prepare(
      `SELECT
         r.id,
         r.title,
         r.status,
         r.version,
         r.claimant_user_id,
         u.display_name AS claimant_display_name,
         r.claim_excess_flagged,
         r.over_reimbursed_base_cents
       FROM reimbursements r
       JOIN users u ON u.id = r.claimant_user_id
       WHERE r.space_id = ?
         AND (
           r.claim_excess_flagged = 1
           OR (r.status = 'over_reimbursed' AND r.over_reimbursed_base_cents > 0)
         )
       ORDER BY r.updated_at DESC, r.id DESC`,
    )
    .bind(spaceId)
    .all<ReimbHeadDbRow>();

  const heads = headRes.results;
  if (heads.length === 0) return [];

  const reimbIds = heads.map((h) => h.id);
  const itemRows: ReimbItemDbRow[] = [];
  const adjRows: ReimbAdjDbRow[] = [];

  for (let start = 0; start < reimbIds.length; start += SQL_IN_CHUNK_SIZE) {
    const chunk = reimbIds.slice(start, start + SQL_IN_CHUNK_SIZE);
    const slots = chunk.map(() => "?").join(", ");
    const [itemsPart, adjsPart] = await Promise.all([
      db
        .prepare(
          `SELECT
             ri.reimbursement_id,
             ri.order_item_id,
             oi.title AS order_item_title,
             o.merchant_name,
             p.paid_on,
             oi.allocated_base_cents,
             COALESCE(rf.refunded_principal_base_cents, 0) AS refunded_principal_base_cents,
             ri.claimed_base_cents,
             ri.reimbursed_base_cents,
             ri.over_reimbursed_base_cents
           FROM reimbursement_items ri
           JOIN order_items oi ON oi.space_id = ri.space_id AND oi.id = ri.order_item_id
           JOIN orders o ON o.space_id = oi.space_id AND o.id = oi.order_id
           JOIN payments p ON p.space_id = o.space_id AND p.id = o.payment_id
           LEFT JOIN (
             SELECT order_item_id, SUM(principal_base_cents) AS refunded_principal_base_cents
             FROM refunds
             WHERE space_id = ? ${m1 ? "AND reconcile_status != 'draft_import'" : ""}
             GROUP BY order_item_id
           ) rf ON rf.order_item_id = ri.order_item_id
           WHERE ri.space_id = ? AND ri.reimbursement_id IN (${slots})
           ORDER BY ri.created_at ASC, ri.id ASC`,
        )
        .bind(spaceId, spaceId, ...chunk)
        .all<ReimbItemDbRow>(),
      db
        .prepare(
          `SELECT
             ra.reimbursement_id,
             ra.order_item_id,
             ra.adjustment_type,
             ra.status,
             ra.amount_base_cents,
             COALESCE(roa.applied_base_cents, 0) AS applied_base_cents
           FROM reimbursement_adjustments ra
           LEFT JOIN (
             SELECT adjustment_id, SUM(applied_base_cents) AS applied_base_cents
             FROM reimbursement_offset_applications
             WHERE space_id = ?
             GROUP BY adjustment_id
           ) roa ON roa.adjustment_id = ra.id
           WHERE ra.space_id = ? AND ra.reimbursement_id IN (${slots})`,
        )
        .bind(spaceId, spaceId, ...chunk)
        .all<ReimbAdjDbRow>(),
    ]);
    itemRows.push(...itemsPart.results);
    adjRows.push(...adjsPart.results);
  }

  // Load other non-draft claims & settled-out adjustments on the same order_items
  // so we can accurately report max_claimable_base_cents per item.
  const orderItemIds = uniqueSorted(itemRows.map((row) => row.order_item_id));
  const linkedClaims: LinkedNonDraftClaimDbRow[] = [];
  const linkedItemAdjs: ReimbAdjDbRow[] = [];

  for (let start = 0; start < orderItemIds.length; start += SQL_IN_CHUNK_SIZE) {
    const chunk = orderItemIds.slice(start, start + SQL_IN_CHUNK_SIZE);
    const slots = chunk.map(() => "?").join(", ");
    const [claimsPart, itemAdjsPart] = await Promise.all([
      db
        .prepare(
          `SELECT
             ri.reimbursement_id,
             ri.order_item_id,
             r.status,
             ri.claimed_base_cents
           FROM reimbursement_items ri
           JOIN reimbursements r ON r.space_id = ri.space_id AND r.id = ri.reimbursement_id
           WHERE ri.space_id = ?
             AND ri.order_item_id IN (${slots})
             AND r.status != 'draft'`,
        )
        .bind(spaceId, ...chunk)
        .all<LinkedNonDraftClaimDbRow>(),
      db
        .prepare(
          `SELECT
             ra.reimbursement_id,
             ra.order_item_id,
             ra.adjustment_type,
             ra.status,
             ra.amount_base_cents,
             COALESCE(roa.applied_base_cents, 0) AS applied_base_cents
           FROM reimbursement_adjustments ra
           LEFT JOIN (
             SELECT adjustment_id, SUM(applied_base_cents) AS applied_base_cents
             FROM reimbursement_offset_applications
             WHERE space_id = ?
             GROUP BY adjustment_id
           ) roa ON roa.adjustment_id = ra.id
           WHERE ra.space_id = ? AND ra.order_item_id IN (${slots})`,
        )
        .bind(spaceId, spaceId, ...chunk)
        .all<ReimbAdjDbRow>(),
    ]);
    linkedClaims.push(...claimsPart.results);
    linkedItemAdjs.push(...itemAdjsPart.results);
  }

  const unappliedReservedByKey = new Map<string, bigint>();
  for (const adj of adjRows) {
    if (adj.adjustment_type === "next_claim_offset" && adj.status === "reserved") {
      const amt = BigInt(adj.amount_base_cents);
      const applied = BigInt(adj.applied_base_cents);
      const rem = amt > applied ? amt - applied : 0n;
      if (rem > 0n) {
        const key = itemAdjKey(adj.reimbursement_id, adj.order_item_id);
        unappliedReservedByKey.set(key, (unappliedReservedByKey.get(key) ?? 0n) + rem);
      }
    }
  }

  const settledOutByKey = new Map<string, bigint>();
  for (const adj of linkedItemAdjs) {
    const key = itemAdjKey(adj.reimbursement_id, adj.order_item_id);
    if (adj.adjustment_type === "cash_return" && adj.status === "applied") {
      settledOutByKey.set(key, (settledOutByKey.get(key) ?? 0n) + BigInt(adj.amount_base_cents));
    } else if (adj.adjustment_type === "next_claim_offset" && adj.applied_base_cents > 0) {
      settledOutByKey.set(key, (settledOutByKey.get(key) ?? 0n) + BigInt(adj.applied_base_cents));
    }
  }

  const itemsByReimb = new Map<string, ReimbItemDbRow[]>();
  for (const row of itemRows) {
    const list = itemsByReimb.get(row.reimbursement_id) ?? [];
    list.push(row);
    itemsByReimb.set(row.reimbursement_id, list);
  }

  return heads.map((head) => {
    const rows = itemsByReimb.get(head.id) ?? [];
    let totalClaimed = 0n;
    let totalReimbursed = 0n;
    let totalUnappliedReserved = 0n;

    const items: ReviewQueueReimbursementItem[] = rows.map((row) => {
      const allocated = BigInt(row.allocated_base_cents);
      const refunded = BigInt(row.refunded_principal_base_cents);
      const postRefund = allocated > refunded ? allocated - refunded : 0n;
      const claimed = BigInt(row.claimed_base_cents);
      const reimbursed = BigInt(row.reimbursed_base_cents);
      const overReimb = BigInt(row.over_reimbursed_base_cents);
      const unappliedReserved =
        unappliedReservedByKey.get(itemAdjKey(head.id, row.order_item_id)) ?? 0n;
      const availableOver = overReimb > unappliedReserved ? overReimb - unappliedReserved : 0n;

      totalClaimed += claimed;
      totalReimbursed += reimbursed;
      totalUnappliedReserved += unappliedReserved;

      let otherNonDraftNetClaimed = 0n;
      for (const claim of linkedClaims) {
        if (claim.order_item_id !== row.order_item_id || claim.reimbursement_id === head.id) {
          continue;
        }
        const settled = settledOutByKey.get(itemAdjKey(claim.reimbursement_id, claim.order_item_id)) ?? 0n;
        const raw = BigInt(claim.claimed_base_cents);
        const net = raw > settled ? raw - settled : 0n;
        otherNonDraftNetClaimed += net;
      }
      const maxClaimable =
        postRefund > otherNonDraftNetClaimed ? postRefund - otherNonDraftNetClaimed : 0n;

      return {
        order_item_id: row.order_item_id,
        order_item_title: row.order_item_title,
        merchant_name: row.merchant_name,
        paid_on: row.paid_on,
        allocated_base_cents: row.allocated_base_cents,
        refunded_principal_base_cents: row.refunded_principal_base_cents,
        post_refund_base_cents: safeMinorUnits(postRefund),
        claimed_base_cents: row.claimed_base_cents,
        reimbursed_base_cents: row.reimbursed_base_cents,
        over_reimbursed_base_cents: row.over_reimbursed_base_cents,
        unapplied_reserved_offset_base_cents: safeMinorUnits(unappliedReserved),
        available_over_reimbursed_base_cents: safeMinorUnits(availableOver),
        other_non_draft_claimed_base_cents: safeMinorUnits(otherNonDraftNetClaimed),
        max_claimable_base_cents: safeMinorUnits(maxClaimable),
      };
    });

    const overTotal = BigInt(head.over_reimbursed_base_cents);
    const availableOverTotal =
      overTotal > totalUnappliedReserved ? overTotal - totalUnappliedReserved : 0n;
    const alertKind: ReviewReimbursementAlertKind =
      head.status === "over_reimbursed" && head.over_reimbursed_base_cents > 0
        ? "over_reimbursed"
        : head.status === "submitted"
          ? "submitted_claim_excess"
          : "draft_claim_excess";
    const guide = buildReimbursementGuidance(alertKind);

    return {
      reimbursement_id: head.id,
      title: head.title,
      status: head.status,
      version: head.version,
      claimant_user_id: head.claimant_user_id,
      claimant_display_name: head.claimant_display_name,
      base_currency: baseCurrency,
      claim_excess_flagged: head.claim_excess_flagged === 1,
      over_reimbursed_base_cents: head.over_reimbursed_base_cents,
      unapplied_reserved_offset_base_cents: safeMinorUnits(totalUnappliedReserved),
      available_over_reimbursed_base_cents: safeMinorUnits(availableOverTotal),
      total_claimed_base_cents: safeMinorUnits(totalClaimed),
      total_reimbursed_base_cents: safeMinorUnits(totalReimbursed),
      alert_kind: alertKind,
      guidance: guide.guidance,
      recommended_tool: guide.recommended_tool,
      recommended_action: guide.recommended_action,
      items,
    };
  });
}

export async function listReviewQueue(
  ctx: ActorContext,
  input: Record<string, unknown> = {},
): Promise<ReviewQueueResult> {
  const args = assertAllowedKeys(input, ["space_id", "type"]);
  const filterType = parseOptionalReviewType(args.type);
  const space = await resolveActiveSpace(ctx.db, ctx.userId, args.space_id);

  const m1 = await hasBillModel(ctx.db);
  const includeItems = filterType === null || filterType === "order_items";
  const includePayments = filterType === null || filterType === "payments";
  const includeReimbursements = filterType === null || filterType === "reimbursements";

  const [itemRowsRes, paymentRowsRes, reimbursements, refunds, incomes] = await Promise.all([
    includeItems
      ? ctx.db
          .prepare(
            `SELECT
               oi.id AS order_item_id,
               oi.order_id,
               o.payment_id,
               p.version AS payment_version,
               o.merchant_name,
               oi.title,
               oi.category_id,
               c.name AS category_name,
               c.parent_id AS parent_category_id,
               pc.name AS parent_category_name,
               oi.accounting_type,
               oi.quantity,
               o.currency AS order_currency,
               p.currency AS payment_currency,
               oi.gross_order_cents,
               oi.allocated_order_cents,
               oi.allocated_payment_cents,
               oi.allocated_base_cents,
               oi.refund_basis_anchor_order_cents,
               oi.refund_basis_anchor_base_cents,
               COALESCE(rf.refunded_order_cents, 0) AS refunded_order_cents,
               COALESCE(rf.refunded_principal_base_cents, 0) AS refunded_principal_base_cents,
               oi.allocation_frozen,
               oi.is_estimated,
               oi.reconcile_status AS item_reconcile_status,
               o.reconcile_status AS order_reconcile_status,
               p.reconcile_status AS payment_reconcile_status,
               p.paid_on,
               o.ordered_on,
               oi.note,
               p.reconcile_note
             FROM order_items oi
             JOIN orders o ON o.space_id = oi.space_id AND o.id = oi.order_id
             JOIN payments p ON p.space_id = o.space_id AND p.id = o.payment_id
             JOIN categories c ON c.space_id = oi.space_id AND c.id = oi.category_id
             LEFT JOIN categories pc ON pc.space_id = c.space_id AND pc.id = c.parent_id
             LEFT JOIN (
               SELECT
                 order_item_id,
                 SUM(amount_cents) AS refunded_order_cents,
                 SUM(principal_base_cents) AS refunded_principal_base_cents
               FROM refunds
               WHERE space_id = ? ${m1 ? "AND reconcile_status != 'draft_import'" : ""}
               GROUP BY order_item_id
             ) rf ON rf.order_item_id = oi.id
             WHERE oi.space_id = ?
               AND oi.reconcile_status != 'draft_import'
               AND o.reconcile_status != 'draft_import'
               AND p.reconcile_status != 'draft_import'
               AND (
                 oi.is_estimated = 1
                 OR oi.reconcile_status = 'needs_review'
                 OR o.reconcile_status = 'needs_review'
               )
             ORDER BY p.paid_on DESC, p.paid_at DESC, oi.id ASC`,
          )
          .bind(space.id, space.id)
          .all<ReviewItemDbRow>()
      : Promise.resolve({ results: [] as ReviewItemDbRow[] }),
    includePayments
      ? ctx.db
          .prepare(
            `SELECT
               p.id,
               p.version,
               p.paid_on,
               p.paid_at,
               p.funding_account_id,
               fa.name AS funding_account_name,
               p.channel_account_id,
               ca.name AS channel_account_name,
               p.external_payment_no,
               p.currency,
               p.amount_cents,
               p.base_amount_cents,
               p.platform_discount_cents,
               p.platform_fee_cents,
               p.reconcile_status,
               p.reconcile_note
             FROM payments p
             LEFT JOIN accounts fa ON fa.space_id = p.space_id AND fa.id = p.funding_account_id
             LEFT JOIN accounts ca ON ca.space_id = p.space_id AND ca.id = p.channel_account_id
             WHERE p.space_id = ? AND p.reconcile_status = 'needs_review'
             ORDER BY p.paid_on DESC, p.paid_at DESC, p.id ASC`,
          )
          .bind(space.id)
          .all<PaymentHeadDbRow>()
      : Promise.resolve({ results: [] as PaymentHeadDbRow[] }),
    includeReimbursements
      ? loadReimbursementReviewAlerts(ctx.db, space.id, space.base_currency, m1)
      : Promise.resolve([] as ReviewQueueReimbursement[]),
    m1 && (filterType === null || filterType === "refunds")
      ? ctx.db.prepare(`${ORPHAN_REFUND_SELECT} WHERE r.space_id = ? AND r.match_status != 'matched'
        AND r.reconcile_status = 'needs_review' ORDER BY r.refunded_on DESC, r.id`).bind(space.id).all()
      : { results: [] },
    m1 && (filterType === null || filterType === "incomes")
      ? ctx.db.prepare(`${INCOME_SELECT} WHERE i.space_id = ? AND i.reconcile_status = 'needs_review'
        ORDER BY i.received_on DESC, i.id`).bind(space.id).all<IncomeRow>()
      : { results: [] },
  ]);

  const itemRows = itemRowsRes.results;
  const paymentHeads = paymentRowsRes.results;

  const paymentIdsToInspect = uniqueSorted([
    ...paymentHeads.map((p) => p.id),
    ...itemRows.map((item) => item.payment_id),
  ]);

  const paymentHeadById = new Map<string, PaymentHeadDbRow>();
  for (const head of paymentHeads) {
    paymentHeadById.set(head.id, head);
  }
  const missingPaymentIds = paymentIdsToInspect.filter((pid) => !paymentHeadById.has(pid));
  if (missingPaymentIds.length > 0) {
    for (let start = 0; start < missingPaymentIds.length; start += SQL_IN_CHUNK_SIZE) {
      const chunk = missingPaymentIds.slice(start, start + SQL_IN_CHUNK_SIZE);
      const slots = chunk.map(() => "?").join(", ");
      const extraRes = await ctx.db
        .prepare(
          `SELECT
             p.id,
             p.version,
             p.paid_on,
             p.paid_at,
             p.funding_account_id,
             fa.name AS funding_account_name,
             p.channel_account_id,
             ca.name AS channel_account_name,
             p.external_payment_no,
             p.currency,
             p.amount_cents,
             p.base_amount_cents,
             p.platform_discount_cents,
             p.platform_fee_cents,
             p.reconcile_status,
             p.reconcile_note
           FROM payments p
           LEFT JOIN accounts fa ON fa.space_id = p.space_id AND fa.id = p.funding_account_id
           LEFT JOIN accounts ca ON ca.space_id = p.space_id AND ca.id = p.channel_account_id
           WHERE p.space_id = ? AND p.id IN (${slots})`,
        )
        .bind(space.id, ...chunk)
        .all<PaymentHeadDbRow>();
      for (const row of extraRes.results) {
        paymentHeadById.set(row.id, row);
      }
    }
  }

  const { ordersByPayment, itemsByPayment } = await loadPaymentOrdersAndItems(
    ctx.db,
    space.id,
    paymentIdsToInspect,
    m1,
  );

  const metricsByPaymentId = new Map<string, ReturnType<typeof buildPaymentBalanceMetrics>>();
  for (const pid of paymentIdsToInspect) {
    const head = paymentHeadById.get(pid);
    if (!head) continue;
    metricsByPaymentId.set(
      pid,
      buildPaymentBalanceMetrics(head, ordersByPayment.get(pid) ?? [], itemsByPayment.get(pid) ?? []),
    );
  }

  const orderItems: ReviewQueueOrderItem[] = itemRows.map((row) => {
    const payMetrics = metricsByPaymentId.get(row.payment_id);
    const reasons: ReviewItemReason[] = [];
    if (row.is_estimated === 1) reasons.push("estimated_item");
    if (row.allocation_frozen === 1) reasons.push("frozen_allocation_review");
    if (payMetrics?.hasAllocationMismatch) reasons.push("payment_allocation_mismatch");
    if (row.order_reconcile_status === "needs_review") reasons.push("order_needs_review");
    if (row.item_reconcile_status === "needs_review") reasons.push("item_needs_review");

    const effectiveStatus: ReconcileStatus =
      row.item_reconcile_status === "needs_review" ||
      row.order_reconcile_status === "needs_review" ||
      row.payment_reconcile_status === "needs_review"
        ? "needs_review"
        : "reconciled";

    const recommendedActions: ("resolve_item" | "adjust_frozen_allocation")[] =
      row.allocation_frozen === 1
        ? ["adjust_frozen_allocation", "resolve_item"]
        : ["resolve_item"];

    return {
      order_item_id: row.order_item_id,
      order_id: row.order_id,
      payment_id: row.payment_id,
      payment_version: row.payment_version,
      merchant_name: row.merchant_name,
      title: row.title,
      category_id: row.category_id,
      category_name: row.category_name,
      parent_category_id: row.parent_category_id,
      parent_category_name: row.parent_category_name,
      accounting_type: row.accounting_type,
      quantity: row.quantity,
      order_currency: row.order_currency,
      payment_currency: row.payment_currency,
      base_currency: space.base_currency,
      gross_order_cents: row.gross_order_cents,
      allocated_order_cents: row.allocated_order_cents,
      allocated_payment_cents: row.allocated_payment_cents,
      allocated_base_cents: row.allocated_base_cents,
      refund_basis_anchor_order_cents: row.refund_basis_anchor_order_cents,
      refund_basis_anchor_base_cents: row.refund_basis_anchor_base_cents,
      refunded_order_cents: row.refunded_order_cents,
      refunded_principal_base_cents: row.refunded_principal_base_cents,
      allocation_frozen: row.allocation_frozen === 1,
      is_estimated: row.is_estimated === 1,
      reconcile_status: effectiveStatus,
      item_reconcile_status: row.item_reconcile_status,
      order_reconcile_status: row.order_reconcile_status,
      payment_reconcile_status: row.payment_reconcile_status,
      paid_on: row.paid_on,
      ordered_on: row.ordered_on,
      note: row.note,
      reconcile_note: row.reconcile_note,
      reasons,
      reason_labels: reasons.map((r) => ITEM_REASON_LABELS[r]),
      recommended_actions: recommendedActions,
    };
  });

  const fundingByPayment = m1 ? await loadPaymentLegs(ctx.db, space.id,
    paymentHeads.filter((head) => head.funding_account_id === null && head.amount_cents > 0).map((head) => head.id)) : null;
  const payments: ReviewQueuePayment[] = paymentHeads.map((head) => {
    const childOrders = ordersByPayment.get(head.id) ?? [];
    const childItems = itemsByPayment.get(head.id) ?? [];
    const metrics = metricsByPaymentId.get(head.id)!;

    const legs = fundingByPayment?.get(head.id) ?? [];
    const missingFunding = m1 && head.funding_account_id === null && head.amount_cents > 0 &&
      !legs.some((leg) => leg.leg_type === "funding_account");
    const reasons: ReviewPaymentReason[] = [];
    if (missingFunding) reasons.push("missing_funding_account");
    if (metrics.paymentDiff !== 0n || metrics.baseDiff !== 0n) {
      reasons.push("allocation_sum_mismatch");
    }
    if (metrics.expectedDiff !== 0n) {
      reasons.push("expected_payment_mismatch");
    }
    if (metrics.estimatedItemCount > 0) {
      reasons.push("has_estimated_items");
    }
    if (metrics.frozenItemCount > 0) {
      reasons.push("has_frozen_items");
    }
    if (reasons.length === 0) {
      reasons.push("manual_review_required");
    }

    return {
      ...(missingFunding ? { payment_legs: legs } : {}),
      payment_id: head.id,
      version: head.version,
      paid_on: head.paid_on,
      paid_at: head.paid_at,
      funding_account_id: head.funding_account_id,
      funding_account_name: head.funding_account_name,
      channel_account_id: head.channel_account_id,
      channel_account_name: head.channel_account_name,
      external_payment_no: head.external_payment_no,
      currency: head.currency,
      base_currency: space.base_currency,
      amount_cents: head.amount_cents,
      base_amount_cents: head.base_amount_cents,
      platform_discount_cents: head.platform_discount_cents,
      platform_fee_cents: head.platform_fee_cents,
      expected_payment_cents: safeSignedMinorUnits(metrics.expectedPayment),
      items_allocated_payment_cents: safeMinorUnits(metrics.itemsAllocatedPayment),
      items_allocated_base_cents: safeMinorUnits(metrics.itemsAllocatedBase),
      payment_diff_cents: safeSignedMinorUnits(metrics.paymentDiff),
      base_diff_cents: safeSignedMinorUnits(metrics.baseDiff),
      expected_payment_diff_cents: safeSignedMinorUnits(metrics.expectedDiff),
      order_count: childOrders.length,
      estimated_item_count: metrics.estimatedItemCount,
      frozen_item_count: metrics.frozenItemCount,
      can_confirm_reconciled: metrics.estimatedItemCount === 0 && !missingFunding,
      reconcile_status: "needs_review",
      reconcile_note: head.reconcile_note,
      reasons,
      reason_labels: reasons.map((r) => PAYMENT_REASON_LABELS[r]),
      items: childItems.map((item) => ({
        order_item_id: item.id,
        order_id: item.order_id,
        merchant_name: item.merchant_name,
        title: item.title,
        category_id: item.category_id,
        category_name: item.category_name,
        accounting_type: item.accounting_type,
        order_currency: item.order_currency,
        allocated_order_cents: item.allocated_order_cents,
        allocated_payment_cents: item.allocated_payment_cents,
        allocated_base_cents: item.allocated_base_cents,
        refunded_order_cents: item.refunded_order_cents,
        refunded_principal_base_cents: item.refunded_principal_base_cents,
        allocation_frozen: item.allocation_frozen === 1,
        is_estimated: item.is_estimated === 1,
        reconcile_status: item.reconcile_status,
      })),
    };
  });

  const sourceConflicts = (filterType === null || filterType === "source_conflicts") && await hasImportReconcileSchema(ctx.db)
    ? await listSourceRecords(ctx, space, { disposition: "conflict", reviewable_only: true, limit: 100 }) : null;
  const counts: ReviewQueueCounts = {
    ...(sourceConflicts?.total_count ? { source_conflicts: sourceConflicts.total_count } : {}),
    order_items: orderItems.length,
    estimated_items: orderItems.filter((item) => item.is_estimated).length,
    frozen_items: orderItems.filter((item) => item.allocation_frozen).length,
    payments: payments.length,
    reimbursements: reimbursements.length,
    ...(refunds.results.length ? { refunds: refunds.results.length } : {}),
    ...(incomes.results.length ? { incomes: incomes.results.length } : {}),
    claim_excess_reimbursements: reimbursements.filter((r) => r.claim_excess_flagged).length,
    over_reimbursed_reimbursements: reimbursements.filter(
      (r) => r.status === "over_reimbursed" && r.over_reimbursed_base_cents > 0,
    ).length,
  };

  return {
    space_id: space.id,
    base_currency: space.base_currency,
    timezone: space.timezone,
    filter_type: filterType,
    total_count: (sourceConflicts?.total_count ?? 0) + orderItems.length + payments.length + reimbursements.length + refunds.results.length + incomes.results.length,
    counts,
    order_items: orderItems,
    payments,
    reimbursements,
    ...(m1 ? { refunds: refunds.results, incomes: incomes.results } : {}),
    ...(sourceConflicts ? { source_conflicts: sourceConflicts.source_records } : {}),
  };
}

async function resolveOrderItemReview(
  ctx: ActorContext,
  input: Record<string, unknown>,
): Promise<ResolveItemResult> {
  assertAllowedKeys(input, [
    "action",
    "space_id",
    "order_item_id",
    "title",
    "category_id",
    "accounting_type",
    "note",
    "allocated_order_cents",
    "allocated_payment_cents",
    "allocated_base_cents",
    "expected_payment_version",
  ]);

  const orderItemId = readRequiredText(input.order_item_id, "invalid_order_item_id");
  const nextTitle =
    input.title !== undefined ? readRequiredText(input.title, "invalid_title", 200) : null;
  const nextCategoryId =
    input.category_id !== undefined
      ? readRequiredText(input.category_id, "invalid_category_id")
      : null;
  const nextAccountingType =
    input.accounting_type !== undefined ? readAccountingType(input.accounting_type) : null;
  const nextNote = readOptionalNullableNote(input.note);
  const requestedOrder =
    input.allocated_order_cents !== undefined ? readAmount(input.allocated_order_cents) : null;
  const requestedPayment =
    input.allocated_payment_cents !== undefined ? readAmount(input.allocated_payment_cents) : null;
  const requestedBase =
    input.allocated_base_cents !== undefined ? readAmount(input.allocated_base_cents) : null;
  const hasAllocationRequest =
    requestedOrder !== null || requestedPayment !== null || requestedBase !== null;
  const expectedPaymentVersion = readOptionalPositiveInt(
    input.expected_payment_version,
    "invalid_expected_payment_version",
  );

  const { db, clock, userId } = ctx;
  const conflictError = new AuthError(409, "review_write_conflict");

  try {
    const { value } = await runWithOptimisticLockRetry(
      async ({ attemptToken }) => {
        const space = await resolveActiveSpace(db, userId, input.space_id);
        const target = await db
          .prepare(
            `SELECT
               oi.id AS item_id,
               oi.order_id,
               oi.title,
               oi.category_id,
               oi.accounting_type,
               oi.note,
               oi.gross_order_cents,
               oi.allocated_discount_cents,
               oi.allocated_shipping_cents,
               oi.allocated_order_cents,
               oi.allocated_payment_cents,
               oi.allocated_base_cents,
               oi.refund_basis_anchor_order_cents,
               oi.refund_basis_anchor_base_cents,
               oi.allocation_frozen,
               oi.is_estimated,
               oi.reconcile_status AS item_reconcile_status,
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
          )
          .bind(space.id, orderItemId)
          .first<ResolveItemTargetRow>();

        if (!target) throw new AuthError(404, "order_item_not_found");
        if (
          target.item_reconcile_status === "draft_import" ||
          target.order_reconcile_status === "draft_import" ||
          target.payment_reconcile_status === "draft_import"
        ) {
          throw new AuthError(409, "order_item_not_resolvable");
        }
        if (expectedPaymentVersion !== null && target.payment_version !== expectedPaymentVersion) {
          throw conflictError;
        }
        if (hasAllocationRequest && target.allocation_frozen === 1) {
          throw new AuthError(409, "frozen_allocation_requires_explicit_adjustment");
        }

        const m1 = await hasBillModel(db);
        const categoryChanged = nextCategoryId !== null && nextCategoryId !== target.category_id;
        if (categoryChanged) {
          const catRow = await db
            .prepare(`SELECT id, is_archived FROM categories WHERE space_id = ? AND id = ?${m1 ? " AND direction = 'expense'" : ""}`)
            .bind(space.id, nextCategoryId)
            .first<{ id: string; is_archived: number }>();
          if (!catRow) throw new AuthError(404, "category_not_found");
          if (catRow.is_archived === 1) throw new AuthError(409, "category_archived");
        }

        const [siblingOrdersRes, siblingItemsRes, refundRow] = await Promise.all([
          db
            .prepare(
              `SELECT id, currency, order_to_payment_rate_num, order_to_payment_rate_den,
                      subtotal_cents, order_discount_cents, shipping_cents,
                      allocated_payment_cents, allocated_base_cents, reconcile_status
               FROM orders
               WHERE space_id = ? AND payment_id = ? AND reconcile_status != 'draft_import'
               ORDER BY id ASC`,
            )
            .bind(space.id, target.payment_id)
            .all<SiblingOrderRow>(),
          db
            .prepare(
              `SELECT oi.id, oi.order_id, oi.gross_order_cents, oi.allocated_discount_cents,
                      oi.allocated_shipping_cents, oi.allocated_order_cents, oi.allocated_payment_cents,
                      oi.allocated_base_cents, oi.allocation_frozen, oi.is_estimated, oi.reconcile_status
               FROM order_items oi
               JOIN orders o ON o.space_id = oi.space_id AND o.id = oi.order_id
               WHERE oi.space_id = ? AND o.payment_id = ?
                 AND o.reconcile_status != 'draft_import'
                 AND oi.reconcile_status != 'draft_import'
               ORDER BY oi.id ASC`,
            )
            .bind(space.id, target.payment_id)
            .all<SiblingItemRow>(),
          hasAllocationRequest
            ? db
                .prepare(
                  `SELECT
                     COALESCE(SUM(amount_cents), 0) AS refunded_order_cents,
                     COALESCE(SUM(principal_base_cents), 0) AS refunded_principal_base_cents
                   FROM refunds
                   WHERE space_id = ? AND order_item_id = ?${m1 ? " AND reconcile_status != 'draft_import'" : ""}`,
                )
                .bind(space.id, orderItemId)
                .first<{ refunded_order_cents: number; refunded_principal_base_cents: number }>()
            : Promise.resolve(null),
        ]);

        const newOrder = requestedOrder ?? BigInt(target.allocated_order_cents);
        const newPayment = requestedPayment ?? BigInt(target.allocated_payment_cents);
        const newBase = requestedBase ?? BigInt(target.allocated_base_cents);
        const newOrderNum = safeMinorUnits(newOrder);
        const newPaymentNum = safeMinorUnits(newPayment);
        const newBaseNum = safeMinorUnits(newBase);

        const refundedOrder = BigInt(refundRow?.refunded_order_cents ?? 0);
        const refundedPrincipalBase = BigInt(refundRow?.refunded_principal_base_cents ?? 0);
        if (hasAllocationRequest) {
          if (
            newOrder < BigInt(target.refund_basis_anchor_order_cents) ||
            newBase < BigInt(target.refund_basis_anchor_base_cents) ||
            newOrder < refundedOrder ||
            newBase < refundedPrincipalBase
          ) {
            throw new AuthError(409, "allocation_below_refunded_minimum");
          }
        }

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
          allocationFrozen: item.allocation_frozen === 1,
          isEstimated: item.id === orderItemId ? false : item.is_estimated === 1,
        }));

        const paymentBalanced =
          computePaymentReconcileStatus({
            paymentAmount: BigInt(target.payment_amount_cents),
            paymentBaseAmount: BigInt(target.payment_base_amount_cents),
            paymentCurrency: target.payment_currency,
            spaceBaseCurrency: space.base_currency,
            platformDiscount: BigInt(target.platform_discount_cents),
            platformFee: BigInt(target.platform_fee_cents),
            orders: orderInputs,
            items: itemInputs,
          }) === "reconciled";

        const pendingItemsByOrder = new Map<string, number>();
        for (const item of siblingItems) {
          const isPending =
            item.id === orderItemId
              ? false
              : item.is_estimated === 1 || item.reconcile_status === "needs_review";
          if (isPending) {
            pendingItemsByOrder.set(item.order_id, (pendingItemsByOrder.get(item.order_id) ?? 0) + 1);
          }
        }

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

        const clearedOrderIds: string[] = [];
        let allOrdersClean = true;
        const nextOrderStatusById = new Map<string, ReconcileStatus>();
        for (const order of siblingOrders) {
          const hasPending = (pendingItemsByOrder.get(order.id) ?? 0) > 0;
          let nextStatus: ReconcileStatus;
          if (paymentBalanced && !hasPending) {
            nextStatus = "reconciled";
            if (order.reconcile_status === "needs_review") {
              clearedOrderIds.push(order.id);
            }
          } else if (!paymentBalanced && hasAllocationRequest) {
            nextStatus = "needs_review";
          } else {
            nextStatus = order.reconcile_status === "reconciled" ? "reconciled" : "needs_review";
          }
          if (nextStatus !== "reconciled") allOrdersClean = false;
          nextOrderStatusById.set(order.id, nextStatus);
        }

        const nextPaymentStatus: ReconcileStatus =
          m1 && !await hasReconciliableFunding(db, space.id, target.payment_id) ? "needs_review" :
          paymentBalanced && allOrdersClean
            ? "reconciled"
            : !paymentBalanced && hasAllocationRequest
              ? "needs_review"
              : target.payment_reconcile_status === "reconciled"
                ? "reconciled"
                : "needs_review";

        const nowIso = normalizeUtcTimestamp(clock.now());
        const nextPaymentVersion = target.payment_version + 1;
        const finalTitle = nextTitle ?? target.title;
        const finalCategoryId = nextCategoryId ?? target.category_id;
        const finalAccountingType = nextAccountingType ?? target.accounting_type;
        const finalNote = nextNote !== undefined ? nextNote : target.note;

        const baseChanged = hasAllocationRequest && newBase !== BigInt(target.allocated_base_cents);
        const reimbPlan =
          baseChanged && (await hasReimbursementsTable(db))
            ? await planOrderItemReimbursementImpact(db, {
                spaceId: space.id,
                orderItemId: target.item_id,
                nextPostRefundBase: newBase - refundedPrincipalBase,
                attemptToken,
                nowIso,
                rejectIfBelowReservedOffset: true,
              })
            : null;

        const orderUpdates: D1PreparedStatement[] = [];
        for (const order of siblingOrders) {
          const nextOrderStatus = nextOrderStatusById.get(order.id)!;
          if (order.id === target.order_id && hasAllocationRequest) {
            orderUpdates.push(
              db
                .prepare(
                  `UPDATE orders
                   SET allocated_payment_cents = ?,
                       allocated_base_cents = ?,
                       reconcile_status = ?,
                       version = version + 1,
                       manually_edited_at = ?,
                       updated_at = ?
                   WHERE space_id = ? AND id = ?`,
                )
                .bind(
                  nextParentOrderPayment,
                  nextParentOrderBase,
                  nextOrderStatus,
                  nowIso,
                  nowIso,
                  space.id,
                  order.id,
                ),
            );
          } else if (order.reconcile_status !== nextOrderStatus) {
            orderUpdates.push(
              db
                .prepare(
                  `UPDATE orders
                   SET reconcile_status = ?,
                       version = version + 1,
                       updated_at = ?
                   WHERE space_id = ? AND id = ?`,
                )
                .bind(nextOrderStatus, nowIso, space.id, order.id),
            );
          }
        }

        const guardClauses: string[] = [
          `EXISTS (
             SELECT 1 FROM payments
             WHERE space_id = ? AND id = ? AND version = ? AND last_write_token = ?
           )`,
          `EXISTS (
             SELECT 1 FROM order_items
             WHERE space_id = ? AND id = ? AND order_id = ? AND reconcile_status != 'draft_import'
           )`,
        ];
        const guardParams: unknown[] = [
          space.id, target.payment_id, nextPaymentVersion, attemptToken,
          space.id, target.item_id, target.order_id,
        ];

        if (categoryChanged) {
          guardClauses.push(
            `EXISTS (SELECT 1 FROM categories WHERE space_id = ? AND id = ? AND is_archived = 0)`,
          );
          guardParams.push(space.id, finalCategoryId);
        }

        if (hasAllocationRequest) {
          guardClauses.push(
            `EXISTS (
               SELECT 1 FROM order_items
               WHERE space_id = ? AND id = ? AND allocation_frozen = 0
                 AND allocated_order_cents = ?
                 AND allocated_payment_cents = ?
                 AND allocated_base_cents = ?
             )`,
          );
          guardParams.push(
            space.id,
            target.item_id,
            target.allocated_order_cents,
            target.allocated_payment_cents,
            target.allocated_base_cents,
          );
        }

        const statements: D1PreparedStatement[] = [
          ctx.credentialGuard(),
          spaceWriteGuard(db, space.id, userId),
          db
            .prepare(
              `UPDATE payments
               SET version = version + 1,
                   last_write_token = ?,
                   reconcile_status = ?,
                   updated_at = ?
               WHERE space_id = ? AND id = ? AND version = ? AND reconcile_status != 'draft_import'`,
            )
            .bind(
              attemptToken,
              nextPaymentStatus,
              nowIso,
              space.id,
              target.payment_id,
              target.payment_version,
            ),
          ...(reimbPlan ? reimbPlan.lockStatements : []),
          batchGuardStatement(db, guardClauses.join(" AND "), guardParams),
          ...(reimbPlan ? reimbPlan.guardStatements : []),
          hasAllocationRequest
            ? db
                .prepare(
                  `UPDATE order_items
                   SET title = ?,
                       category_id = ?,
                       accounting_type = ?,
                       note = ?,
                       allocated_order_cents = ?,
                       allocated_payment_cents = ?,
                       allocated_base_cents = ?,
                       is_estimated = 0,
                       reconcile_status = 'reconciled',
                       version = version + 1,
                       manually_edited_at = ?,
                       updated_at = ?
                   WHERE space_id = ? AND id = ? AND allocation_frozen = 0`,
                )
                .bind(
                  finalTitle,
                  finalCategoryId,
                  finalAccountingType,
                  finalNote,
                  newOrderNum,
                  newPaymentNum,
                  newBaseNum,
                  nowIso,
                  nowIso,
                  space.id,
                  target.item_id,
                )
            : db
                .prepare(
                  `UPDATE order_items
                   SET title = ?,
                       category_id = ?,
                       accounting_type = ?,
                       note = ?,
                       is_estimated = 0,
                       reconcile_status = 'reconciled',
                       version = version + 1,
                       manually_edited_at = ?,
                       updated_at = ?
                   WHERE space_id = ? AND id = ?`,
                )
                .bind(
                  finalTitle,
                  finalCategoryId,
                  finalAccountingType,
                  finalNote,
                  nowIso,
                  nowIso,
                  space.id,
                  target.item_id,
                ),
          ...orderUpdates,
          ...(m1 ? [paymentFundingGuard(db, space.id, target.payment_id)] : []),
          ...(reimbPlan ? reimbPlan.mutationStatements : []),
        ];

        await guardedBatch(db, statements, conflictError);

        return {
          action: "resolve_item" as const,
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
            reconcile_status: nextOrderStatusById.get(target.order_id)!,
          },
          order_item: {
            id: target.item_id,
            order_id: target.order_id,
            title: finalTitle,
            category_id: finalCategoryId,
            accounting_type: finalAccountingType,
            note: finalNote,
            allocated_order_cents: newOrderNum,
            allocated_payment_cents: newPaymentNum,
            allocated_base_cents: newBaseNum,
            allocation_frozen: target.allocation_frozen === 1,
            is_estimated: false,
            reconcile_status: "reconciled" as const,
            manually_edited_at: nowIso,
          },
          cleared_order_ids: clearedOrderIds,
          payment_cleared:
            target.payment_reconcile_status === "needs_review" && nextPaymentStatus === "reconciled",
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

async function confirmPaymentReconciled(
  ctx: ActorContext,
  input: Record<string, unknown>,
): Promise<ConfirmPaymentReconciledResult> {
  assertAllowedKeys(input, [
    "action",
    "space_id",
    "payment_id",
    "reason",
    "note",
    "expected_payment_version",
  ]);

  const paymentId = readRequiredText(input.payment_id, "invalid_payment_id");
  if (input.reason !== undefined && typeof input.reason !== "string") {
    throw new AuthError(400, "invalid_reason");
  }
  if (input.note !== undefined && typeof input.note !== "string") {
    throw new AuthError(400, "invalid_note");
  }
  const rawReason = typeof input.reason === "string" ? input.reason.trim() : "";
  const rawNote = typeof input.note === "string" ? input.note.trim() : "";
  if (rawReason.length > 500) throw new AuthError(400, "invalid_reason");
  if (rawNote.length > 500) throw new AuthError(400, "invalid_note");
  const reconcileNote = rawReason || rawNote;
  if (!reconcileNote) {
    throw new AuthError(400, "reconcile_note_required");
  }

  const expectedPaymentVersion = readOptionalPositiveInt(
    input.expected_payment_version,
    "invalid_expected_payment_version",
  );

  const { db, clock, userId } = ctx;
  const conflictError = new AuthError(409, "review_write_conflict");

  try {
    const { value } = await runWithOptimisticLockRetry(
      async ({ attemptToken }) => {
        const space = await resolveActiveSpace(db, userId, input.space_id);
        const m1 = await hasBillModel(db);
        const payment = await db
          .prepare(
            `SELECT id, version, reconcile_status
             FROM payments
             WHERE space_id = ? AND id = ?`,
          )
          .bind(space.id, paymentId)
          .first<{
            id: string;
            version: number;
            reconcile_status: "reconciled" | "needs_review" | "draft_import";
          }>();

        if (!payment) throw new AuthError(404, "payment_not_found");
        if (payment.reconcile_status === "draft_import") {
          throw new AuthError(409, "payment_not_reconcilable");
        }
        if (expectedPaymentVersion !== null && payment.version !== expectedPaymentVersion) {
          throw conflictError;
        }

        if (m1 && !await hasReconciliableFunding(db, space.id, paymentId)) {
          throw new AuthError(409, "payment_funding_incomplete");
        }

        const [estimatedRow, countsRow] = await Promise.all([
          db
            .prepare(
              `SELECT COUNT(*) AS count
               FROM order_items oi
               JOIN orders o ON o.space_id = oi.space_id AND o.id = oi.order_id
               WHERE oi.space_id = ?
                 AND o.payment_id = ?
                 AND o.reconcile_status != 'draft_import'
                 AND oi.reconcile_status != 'draft_import'
                 AND oi.is_estimated = 1`,
            )
            .bind(space.id, paymentId)
            .first<{ count: number }>(),
          db
            .prepare(
              `SELECT
                 (SELECT COUNT(*) FROM orders
                  WHERE space_id = ? AND payment_id = ? AND reconcile_status = 'needs_review') AS order_count,
                 (SELECT COUNT(*) FROM order_items oi
                  JOIN orders o ON o.space_id = oi.space_id AND o.id = oi.order_id
                  WHERE oi.space_id = ? AND o.payment_id = ?
                    AND o.reconcile_status != 'draft_import'
                    AND oi.reconcile_status = 'needs_review') AS item_count`,
            )
            .bind(space.id, paymentId, space.id, paymentId)
            .first<{ order_count: number; item_count: number }>(),
        ]);

        if ((estimatedRow?.count ?? 0) > 0) {
          throw new AuthError(409, "estimated_items_must_be_resolved_first");
        }

        const nowIso = normalizeUtcTimestamp(clock.now());
        const nextPaymentVersion = payment.version + 1;

        const statements: D1PreparedStatement[] = [
          ctx.credentialGuard(),
          spaceWriteGuard(db, space.id, userId),
          db
            .prepare(
              `UPDATE payments
               SET version = version + 1,
                   last_write_token = ?,
                   reconcile_status = 'reconciled',
                   reconcile_note = ?,
                   manually_edited_at = ?,
                   updated_at = ?
               WHERE space_id = ? AND id = ? AND version = ? AND reconcile_status != 'draft_import'`,
            )
            .bind(attemptToken, reconcileNote, nowIso, nowIso, space.id, paymentId, payment.version),
          batchGuardStatement(
            db,
            `EXISTS (
               SELECT 1 FROM payments
               WHERE space_id = ? AND id = ? AND version = ? AND last_write_token = ?
             )
             AND NOT EXISTS (
               SELECT 1
               FROM order_items oi
               JOIN orders o ON o.space_id = oi.space_id AND o.id = oi.order_id
               WHERE oi.space_id = ?
                 AND o.payment_id = ?
                 AND o.reconcile_status != 'draft_import'
                 AND oi.reconcile_status != 'draft_import'
                 AND oi.is_estimated = 1
             )`,
            [space.id, paymentId, nextPaymentVersion, attemptToken, space.id, paymentId],
          ),
          ...(m1 ? [paymentFundingGuard(db, space.id, paymentId)] : []),
          db
            .prepare(
              `UPDATE order_items
               SET reconcile_status = 'reconciled',
                   version = version + 1,
                   manually_edited_at = ?,
                   updated_at = ?
               WHERE space_id = ?
                 AND reconcile_status = 'needs_review'
                 AND order_id IN (
                   SELECT id FROM orders
                   WHERE space_id = ? AND payment_id = ? AND reconcile_status != 'draft_import'
                 )`,
            )
            .bind(nowIso, nowIso, space.id, space.id, paymentId),
          db
            .prepare(
              `UPDATE orders
               SET reconcile_status = 'reconciled',
                   version = version + 1,
                   manually_edited_at = ?,
                   updated_at = ?
               WHERE space_id = ? AND payment_id = ? AND reconcile_status = 'needs_review'`,
            )
            .bind(nowIso, nowIso, space.id, paymentId),
        ];

        await guardedBatch(db, statements, conflictError);

        return {
          action: "confirm_payment_reconciled" as const,
          space_id: space.id,
          payment: {
            id: paymentId,
            version: nextPaymentVersion,
            reconcile_status: "reconciled" as const,
            reconcile_note: reconcileNote,
            manually_edited_at: nowIso,
          },
          cleared_order_count: countsRow?.order_count ?? 0,
          cleared_item_count: countsRow?.item_count ?? 0,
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

async function resolveReimbursementExcessHint(
  ctx: ActorContext,
  input: Record<string, unknown>,
): Promise<ResolveReimbursementExcessHintResult> {
  assertAllowedKeys(input, [
    "action",
    "space_id",
    "reimbursement_id",
    "items",
    "expected_version",
  ]);

  if (!(await hasReimbursementsTable(ctx.db))) {
    throw new AuthError(404, "reimbursement_not_found");
  }

  const reimbursementId = readRequiredText(input.reimbursement_id, "invalid_reimbursement_id");
  const expectedVersion = readOptionalPositiveInt(
    input.expected_version,
    "invalid_expected_version",
  );
  const { space_id: spaceId, reimbursement: current } = await getReimbursement(
    ctx,
    input.space_id,
    reimbursementId,
  );

  if (input.items !== undefined) {
    if (current.status !== "draft") {
      throw new AuthError(409, "reimbursement_not_draft");
    }
    const updated = await updateReimbursement(ctx, reimbursementId, {
      space_id: spaceId,
      items: input.items,
      ...(expectedVersion !== null ? { expected_version: expectedVersion } : {}),
    });
    const resolved = !updated.reimbursement.claim_excess_flagged;
    return {
      action: "resolve_reimbursement_excess_hint",
      space_id: spaceId,
      updated: true,
      resolved,
      guidance: resolved
        ? "草稿报销单申报额已调整，超额标记已清除，可继续提交报销。"
        : "草稿报销单已更新，但仍有明细申报额超出剩余可报销净额，请继续调低申报额。",
      next_step: resolved
        ? {
            tool: "manage_reimbursement",
            action: "submit",
            params: { space_id: spaceId, reimbursement_id: reimbursementId },
          }
        : {
            tool: "resolve_review_item",
            action: "resolve_reimbursement_excess_hint",
            params: { space_id: spaceId, reimbursement_id: reimbursementId },
          },
      reimbursement: updated.reimbursement,
    };
  }

  if (current.status === "draft" && current.claim_excess_flagged) {
    return {
      action: "resolve_reimbursement_excess_hint",
      space_id: spaceId,
      updated: false,
      resolved: false,
      guidance: buildReimbursementGuidance("draft_claim_excess").guidance,
      next_step: {
        tool: "manage_reimbursement",
        action: "update",
        params: {
          space_id: spaceId,
          reimbursement_id: reimbursementId,
          expected_version: current.version,
        },
      },
      reimbursement: current,
    };
  }

  if (current.status === "submitted" && current.claim_excess_flagged) {
    return {
      action: "resolve_reimbursement_excess_hint",
      space_id: spaceId,
      updated: false,
      resolved: false,
      guidance: buildReimbursementGuidance("submitted_claim_excess").guidance,
      next_step: {
        tool: "manage_reimbursement",
        action: "return_to_draft",
        params: {
          space_id: spaceId,
          reimbursement_id: reimbursementId,
          expected_version: current.version,
        },
      },
      reimbursement: current,
    };
  }

  if (current.status === "over_reimbursed" && current.over_reimbursed_base_cents > 0) {
    const overItems = current.items.filter((item) => item.available_over_reimbursed_base_cents > 0);
    return {
      action: "resolve_reimbursement_excess_hint",
      space_id: spaceId,
      updated: false,
      resolved: false,
      guidance: buildReimbursementGuidance("over_reimbursed").guidance,
      next_step: {
        tool: "manage_reimbursement",
        action: "record_adjustment",
        params: {
          space_id: spaceId,
          reimbursement_id: reimbursementId,
          allowed_adjustment_types: ["cash_return", "next_claim_offset"],
          over_reimbursed_items: overItems.map((item) => ({
            order_item_id: item.order_item_id,
            available_over_reimbursed_base_cents: item.available_over_reimbursed_base_cents,
          })),
        },
      },
      reimbursement: current,
    };
  }

  return {
    action: "resolve_reimbursement_excess_hint",
    space_id: spaceId,
    updated: false,
    resolved: true,
    guidance: "该报销单当前无超额异常，无需额外处理。",
    next_step: {
      tool: null,
      action: null,
      params: {},
    },
    reimbursement: current,
  };
}

async function completePaymentFunding(ctx: ActorContext, requestedSpaceId: unknown, input: Record<string, unknown>) {
  assertKeys(input, ["payment_id", "expected_payment_version", "funding_account_id", "payment_legs", "reconcile_note"]);
  const id = readText(input.payment_id, "payment_id");
  const expected = readOptionalPositiveInt(input.expected_payment_version, "invalid_expected_payment_version");
  const account = optionalText(input.funding_account_id, "funding_account_id");
  const explicit = parsePaymentLegs(input.payment_legs);
  if (!account && explicit === null) throw new AuthError(400, "funding_account_required");
  const { db, userId } = ctx;
  const space = await resolveActiveSpace(db, userId, requestedSpaceId);
  if (!await hasBillModel(db)) throw new AuthError(404, "payment_not_found");
  const conflict = new AuthError(409, "review_write_conflict");
  try {
    const { value } = await runWithOptimisticLockRetry(async ({ attemptToken }) => {
      const row = await db.prepare(`SELECT id, funding_account_id, version, reconcile_status, reconcile_note, currency,
        amount_cents, base_amount_cents, platform_discount_cents, platform_fee_cents FROM payments WHERE space_id = ? AND id = ?`)
        .bind(space.id, id).first<PaymentHeadDbRow>();
      if (!row) throw new AuthError(404, "payment_not_found");
      if (expected !== null && expected !== row.version) throw conflict;
      const oldLegs = (await loadPaymentLegs(db, space.id, [id])).get(id) ?? [];
      if (row.reconcile_status !== "needs_review" || row.amount_cents === 0 || row.funding_account_id ||
        oldLegs.some((leg) => leg.leg_type === "funding_account")) throw new AuthError(409, "payment_funding_already_present");
      const amount = BigInt(row.amount_cents);
      const base = BigInt(row.base_amount_cents);
      const legs = buildPaymentLegs({
        explicit: explicit ?? [{ leg_type: "funding_account", funding_account_id: account,
          amount_cents: row.amount_cents, base_amount_cents: row.base_amount_cents, label: null }, ...oldLegs],
        account, amount, base, discount: BigInt(row.platform_discount_cents), sameCurrency: row.currency === space.base_currency,
      });
      const { funding, fundingAccountId } = legTotals(legs);
      const accountIds = funding.map((leg) => leg.funding_account_id!);
      const usable = await db.prepare(`SELECT COUNT(*) AS count FROM accounts WHERE space_id = ? AND is_archived = 0
        AND account_kind = 'funding_account' AND id IN (${accountIds.map(() => "?").join(",")})`)
        .bind(space.id, ...accountIds).first<number>("count");
      if (usable !== accountIds.length) throw new AuthError(400, "invalid_funding_account_id");
      const { ordersByPayment, itemsByPayment } = await loadPaymentOrdersAndItems(db, space.id, [id], true);
      const orders = ordersByPayment.get(id) ?? [];
      const items = itemsByPayment.get(id) ?? [];
      const metrics = buildPaymentBalanceMetrics(row, orders, items);
      const status = metrics.hasAllocationMismatch || metrics.estimatedItemCount ? "needs_review" : "reconciled";
      const now = ctx.clock.nowIso();
      const note = input.reconcile_note === undefined ? row.reconcile_note : optionalText(input.reconcile_note, "reconcile_note", 500);
      await guardedBatch(db, [
        ctx.credentialGuard(), spaceWriteGuard(db, space.id, userId), fundingAccountsGuard(db, space.id, accountIds),
        db.prepare(`UPDATE payments SET funding_account_id = ?, reconcile_status = ?, reconcile_note = ?,
          version = version + 1, last_write_token = ?, manually_edited_at = ?, updated_at = ?
          WHERE space_id = ? AND id = ? AND version = ? AND reconcile_status = 'needs_review'`)
          .bind(fundingAccountId, status, note, attemptToken, now, now, space.id, id, row.version),
        batchGuardStatement(db, "EXISTS (SELECT 1 FROM payments WHERE space_id = ? AND id = ? AND last_write_token = ?)",
          [space.id, id, attemptToken]),
        db.prepare("DELETE FROM payment_legs WHERE space_id = ? AND payment_id = ?").bind(space.id, id),
        ...insertPaymentLegs(db, space.id, id, legs, now),
        paymentFundingGuard(db, space.id, id),
        ...(status === "reconciled" ? [
          db.prepare(`UPDATE orders SET reconcile_status = 'reconciled', version = version + 1, updated_at = ?
            WHERE space_id = ? AND payment_id = ? AND reconcile_status = 'needs_review'`).bind(now, space.id, id),
          db.prepare(`UPDATE order_items SET reconcile_status = 'reconciled', version = version + 1, updated_at = ?
            WHERE space_id = ? AND reconcile_status = 'needs_review'
              AND order_id IN (SELECT id FROM orders WHERE space_id = ? AND payment_id = ? AND reconcile_status != 'draft_import')`)
            .bind(now, space.id, space.id, id),
        ] : []),
      ], conflict);
      return { action: "complete_payment_funding" as const, space_id: space.id,
        payment: { id, funding_account_id: fundingAccountId, payment_legs: legs, reconcile_status: status, version: row.version + 1 } };
    }, { isConflictError: (error) => error === conflict });
    return value;
  } catch (error) {
    if (error instanceof OptimisticLockConflictError) throw conflict;
    throw error;
  }
}

export async function resolveReviewItem(
  ctx: ActorContext,
  input: Record<string, unknown>,
): Promise<ResolveReviewItemResult> {
  if (!input || typeof input !== "object" || Array.isArray(input)) {
    throw new AuthError(400, "invalid_arguments");
  }
  const action = input.action;
  switch (action) {
    case "resolve_source_conflict":
      return resolveSourceConflict(ctx, input);
    case "link_orphan_refund":
    case "reject_refund_candidate":
    case "confirm_orphan_refund":
    case "complete_income_account":
    case "complete_payment_funding": {
      const { action: _action, space_id, ...fields } = input;
      if (action === "complete_income_account") return completeIncomeAccount(ctx, space_id, fields);
      if (action === "complete_payment_funding") return completePaymentFunding(ctx, space_id, fields);
      return reviewOrphanRefund(ctx, space_id, action, fields);
    }
    case "resolve_item":
      return resolveOrderItemReview(ctx, input);
    case "adjust_frozen_allocation": {
      assertAllowedKeys(input, [
        "action",
        "space_id",
        "order_item_id",
        "allocated_order_cents",
        "allocated_payment_cents",
        "allocated_base_cents",
        "reason",
        "expected_payment_version",
      ]);
      const { action: _ignored, ...adjustInput } = input;
      const adjusted = await adjustFrozenAllocation(ctx, adjustInput, {
        clearItemReviewOnAdjust: true,
      });
      return {
        action: "adjust_frozen_allocation",
        ...adjusted,
      };
    }
    case "confirm_payment_reconciled":
      return confirmPaymentReconciled(ctx, input);
    case "resolve_reimbursement_excess_hint":
      return resolveReimbursementExcessHint(ctx, input);
    default:
      throw new AuthError(400, "invalid_action");
  }
}

export async function executeReviewQueueCommand(
  ctx: ActorContext,
  input: Record<string, unknown>,
): Promise<ReviewQueueResult | ResolveReviewItemResult> {
  if (!input || typeof input !== "object" || Array.isArray(input)) {
    throw new AuthError(400, "invalid_arguments");
  }
  if (input.action === "list") {
    const { action: _ignored, ...listInput } = input;
    return listReviewQueue(ctx, listInput);
  }
  return resolveReviewItem(ctx, input);
}
