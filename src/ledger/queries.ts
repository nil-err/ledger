import { AuthError } from "../auth/identity";
import {
  daysInMonth,
  isValidCalendarDate,
  type CalendarDate,
} from "../platform/clock";
import {
  resolveActiveSpace,
  type ActorContext,
  type FundingSubtype,
} from "./dictionaries";
import { roundHalfUp, safeMinorUnits, safeSignedMinorUnits } from "./purchase-amounts";
import {
  computeEffectiveReimbursementDeduction,
  hasReimbursementsTable,
} from "./reimbursements";

export const ACCOUNTING_TYPES = [
  "daily_expense",
  "asset_purchase",
  "consumable_purchase",
  "reimbursable_advance",
] as const;
export type AccountingType = (typeof ACCOUNTING_TYPES)[number];

export const QUERY_RECONCILE_STATUSES = ["reconciled", "needs_review"] as const;
export type QueryReconcileStatus = (typeof QUERY_RECONCILE_STATUSES)[number];

export const REIMBURSEMENT_BASES = [
  "submitted_and_reimbursed",
  "reimbursed_only",
] as const;
export type ReimbursementBasis = (typeof REIMBURSEMENT_BASES)[number];

export type FxSource = "same_currency" | "actual_settlement" | "manual_ratio";

const idField = { type: "string", minLength: 1, maxLength: 128 };
const calendarDateField = { type: "string", pattern: "^[0-9]{4}-[0-9]{2}-[0-9]{2}$" };

export const queryLedgerInputSchema = {
  type: "object",
  properties: {
    space_id: {
      ...idField,
      description: "Optional target Space identifier; defaults to the User's default Space.",
    },
    date_from: {
      ...calendarDateField,
      description: "Inclusive lower bound on Payment local date paid_on (YYYY-MM-DD).",
    },
    date_to: {
      ...calendarDateField,
      description: "Inclusive upper bound on Payment local date paid_on (YYYY-MM-DD).",
    },
    category_id: {
      ...idField,
      description: "Filter by Category identifier. Passing a level-1 Category automatically includes all its level-2 child Categories.",
    },
    funding_account_id: {
      ...idField,
      description: "Filter by Funding Account identifier.",
    },
    channel_account_id: {
      ...idField,
      description: "Filter by Payment Channel identifier.",
    },
    payer_user_id: {
      ...idField,
      description: "Filter by payer User identifier.",
    },
    accounting_type: {
      type: "string",
      enum: [...ACCOUNTING_TYPES],
      description: "Filter by Order Item Accounting Type.",
    },
    reconcile_status: {
      type: "string",
      enum: [...QUERY_RECONCILE_STATUSES],
      description: "Filter by effective Reconciliation Status ('reconciled' or 'needs_review'). Draft imports are always excluded.",
    },
    exclude_needs_review: {
      type: "boolean",
      description: "When true, excludes Order Items in needs_review status (default false).",
    },
    reimbursement_basis: {
      type: "string",
      enum: [...REIMBURSEMENT_BASES],
      description: "Reimbursement deduction reporting basis for per-item net_base_cents (defaults to 'submitted_and_reimbursed').",
    },
    search: {
      type: "string",
      minLength: 1,
      maxLength: 200,
      description: "Case-insensitive substring search matching Order Item title, merchant name, or notes.",
    },
    limit: {
      type: "integer",
      minimum: 1,
      maximum: 200,
      description: "Maximum number of Order Items to return (1-200, default 50).",
    },
    offset: {
      type: "integer",
      minimum: 0,
      maximum: 100_000,
      description: "Zero-based pagination offset (default 0).",
    },
  },
  additionalProperties: false,
} as const;

export const spendingSummaryInputSchema = {
  type: "object",
  properties: {
    space_id: {
      ...idField,
      description: "Optional target Space identifier; defaults to the User's default Space.",
    },
    date_from: {
      ...calendarDateField,
      description: "Inclusive lower bound on local date (YYYY-MM-DD).",
    },
    date_to: {
      ...calendarDateField,
      description: "Inclusive upper bound on local date (YYYY-MM-DD).",
    },
    category_id: {
      ...idField,
      description: "Filter by Category identifier. Passing a level-1 Category automatically includes all its level-2 child Categories.",
    },
    funding_account_id: {
      ...idField,
      description: "Filter by Funding Account identifier.",
    },
    channel_account_id: {
      ...idField,
      description: "Filter by Payment Channel identifier.",
    },
    payer_user_id: {
      ...idField,
      description: "Filter by payer User identifier.",
    },
    accounting_type: {
      type: "string",
      enum: [...ACCOUNTING_TYPES],
      description: "Optional filter for a specific Order Item Accounting Type.",
    },
    exclude_needs_review: {
      type: "boolean",
      description: "When true, excludes needs_review records from spending totals and breakdowns (default false).",
    },
    reimbursement_basis: {
      type: "string",
      enum: [...REIMBURSEMENT_BASES],
      description: "Reimbursement deduction reporting basis: 'submitted_and_reimbursed' (default) or 'reimbursed_only'.",
    },
  },
  additionalProperties: false,
} as const;

export interface LedgerRefundDetail {
  readonly id: string;
  readonly currency: string;
  readonly amount_cents: number;
  readonly principal_base_cents: number;
  readonly base_amount_cents: number;
  readonly fx_gain_loss_base_cents: number;
  readonly fx_rate_num: number | null;
  readonly fx_rate_den: number | null;
  readonly fx_source: FxSource;
  readonly refunded_on: CalendarDate;
  readonly external_refund_no: string | null;
  readonly note: string | null;
  readonly created_at: string;
}

export interface LedgerItemRecord {
  readonly id: string;
  readonly space_id: string;
  readonly order_id: string;
  readonly payment_id: string;
  readonly title: string;
  readonly merchant_name: string;
  readonly category_id: string;
  readonly category_name: string;
  readonly category_level: 1 | 2;
  readonly parent_category_id: string | null;
  readonly parent_category_name: string | null;
  readonly accounting_type: AccountingType;
  readonly quantity: number;
  readonly paid_on: CalendarDate;
  readonly paid_at: string;
  readonly ordered_on: CalendarDate;
  readonly funding_account_id: string;
  readonly funding_account_name: string;
  readonly funding_subtype: FundingSubtype | null;
  readonly channel_account_id: string | null;
  readonly channel_account_name: string | null;
  readonly payer_user_id: string | null;
  readonly payer_display_name: string | null;
  readonly order_currency: string;
  readonly payment_currency: string;
  readonly base_currency: string;
  readonly gross_order_cents: number;
  readonly allocated_discount_cents: number;
  readonly allocated_shipping_cents: number;
  readonly allocated_order_cents: number;
  readonly allocated_payment_cents: number;
  readonly allocated_base_cents: number;
  readonly refunded_order_cents: number;
  readonly refunded_principal_base_cents: number;
  readonly refunded_base_cents: number;
  readonly refund_fx_gain_loss_base_cents: number;
  readonly reimbursement_deduction_base_cents: number;
  readonly net_base_cents: number;
  readonly allocation_frozen: boolean;
  readonly is_estimated: boolean;
  readonly reconcile_status: QueryReconcileStatus;
  readonly item_reconcile_status: QueryReconcileStatus;
  readonly order_reconcile_status: QueryReconcileStatus;
  readonly payment_reconcile_status: QueryReconcileStatus;
  readonly note: string | null;
  readonly order: {
    readonly id: string;
    readonly merchant_name: string;
    readonly external_order_no: string | null;
    readonly currency: string;
    readonly subtotal_cents: number;
    readonly order_discount_cents: number;
    readonly shipping_cents: number;
    readonly allocated_payment_cents: number;
    readonly allocated_base_cents: number;
    readonly ordered_on: CalendarDate;
    readonly note: string | null;
  };
  readonly payment: {
    readonly id: string;
    readonly external_payment_no: string | null;
    readonly currency: string;
    readonly amount_cents: number;
    readonly base_amount_cents: number;
    readonly fx_rate_num: number | null;
    readonly fx_rate_den: number | null;
    readonly fx_source: FxSource;
    readonly platform_discount_cents: number;
    readonly platform_fee_cents: number;
    readonly paid_on: CalendarDate;
    readonly paid_at: string;
    readonly reconcile_note: string | null;
    readonly version: number;
    readonly order_count: number;
  };
  readonly refunds: readonly LedgerRefundDetail[];
}

export type QueryLedgerResult = {
  readonly space_id: string;
  readonly base_currency: string;
  readonly timezone: string;
  readonly total_count: number;
  readonly limit: number;
  readonly offset: number;
  readonly has_more: boolean;
  readonly items: readonly LedgerItemRecord[];
};

export interface AccountingTypeSummary {
  readonly accounting_type: AccountingType;
  readonly included_in_daily_total: boolean;
  readonly item_count: number;
  readonly allocated_base_cents: number;
  readonly refunded_principal_base_cents: number;
  readonly reimbursement_deduction_base_cents: number;
  readonly net_base_cents: number;
}

export interface CategoryChildSummary {
  readonly category_id: string;
  readonly category_name: string;
  readonly item_count: number;
  readonly net_base_cents: number;
  readonly share_bps: number;
}

export interface CategorySummary {
  readonly category_id: string;
  readonly category_name: string;
  readonly item_count: number;
  readonly net_base_cents: number;
  readonly share_bps: number;
  readonly children: readonly CategoryChildSummary[];
}

export interface FundingAccountSummary {
  readonly funding_account_id: string;
  readonly funding_account_name: string;
  readonly funding_subtype: FundingSubtype | null;
  readonly currency: string;
  readonly item_count: number;
  readonly net_base_cents: number;
  readonly asset_purchase_count: number;
  readonly asset_purchase_net_base_cents: number;
}

export interface PaymentChannelSummary {
  readonly channel_account_id: string | null;
  readonly channel_account_name: string | null;
  readonly item_count: number;
  readonly net_base_cents: number;
  readonly asset_purchase_count: number;
  readonly asset_purchase_net_base_cents: number;
}

export interface PayerSummary {
  readonly payer_user_id: string | null;
  readonly payer_display_name: string | null;
  readonly item_count: number;
  readonly net_base_cents: number;
  readonly asset_purchase_count: number;
  readonly asset_purchase_net_base_cents: number;
}

export interface CreditCardBillingCycleWindow {
  readonly cycle_start_on: CalendarDate;
  readonly cycle_end_on: CalendarDate;
  readonly due_on: CalendarDate | null;
}

export interface CreditCardCycleSummary extends CreditCardBillingCycleWindow {
  readonly account_id: string;
  readonly account_name: string;
  readonly currency: string;
  readonly billing_day: number;
  readonly due_day: number | null;
  readonly item_count: number;
  readonly gross_base_cents: number;
  readonly refunded_principal_base_cents: number;
  readonly net_base_cents: number;
  readonly daily_expense_net_base_cents: number;
  readonly asset_purchase_net_base_cents: number;
  readonly needs_review_count: number;
}

export type SpendingSummaryResult = {
  readonly space_id: string;
  readonly base_currency: string;
  readonly timezone: string;
  readonly as_of_on: CalendarDate;
  readonly filters: {
    readonly date_from: CalendarDate | null;
    readonly date_to: CalendarDate | null;
    readonly category_id: string | null;
    readonly funding_account_id: string | null;
    readonly channel_account_id: string | null;
    readonly payer_user_id: string | null;
    readonly accounting_type: AccountingType | null;
    readonly exclude_needs_review: boolean;
  };
  readonly reimbursement_basis: ReimbursementBasis;
  readonly reimbursement_deduction_base_cents: number;
  readonly daily_expense_gross_base_cents: number;
  readonly daily_expense_refunded_principal_base_cents: number;
  readonly daily_expense_net_base_cents: number;
  readonly daily_item_count: number;
  readonly asset_purchase_net_base_cents: number;
  readonly asset_purchase_count: number;
  readonly total_all_items_net_base_cents: number;
  readonly item_count: number;
  readonly fx_gain_loss_base_cents: number;
  readonly refund_count: number;
  readonly exclude_needs_review: boolean;
  readonly needs_review_included: boolean;
  readonly needs_review_count: number;
  readonly needs_review_net_base_cents: number;
  readonly needs_review_daily_net_base_cents: number;
  readonly by_accounting_type: readonly AccountingTypeSummary[];
  readonly by_category: readonly CategorySummary[];
  readonly by_funding_account: readonly FundingAccountSummary[];
  readonly by_payment_channel: readonly PaymentChannelSummary[];
  readonly by_payer: readonly PayerSummary[];
  readonly credit_card_cycles: readonly CreditCardCycleSummary[];
};

interface QueryItemRow {
  id: string;
  space_id: string;
  order_id: string;
  payment_id: string;
  title: string;
  merchant_name: string;
  category_id: string;
  category_name: string;
  category_level: 1 | 2;
  parent_category_id: string | null;
  parent_category_name: string | null;
  accounting_type: AccountingType;
  quantity: number;
  paid_on: string;
  paid_at: string;
  ordered_on: string;
  funding_account_id: string;
  funding_account_name: string;
  funding_subtype: FundingSubtype | null;
  channel_account_id: string | null;
  channel_account_name: string | null;
  payer_user_id: string | null;
  payer_display_name: string | null;
  order_currency: string;
  payment_currency: string;
  gross_order_cents: number;
  allocated_discount_cents: number;
  allocated_shipping_cents: number;
  allocated_order_cents: number;
  allocated_payment_cents: number;
  allocated_base_cents: number;
  allocation_frozen: number;
  is_estimated: number;
  item_reconcile_status: QueryReconcileStatus;
  order_reconcile_status: QueryReconcileStatus;
  payment_reconcile_status: QueryReconcileStatus;
  note: string | null;
  order_external_order_no: string | null;
  order_subtotal_cents: number;
  order_discount_cents: number;
  order_shipping_cents: number;
  order_allocated_payment_cents: number;
  order_allocated_base_cents: number;
  order_note: string | null;
  payment_external_payment_no: string | null;
  payment_amount_cents: number;
  payment_base_amount_cents: number;
  payment_fx_rate_num: number | null;
  payment_fx_rate_den: number | null;
  payment_fx_source: FxSource;
  payment_platform_discount_cents: number;
  payment_platform_fee_cents: number;
  payment_reconcile_note: string | null;
  payment_version: number;
  payment_order_count: number;
}

interface RefundRow {
  id: string;
  order_item_id: string;
  currency: string;
  amount_cents: number;
  principal_base_cents: number;
  base_amount_cents: number;
  fx_gain_loss_base_cents: number;
  fx_rate_num: number | null;
  fx_rate_den: number | null;
  fx_source: FxSource;
  refunded_on: string;
  external_refund_no: string | null;
  note: string | null;
  created_at: string;
}

interface SummaryItemRow {
  id: string;
  accounting_type: AccountingType;
  allocated_base_cents: number;
  effective_reconcile_status: QueryReconcileStatus;
  category_id: string;
  category_name: string;
  category_level: 1 | 2;
  parent_category_id: string | null;
  parent_category_name: string | null;
  funding_account_id: string;
  funding_account_name: string;
  funding_subtype: FundingSubtype | null;
  funding_account_currency: string;
  channel_account_id: string | null;
  channel_account_name: string | null;
  payer_user_id: string | null;
  payer_display_name: string | null;
  refunded_principal_base_cents: number;
}

interface RefundFxAggregateRow {
  refund_count: number;
  fx_gain_loss_base_cents: number;
}

interface CreditCardAccountRow {
  id: string;
  name: string;
  currency: string;
  billing_day: number;
  due_day: number | null;
}

interface CreditCardCycleItemRow {
  funding_account_id: string;
  paid_on: string;
  accounting_type: AccountingType;
  allocated_base_cents: number;
  refunded_principal_base_cents: number;
  effective_reconcile_status: QueryReconcileStatus;
}

const SQL_IN_CHUNK_SIZE = 80;
const CANONICAL_ACCOUNTING_ORDER: readonly AccountingType[] = [
  "daily_expense",
  "consumable_purchase",
  "reimbursable_advance",
  "asset_purchase",
];

function validateFields(value: unknown, properties: object): Record<string, unknown> {
  if (
    !value ||
    typeof value !== "object" ||
    Array.isArray(value) ||
    Object.keys(value).some((key) => !Object.hasOwn(properties, key))
  ) {
    throw new AuthError(400, "invalid_arguments");
  }
  return value as Record<string, unknown>;
}

function parseOptionalId(value: unknown, errorCode: string): string | null {
  if (value === undefined || value === null || value === "") return null;
  if (typeof value !== "string" || !value.trim() || value.trim().length > 128) {
    throw new AuthError(400, errorCode);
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

function parseOptionalAccountingType(value: unknown): AccountingType | null {
  if (value === undefined || value === null || value === "") return null;
  if (typeof value !== "string" || !(ACCOUNTING_TYPES as readonly string[]).includes(value)) {
    throw new AuthError(400, "invalid_accounting_type");
  }
  return value as AccountingType;
}

function parseOptionalReconcileStatus(value: unknown): QueryReconcileStatus | null {
  if (value === undefined || value === null || value === "") return null;
  if (typeof value !== "string" || !(QUERY_RECONCILE_STATUSES as readonly string[]).includes(value)) {
    throw new AuthError(400, "invalid_reconcile_status");
  }
  return value as QueryReconcileStatus;
}

function parseOptionalReimbursementBasis(value: unknown): ReimbursementBasis {
  if (value === undefined || value === null || value === "") {
    return "submitted_and_reimbursed";
  }
  if (typeof value !== "string" || !(REIMBURSEMENT_BASES as readonly string[]).includes(value)) {
    throw new AuthError(400, "invalid_reimbursement_basis");
  }
  return value as ReimbursementBasis;
}

function parseOptionalBoolean(value: unknown, errorCode: string, defaultValue: boolean): boolean {
  if (value === undefined || value === null) return defaultValue;
  if (typeof value !== "boolean") throw new AuthError(400, errorCode);
  return value;
}

function parseOptionalSearch(value: unknown): string | null {
  if (value === undefined || value === null) return null;
  if (typeof value !== "string") throw new AuthError(400, "invalid_search");
  const trimmed = value.trim();
  if (!trimmed) return null;
  if (trimmed.length > 200) throw new AuthError(400, "invalid_search");
  return trimmed;
}

function parseOptionalInt(
  value: unknown,
  defaultValue: number,
  min: number,
  max: number,
  errorCode: string,
): number {
  if (value === undefined || value === null || value === "") return defaultValue;
  if (typeof value !== "number" || !Number.isSafeInteger(value) || value < min || value > max) {
    throw new AuthError(400, errorCode);
  }
  return value;
}

function escapeLikePattern(value: string): string {
  return value.replace(/[\\%_]/g, (ch) => `\\${ch}`);
}

function parseYmd(date: CalendarDate): { year: number; month: number; day: number } {
  const parts = date.split("-").map(Number);
  return { year: parts[0]!, month: parts[1]!, day: parts[2]! };
}

function formatYmd(year: number, month: number, day: number): CalendarDate {
  return `${String(year).padStart(4, "0")}-${String(month).padStart(2, "0")}-${String(day).padStart(2, "0")}`;
}

function shiftMonth(year: number, month: number, delta: number): { year: number; month: number } {
  const totalMonths = year * 12 + (month - 1) + delta;
  const nextYear = Math.floor(totalMonths / 12);
  const nextMonth = (((totalMonths % 12) + 12) % 12) + 1;
  return { year: nextYear, month: nextMonth };
}

function clampedDate(year: number, month: number, day: number): CalendarDate {
  return formatYmd(year, month, Math.min(day, daysInMonth(year, month)));
}

function addDays(date: CalendarDate, deltaDays: number): CalendarDate {
  const { year, month, day } = parseYmd(date);
  const utc = new Date(Date.UTC(year, month - 1, day + deltaDays));
  return formatYmd(utc.getUTCFullYear(), utc.getUTCMonth() + 1, utc.getUTCDate());
}

/**
 * Computes the active credit card billing cycle `[cycle_start_on, cycle_end_on]`
 * and optional `due_on` for a card configured with `billingDay` (1-31) as of `today`
 * in the Space timezone, applying Gregorian month-end clamping (e.g. 29/30/31 -> Feb 28/29).
 */
export function computeCreditCardBillingCycle(
  today: CalendarDate,
  billingDay: number,
  dueDay: number | null = null,
): CreditCardBillingCycleWindow {
  const { year, month } = parseYmd(today);
  const thisMonthStatement = clampedDate(year, month, billingDay);

  let cycleStartOn: CalendarDate;
  let cycleEndOn: CalendarDate;
  let endYear: number;
  let endMonth: number;

  if (today <= thisMonthStatement) {
    const prev = shiftMonth(year, month, -1);
    const prevStatement = clampedDate(prev.year, prev.month, billingDay);
    cycleStartOn = addDays(prevStatement, 1);
    cycleEndOn = thisMonthStatement;
    endYear = year;
    endMonth = month;
  } else {
    const next = shiftMonth(year, month, 1);
    cycleStartOn = addDays(thisMonthStatement, 1);
    cycleEndOn = clampedDate(next.year, next.month, billingDay);
    endYear = next.year;
    endMonth = next.month;
  }

  let dueOn: CalendarDate | null = null;
  if (dueDay !== null) {
    const sameMonthDue = clampedDate(endYear, endMonth, dueDay);
    if (dueDay > billingDay && sameMonthDue > cycleEndOn) {
      dueOn = sameMonthDue;
    } else {
      const nextAfterEnd = shiftMonth(endYear, endMonth, 1);
      dueOn = clampedDate(nextAfterEnd.year, nextAfterEnd.month, dueDay);
    }
  }

  return {
    cycle_start_on: cycleStartOn,
    cycle_end_on: cycleEndOn,
    due_on: dueOn,
  };
}

function shareBasisPoints(part: bigint, total: bigint): number {
  if (total <= 0n || part <= 0n) return 0;
  return Number(roundHalfUp(part, { num: 10_000n, den: total }));
}

interface FilterConditions {
  readonly dateFrom: CalendarDate | null;
  readonly dateTo: CalendarDate | null;
  readonly categoryId: string | null;
  readonly fundingAccountId: string | null;
  readonly channelAccountId: string | null;
  readonly payerUserId: string | null;
  readonly accountingType: AccountingType | null;
  readonly reconcileStatus: QueryReconcileStatus | null;
  readonly excludeNeedsReview: boolean;
  readonly search: string | null;
}

function buildItemWhereClause(
  spaceId: string,
  filters: FilterConditions,
  options: { readonly includeReconcileFilters: boolean; readonly includeDateFilters: boolean },
): { readonly sql: string; readonly params: unknown[] } {
  const clauses: string[] = [
    "oi.space_id = ?",
    "oi.reconcile_status != 'draft_import'",
    "o.reconcile_status != 'draft_import'",
    "p.reconcile_status != 'draft_import'",
  ];
  const params: unknown[] = [spaceId];

  if (options.includeDateFilters) {
    if (filters.dateFrom !== null) {
      clauses.push("p.paid_on >= ?");
      params.push(filters.dateFrom);
    }
    if (filters.dateTo !== null) {
      clauses.push("p.paid_on <= ?");
      params.push(filters.dateTo);
    }
  }

  if (filters.categoryId !== null) {
    clauses.push("(c.id = ? OR c.parent_id = ?)");
    params.push(filters.categoryId, filters.categoryId);
  }
  if (filters.fundingAccountId !== null) {
    clauses.push("p.funding_account_id = ?");
    params.push(filters.fundingAccountId);
  }
  if (filters.channelAccountId !== null) {
    clauses.push("p.channel_account_id = ?");
    params.push(filters.channelAccountId);
  }
  if (filters.payerUserId !== null) {
    clauses.push("p.payer_user_id = ?");
    params.push(filters.payerUserId);
  }
  if (filters.accountingType !== null) {
    clauses.push("oi.accounting_type = ?");
    params.push(filters.accountingType);
  }

  if (options.includeReconcileFilters) {
    if (filters.reconcileStatus === "needs_review") {
      clauses.push(
        "(oi.reconcile_status = 'needs_review' OR o.reconcile_status = 'needs_review' OR p.reconcile_status = 'needs_review')",
      );
    } else if (filters.reconcileStatus === "reconciled") {
      clauses.push(
        "(oi.reconcile_status = 'reconciled' AND o.reconcile_status = 'reconciled' AND p.reconcile_status = 'reconciled')",
      );
    }
    if (filters.excludeNeedsReview) {
      clauses.push(
        "(oi.reconcile_status = 'reconciled' AND o.reconcile_status = 'reconciled' AND p.reconcile_status = 'reconciled')",
      );
    }
  }

  if (filters.search !== null) {
    const pattern = `%${escapeLikePattern(filters.search)}%`;
    clauses.push(
      `(LOWER(oi.title) LIKE LOWER(?) ESCAPE '\\' OR LOWER(o.merchant_name) LIKE LOWER(?) ESCAPE '\\' OR LOWER(COALESCE(oi.note, '')) LIKE LOWER(?) ESCAPE '\\' OR LOWER(COALESCE(o.note, '')) LIKE LOWER(?) ESCAPE '\\' OR LOWER(COALESCE(p.reconcile_note, '')) LIKE LOWER(?) ESCAPE '\\')`,
    );
    params.push(pattern, pattern, pattern, pattern, pattern);
  }

  return { sql: clauses.join(" AND "), params };
}

async function loadRefundsByOrderItemIds(
  db: D1Database,
  spaceId: string,
  orderItemIds: readonly string[],
): Promise<Map<string, LedgerRefundDetail[]>> {
  const byItem = new Map<string, LedgerRefundDetail[]>();
  if (orderItemIds.length === 0) return byItem;

  for (let start = 0; start < orderItemIds.length; start += SQL_IN_CHUNK_SIZE) {
    const chunk = orderItemIds.slice(start, start + SQL_IN_CHUNK_SIZE);
    const placeholders = chunk.map(() => "?").join(", ");
    const { results } = await db
      .prepare(
        `SELECT id, order_item_id, currency, amount_cents, principal_base_cents,
                base_amount_cents, fx_gain_loss_base_cents, fx_rate_num, fx_rate_den,
                fx_source, refunded_on, external_refund_no, note, created_at
         FROM refunds
         WHERE space_id = ? AND order_item_id IN (${placeholders})
         ORDER BY refunded_on ASC, created_at ASC, id ASC`,
      )
      .bind(spaceId, ...chunk)
      .all<RefundRow>();

    for (const row of results) {
      const list = byItem.get(row.order_item_id) ?? [];
      list.push({
        id: row.id,
        currency: row.currency,
        amount_cents: row.amount_cents,
        principal_base_cents: row.principal_base_cents,
        base_amount_cents: row.base_amount_cents,
        fx_gain_loss_base_cents: row.fx_gain_loss_base_cents,
        fx_rate_num: row.fx_rate_num,
        fx_rate_den: row.fx_rate_den,
        fx_source: row.fx_source,
        refunded_on: row.refunded_on,
        external_refund_no: row.external_refund_no,
        note: row.note,
        created_at: row.created_at,
      });
      byItem.set(row.order_item_id, list);
    }
  }

  return byItem;
}

interface ReimbursementItemAggregateRow {
  order_item_id: string;
  total_reimbursed_base_cents: number;
  submitted_unpaid_claimed_base_cents: number;
}

interface ReimbursementSettledOutRow {
  order_item_id: string;
  total_settled_out_base_cents: number;
}

interface OrderItemReimbursementStats {
  readonly submittedUnpaidClaimedBase: bigint;
  readonly totalReimbursedBase: bigint;
  readonly totalSettledOutBase: bigint;
}

async function loadReimbursementStatsByOrderItemIds(
  db: D1Database,
  spaceId: string,
  orderItemIds: readonly string[],
): Promise<Map<string, OrderItemReimbursementStats>> {
  const byItem = new Map<string, OrderItemReimbursementStats>();
  if (orderItemIds.length === 0) return byItem;
  if (!(await hasReimbursementsTable(db))) return byItem;

  const uniqueIds = [...new Set(orderItemIds)];
  const chunkSize = 40;
  for (let start = 0; start < uniqueIds.length; start += chunkSize) {
    const chunk = uniqueIds.slice(start, start + chunkSize);
    const placeholders = chunk.map(() => "?").join(", ");
    const [reimbRes, settledRes] = await Promise.all([
      db
        .prepare(
          `SELECT
             ri.order_item_id,
             COALESCE(SUM(ri.reimbursed_base_cents), 0) AS total_reimbursed_base_cents,
             COALESCE(
               SUM(CASE WHEN r.status = 'submitted' THEN ri.claimed_base_cents - ri.reimbursed_base_cents ELSE 0 END),
               0
             ) AS submitted_unpaid_claimed_base_cents
           FROM reimbursement_items ri
           JOIN reimbursements r ON r.space_id = ri.space_id AND r.id = ri.reimbursement_id
           WHERE ri.space_id = ? AND ri.order_item_id IN (${placeholders})
           GROUP BY ri.order_item_id`,
        )
        .bind(spaceId, ...chunk)
        .all<ReimbursementItemAggregateRow>(),
      db
        .prepare(
          `SELECT
             ra.order_item_id,
             COALESCE(
               SUM(CASE WHEN ra.adjustment_type = 'cash_return' AND ra.status = 'applied' THEN ra.amount_base_cents ELSE 0 END),
               0
             ) + COALESCE(SUM(roa_sum.applied_base_cents), 0) AS total_settled_out_base_cents
           FROM reimbursement_adjustments ra
           LEFT JOIN (
             SELECT adjustment_id, SUM(applied_base_cents) AS applied_base_cents
             FROM reimbursement_offset_applications
             WHERE space_id = ?
             GROUP BY adjustment_id
           ) roa_sum ON roa_sum.adjustment_id = ra.id
           WHERE ra.space_id = ? AND ra.order_item_id IN (${placeholders})
           GROUP BY ra.order_item_id`,
        )
        .bind(spaceId, spaceId, ...chunk)
        .all<ReimbursementSettledOutRow>(),
    ]);

    const settledMap = new Map(
      settledRes.results.map((row) => [row.order_item_id, BigInt(row.total_settled_out_base_cents)]),
    );
    for (const row of reimbRes.results) {
      byItem.set(row.order_item_id, {
        submittedUnpaidClaimedBase: BigInt(row.submitted_unpaid_claimed_base_cents),
        totalReimbursedBase: BigInt(row.total_reimbursed_base_cents),
        totalSettledOutBase: settledMap.get(row.order_item_id) ?? 0n,
      });
    }
  }

  return byItem;
}

export async function queryLedger(
  ctx: ActorContext,
  input: Record<string, unknown>,
): Promise<QueryLedgerResult> {
  validateFields(input, queryLedgerInputSchema.properties);

  const space = await resolveActiveSpace(ctx.db, ctx.userId, input.space_id);
  const dateFrom = parseOptionalCalendarDate(input.date_from);
  const dateTo = parseOptionalCalendarDate(input.date_to);
  if (dateFrom !== null && dateTo !== null && dateFrom > dateTo) {
    throw new AuthError(400, "invalid_date_range");
  }
  const reimbursementBasis = parseOptionalReimbursementBasis(input.reimbursement_basis);

  const filters: FilterConditions = {
    dateFrom,
    dateTo,
    categoryId: parseOptionalId(input.category_id, "invalid_category_id"),
    fundingAccountId: parseOptionalId(input.funding_account_id, "invalid_funding_account_id"),
    channelAccountId: parseOptionalId(input.channel_account_id, "invalid_channel_account_id"),
    payerUserId: parseOptionalId(input.payer_user_id, "invalid_payer_user_id"),
    accountingType: parseOptionalAccountingType(input.accounting_type),
    reconcileStatus: parseOptionalReconcileStatus(input.reconcile_status),
    excludeNeedsReview: parseOptionalBoolean(
      input.exclude_needs_review,
      "invalid_exclude_needs_review",
      false,
    ),
    search: parseOptionalSearch(input.search),
  };

  const limit = parseOptionalInt(input.limit, 50, 1, 200, "invalid_limit");
  const offset = parseOptionalInt(input.offset, 0, 0, 100_000, "invalid_offset");

  const where = buildItemWhereClause(space.id, filters, {
    includeReconcileFilters: true,
    includeDateFilters: true,
  });

  const [countRow, itemRows] = await Promise.all([
    ctx.db
      .prepare(
        `SELECT COUNT(*) AS total_count
         FROM order_items oi
         JOIN orders o ON o.space_id = oi.space_id AND o.id = oi.order_id
         JOIN payments p ON p.space_id = o.space_id AND p.id = o.payment_id
         JOIN categories c ON c.space_id = oi.space_id AND c.id = oi.category_id
         WHERE ${where.sql}`,
      )
      .bind(...where.params)
      .first<{ total_count: number }>(),
    ctx.db
      .prepare(
        `SELECT
           oi.id,
           oi.space_id,
           oi.order_id,
           o.payment_id,
           oi.title,
           o.merchant_name,
           oi.category_id,
           c.name AS category_name,
           c.level AS category_level,
           c.parent_id AS parent_category_id,
           pc.name AS parent_category_name,
           oi.accounting_type,
           oi.quantity,
           p.paid_on,
           p.paid_at,
           o.ordered_on,
           p.funding_account_id,
           fa.name AS funding_account_name,
           fa.funding_subtype,
           p.channel_account_id,
           ca.name AS channel_account_name,
           p.payer_user_id,
           pu.display_name AS payer_display_name,
           o.currency AS order_currency,
           p.currency AS payment_currency,
           oi.gross_order_cents,
           oi.allocated_discount_cents,
           oi.allocated_shipping_cents,
           oi.allocated_order_cents,
           oi.allocated_payment_cents,
           oi.allocated_base_cents,
           oi.allocation_frozen,
           oi.is_estimated,
           oi.reconcile_status AS item_reconcile_status,
           o.reconcile_status AS order_reconcile_status,
           p.reconcile_status AS payment_reconcile_status,
           oi.note,
           o.external_order_no AS order_external_order_no,
           o.subtotal_cents AS order_subtotal_cents,
           o.order_discount_cents AS order_discount_cents,
           o.shipping_cents AS order_shipping_cents,
           o.allocated_payment_cents AS order_allocated_payment_cents,
           o.allocated_base_cents AS order_allocated_base_cents,
           o.note AS order_note,
           p.external_payment_no AS payment_external_payment_no,
           p.amount_cents AS payment_amount_cents,
           p.base_amount_cents AS payment_base_amount_cents,
           p.fx_rate_num AS payment_fx_rate_num,
           p.fx_rate_den AS payment_fx_rate_den,
           p.fx_source AS payment_fx_source,
           p.platform_discount_cents AS payment_platform_discount_cents,
           p.platform_fee_cents AS payment_platform_fee_cents,
           p.reconcile_note AS payment_reconcile_note,
           p.version AS payment_version,
           (SELECT COUNT(*) FROM orders o2 WHERE o2.space_id = p.space_id AND o2.payment_id = p.id) AS payment_order_count
         FROM order_items oi
         JOIN orders o ON o.space_id = oi.space_id AND o.id = oi.order_id
         JOIN payments p ON p.space_id = o.space_id AND p.id = o.payment_id
         JOIN categories c ON c.space_id = oi.space_id AND c.id = oi.category_id
         LEFT JOIN categories pc ON pc.space_id = c.space_id AND pc.id = c.parent_id
         JOIN accounts fa ON fa.space_id = p.space_id AND fa.id = p.funding_account_id
         LEFT JOIN accounts ca ON ca.space_id = p.space_id AND ca.id = p.channel_account_id
         LEFT JOIN users pu ON pu.id = p.payer_user_id
         WHERE ${where.sql}
         ORDER BY p.paid_on DESC, p.paid_at DESC, o.created_at DESC, oi.id DESC
         LIMIT ? OFFSET ?`,
      )
      .bind(...where.params, limit, offset)
      .all<QueryItemRow>(),
  ]);

  const totalCount = countRow?.total_count ?? 0;
  const pageItemIds = itemRows.results.map((row) => row.id);
  const [refundsByItem, reimbByItem] = await Promise.all([
    loadRefundsByOrderItemIds(ctx.db, space.id, pageItemIds),
    loadReimbursementStatsByOrderItemIds(ctx.db, space.id, pageItemIds),
  ]);

  const items: LedgerItemRecord[] = itemRows.results.map((row) => {
    const refunds = refundsByItem.get(row.id) ?? [];
    let refundedOrder = 0n;
    let refundedPrincipalBase = 0n;
    let refundedBase = 0n;
    let refundFxGainLossBase = 0n;
    for (const refund of refunds) {
      refundedOrder += BigInt(refund.amount_cents);
      refundedPrincipalBase += BigInt(refund.principal_base_cents);
      refundedBase += BigInt(refund.base_amount_cents);
      refundFxGainLossBase += BigInt(refund.fx_gain_loss_base_cents);
    }

    const postRefundBase = BigInt(row.allocated_base_cents) - refundedPrincipalBase;
    const reimbStats = reimbByItem.get(row.id);
    const effectiveReimb = reimbStats
      ? computeEffectiveReimbursementDeduction({
          postRefundBase,
          submittedUnpaidClaimedBase: reimbStats.submittedUnpaidClaimedBase,
          totalReimbursedBase: reimbStats.totalReimbursedBase,
          totalSettledOutBase: reimbStats.totalSettledOutBase,
          basis: reimbursementBasis,
        })
      : 0n;
    const netBase = postRefundBase - effectiveReimb;
    const effectiveReconcileStatus: QueryReconcileStatus =
      row.item_reconcile_status === "needs_review" ||
      row.order_reconcile_status === "needs_review" ||
      row.payment_reconcile_status === "needs_review"
        ? "needs_review"
        : "reconciled";

    return {
      id: row.id,
      space_id: row.space_id,
      order_id: row.order_id,
      payment_id: row.payment_id,
      title: row.title,
      merchant_name: row.merchant_name,
      category_id: row.category_id,
      category_name: row.category_name,
      category_level: row.category_level,
      parent_category_id: row.parent_category_id,
      parent_category_name: row.parent_category_name,
      accounting_type: row.accounting_type,
      quantity: row.quantity,
      paid_on: row.paid_on,
      paid_at: row.paid_at,
      ordered_on: row.ordered_on,
      funding_account_id: row.funding_account_id,
      funding_account_name: row.funding_account_name,
      funding_subtype: row.funding_subtype,
      channel_account_id: row.channel_account_id,
      channel_account_name: row.channel_account_name,
      payer_user_id: row.payer_user_id,
      payer_display_name: row.payer_display_name,
      order_currency: row.order_currency,
      payment_currency: row.payment_currency,
      base_currency: space.base_currency,
      gross_order_cents: row.gross_order_cents,
      allocated_discount_cents: row.allocated_discount_cents,
      allocated_shipping_cents: row.allocated_shipping_cents,
      allocated_order_cents: row.allocated_order_cents,
      allocated_payment_cents: row.allocated_payment_cents,
      allocated_base_cents: row.allocated_base_cents,
      refunded_order_cents: safeMinorUnits(refundedOrder),
      refunded_principal_base_cents: safeMinorUnits(refundedPrincipalBase),
      refunded_base_cents: safeMinorUnits(refundedBase),
      refund_fx_gain_loss_base_cents: safeSignedMinorUnits(refundFxGainLossBase),
      reimbursement_deduction_base_cents: safeMinorUnits(effectiveReimb),
      net_base_cents: safeSignedMinorUnits(netBase),
      allocation_frozen: row.allocation_frozen === 1,
      is_estimated: row.is_estimated === 1,
      reconcile_status: effectiveReconcileStatus,
      item_reconcile_status: row.item_reconcile_status,
      order_reconcile_status: row.order_reconcile_status,
      payment_reconcile_status: row.payment_reconcile_status,
      note: row.note,
      order: {
        id: row.order_id,
        merchant_name: row.merchant_name,
        external_order_no: row.order_external_order_no,
        currency: row.order_currency,
        subtotal_cents: row.order_subtotal_cents,
        order_discount_cents: row.order_discount_cents,
        shipping_cents: row.order_shipping_cents,
        allocated_payment_cents: row.order_allocated_payment_cents,
        allocated_base_cents: row.order_allocated_base_cents,
        ordered_on: row.ordered_on,
        note: row.order_note,
      },
      payment: {
        id: row.payment_id,
        external_payment_no: row.payment_external_payment_no,
        currency: row.payment_currency,
        amount_cents: row.payment_amount_cents,
        base_amount_cents: row.payment_base_amount_cents,
        fx_rate_num: row.payment_fx_rate_num,
        fx_rate_den: row.payment_fx_rate_den,
        fx_source: row.payment_fx_source,
        platform_discount_cents: row.payment_platform_discount_cents,
        platform_fee_cents: row.payment_platform_fee_cents,
        paid_on: row.paid_on,
        paid_at: row.paid_at,
        reconcile_note: row.payment_reconcile_note,
        version: row.payment_version,
        order_count: row.payment_order_count,
      },
      refunds,
    };
  });

  return {
    space_id: space.id,
    base_currency: space.base_currency,
    timezone: space.timezone,
    total_count: totalCount,
    limit,
    offset,
    has_more: offset + items.length < totalCount,
    items,
  };
}

export async function getSpendingSummary(
  ctx: ActorContext,
  input: Record<string, unknown>,
): Promise<SpendingSummaryResult> {
  validateFields(input, spendingSummaryInputSchema.properties);

  const space = await resolveActiveSpace(ctx.db, ctx.userId, input.space_id);
  const dateFrom = parseOptionalCalendarDate(input.date_from);
  const dateTo = parseOptionalCalendarDate(input.date_to);
  if (dateFrom !== null && dateTo !== null && dateFrom > dateTo) {
    throw new AuthError(400, "invalid_date_range");
  }

  const categoryId = parseOptionalId(input.category_id, "invalid_category_id");
  const fundingAccountId = parseOptionalId(input.funding_account_id, "invalid_funding_account_id");
  const channelAccountId = parseOptionalId(input.channel_account_id, "invalid_channel_account_id");
  const payerUserId = parseOptionalId(input.payer_user_id, "invalid_payer_user_id");
  const accountingType = parseOptionalAccountingType(input.accounting_type);
  const excludeNeedsReview = parseOptionalBoolean(
    input.exclude_needs_review,
    "invalid_exclude_needs_review",
    false,
  );
  const reimbursementBasis = parseOptionalReimbursementBasis(input.reimbursement_basis);

  const filters: FilterConditions = {
    dateFrom,
    dateTo,
    categoryId,
    fundingAccountId,
    channelAccountId,
    payerUserId,
    accountingType,
    reconcileStatus: null,
    excludeNeedsReview,
    search: null,
  };

  // Query 1 fetches all matched items (pre-exclude_needs_review) so we always compute
  // exact needs_review counts/amounts alongside the included totals in a single pass.
  const itemWhere = buildItemWhereClause(space.id, filters, {
    includeReconcileFilters: false,
    includeDateFilters: true,
  });

  // Query 2 aggregates refund FX gain/loss for refunds settling within [dateFrom, dateTo].
  const refundWhere = buildItemWhereClause(space.id, filters, {
    includeReconcileFilters: true,
    includeDateFilters: false,
  });
  const refundClauses = [refundWhere.sql];
  const refundParams = [...refundWhere.params];
  if (dateFrom !== null) {
    refundClauses.push("r.refunded_on >= ?");
    refundParams.push(dateFrom);
  }
  if (dateTo !== null) {
    refundClauses.push("r.refunded_on <= ?");
    refundParams.push(dateTo);
  }

  const today = ctx.clock.todayInTimeZone(space.timezone);

  const [itemRows, refundFxRow, creditCardRows] = await Promise.all([
    ctx.db
      .prepare(
        `SELECT
           oi.id,
           oi.accounting_type,
           oi.allocated_base_cents,
           CASE
             WHEN oi.reconcile_status = 'needs_review'
               OR o.reconcile_status = 'needs_review'
               OR p.reconcile_status = 'needs_review'
             THEN 'needs_review'
             ELSE 'reconciled'
           END AS effective_reconcile_status,
           oi.category_id,
           c.name AS category_name,
           c.level AS category_level,
           c.parent_id AS parent_category_id,
           pc.name AS parent_category_name,
           p.funding_account_id,
           fa.name AS funding_account_name,
           fa.funding_subtype,
           fa.currency AS funding_account_currency,
           p.channel_account_id,
           ca.name AS channel_account_name,
           p.payer_user_id,
           pu.display_name AS payer_display_name,
           COALESCE(rf.refunded_principal_base_cents, 0) AS refunded_principal_base_cents
         FROM order_items oi
         JOIN orders o ON o.space_id = oi.space_id AND o.id = oi.order_id
         JOIN payments p ON p.space_id = o.space_id AND p.id = o.payment_id
         JOIN categories c ON c.space_id = oi.space_id AND c.id = oi.category_id
         LEFT JOIN categories pc ON pc.space_id = c.space_id AND pc.id = c.parent_id
         JOIN accounts fa ON fa.space_id = p.space_id AND fa.id = p.funding_account_id
         LEFT JOIN accounts ca ON ca.space_id = p.space_id AND ca.id = p.channel_account_id
         LEFT JOIN users pu ON pu.id = p.payer_user_id
         LEFT JOIN (
           SELECT order_item_id, SUM(principal_base_cents) AS refunded_principal_base_cents
           FROM refunds
           WHERE space_id = ?
           GROUP BY order_item_id
         ) rf ON rf.order_item_id = oi.id
         WHERE ${itemWhere.sql}`,
      )
      .bind(space.id, ...itemWhere.params)
      .all<SummaryItemRow>(),
    ctx.db
      .prepare(
        `SELECT
           COUNT(*) AS refund_count,
           COALESCE(SUM(r.fx_gain_loss_base_cents), 0) AS fx_gain_loss_base_cents
         FROM refunds r
         JOIN order_items oi ON oi.space_id = r.space_id AND oi.id = r.order_item_id
         JOIN orders o ON o.space_id = oi.space_id AND o.id = oi.order_id
         JOIN payments p ON p.space_id = o.space_id AND p.id = o.payment_id
         JOIN categories c ON c.space_id = oi.space_id AND c.id = oi.category_id
         WHERE ${refundClauses.join(" AND ")}`,
      )
      .bind(...refundParams)
      .first<RefundFxAggregateRow>(),
    ctx.db
      .prepare(
        `SELECT id, name, currency, billing_day, due_day
         FROM accounts
         WHERE space_id = ?
           AND account_kind = 'funding_account'
           AND funding_subtype = 'credit_card'
           AND billing_day IS NOT NULL
           AND ((? IS NOT NULL AND id = ?) OR (? IS NULL AND is_archived = 0))
         ORDER BY name ASC, id ASC`,
      )
      .bind(space.id, fundingAccountId, fundingAccountId, fundingAccountId)
      .all<CreditCardAccountRow>(),
  ]);

  const reimbByItem = await loadReimbursementStatsByOrderItemIds(
    ctx.db,
    space.id,
    itemRows.results.map((row) => row.id),
  );

  let dailyGross = 0n;
  let dailyRefundedPrincipal = 0n;
  let dailyNet = 0n;
  let dailyItemCount = 0;
  let totalReimbursementDeduction = 0n;

  let assetNet = 0n;
  let assetCount = 0;
  let includedItemCount = 0;

  let needsReviewCount = 0;
  let needsReviewNet = 0n;
  let needsReviewDailyNet = 0n;

  const accountingBuckets = new Map<
    AccountingType,
    { itemCount: number; allocated: bigint; refundedPrincipal: bigint; reimbursementDeduction: bigint; net: bigint }
  >();
  for (const type of CANONICAL_ACCOUNTING_ORDER) {
    accountingBuckets.set(type, {
      itemCount: 0,
      allocated: 0n,
      refundedPrincipal: 0n,
      reimbursementDeduction: 0n,
      net: 0n,
    });
  }

  // Category breakdown mirrors daily spending unless the caller explicitly filtered for asset_purchase.
  const breakdownForAssetsOnly = accountingType === "asset_purchase";
  const categoryBuckets = new Map<
    string,
    {
      category_id: string;
      category_name: string;
      itemCount: number;
      net: bigint;
      children: Map<string, { category_id: string; category_name: string; itemCount: number; net: bigint }>;
    }
  >();

  const fundingBuckets = new Map<
    string,
    {
      funding_account_id: string;
      funding_account_name: string;
      funding_subtype: FundingSubtype | null;
      currency: string;
      itemCount: number;
      net: bigint;
      assetCount: number;
      assetNet: bigint;
    }
  >();

  const channelBuckets = new Map<
    string,
    {
      channel_account_id: string | null;
      channel_account_name: string | null;
      itemCount: number;
      net: bigint;
      assetCount: number;
      assetNet: bigint;
    }
  >();

  const payerBuckets = new Map<
    string,
    {
      payer_user_id: string | null;
      payer_display_name: string | null;
      itemCount: number;
      net: bigint;
      assetCount: number;
      assetNet: bigint;
    }
  >();

  for (const row of itemRows.results) {
    const allocated = BigInt(row.allocated_base_cents);
    const refundedPrincipal = BigInt(row.refunded_principal_base_cents);
    const postRefundBase = allocated - refundedPrincipal;
    const reimbStats = reimbByItem.get(row.id);
    const effectiveReimb = reimbStats
      ? computeEffectiveReimbursementDeduction({
          postRefundBase,
          submittedUnpaidClaimedBase: reimbStats.submittedUnpaidClaimedBase,
          totalReimbursedBase: reimbStats.totalReimbursedBase,
          totalSettledOutBase: reimbStats.totalSettledOutBase,
          basis: reimbursementBasis,
        })
      : 0n;
    const net = postRefundBase - effectiveReimb;
    const isAsset = row.accounting_type === "asset_purchase";
    const isNeedsReview = row.effective_reconcile_status === "needs_review";

    if (isNeedsReview) {
      needsReviewCount += 1;
      needsReviewNet += net;
      if (!isAsset) {
        needsReviewDailyNet += net;
      }
      if (excludeNeedsReview) {
        continue;
      }
    }

    includedItemCount += 1;
    totalReimbursementDeduction += effectiveReimb;
    const accBucket = accountingBuckets.get(row.accounting_type)!;
    accBucket.itemCount += 1;
    accBucket.allocated += allocated;
    accBucket.refundedPrincipal += refundedPrincipal;
    accBucket.reimbursementDeduction += effectiveReimb;
    accBucket.net += net;

    if (isAsset) {
      assetCount += 1;
      assetNet += net;
    } else {
      dailyItemCount += 1;
      dailyGross += allocated;
      dailyRefundedPrincipal += refundedPrincipal;
      dailyNet += net;
    }

    const includeInBreakdown = breakdownForAssetsOnly ? isAsset : !isAsset;
    if (includeInBreakdown) {
      const rootId = row.category_level === 2 && row.parent_category_id ? row.parent_category_id : row.category_id;
      const rootName =
        row.category_level === 2 && row.parent_category_name ? row.parent_category_name : row.category_name;
      let catBucket = categoryBuckets.get(rootId);
      if (!catBucket) {
        catBucket = {
          category_id: rootId,
          category_name: rootName,
          itemCount: 0,
          net: 0n,
          children: new Map(),
        };
        categoryBuckets.set(rootId, catBucket);
      }
      catBucket.itemCount += 1;
      catBucket.net += net;

      if (row.category_level === 2 && row.parent_category_id) {
        let child = catBucket.children.get(row.category_id);
        if (!child) {
          child = {
            category_id: row.category_id,
            category_name: row.category_name,
            itemCount: 0,
            net: 0n,
          };
          catBucket.children.set(row.category_id, child);
        }
        child.itemCount += 1;
        child.net += net;
      }
    }

    let fBucket = fundingBuckets.get(row.funding_account_id);
    if (!fBucket) {
      fBucket = {
        funding_account_id: row.funding_account_id,
        funding_account_name: row.funding_account_name,
        funding_subtype: row.funding_subtype,
        currency: row.funding_account_currency,
        itemCount: 0,
        net: 0n,
        assetCount: 0,
        assetNet: 0n,
      };
      fundingBuckets.set(row.funding_account_id, fBucket);
    }
    if (isAsset) {
      fBucket.assetCount += 1;
      fBucket.assetNet += net;
    } else {
      fBucket.itemCount += 1;
      fBucket.net += net;
    }

    const chKey = row.channel_account_id ?? "__direct__";
    let chBucket = channelBuckets.get(chKey);
    if (!chBucket) {
      chBucket = {
        channel_account_id: row.channel_account_id,
        channel_account_name: row.channel_account_name,
        itemCount: 0,
        net: 0n,
        assetCount: 0,
        assetNet: 0n,
      };
      channelBuckets.set(chKey, chBucket);
    }
    if (isAsset) {
      chBucket.assetCount += 1;
      chBucket.assetNet += net;
    } else {
      chBucket.itemCount += 1;
      chBucket.net += net;
    }

    const payerKey = row.payer_user_id ?? "__unknown__";
    let pBucket = payerBuckets.get(payerKey);
    if (!pBucket) {
      pBucket = {
        payer_user_id: row.payer_user_id,
        payer_display_name: row.payer_display_name,
        itemCount: 0,
        net: 0n,
        assetCount: 0,
        assetNet: 0n,
      };
      payerBuckets.set(payerKey, pBucket);
    }
    if (isAsset) {
      pBucket.assetCount += 1;
      pBucket.assetNet += net;
    } else {
      pBucket.itemCount += 1;
      pBucket.net += net;
    }
  }

  const breakdownTotal = breakdownForAssetsOnly ? assetNet : dailyNet;

  const byAccountingType: AccountingTypeSummary[] = CANONICAL_ACCOUNTING_ORDER.map((type) => {
    const bucket = accountingBuckets.get(type)!;
    return {
      accounting_type: type,
      included_in_daily_total: type !== "asset_purchase",
      item_count: bucket.itemCount,
      allocated_base_cents: safeMinorUnits(bucket.allocated),
      refunded_principal_base_cents: safeMinorUnits(bucket.refundedPrincipal),
      reimbursement_deduction_base_cents: safeMinorUnits(bucket.reimbursementDeduction),
      net_base_cents: safeSignedMinorUnits(bucket.net),
    };
  });

  const byCategory: CategorySummary[] = [...categoryBuckets.values()]
    .sort((a, b) => {
      if (a.net !== b.net) return a.net > b.net ? -1 : 1;
      return a.category_name.localeCompare(b.category_name, "zh-CN") || a.category_id.localeCompare(b.category_id);
    })
    .map((bucket) => ({
      category_id: bucket.category_id,
      category_name: bucket.category_name,
      item_count: bucket.itemCount,
      net_base_cents: safeSignedMinorUnits(bucket.net),
      share_bps: shareBasisPoints(bucket.net, breakdownTotal),
      children: [...bucket.children.values()]
        .sort((a, b) => {
          if (a.net !== b.net) return a.net > b.net ? -1 : 1;
          return a.category_name.localeCompare(b.category_name, "zh-CN") || a.category_id.localeCompare(b.category_id);
        })
        .map((child) => ({
          category_id: child.category_id,
          category_name: child.category_name,
          item_count: child.itemCount,
          net_base_cents: safeSignedMinorUnits(child.net),
          share_bps: shareBasisPoints(child.net, breakdownTotal),
        })),
    }));

  const byFundingAccount: FundingAccountSummary[] = [...fundingBuckets.values()]
    .sort((a, b) => {
      if (a.net !== b.net) return a.net > b.net ? -1 : 1;
      if (a.assetNet !== b.assetNet) return a.assetNet > b.assetNet ? -1 : 1;
      return a.funding_account_name.localeCompare(b.funding_account_name, "zh-CN");
    })
    .map((bucket) => ({
      funding_account_id: bucket.funding_account_id,
      funding_account_name: bucket.funding_account_name,
      funding_subtype: bucket.funding_subtype,
      currency: bucket.currency,
      item_count: bucket.itemCount,
      net_base_cents: safeSignedMinorUnits(bucket.net),
      asset_purchase_count: bucket.assetCount,
      asset_purchase_net_base_cents: safeSignedMinorUnits(bucket.assetNet),
    }));

  const byPaymentChannel: PaymentChannelSummary[] = [...channelBuckets.values()]
    .sort((a, b) => {
      if (a.net !== b.net) return a.net > b.net ? -1 : 1;
      if (a.assetNet !== b.assetNet) return a.assetNet > b.assetNet ? -1 : 1;
      return (a.channel_account_name ?? "").localeCompare(b.channel_account_name ?? "", "zh-CN");
    })
    .map((bucket) => ({
      channel_account_id: bucket.channel_account_id,
      channel_account_name: bucket.channel_account_name,
      item_count: bucket.itemCount,
      net_base_cents: safeSignedMinorUnits(bucket.net),
      asset_purchase_count: bucket.assetCount,
      asset_purchase_net_base_cents: safeSignedMinorUnits(bucket.assetNet),
    }));

  const byPayer: PayerSummary[] = [...payerBuckets.values()]
    .sort((a, b) => {
      if (a.net !== b.net) return a.net > b.net ? -1 : 1;
      if (a.assetNet !== b.assetNet) return a.assetNet > b.assetNet ? -1 : 1;
      return (a.payer_display_name ?? "").localeCompare(b.payer_display_name ?? "", "zh-CN");
    })
    .map((bucket) => ({
      payer_user_id: bucket.payer_user_id,
      payer_display_name: bucket.payer_display_name,
      item_count: bucket.itemCount,
      net_base_cents: safeSignedMinorUnits(bucket.net),
      asset_purchase_count: bucket.assetCount,
      asset_purchase_net_base_cents: safeSignedMinorUnits(bucket.assetNet),
    }));

  const creditCardCycles = await computeCreditCardCycles(
    ctx.db,
    space.id,
    today,
    creditCardRows.results,
    excludeNeedsReview,
  );

  return {
    space_id: space.id,
    base_currency: space.base_currency,
    timezone: space.timezone,
    as_of_on: today,
    filters: {
      date_from: dateFrom,
      date_to: dateTo,
      category_id: categoryId,
      funding_account_id: fundingAccountId,
      channel_account_id: channelAccountId,
      payer_user_id: payerUserId,
      accounting_type: accountingType,
      exclude_needs_review: excludeNeedsReview,
    },
    reimbursement_basis: reimbursementBasis,
    reimbursement_deduction_base_cents: safeMinorUnits(totalReimbursementDeduction),
    daily_expense_gross_base_cents: safeMinorUnits(dailyGross),
    daily_expense_refunded_principal_base_cents: safeMinorUnits(dailyRefundedPrincipal),
    daily_expense_net_base_cents: safeSignedMinorUnits(dailyNet),
    daily_item_count: dailyItemCount,
    asset_purchase_net_base_cents: safeSignedMinorUnits(assetNet),
    asset_purchase_count: assetCount,
    total_all_items_net_base_cents: safeSignedMinorUnits(dailyNet + assetNet),
    item_count: includedItemCount,
    fx_gain_loss_base_cents: safeSignedMinorUnits(BigInt(refundFxRow?.fx_gain_loss_base_cents ?? 0)),
    refund_count: refundFxRow?.refund_count ?? 0,
    exclude_needs_review: excludeNeedsReview,
    needs_review_included: !excludeNeedsReview,
    needs_review_count: needsReviewCount,
    needs_review_net_base_cents: safeSignedMinorUnits(needsReviewNet),
    needs_review_daily_net_base_cents: safeSignedMinorUnits(needsReviewDailyNet),
    by_accounting_type: byAccountingType,
    by_category: byCategory,
    by_funding_account: byFundingAccount,
    by_payment_channel: byPaymentChannel,
    by_payer: byPayer,
    credit_card_cycles: creditCardCycles,
  };
}

async function computeCreditCardCycles(
  db: D1Database,
  spaceId: string,
  today: CalendarDate,
  cards: readonly CreditCardAccountRow[],
  excludeNeedsReview: boolean,
): Promise<CreditCardCycleSummary[]> {
  if (cards.length === 0) return [];

  const cardWindows = cards.map((card) => ({
    card,
    window: computeCreditCardBillingCycle(today, card.billing_day, card.due_day),
  }));

  let minStart = cardWindows[0]!.window.cycle_start_on;
  let maxEnd = cardWindows[0]!.window.cycle_end_on;
  for (const entry of cardWindows) {
    if (entry.window.cycle_start_on < minStart) minStart = entry.window.cycle_start_on;
    if (entry.window.cycle_end_on > maxEnd) maxEnd = entry.window.cycle_end_on;
  }

  const cardIds = cards.map((card) => card.id);
  const allRows: CreditCardCycleItemRow[] = [];

  for (let start = 0; start < cardIds.length; start += SQL_IN_CHUNK_SIZE) {
    const chunk = cardIds.slice(start, start + SQL_IN_CHUNK_SIZE);
    const placeholders = chunk.map(() => "?").join(", ");
    const { results } = await db
      .prepare(
        `SELECT
           p.funding_account_id,
           p.paid_on,
           oi.accounting_type,
           oi.allocated_base_cents,
           COALESCE(rf.refunded_principal_base_cents, 0) AS refunded_principal_base_cents,
           CASE
             WHEN oi.reconcile_status = 'needs_review'
               OR o.reconcile_status = 'needs_review'
               OR p.reconcile_status = 'needs_review'
             THEN 'needs_review'
             ELSE 'reconciled'
           END AS effective_reconcile_status
         FROM order_items oi
         JOIN orders o ON o.space_id = oi.space_id AND o.id = oi.order_id
         JOIN payments p ON p.space_id = o.space_id AND p.id = o.payment_id
         LEFT JOIN (
           SELECT order_item_id, SUM(principal_base_cents) AS refunded_principal_base_cents
           FROM refunds
           WHERE space_id = ?
           GROUP BY order_item_id
         ) rf ON rf.order_item_id = oi.id
         WHERE oi.space_id = ?
           AND oi.reconcile_status != 'draft_import'
           AND o.reconcile_status != 'draft_import'
           AND p.reconcile_status != 'draft_import'
           AND p.funding_account_id IN (${placeholders})
           AND p.paid_on >= ?
           AND p.paid_on <= ?`,
      )
      .bind(spaceId, spaceId, ...chunk, minStart, maxEnd)
      .all<CreditCardCycleItemRow>();
    allRows.push(...results);
  }

  return cardWindows.map(({ card, window }) => {
    let itemCount = 0;
    let gross = 0n;
    let refundedPrincipal = 0n;
    let dailyNet = 0n;
    let assetNet = 0n;
    let needsReviewCount = 0;

    for (const row of allRows) {
      if (
        row.funding_account_id !== card.id ||
        row.paid_on < window.cycle_start_on ||
        row.paid_on > window.cycle_end_on
      ) {
        continue;
      }
      const isNeedsReview = row.effective_reconcile_status === "needs_review";
      if (isNeedsReview) {
        needsReviewCount += 1;
        if (excludeNeedsReview) continue;
      }
      const allocated = BigInt(row.allocated_base_cents);
      const refunded = BigInt(row.refunded_principal_base_cents);
      const net = allocated - refunded;
      itemCount += 1;
      gross += allocated;
      refundedPrincipal += refunded;
      if (row.accounting_type === "asset_purchase") {
        assetNet += net;
      } else {
        dailyNet += net;
      }
    }

    return {
      account_id: card.id,
      account_name: card.name,
      currency: card.currency,
      billing_day: card.billing_day,
      due_day: card.due_day,
      cycle_start_on: window.cycle_start_on,
      cycle_end_on: window.cycle_end_on,
      due_on: window.due_on,
      item_count: itemCount,
      gross_base_cents: safeMinorUnits(gross),
      refunded_principal_base_cents: safeMinorUnits(refundedPrincipal),
      net_base_cents: safeSignedMinorUnits(gross - refundedPrincipal),
      daily_expense_net_base_cents: safeSignedMinorUnits(dailyNet),
      asset_purchase_net_base_cents: safeSignedMinorUnits(assetNet),
      needs_review_count: needsReviewCount,
    };
  });
}
