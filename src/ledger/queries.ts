import { hasImportReconcileSchema, listSourceRecords } from "./import-batches";
import { DETAIL_STATUSES, SETTLEMENT_ROLES, hasBillModel, readEnum } from "./bill-model";
import { INCOME_SELECT, INCOME_TYPES, incomeWhere, type IncomeRow } from "./incomes";
import { loadPaymentLegs, type PaymentLeg } from "./payment-legs";
import { ORPHAN_REFUND_SELECT } from "./refunds";
import { AuthError } from "../auth/identity";
import {
  daysInMonth,
  isValidCalendarDate,
  type CalendarDate,
} from "../platform/clock";
import {
  resolveActiveSpace,
  type ActorContext,
  type ActiveSpace,
  type FundingSubtype,
} from "./dictionaries";
import { allocateMinorUnits, roundHalfUp, safeMinorUnits, safeSignedMinorUnits } from "./purchase-amounts";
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

const RECORD_TYPES = ["expenses", "incomes", "orphan_refunds", "source_records"] as const;
const BILL_FILTER_PROPERTIES = {
  settlement_role: { type: "string", enum: SETTLEMENT_ROLES },
  detail_status: { type: "string", enum: DETAIL_STATUSES },
  beneficiary_id: { type: "string" },
} as const;
const BILL_ITEM_COLUMNS = `p.settlement_role, p.detail_status, p.promo_unsplit,
  COALESCE(oi.beneficiary_id, p.beneficiary_id) AS beneficiary_id`;
type SettlementRole = (typeof SETTLEMENT_ROLES)[number];
type DetailStatus = (typeof DETAIL_STATUSES)[number];

export const queryLedgerInputSchema = {
  type: "object",
  properties: {
    ...BILL_FILTER_PROPERTIES,
    space_id: { type: "string" },
    date_from: { type: "string" },
    date_to: { type: "string" },
    category_id: { type: "string" },
    funding_account_id: { type: "string" },
    channel_account_id: { type: "string" },
    payer_user_id: { type: "string" },
    accounting_type: { type: "string", enum: [...ACCOUNTING_TYPES] },
    reconcile_status: { type: "string", enum: [...QUERY_RECONCILE_STATUSES] },
    exclude_needs_review: { type: "boolean" },
    reimbursement_basis: { type: "string", enum: [...REIMBURSEMENT_BASES] },
    record_type: { type: "string", enum: RECORD_TYPES },
    search: { type: "string" },
    limit: { type: "integer" },
    offset: { type: "integer" },
  },
  additionalProperties: false,
} as const;

export const spendingSummaryInputSchema = {
  type: "object",
  properties: {
    ...BILL_FILTER_PROPERTIES,
    space_id: { type: "string" },
    date_from: { type: "string" },
    date_to: { type: "string" },
    category_id: { type: "string" },
    funding_account_id: { type: "string" },
    channel_account_id: { type: "string" },
    payer_user_id: { type: "string" },
    accounting_type: { type: "string", enum: [...ACCOUNTING_TYPES] },
    exclude_needs_review: { type: "boolean" },
    reimbursement_basis: { type: "string", enum: [...REIMBURSEMENT_BASES] },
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
  readonly settlement_role?: SettlementRole;
  readonly detail_status?: DetailStatus;
  readonly promo_unsplit?: boolean;
  readonly beneficiary_id?: string | null;
  readonly payment_legs?: readonly PaymentLeg[];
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
  readonly funding_account_id: string | null;
  readonly funding_account_name: string | null;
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
  readonly record_type?: (typeof RECORD_TYPES)[number];
  readonly incomes?: readonly IncomeRow[];
  readonly source_records?: readonly Record<string, unknown>[];
  readonly orphan_refunds?: readonly Record<string, unknown>[];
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
    readonly settlement_role?: SettlementRole | null;
    readonly detail_status?: DetailStatus | null;
    readonly beneficiary_id?: string | null;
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
  readonly item_level_net_expense_base_cents: number;
  readonly total_net_expense_base_cents: number;
  readonly unmatched_refunds_base_cents: number;
  readonly total_income_base_cents: number;
  readonly real_income_base_cents: number;
  readonly investment_income_base_cents: number;
  readonly shared_recovery_base_cents: number;
  readonly asset_sale_proceeds_base_cents: number;
  readonly operating_income_base_cents: number;
  readonly income_needs_review_count: number;
  readonly income_needs_review_base_cents: number;
  readonly income_by_category: readonly IncomeCategorySummary[];
  readonly net_balance_base_cents: number;
  readonly by_settlement_role: readonly (ExpenseGroup & { settlement_role: SettlementRole })[];
  readonly by_beneficiary: readonly (ExpenseGroup & { beneficiary_id: string | null })[];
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

type IncomeCategorySummary = {
  category_id: string; category_name: string; income_base_cents: number; income_count: number; share_bps: number;
  children?: readonly IncomeCategorySummary[];
};
type ExpenseGroup = { item_count: number; net_base_cents: number };
type BillItemFields = {
  settlement_role: SettlementRole;
  detail_status: DetailStatus;
  promo_unsplit: number;
  beneficiary_id: string | null;
};
interface QueryItemRow extends BillItemFields {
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
  funding_account_id: string | null;
  funding_account_name: string | null;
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

interface SummaryItemRow extends BillItemFields {
  payment_id: string;
  id: string;
  accounting_type: AccountingType;
  allocated_base_cents: number;
  effective_reconcile_status: QueryReconcileStatus;
  category_id: string;
  category_name: string;
  category_level: 1 | 2;
  parent_category_id: string | null;
  parent_category_name: string | null;
  funding_account_id: string | null;
  funding_account_name: string | null;
  funding_subtype: FundingSubtype | null;
  funding_account_currency: string | null;
  channel_account_id: string | null;
  channel_account_name: string | null;
  payer_user_id: string | null;
  payer_display_name: string | null;
  refunded_principal_base_cents: number;
}

interface RefundFxAggregateRow {
  refund_count: number;
  fx_gain_loss_base_cents: string;
}

interface CreditCardAccountRow {
  id: string;
  name: string;
  currency: string;
  billing_day: number;
  due_day: number | null;
}

interface CreditCardCycleItemRow {
  item_id: string;
  funding_account_id: string | null;
  payment_id: string;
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
  readonly settlementRole: SettlementRole | null;
  readonly detailStatus: DetailStatus | null;
  readonly beneficiaryId: string | null;
  readonly m1: boolean;
}

function parseBillFilters(input: Record<string, unknown>, m1: boolean) {
  return {
    m1,
    settlementRole: input.settlement_role == null ? null : readEnum(input.settlement_role, SETTLEMENT_ROLES, "settlement_role"),
    detailStatus: input.detail_status == null ? null : readEnum(input.detail_status, DETAIL_STATUSES, "detail_status"),
    beneficiaryId: parseOptionalId(input.beneficiary_id, "invalid_beneficiary_id"),
  };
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
    clauses.push(filters.m1 ? `(p.funding_account_id = ? OR EXISTS (
      SELECT 1 FROM payment_legs pl WHERE pl.space_id = p.space_id AND pl.payment_id = p.id
      AND pl.leg_type = 'funding_account' AND pl.funding_account_id = ?))` : "p.funding_account_id = ?");
    params.push(filters.fundingAccountId, ...(filters.m1 ? [filters.fundingAccountId] : []));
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

  if (filters.settlementRole !== null) {
    clauses.push(filters.m1 ? "p.settlement_role = ?" : "'self' = ?");
    params.push(filters.settlementRole);
  }
  if (filters.detailStatus !== null) {
    clauses.push(filters.m1 ? "p.detail_status = ?" : "'detailed' = ?");
    params.push(filters.detailStatus);
  }
  if (filters.beneficiaryId !== null) {
    clauses.push(filters.m1 ? "COALESCE(oi.beneficiary_id, p.beneficiary_id) = ?" : "NULL = ?");
    params.push(filters.beneficiaryId);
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
  m1: boolean,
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
           ${m1 ? "AND reconcile_status != 'draft_import'" : ""}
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

function orphanRefundWhere(spaceId: string, filters: FilterConditions) {
  const terms = ["r.space_id = ?", "r.match_status != 'matched'", "r.reconcile_status != 'draft_import'"];
  const params: unknown[] = [spaceId];
  if (filters.categoryId || filters.accountingType || filters.beneficiaryId ||
    filters.settlementRole || filters.detailStatus || filters.payerUserId) terms.push("0");
  if (filters.dateFrom) { terms.push("r.refunded_on >= ?"); params.push(filters.dateFrom); }
  if (filters.dateTo) { terms.push("r.refunded_on <= ?"); params.push(filters.dateTo); }
  if (filters.fundingAccountId) { terms.push("r.destination_account_id = ?"); params.push(filters.fundingAccountId); }
  if (filters.channelAccountId) { terms.push("r.channel_account_id = ?"); params.push(filters.channelAccountId); }
  if (filters.excludeNeedsReview) terms.push("r.reconcile_status = 'reconciled'");
  return { sql: terms.join(" AND "), params };
}

function incomeSummaryWhere(space: ActiveSpace, filters: FilterConditions) {
  if (filters.accountingType || filters.settlementRole || filters.detailStatus) {
    return { sql: "0", bindings: [] };
  }
  return incomeWhere(space, {
    from_on: filters.dateFrom ?? undefined, to_on: filters.dateTo ?? undefined,
    beneficiary_id: filters.beneficiaryId, category_id: filters.categoryId,
    destination_account_id: filters.fundingAccountId, channel_account_id: filters.channelAccountId,
    recipient_user_id: filters.payerUserId,
  });
}

async function queryReceipts(
  db: D1Database, space: ActiveSpace, filters: FilterConditions, type: "incomes" | "orphan_refunds", limit: number, offset: number,
): Promise<QueryLedgerResult> {
  const income = type === "incomes";
  const base = { space_id: space.id, base_currency: space.base_currency, timezone: space.timezone,
    limit, offset, items: [], record_type: type };
  if (!filters.m1) return { ...base, [type]: [], total_count: 0, has_more: false };
  const alias = income ? "i" : "r";
  const day = income ? "received_on" : "refunded_on";
  const incomeFilter = incomeSummaryWhere(space, filters);
  const where = income ? { sql: incomeFilter.sql, params: incomeFilter.bindings } : orphanRefundWhere(space.id, filters);
  const clauses = [where.sql];
  if (filters.excludeNeedsReview || filters.reconcileStatus === "reconciled") clauses.push(`${alias}.reconcile_status = 'reconciled'`);
  if (filters.reconcileStatus === "needs_review") clauses.push(`${alias}.reconcile_status = 'needs_review'`);
  if (filters.search) {
    clauses.push(income ? "(instr(lower(i.title), lower(?)) > 0 OR instr(lower(i.counterparty_name), lower(?)) > 0)"
      : "(instr(lower(r.external_refund_no), lower(?)) > 0 OR instr(lower(r.counterparty_name), lower(?)) > 0)");
    where.params.push(filters.search, filters.search);
  }
  const sql = `${income ? INCOME_SELECT : ORPHAN_REFUND_SELECT} WHERE ${clauses.join(" AND ")}`;
  const [page, count] = await Promise.all([
    db.prepare(`${sql} ORDER BY ${alias}.${day} DESC, ${alias}.id DESC LIMIT ? OFFSET ?`)
      .bind(...where.params, limit, offset).all(),
    db.prepare(`SELECT COUNT(*) AS count FROM (${sql})`).bind(...where.params).first<number>("count"),
  ]);
  return { ...base, [type]: page.results, total_count: count ?? 0, has_more: offset + page.results.length < (count ?? 0) };
}

function fundingShare(value: bigint, legs: readonly PaymentLeg[], accountId: string): bigint {
  const funding = legs.filter((leg) => leg.leg_type === "funding_account");
  const ids = funding.map((leg) => leg.funding_account_id!);
  const index = ids.indexOf(accountId);
  if (index < 0) return 0n;
  const weights = funding.map((leg) => BigInt(leg.base_amount_cents ?? 0));
  const basis = weights.some((weight) => weight > 0n) ? weights : funding.map((leg) => BigInt(leg.amount_cents));
  const shares = allocateMinorUnits(value < 0n ? -value : value, basis, ids);
  return value < 0n ? -shares[index]! : shares[index]!;
}

async function receiptSummary(db: D1Database, space: ActiveSpace, filters: FilterConditions) {
  const totals = new Map(INCOME_TYPES.map((type) => [type, 0n]));
  let needsReviewCount = 0;
  let needsReview = 0n;
  let total = 0n;
  let orphanRefunds = 0n;
  type Bucket = { category_id: string; category_name: string; cents: bigint; count: number; children: Map<string, Bucket> };
  const breakdown = new Map<string, Bucket>();
  const add = (buckets: Map<string, Bucket>, id: string, name: string, amount: bigint) => {
    const bucket = buckets.get(id) ?? { category_id: id, category_name: name, cents: 0n, count: 0, children: new Map() };
    bucket.cents += amount;
    bucket.count++;
    buckets.set(id, bucket);
    return bucket;
  };
  if (filters.m1) {
    const incomeFilter = incomeSummaryWhere(space, filters);
    const orphanFilter = orphanRefundWhere(space.id, filters);
    const [incomes, refunds] = await Promise.all([
      db.prepare(`${INCOME_SELECT} WHERE ${incomeFilter.sql}`).bind(...incomeFilter.bindings).all<IncomeRow>(),
      db.prepare(`SELECT CAST(COALESCE(SUM(r.base_amount_cents), 0) AS TEXT) AS total
        FROM refunds r WHERE ${orphanFilter.sql}`).bind(...orphanFilter.params).first<string>("total"),
    ]);
    orphanRefunds = BigInt(refunds ?? 0);
    for (const row of incomes.results) {
      const amount = BigInt(row.base_amount_cents);
      if (row.reconcile_status === "needs_review") {
        needsReviewCount++;
        needsReview += amount;
        if (filters.excludeNeedsReview) continue;
      }
      totals.set(row.income_type, totals.get(row.income_type)! + amount);
      total += amount;
      const parent = add(breakdown, row.parent_category_id ?? row.category_id,
        row.parent_category_name ?? row.category_name, amount);
      if (row.parent_category_id) add(parent.children, row.category_id, row.category_name, amount);
    }
  }
  const render = (buckets: Map<string, Bucket>): IncomeCategorySummary[] => [...buckets.values()]
    .sort((a, b) => a.cents === b.cents ? a.category_id.localeCompare(b.category_id) : a.cents > b.cents ? -1 : 1)
    .map(({ category_id, category_name, cents, count, children }) => ({
      category_id, category_name, income_base_cents: safeMinorUnits(cents), income_count: count,
      share_bps: shareBasisPoints(cents, total), ...(children.size ? { children: render(children) } : {}),
    }));
  return {
    unmatched_refunds_base_cents: safeMinorUnits(orphanRefunds),
    total_income_base_cents: safeMinorUnits(total),
    real_income_base_cents: safeMinorUnits(totals.get("real_income")!),
    investment_income_base_cents: safeMinorUnits(totals.get("investment_income")!),
    shared_recovery_base_cents: safeMinorUnits(totals.get("shared_recovery")!),
    asset_sale_proceeds_base_cents: safeMinorUnits(totals.get("asset_sale_proceeds")!),
    operating_income_base_cents: safeMinorUnits(totals.get("real_income")! + totals.get("investment_income")!),
    income_by_category: render(breakdown),
    income_needs_review_count: needsReviewCount,
    income_needs_review_base_cents: safeMinorUnits(needsReview),
  };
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
  if (input.record_type === "source_records") {
    if (!await hasImportReconcileSchema(ctx.db)) throw new AuthError(404, "import_schema_unavailable");
    const listed = await listSourceRecords(ctx, space, input);
    return { ...listed, base_currency: space.base_currency, timezone: space.timezone, items: [],
      record_type: "source_records", has_more: listed.offset + listed.source_records.length < listed.total_count };
  }
  const reimbursementBasis = parseOptionalReimbursementBasis(input.reimbursement_basis);

  const m1 = await hasBillModel(ctx.db);
  const filters: FilterConditions = {
    ...parseBillFilters(input, m1),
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

  const recordType = input.record_type === undefined ? "expenses" : readEnum(input.record_type, RECORD_TYPES, "record_type");
  if (recordType === "incomes" || recordType === "orphan_refunds") return queryReceipts(ctx.db, space, filters, recordType, limit, offset);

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
           ${m1 ? BILL_ITEM_COLUMNS + "," : ""}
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
         LEFT JOIN accounts fa ON fa.space_id = p.space_id AND fa.id = p.funding_account_id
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
  const [refundsByItem, reimbByItem, legsByPayment] = await Promise.all([
    loadRefundsByOrderItemIds(ctx.db, space.id, pageItemIds, m1),
    loadReimbursementStatsByOrderItemIds(ctx.db, space.id, pageItemIds),
    m1 ? loadPaymentLegs(ctx.db, space.id, [...new Set(itemRows.results.map((row) => row.payment_id))]) : null,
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
      ...(m1 ? { settlement_role: row.settlement_role, detail_status: row.detail_status,
        promo_unsplit: row.promo_unsplit === 1, beneficiary_id: row.beneficiary_id,
        payment_legs: legsByPayment?.get(row.payment_id) ?? [] } : {}),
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

  const m1 = await hasBillModel(ctx.db);
  const filters: FilterConditions = {
    ...parseBillFilters(input, m1),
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
  if (m1) refundClauses.push("r.reconcile_status != 'draft_import'");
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

  const refundSources = `FROM refunds r
    JOIN order_items oi ON oi.space_id = r.space_id AND oi.id = r.order_item_id
    JOIN orders o ON o.space_id = oi.space_id AND o.id = oi.order_id
    JOIN payments p ON p.space_id = o.space_id AND p.id = o.payment_id
    JOIN categories c ON c.space_id = oi.space_id AND c.id = oi.category_id
    WHERE ${refundClauses.join(" AND ")}`;
  const refundFx = async (): Promise<RefundFxAggregateRow | null> => {
    if (m1 && fundingAccountId !== null) {
      const rows = (await ctx.db.prepare(`SELECT p.id AS payment_id, r.fx_gain_loss_base_cents ${refundSources}`)
        .bind(...refundParams).all<{ payment_id: string; fx_gain_loss_base_cents: number }>()).results;
      const legs = await loadPaymentLegs(ctx.db, space.id, [...new Set(rows.map((row) => row.payment_id))]);
      const cents = rows.reduce((sum, row) => sum + fundingShare(BigInt(row.fx_gain_loss_base_cents),
        legs.get(row.payment_id) ?? [], fundingAccountId), 0n);
      return { refund_count: rows.length, fx_gain_loss_base_cents: cents.toString() };
    }
    return ctx.db.prepare(`SELECT COUNT(*) AS refund_count,
      CAST(COALESCE(SUM(r.fx_gain_loss_base_cents), 0) AS TEXT) AS fx_gain_loss_base_cents ${refundSources}`)
      .bind(...refundParams).first<RefundFxAggregateRow>();
  };

  const [itemRows, refundFxRow, creditCardRows, receipts] = await Promise.all([
    ctx.db
      .prepare(
        `SELECT
           oi.id,
           p.id AS payment_id,
           ${m1 ? BILL_ITEM_COLUMNS + "," : ""}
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
         LEFT JOIN accounts fa ON fa.space_id = p.space_id AND fa.id = p.funding_account_id
         LEFT JOIN accounts ca ON ca.space_id = p.space_id AND ca.id = p.channel_account_id
         LEFT JOIN users pu ON pu.id = p.payer_user_id
         LEFT JOIN (
           SELECT order_item_id, SUM(principal_base_cents) AS refunded_principal_base_cents
           FROM refunds
           WHERE space_id = ? ${m1 ? "AND reconcile_status != 'draft_import'" : ""}
           GROUP BY order_item_id
         ) rf ON rf.order_item_id = oi.id
         WHERE ${itemWhere.sql}`,
      )
      .bind(space.id, ...itemWhere.params)
      .all<SummaryItemRow>(),
    refundFx(),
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
    receiptSummary(ctx.db, space, filters),
  ]);

  const [reimbByItem, legsByPayment] = await Promise.all([
    loadReimbursementStatsByOrderItemIds(ctx.db, space.id, itemRows.results.map((row) => row.id)),
    m1 ? loadPaymentLegs(ctx.db, space.id, [...new Set(itemRows.results.map((row) => row.payment_id))])
      : new Map<string, PaymentLeg[]>(),
  ]);
  const accountIds = [...new Set([...legsByPayment.values()].flatMap((legs) =>
    legs.flatMap((leg) => leg.funding_account_id ? [leg.funding_account_id] : [])))];
  const fundingAccounts = new Map<string, { name: string; currency: string; funding_subtype: FundingSubtype | null }>();
  for (let start = 0; start < accountIds.length; start += SQL_IN_CHUNK_SIZE) {
    const chunk = accountIds.slice(start, start + SQL_IN_CHUNK_SIZE);
    const { results } = await ctx.db.prepare(
      `SELECT id, name, currency, funding_subtype FROM accounts WHERE space_id = ? AND id IN (${chunk.map(() => "?").join(",")})`,
    ).bind(space.id, ...chunk).all<{ id: string; name: string; currency: string; funding_subtype: FundingSubtype | null }>();
    for (const account of results) fundingAccounts.set(account.id, account);
  }
  const roleBuckets = new Map<SettlementRole, { count: number; net: bigint }>();
  const beneficiaryBuckets = new Map<string | null, { count: number; net: bigint }>();
  function addExpense<K>(map: Map<K, { count: number; net: bigint }>, key: K, net: bigint) {
    const bucket = map.get(key) ?? { count: 0, net: 0n };
    bucket.count++;
    bucket.net += net;
    map.set(key, bucket);
  }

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
    const legs = legsByPayment.get(row.payment_id) ?? [];
    const selectedShare = (cents: bigint) => m1 && fundingAccountId ? fundingShare(cents, legs, fundingAccountId) : cents;
    const originalAllocated = BigInt(row.allocated_base_cents);
    const originalRefunded = BigInt(row.refunded_principal_base_cents);
    const postRefundBase = originalAllocated - originalRefunded;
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
    const originalNet = postRefundBase - effectiveReimb;
    const refundedPrincipal = selectedShare(originalRefunded);
    const reimbursed = selectedShare(effectiveReimb);
    const net = selectedShare(originalNet);
    const allocated = net + refundedPrincipal + reimbursed;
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
    totalReimbursementDeduction += reimbursed;
    if (m1) {
      addExpense(roleBuckets, row.settlement_role, net);
      addExpense(beneficiaryBuckets, row.beneficiary_id, net);
    }
    const accBucket = accountingBuckets.get(row.accounting_type)!;
    accBucket.itemCount += 1;
    accBucket.allocated += allocated;
    accBucket.refundedPrincipal += refundedPrincipal;
    accBucket.reimbursementDeduction += reimbursed;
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

    const accountShares = m1
      ? legs.flatMap((leg) => leg.funding_account_id && (!fundingAccountId || leg.funding_account_id === fundingAccountId)
        ? [{ id: leg.funding_account_id, net: fundingShare(originalNet, legs, leg.funding_account_id) }] : [])
      : row.funding_account_id ? [{ id: row.funding_account_id, net }] : [];
    for (const share of accountShares) {
      const acct = fundingAccounts.get(share.id);
      const bucket = fundingBuckets.get(share.id) ?? {
        funding_account_id: share.id,
        funding_account_name: acct?.name ?? row.funding_account_name ?? share.id,
        funding_subtype: acct?.funding_subtype ?? row.funding_subtype,
        currency: acct?.currency ?? row.funding_account_currency ?? space.base_currency,
        itemCount: 0, net: 0n, assetCount: 0, assetNet: 0n,
      };
      if (isAsset) {
        bucket.assetCount++;
        bucket.assetNet += share.net;
      } else {
        bucket.itemCount++;
        bucket.net += share.net;
      }
      fundingBuckets.set(share.id, bucket);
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
    m1,
  );

  const itemLevelNet = dailyNet + assetNet;
  const totalNet = itemLevelNet - BigInt(receipts.unmatched_refunds_base_cents);
  return {
    ...receipts,
    item_level_net_expense_base_cents: safeSignedMinorUnits(itemLevelNet),
    total_net_expense_base_cents: safeSignedMinorUnits(totalNet),
    net_balance_base_cents: safeSignedMinorUnits(BigInt(receipts.total_income_base_cents) - totalNet),
    by_settlement_role: [...roleBuckets].map(([settlement_role, { count, net }]) =>
      ({ settlement_role, item_count: count, net_base_cents: safeSignedMinorUnits(net) })),
    by_beneficiary: [...beneficiaryBuckets].map(([beneficiary_id, { count, net }]) =>
      ({ beneficiary_id, item_count: count, net_base_cents: safeSignedMinorUnits(net) })),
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
      ...(m1 ? { settlement_role: filters.settlementRole, detail_status: filters.detailStatus,
        beneficiary_id: filters.beneficiaryId } : {}),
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
  m1: boolean,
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
  const rowsById = new Map<string, CreditCardCycleItemRow>();

  for (let start = 0; start < cardIds.length; start += SQL_IN_CHUNK_SIZE) {
    const chunk = cardIds.slice(start, start + SQL_IN_CHUNK_SIZE);
    const placeholders = chunk.map(() => "?").join(", ");
    const { results } = await db
      .prepare(
        `SELECT
           oi.id AS item_id,
           p.id AS payment_id,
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
           WHERE space_id = ? ${m1 ? "AND reconcile_status != 'draft_import'" : ""}
           GROUP BY order_item_id
         ) rf ON rf.order_item_id = oi.id
         WHERE oi.space_id = ?
           AND oi.reconcile_status != 'draft_import'
           AND o.reconcile_status != 'draft_import'
           AND p.reconcile_status != 'draft_import'
           AND ${m1 ? `EXISTS (SELECT 1 FROM payment_legs pl WHERE pl.space_id = p.space_id AND pl.payment_id = p.id
             AND pl.leg_type = 'funding_account' AND pl.funding_account_id IN (${placeholders}))`
             : `p.funding_account_id IN (${placeholders})`}
           AND p.paid_on >= ?
           AND p.paid_on <= ?`,
      )
      .bind(spaceId, spaceId, ...chunk, minStart, maxEnd)
      .all<CreditCardCycleItemRow>();
    for (const row of results) rowsById.set(row.item_id, row);
  }

  const cycleLegs = m1 ? await loadPaymentLegs(db, spaceId, [...new Set([...rowsById.values()].map((row) => row.payment_id))]) : null;
  return cardWindows.map(({ card, window }) => {
    let itemCount = 0;
    let gross = 0n;
    let refundedPrincipal = 0n;
    let dailyNet = 0n;
    let assetNet = 0n;
    let needsReviewCount = 0;

    for (const row of rowsById.values()) {
      const legs = cycleLegs?.get(row.payment_id) ?? [];
      const matchesCard = m1 ? legs.some((leg) => leg.funding_account_id === card.id) : row.funding_account_id === card.id;
      if (
        !matchesCard ||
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
      const originalAllocated = BigInt(row.allocated_base_cents);
      const originalRefunded = BigInt(row.refunded_principal_base_cents);
      const net = m1 ? fundingShare(originalAllocated - originalRefunded, legs, card.id) : originalAllocated - originalRefunded;
      const refunded = m1 ? fundingShare(originalRefunded, legs, card.id) : originalRefunded;
      const allocated = net + refunded;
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
