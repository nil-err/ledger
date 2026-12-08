import { AuthError, guardedBatch } from "../auth/identity";
import { spaceWriteGuard } from "../auth/spaces";
import {
  formatDateInTimeZone,
  isValidCalendarDate,
  normalizeUtcTimestamp,
  type CalendarDate,
  type ClockPort,
  type UtcTimestamp,
} from "../platform/clock";
import {
  batchGuardStatement,
  OptimisticLockConflictError,
  runWithOptimisticLockRetry,
} from "../platform/d1";
import { prepareDraftReimbursementAttachmentDeletion } from "./attachments";
import { resolveActiveSpace, type ActorContext } from "./dictionaries";
import { executeIdempotentCommand, parseIdempotencyKey } from "./idempotency";
import { safeMinorUnits } from "./purchase-amounts";

export const REIMBURSEMENT_STATUSES = [
  "draft",
  "submitted",
  "reimbursed",
  "over_reimbursed",
  "settled",
] as const;
export type ReimbursementStatus = (typeof REIMBURSEMENT_STATUSES)[number];

export const REIMBURSEMENT_ADJUSTMENT_TYPES = [
  "cash_return",
  "next_claim_offset",
] as const;
export type ReimbursementAdjustmentType = (typeof REIMBURSEMENT_ADJUSTMENT_TYPES)[number];

export const REIMBURSEMENT_ADJUSTMENT_STATUSES = [
  "reserved",
  "applied",
  "cancelled",
] as const;
export type ReimbursementAdjustmentStatus = (typeof REIMBURSEMENT_ADJUSTMENT_STATUSES)[number];

export type ReimbursementBasis = "submitted_and_reimbursed" | "reimbursed_only";

export const REIMBURSEMENT_ACTIONS = [
  "list",
  "get",
  "create",
  "update",
  "delete",
  "cancel",
  "submit",
  "return_to_draft",
  "record_payout",
  "record_adjustment",
  "cancel_adjustment",
] as const;
export type ReimbursementAction = (typeof REIMBURSEMENT_ACTIONS)[number];

const MAX_ITEMS_PER_REIMBURSEMENT = 50;
const SQL_IN_CHUNK_SIZE = 40;
const ISO_TIMESTAMP_WITH_TZ_RE =
  /^(\d{4}-\d{2}-\d{2})T(\d{2}):(\d{2}):(\d{2})(?:\.\d{1,9})?(Z|([+-])(\d{2}):(\d{2}))$/;

const idField = { type: "string", minLength: 1, maxLength: 128 };
const noteField = { type: ["string", "null"], maxLength: 500 };
const positiveMinorUnits = { type: "integer", minimum: 1, maximum: Number.MAX_SAFE_INTEGER };
const minorUnits = { type: "integer", minimum: 0, maximum: Number.MAX_SAFE_INTEGER };
const calendarDateField = { type: "string", pattern: "^[0-9]{4}-[0-9]{2}-[0-9]{2}$" };

const offsetApplicationSchema = {
  type: "object",
  properties: {
    adjustment_id: idField,
    applied_base_cents: positiveMinorUnits,
  },
  required: ["adjustment_id", "applied_base_cents"],
  additionalProperties: false,
};

const payoutLineSchema = {
  type: "object",
  properties: {
    order_item_id: idField,
    cash_payout_base_cents: minorUnits,
    offset_applied_base_cents: minorUnits,
    offset_applications: {
      type: "array",
      maxItems: MAX_ITEMS_PER_REIMBURSEMENT,
      items: offsetApplicationSchema,
    },
  },
  required: ["order_item_id"],
  additionalProperties: false,
};

export const manageReimbursementInputSchema = {
  type: "object",
  properties: {
    action: {
      type: "string",
      enum: [...REIMBURSEMENT_ACTIONS],
      description: "Reimbursement operation to perform.",
    },
    space_id: {
      ...idField,
      description: "Optional target Space identifier; defaults to the User's default Space.",
    },
    reimbursement_id: {
      ...idField,
      description: "Target Reimbursement identifier (required for get, update, delete, cancel, submit, return_to_draft, record_payout, record_adjustment; optional for cancel_adjustment).",
    },
    title: {
      type: "string",
      minLength: 1,
      maxLength: 200,
      description: "Reimbursement claim title (required for create).",
    },
    claimant_user_id: {
      ...idField,
      description: "Space Member User claiming the reimbursement (defaults to caller on create).",
    },
    note: {
      ...noteField,
      description: "Optional memo note.",
    },
    items: {
      type: "array",
      maxItems: MAX_ITEMS_PER_REIMBURSEMENT,
      description: "Order Items and partial/full claimed amounts in Space Base Currency minor units.",
      items: {
        type: "object",
        properties: {
          order_item_id: idField,
          claimed_base_cents: positiveMinorUnits,
        },
        required: ["order_item_id", "claimed_base_cents"],
        additionalProperties: false,
      },
    },
    expected_version: {
      ...positiveMinorUnits,
      description: "Optional optimistic-lock version check for the target Reimbursement.",
    },
    idempotency_key: {
      ...idField,
      description: "Required for action='record_payout': caller-provided command idempotency key.",
    },
    order_item_id: {
      ...idField,
      description: "Target Order Item identifier for single-item record_payout or record_adjustment.",
    },
    cash_payout_base_cents: {
      ...minorUnits,
      description: "Cash received in Space Base Currency minor units for single-item record_payout.",
    },
    offset_applied_base_cents: {
      ...minorUnits,
      description: "Total next-claim offset applied for single-item record_payout; must equal SUM(offset_applications).",
    },
    offset_applications: {
      type: "array",
      maxItems: MAX_ITEMS_PER_REIMBURSEMENT,
      items: offsetApplicationSchema,
      description: "Reserved next_claim_offset adjustments consumed by single-item record_payout.",
    },
    payouts: {
      type: "array",
      minItems: 1,
      maxItems: MAX_ITEMS_PER_REIMBURSEMENT,
      items: payoutLineSchema,
      description: "Multi-item payout lines for record_payout (mutually exclusive with top-level order_item_id).",
    },
    reimbursed_account_id: {
      type: ["string", "null"],
      minLength: 1,
      maxLength: 128,
      description: "Optional active Funding Account receiving the reimbursement payout.",
    },
    paid_at: {
      type: "string",
      maxLength: 64,
      description: "Optional ISO-8601 timestamp with timezone (normalized to 24-char UTC ms Z); defaults to current UTC time.",
    },
    paid_on: {
      ...calendarDateField,
      description: "Optional local Gregorian payout date (YYYY-MM-DD); defaults to paid_at in Space timezone.",
    },
    adjustment_id: {
      ...idField,
      description: "Target Adjustment identifier for action='cancel_adjustment'.",
    },
    adjustment_type: {
      type: "string",
      enum: [...REIMBURSEMENT_ADJUSTMENT_TYPES],
      description: "Adjustment kind for record_adjustment: 'cash_return' or 'next_claim_offset'.",
    },
    amount_base_cents: {
      ...positiveMinorUnits,
      description: "Positive adjustment amount in Space Base Currency minor units.",
    },
    offset_target_reimbursement_id: {
      type: ["string", "null"],
      minLength: 1,
      maxLength: 128,
      description: "Target draft/submitted Reimbursement ID (required for next_claim_offset, null/omitted for cash_return).",
    },
    settled_on: {
      ...calendarDateField,
      description: "Optional local Gregorian adjustment date (YYYY-MM-DD); defaults to today in Space timezone.",
    },
    status: {
      type: "string",
      enum: [...REIMBURSEMENT_STATUSES],
      description: "For action='list': filter by Reimbursement status.",
    },
    claim_excess_flagged: {
      type: "boolean",
      description: "For action='list': filter by claim_excess_flagged state.",
    },
    limit: {
      type: "integer",
      minimum: 1,
      maximum: 200,
      description: "For action='list': maximum items to return (default 50).",
    },
    offset: {
      type: "integer",
      minimum: 0,
      maximum: 100_000,
      description: "For action='list': zero-based pagination offset (default 0).",
    },
  },
  required: ["action"],
  additionalProperties: false,
} as const;

export interface ReimbursementItemDetail {
  readonly id: string;
  readonly reimbursement_id: string;
  readonly order_item_id: string;
  readonly order_item_title: string;
  readonly merchant_name: string;
  readonly paid_on: CalendarDate;
  readonly allocated_base_cents: number;
  readonly refunded_principal_base_cents: number;
  readonly post_refund_base_cents: number;
  readonly claimed_base_cents: number;
  readonly reimbursed_base_cents: number;
  readonly unpaid_base_cents: number;
  readonly over_reimbursed_base_cents: number;
  readonly unapplied_reserved_offset_base_cents: number;
  readonly available_over_reimbursed_base_cents: number;
  readonly created_at: UtcTimestamp;
  readonly updated_at: UtcTimestamp;
}

export interface ReimbursementOffsetApplicationDetail {
  readonly id: string;
  readonly adjustment_id: string;
  readonly payout_id: string;
  readonly target_reimbursement_id: string;
  readonly source_reimbursement_id: string;
  readonly source_reimbursement_title: string;
  readonly source_order_item_id: string;
  readonly applied_base_cents: number;
  readonly created_at: UtcTimestamp;
}

export interface ReimbursementPayoutDetail {
  readonly id: string;
  readonly reimbursement_id: string;
  readonly order_item_id: string;
  readonly order_item_title: string;
  readonly cash_payout_base_cents: number;
  readonly offset_applied_base_cents: number;
  readonly total_settled_base_cents: number;
  readonly reimbursed_account_id: string | null;
  readonly reimbursed_account_name: string | null;
  readonly paid_at: UtcTimestamp;
  readonly paid_on: CalendarDate;
  readonly note: string | null;
  readonly created_by_user_id: string;
  readonly created_at: UtcTimestamp;
  readonly offset_applications: readonly ReimbursementOffsetApplicationDetail[];
}

export interface ReimbursementAdjustmentDetail {
  readonly id: string;
  readonly reimbursement_id: string;
  readonly reimbursement_title: string;
  readonly order_item_id: string;
  readonly order_item_title: string;
  readonly adjustment_type: ReimbursementAdjustmentType;
  readonly status: ReimbursementAdjustmentStatus;
  readonly amount_base_cents: number;
  readonly applied_base_cents: number;
  readonly remaining_base_cents: number;
  readonly offset_target_reimbursement_id: string | null;
  readonly offset_target_reimbursement_title: string | null;
  readonly settled_on: CalendarDate;
  readonly note: string | null;
  readonly created_by_user_id: string;
  readonly created_at: UtcTimestamp;
}

export interface ReimbursementRecord {
  readonly id: string;
  readonly space_id: string;
  readonly claimant_user_id: string;
  readonly claimant_display_name: string;
  readonly title: string;
  readonly status: ReimbursementStatus;
  readonly claim_excess_flagged: boolean;
  readonly submitted_at: UtcTimestamp | null;
  readonly reimbursed_at: UtcTimestamp | null;
  readonly over_reimbursed_base_cents: number;
  readonly settled_at: UtcTimestamp | null;
  readonly version: number;
  readonly note: string | null;
  readonly created_at: UtcTimestamp;
  readonly updated_at: UtcTimestamp;
  readonly total_claimed_base_cents: number;
  readonly total_reimbursed_base_cents: number;
  readonly total_unpaid_base_cents: number;
  readonly incoming_reserved_offset_base_cents: number;
  readonly available_target_offset_base_cents: number;
  readonly items: readonly ReimbursementItemDetail[];
  readonly payouts: readonly ReimbursementPayoutDetail[];
  readonly adjustments: readonly ReimbursementAdjustmentDetail[];
  readonly incoming_offsets: readonly ReimbursementAdjustmentDetail[];
}

export interface ListReimbursementsResult {
  readonly space_id: string;
  readonly base_currency: string;
  readonly timezone: string;
  readonly total_count: number;
  readonly limit: number;
  readonly offset: number;
  readonly has_more: boolean;
  readonly reimbursements: readonly ReimbursementRecord[];
}

export interface AffectedReimbursementSummary {
  readonly id: string;
  readonly status: ReimbursementStatus;
  readonly version: number;
  readonly claim_excess_flagged: boolean;
  readonly over_reimbursed_base_cents: number;
  readonly item_over_reimbursed_base_cents: number;
}

export interface PayoutLineResult {
  readonly id: string;
  readonly reimbursement_id: string;
  readonly order_item_id: string;
  readonly cash_payout_base_cents: number;
  readonly offset_applied_base_cents: number;
  readonly total_settled_base_cents: number;
  readonly reimbursed_account_id: string | null;
  readonly paid_at: UtcTimestamp;
  readonly paid_on: CalendarDate;
  readonly created_at: UtcTimestamp;
  readonly offset_applications: readonly {
    readonly id: string;
    readonly adjustment_id: string;
    readonly source_reimbursement_id: string;
    readonly source_order_item_id: string;
    readonly applied_base_cents: number;
  }[];
}

export interface RecordPayoutResult {
  readonly space_id: string;
  readonly reimbursement: {
    readonly id: string;
    readonly status: ReimbursementStatus;
    readonly version: number;
    readonly claim_excess_flagged: boolean;
    readonly reimbursed_at: UtcTimestamp | null;
    readonly over_reimbursed_base_cents: number;
    readonly total_claimed_base_cents: number;
    readonly total_reimbursed_base_cents: number;
  };
  readonly payouts: readonly PayoutLineResult[];
  readonly updated_source_reimbursements: readonly {
    readonly id: string;
    readonly status: ReimbursementStatus;
    readonly version: number;
    readonly over_reimbursed_base_cents: number;
    readonly settled_at: UtcTimestamp | null;
  }[];
  readonly updated_adjustments: readonly {
    readonly id: string;
    readonly status: ReimbursementAdjustmentStatus;
    readonly amount_base_cents: number;
    readonly cumulative_applied_base_cents: number;
  }[];
}

export interface RecordAdjustmentResult {
  readonly space_id: string;
  readonly adjustment: {
    readonly id: string;
    readonly reimbursement_id: string;
    readonly order_item_id: string;
    readonly adjustment_type: ReimbursementAdjustmentType;
    readonly status: ReimbursementAdjustmentStatus;
    readonly amount_base_cents: number;
    readonly offset_target_reimbursement_id: string | null;
    readonly settled_on: CalendarDate;
    readonly note: string | null;
    readonly created_at: UtcTimestamp;
  };
  readonly source_reimbursement: {
    readonly id: string;
    readonly status: ReimbursementStatus;
    readonly version: number;
    readonly over_reimbursed_base_cents: number;
    readonly settled_at: UtcTimestamp | null;
  };
  readonly target_reimbursement?: {
    readonly id: string;
    readonly status: ReimbursementStatus;
    readonly version: number;
  };
}

export interface CancelAdjustmentResult {
  readonly space_id: string;
  readonly adjustment: {
    readonly id: string;
    readonly reimbursement_id: string;
    readonly order_item_id: string;
    readonly adjustment_type: ReimbursementAdjustmentType;
    readonly status: ReimbursementAdjustmentStatus;
    readonly amount_base_cents: number;
    readonly applied_base_cents: number;
    readonly released_base_cents: number;
    readonly offset_target_reimbursement_id: string | null;
  };
  readonly source_reimbursement: {
    readonly id: string;
    readonly status: ReimbursementStatus;
    readonly version: number;
    readonly over_reimbursed_base_cents: number;
  };
  readonly target_reimbursement: {
    readonly id: string;
    readonly status: ReimbursementStatus;
    readonly version: number;
  };
}

export interface CancelReimbursementResult {
  readonly space_id: string;
  readonly audit_retained: true;
  readonly cancelled_adjustment_ids: readonly string[];
  readonly reimbursement: ReimbursementRecord;
}

export interface DeleteReimbursementResult {
  readonly space_id: string;
  readonly deleted_reimbursement_id: string;
  readonly audit_retained: boolean;
  readonly cancelled_adjustment_ids: readonly string[];
  readonly reimbursement?: ReimbursementRecord;
}

export interface OrderItemReimbursementImpactPlan {
  readonly lockStatements: readonly D1PreparedStatement[];
  readonly guardStatements: readonly D1PreparedStatement[];
  readonly mutationStatements: readonly D1PreparedStatement[];
  readonly affectedReimbursements: readonly AffectedReimbursementSummary[];
}

export interface LifoPayoutInput {
  readonly id: string;
  readonly reimbursementId: string;
  readonly paidAt: string;
  readonly totalSettledBase: bigint;
}

export interface LifoReimbursementItemInput {
  readonly reimbursementId: string;
  readonly reimbursedBase: bigint;
  readonly settledOutBase: bigint;
}

interface ReimbursementHeadRow {
  id: string;
  space_id: string;
  claimant_user_id: string;
  claimant_display_name: string;
  title: string;
  status: ReimbursementStatus;
  claim_excess_flagged: number;
  submitted_at: string | null;
  reimbursed_at: string | null;
  over_reimbursed_base_cents: number;
  settled_at: string | null;
  version: number;
  note: string | null;
  created_at: string;
  updated_at: string;
}

interface ReimbursementItemRow {
  id: string;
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
  created_at: string;
  updated_at: string;
}

interface ReimbursementPayoutRow {
  id: string;
  reimbursement_id: string;
  order_item_id: string;
  order_item_title: string;
  cash_payout_base_cents: number;
  offset_applied_base_cents: number;
  total_settled_base_cents: number;
  reimbursed_account_id: string | null;
  reimbursed_account_name: string | null;
  paid_at: string;
  paid_on: string;
  note: string | null;
  created_by_user_id: string;
  created_at: string;
}

interface OffsetAppRow {
  id: string;
  adjustment_id: string;
  payout_id: string;
  target_reimbursement_id: string;
  source_reimbursement_id: string;
  source_reimbursement_title: string;
  source_order_item_id: string;
  applied_base_cents: number;
  created_at: string;
}

interface AdjustmentRow {
  id: string;
  reimbursement_id: string;
  reimbursement_title: string;
  order_item_id: string;
  order_item_title: string;
  adjustment_type: ReimbursementAdjustmentType;
  status: ReimbursementAdjustmentStatus;
  amount_base_cents: number;
  applied_base_cents: number;
  offset_target_reimbursement_id: string | null;
  offset_target_reimbursement_title: string | null;
  settled_on: string;
  note: string | null;
  created_by_user_id: string;
  created_at: string;
}

interface OrderItemBaseRow {
  id: string;
  payment_id: string;
  payment_version: number;
  allocated_base_cents: number;
  allocation_frozen: number;
  item_reconcile_status: "reconciled" | "needs_review" | "draft_import";
  order_reconcile_status: "reconciled" | "needs_review" | "draft_import";
  payment_reconcile_status: "reconciled" | "needs_review" | "draft_import";
  refunded_principal_base_cents: number;
}

interface LinkedReimbItemRow {
  reimbursement_item_id: string;
  reimbursement_id: string;
  order_item_id: string;
  claimed_base_cents: number;
  reimbursed_base_cents: number;
  over_reimbursed_base_cents: number;
  status: ReimbursementStatus;
  claim_excess_flagged: number;
  reimb_over_reimbursed_base_cents: number;
  settled_at: string | null;
  version: number;
}

interface ItemAdjustmentSummaryRow {
  id: string;
  reimbursement_id: string;
  order_item_id: string;
  adjustment_type: ReimbursementAdjustmentType;
  status: ReimbursementAdjustmentStatus;
  amount_base_cents: number;
  applied_base_cents: number;
}

/**
 * Probes whether the incremental T9 `reimbursements` table exists in the current D1 schema.
 * Keeps cumulative T1..T7 test prefixes runnable without referencing unmigrated T9 tables.
 */
export async function hasReimbursementsTable(db: D1Database): Promise<boolean> {
  const row = await db
    .prepare("SELECT 1 AS present FROM sqlite_master WHERE type = 'table' AND name = 'reimbursements'")
    .first<{ present: number }>();
  return row?.present === 1;
}

/**
 * Exact §4.4 per-Order-Item effective reimbursement deduction under the chosen reporting basis.
 * `totalSettledOutBase` includes only applied cash_return + applied reimbursement_offset_applications
 * (strictly excluding reserved and cancelled adjustments).
 */
export function computeEffectiveReimbursementDeduction(params: {
  readonly postRefundBase: bigint;
  readonly submittedUnpaidClaimedBase: bigint;
  readonly totalReimbursedBase: bigint;
  readonly totalSettledOutBase: bigint;
  readonly basis: ReimbursementBasis;
}): bigint {
  const {
    postRefundBase,
    submittedUnpaidClaimedBase,
    totalReimbursedBase,
    totalSettledOutBase,
    basis,
  } = params;
  if (postRefundBase <= 0n) return 0n;
  const raw =
    basis === "submitted_and_reimbursed"
      ? submittedUnpaidClaimedBase + totalReimbursedBase - totalSettledOutBase
      : totalReimbursedBase - totalSettledOutBase;
  const nonNegative = raw > 0n ? raw : 0n;
  return nonNegative < postRefundBase ? nonNegative : postRefundBase;
}

/**
 * Deterministic LIFO over-reimbursement attribution across all reimbursements sharing one Order Item.
 * Payouts are sorted by `(paid_at DESC, id DESC)`; previously settled-out amounts for each
 * reimbursement are absorbed from its most recent payouts first, then remaining excess
 * `MAX(0, SUM(reimbursed - settled_out) - postRefundBase)` is assigned LIFO.
 */
export function allocateLifoOverReimbursement(params: {
  readonly postRefundBase: bigint;
  readonly items: readonly LifoReimbursementItemInput[];
  readonly payouts: readonly LifoPayoutInput[];
}): Map<string, bigint> {
  const result = new Map<string, bigint>();
  const settledLeft = new Map<string, bigint>();
  let totalNetRetained = 0n;

  for (const item of params.items) {
    result.set(item.reimbursementId, 0n);
    const settled = item.settledOutBase > 0n ? item.settledOutBase : 0n;
    const netRetained = item.reimbursedBase > settled ? item.reimbursedBase - settled : 0n;
    totalNetRetained += netRetained;
    settledLeft.set(item.reimbursementId, settled);
  }

  let remainingExcess = totalNetRetained > params.postRefundBase
    ? totalNetRetained - params.postRefundBase
    : 0n;
  if (remainingExcess === 0n) {
    return result;
  }

  const orderedPayouts = [...params.payouts].sort((a, b) => {
    if (a.paidAt !== b.paidAt) return a.paidAt > b.paidAt ? -1 : 1;
    if (a.id !== b.id) return a.id > b.id ? -1 : 1;
    return 0;
  });

  for (const payout of orderedPayouts) {
    if (remainingExcess === 0n) break;
    const settled = settledLeft.get(payout.reimbursementId) ?? 0n;
    const absorbed = payout.totalSettledBase < settled ? payout.totalSettledBase : settled;
    settledLeft.set(payout.reimbursementId, settled - absorbed);
    const payoutNet = payout.totalSettledBase - absorbed;
    if (payoutNet <= 0n) continue;
    const assign = remainingExcess < payoutNet ? remainingExcess : payoutNet;
    result.set(payout.reimbursementId, (result.get(payout.reimbursementId) ?? 0n) + assign);
    remainingExcess -= assign;
  }

  return result;
}

function validateAllowedFields(value: unknown, allowedKeys: readonly string[]): Record<string, unknown> {
  if (!value || typeof value !== "object" || Array.isArray(value)) {
    throw new AuthError(400, "invalid_arguments");
  }
  const allowed = new Set(allowedKeys);
  for (const key of Object.keys(value)) {
    if (!allowed.has(key)) {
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

function readOptionalText(value: unknown, errorCode: string, maxLength = 128): string | null {
  if (value === undefined || value === null) return null;
  if (typeof value !== "string") throw new AuthError(400, errorCode);
  const trimmed = value.trim();
  if (!trimmed) return null;
  if (trimmed.length > maxLength) throw new AuthError(400, errorCode);
  return trimmed;
}

function readAmount(value: unknown, min = 0): bigint {
  if (typeof value !== "number" || !Number.isSafeInteger(value) || value < min) {
    throw new AuthError(400, "invalid_amount");
  }
  return BigInt(value);
}

function readOptionalVersion(value: unknown): number | null {
  if (value === undefined || value === null) return null;
  if (typeof value !== "number" || !Number.isSafeInteger(value) || value < 1) {
    throw new AuthError(400, "invalid_expected_version");
  }
  return value;
}

function readOptionalCalendarDate(value: unknown): CalendarDate | null {
  if (value === undefined || value === null || value === "") return null;
  if (typeof value !== "string" || !isValidCalendarDate(value)) {
    throw new AuthError(400, "invalid_calendar_date");
  }
  return value;
}

function parsePaidAtTimestamp(value: unknown, clock: ClockPort): UtcTimestamp {
  if (value === undefined || value === null || value === "") {
    return clock.nowIso();
  }
  if (typeof value !== "string") {
    throw new AuthError(400, "invalid_paid_at");
  }
  const trimmed = value.trim();
  const match = ISO_TIMESTAMP_WITH_TZ_RE.exec(trimmed);
  if (!match) {
    throw new AuthError(400, "invalid_paid_at");
  }
  const datePart = match[1]!;
  const hour = Number(match[2]);
  const minute = Number(match[3]);
  const second = Number(match[4]);
  const offsetHour = match[7] !== undefined ? Number(match[7]) : 0;
  const offsetMinute = match[8] !== undefined ? Number(match[8]) : 0;
  if (
    !isValidCalendarDate(datePart) ||
    hour > 23 ||
    minute > 59 ||
    second > 59 ||
    offsetHour > 23 ||
    offsetMinute > 59
  ) {
    throw new AuthError(400, "invalid_paid_at");
  }
  try {
    return normalizeUtcTimestamp(trimmed);
  } catch {
    throw new AuthError(400, "invalid_paid_at");
  }
}

interface ClaimItemInput {
  readonly orderItemId: string;
  readonly claimedBase: bigint;
}

function parseClaimItems(value: unknown): ClaimItemInput[] {
  if (!Array.isArray(value) || value.length > MAX_ITEMS_PER_REIMBURSEMENT) {
    throw new AuthError(400, "invalid_reimbursement_items");
  }
  const seen = new Set<string>();
  const parsed: ClaimItemInput[] = [];
  for (const raw of value) {
    const entry = validateAllowedFields(raw, ["order_item_id", "claimed_base_cents"]);
    const orderItemId = readRequiredText(entry.order_item_id, "invalid_order_item_id");
    if (seen.has(orderItemId)) {
      throw new AuthError(400, "duplicate_order_item_id");
    }
    seen.add(orderItemId);
    const claimedBase = readAmount(entry.claimed_base_cents, 1);
    parsed.push({ orderItemId, claimedBase });
  }
  return parsed;
}

interface OffsetApplicationInput {
  readonly adjustmentId: string;
  readonly appliedBase: bigint;
}

interface NormalizedPayoutLineInput {
  readonly orderItemId: string;
  readonly cashPayoutBase: bigint;
  readonly offsetAppliedBase: bigint;
  readonly totalSettledBase: bigint;
  readonly offsetApplications: readonly OffsetApplicationInput[];
}

function parseOffsetApplications(raw: unknown): OffsetApplicationInput[] {
  if (raw === undefined || raw === null) return [];
  if (!Array.isArray(raw) || raw.length > MAX_ITEMS_PER_REIMBURSEMENT) {
    throw new AuthError(400, "invalid_offset_applications");
  }
  const seen = new Set<string>();
  const parsed: OffsetApplicationInput[] = [];
  for (const item of raw) {
    const entry = validateAllowedFields(item, ["adjustment_id", "applied_base_cents"]);
    const adjustmentId = readRequiredText(entry.adjustment_id, "invalid_adjustment_id");
    if (seen.has(adjustmentId)) {
      throw new AuthError(400, "duplicate_adjustment_id");
    }
    seen.add(adjustmentId);
    const appliedBase = readAmount(entry.applied_base_cents, 1);
    parsed.push({ adjustmentId, appliedBase });
  }
  return parsed;
}

function parseSinglePayoutLine(entry: Record<string, unknown>): NormalizedPayoutLineInput {
  const orderItemId = readRequiredText(entry.order_item_id, "invalid_order_item_id");
  const cashPayoutBase =
    entry.cash_payout_base_cents === undefined ? 0n : readAmount(entry.cash_payout_base_cents, 0);
  const offsetApplications = parseOffsetApplications(entry.offset_applications);
  const sumApplied = offsetApplications.reduce((sum, app) => sum + app.appliedBase, 0n);
  const explicitOffset =
    entry.offset_applied_base_cents === undefined
      ? null
      : readAmount(entry.offset_applied_base_cents, 0);
  if (explicitOffset !== null && explicitOffset !== sumApplied) {
    throw new AuthError(400, "offset_applied_mismatch");
  }
  const offsetAppliedBase = explicitOffset ?? sumApplied;
  const totalSettledBase = cashPayoutBase + offsetAppliedBase;
  if (totalSettledBase <= 0n || totalSettledBase > BigInt(Number.MAX_SAFE_INTEGER)) {
    throw new AuthError(400, "invalid_amount");
  }
  return {
    orderItemId,
    cashPayoutBase,
    offsetAppliedBase,
    totalSettledBase,
    offsetApplications,
  };
}

function parsePayoutLines(input: Record<string, unknown>): NormalizedPayoutLineInput[] {
  const hasBatchArray = input.payouts !== undefined;
  const hasSingleFields =
    input.order_item_id !== undefined ||
    input.cash_payout_base_cents !== undefined ||
    input.offset_applied_base_cents !== undefined ||
    input.offset_applications !== undefined;

  if (hasBatchArray && hasSingleFields) {
    throw new AuthError(400, "invalid_arguments");
  }
  if (!hasBatchArray && !hasSingleFields) {
    throw new AuthError(400, "invalid_arguments");
  }

  if (hasBatchArray) {
    if (
      !Array.isArray(input.payouts) ||
      input.payouts.length === 0 ||
      input.payouts.length > MAX_ITEMS_PER_REIMBURSEMENT
    ) {
      throw new AuthError(400, "invalid_arguments");
    }
    const seenItems = new Set<string>();
    const lines: NormalizedPayoutLineInput[] = [];
    for (const raw of input.payouts) {
      const entry = validateAllowedFields(raw, [
        "order_item_id",
        "cash_payout_base_cents",
        "offset_applied_base_cents",
        "offset_applications",
      ]);
      const line = parseSinglePayoutLine(entry);
      if (seenItems.has(line.orderItemId)) {
        throw new AuthError(400, "duplicate_order_item_id");
      }
      seenItems.add(line.orderItemId);
      lines.push(line);
    }
    return lines;
  }

  return [
    parseSinglePayoutLine({
      order_item_id: input.order_item_id,
      cash_payout_base_cents: input.cash_payout_base_cents,
      offset_applied_base_cents: input.offset_applied_base_cents,
      offset_applications: input.offset_applications,
    }),
  ];
}

function uniqueSorted(values: Iterable<string>): string[] {
  return [...new Set(values)].sort((a, b) => a.localeCompare(b));
}

function itemAdjustmentKey(reimbursementId: string, orderItemId: string): string {
  return `${reimbursementId}\u0000${orderItemId}`;
}

async function loadOrderItemsWithRefunds(
  db: D1Database,
  spaceId: string,
  orderItemIds: readonly string[],
): Promise<Map<string, OrderItemBaseRow>> {
  const byId = new Map<string, OrderItemBaseRow>();
  const unique = uniqueSorted(orderItemIds);
  for (let i = 0; i < unique.length; i += SQL_IN_CHUNK_SIZE) {
    const chunk = unique.slice(i, i + SQL_IN_CHUNK_SIZE);
    const placeholders = chunk.map(() => "?").join(", ");
    const { results } = await db
      .prepare(
        `SELECT
           oi.id,
           p.id AS payment_id,
           p.version AS payment_version,
           oi.allocated_base_cents,
           oi.allocation_frozen,
           oi.reconcile_status AS item_reconcile_status,
           o.reconcile_status AS order_reconcile_status,
           p.reconcile_status AS payment_reconcile_status,
           COALESCE(rf.refunded_principal_base_cents, 0) AS refunded_principal_base_cents
         FROM order_items oi
         JOIN orders o ON o.space_id = oi.space_id AND o.id = oi.order_id
         JOIN payments p ON p.space_id = o.space_id AND p.id = o.payment_id
         LEFT JOIN (
           SELECT order_item_id, SUM(principal_base_cents) AS refunded_principal_base_cents
           FROM refunds
           WHERE space_id = ? AND order_item_id IN (${placeholders})
           GROUP BY order_item_id
         ) rf ON rf.order_item_id = oi.id
         WHERE oi.space_id = ? AND oi.id IN (${placeholders})`,
      )
      .bind(spaceId, ...chunk, spaceId, ...chunk)
      .all<OrderItemBaseRow>();
    for (const row of results) {
      byId.set(row.id, row);
    }
  }
  return byId;
}

async function loadReimbursementItemsByOrderItemIds(
  db: D1Database,
  spaceId: string,
  orderItemIds: readonly string[],
): Promise<LinkedReimbItemRow[]> {
  const unique = uniqueSorted(orderItemIds);
  const rows: LinkedReimbItemRow[] = [];
  for (let i = 0; i < unique.length; i += SQL_IN_CHUNK_SIZE) {
    const chunk = unique.slice(i, i + SQL_IN_CHUNK_SIZE);
    const placeholders = chunk.map(() => "?").join(", ");
    const { results } = await db
      .prepare(
        `SELECT
           ri.id AS reimbursement_item_id,
           ri.reimbursement_id,
           ri.order_item_id,
           ri.claimed_base_cents,
           ri.reimbursed_base_cents,
           ri.over_reimbursed_base_cents,
           r.status,
           r.claim_excess_flagged,
           r.over_reimbursed_base_cents AS reimb_over_reimbursed_base_cents,
           r.settled_at,
           r.version
         FROM reimbursement_items ri
         JOIN reimbursements r ON r.space_id = ri.space_id AND r.id = ri.reimbursement_id
         WHERE ri.space_id = ? AND ri.order_item_id IN (${placeholders})
         ORDER BY ri.reimbursement_id ASC, ri.order_item_id ASC`,
      )
      .bind(spaceId, ...chunk)
      .all<LinkedReimbItemRow>();
    rows.push(...results);
  }
  return rows;
}

async function loadReimbursementItemsByReimbursementIds(
  db: D1Database,
  spaceId: string,
  reimbursementIds: readonly string[],
): Promise<LinkedReimbItemRow[]> {
  const unique = uniqueSorted(reimbursementIds);
  const rows: LinkedReimbItemRow[] = [];
  for (let i = 0; i < unique.length; i += SQL_IN_CHUNK_SIZE) {
    const chunk = unique.slice(i, i + SQL_IN_CHUNK_SIZE);
    const placeholders = chunk.map(() => "?").join(", ");
    const { results } = await db
      .prepare(
        `SELECT
           ri.id AS reimbursement_item_id,
           ri.reimbursement_id,
           ri.order_item_id,
           ri.claimed_base_cents,
           ri.reimbursed_base_cents,
           ri.over_reimbursed_base_cents,
           r.status,
           r.claim_excess_flagged,
           r.over_reimbursed_base_cents AS reimb_over_reimbursed_base_cents,
           r.settled_at,
           r.version
         FROM reimbursement_items ri
         JOIN reimbursements r ON r.space_id = ri.space_id AND r.id = ri.reimbursement_id
         WHERE ri.space_id = ? AND ri.reimbursement_id IN (${placeholders})
         ORDER BY ri.reimbursement_id ASC, ri.order_item_id ASC`,
      )
      .bind(spaceId, ...chunk)
      .all<LinkedReimbItemRow>();
    rows.push(...results);
  }
  return rows;
}

async function loadAdjustmentsByOrderItemIds(
  db: D1Database,
  spaceId: string,
  orderItemIds: readonly string[],
): Promise<ItemAdjustmentSummaryRow[]> {
  const unique = uniqueSorted(orderItemIds);
  const rows: ItemAdjustmentSummaryRow[] = [];
  for (let i = 0; i < unique.length; i += SQL_IN_CHUNK_SIZE) {
    const chunk = unique.slice(i, i + SQL_IN_CHUNK_SIZE);
    const placeholders = chunk.map(() => "?").join(", ");
    const { results } = await db
      .prepare(
        `SELECT
           ra.id,
           ra.reimbursement_id,
           ra.order_item_id,
           ra.adjustment_type,
           ra.status,
           ra.amount_base_cents,
           COALESCE(roa_sum.applied_base_cents, 0) AS applied_base_cents
         FROM reimbursement_adjustments ra
         LEFT JOIN (
           SELECT adjustment_id, SUM(applied_base_cents) AS applied_base_cents
           FROM reimbursement_offset_applications
           WHERE space_id = ?
           GROUP BY adjustment_id
         ) roa_sum ON roa_sum.adjustment_id = ra.id
         WHERE ra.space_id = ? AND ra.order_item_id IN (${placeholders})`,
      )
      .bind(spaceId, spaceId, ...chunk)
      .all<ItemAdjustmentSummaryRow>();
    rows.push(...results);
  }
  return rows;
}

async function loadAdjustmentsByReimbursementIds(
  db: D1Database,
  spaceId: string,
  reimbursementIds: readonly string[],
): Promise<ItemAdjustmentSummaryRow[]> {
  const unique = uniqueSorted(reimbursementIds);
  const rows: ItemAdjustmentSummaryRow[] = [];
  for (let i = 0; i < unique.length; i += SQL_IN_CHUNK_SIZE) {
    const chunk = unique.slice(i, i + SQL_IN_CHUNK_SIZE);
    const placeholders = chunk.map(() => "?").join(", ");
    const { results } = await db
      .prepare(
        `SELECT
           ra.id,
           ra.reimbursement_id,
           ra.order_item_id,
           ra.adjustment_type,
           ra.status,
           ra.amount_base_cents,
           COALESCE(roa_sum.applied_base_cents, 0) AS applied_base_cents
         FROM reimbursement_adjustments ra
         LEFT JOIN (
           SELECT adjustment_id, SUM(applied_base_cents) AS applied_base_cents
           FROM reimbursement_offset_applications
           WHERE space_id = ?
           GROUP BY adjustment_id
         ) roa_sum ON roa_sum.adjustment_id = ra.id
         WHERE ra.space_id = ? AND ra.reimbursement_id IN (${placeholders})`,
      )
      .bind(spaceId, spaceId, ...chunk)
      .all<ItemAdjustmentSummaryRow>();
    rows.push(...results);
  }
  return rows;
}

function summarizeAdjustmentsByItemKey(
  adjustments: readonly ItemAdjustmentSummaryRow[],
): {
  settledOutByKey: Map<string, bigint>;
  unappliedReservedByKey: Map<string, bigint>;
  hasAppliedByReimb: Set<string>;
} {
  const settledOutByKey = new Map<string, bigint>();
  const unappliedReservedByKey = new Map<string, bigint>();
  const hasAppliedByReimb = new Set<string>();

  for (const adj of adjustments) {
    const key = itemAdjustmentKey(adj.reimbursement_id, adj.order_item_id);
    if (adj.adjustment_type === "cash_return" && adj.status === "applied") {
      const amt = BigInt(adj.amount_base_cents);
      settledOutByKey.set(key, (settledOutByKey.get(key) ?? 0n) + amt);
      hasAppliedByReimb.add(adj.reimbursement_id);
    } else if (adj.adjustment_type === "next_claim_offset") {
      const applied = BigInt(adj.applied_base_cents);
      if (applied > 0n) {
        settledOutByKey.set(key, (settledOutByKey.get(key) ?? 0n) + applied);
        hasAppliedByReimb.add(adj.reimbursement_id);
      }
      if (adj.status === "reserved") {
        const amt = BigInt(adj.amount_base_cents);
        const unapplied = amt > applied ? amt - applied : 0n;
        if (unapplied > 0n) {
          unappliedReservedByKey.set(key, (unappliedReservedByKey.get(key) ?? 0n) + unapplied);
        }
      }
    }
  }

  return { settledOutByKey, unappliedReservedByKey, hasAppliedByReimb };
}

function buildNonDraftNetClaimByOrderItem(
  items: readonly LinkedReimbItemRow[],
  settledOutByKey: ReadonlyMap<string, bigint>,
  excludeReimbursementId?: string,
): Map<string, bigint> {
  const totals = new Map<string, bigint>();
  for (const item of items) {
    if (item.status === "draft") continue;
    if (excludeReimbursementId && item.reimbursement_id === excludeReimbursementId) continue;
    const key = itemAdjustmentKey(item.reimbursement_id, item.order_item_id);
    const settled = settledOutByKey.get(key) ?? 0n;
    const claimed = BigInt(item.claimed_base_cents);
    const netClaim = claimed > settled ? claimed - settled : 0n;
    totals.set(item.order_item_id, (totals.get(item.order_item_id) ?? 0n) + netClaim);
  }
  return totals;
}

interface OrderItemPayoutRow {
  id: string;
  reimbursement_id: string;
  order_item_id: string;
  paid_at: string;
  total_settled_base_cents: number;
}

async function loadPayoutsByOrderItemIds(
  db: D1Database,
  spaceId: string,
  orderItemIds: readonly string[],
): Promise<OrderItemPayoutRow[]> {
  const unique = uniqueSorted(orderItemIds);
  const rows: OrderItemPayoutRow[] = [];
  for (let i = 0; i < unique.length; i += SQL_IN_CHUNK_SIZE) {
    const chunk = unique.slice(i, i + SQL_IN_CHUNK_SIZE);
    const placeholders = chunk.map(() => "?").join(", ");
    const { results } = await db
      .prepare(
        `SELECT id, reimbursement_id, order_item_id, paid_at, total_settled_base_cents
         FROM reimbursement_payouts
         WHERE space_id = ? AND order_item_id IN (${placeholders})
         ORDER BY paid_at DESC, id DESC`,
      )
      .bind(spaceId, ...chunk)
      .all<OrderItemPayoutRow>();
    rows.push(...results);
  }
  return rows;
}

async function computeSubmittedClaimExcessFlag(
  db: D1Database,
  spaceId: string,
  orderItemIds: readonly string[],
  extraSettledOutByKey?: ReadonlyMap<string, bigint>,
): Promise<boolean> {
  const uniqueOis = uniqueSorted(orderItemIds);
  if (uniqueOis.length === 0) return false;
  const [orderItemMap, linkedItems, adjustments] = await Promise.all([
    loadOrderItemsWithRefunds(db, spaceId, uniqueOis),
    loadReimbursementItemsByOrderItemIds(db, spaceId, uniqueOis),
    loadAdjustmentsByOrderItemIds(db, spaceId, uniqueOis),
  ]);
  const { settledOutByKey } = summarizeAdjustmentsByItemKey(adjustments);
  if (extraSettledOutByKey) {
    for (const [key, delta] of extraSettledOutByKey) {
      if (delta > 0n) {
        settledOutByKey.set(key, (settledOutByKey.get(key) ?? 0n) + delta);
      }
    }
  }
  const nonDraftByOi = buildNonDraftNetClaimByOrderItem(linkedItems, settledOutByKey);
  for (const oiId of uniqueOis) {
    const oi = orderItemMap.get(oiId);
    if (!oi) continue;
    const postRefund = BigInt(oi.allocated_base_cents) - BigInt(oi.refunded_principal_base_cents);
    if ((nonDraftByOi.get(oiId) ?? 0n) > postRefund) {
      return true;
    }
  }
  return false;
}

async function computeDraftClaimExcessFlag(
  db: D1Database,
  spaceId: string,
  items: readonly ClaimItemInput[],
  excludeReimbursementId?: string,
): Promise<boolean> {
  if (items.length === 0) return false;
  const orderItemIds = items.map((item) => item.orderItemId);
  const [orderItemMap, linkedItems, adjustments] = await Promise.all([
    loadOrderItemsWithRefunds(db, spaceId, orderItemIds),
    loadReimbursementItemsByOrderItemIds(db, spaceId, orderItemIds),
    loadAdjustmentsByOrderItemIds(db, spaceId, orderItemIds),
  ]);
  const { settledOutByKey } = summarizeAdjustmentsByItemKey(adjustments);
  const otherNonDraftByOrderItem = buildNonDraftNetClaimByOrderItem(
    linkedItems,
    settledOutByKey,
    excludeReimbursementId,
  );

  for (const item of items) {
    const oi = orderItemMap.get(item.orderItemId);
    if (!oi) continue;
    const postRefund = BigInt(oi.allocated_base_cents) - BigInt(oi.refunded_principal_base_cents);
    const otherNonDraft = otherNonDraftByOrderItem.get(item.orderItemId) ?? 0n;
    if (otherNonDraft + item.claimedBase > postRefund) {
      return true;
    }
  }
  return false;
}

/**
 * Checks whether adding a directed edge `sourceId -> targetId` along active
 * (`reserved` or `applied`) `next_claim_offset` adjustments would create a cycle.
 */
async function wouldCreateOffsetCycle(
  db: D1Database,
  spaceId: string,
  sourceId: string,
  targetId: string,
): Promise<boolean> {
  if (sourceId === targetId) return true;
  const { results } = await db
    .prepare(
      `SELECT DISTINCT reimbursement_id, offset_target_reimbursement_id
       FROM reimbursement_adjustments
       WHERE space_id = ?
         AND adjustment_type = 'next_claim_offset'
         AND status IN ('reserved', 'applied')
         AND offset_target_reimbursement_id IS NOT NULL`,
    )
    .bind(spaceId)
    .all<{ reimbursement_id: string; offset_target_reimbursement_id: string }>();

  const adj = new Map<string, string[]>();
  for (const edge of results) {
    const list = adj.get(edge.reimbursement_id) ?? [];
    list.push(edge.offset_target_reimbursement_id);
    adj.set(edge.reimbursement_id, list);
  }

  const visited = new Set<string>([targetId]);
  const queue: string[] = [targetId];
  while (queue.length > 0) {
    const current = queue.shift()!;
    for (const next of adj.get(current) ?? []) {
      if (next === sourceId) return true;
      if (!visited.has(next)) {
        visited.add(next);
        queue.push(next);
      }
    }
  }
  return false;
}

function buildOffsetCycleGuard(
  db: D1Database,
  spaceId: string,
  sourceId: string,
  targetId: string,
): D1PreparedStatement {
  return batchGuardStatement(
    db,
    `? != ? AND NOT EXISTS (
      WITH RECURSIVE reach(rid) AS (
        SELECT ?
        UNION
        SELECT ra.offset_target_reimbursement_id
        FROM reimbursement_adjustments ra
        JOIN reach ON reach.rid = ra.reimbursement_id
        WHERE ra.space_id = ?
          AND ra.adjustment_type = 'next_claim_offset'
          AND ra.status IN ('reserved', 'applied')
          AND ra.offset_target_reimbursement_id IS NOT NULL
      )
      SELECT 1 FROM reach WHERE rid = ?
    )`,
    [sourceId, targetId, targetId, spaceId, sourceId],
  );
}

/**
 * Plans cross-aggregate reimbursement updates for `recordRefund` and `adjustFrozenAllocation`
 * on a single Order Item so payments + all affected reimbursements commit under shared
 * optimistic locks in one atomic `db.batch()` (architecture §4.1, §4.4).
 */
export async function planOrderItemReimbursementImpact(
  db: D1Database,
  params: {
    readonly spaceId: string;
    readonly orderItemId: string;
    readonly nextPostRefundBase: bigint;
    readonly attemptToken: string;
    readonly nowIso: UtcTimestamp;
    readonly rejectIfBelowReservedOffset?: boolean;
  },
): Promise<OrderItemReimbursementImpactPlan> {
  const {
    spaceId,
    orderItemId,
    nextPostRefundBase,
    attemptToken,
    nowIso,
    rejectIfBelowReservedOffset = false,
  } = params;

  const targetItemLinks = await loadReimbursementItemsByOrderItemIds(db, spaceId, [orderItemId]);
  if (targetItemLinks.length === 0) {
    return {
      lockStatements: [],
      guardStatements: [
        batchGuardStatement(
          db,
          `NOT EXISTS (SELECT 1 FROM reimbursement_items WHERE space_id = ? AND order_item_id = ?)`,
          [spaceId, orderItemId],
        ),
      ],
      mutationStatements: [],
      affectedReimbursements: [],
    };
  }

  const affectedReimbIds = uniqueSorted(targetItemLinks.map((row) => row.reimbursement_id));

  const [payoutsRes, allAffectedItems, allAffectedReimbAdjustments] = await Promise.all([
    db
      .prepare(
        `SELECT id, reimbursement_id, paid_at, total_settled_base_cents
         FROM reimbursement_payouts
         WHERE space_id = ? AND order_item_id = ?
         ORDER BY paid_at DESC, id DESC`,
      )
      .bind(spaceId, orderItemId)
      .all<{
        id: string;
        reimbursement_id: string;
        paid_at: string;
        total_settled_base_cents: number;
      }>(),
    loadReimbursementItemsByReimbursementIds(db, spaceId, affectedReimbIds),
    loadAdjustmentsByReimbursementIds(db, spaceId, affectedReimbIds),
  ]);

  const allOrderItemIds = uniqueSorted(allAffectedItems.map((row) => row.order_item_id));
  const [allOrderItemsMap, allRelatedReimbItems, allRelatedAdjustments] = await Promise.all([
    loadOrderItemsWithRefunds(db, spaceId, allOrderItemIds),
    loadReimbursementItemsByOrderItemIds(db, spaceId, allOrderItemIds),
    loadAdjustmentsByOrderItemIds(db, spaceId, allOrderItemIds),
  ]);

  const { settledOutByKey, unappliedReservedByKey } = summarizeAdjustmentsByItemKey(allRelatedAdjustments);
  const { hasAppliedByReimb } = summarizeAdjustmentsByItemKey(allAffectedReimbAdjustments);

  const lifoOverByReimb = allocateLifoOverReimbursement({
    postRefundBase: nextPostRefundBase,
    items: targetItemLinks.map((link) => ({
      reimbursementId: link.reimbursement_id,
      reimbursedBase: BigInt(link.reimbursed_base_cents),
      settledOutBase: settledOutByKey.get(itemAdjustmentKey(link.reimbursement_id, orderItemId)) ?? 0n,
    })),
    payouts: payoutsRes.results.map((p) => ({
      id: p.id,
      reimbursementId: p.reimbursement_id,
      paidAt: p.paid_at,
      totalSettledBase: BigInt(p.total_settled_base_cents),
    })),
  });

  if (rejectIfBelowReservedOffset) {
    for (const link of targetItemLinks) {
      const nextItemOver = lifoOverByReimb.get(link.reimbursement_id) ?? 0n;
      const unappliedReserved =
        unappliedReservedByKey.get(itemAdjustmentKey(link.reimbursement_id, orderItemId)) ?? 0n;
      if (nextItemOver < unappliedReserved) {
        throw new AuthError(409, "reserved_offset_exceeds_over_reimbursed");
      }
    }
  }

  // Group all items per affected reimbursement so we accurately calculate total over_reimbursed and claim_excess_flagged.
  const itemsByReimb = new Map<string, LinkedReimbItemRow[]>();
  for (const row of allAffectedItems) {
    const list = itemsByReimb.get(row.reimbursement_id) ?? [];
    list.push(row);
    itemsByReimb.set(row.reimbursement_id, list);
  }

  const nonDraftNetClaimAll = buildNonDraftNetClaimByOrderItem(allRelatedReimbItems, settledOutByKey);

  const lockStatements: D1PreparedStatement[] = [];
  const guardStatements: D1PreparedStatement[] = [
    batchGuardStatement(
      db,
      `(SELECT COUNT(*) FROM reimbursement_items WHERE space_id = ? AND order_item_id = ?) = ?`,
      [spaceId, orderItemId, targetItemLinks.length],
    ),
  ];
  const mutationStatements: D1PreparedStatement[] = [];
  const affectedReimbursements: AffectedReimbursementSummary[] = [];

  const targetLinkByReimb = new Map(targetItemLinks.map((link) => [link.reimbursement_id, link]));

  for (const reimbId of affectedReimbIds) {
    const link = targetLinkByReimb.get(reimbId)!;
    const allItemsOfReimb = itemsByReimb.get(reimbId) ?? [link];
    const nextVersion = link.version + 1;

    lockStatements.push(
      db
        .prepare(
          `UPDATE reimbursements
           SET version = version + 1,
               last_write_token = ?,
               updated_at = ?
           WHERE space_id = ? AND id = ? AND version = ?`,
        )
        .bind(attemptToken, nowIso, spaceId, reimbId, link.version),
    );

    guardStatements.push(
      batchGuardStatement(
        db,
        `EXISTS (
           SELECT 1 FROM reimbursements
           WHERE space_id = ? AND id = ? AND version = ? AND last_write_token = ?
         )`,
        [spaceId, reimbId, nextVersion, attemptToken],
      ),
    );

    const nextItemOver = lifoOverByReimb.get(reimbId) ?? 0n;
    const nextItemOverNum = safeMinorUnits(nextItemOver);
    if (nextItemOverNum !== link.over_reimbursed_base_cents) {
      mutationStatements.push(
        db
          .prepare(
            `UPDATE reimbursement_items
             SET over_reimbursed_base_cents = ?,
                 updated_at = ?
             WHERE space_id = ? AND id = ?`,
          )
          .bind(nextItemOverNum, nowIso, spaceId, link.reimbursement_item_id),
      );
    }

    let otherItemsOver = 0n;
    let allItemsFullyReimbursed = true;
    for (const ri of allItemsOfReimb) {
      if (ri.order_item_id !== orderItemId) {
        otherItemsOver += BigInt(ri.over_reimbursed_base_cents);
      }
      if (ri.reimbursed_base_cents < ri.claimed_base_cents) {
        allItemsFullyReimbursed = false;
      }
    }

    const nextTotalOver = otherItemsOver + nextItemOver;
    const nextTotalOverNum = safeMinorUnits(nextTotalOver);

    let nextStatus: ReimbursementStatus = link.status;
    let nextSettledAt: string | null = link.settled_at;
    let nextClaimExcessFlagged = false;

    if (nextTotalOver > 0n) {
      nextStatus = "over_reimbursed";
      nextSettledAt = null;
      nextClaimExcessFlagged = false;
    } else {
      if (link.status === "over_reimbursed") {
        if (allItemsFullyReimbursed) {
          if (hasAppliedByReimb.has(reimbId)) {
            nextStatus = "settled";
            nextSettledAt = nowIso;
          } else {
            nextStatus = "reimbursed";
            nextSettledAt = null;
          }
        } else {
          nextStatus = "submitted";
          nextSettledAt = null;
        }
      }

      if (nextStatus === "draft" || nextStatus === "submitted") {
        for (const ri of allItemsOfReimb) {
          const oiPostRefund =
            ri.order_item_id === orderItemId
              ? nextPostRefundBase
              : (() => {
                  const oiRow = allOrderItemsMap.get(ri.order_item_id);
                  return oiRow
                    ? BigInt(oiRow.allocated_base_cents) - BigInt(oiRow.refunded_principal_base_cents)
                    : 0n;
                })();
          const nonDraftSum = nonDraftNetClaimAll.get(ri.order_item_id) ?? 0n;
          if (nextStatus === "draft") {
            if (nonDraftSum + BigInt(ri.claimed_base_cents) > oiPostRefund) {
              nextClaimExcessFlagged = true;
              break;
            }
          } else {
            if (nonDraftSum > oiPostRefund) {
              nextClaimExcessFlagged = true;
              break;
            }
          }
        }
      }
    }

    const nextClaimExcessInt = nextClaimExcessFlagged ? 1 : 0;
    if (
      nextTotalOverNum !== link.reimb_over_reimbursed_base_cents ||
      nextStatus !== link.status ||
      nextSettledAt !== link.settled_at ||
      nextClaimExcessInt !== link.claim_excess_flagged
    ) {
      mutationStatements.push(
        db
          .prepare(
            `UPDATE reimbursements
             SET over_reimbursed_base_cents = ?,
                 status = ?,
                 settled_at = ?,
                 claim_excess_flagged = ?,
                 updated_at = ?
             WHERE space_id = ? AND id = ?`,
          )
          .bind(
            nextTotalOverNum,
            nextStatus,
            nextSettledAt,
            nextClaimExcessInt,
            nowIso,
            spaceId,
            reimbId,
          ),
      );
    }

    affectedReimbursements.push({
      id: reimbId,
      status: nextStatus,
      version: nextVersion,
      claim_excess_flagged: nextClaimExcessFlagged,
      over_reimbursed_base_cents: nextTotalOverNum,
      item_over_reimbursed_base_cents: nextItemOverNum,
    });
  }

  return {
    lockStatements,
    guardStatements,
    mutationStatements,
    affectedReimbursements,
  };
}

/**
 * Loads full hydrated `ReimbursementRecord` objects for the specified reimbursement IDs.
 */
async function hydrateReimbursements(
  db: D1Database,
  spaceId: string,
  heads: readonly ReimbursementHeadRow[],
): Promise<ReimbursementRecord[]> {
  if (heads.length === 0) return [];
  const reimbIds = heads.map((h) => h.id);

  const itemRows: ReimbursementItemRow[] = [];
  const payoutRows: ReimbursementPayoutRow[] = [];
  const outgoingAdjRows: AdjustmentRow[] = [];
  const incomingAdjRows: AdjustmentRow[] = [];
  const offsetAppRows: OffsetAppRow[] = [];

  for (let i = 0; i < reimbIds.length; i += SQL_IN_CHUNK_SIZE) {
    const chunk = reimbIds.slice(i, i + SQL_IN_CHUNK_SIZE);
    const placeholders = chunk.map(() => "?").join(", ");
    const [itemsRes, payoutsRes, outAdjRes, inAdjRes, appsRes] = await Promise.all([
      db
        .prepare(
          `SELECT
             ri.id,
             ri.reimbursement_id,
             ri.order_item_id,
             oi.title AS order_item_title,
             o.merchant_name,
             p.paid_on,
             oi.allocated_base_cents,
             COALESCE(rf.refunded_principal_base_cents, 0) AS refunded_principal_base_cents,
             ri.claimed_base_cents,
             ri.reimbursed_base_cents,
             ri.over_reimbursed_base_cents,
             ri.created_at,
             ri.updated_at
           FROM reimbursement_items ri
           JOIN order_items oi ON oi.space_id = ri.space_id AND oi.id = ri.order_item_id
           JOIN orders o ON o.space_id = oi.space_id AND o.id = oi.order_id
           JOIN payments p ON p.space_id = o.space_id AND p.id = o.payment_id
           LEFT JOIN (
             SELECT order_item_id, SUM(principal_base_cents) AS refunded_principal_base_cents
             FROM refunds
             WHERE space_id = ?
             GROUP BY order_item_id
           ) rf ON rf.order_item_id = oi.id
           WHERE ri.space_id = ? AND ri.reimbursement_id IN (${placeholders})
           ORDER BY p.paid_on ASC, ri.created_at ASC, ri.id ASC`,
        )
        .bind(spaceId, spaceId, ...chunk)
        .all<ReimbursementItemRow>(),
      db
        .prepare(
          `SELECT
             rp.id,
             rp.reimbursement_id,
             rp.order_item_id,
             oi.title AS order_item_title,
             rp.cash_payout_base_cents,
             rp.offset_applied_base_cents,
             rp.total_settled_base_cents,
             rp.reimbursed_account_id,
             a.name AS reimbursed_account_name,
             rp.paid_at,
             rp.paid_on,
             rp.note,
             rp.created_by_user_id,
             rp.created_at
           FROM reimbursement_payouts rp
           JOIN order_items oi ON oi.space_id = rp.space_id AND oi.id = rp.order_item_id
           LEFT JOIN accounts a ON a.space_id = rp.space_id AND a.id = rp.reimbursed_account_id
           WHERE rp.space_id = ? AND rp.reimbursement_id IN (${placeholders})
           ORDER BY rp.paid_at DESC, rp.id DESC`,
        )
        .bind(spaceId, ...chunk)
        .all<ReimbursementPayoutRow>(),
      db
        .prepare(
          `SELECT
             ra.id,
             ra.reimbursement_id,
             sr.title AS reimbursement_title,
             ra.order_item_id,
             oi.title AS order_item_title,
             ra.adjustment_type,
             ra.status,
             ra.amount_base_cents,
             COALESCE(roa_sum.applied_base_cents, 0) AS applied_base_cents,
             ra.offset_target_reimbursement_id,
             tr.title AS offset_target_reimbursement_title,
             ra.settled_on,
             ra.note,
             ra.created_by_user_id,
             ra.created_at
           FROM reimbursement_adjustments ra
           JOIN reimbursements sr ON sr.space_id = ra.space_id AND sr.id = ra.reimbursement_id
           JOIN order_items oi ON oi.space_id = ra.space_id AND oi.id = ra.order_item_id
           LEFT JOIN reimbursements tr ON tr.space_id = ra.space_id AND tr.id = ra.offset_target_reimbursement_id
           LEFT JOIN (
             SELECT adjustment_id, SUM(applied_base_cents) AS applied_base_cents
             FROM reimbursement_offset_applications
             WHERE space_id = ?
             GROUP BY adjustment_id
           ) roa_sum ON roa_sum.adjustment_id = ra.id
           WHERE ra.space_id = ? AND ra.reimbursement_id IN (${placeholders})
           ORDER BY ra.created_at DESC, ra.id DESC`,
        )
        .bind(spaceId, spaceId, ...chunk)
        .all<AdjustmentRow>(),
      db
        .prepare(
          `SELECT
             ra.id,
             ra.reimbursement_id,
             sr.title AS reimbursement_title,
             ra.order_item_id,
             oi.title AS order_item_title,
             ra.adjustment_type,
             ra.status,
             ra.amount_base_cents,
             COALESCE(roa_sum.applied_base_cents, 0) AS applied_base_cents,
             ra.offset_target_reimbursement_id,
             tr.title AS offset_target_reimbursement_title,
             ra.settled_on,
             ra.note,
             ra.created_by_user_id,
             ra.created_at
           FROM reimbursement_adjustments ra
           JOIN reimbursements sr ON sr.space_id = ra.space_id AND sr.id = ra.reimbursement_id
           JOIN order_items oi ON oi.space_id = ra.space_id AND oi.id = ra.order_item_id
           LEFT JOIN reimbursements tr ON tr.space_id = ra.space_id AND tr.id = ra.offset_target_reimbursement_id
           LEFT JOIN (
             SELECT adjustment_id, SUM(applied_base_cents) AS applied_base_cents
             FROM reimbursement_offset_applications
             WHERE space_id = ?
             GROUP BY adjustment_id
           ) roa_sum ON roa_sum.adjustment_id = ra.id
           WHERE ra.space_id = ? AND ra.offset_target_reimbursement_id IN (${placeholders})
           ORDER BY ra.created_at ASC, ra.id ASC`,
        )
        .bind(spaceId, spaceId, ...chunk)
        .all<AdjustmentRow>(),
      db
        .prepare(
          `SELECT
             roa.id,
             roa.adjustment_id,
             roa.payout_id,
             roa.target_reimbursement_id,
             ra.reimbursement_id AS source_reimbursement_id,
             sr.title AS source_reimbursement_title,
             ra.order_item_id AS source_order_item_id,
             roa.applied_base_cents,
             roa.created_at
           FROM reimbursement_offset_applications roa
           JOIN reimbursement_adjustments ra ON ra.space_id = roa.space_id AND ra.id = roa.adjustment_id
           JOIN reimbursements sr ON sr.space_id = ra.space_id AND sr.id = ra.reimbursement_id
           WHERE roa.space_id = ? AND roa.target_reimbursement_id IN (${placeholders})
           ORDER BY roa.created_at ASC, roa.id ASC`,
        )
        .bind(spaceId, ...chunk)
        .all<OffsetAppRow>(),
    ]);
    itemRows.push(...itemsRes.results);
    payoutRows.push(...payoutsRes.results);
    outgoingAdjRows.push(...outAdjRes.results);
    incomingAdjRows.push(...inAdjRes.results);
    offsetAppRows.push(...appsRes.results);
  }

  const appsByPayout = new Map<string, ReimbursementOffsetApplicationDetail[]>();
  for (const row of offsetAppRows) {
    const list = appsByPayout.get(row.payout_id) ?? [];
    list.push({
      id: row.id,
      adjustment_id: row.adjustment_id,
      payout_id: row.payout_id,
      target_reimbursement_id: row.target_reimbursement_id,
      source_reimbursement_id: row.source_reimbursement_id,
      source_reimbursement_title: row.source_reimbursement_title,
      source_order_item_id: row.source_order_item_id,
      applied_base_cents: row.applied_base_cents,
      created_at: row.created_at,
    });
    appsByPayout.set(row.payout_id, list);
  }

  const mapAdjustment = (row: AdjustmentRow): ReimbursementAdjustmentDetail => {
    const applied = row.adjustment_type === "cash_return" ? row.amount_base_cents : row.applied_base_cents;
    const remaining =
      row.status === "reserved" ? Math.max(0, row.amount_base_cents - applied) : 0;
    return {
      id: row.id,
      reimbursement_id: row.reimbursement_id,
      reimbursement_title: row.reimbursement_title,
      order_item_id: row.order_item_id,
      order_item_title: row.order_item_title,
      adjustment_type: row.adjustment_type,
      status: row.status,
      amount_base_cents: row.amount_base_cents,
      applied_base_cents: applied,
      remaining_base_cents: remaining,
      offset_target_reimbursement_id: row.offset_target_reimbursement_id,
      offset_target_reimbursement_title: row.offset_target_reimbursement_title,
      settled_on: row.settled_on,
      note: row.note,
      created_by_user_id: row.created_by_user_id,
      created_at: row.created_at,
    };
  };

  const outgoingByReimb = new Map<string, ReimbursementAdjustmentDetail[]>();
  const unappliedReservedByItem = new Map<string, number>();
  for (const row of outgoingAdjRows) {
    const mapped = mapAdjustment(row);
    const list = outgoingByReimb.get(row.reimbursement_id) ?? [];
    list.push(mapped);
    outgoingByReimb.set(row.reimbursement_id, list);
    if (mapped.adjustment_type === "next_claim_offset" && mapped.status === "reserved") {
      const key = itemAdjustmentKey(mapped.reimbursement_id, mapped.order_item_id);
      unappliedReservedByItem.set(key, (unappliedReservedByItem.get(key) ?? 0) + mapped.remaining_base_cents);
    }
  }

  const incomingByReimb = new Map<string, ReimbursementAdjustmentDetail[]>();
  for (const row of incomingAdjRows) {
    if (!row.offset_target_reimbursement_id) continue;
    const mapped = mapAdjustment(row);
    const list = incomingByReimb.get(row.offset_target_reimbursement_id) ?? [];
    list.push(mapped);
    incomingByReimb.set(row.offset_target_reimbursement_id, list);
  }

  const itemsByReimb = new Map<string, ReimbursementItemDetail[]>();
  for (const row of itemRows) {
    const key = itemAdjustmentKey(row.reimbursement_id, row.order_item_id);
    const unappliedReserved = unappliedReservedByItem.get(key) ?? 0;
    const availableOver = Math.max(0, row.over_reimbursed_base_cents - unappliedReserved);
    const list = itemsByReimb.get(row.reimbursement_id) ?? [];
    list.push({
      id: row.id,
      reimbursement_id: row.reimbursement_id,
      order_item_id: row.order_item_id,
      order_item_title: row.order_item_title,
      merchant_name: row.merchant_name,
      paid_on: row.paid_on,
      allocated_base_cents: row.allocated_base_cents,
      refunded_principal_base_cents: row.refunded_principal_base_cents,
      post_refund_base_cents: Math.max(0, row.allocated_base_cents - row.refunded_principal_base_cents),
      claimed_base_cents: row.claimed_base_cents,
      reimbursed_base_cents: row.reimbursed_base_cents,
      unpaid_base_cents: Math.max(0, row.claimed_base_cents - row.reimbursed_base_cents),
      over_reimbursed_base_cents: row.over_reimbursed_base_cents,
      unapplied_reserved_offset_base_cents: unappliedReserved,
      available_over_reimbursed_base_cents: availableOver,
      created_at: row.created_at,
      updated_at: row.updated_at,
    });
    itemsByReimb.set(row.reimbursement_id, list);
  }

  const payoutsByReimb = new Map<string, ReimbursementPayoutDetail[]>();
  for (const row of payoutRows) {
    const list = payoutsByReimb.get(row.reimbursement_id) ?? [];
    list.push({
      id: row.id,
      reimbursement_id: row.reimbursement_id,
      order_item_id: row.order_item_id,
      order_item_title: row.order_item_title,
      cash_payout_base_cents: row.cash_payout_base_cents,
      offset_applied_base_cents: row.offset_applied_base_cents,
      total_settled_base_cents: row.total_settled_base_cents,
      reimbursed_account_id: row.reimbursed_account_id,
      reimbursed_account_name: row.reimbursed_account_name,
      paid_at: row.paid_at,
      paid_on: row.paid_on,
      note: row.note,
      created_by_user_id: row.created_by_user_id,
      created_at: row.created_at,
      offset_applications: appsByPayout.get(row.id) ?? [],
    });
    payoutsByReimb.set(row.reimbursement_id, list);
  }

  return heads.map((head) => {
    const items = itemsByReimb.get(head.id) ?? [];
    const payouts = payoutsByReimb.get(head.id) ?? [];
    const adjustments = outgoingByReimb.get(head.id) ?? [];
    const incomingOffsets = incomingByReimb.get(head.id) ?? [];

    let totalClaimed = 0n;
    let totalReimbursed = 0n;
    for (const item of items) {
      totalClaimed += BigInt(item.claimed_base_cents);
      totalReimbursed += BigInt(item.reimbursed_base_cents);
    }
    const totalUnpaid = totalClaimed > totalReimbursed ? totalClaimed - totalReimbursed : 0n;
    let incomingReserved = 0n;
    for (const inc of incomingOffsets) {
      if (inc.status === "reserved") {
        incomingReserved += BigInt(inc.remaining_base_cents);
      }
    }
    const availableTargetOffset = totalUnpaid > incomingReserved ? totalUnpaid - incomingReserved : 0n;

    return {
      id: head.id,
      space_id: head.space_id,
      claimant_user_id: head.claimant_user_id,
      claimant_display_name: head.claimant_display_name,
      title: head.title,
      status: head.status,
      claim_excess_flagged: head.claim_excess_flagged === 1,
      submitted_at: head.submitted_at,
      reimbursed_at: head.reimbursed_at,
      over_reimbursed_base_cents: head.over_reimbursed_base_cents,
      settled_at: head.settled_at,
      version: head.version,
      note: head.note,
      created_at: head.created_at,
      updated_at: head.updated_at,
      total_claimed_base_cents: safeMinorUnits(totalClaimed),
      total_reimbursed_base_cents: safeMinorUnits(totalReimbursed),
      total_unpaid_base_cents: safeMinorUnits(totalUnpaid),
      incoming_reserved_offset_base_cents: safeMinorUnits(incomingReserved),
      available_target_offset_base_cents: safeMinorUnits(availableTargetOffset),
      items,
      payouts,
      adjustments,
      incoming_offsets: incomingOffsets,
    };
  });
}

async function fetchSingleReimbursement(
  db: D1Database,
  spaceId: string,
  reimbursementId: string,
): Promise<ReimbursementRecord | null> {
  const head = await db
    .prepare(
      `SELECT
         r.id, r.space_id, r.claimant_user_id, u.display_name AS claimant_display_name,
         r.title, r.status, r.claim_excess_flagged, r.submitted_at, r.reimbursed_at,
         r.over_reimbursed_base_cents, r.settled_at, r.version, r.note, r.created_at, r.updated_at
       FROM reimbursements r
       JOIN users u ON u.id = r.claimant_user_id
       WHERE r.space_id = ? AND r.id = ?`,
    )
    .bind(spaceId, reimbursementId)
    .first<ReimbursementHeadRow>();
  if (!head) return null;
  const hydrated = await hydrateReimbursements(db, spaceId, [head]);
  return hydrated[0] ?? null;
}

export async function listReimbursements(
  ctx: ActorContext,
  input: Record<string, unknown>,
): Promise<ListReimbursementsResult> {
  validateAllowedFields(input, [
    "space_id",
    "status",
    "claimant_user_id",
    "claim_excess_flagged",
    "limit",
    "offset",
  ]);
  const space = await resolveActiveSpace(ctx.db, ctx.userId, input.space_id);

  let status: ReimbursementStatus | null = null;
  if (input.status !== undefined && input.status !== null && input.status !== "") {
    if (typeof input.status !== "string" || !(REIMBURSEMENT_STATUSES as readonly string[]).includes(input.status)) {
      throw new AuthError(400, "invalid_reimbursement_status");
    }
    status = input.status as ReimbursementStatus;
  }

  const claimantUserId = readOptionalText(input.claimant_user_id, "invalid_claimant_user_id");

  let claimExcessFlagged: boolean | null = null;
  if (input.claim_excess_flagged !== undefined && input.claim_excess_flagged !== null) {
    if (typeof input.claim_excess_flagged !== "boolean") {
      throw new AuthError(400, "invalid_claim_excess_flagged");
    }
    claimExcessFlagged = input.claim_excess_flagged;
  }

  let limit = 50;
  if (input.limit !== undefined && input.limit !== null) {
    if (typeof input.limit !== "number" || !Number.isSafeInteger(input.limit) || input.limit < 1 || input.limit > 200) {
      throw new AuthError(400, "invalid_limit");
    }
    limit = input.limit;
  }

  let offset = 0;
  if (input.offset !== undefined && input.offset !== null) {
    if (typeof input.offset !== "number" || !Number.isSafeInteger(input.offset) || input.offset < 0 || input.offset > 100_000) {
      throw new AuthError(400, "invalid_offset");
    }
    offset = input.offset;
  }

  const clauses = ["r.space_id = ?"];
  const params: unknown[] = [space.id];
  if (status !== null) {
    clauses.push("r.status = ?");
    params.push(status);
  }
  if (claimantUserId !== null) {
    clauses.push("r.claimant_user_id = ?");
    params.push(claimantUserId);
  }
  if (claimExcessFlagged !== null) {
    clauses.push("r.claim_excess_flagged = ?");
    params.push(claimExcessFlagged ? 1 : 0);
  }

  const whereSql = clauses.join(" AND ");
  const [countRow, headRows] = await Promise.all([
    ctx.db
      .prepare(`SELECT COUNT(*) AS total_count FROM reimbursements r WHERE ${whereSql}`)
      .bind(...params)
      .first<{ total_count: number }>(),
    ctx.db
      .prepare(
        `SELECT
           r.id, r.space_id, r.claimant_user_id, u.display_name AS claimant_display_name,
           r.title, r.status, r.claim_excess_flagged, r.submitted_at, r.reimbursed_at,
           r.over_reimbursed_base_cents, r.settled_at, r.version, r.note, r.created_at, r.updated_at
         FROM reimbursements r
         JOIN users u ON u.id = r.claimant_user_id
         WHERE ${whereSql}
         ORDER BY r.created_at DESC, r.id DESC
         LIMIT ? OFFSET ?`,
      )
      .bind(...params, limit, offset)
      .all<ReimbursementHeadRow>(),
  ]);

  const totalCount = countRow?.total_count ?? 0;
  const reimbursements = await hydrateReimbursements(ctx.db, space.id, headRows.results);

  return {
    space_id: space.id,
    base_currency: space.base_currency,
    timezone: space.timezone,
    total_count: totalCount,
    limit,
    offset,
    has_more: offset + reimbursements.length < totalCount,
    reimbursements,
  };
}

export async function getReimbursement(
  ctx: ActorContext,
  spaceIdInput: unknown,
  reimbursementIdInput: unknown,
): Promise<{ space_id: string; reimbursement: ReimbursementRecord }> {
  const space = await resolveActiveSpace(ctx.db, ctx.userId, spaceIdInput);
  const reimbursementId = readRequiredText(reimbursementIdInput, "invalid_reimbursement_id");
  const reimbursement = await fetchSingleReimbursement(ctx.db, space.id, reimbursementId);
  if (!reimbursement) {
    throw new AuthError(404, "reimbursement_not_found");
  }
  return { space_id: space.id, reimbursement };
}

export async function createReimbursement(
  ctx: ActorContext,
  input: Record<string, unknown>,
): Promise<{ space_id: string; reimbursement: ReimbursementRecord }> {
  validateAllowedFields(input, ["space_id", "title", "claimant_user_id", "note", "items"]);
  const space = await resolveActiveSpace(ctx.db, ctx.userId, input.space_id);
  const title = readRequiredText(input.title, "invalid_reimbursement_title", 200);
  const claimantUserId =
    input.claimant_user_id === undefined || input.claimant_user_id === null
      ? ctx.userId
      : readRequiredText(input.claimant_user_id, "invalid_claimant_user_id");
  const note = readOptionalText(input.note, "invalid_note", 500);
  const items = input.items === undefined ? [] : parseClaimItems(input.items);

  const memberRow = await ctx.db
    .prepare(`SELECT 1 FROM space_members WHERE space_id = ? AND user_id = ?`)
    .bind(space.id, claimantUserId)
    .first();
  if (!memberRow) {
    throw new AuthError(403, "claimant_membership_required");
  }

  if (items.length > 0) {
    const oiMap = await loadOrderItemsWithRefunds(
      ctx.db,
      space.id,
      items.map((item) => item.orderItemId),
    );
    for (const item of items) {
      const oi = oiMap.get(item.orderItemId);
      if (!oi) throw new AuthError(404, "order_item_not_found");
      if (
        oi.item_reconcile_status === "draft_import" ||
        oi.order_reconcile_status === "draft_import" ||
        oi.payment_reconcile_status === "draft_import"
      ) {
        throw new AuthError(409, "order_item_not_reimbursable");
      }
    }
  }

  const claimExcessFlagged = await computeDraftClaimExcessFlag(ctx.db, space.id, items);
  const reimbursementId = crypto.randomUUID();
  const nowIso = ctx.clock.nowIso();

  const statements: D1PreparedStatement[] = [
    ctx.credentialGuard(),
    spaceWriteGuard(ctx.db, space.id, ctx.userId),
    batchGuardStatement(
      ctx.db,
      `EXISTS (SELECT 1 FROM space_members WHERE space_id = ? AND user_id = ?)`,
      [space.id, claimantUserId],
    ),
    ...items.map((item) =>
      batchGuardStatement(
        ctx.db,
        `EXISTS (
           SELECT 1 FROM order_items oi
           JOIN orders o ON o.space_id = oi.space_id AND o.id = oi.order_id
           JOIN payments p ON p.space_id = o.space_id AND p.id = o.payment_id
           WHERE oi.space_id = ? AND oi.id = ?
             AND oi.reconcile_status != 'draft_import'
             AND o.reconcile_status != 'draft_import'
             AND p.reconcile_status != 'draft_import'
         )`,
        [space.id, item.orderItemId],
      ),
    ),
    ctx.db
      .prepare(
        `INSERT INTO reimbursements (
           id, space_id, claimant_user_id, title, status, claim_excess_flagged,
           over_reimbursed_base_cents, version, last_write_token, note, created_at, updated_at
         ) VALUES (?, ?, ?, ?, 'draft', ?, 0, 1, '', ?, ?, ?)`,
      )
      .bind(
        reimbursementId,
        space.id,
        claimantUserId,
        title,
        claimExcessFlagged ? 1 : 0,
        note,
        nowIso,
        nowIso,
      ),
    ...items.map((item) =>
      ctx.db
        .prepare(
          `INSERT INTO reimbursement_items (
             id, space_id, reimbursement_id, order_item_id,
             claimed_base_cents, reimbursed_base_cents, over_reimbursed_base_cents,
             created_at, updated_at
           ) VALUES (?, ?, ?, ?, ?, 0, 0, ?, ?)`,
        )
        .bind(
          crypto.randomUUID(),
          space.id,
          reimbursementId,
          item.orderItemId,
          safeMinorUnits(item.claimedBase),
          nowIso,
          nowIso,
        ),
    ),
  ];

  await guardedBatch(ctx.db, statements, new AuthError(409, "reimbursement_write_conflict"));

  const created = await fetchSingleReimbursement(ctx.db, space.id, reimbursementId);
  if (!created) throw new AuthError(409, "reimbursement_write_conflict");
  return { space_id: space.id, reimbursement: created };
}

export async function updateReimbursement(
  ctx: ActorContext,
  reimbursementIdInput: unknown,
  input: Record<string, unknown>,
): Promise<{ space_id: string; reimbursement: ReimbursementRecord }> {
  validateAllowedFields(input, [
    "space_id",
    "reimbursement_id",
    "title",
    "claimant_user_id",
    "note",
    "items",
    "expected_version",
  ]);
  const reimbursementId = readRequiredText(reimbursementIdInput, "invalid_reimbursement_id");
  const hasTitle = input.title !== undefined;
  const hasClaimant = input.claimant_user_id !== undefined;
  const hasNote = input.note !== undefined;
  const hasItems = input.items !== undefined;
  if (!hasTitle && !hasClaimant && !hasNote && !hasItems) {
    throw new AuthError(400, "missing_reimbursement_updates");
  }

  const nextTitle = hasTitle ? readRequiredText(input.title, "invalid_reimbursement_title", 200) : null;
  const nextClaimant = hasClaimant
    ? readRequiredText(input.claimant_user_id, "invalid_claimant_user_id")
    : null;
  const nextNote = hasNote ? readOptionalText(input.note, "invalid_note", 500) : undefined;
  const parsedItems = hasItems ? parseClaimItems(input.items) : null;
  const expectedVersion = readOptionalVersion(input.expected_version);
  const conflictError = new AuthError(409, "reimbursement_write_conflict");

  try {
    const { value } = await runWithOptimisticLockRetry(
      async ({ attemptToken }) => {
        const space = await resolveActiveSpace(ctx.db, ctx.userId, input.space_id);
        const existing = await fetchSingleReimbursement(ctx.db, space.id, reimbursementId);
        if (!existing) throw new AuthError(404, "reimbursement_not_found");
        if (existing.status !== "draft") throw new AuthError(409, "reimbursement_not_draft");
        if (expectedVersion !== null && existing.version !== expectedVersion) {
          throw conflictError;
        }

        const claimantChanged = nextClaimant !== null && nextClaimant !== existing.claimant_user_id;
        if (claimantChanged) {
          const memberRow = await ctx.db
            .prepare(`SELECT 1 FROM space_members WHERE space_id = ? AND user_id = ?`)
            .bind(space.id, nextClaimant)
            .first();
          if (!memberRow) throw new AuthError(403, "claimant_membership_required");
        }

        const finalItems: ClaimItemInput[] = parsedItems
          ? parsedItems
          : existing.items.map((item) => ({
              orderItemId: item.order_item_id,
              claimedBase: BigInt(item.claimed_base_cents),
            }));

        if (parsedItems !== null) {
          if (parsedItems.length > 0) {
            const oiMap = await loadOrderItemsWithRefunds(
              ctx.db,
              space.id,
              parsedItems.map((item) => item.orderItemId),
            );
            for (const item of parsedItems) {
              const oi = oiMap.get(item.orderItemId);
              if (!oi) throw new AuthError(404, "order_item_not_found");
              if (
                oi.item_reconcile_status === "draft_import" ||
                oi.order_reconcile_status === "draft_import" ||
                oi.payment_reconcile_status === "draft_import"
              ) {
                throw new AuthError(409, "order_item_not_reimbursable");
              }
            }
          }

          const nextTotalClaimed = parsedItems.reduce((sum, item) => sum + item.claimedBase, 0n);
          if (nextTotalClaimed < BigInt(existing.incoming_reserved_offset_base_cents)) {
            throw new AuthError(409, "reserved_offset_exceeds_target_balance");
          }
        }

        const claimExcessFlagged = await computeDraftClaimExcessFlag(
          ctx.db,
          space.id,
          finalItems,
          reimbursementId,
        );
        const nowIso = ctx.clock.nowIso();
        const nextVersion = existing.version + 1;

        const itemMutations: D1PreparedStatement[] = [];
        if (parsedItems !== null) {
          const existingByOi = new Map(existing.items.map((item) => [item.order_item_id, item]));
          const nextOiSet = new Set(parsedItems.map((item) => item.orderItemId));

          for (const oldItem of existing.items) {
            if (!nextOiSet.has(oldItem.order_item_id)) {
              itemMutations.push(
                ctx.db
                  .prepare(`DELETE FROM reimbursement_items WHERE space_id = ? AND id = ?`)
                  .bind(space.id, oldItem.id),
              );
            }
          }

          for (const item of parsedItems) {
            const prev = existingByOi.get(item.orderItemId);
            const claimedNum = safeMinorUnits(item.claimedBase);
            if (prev) {
              if (prev.claimed_base_cents !== claimedNum) {
                itemMutations.push(
                  ctx.db
                    .prepare(
                      `UPDATE reimbursement_items
                       SET claimed_base_cents = ?, updated_at = ?
                       WHERE space_id = ? AND id = ?`,
                    )
                    .bind(claimedNum, nowIso, space.id, prev.id),
                );
              }
            } else {
              itemMutations.push(
                ctx.db
                  .prepare(
                    `INSERT INTO reimbursement_items (
                       id, space_id, reimbursement_id, order_item_id,
                       claimed_base_cents, reimbursed_base_cents, over_reimbursed_base_cents,
                       created_at, updated_at
                     ) VALUES (?, ?, ?, ?, ?, 0, 0, ?, ?)`,
                  )
                  .bind(
                    crypto.randomUUID(),
                    space.id,
                    reimbursementId,
                    item.orderItemId,
                    claimedNum,
                    nowIso,
                    nowIso,
                  ),
              );
            }
          }
        }

        const statements: D1PreparedStatement[] = [
          ctx.credentialGuard(),
          spaceWriteGuard(ctx.db, space.id, ctx.userId),
          ...(claimantChanged
            ? [
                batchGuardStatement(
                  ctx.db,
                  `EXISTS (SELECT 1 FROM space_members WHERE space_id = ? AND user_id = ?)`,
                  [space.id, nextClaimant],
                ),
              ]
            : []),
          ...(parsedItems ?? []).map((item) =>
            batchGuardStatement(
              ctx.db,
              `EXISTS (
                 SELECT 1 FROM order_items oi
                 JOIN orders o ON o.space_id = oi.space_id AND o.id = oi.order_id
                 JOIN payments p ON p.space_id = o.space_id AND p.id = o.payment_id
                 WHERE oi.space_id = ? AND oi.id = ?
                   AND oi.reconcile_status != 'draft_import'
                   AND o.reconcile_status != 'draft_import'
                   AND p.reconcile_status != 'draft_import'
               )`,
              [space.id, item.orderItemId],
            ),
          ),
          ctx.db
            .prepare(
              `UPDATE reimbursements
               SET title = ?,
                   claimant_user_id = ?,
                   note = ?,
                   claim_excess_flagged = ?,
                   version = version + 1,
                   last_write_token = ?,
                   updated_at = ?
               WHERE space_id = ? AND id = ? AND version = ? AND status = 'draft'`,
            )
            .bind(
              nextTitle ?? existing.title,
              nextClaimant ?? existing.claimant_user_id,
              nextNote !== undefined ? nextNote : existing.note,
              claimExcessFlagged ? 1 : 0,
              attemptToken,
              nowIso,
              space.id,
              reimbursementId,
              existing.version,
            ),
          batchGuardStatement(
            ctx.db,
            `EXISTS (
               SELECT 1 FROM reimbursements
               WHERE space_id = ? AND id = ? AND version = ? AND last_write_token = ? AND status = 'draft'
             )`,
            [space.id, reimbursementId, nextVersion, attemptToken],
          ),
          ...itemMutations,
          // Verify updated draft total still covers any incoming reserved offsets.
          batchGuardStatement(
            ctx.db,
            `COALESCE((SELECT SUM(claimed_base_cents - reimbursed_base_cents) FROM reimbursement_items WHERE space_id = ? AND reimbursement_id = ?), 0)
             >= COALESCE((
               SELECT SUM(ra.amount_base_cents - COALESCE((
                 SELECT SUM(roa.applied_base_cents) FROM reimbursement_offset_applications roa
                 WHERE roa.space_id = ra.space_id AND roa.adjustment_id = ra.id
               ), 0))
               FROM reimbursement_adjustments ra
               WHERE ra.space_id = ? AND ra.offset_target_reimbursement_id = ?
                 AND ra.adjustment_type = 'next_claim_offset' AND ra.status = 'reserved'
             ), 0)`,
            [space.id, reimbursementId, space.id, reimbursementId],
          ),
        ];

        await guardedBatch(ctx.db, statements, conflictError);
        const updated = await fetchSingleReimbursement(ctx.db, space.id, reimbursementId);
        if (!updated) throw conflictError;
        return { space_id: space.id, reimbursement: updated };
      },
      {
        maxAttempts: expectedVersion !== null ? 1 : 3,
        isConflictError: (error) => error === conflictError,
      },
    );
    return value;
  } catch (error) {
    if (error instanceof OptimisticLockConflictError) throw conflictError;
    throw error;
  }
}

async function loadReimbursementVersions(
  db: D1Database,
  spaceId: string,
  reimbursementIds: readonly string[],
): Promise<Map<string, number>> {
  const unique = uniqueSorted(reimbursementIds);
  const versions = new Map<string, number>();
  for (let i = 0; i < unique.length; i += SQL_IN_CHUNK_SIZE) {
    const chunk = unique.slice(i, i + SQL_IN_CHUNK_SIZE);
    const placeholders = chunk.map(() => "?").join(", ");
    const { results } = await db
      .prepare(`SELECT id, version FROM reimbursements WHERE space_id = ? AND id IN (${placeholders})`)
      .bind(spaceId, ...chunk)
      .all<{ id: string; version: number }>();
    for (const row of results) {
      versions.set(row.id, row.version);
    }
  }
  return versions;
}

async function executeAuditRetainedCancellation(
  ctx: ActorContext,
  params: {
    readonly spaceId: string;
    readonly existing: ReimbursementRecord;
    readonly attemptToken: string;
    readonly conflictError: AuthError;
  },
): Promise<{
  readonly cancelledAdjustmentIds: readonly string[];
  readonly reimbursement: ReimbursementRecord;
}> {
  const { spaceId, existing, attemptToken, conflictError } = params;
  const reservedIncoming = existing.incoming_offsets.filter((adj) => adj.status === "reserved");
  const sourceReimbIds = uniqueSorted(reservedIncoming.map((adj) => adj.reimbursement_id));
  const sourceVersions = await loadReimbursementVersions(ctx.db, spaceId, sourceReimbIds);

  const nowIso = ctx.clock.nowIso();
  const nextVersion = existing.version + 1;
  const orderItemIds = existing.items.map((item) => item.order_item_id);

  // If cancelling a submitted claim, recompute claim_excess_flagged on sibling draft/submitted claims.
  const siblingPlan =
    existing.status === "submitted" && orderItemIds.length > 0
      ? await planSiblingClaimExcessUpdates(ctx.db, {
          spaceId,
          orderItemIds,
          changedReimbursementId: existing.id,
          changedReimbursementNextStatus: "draft",
          attemptToken,
          nowIso,
        })
      : { lockStatements: [], guardStatements: [], mutationStatements: [] };

  const sourceLocks: D1PreparedStatement[] = [];
  const sourceGuards: D1PreparedStatement[] = [];
  for (const sourceId of sourceReimbIds) {
    const ver = sourceVersions.get(sourceId);
    if (ver === undefined) throw conflictError;
    sourceLocks.push(
      ctx.db
        .prepare(
          `UPDATE reimbursements
           SET version = version + 1, last_write_token = ?, updated_at = ?
           WHERE space_id = ? AND id = ? AND version = ?`,
        )
        .bind(attemptToken, nowIso, spaceId, sourceId, ver),
    );
    sourceGuards.push(
      batchGuardStatement(
        ctx.db,
        `EXISTS (
           SELECT 1 FROM reimbursements
           WHERE space_id = ? AND id = ? AND version = ? AND last_write_token = ?
         )`,
        [spaceId, sourceId, ver + 1, attemptToken],
      ),
    );
  }

  const statements: D1PreparedStatement[] = [
    ctx.credentialGuard(),
    spaceWriteGuard(ctx.db, spaceId, ctx.userId),
    ctx.db
      .prepare(
        `UPDATE reimbursements
         SET status = 'draft',
             submitted_at = NULL,
             claim_excess_flagged = 0,
             version = version + 1,
             last_write_token = ?,
             updated_at = ?
         WHERE space_id = ? AND id = ? AND version = ? AND status = ?`,
      )
      .bind(attemptToken, nowIso, spaceId, existing.id, existing.version, existing.status),
    ...sourceLocks,
    ...siblingPlan.lockStatements,
    batchGuardStatement(
      ctx.db,
      `EXISTS (
         SELECT 1 FROM reimbursements
         WHERE space_id = ? AND id = ? AND version = ? AND last_write_token = ? AND status = 'draft'
       )
       AND NOT EXISTS (SELECT 1 FROM reimbursement_payouts WHERE space_id = ? AND reimbursement_id = ?)
       AND NOT EXISTS (SELECT 1 FROM reimbursement_adjustments WHERE space_id = ? AND reimbursement_id = ?)
       AND NOT EXISTS (SELECT 1 FROM reimbursement_offset_applications WHERE space_id = ? AND target_reimbursement_id = ?)
       AND (
         SELECT COUNT(*) FROM reimbursement_adjustments
         WHERE space_id = ? AND offset_target_reimbursement_id = ?
           AND adjustment_type = 'next_claim_offset' AND status = 'reserved'
       ) = ?`,
      [
        spaceId, existing.id, nextVersion, attemptToken,
        spaceId, existing.id,
        spaceId, existing.id,
        spaceId, existing.id,
        spaceId, existing.id, reservedIncoming.length,
      ],
    ),
    ...sourceGuards,
    ...siblingPlan.guardStatements,
    ...reservedIncoming.map((adj) =>
      ctx.db
        .prepare(
          `UPDATE reimbursement_adjustments
           SET status = 'cancelled'
           WHERE space_id = ? AND id = ? AND status = 'reserved'`,
        )
        .bind(spaceId, adj.id),
    ),
    ...reservedIncoming.map((adj) =>
      batchGuardStatement(
        ctx.db,
        `NOT EXISTS (
           SELECT 1 FROM reimbursement_offset_applications WHERE space_id = ? AND adjustment_id = ?
         )`,
        [spaceId, adj.id],
      ),
    ),
    ctx.db
      .prepare(`DELETE FROM reimbursement_items WHERE space_id = ? AND reimbursement_id = ?`)
      .bind(spaceId, existing.id),
    ...siblingPlan.mutationStatements,
  ];

  await guardedBatch(ctx.db, statements, conflictError);
  const updated = await fetchSingleReimbursement(ctx.db, spaceId, existing.id);
  if (!updated) throw conflictError;
  return {
    cancelledAdjustmentIds: reservedIncoming.map((adj) => adj.id),
    reimbursement: updated,
  };
}

export async function cancelReimbursement(
  ctx: ActorContext,
  spaceIdInput: unknown,
  reimbursementIdInput: unknown,
  expectedVersionInput?: unknown,
): Promise<CancelReimbursementResult> {
  const reimbursementId = readRequiredText(reimbursementIdInput, "invalid_reimbursement_id");
  const expectedVersion = readOptionalVersion(expectedVersionInput);
  const conflictError = new AuthError(409, "reimbursement_write_conflict");

  try {
    const { value } = await runWithOptimisticLockRetry(
      async ({ attemptToken }) => {
        const space = await resolveActiveSpace(ctx.db, ctx.userId, spaceIdInput);
        const existing = await fetchSingleReimbursement(ctx.db, space.id, reimbursementId);
        if (!existing) throw new AuthError(404, "reimbursement_not_found");
        if (existing.payouts.length > 0) {
          throw new AuthError(409, "reimbursement_has_payouts");
        }
        if (
          (existing.status !== "draft" && existing.status !== "submitted") ||
          existing.adjustments.length > 0 ||
          existing.incoming_offsets.some((adj) => adj.applied_base_cents > 0)
        ) {
          throw new AuthError(409, "reimbursement_in_use");
        }
        if (expectedVersion !== null && existing.version !== expectedVersion) {
          throw conflictError;
        }

        const cancelled = await executeAuditRetainedCancellation(ctx, {
          spaceId: space.id,
          existing,
          attemptToken,
          conflictError,
        });
        return {
          space_id: space.id,
          audit_retained: true as const,
          cancelled_adjustment_ids: cancelled.cancelledAdjustmentIds,
          reimbursement: cancelled.reimbursement,
        };
      },
      {
        maxAttempts: expectedVersion !== null ? 1 : 3,
        isConflictError: (error) => error === conflictError,
      },
    );
    return value;
  } catch (error) {
    if (error instanceof OptimisticLockConflictError) throw conflictError;
    throw error;
  }
}

export async function deleteReimbursement(
  ctx: ActorContext,
  spaceIdInput: unknown,
  reimbursementIdInput: unknown,
  expectedVersionInput?: unknown,
): Promise<DeleteReimbursementResult> {
  const reimbursementId = readRequiredText(reimbursementIdInput, "invalid_reimbursement_id");
  const expectedVersion = readOptionalVersion(expectedVersionInput);
  const conflictError = new AuthError(409, "reimbursement_write_conflict");

  try {
    const { value } = await runWithOptimisticLockRetry(
      async ({ attemptToken }) => {
        const space = await resolveActiveSpace(ctx.db, ctx.userId, spaceIdInput);
        const existing = await fetchSingleReimbursement(ctx.db, space.id, reimbursementId);
        if (!existing) throw new AuthError(404, "reimbursement_not_found");
        if (existing.status !== "draft") throw new AuthError(409, "reimbursement_not_draft");
        if (expectedVersion !== null && existing.version !== expectedVersion) {
          throw conflictError;
        }
        if (
          existing.payouts.length > 0 ||
          existing.adjustments.length > 0 ||
          existing.incoming_offsets.some((adj) => adj.applied_base_cents > 0)
        ) {
          throw new AuthError(409, "reimbursement_in_use");
        }

        // Preserve FK audit trail when historical/reserved incoming offsets reference this draft:
        // atomically cancel incoming reserved offsets, clear draft items, and retain the header row.
        if (existing.incoming_offsets.length > 0) {
          const cancelled = await executeAuditRetainedCancellation(ctx, {
            spaceId: space.id,
            existing,
            attemptToken,
            conflictError,
          });
          return {
            space_id: space.id,
            deleted_reimbursement_id: reimbursementId,
            audit_retained: true,
            cancelled_adjustment_ids: cancelled.cancelledAdjustmentIds,
            reimbursement: cancelled.reimbursement,
          };
        }

        const nowIso = ctx.clock.nowIso();
        const nextVersion = existing.version + 1;
        const attachmentCleanupStatements = await prepareDraftReimbursementAttachmentDeletion(
          ctx.db,
          ctx.clock,
          space.id,
          reimbursementId,
          attemptToken,
        );
        const statements: D1PreparedStatement[] = [
          ctx.credentialGuard(),
          spaceWriteGuard(ctx.db, space.id, ctx.userId),
          ctx.db
            .prepare(
              `UPDATE reimbursements
               SET version = version + 1, last_write_token = ?, updated_at = ?
               WHERE space_id = ? AND id = ? AND version = ? AND status = 'draft'`,
            )
            .bind(attemptToken, nowIso, space.id, reimbursementId, existing.version),
          batchGuardStatement(
            ctx.db,
            `EXISTS (
               SELECT 1 FROM reimbursements
               WHERE space_id = ? AND id = ? AND version = ? AND last_write_token = ? AND status = 'draft'
             )
             AND NOT EXISTS (SELECT 1 FROM reimbursement_payouts WHERE space_id = ? AND reimbursement_id = ?)
             AND NOT EXISTS (SELECT 1 FROM reimbursement_adjustments WHERE space_id = ? AND (reimbursement_id = ? OR offset_target_reimbursement_id = ?))`,
            [
              space.id, reimbursementId, nextVersion, attemptToken,
              space.id, reimbursementId,
              space.id, reimbursementId, reimbursementId,
            ],
          ),
          ...attachmentCleanupStatements,
          ctx.db
            .prepare(`DELETE FROM reimbursement_items WHERE space_id = ? AND reimbursement_id = ?`)
            .bind(space.id, reimbursementId),
          ctx.db
            .prepare(`DELETE FROM reimbursements WHERE space_id = ? AND id = ?`)
            .bind(space.id, reimbursementId),
        ];

        try {
          await guardedBatch(ctx.db, statements, conflictError);
        } catch (error) {
          if (error instanceof AuthError) throw error;
          const errText =
            error instanceof Error
              ? error.cause instanceof Error
                ? `${error.message} | ${error.cause.message}`
                : error.message
              : String(error);
          if (errText.includes("FOREIGN KEY constraint failed")) {
            throw new AuthError(409, "reimbursement_in_use");
          }
          throw error;
        }
        return {
          space_id: space.id,
          deleted_reimbursement_id: reimbursementId,
          audit_retained: false,
          cancelled_adjustment_ids: [],
        };
      },
      {
        maxAttempts: expectedVersion !== null ? 1 : 3,
        isConflictError: (error) => error === conflictError,
      },
    );
    return value;
  } catch (error) {
    if (error instanceof OptimisticLockConflictError) throw conflictError;
    throw error;
  }
}

function buildOrderItemNonDraftCapGuard(
  db: D1Database,
  spaceId: string,
  orderItemId: string,
): D1PreparedStatement {
  return batchGuardStatement(
    db,
    `COALESCE((
       SELECT SUM(
         CASE
           WHEN ri.claimed_base_cents - COALESCE((
             SELECT SUM(CASE WHEN ra.adjustment_type = 'cash_return' AND ra.status = 'applied' THEN ra.amount_base_cents ELSE 0 END)
             FROM reimbursement_adjustments ra
             WHERE ra.space_id = ri.space_id AND ra.reimbursement_id = ri.reimbursement_id AND ra.order_item_id = ri.order_item_id
           ), 0) - COALESCE((
             SELECT SUM(roa.applied_base_cents)
             FROM reimbursement_adjustments ra
             JOIN reimbursement_offset_applications roa ON roa.space_id = ra.space_id AND roa.adjustment_id = ra.id
             WHERE ra.space_id = ri.space_id AND ra.reimbursement_id = ri.reimbursement_id AND ra.order_item_id = ri.order_item_id
           ), 0) > 0
           THEN ri.claimed_base_cents - COALESCE((
             SELECT SUM(CASE WHEN ra.adjustment_type = 'cash_return' AND ra.status = 'applied' THEN ra.amount_base_cents ELSE 0 END)
             FROM reimbursement_adjustments ra
             WHERE ra.space_id = ri.space_id AND ra.reimbursement_id = ri.reimbursement_id AND ra.order_item_id = ri.order_item_id
           ), 0) - COALESCE((
             SELECT SUM(roa.applied_base_cents)
             FROM reimbursement_adjustments ra
             JOIN reimbursement_offset_applications roa ON roa.space_id = ra.space_id AND roa.adjustment_id = ra.id
             WHERE ra.space_id = ri.space_id AND ra.reimbursement_id = ri.reimbursement_id AND ra.order_item_id = ri.order_item_id
           ), 0)
           ELSE 0
         END
       )
       FROM reimbursement_items ri
       JOIN reimbursements r ON r.space_id = ri.space_id AND r.id = ri.reimbursement_id
       WHERE ri.space_id = ? AND ri.order_item_id = ? AND r.status != 'draft'
     ), 0) <= (
       SELECT oi.allocated_base_cents - COALESCE((
         SELECT SUM(rf.principal_base_cents) FROM refunds rf
         WHERE rf.space_id = oi.space_id AND rf.order_item_id = oi.id
       ), 0)
       FROM order_items oi
       WHERE oi.space_id = ? AND oi.id = ?
     )`,
    [spaceId, orderItemId, spaceId, orderItemId],
  );
}

/**
 * Recomputes `claim_excess_flagged` for sibling `draft` / `submitted` reimbursements sharing
 * any of `orderItemIds` after a reimbursement enters or leaves `'submitted'`.
 */
async function planSiblingClaimExcessUpdates(
  db: D1Database,
  params: {
    readonly spaceId: string;
    readonly orderItemIds: readonly string[];
    readonly changedReimbursementId: string;
    readonly changedReimbursementNextStatus: "draft" | "submitted";
    readonly attemptToken: string;
    readonly nowIso: UtcTimestamp;
  },
): Promise<{
  lockStatements: D1PreparedStatement[];
  guardStatements: D1PreparedStatement[];
  mutationStatements: D1PreparedStatement[];
}> {
  const {
    spaceId,
    orderItemIds,
    changedReimbursementId,
    changedReimbursementNextStatus,
    attemptToken,
    nowIso,
  } = params;
  if (orderItemIds.length === 0) {
    return { lockStatements: [], guardStatements: [], mutationStatements: [] };
  }

  const directLinks = await loadReimbursementItemsByOrderItemIds(db, spaceId, orderItemIds);
  const siblingCandidates = new Map<string, LinkedReimbItemRow>();
  for (const row of directLinks) {
    if (row.reimbursement_id === changedReimbursementId) continue;
    if (row.status === "draft" || row.status === "submitted") {
      if (!siblingCandidates.has(row.reimbursement_id)) {
        siblingCandidates.set(row.reimbursement_id, row);
      }
    }
  }
  if (siblingCandidates.size === 0) {
    return { lockStatements: [], guardStatements: [], mutationStatements: [] };
  }

  const siblingIds = uniqueSorted(siblingCandidates.keys());
  const allSiblingItems = await loadReimbursementItemsByReimbursementIds(db, spaceId, siblingIds);
  const allRelevantOrderItemIds = uniqueSorted([
    ...orderItemIds,
    ...allSiblingItems.map((row) => row.order_item_id),
  ]);
  const [oiMap, allLinks, allAdjustments] = await Promise.all([
    loadOrderItemsWithRefunds(db, spaceId, allRelevantOrderItemIds),
    loadReimbursementItemsByOrderItemIds(db, spaceId, allRelevantOrderItemIds),
    loadAdjustmentsByOrderItemIds(db, spaceId, allRelevantOrderItemIds),
  ]);
  const { settledOutByKey } = summarizeAdjustmentsByItemKey(allAdjustments);

  // Project the post-transition status of changedReimbursementId into non-draft sums.
  const projectedLinks = allLinks.map((row) =>
    row.reimbursement_id === changedReimbursementId
      ? { ...row, status: changedReimbursementNextStatus }
      : row,
  );
  const nonDraftNetByOi = buildNonDraftNetClaimByOrderItem(projectedLinks, settledOutByKey);

  const itemsBySibling = new Map<string, LinkedReimbItemRow[]>();
  for (const row of allSiblingItems) {
    const list = itemsBySibling.get(row.reimbursement_id) ?? [];
    list.push(row);
    itemsBySibling.set(row.reimbursement_id, list);
  }

  const lockStatements: D1PreparedStatement[] = [];
  const guardStatements: D1PreparedStatement[] = [];
  const mutationStatements: D1PreparedStatement[] = [];

  for (const siblingId of siblingIds) {
    const head = siblingCandidates.get(siblingId)!;
    const items = itemsBySibling.get(siblingId) ?? [];
    let nextFlag = false;
    for (const ri of items) {
      const oi = oiMap.get(ri.order_item_id);
      const postRefund = oi
        ? BigInt(oi.allocated_base_cents) - BigInt(oi.refunded_principal_base_cents)
        : 0n;
      const nonDraftSum = nonDraftNetByOi.get(ri.order_item_id) ?? 0n;
      if (head.status === "draft") {
        if (nonDraftSum + BigInt(ri.claimed_base_cents) > postRefund) {
          nextFlag = true;
          break;
        }
      } else if (nonDraftSum > postRefund) {
        nextFlag = true;
        break;
      }
    }
    const nextFlagInt = nextFlag ? 1 : 0;
    if (nextFlagInt === head.claim_excess_flagged) continue;

    const nextVer = head.version + 1;
    lockStatements.push(
      db
        .prepare(
          `UPDATE reimbursements
           SET version = version + 1,
               last_write_token = ?,
               updated_at = ?
           WHERE space_id = ? AND id = ? AND version = ? AND status = ?`,
        )
        .bind(attemptToken, nowIso, spaceId, siblingId, head.version, head.status),
    );
    guardStatements.push(
      batchGuardStatement(
        db,
        `EXISTS (
           SELECT 1 FROM reimbursements
           WHERE space_id = ? AND id = ? AND version = ? AND last_write_token = ?
         )`,
        [spaceId, siblingId, nextVer, attemptToken],
      ),
    );
    mutationStatements.push(
      db
        .prepare(
          `UPDATE reimbursements
           SET claim_excess_flagged = ?, updated_at = ?
           WHERE space_id = ? AND id = ?`,
        )
        .bind(nextFlagInt, nowIso, spaceId, siblingId),
    );
  }

  return { lockStatements, guardStatements, mutationStatements };
}

export async function submitReimbursement(
  ctx: ActorContext,
  spaceIdInput: unknown,
  reimbursementIdInput: unknown,
  expectedVersionInput?: unknown,
): Promise<{ space_id: string; reimbursement: ReimbursementRecord }> {
  const reimbursementId = readRequiredText(reimbursementIdInput, "invalid_reimbursement_id");
  const expectedVersion = readOptionalVersion(expectedVersionInput);
  const conflictError = new AuthError(409, "reimbursement_write_conflict");

  try {
    const { value } = await runWithOptimisticLockRetry(
      async ({ attemptToken }) => {
        const space = await resolveActiveSpace(ctx.db, ctx.userId, spaceIdInput);
        const existing = await fetchSingleReimbursement(ctx.db, space.id, reimbursementId);
        if (!existing) throw new AuthError(404, "reimbursement_not_found");
        if (existing.status !== "draft") throw new AuthError(409, "reimbursement_not_draft");
        if (expectedVersion !== null && existing.version !== expectedVersion) {
          throw conflictError;
        }
        if (existing.items.length === 0) {
          throw new AuthError(409, "reimbursement_empty_items");
        }
        if (existing.claim_excess_flagged) {
          throw new AuthError(409, "reimbursement_claim_exceeds_net");
        }

        const orderItemIds = existing.items.map((item) => item.order_item_id);
        const [oiMap, linkedItems, adjustments] = await Promise.all([
          loadOrderItemsWithRefunds(ctx.db, space.id, orderItemIds),
          loadReimbursementItemsByOrderItemIds(ctx.db, space.id, orderItemIds),
          loadAdjustmentsByOrderItemIds(ctx.db, space.id, orderItemIds),
        ]);
        const { settledOutByKey } = summarizeAdjustmentsByItemKey(adjustments);
        const otherNonDraftByOi = buildNonDraftNetClaimByOrderItem(
          linkedItems,
          settledOutByKey,
          reimbursementId,
        );

        const unfrozenPayments = new Map<string, number>();
        for (const item of existing.items) {
          const oi = oiMap.get(item.order_item_id);
          if (!oi) throw new AuthError(404, "order_item_not_found");
          if (
            oi.item_reconcile_status === "draft_import" ||
            oi.order_reconcile_status === "draft_import" ||
            oi.payment_reconcile_status === "draft_import"
          ) {
            throw new AuthError(409, "order_item_not_reimbursable");
          }
          const postRefund = BigInt(oi.allocated_base_cents) - BigInt(oi.refunded_principal_base_cents);
          const otherNonDraft = otherNonDraftByOi.get(item.order_item_id) ?? 0n;
          if (otherNonDraft + BigInt(item.claimed_base_cents) > postRefund) {
            throw new AuthError(409, "reimbursement_claim_exceeds_net");
          }
          if (oi.allocation_frozen === 0) {
            unfrozenPayments.set(oi.payment_id, oi.payment_version);
          }
        }

        const nowIso = ctx.clock.nowIso();
        const nextVersion = existing.version + 1;
        const siblingPlan = await planSiblingClaimExcessUpdates(ctx.db, {
          spaceId: space.id,
          orderItemIds,
          changedReimbursementId: reimbursementId,
          changedReimbursementNextStatus: "submitted",
          attemptToken,
          nowIso,
        });

        const paymentLocks: D1PreparedStatement[] = [];
        const paymentGuards: D1PreparedStatement[] = [];
        for (const paymentId of uniqueSorted(unfrozenPayments.keys())) {
          const paymentVersion = unfrozenPayments.get(paymentId)!;
          paymentLocks.push(
            ctx.db
              .prepare(
                `UPDATE payments
                 SET version = version + 1, last_write_token = ?, updated_at = ?
                 WHERE space_id = ? AND id = ? AND version = ? AND reconcile_status != 'draft_import'`,
              )
              .bind(attemptToken, nowIso, space.id, paymentId, paymentVersion),
          );
          paymentGuards.push(
            batchGuardStatement(
              ctx.db,
              `EXISTS (
                 SELECT 1 FROM payments
                 WHERE space_id = ? AND id = ? AND version = ? AND last_write_token = ?
               )`,
              [space.id, paymentId, paymentVersion + 1, attemptToken],
            ),
          );
        }

        const statements: D1PreparedStatement[] = [
          ctx.credentialGuard(),
          spaceWriteGuard(ctx.db, space.id, ctx.userId),
          ...paymentLocks,
          ctx.db
            .prepare(
              `UPDATE reimbursements
               SET status = 'submitted',
                   submitted_at = ?,
                   claim_excess_flagged = 0,
                   version = version + 1,
                   last_write_token = ?,
                   updated_at = ?
               WHERE space_id = ? AND id = ? AND version = ? AND status = 'draft' AND claim_excess_flagged = 0`,
            )
            .bind(nowIso, attemptToken, nowIso, space.id, reimbursementId, existing.version),
          ...siblingPlan.lockStatements,
          ...paymentGuards,
          batchGuardStatement(
            ctx.db,
            `EXISTS (
               SELECT 1 FROM reimbursements
               WHERE space_id = ? AND id = ? AND version = ? AND last_write_token = ? AND status = 'submitted'
             )
             AND EXISTS (
               SELECT 1 FROM reimbursement_items WHERE space_id = ? AND reimbursement_id = ?
             )`,
            [space.id, reimbursementId, nextVersion, attemptToken, space.id, reimbursementId],
          ),
          ...siblingPlan.guardStatements,
          // Freeze allocation on every mounted Order Item (§4.2)
          ...orderItemIds.map((oiId) =>
            ctx.db
              .prepare(
                `UPDATE order_items
                 SET allocation_frozen = 1,
                     version = version + 1,
                     updated_at = ?
                 WHERE space_id = ? AND id = ? AND allocation_frozen = 0`,
              )
              .bind(nowIso, space.id, oiId),
          ),
          // Atomically verify every mounted Order Item's cumulative non-draft claim <= post_refund_base
          ...orderItemIds.map((oiId) => buildOrderItemNonDraftCapGuard(ctx.db, space.id, oiId)),
          ...siblingPlan.mutationStatements,
        ];

        await guardedBatch(ctx.db, statements, conflictError);
        const submitted = await fetchSingleReimbursement(ctx.db, space.id, reimbursementId);
        if (!submitted) throw conflictError;
        return { space_id: space.id, reimbursement: submitted };
      },
      {
        maxAttempts: expectedVersion !== null ? 1 : 3,
        isConflictError: (error) => error === conflictError,
      },
    );
    return value;
  } catch (error) {
    if (error instanceof OptimisticLockConflictError) throw conflictError;
    throw error;
  }
}

export async function returnReimbursementToDraft(
  ctx: ActorContext,
  spaceIdInput: unknown,
  reimbursementIdInput: unknown,
  expectedVersionInput?: unknown,
): Promise<{
  space_id: string;
  reimbursement: ReimbursementRecord;
  cancelled_adjustment_ids: readonly string[];
}> {
  const reimbursementId = readRequiredText(reimbursementIdInput, "invalid_reimbursement_id");
  const expectedVersion = readOptionalVersion(expectedVersionInput);
  const conflictError = new AuthError(409, "reimbursement_write_conflict");

  try {
    const { value } = await runWithOptimisticLockRetry(
      async ({ attemptToken }) => {
        const space = await resolveActiveSpace(ctx.db, ctx.userId, spaceIdInput);
        const existing = await fetchSingleReimbursement(ctx.db, space.id, reimbursementId);
        if (!existing) throw new AuthError(404, "reimbursement_not_found");
        if (existing.status !== "submitted") throw new AuthError(409, "reimbursement_not_submitted");
        if (expectedVersion !== null && existing.version !== expectedVersion) {
          throw conflictError;
        }
        if (existing.payouts.length > 0) {
          throw new AuthError(409, "reimbursement_has_payouts");
        }

        const reservedIncoming = existing.incoming_offsets.filter((adj) => adj.status === "reserved");
        const sourceReimbIds = uniqueSorted(reservedIncoming.map((adj) => adj.reimbursement_id));
        const sourceVersions = new Map<string, number>();
        if (sourceReimbIds.length > 0) {
          for (let i = 0; i < sourceReimbIds.length; i += SQL_IN_CHUNK_SIZE) {
            const chunk = sourceReimbIds.slice(i, i + SQL_IN_CHUNK_SIZE);
            const placeholders = chunk.map(() => "?").join(", ");
            const { results } = await ctx.db
              .prepare(
                `SELECT id, version FROM reimbursements WHERE space_id = ? AND id IN (${placeholders})`,
              )
              .bind(space.id, ...chunk)
              .all<{ id: string; version: number }>();
            for (const row of results) {
              sourceVersions.set(row.id, row.version);
            }
          }
        }

        const nowIso = ctx.clock.nowIso();
        const nextVersion = existing.version + 1;
        const orderItemIds = existing.items.map((item) => item.order_item_id);

        const nextClaimExcess = await computeDraftClaimExcessFlag(
          ctx.db,
          space.id,
          existing.items.map((item) => ({
            orderItemId: item.order_item_id,
            claimedBase: BigInt(item.claimed_base_cents),
          })),
          reimbursementId,
        );

        const siblingPlan = await planSiblingClaimExcessUpdates(ctx.db, {
          spaceId: space.id,
          orderItemIds,
          changedReimbursementId: reimbursementId,
          changedReimbursementNextStatus: "draft",
          attemptToken,
          nowIso,
        });

        // Deduplicate locks if a source reimbursement is also a sibling draft/submitted (cannot happen in practice,
        // since sources of reserved offsets are over_reimbursed, but safe to keep clean).
        const sourceLocks: D1PreparedStatement[] = [];
        const sourceGuards: D1PreparedStatement[] = [];
        for (const sourceId of sourceReimbIds) {
          const ver = sourceVersions.get(sourceId);
          if (ver === undefined) throw conflictError;
          sourceLocks.push(
            ctx.db
              .prepare(
                `UPDATE reimbursements
                 SET version = version + 1, last_write_token = ?, updated_at = ?
                 WHERE space_id = ? AND id = ? AND version = ?`,
              )
              .bind(attemptToken, nowIso, space.id, sourceId, ver),
          );
          sourceGuards.push(
            batchGuardStatement(
              ctx.db,
              `EXISTS (
                 SELECT 1 FROM reimbursements
                 WHERE space_id = ? AND id = ? AND version = ? AND last_write_token = ?
               )`,
              [space.id, sourceId, ver + 1, attemptToken],
            ),
          );
        }

        const statements: D1PreparedStatement[] = [
          ctx.credentialGuard(),
          spaceWriteGuard(ctx.db, space.id, ctx.userId),
          ctx.db
            .prepare(
              `UPDATE reimbursements
               SET status = 'draft',
                   submitted_at = NULL,
                   claim_excess_flagged = ?,
                   version = version + 1,
                   last_write_token = ?,
                   updated_at = ?
               WHERE space_id = ? AND id = ? AND version = ? AND status = 'submitted'`,
            )
            .bind(nextClaimExcess ? 1 : 0, attemptToken, nowIso, space.id, reimbursementId, existing.version),
          ...sourceLocks,
          ...siblingPlan.lockStatements,
          batchGuardStatement(
            ctx.db,
            `EXISTS (
               SELECT 1 FROM reimbursements
               WHERE space_id = ? AND id = ? AND version = ? AND last_write_token = ? AND status = 'draft'
             )
             AND NOT EXISTS (
               SELECT 1 FROM reimbursement_payouts WHERE space_id = ? AND reimbursement_id = ?
             )
             AND (
               SELECT COUNT(*) FROM reimbursement_adjustments
               WHERE space_id = ? AND offset_target_reimbursement_id = ?
                 AND adjustment_type = 'next_claim_offset' AND status = 'reserved'
             ) = ?`,
            [
              space.id, reimbursementId, nextVersion, attemptToken,
              space.id, reimbursementId,
              space.id, reimbursementId, reservedIncoming.length,
            ],
          ),
          ...sourceGuards,
          ...siblingPlan.guardStatements,
          // Cancel all unapplied incoming reserved next_claim_offset adjustments targeting this reimbursement
          ...reservedIncoming.map((adj) =>
            ctx.db
              .prepare(
                `UPDATE reimbursement_adjustments
                 SET status = 'cancelled'
                 WHERE space_id = ? AND id = ? AND status = 'reserved'`,
              )
              .bind(space.id, adj.id),
          ),
          ...reservedIncoming.map((adj) =>
            batchGuardStatement(
              ctx.db,
              `NOT EXISTS (
                 SELECT 1 FROM reimbursement_offset_applications WHERE space_id = ? AND adjustment_id = ?
               )`,
              [space.id, adj.id],
            ),
          ),
          ...siblingPlan.mutationStatements,
        ];

        await guardedBatch(ctx.db, statements, conflictError);
        const returned = await fetchSingleReimbursement(ctx.db, space.id, reimbursementId);
        if (!returned) throw conflictError;
        return {
          space_id: space.id,
          reimbursement: returned,
          cancelled_adjustment_ids: reservedIncoming.map((adj) => adj.id),
        };
      },
      {
        maxAttempts: expectedVersion !== null ? 1 : 3,
        isConflictError: (error) => error === conflictError,
      },
    );
    return value;
  } catch (error) {
    if (error instanceof OptimisticLockConflictError) throw conflictError;
    throw error;
  }
}

export async function recordReimbursementPayout(
  ctx: ActorContext,
  input: Record<string, unknown>,
): Promise<RecordPayoutResult & { idempotent_replay: boolean }> {
  validateAllowedFields(input, [
    "space_id",
    "reimbursement_id",
    "idempotency_key",
    "order_item_id",
    "cash_payout_base_cents",
    "offset_applied_base_cents",
    "offset_applications",
    "payouts",
    "reimbursed_account_id",
    "paid_at",
    "paid_on",
    "note",
    "expected_version",
  ]);
  const idempotencyKey = parseIdempotencyKey(input.idempotency_key);
  const reimbursementId = readRequiredText(input.reimbursement_id, "invalid_reimbursement_id");
  const lines = parsePayoutLines(input);
  const reimbursedAccountId = readOptionalText(input.reimbursed_account_id, "invalid_account_id");
  const paidAt = parsePaidAtTimestamp(input.paid_at, ctx.clock);
  const suppliedPaidOn = readOptionalCalendarDate(input.paid_on);
  const note = readOptionalText(input.note, "invalid_note", 500);
  const expectedVersion = readOptionalVersion(input.expected_version);
  const conflictError = new AuthError(409, "reimbursement_write_conflict");

  const canonicalPayload = {
    reimbursement_id: reimbursementId,
    reimbursed_account_id: reimbursedAccountId,
    paid_at: input.paid_at ?? null,
    paid_on: suppliedPaidOn,
    note,
    payouts: lines.map((line) => ({
      order_item_id: line.orderItemId,
      cash_payout_base_cents: safeMinorUnits(line.cashPayoutBase),
      offset_applied_base_cents: safeMinorUnits(line.offsetAppliedBase),
      offset_applications: line.offsetApplications.map((app) => ({
        adjustment_id: app.adjustmentId,
        applied_base_cents: safeMinorUnits(app.appliedBase),
      })),
    })),
  };

  try {
    const { value: command } = await runWithOptimisticLockRetry(
      async ({ attemptToken }) => {
        const space = await resolveActiveSpace(ctx.db, ctx.userId, input.space_id);
        return executeIdempotentCommand<RecordPayoutResult>({
          db: ctx.db,
          clock: ctx.clock,
          spaceId: space.id,
          scope: "record_reimbursement_payout",
          idempotencyKey,
          actorUserId: ctx.userId,
          credentialNamespace: ctx.credentialNamespace,
          canonicalPayload,
          async verifyAccess() {
            await resolveActiveSpace(ctx.db, ctx.userId, space.id);
          },
          async prepareCommit({ insertIdempotencyStatement, pruneExpiredIdempotencyStatement }) {
            const target = await fetchSingleReimbursement(ctx.db, space.id, reimbursementId);
            if (!target) throw new AuthError(404, "reimbursement_not_found");
            if (target.status !== "submitted") throw new AuthError(409, "reimbursement_not_submitted");
            if (expectedVersion !== null && target.version !== expectedVersion) {
              throw conflictError;
            }

            if (reimbursedAccountId !== null) {
              const acct = await ctx.db
                .prepare(
                  `SELECT account_kind, is_archived FROM accounts WHERE space_id = ? AND id = ?`,
                )
                .bind(space.id, reimbursedAccountId)
                .first<{ account_kind: string; is_archived: number }>();
              if (!acct) throw new AuthError(404, "account_not_found");
              if (acct.account_kind !== "funding_account") {
                throw new AuthError(400, "funding_account_required");
              }
              if (acct.is_archived === 1) throw new AuthError(409, "account_archived");
            }

            const targetItemByOi = new Map(target.items.map((item) => [item.order_item_id, item]));
            const totalAppliedByAdj = new Map<string, bigint>();
            for (const line of lines) {
              const targetItem = targetItemByOi.get(line.orderItemId);
              if (!targetItem) {
                throw new AuthError(404, "reimbursement_item_not_found");
              }
              const nextReimbursed = BigInt(targetItem.reimbursed_base_cents) + line.totalSettledBase;
              if (nextReimbursed > BigInt(targetItem.claimed_base_cents)) {
                throw new AuthError(409, "payout_exceeds_claimed");
              }
              for (const app of line.offsetApplications) {
                totalAppliedByAdj.set(
                  app.adjustmentId,
                  (totalAppliedByAdj.get(app.adjustmentId) ?? 0n) + app.appliedBase,
                );
              }
            }

            // Load and validate every referenced source adjustment (Assertions 1–5 in §4.4)
            const adjIds = uniqueSorted(totalAppliedByAdj.keys());
            interface SourceAdjustmentLoaded {
              id: string;
              reimbursement_id: string;
              order_item_id: string;
              adjustment_type: ReimbursementAdjustmentType;
              status: ReimbursementAdjustmentStatus;
              amount_base_cents: number;
              offset_target_reimbursement_id: string | null;
              prev_applied_base_cents: number;
              source_status: ReimbursementStatus;
              source_version: number;
              source_over_reimbursed_base_cents: number;
              source_item_over_reimbursed_base_cents: number;
            }
            const adjById = new Map<string, SourceAdjustmentLoaded>();
            for (let i = 0; i < adjIds.length; i += SQL_IN_CHUNK_SIZE) {
              const chunk = adjIds.slice(i, i + SQL_IN_CHUNK_SIZE);
              const placeholders = chunk.map(() => "?").join(", ");
              const { results } = await ctx.db
                .prepare(
                  `SELECT
                     ra.id,
                     ra.reimbursement_id,
                     ra.order_item_id,
                     ra.adjustment_type,
                     ra.status,
                     ra.amount_base_cents,
                     ra.offset_target_reimbursement_id,
                     COALESCE(roa_sum.applied_base_cents, 0) AS prev_applied_base_cents,
                     sr.status AS source_status,
                     sr.version AS source_version,
                     sr.over_reimbursed_base_cents AS source_over_reimbursed_base_cents,
                     sri.over_reimbursed_base_cents AS source_item_over_reimbursed_base_cents
                   FROM reimbursement_adjustments ra
                   JOIN reimbursements sr ON sr.space_id = ra.space_id AND sr.id = ra.reimbursement_id
                   JOIN reimbursement_items sri
                     ON sri.space_id = ra.space_id
                    AND sri.reimbursement_id = ra.reimbursement_id
                    AND sri.order_item_id = ra.order_item_id
                   LEFT JOIN (
                     SELECT adjustment_id, SUM(applied_base_cents) AS applied_base_cents
                     FROM reimbursement_offset_applications
                     WHERE space_id = ?
                     GROUP BY adjustment_id
                   ) roa_sum ON roa_sum.adjustment_id = ra.id
                   WHERE ra.space_id = ? AND ra.id IN (${placeholders})`,
                )
                .bind(space.id, space.id, ...chunk)
                .all<SourceAdjustmentLoaded>();
              for (const row of results) {
                adjById.set(row.id, row);
              }
            }

            const appliedBySourceItem = new Map<string, {
              sourceReimbId: string;
              sourceOrderItemId: string;
              currentItemOver: bigint;
              deltaApplied: bigint;
            }>();
            const sourceReimbMap = new Map<string, {
              id: string;
              version: number;
              currentTotalOver: bigint;
              deltaApplied: bigint;
            }>();

            for (const adjId of adjIds) {
              const adj = adjById.get(adjId);
              if (!adj) {
                throw new AuthError(404, "reimbursement_adjustment_not_found");
              }
              if (adj.adjustment_type !== "next_claim_offset" || adj.status !== "reserved") {
                throw new AuthError(409, "offset_adjustment_not_reserved");
              }
              if (adj.reimbursement_id === target.id) {
                throw new AuthError(400, "offset_self_reference");
              }
              if (adj.offset_target_reimbursement_id !== target.id) {
                throw new AuthError(409, "offset_target_mismatch");
              }
              if (adj.source_status !== "over_reimbursed") {
                throw new AuthError(409, "reimbursement_not_over_reimbursed");
              }

              const delta = totalAppliedByAdj.get(adjId)!;
              const prevApplied = BigInt(adj.prev_applied_base_cents);
              const adjAmount = BigInt(adj.amount_base_cents);
              if (prevApplied + delta > adjAmount) {
                throw new AuthError(409, "offset_exceeds_adjustment_remaining");
              }

              const siKey = itemAdjustmentKey(adj.reimbursement_id, adj.order_item_id);
              const prevSi = appliedBySourceItem.get(siKey);
              if (prevSi) {
                prevSi.deltaApplied += delta;
              } else {
                appliedBySourceItem.set(siKey, {
                  sourceReimbId: adj.reimbursement_id,
                  sourceOrderItemId: adj.order_item_id,
                  currentItemOver: BigInt(adj.source_item_over_reimbursed_base_cents),
                  deltaApplied: delta,
                });
              }

              const prevSrc = sourceReimbMap.get(adj.reimbursement_id);
              if (prevSrc) {
                prevSrc.deltaApplied += delta;
              } else {
                sourceReimbMap.set(adj.reimbursement_id, {
                  id: adj.reimbursement_id,
                  version: adj.source_version,
                  currentTotalOver: BigInt(adj.source_over_reimbursed_base_cents),
                  deltaApplied: delta,
                });
              }
            }

            // Ensure source over-reimbursement balances will not underflow and no cycle exists
            for (const si of appliedBySourceItem.values()) {
              if (si.deltaApplied > si.currentItemOver) {
                throw new AuthError(409, "adjustment_exceeds_over_reimbursed");
              }
            }
            for (const src of sourceReimbMap.values()) {
              if (src.deltaApplied > src.currentTotalOver) {
                throw new AuthError(409, "adjustment_exceeds_over_reimbursed");
              }
              if (await wouldCreateOffsetCycle(ctx.db, space.id, src.id, target.id)) {
                throw new AuthError(409, "offset_cycle_detected");
              }
            }

            const nowIso = ctx.clock.nowIso();
            const paidOn = suppliedPaidOn ?? formatDateInTimeZone(paidAt, space.timezone);

            // Pre-generate payout IDs so LIFO recomputation includes the new payouts deterministically
            const plannedLines = lines.map((line) => ({
              ...line,
              payoutId: crypto.randomUUID(),
            }));

            // Compute target reimbursement next totals & unpaid balance
            const deltaByTargetOi = new Map(plannedLines.map((line) => [line.orderItemId, line.totalSettledBase]));
            const totalOffsetConsumedInPayout = plannedLines.reduce(
              (sum, line) => sum + line.offsetAppliedBase,
              0n,
            );
            let nextTotalClaimed = 0n;
            let nextTotalReimbursed = 0n;
            let allFullyPaid = true;
            for (const item of target.items) {
              const delta = deltaByTargetOi.get(item.order_item_id) ?? 0n;
              const nextReimb = BigInt(item.reimbursed_base_cents) + delta;
              nextTotalClaimed += BigInt(item.claimed_base_cents);
              nextTotalReimbursed += nextReimb;
              if (nextReimb < BigInt(item.claimed_base_cents)) {
                allFullyPaid = false;
              }
            }

            // Ensure this payout does not strand incoming reserved offsets above the target's remaining unpaid balance.
            const remainingTargetUnpaid = nextTotalClaimed - nextTotalReimbursed;
            const remainingIncomingReserved =
              BigInt(target.incoming_reserved_offset_base_cents) > totalOffsetConsumedInPayout
                ? BigInt(target.incoming_reserved_offset_base_cents) - totalOffsetConsumedInPayout
                : 0n;
            if (remainingTargetUnpaid < remainingIncomingReserved) {
              throw new AuthError(409, "reserved_offset_exceeds_target_balance");
            }

            // Load item-level state for all paid Order Items and recompute LIFO across ALL reimbursements
            // whenever post-payout net retained exceeds post_refund_base or any linked item already has excess (P1-1).
            const paidOis = uniqueSorted(plannedLines.map((l) => l.orderItemId));
            const [paidOiMap, allLinksOnPaid, allAdjOnPaid, existingPayoutsOnPaid] = await Promise.all([
              loadOrderItemsWithRefunds(ctx.db, space.id, paidOis),
              loadReimbursementItemsByOrderItemIds(ctx.db, space.id, paidOis),
              loadAdjustmentsByOrderItemIds(ctx.db, space.id, paidOis),
              loadPayoutsByOrderItemIds(ctx.db, space.id, paidOis),
            ]);
            const {
              settledOutByKey: paidSettledOutByKey,
              unappliedReservedByKey: paidUnappliedReservedByKey,
            } = summarizeAdjustmentsByItemKey(allAdjOnPaid);

            const linksByPaidOi = new Map<string, LinkedReimbItemRow[]>();
            for (const row of allLinksOnPaid) {
              const list = linksByPaidOi.get(row.order_item_id) ?? [];
              list.push(row);
              linksByPaidOi.set(row.order_item_id, list);
            }
            const payoutsByPaidOi = new Map<string, OrderItemPayoutRow[]>();
            for (const p of existingPayoutsOnPaid) {
              const list = payoutsByPaidOi.get(p.order_item_id) ?? [];
              list.push(p);
              payoutsByPaidOi.set(p.order_item_id, list);
            }

            const plannedLineByOi = new Map(plannedLines.map((l) => [l.orderItemId, l]));
            const lifoAffectedOrderItemIds: string[] = [];
            const lifoOverByKey = new Map<string, bigint>();
            const lifoSiblingIds = new Set<string>();

            for (const oiId of paidOis) {
              const oi = paidOiMap.get(oiId);
              if (!oi) throw new AuthError(404, "order_item_not_found");
              const postRefund = BigInt(oi.allocated_base_cents) - BigInt(oi.refunded_principal_base_cents);
              const linksOnOi = linksByPaidOi.get(oiId) ?? [];
              const targetLine = plannedLineByOi.get(oiId)!;

              let totalNetRetained = 0n;
              let hasExistingOver = false;
              for (const row of linksOnOi) {
                if (row.over_reimbursed_base_cents > 0) hasExistingOver = true;
                const key = itemAdjustmentKey(row.reimbursement_id, oiId);
                const postReimb =
                  row.reimbursement_id === target.id
                    ? BigInt(row.reimbursed_base_cents) + targetLine.totalSettledBase
                    : BigInt(row.reimbursed_base_cents);
                const postSettled =
                  (paidSettledOutByKey.get(key) ?? 0n) + (appliedBySourceItem.get(key)?.deltaApplied ?? 0n);
                if (postReimb > postSettled) {
                  totalNetRetained += postReimb - postSettled;
                }
              }

              if (totalNetRetained > postRefund || hasExistingOver) {
                lifoAffectedOrderItemIds.push(oiId);
                const lifoMap = allocateLifoOverReimbursement({
                  postRefundBase: postRefund,
                  items: linksOnOi.map((row) => {
                    const key = itemAdjustmentKey(row.reimbursement_id, oiId);
                    const postReimb =
                      row.reimbursement_id === target.id
                        ? BigInt(row.reimbursed_base_cents) + targetLine.totalSettledBase
                        : BigInt(row.reimbursed_base_cents);
                    const postSettled =
                      (paidSettledOutByKey.get(key) ?? 0n) + (appliedBySourceItem.get(key)?.deltaApplied ?? 0n);
                    return {
                      reimbursementId: row.reimbursement_id,
                      reimbursedBase: postReimb,
                      settledOutBase: postSettled,
                    };
                  }),
                  payouts: [
                    ...(payoutsByPaidOi.get(oiId) ?? []).map((p) => ({
                      id: p.id,
                      reimbursementId: p.reimbursement_id,
                      paidAt: p.paid_at,
                      totalSettledBase: BigInt(p.total_settled_base_cents),
                    })),
                    {
                      id: targetLine.payoutId,
                      reimbursementId: target.id,
                      paidAt,
                      totalSettledBase: targetLine.totalSettledBase,
                    },
                  ],
                });

                for (const row of linksOnOi) {
                  const key = itemAdjustmentKey(row.reimbursement_id, oiId);
                  const nextItemOver = lifoMap.get(row.reimbursement_id) ?? 0n;
                  const prevUnappliedReserved = paidUnappliedReservedByKey.get(key) ?? 0n;
                  const consumedNow = appliedBySourceItem.get(key)?.deltaApplied ?? 0n;
                  const remainingUnappliedReserved =
                    prevUnappliedReserved > consumedNow ? prevUnappliedReserved - consumedNow : 0n;
                  if (nextItemOver < remainingUnappliedReserved) {
                    throw new AuthError(409, "reserved_offset_exceeds_over_reimbursed");
                  }
                  lifoOverByKey.set(key, nextItemOver);
                  if (
                    row.reimbursement_id !== target.id &&
                    (row.reimbursed_base_cents > 0 || row.over_reimbursed_base_cents > 0 || nextItemOver > 0n)
                  ) {
                    lifoSiblingIds.add(row.reimbursement_id);
                  }
                }
              }
            }

            const lifoAffectedSet = new Set(lifoAffectedOrderItemIds);
            const extraSettledOutMap = new Map<string, bigint>();
            for (const [key, si] of appliedBySourceItem) {
              extraSettledOutMap.set(key, si.deltaApplied);
            }

            // Compute target reimbursement post-payout over-reimbursement and next status
            let targetImmediateOverTotal = 0n;
            const targetImmediateOverByOi = new Map<string, bigint>();
            for (const line of plannedLines) {
              const itemOver = lifoAffectedSet.has(line.orderItemId)
                ? (lifoOverByKey.get(itemAdjustmentKey(target.id, line.orderItemId)) ?? 0n)
                : 0n;
              targetImmediateOverByOi.set(line.orderItemId, itemOver);
              targetImmediateOverTotal += itemOver;
            }

            let nextTargetStatus: ReimbursementStatus = target.status;
            let nextTargetReimbursedAt: UtcTimestamp | null = target.reimbursed_at;
            let nextTargetClaimExcess = target.claim_excess_flagged;
            if (targetImmediateOverTotal > 0n) {
              nextTargetStatus = "over_reimbursed";
              nextTargetReimbursedAt = allFullyPaid ? paidAt : target.reimbursed_at;
              nextTargetClaimExcess = false;
            } else if (allFullyPaid) {
              nextTargetStatus = "reimbursed";
              nextTargetReimbursedAt = paidAt;
              nextTargetClaimExcess = false;
            } else if (target.claim_excess_flagged && extraSettledOutMap.size > 0) {
              nextTargetClaimExcess = await computeSubmittedClaimExcessFlag(
                ctx.db,
                space.id,
                target.items.map((item) => item.order_item_id),
                extraSettledOutMap,
              );
            }

            const nextTargetVersion = target.version + 1;
            const payoutResults: PayoutLineResult[] = [];
            const insertPayoutStatements: D1PreparedStatement[] = [];
            const insertOffsetAppStatements: D1PreparedStatement[] = [];
            const updateTargetItemStatements: D1PreparedStatement[] = [];
            const postPayoutGuards: D1PreparedStatement[] = [];

            for (const line of plannedLines) {
              const payoutId = line.payoutId;
              const cashNum = safeMinorUnits(line.cashPayoutBase);
              const offsetNum = safeMinorUnits(line.offsetAppliedBase);
              const totalNum = safeMinorUnits(line.totalSettledBase);

              insertPayoutStatements.push(
                ctx.db
                  .prepare(
                    `INSERT INTO reimbursement_payouts (
                       id, space_id, reimbursement_id, order_item_id,
                       cash_payout_base_cents, offset_applied_base_cents, total_settled_base_cents,
                       reimbursed_account_id, reimbursed_account_kind,
                       paid_at, paid_on, note, created_by_user_id, created_at
                     ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, 'funding_account', ?, ?, ?, ?, ?)`,
                  )
                  .bind(
                    payoutId,
                    space.id,
                    target.id,
                    line.orderItemId,
                    cashNum,
                    offsetNum,
                    totalNum,
                    reimbursedAccountId,
                    paidAt,
                    paidOn,
                    note,
                    ctx.userId,
                    nowIso,
                  ),
              );

              const appDetails: {
                id: string;
                adjustment_id: string;
                source_reimbursement_id: string;
                source_order_item_id: string;
                applied_base_cents: number;
              }[] = [];

              for (const app of line.offsetApplications) {
                const adj = adjById.get(app.adjustmentId)!;
                const appId = crypto.randomUUID();
                const appliedNum = safeMinorUnits(app.appliedBase);
                insertOffsetAppStatements.push(
                  ctx.db
                    .prepare(
                      `INSERT INTO reimbursement_offset_applications (
                         id, space_id, adjustment_id, payout_id, target_reimbursement_id,
                         applied_base_cents, created_at
                       ) VALUES (?, ?, ?, ?, ?, ?, ?)`,
                    )
                    .bind(appId, space.id, app.adjustmentId, payoutId, target.id, appliedNum, nowIso),
                );
                appDetails.push({
                  id: appId,
                  adjustment_id: app.adjustmentId,
                  source_reimbursement_id: adj.reimbursement_id,
                  source_order_item_id: adj.order_item_id,
                  applied_base_cents: appliedNum,
                });
              }

              // Assertion 3 (§4.4): payout.offset_applied_base_cents == SUM(applied_base_cents for payout_id)
              postPayoutGuards.push(
                batchGuardStatement(
                  ctx.db,
                  `COALESCE((
                     SELECT SUM(applied_base_cents) FROM reimbursement_offset_applications
                     WHERE space_id = ? AND payout_id = ?
                   ), 0) = (
                     SELECT offset_applied_base_cents FROM reimbursement_payouts
                     WHERE space_id = ? AND id = ?
                   )`,
                  [space.id, payoutId, space.id, payoutId],
                ),
              );

              const itemOver = targetImmediateOverByOi.get(line.orderItemId) ?? 0n;
              updateTargetItemStatements.push(
                ctx.db
                  .prepare(
                    `UPDATE reimbursement_items
                     SET reimbursed_base_cents = reimbursed_base_cents + ?,
                         over_reimbursed_base_cents = ?,
                         updated_at = ?
                     WHERE space_id = ? AND reimbursement_id = ? AND order_item_id = ?`,
                  )
                  .bind(
                    totalNum,
                    safeMinorUnits(itemOver),
                    nowIso,
                    space.id,
                    target.id,
                    line.orderItemId,
                  ),
              );

              payoutResults.push({
                id: payoutId,
                reimbursement_id: target.id,
                order_item_id: line.orderItemId,
                cash_payout_base_cents: cashNum,
                offset_applied_base_cents: offsetNum,
                total_settled_base_cents: totalNum,
                reimbursed_account_id: reimbursedAccountId,
                paid_at: paidAt,
                paid_on: paidOn,
                created_at: nowIso,
                offset_applications: appDetails,
              });
            }

            // Unify ALL non-target reimbursements (offset sources + LIFO siblings) into one deduplicated lock/update set
            const sourceIdsSorted = uniqueSorted(sourceReimbMap.keys());
            const otherReimbIds = uniqueSorted([...sourceIdsSorted, ...lifoSiblingIds]);
            const otherItemsByReimb = new Map<string, LinkedReimbItemRow[]>();
            const otherHasAppliedByReimb = new Set<string>();
            if (otherReimbIds.length > 0) {
              const [otherItemRows, otherAdjRows] = await Promise.all([
                loadReimbursementItemsByReimbursementIds(ctx.db, space.id, otherReimbIds),
                loadAdjustmentsByReimbursementIds(ctx.db, space.id, otherReimbIds),
              ]);
              for (const row of otherItemRows) {
                const list = otherItemsByReimb.get(row.reimbursement_id) ?? [];
                list.push(row);
                otherItemsByReimb.set(row.reimbursement_id, list);
              }
              const { hasAppliedByReimb } = summarizeAdjustmentsByItemKey(otherAdjRows);
              for (const rid of hasAppliedByReimb) {
                otherHasAppliedByReimb.add(rid);
              }
            }

            const otherLockStatements: D1PreparedStatement[] = [];
            const otherPreGuards: D1PreparedStatement[] = [];
            const updateOtherStatements: D1PreparedStatement[] = [];
            const updatedSourceReimbursements: {
              id: string;
              status: ReimbursementStatus;
              version: number;
              over_reimbursed_base_cents: number;
              settled_at: UtcTimestamp | null;
            }[] = [];

            for (const otherId of otherReimbIds) {
              const otherItems = otherItemsByReimb.get(otherId);
              if (!otherItems || otherItems.length === 0) throw conflictError;
              const otherHead = otherItems[0]!;
              const src = sourceReimbMap.get(otherId);
              if (src && (otherHead.version !== src.version || otherHead.status !== "over_reimbursed")) {
                throw conflictError;
              }
              const expectedStatus = src ? "over_reimbursed" : otherHead.status;
              const nextOtherVersion = otherHead.version + 1;

              otherLockStatements.push(
                ctx.db
                  .prepare(
                    `UPDATE reimbursements
                     SET version = version + 1,
                         last_write_token = ?,
                         updated_at = ?
                     WHERE space_id = ? AND id = ? AND version = ? AND status = ?`,
                  )
                  .bind(attemptToken, nowIso, space.id, otherId, otherHead.version, expectedStatus),
              );
              otherPreGuards.push(
                batchGuardStatement(
                  ctx.db,
                  `EXISTS (
                     SELECT 1 FROM reimbursements
                     WHERE space_id = ? AND id = ? AND version = ? AND last_write_token = ? AND status = ?
                   )`,
                  [space.id, otherId, nextOtherVersion, attemptToken, expectedStatus],
                ),
              );

              let nextTotalOver = 0n;
              let allOtherItemsFullyReimbursed = true;
              for (const ri of otherItems) {
                if (ri.reimbursed_base_cents < ri.claimed_base_cents) {
                  allOtherItemsFullyReimbursed = false;
                }
                const key = itemAdjustmentKey(otherId, ri.order_item_id);
                let nextItemOver: bigint;
                if (lifoAffectedSet.has(ri.order_item_id)) {
                  nextItemOver = lifoOverByKey.get(key) ?? 0n;
                } else if (appliedBySourceItem.has(key)) {
                  nextItemOver = BigInt(ri.over_reimbursed_base_cents) - appliedBySourceItem.get(key)!.deltaApplied;
                } else {
                  nextItemOver = BigInt(ri.over_reimbursed_base_cents);
                }
                if (nextItemOver < 0n) {
                  throw new AuthError(409, "adjustment_exceeds_over_reimbursed");
                }
                nextTotalOver += nextItemOver;
                const nextItemOverNum = safeMinorUnits(nextItemOver);
                if (nextItemOverNum !== ri.over_reimbursed_base_cents) {
                  updateOtherStatements.push(
                    ctx.db
                      .prepare(
                        `UPDATE reimbursement_items
                         SET over_reimbursed_base_cents = ?, updated_at = ?
                         WHERE space_id = ? AND id = ?`,
                      )
                      .bind(nextItemOverNum, nowIso, space.id, ri.reimbursement_item_id),
                  );
                }
              }

              const nextTotalOverNum = safeMinorUnits(nextTotalOver);
              let nextOtherStatus: ReimbursementStatus = otherHead.status;
              let nextOtherSettledAt: UtcTimestamp | null = otherHead.settled_at;
              let nextOtherClaimExcess = otherHead.claim_excess_flagged === 1;

              if (nextTotalOver > 0n) {
                nextOtherStatus = "over_reimbursed";
                nextOtherSettledAt = null;
                nextOtherClaimExcess = false;
              } else if (otherHead.status === "over_reimbursed") {
                if (allOtherItemsFullyReimbursed) {
                  if (src || otherHasAppliedByReimb.has(otherId)) {
                    nextOtherStatus = "settled";
                    nextOtherSettledAt = nowIso;
                  } else {
                    nextOtherStatus = "reimbursed";
                    nextOtherSettledAt = null;
                  }
                  nextOtherClaimExcess = false;
                } else {
                  // P1-2A: partially-paid reimbursement clearing excess returns to submitted, not settled
                  nextOtherStatus = "submitted";
                  nextOtherSettledAt = null;
                  nextOtherClaimExcess = await computeSubmittedClaimExcessFlag(
                    ctx.db,
                    space.id,
                    otherItems.map((ri) => ri.order_item_id),
                    extraSettledOutMap,
                  );
                }
              }

              const nextOtherClaimExcessInt = nextOtherClaimExcess ? 1 : 0;
              if (
                nextTotalOverNum !== otherHead.reimb_over_reimbursed_base_cents ||
                nextOtherStatus !== otherHead.status ||
                nextOtherSettledAt !== otherHead.settled_at ||
                nextOtherClaimExcessInt !== otherHead.claim_excess_flagged
              ) {
                updateOtherStatements.push(
                  ctx.db
                    .prepare(
                      `UPDATE reimbursements
                       SET over_reimbursed_base_cents = ?,
                           status = ?,
                           settled_at = ?,
                           claim_excess_flagged = ?,
                           updated_at = ?
                       WHERE space_id = ? AND id = ?`,
                    )
                    .bind(
                      nextTotalOverNum,
                      nextOtherStatus,
                      nextOtherSettledAt,
                      nextOtherClaimExcessInt,
                      nowIso,
                      space.id,
                      otherId,
                    ),
                );
              }

              if (src) {
                updatedSourceReimbursements.push({
                  id: otherId,
                  status: nextOtherStatus,
                  version: nextOtherVersion,
                  over_reimbursed_base_cents: nextTotalOverNum,
                  settled_at: nextOtherSettledAt,
                });
              }
            }

            // Lock all involved reimbursements (target + unique sources/LIFO siblings) in deterministic order
            const lockStatements: D1PreparedStatement[] = [
              ctx.db
                .prepare(
                  `UPDATE reimbursements
                   SET version = version + 1,
                       last_write_token = ?,
                       updated_at = ?
                   WHERE space_id = ? AND id = ? AND version = ? AND status = 'submitted'`,
                )
                .bind(attemptToken, nowIso, space.id, target.id, target.version),
              ...otherLockStatements,
            ];

            const preGuards: D1PreparedStatement[] = [
              batchGuardStatement(
                ctx.db,
                `EXISTS (
                   SELECT 1 FROM reimbursements
                   WHERE space_id = ? AND id = ? AND version = ? AND last_write_token = ? AND status = 'submitted'
                 )`,
                [space.id, target.id, nextTargetVersion, attemptToken],
              ),
              ...otherPreGuards,
              // Guard payout snapshot on every paid Order Item so concurrent sibling payouts trigger retry
              ...paidOis.map((oiId) =>
                batchGuardStatement(
                  ctx.db,
                  `(SELECT COUNT(*) FROM reimbursement_payouts WHERE space_id = ? AND order_item_id = ?) = ?`,
                  [space.id, oiId, (payoutsByPaidOi.get(oiId) ?? []).length],
                ),
              ),
              // Guard Order Item allocation, refunds, and reimbursement links on every LIFO-recomputed item
              ...lifoAffectedOrderItemIds.map((oiId) => {
                const oi = paidOiMap.get(oiId)!;
                const linksOnOi = linksByPaidOi.get(oiId) ?? [];
                return batchGuardStatement(
                  ctx.db,
                  `EXISTS (
                     SELECT 1 FROM order_items
                     WHERE space_id = ? AND id = ? AND allocated_base_cents = ?
                   )
                   AND COALESCE((
                     SELECT SUM(principal_base_cents) FROM refunds
                     WHERE space_id = ? AND order_item_id = ?
                   ), 0) = ?
                   AND (
                     SELECT COUNT(*) FROM reimbursement_items
                     WHERE space_id = ? AND order_item_id = ?
                   ) = ?`,
                  [
                    space.id, oiId, oi.allocated_base_cents,
                    space.id, oiId, oi.refunded_principal_base_cents,
                    space.id, oiId, linksOnOi.length,
                  ],
                );
              }),
              // Assertion 1 (§4.4): every source adjustment is next_claim_offset + reserved + exact target_reimbursement_id
              ...adjIds.map((adjId) => {
                const adj = adjById.get(adjId)!;
                return batchGuardStatement(
                  ctx.db,
                  `EXISTS (
                     SELECT 1 FROM reimbursement_adjustments
                     WHERE space_id = ? AND id = ?
                       AND reimbursement_id = ? AND order_item_id = ?
                       AND adjustment_type = 'next_claim_offset'
                       AND status = 'reserved'
                       AND offset_target_reimbursement_id = ?
                   )`,
                  [space.id, adjId, adj.reimbursement_id, adj.order_item_id, target.id],
                );
              }),
              // Assertion 4/5 anti-cycle guard for each source reimbursement
              ...sourceIdsSorted.map((srcId) => buildOffsetCycleGuard(ctx.db, space.id, srcId, target.id)),
            ];

            // Assertion 2 (§4.4) + Assertion 5: post-insert cumulative applied <= adjustment.amount_base_cents & status='applied'
            const postAdjGuards: D1PreparedStatement[] = [];
            const updateAdjStatements: D1PreparedStatement[] = [];
            const updatedAdjustments: {
              id: string;
              status: ReimbursementAdjustmentStatus;
              amount_base_cents: number;
              cumulative_applied_base_cents: number;
            }[] = [];

            for (const adjId of adjIds) {
              const adj = adjById.get(adjId)!;
              const delta = totalAppliedByAdj.get(adjId)!;
              const nextCumulative = BigInt(adj.prev_applied_base_cents) + delta;
              const nextCumulativeNum = safeMinorUnits(nextCumulative);
              const fullyConsumed = nextCumulative === BigInt(adj.amount_base_cents);

              postAdjGuards.push(
                batchGuardStatement(
                  ctx.db,
                  `COALESCE((
                     SELECT SUM(applied_base_cents) FROM reimbursement_offset_applications
                     WHERE space_id = ? AND adjustment_id = ?
                   ), 0) = ?
                   AND ? <= (
                     SELECT amount_base_cents FROM reimbursement_adjustments
                     WHERE space_id = ? AND id = ?
                   )`,
                  [space.id, adjId, nextCumulativeNum, nextCumulativeNum, space.id, adjId],
                ),
              );

              if (fullyConsumed) {
                updateAdjStatements.push(
                  ctx.db
                    .prepare(
                      `UPDATE reimbursement_adjustments
                       SET status = 'applied'
                       WHERE space_id = ? AND id = ? AND status = 'reserved'`,
                    )
                    .bind(space.id, adjId),
                );
              }

              updatedAdjustments.push({
                id: adjId,
                status: fullyConsumed ? "applied" : "reserved",
                amount_base_cents: adj.amount_base_cents,
                cumulative_applied_base_cents: nextCumulativeNum,
              });
            }

            const updateSourceStatements = updateOtherStatements;

            const updateTargetHeadStatement = ctx.db
              .prepare(
                `UPDATE reimbursements
                 SET status = ?,
                     reimbursed_at = ?,
                     over_reimbursed_base_cents = ?,
                     claim_excess_flagged = ?,
                     updated_at = ?
                 WHERE space_id = ? AND id = ?`,
              )
              .bind(
                nextTargetStatus,
                nextTargetReimbursedAt,
                safeMinorUnits(targetImmediateOverTotal),
                nextTargetClaimExcess ? 1 : 0,
                nowIso,
                space.id,
                target.id,
              );

            // Sanitized response stored in idempotency_records (strictly excludes free-text `note`)
            const result: RecordPayoutResult = {
              space_id: space.id,
              reimbursement: {
                id: target.id,
                status: nextTargetStatus,
                version: nextTargetVersion,
                claim_excess_flagged: nextTargetClaimExcess,
                reimbursed_at: nextTargetReimbursedAt,
                over_reimbursed_base_cents: safeMinorUnits(targetImmediateOverTotal),
                total_claimed_base_cents: safeMinorUnits(nextTotalClaimed),
                total_reimbursed_base_cents: safeMinorUnits(nextTotalReimbursed),
              },
              payouts: payoutResults,
              updated_source_reimbursements: updatedSourceReimbursements,
              updated_adjustments: updatedAdjustments,
            };

            const primaryPayoutId = payoutResults[0]!.id;

            return {
              resourceId: primaryPayoutId,
              result,
              guardFailure: conflictError,
              statements: [
                ctx.credentialGuard(),
                spaceWriteGuard(ctx.db, space.id, ctx.userId),
                batchGuardStatement(
                  ctx.db,
                  `EXISTS (SELECT 1 FROM spaces WHERE id = ? AND base_currency = ? AND timezone = ?)`,
                  [space.id, space.base_currency, space.timezone],
                ),
                ...(reimbursedAccountId !== null
                  ? [
                      batchGuardStatement(
                        ctx.db,
                        `EXISTS (
                           SELECT 1 FROM accounts
                           WHERE space_id = ? AND id = ? AND account_kind = 'funding_account' AND is_archived = 0
                         )`,
                        [space.id, reimbursedAccountId],
                      ),
                    ]
                  : []),
                ...lockStatements,
                ...preGuards,
                pruneExpiredIdempotencyStatement,
                insertIdempotencyStatement(primaryPayoutId, result),
                ...insertPayoutStatements,
                ...insertOffsetAppStatements,
                ...updateTargetItemStatements,
                ...postPayoutGuards,
                ...postAdjGuards,
                ...updateAdjStatements,
                batchGuardStatement(
                  ctx.db,
                  `COALESCE((
                     SELECT SUM(claimed_base_cents - reimbursed_base_cents)
                     FROM reimbursement_items
                     WHERE space_id = ? AND reimbursement_id = ?
                   ), 0) >= COALESCE((
                     SELECT SUM(ra.amount_base_cents - COALESCE((
                       SELECT SUM(roa.applied_base_cents) FROM reimbursement_offset_applications roa
                       WHERE roa.space_id = ra.space_id AND roa.adjustment_id = ra.id
                     ), 0))
                     FROM reimbursement_adjustments ra
                     WHERE ra.space_id = ? AND ra.offset_target_reimbursement_id = ?
                       AND ra.adjustment_type = 'next_claim_offset' AND ra.status = 'reserved'
                   ), 0)`,
                  [space.id, target.id, space.id, target.id],
                ),
                ...updateSourceStatements,
                updateTargetHeadStatement,
              ],
            };
          },
        });
      },
      {
        maxAttempts: expectedVersion !== null ? 1 : 3,
        isConflictError: (error) => error === conflictError,
      },
    );
    return { ...command.result, idempotent_replay: command.replayed };
  } catch (error) {
    if (error instanceof OptimisticLockConflictError) throw conflictError;
    throw error;
  }
}

export async function recordReimbursementAdjustment(
  ctx: ActorContext,
  input: Record<string, unknown>,
): Promise<RecordAdjustmentResult> {
  validateAllowedFields(input, [
    "space_id",
    "reimbursement_id",
    "order_item_id",
    "adjustment_type",
    "amount_base_cents",
    "offset_target_reimbursement_id",
    "settled_on",
    "note",
    "expected_version",
  ]);
  const reimbursementId = readRequiredText(input.reimbursement_id, "invalid_reimbursement_id");
  const orderItemId = readRequiredText(input.order_item_id, "invalid_order_item_id");
  if (
    typeof input.adjustment_type !== "string" ||
    !(REIMBURSEMENT_ADJUSTMENT_TYPES as readonly string[]).includes(input.adjustment_type)
  ) {
    throw new AuthError(400, "invalid_adjustment_type");
  }
  const adjustmentType = input.adjustment_type as ReimbursementAdjustmentType;
  const amountBase = readAmount(input.amount_base_cents, 1);
  const amountNum = safeMinorUnits(amountBase);
  const offsetTargetId = readOptionalText(input.offset_target_reimbursement_id, "invalid_offset_target");
  const suppliedSettledOn = readOptionalCalendarDate(input.settled_on);
  const note = readOptionalText(input.note, "invalid_note", 500);
  const expectedVersion = readOptionalVersion(input.expected_version);

  if (adjustmentType === "cash_return" && offsetTargetId !== null) {
    throw new AuthError(400, "invalid_offset_target");
  }
  if (adjustmentType === "next_claim_offset") {
    if (offsetTargetId === null) throw new AuthError(400, "invalid_offset_target");
    if (offsetTargetId === reimbursementId) throw new AuthError(400, "offset_self_reference");
  }

  const conflictError = new AuthError(409, "reimbursement_write_conflict");

  try {
    const { value } = await runWithOptimisticLockRetry(
      async ({ attemptToken }) => {
        const space = await resolveActiveSpace(ctx.db, ctx.userId, input.space_id);
        const source = await fetchSingleReimbursement(ctx.db, space.id, reimbursementId);
        if (!source) throw new AuthError(404, "reimbursement_not_found");
        if (source.status !== "over_reimbursed") {
          throw new AuthError(409, "reimbursement_not_over_reimbursed");
        }
        if (expectedVersion !== null && source.version !== expectedVersion) {
          throw conflictError;
        }

        const sourceItem = source.items.find((item) => item.order_item_id === orderItemId);
        if (!sourceItem) throw new AuthError(404, "reimbursement_item_not_found");
        if (amountBase > BigInt(sourceItem.available_over_reimbursed_base_cents)) {
          throw new AuthError(409, "adjustment_exceeds_over_reimbursed");
        }

        const now = ctx.clock.now();
        const nowIso = normalizeUtcTimestamp(now);
        const settledOn = suppliedSettledOn ?? formatDateInTimeZone(now, space.timezone);
        const adjustmentId = crypto.randomUUID();
        const nextSourceVersion = source.version + 1;

        if (adjustmentType === "cash_return") {
          const nextItemOver = safeMinorUnits(BigInt(sourceItem.over_reimbursed_base_cents) - amountBase);
          const nextTotalOver = BigInt(source.over_reimbursed_base_cents) - amountBase;
          const nextTotalOverNum = safeMinorUnits(nextTotalOver);
          const allSourceItemsFullyReimbursed = source.items.every(
            (item) => item.reimbursed_base_cents >= item.claimed_base_cents,
          );
          let nextSourceStatus: ReimbursementStatus = "over_reimbursed";
          let nextSettledAt: UtcTimestamp | null = null;
          let nextClaimExcessFlagged = false;
          if (nextTotalOver === 0n) {
            if (allSourceItemsFullyReimbursed) {
              nextSourceStatus = "settled";
              nextSettledAt = nowIso;
            } else {
              // P1-2A: partially-paid reimbursement clearing excess returns to submitted so remaining payouts/offsets can proceed
              nextSourceStatus = "submitted";
              nextSettledAt = null;
              nextClaimExcessFlagged = await computeSubmittedClaimExcessFlag(
                ctx.db,
                space.id,
                source.items.map((item) => item.order_item_id),
                new Map([[itemAdjustmentKey(source.id, orderItemId), amountBase]]),
              );
            }
          }

          const statements: D1PreparedStatement[] = [
            ctx.credentialGuard(),
            spaceWriteGuard(ctx.db, space.id, ctx.userId),
            batchGuardStatement(
              ctx.db,
              `EXISTS (SELECT 1 FROM spaces WHERE id = ? AND timezone = ?)`,
              [space.id, space.timezone],
            ),
            ctx.db
              .prepare(
                `UPDATE reimbursements
                 SET over_reimbursed_base_cents = ?,
                     status = ?,
                     settled_at = ?,
                     claim_excess_flagged = ?,
                     version = version + 1,
                     last_write_token = ?,
                     updated_at = ?
                 WHERE space_id = ? AND id = ? AND version = ? AND status = 'over_reimbursed'`,
              )
              .bind(
                nextTotalOverNum,
                nextSourceStatus,
                nextSettledAt,
                nextClaimExcessFlagged ? 1 : 0,
                attemptToken,
                nowIso,
                space.id,
                source.id,
                source.version,
              ),
            batchGuardStatement(
              ctx.db,
              `EXISTS (
                 SELECT 1 FROM reimbursements
                 WHERE space_id = ? AND id = ? AND version = ? AND last_write_token = ?
               )
               AND (
                 SELECT ri.over_reimbursed_base_cents - COALESCE((
                   SELECT SUM(ra.amount_base_cents - COALESCE((
                     SELECT SUM(roa.applied_base_cents) FROM reimbursement_offset_applications roa
                     WHERE roa.space_id = ra.space_id AND roa.adjustment_id = ra.id
                   ), 0))
                   FROM reimbursement_adjustments ra
                   WHERE ra.space_id = ri.space_id AND ra.reimbursement_id = ri.reimbursement_id
                     AND ra.order_item_id = ri.order_item_id
                     AND ra.adjustment_type = 'next_claim_offset' AND ra.status = 'reserved'
                 ), 0)
                 FROM reimbursement_items ri
                 WHERE ri.space_id = ? AND ri.reimbursement_id = ? AND ri.order_item_id = ?
               ) >= ?`,
              [
                space.id, source.id, nextSourceVersion, attemptToken,
                space.id, source.id, orderItemId, amountNum,
              ],
            ),
            ctx.db
              .prepare(
                `INSERT INTO reimbursement_adjustments (
                   id, space_id, reimbursement_id, order_item_id,
                   adjustment_type, status, amount_base_cents, offset_target_reimbursement_id,
                   settled_on, note, created_by_user_id, created_at
                 ) VALUES (?, ?, ?, ?, 'cash_return', 'applied', ?, NULL, ?, ?, ?, ?)`,
              )
              .bind(adjustmentId, space.id, source.id, orderItemId, amountNum, settledOn, note, ctx.userId, nowIso),
            ctx.db
              .prepare(
                `UPDATE reimbursement_items
                 SET over_reimbursed_base_cents = ?, updated_at = ?
                 WHERE space_id = ? AND reimbursement_id = ? AND order_item_id = ?`,
              )
              .bind(nextItemOver, nowIso, space.id, source.id, orderItemId),
          ];

          await guardedBatch(ctx.db, statements, conflictError);
          return {
            space_id: space.id,
            adjustment: {
              id: adjustmentId,
              reimbursement_id: source.id,
              order_item_id: orderItemId,
              adjustment_type: "cash_return" as const,
              status: "applied" as const,
              amount_base_cents: amountNum,
              offset_target_reimbursement_id: null,
              settled_on: settledOn,
              note,
              created_at: nowIso,
            },
            source_reimbursement: {
              id: source.id,
              status: nextSourceStatus,
              version: nextSourceVersion,
              over_reimbursed_base_cents: nextTotalOverNum,
              settled_at: nextSettledAt,
            },
          };
        }

        // next_claim_offset: reserve without prematurely settling source (§4.4)
        const target = await fetchSingleReimbursement(ctx.db, space.id, offsetTargetId!);
        if (!target) throw new AuthError(404, "offset_target_not_found");
        if (await wouldCreateOffsetCycle(ctx.db, space.id, source.id, target.id)) {
          throw new AuthError(409, "offset_cycle_detected");
        }
        if (target.status !== "draft" && target.status !== "submitted") {
          throw new AuthError(409, "invalid_offset_target_status");
        }
        if (amountBase > BigInt(target.available_target_offset_base_cents)) {
          throw new AuthError(409, "offset_exceeds_target_balance");
        }

        const nextTargetVersion = target.version + 1;

        const statements: D1PreparedStatement[] = [
          ctx.credentialGuard(),
          spaceWriteGuard(ctx.db, space.id, ctx.userId),
          batchGuardStatement(
            ctx.db,
            `EXISTS (SELECT 1 FROM spaces WHERE id = ? AND timezone = ?)`,
            [space.id, space.timezone],
          ),
          // Lock source & target reimbursements without changing source status/over_reimbursed
          ctx.db
            .prepare(
              `UPDATE reimbursements
               SET version = version + 1, last_write_token = ?, updated_at = ?
               WHERE space_id = ? AND id = ? AND version = ? AND status = 'over_reimbursed'`,
            )
            .bind(attemptToken, nowIso, space.id, source.id, source.version),
          ctx.db
            .prepare(
              `UPDATE reimbursements
               SET version = version + 1, last_write_token = ?, updated_at = ?
               WHERE space_id = ? AND id = ? AND version = ? AND status IN ('draft', 'submitted')`,
            )
            .bind(attemptToken, nowIso, space.id, target.id, target.version),
          batchGuardStatement(
            ctx.db,
            `EXISTS (
               SELECT 1 FROM reimbursements
               WHERE space_id = ? AND id = ? AND version = ? AND last_write_token = ? AND status = 'over_reimbursed'
             )
             AND EXISTS (
               SELECT 1 FROM reimbursements
               WHERE space_id = ? AND id = ? AND version = ? AND last_write_token = ? AND status IN ('draft', 'submitted')
             )`,
            [
              space.id, source.id, nextSourceVersion, attemptToken,
              space.id, target.id, nextTargetVersion, attemptToken,
            ],
          ),
          // Guard source unreserved excess >= amount AND target available unpaid balance >= amount
          batchGuardStatement(
            ctx.db,
            `(
               SELECT ri.over_reimbursed_base_cents - COALESCE((
                 SELECT SUM(ra.amount_base_cents - COALESCE((
                   SELECT SUM(roa.applied_base_cents) FROM reimbursement_offset_applications roa
                   WHERE roa.space_id = ra.space_id AND roa.adjustment_id = ra.id
                 ), 0))
                 FROM reimbursement_adjustments ra
                 WHERE ra.space_id = ri.space_id AND ra.reimbursement_id = ri.reimbursement_id
                   AND ra.order_item_id = ri.order_item_id
                   AND ra.adjustment_type = 'next_claim_offset' AND ra.status = 'reserved'
               ), 0)
               FROM reimbursement_items ri
               WHERE ri.space_id = ? AND ri.reimbursement_id = ? AND ri.order_item_id = ?
             ) >= ?
             AND (
               COALESCE((
                 SELECT SUM(ti.claimed_base_cents - ti.reimbursed_base_cents)
                 FROM reimbursement_items ti
                 WHERE ti.space_id = ? AND ti.reimbursement_id = ?
               ), 0) - COALESCE((
                 SELECT SUM(ra.amount_base_cents - COALESCE((
                   SELECT SUM(roa.applied_base_cents) FROM reimbursement_offset_applications roa
                   WHERE roa.space_id = ra.space_id AND roa.adjustment_id = ra.id
                 ), 0))
                 FROM reimbursement_adjustments ra
                 WHERE ra.space_id = ? AND ra.offset_target_reimbursement_id = ?
                   AND ra.adjustment_type = 'next_claim_offset' AND ra.status = 'reserved'
               ), 0)
             ) >= ?`,
            [
              space.id, source.id, orderItemId, amountNum,
              space.id, target.id, space.id, target.id, amountNum,
            ],
          ),
          buildOffsetCycleGuard(ctx.db, space.id, source.id, target.id),
          ctx.db
            .prepare(
              `INSERT INTO reimbursement_adjustments (
                 id, space_id, reimbursement_id, order_item_id,
                 adjustment_type, status, amount_base_cents, offset_target_reimbursement_id,
                 settled_on, note, created_by_user_id, created_at
               ) VALUES (?, ?, ?, ?, 'next_claim_offset', 'reserved', ?, ?, ?, ?, ?, ?)`,
            )
            .bind(
              adjustmentId,
              space.id,
              source.id,
              orderItemId,
              amountNum,
              target.id,
              settledOn,
              note,
              ctx.userId,
              nowIso,
            ),
        ];

        await guardedBatch(ctx.db, statements, conflictError);
        return {
          space_id: space.id,
          adjustment: {
            id: adjustmentId,
            reimbursement_id: source.id,
            order_item_id: orderItemId,
            adjustment_type: "next_claim_offset" as const,
            status: "reserved" as const,
            amount_base_cents: amountNum,
            offset_target_reimbursement_id: target.id,
            settled_on: settledOn,
            note,
            created_at: nowIso,
          },
          source_reimbursement: {
            id: source.id,
            status: source.status,
            version: nextSourceVersion,
            over_reimbursed_base_cents: source.over_reimbursed_base_cents,
            settled_at: source.settled_at,
          },
          target_reimbursement: {
            id: target.id,
            status: target.status,
            version: nextTargetVersion,
          },
        };
      },
      {
        maxAttempts: expectedVersion !== null ? 1 : 3,
        isConflictError: (error) => error === conflictError,
      },
    );
    return value;
  } catch (error) {
    if (error instanceof OptimisticLockConflictError) throw conflictError;
    throw error;
  }
}

export async function cancelReimbursementAdjustment(
  ctx: ActorContext,
  input: Record<string, unknown>,
): Promise<CancelAdjustmentResult> {
  validateAllowedFields(input, [
    "space_id",
    "reimbursement_id",
    "adjustment_id",
    "expected_version",
  ]);
  const adjustmentId = readRequiredText(input.adjustment_id, "invalid_adjustment_id");
  const expectedReimbursementId = readOptionalText(input.reimbursement_id, "invalid_reimbursement_id");
  const expectedVersion = readOptionalVersion(input.expected_version);
  const conflictError = new AuthError(409, "reimbursement_write_conflict");

  try {
    const { value } = await runWithOptimisticLockRetry(
      async ({ attemptToken }) => {
        const space = await resolveActiveSpace(ctx.db, ctx.userId, input.space_id);
        const adj = await ctx.db
          .prepare(
            `SELECT
               ra.id,
               ra.reimbursement_id,
               ra.order_item_id,
               ra.adjustment_type,
               ra.status,
               ra.amount_base_cents,
               ra.offset_target_reimbursement_id,
               COALESCE(roa_sum.applied_base_cents, 0) AS applied_base_cents,
               sr.status AS source_status,
               sr.version AS source_version,
               sr.over_reimbursed_base_cents AS source_over_reimbursed_base_cents,
               tr.status AS target_status,
               tr.version AS target_version
             FROM reimbursement_adjustments ra
             JOIN reimbursements sr ON sr.space_id = ra.space_id AND sr.id = ra.reimbursement_id
             LEFT JOIN reimbursements tr ON tr.space_id = ra.space_id AND tr.id = ra.offset_target_reimbursement_id
             LEFT JOIN (
               SELECT adjustment_id, SUM(applied_base_cents) AS applied_base_cents
               FROM reimbursement_offset_applications
               WHERE space_id = ?
               GROUP BY adjustment_id
             ) roa_sum ON roa_sum.adjustment_id = ra.id
             WHERE ra.space_id = ? AND ra.id = ?`,
          )
          .bind(space.id, space.id, adjustmentId)
          .first<{
            id: string;
            reimbursement_id: string;
            order_item_id: string;
            adjustment_type: ReimbursementAdjustmentType;
            status: ReimbursementAdjustmentStatus;
            amount_base_cents: number;
            offset_target_reimbursement_id: string | null;
            applied_base_cents: number;
            source_status: ReimbursementStatus;
            source_version: number;
            source_over_reimbursed_base_cents: number;
            target_status: ReimbursementStatus | null;
            target_version: number | null;
          }>();

        if (!adj) throw new AuthError(404, "reimbursement_adjustment_not_found");
        if (expectedReimbursementId !== null && adj.reimbursement_id !== expectedReimbursementId) {
          throw new AuthError(404, "reimbursement_adjustment_not_found");
        }
        if (
          adj.adjustment_type !== "next_claim_offset" ||
          adj.status !== "reserved" ||
          adj.applied_base_cents >= adj.amount_base_cents ||
          adj.offset_target_reimbursement_id === null ||
          adj.target_status === null ||
          adj.target_version === null
        ) {
          throw new AuthError(409, "adjustment_not_cancellable");
        }
        if (expectedVersion !== null && adj.source_version !== expectedVersion) {
          throw conflictError;
        }

        const nowIso = ctx.clock.nowIso();
        const nextSourceVersion = adj.source_version + 1;
        const nextTargetVersion = adj.target_version + 1;
        const targetId = adj.offset_target_reimbursement_id;
        const isPartialRelease = adj.applied_base_cents > 0;
        const nextStatus: ReimbursementAdjustmentStatus = isPartialRelease ? "applied" : "cancelled";
        const nextAmountBase = isPartialRelease ? adj.applied_base_cents : adj.amount_base_cents;
        const releasedBase = adj.amount_base_cents - adj.applied_base_cents;

        const statements: D1PreparedStatement[] = [
          ctx.credentialGuard(),
          spaceWriteGuard(ctx.db, space.id, ctx.userId),
          ctx.db
            .prepare(
              `UPDATE reimbursements
               SET version = version + 1, last_write_token = ?, updated_at = ?
               WHERE space_id = ? AND id = ? AND version = ?`,
            )
            .bind(attemptToken, nowIso, space.id, adj.reimbursement_id, adj.source_version),
          ctx.db
            .prepare(
              `UPDATE reimbursements
               SET version = version + 1, last_write_token = ?, updated_at = ?
               WHERE space_id = ? AND id = ? AND version = ?`,
            )
            .bind(attemptToken, nowIso, space.id, targetId, adj.target_version),
          isPartialRelease
            ? batchGuardStatement(
                ctx.db,
                `EXISTS (
                   SELECT 1 FROM reimbursements
                   WHERE space_id = ? AND id = ? AND version = ? AND last_write_token = ?
                 )
                 AND EXISTS (
                   SELECT 1 FROM reimbursements
                   WHERE space_id = ? AND id = ? AND version = ? AND last_write_token = ?
                 )
                 AND EXISTS (
                   SELECT 1 FROM reimbursement_adjustments
                   WHERE space_id = ? AND id = ?
                     AND adjustment_type = 'next_claim_offset'
                     AND status = 'reserved'
                     AND amount_base_cents = ?
                 )
                 AND COALESCE((
                   SELECT SUM(applied_base_cents) FROM reimbursement_offset_applications
                   WHERE space_id = ? AND adjustment_id = ?
                 ), 0) = ?`,
                [
                  space.id, adj.reimbursement_id, nextSourceVersion, attemptToken,
                  space.id, targetId, nextTargetVersion, attemptToken,
                  space.id, adj.id, adj.amount_base_cents,
                  space.id, adj.id, adj.applied_base_cents,
                ],
              )
            : batchGuardStatement(
                ctx.db,
                `EXISTS (
                   SELECT 1 FROM reimbursements
                   WHERE space_id = ? AND id = ? AND version = ? AND last_write_token = ?
                 )
                 AND EXISTS (
                   SELECT 1 FROM reimbursements
                   WHERE space_id = ? AND id = ? AND version = ? AND last_write_token = ?
                 )
                 AND EXISTS (
                   SELECT 1 FROM reimbursement_adjustments
                   WHERE space_id = ? AND id = ? AND adjustment_type = 'next_claim_offset' AND status = 'reserved'
                 )
                 AND NOT EXISTS (
                   SELECT 1 FROM reimbursement_offset_applications
                   WHERE space_id = ? AND adjustment_id = ?
                 )`,
                [
                  space.id, adj.reimbursement_id, nextSourceVersion, attemptToken,
                  space.id, targetId, nextTargetVersion, attemptToken,
                  space.id, adj.id,
                  space.id, adj.id,
                ],
              ),
          isPartialRelease
            ? ctx.db
                .prepare(
                  `UPDATE reimbursement_adjustments
                   SET amount_base_cents = ?, status = 'applied'
                   WHERE space_id = ? AND id = ? AND status = 'reserved'`,
                )
                .bind(adj.applied_base_cents, space.id, adj.id)
            : ctx.db
                .prepare(
                  `UPDATE reimbursement_adjustments
                   SET status = 'cancelled'
                   WHERE space_id = ? AND id = ? AND status = 'reserved'`,
                )
                .bind(space.id, adj.id),
        ];

        await guardedBatch(ctx.db, statements, conflictError);
        return {
          space_id: space.id,
          adjustment: {
            id: adj.id,
            reimbursement_id: adj.reimbursement_id,
            order_item_id: adj.order_item_id,
            adjustment_type: adj.adjustment_type,
            status: nextStatus,
            amount_base_cents: nextAmountBase,
            applied_base_cents: adj.applied_base_cents,
            released_base_cents: releasedBase,
            offset_target_reimbursement_id: targetId,
          },
          source_reimbursement: {
            id: adj.reimbursement_id,
            status: adj.source_status,
            version: nextSourceVersion,
            over_reimbursed_base_cents: adj.source_over_reimbursed_base_cents,
          },
          target_reimbursement: {
            id: targetId,
            status: adj.target_status,
            version: nextTargetVersion,
          },
        };
      },
      {
        maxAttempts: expectedVersion !== null ? 1 : 3,
        isConflictError: (error) => error === conflictError,
      },
    );
    return value;
  } catch (error) {
    if (error instanceof OptimisticLockConflictError) throw conflictError;
    throw error;
  }
}

const MANAGE_REIMBURSEMENT_ALLOWED_KEYS = Object.keys(manageReimbursementInputSchema.properties);

export async function manageReimbursement(
  ctx: ActorContext,
  args: Record<string, unknown>,
): Promise<Record<string, unknown>> {
  validateAllowedFields(args, MANAGE_REIMBURSEMENT_ALLOWED_KEYS);
  const rawAction = args.action;
  if (typeof rawAction !== "string" || !(REIMBURSEMENT_ACTIONS as readonly string[]).includes(rawAction)) {
    throw new AuthError(400, "invalid_action");
  }
  const action = rawAction as ReimbursementAction;
  const { action: _action, ...payload } = args;

  switch (action) {
    case "list":
      return (await listReimbursements(ctx, payload)) as unknown as Record<string, unknown>;
    case "get": {
      validateAllowedFields(payload, ["space_id", "reimbursement_id"]);
      return (await getReimbursement(ctx, payload.space_id, payload.reimbursement_id)) as unknown as Record<string, unknown>;
    }
    case "create":
      return (await createReimbursement(ctx, payload)) as unknown as Record<string, unknown>;
    case "update":
      return (await updateReimbursement(ctx, payload.reimbursement_id, payload)) as unknown as Record<string, unknown>;
    case "delete": {
      validateAllowedFields(payload, ["space_id", "reimbursement_id", "expected_version"]);
      return (await deleteReimbursement(
        ctx,
        payload.space_id,
        payload.reimbursement_id,
        payload.expected_version,
      )) as unknown as Record<string, unknown>;
    }
    case "cancel": {
      validateAllowedFields(payload, ["space_id", "reimbursement_id", "expected_version"]);
      return (await cancelReimbursement(
        ctx,
        payload.space_id,
        payload.reimbursement_id,
        payload.expected_version,
      )) as unknown as Record<string, unknown>;
    }
    case "submit": {
      validateAllowedFields(payload, ["space_id", "reimbursement_id", "expected_version"]);
      return (await submitReimbursement(
        ctx,
        payload.space_id,
        payload.reimbursement_id,
        payload.expected_version,
      )) as unknown as Record<string, unknown>;
    }
    case "return_to_draft": {
      validateAllowedFields(payload, ["space_id", "reimbursement_id", "expected_version"]);
      return (await returnReimbursementToDraft(
        ctx,
        payload.space_id,
        payload.reimbursement_id,
        payload.expected_version,
      )) as unknown as Record<string, unknown>;
    }
    case "record_payout":
      return (await recordReimbursementPayout(ctx, payload)) as unknown as Record<string, unknown>;
    case "record_adjustment":
      return (await recordReimbursementAdjustment(ctx, payload)) as unknown as Record<string, unknown>;
    case "cancel_adjustment":
      return (await cancelReimbursementAdjustment(ctx, payload)) as unknown as Record<string, unknown>;
  }
}
