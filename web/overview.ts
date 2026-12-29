import { createAttachmentSection } from "./attachments";
import {
  beneficiaryOptions,
  DETAIL_STATUS_LABELS,
  INCOME_TYPE_LABELS,
  labelOptions,
  PAYMENT_LEG_LABELS,
  refundStatusLabel,
  SETTLEMENT_ROLE_LABELS,
  type IncomeItem,
  type LedgerApi,
  type OrphanRefund,
  type PaymentLeg,
} from "./bill-model";
import { categoryOptions, type AccountItem, type BeneficiaryItem, type CategoryTreeItem } from "./dictionaries";
import type { FundingSubtype } from "./account-payload";
import { formatMoney, formatShare } from "./format";
import { renderOnboardingCard } from "./onboarding";
import type { OverviewQueryRoute } from "./router";
import { node } from "./ui";
import { selectHighSignalRowBadges, shouldIgnoreShortcut } from "./ux-helpers";
export { selectHighSignalRowBadges };

export type AccountingType =
  | "daily_expense"
  | "asset_purchase"
  | "consumable_purchase"
  | "reimbursable_advance";
export type QueryReconcileStatus = "reconciled" | "needs_review";
export type ReimbursementBasis = "submitted_and_reimbursed" | "reimbursed_only";
export type DatePreset = "this_month" | "last_month" | "all" | "custom";

export interface OverviewSpace {
  id: string;
  kind: "personal" | "household";
  name: string;
  timezone: string;
  base_currency: string;
  role: "owner" | "member";
}

export interface OverviewMember {
  user_id: string;
  display_name: string;
  role: "owner" | "member";
}

const RECORD_TYPE_LABELS = { expenses: "消费明细", incomes: "收入流水", orphan_refunds: "待核 / 跨期退款" };
export type RecordType = keyof typeof RECORD_TYPE_LABELS;

export interface OverviewFilterState {
  preset: DatePreset;
  date_from: string;
  date_to: string;
  record_type: RecordType;
  settlement_role: string;
  beneficiary_id: string;
  detail_status: string;
  category_id: string;
  funding_account_id: string;
  channel_account_id: string;
  payer_user_id: string;
  accounting_type: string;
  reconcile_status: string;
  exclude_needs_review: boolean;
  reimbursement_basis: ReimbursementBasis;
  search: string;
  limit: number;
  offset: number;
}

interface LedgerRefundDetail {
  id: string;
  currency: string;
  amount_cents: number;
  principal_base_cents: number;
  base_amount_cents: number;
  fx_gain_loss_base_cents: number;
  fx_rate_num: number | null;
  fx_rate_den: number | null;
  fx_source: "same_currency" | "actual_settlement" | "manual_ratio";
  refunded_on: string;
  external_refund_no: string | null;
  note: string | null;
  created_at: string;
}

interface LedgerItemRecord {
  id: string;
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
  settlement_role?: keyof typeof SETTLEMENT_ROLE_LABELS;
  detail_status?: keyof typeof DETAIL_STATUS_LABELS;
  beneficiary_id?: string | null;
  promo_unsplit?: boolean;
  payment_legs?: PaymentLeg[];
  funding_subtype: FundingSubtype | null;
  channel_account_id: string | null;
  channel_account_name: string | null;
  payer_user_id: string | null;
  payer_display_name: string | null;
  order_currency: string;
  payment_currency: string;
  base_currency: string;
  gross_order_cents: number;
  allocated_discount_cents: number;
  allocated_shipping_cents: number;
  allocated_order_cents: number;
  allocated_payment_cents: number;
  allocated_base_cents: number;
  refunded_order_cents: number;
  refunded_principal_base_cents: number;
  refunded_base_cents: number;
  refund_fx_gain_loss_base_cents: number;
  reimbursement_deduction_base_cents: number;
  net_base_cents: number;
  allocation_frozen: boolean;
  is_estimated: boolean;
  reconcile_status: QueryReconcileStatus;
  note: string | null;
  order: {
    id: string;
    merchant_name: string;
    external_order_no: string | null;
    currency: string;
    subtotal_cents: number;
    order_discount_cents: number;
    shipping_cents: number;
    allocated_payment_cents: number;
    allocated_base_cents: number;
    ordered_on: string;
    note: string | null;
  };
  payment: {
    id: string;
    external_payment_no: string | null;
    currency: string;
    amount_cents: number;
    base_amount_cents: number;
    fx_rate_num: number | null;
    fx_rate_den: number | null;
    fx_source: "same_currency" | "actual_settlement" | "manual_ratio";
    platform_discount_cents: number;
    platform_fee_cents: number;
    paid_on: string;
    paid_at: string;
    reconcile_note: string | null;
    version: number;
    order_count: number;
  };
  refunds: LedgerRefundDetail[];
}

interface QueryLedgerResponse {
  space_id: string;
  base_currency: string;
  timezone: string;
  total_count: number;
  limit: number;
  offset: number;
  has_more: boolean;
  items: LedgerItemRecord[];
  incomes?: IncomeItem[];
  orphan_refunds?: OrphanRefund[];
}

interface AccountingTypeSummary {
  accounting_type: AccountingType;
  included_in_daily_total: boolean;
  item_count: number;
  allocated_base_cents: number;
  refunded_principal_base_cents: number;
  reimbursement_deduction_base_cents: number;
  net_base_cents: number;
}

interface CategorySummary {
  category_id: string;
  category_name: string;
  item_count: number;
  net_base_cents: number;
  share_bps: number;
  children: Array<{
    category_id: string;
    category_name: string;
    item_count: number;
    net_base_cents: number;
    share_bps: number;
  }>;
}

interface FundingAccountSummary {
  funding_account_id: string;
  funding_account_name: string;
  funding_subtype: FundingSubtype | null;
  currency: string;
  item_count: number;
  net_base_cents: number;
  asset_purchase_count: number;
  asset_purchase_net_base_cents: number;
}

interface PaymentChannelSummary {
  channel_account_id: string | null;
  channel_account_name: string | null;
  item_count: number;
  net_base_cents: number;
  asset_purchase_count: number;
  asset_purchase_net_base_cents: number;
}

interface PayerSummary {
  payer_user_id: string | null;
  payer_display_name: string | null;
  item_count: number;
  net_base_cents: number;
  asset_purchase_count: number;
  asset_purchase_net_base_cents: number;
}

interface CreditCardCycleSummary {
  account_id: string;
  account_name: string;
  currency: string;
  billing_day: number;
  due_day: number | null;
  cycle_start_on: string;
  cycle_end_on: string;
  due_on: string | null;
  item_count: number;
  gross_base_cents: number;
  refunded_principal_base_cents: number;
  net_base_cents: number;
  daily_expense_net_base_cents: number;
  asset_purchase_net_base_cents: number;
  needs_review_count: number;
}

interface IncomeCategorySummary {
  category_name: string;
  income_base_cents: number;
  income_count: number;
  share_bps: number;
  children?: IncomeCategorySummary[];
}

interface ExpenseGroup {
  item_count: number;
  net_base_cents: number;
}

interface SpendingSummaryResponse {
  space_id: string;
  base_currency: string;
  timezone: string;
  as_of_on: string;
  reimbursement_basis: ReimbursementBasis;
  reimbursement_deduction_base_cents: number;
  daily_expense_gross_base_cents: number;
  daily_expense_refunded_principal_base_cents: number;
  daily_expense_net_base_cents: number;
  daily_item_count: number;
  asset_purchase_net_base_cents: number;
  asset_purchase_count: number;
  total_all_items_net_base_cents: number;
  unmatched_refunds_base_cents: number;
  total_net_expense_base_cents: number;
  total_income_base_cents: number;
  net_balance_base_cents: number;
  operating_income_base_cents: number;
  real_income_base_cents: number;
  investment_income_base_cents: number;
  shared_recovery_base_cents: number;
  asset_sale_proceeds_base_cents: number;
  income_needs_review_count: number;
  income_needs_review_base_cents: number;
  income_by_category: IncomeCategorySummary[];
  by_settlement_role: Array<ExpenseGroup & { settlement_role: keyof typeof SETTLEMENT_ROLE_LABELS }>;
  by_beneficiary: Array<ExpenseGroup & { beneficiary_id: string | null }>;
  item_count: number;
  fx_gain_loss_base_cents: number;
  refund_count: number;
  exclude_needs_review: boolean;
  needs_review_included: boolean;
  needs_review_count: number;
  needs_review_net_base_cents: number;
  needs_review_daily_net_base_cents: number;
  by_accounting_type: AccountingTypeSummary[];
  by_category: CategorySummary[];
  by_funding_account: FundingAccountSummary[];
  by_payment_channel: PaymentChannelSummary[];
  by_payer: PayerSummary[];
  credit_card_cycles: CreditCardCycleSummary[];
}

export interface OverviewUiDeps {
  api: LedgerApi;
  onReviewQueueChanged(): void;
  inform(text: string, isError?: boolean): void;
  onReloadPage(message?: string): Promise<void>;
  onOpenQuickRecord(tab?: "expense" | "income" | "transfer" | "refund"): void;
  onOpenImports(): Promise<void>;
  onOpenReviewQueue(): Promise<void>;
  onFiltersChange?(route: OverviewQueryRoute): void;
}

export const OVERVIEW_ERRORS: Readonly<Record<string, string>> = {
  invalid_settlement_role: "请选择有效的付款角色。",
  invalid_detail_status: "请选择有效的明细状态。",
  invalid_record_type: "请选择有效的流水视图。",
  invalid_income_type: "请选择有效的收入类型。",
  invalid_category_id: "请选择当前空间对应方向的可用分类。",
  invalid_funding_account_id: "请选择当前空间的可用资金账户。",
  invalid_channel_account_id: "请选择当前空间的可用支付渠道。",
  invalid_recipient_user_id: "收款人须为当前空间成员。",
  invalid_linked_order_item_id: "只有 AA 及代付回款可以关联消费明细。",
  invalid_order_item_id: "请选择当前空间的有效消费明细。",
  invalid_counterparty_name: "请输入 1–200 个字符的交易对方名称。",
  invalid_received_on: "请输入有效的入账日期。",
  invalid_received_at: "入账时间无效。",
  invalid_external_income_no: "外部收入单号无效。",
  invalid_note: "备注最多 500 个字符。",
  invalid_fx_conversion: "跨币种记账请填写有效的本位币金额或汇率。",
  income_write_conflict: "收入记录已变化，请刷新后重试。",
  external_income_already_recorded: "该外部收入单号已登记。",
  incomes_unavailable: "当前空间暂不支持记录收入。",
  invalid_date_range: "起始日期不能晚于结束日期。",
  invalid_accounting_type: "请选择有效的消费口径。",
  invalid_reconcile_status: "请选择有效的核对状态。",
  invalid_reimbursement_basis: "请选择有效的报销口径。",
  invalid_exclude_needs_review: "排除待核对参数无效。",
  invalid_search: "搜索关键词不能超过 200 个字符。",
  invalid_limit: "每页条数须在 1–500 之间。",
  invalid_offset: "分页偏移量无效。",
};

const ACCOUNTING_TYPE_LABEL: Record<AccountingType, string> = {
  daily_expense: "日常消费",
  consumable_purchase: "消耗品",
  reimbursable_advance: "可报销垫付",
  asset_purchase: "固定资产",
};

const FX_SOURCE_LABEL: Record<"same_currency" | "actual_settlement" | "manual_ratio", string> = {
  same_currency: "同币种",
  actual_settlement: "实际结算额",
  manual_ratio: "指定汇率",
};

function daysInGregorianMonth(year: number, month: number): number {
  return new Date(Date.UTC(year, month, 0)).getUTCDate();
}

function formatYmd(year: number, month: number, day: number): string {
  return `${String(year).padStart(4, "0")}-${String(month).padStart(2, "0")}-${String(day).padStart(2, "0")}`;
}

function todayPartsInTimeZone(timeZone: string): { year: number; month: number; day: number } {
  const now = new Date();
  try {
    const parts = new Intl.DateTimeFormat("en-US", {
      timeZone,
      year: "numeric",
      month: "2-digit",
      day: "2-digit",
    }).formatToParts(now);
    const year = Number(parts.find((p) => p.type === "year")?.value);
    const month = Number(parts.find((p) => p.type === "month")?.value);
    const day = Number(parts.find((p) => p.type === "day")?.value);
    if (Number.isInteger(year) && Number.isInteger(month) && Number.isInteger(day)) {
      return { year, month, day };
    }
  } catch {
    // Fallback to browser local date.
  }
  return { year: now.getFullYear(), month: now.getMonth() + 1, day: now.getDate() };
}

export function dateRangeForPreset(
  preset: DatePreset,
  timeZone: string,
): { date_from: string; date_to: string } {
  if (preset === "all") return { date_from: "", date_to: "" };
  const { year, month } = todayPartsInTimeZone(timeZone);
  if (preset === "this_month") {
    return {
      date_from: formatYmd(year, month, 1),
      date_to: formatYmd(year, month, daysInGregorianMonth(year, month)),
    };
  }
  const prevYear = month === 1 ? year - 1 : year;
  const prevMonth = month === 1 ? 12 : month - 1;
  return {
    date_from: formatYmd(prevYear, prevMonth, 1),
    date_to: formatYmd(prevYear, prevMonth, daysInGregorianMonth(prevYear, prevMonth)),
  };
}

export function createDefaultOverviewFilters(
  timeZone: string,
  fromRoute?: OverviewQueryRoute,
): OverviewFilterState {
  const preset: DatePreset = fromRoute?.preset ?? "this_month";
  const range =
    preset === "custom"
      ? { date_from: fromRoute?.from ?? "", date_to: fromRoute?.to ?? "" }
      : dateRangeForPreset(preset, timeZone);

  return {
    preset,
    date_from: range.date_from,
    date_to: range.date_to,
    record_type: fromRoute?.view ?? "expenses",
    settlement_role: fromRoute?.role ?? "",
    beneficiary_id: fromRoute?.beneficiary ?? "",
    detail_status: fromRoute?.detail ?? "",
    category_id: fromRoute?.category ?? "",
    funding_account_id: fromRoute?.funding ?? "",
    channel_account_id: fromRoute?.channel ?? "",
    payer_user_id: fromRoute?.payer ?? "",
    accounting_type: fromRoute?.accounting ?? "",
    reconcile_status: fromRoute?.review ?? "",
    exclude_needs_review: Boolean(fromRoute?.exclude_review),
    reimbursement_basis: fromRoute?.basis ?? "submitted_and_reimbursed",
    search: fromRoute?.q ?? "",
    limit: 50,
    offset: 0,
  };
}

export function overviewFiltersToRoute(filters: OverviewFilterState): OverviewQueryRoute {
  return {
    ...(filters.preset !== "this_month" ? { preset: filters.preset } : {}),
    ...(filters.preset === "custom" && filters.date_from ? { from: filters.date_from } : {}),
    ...(filters.preset === "custom" && filters.date_to ? { to: filters.date_to } : {}),
    ...(filters.record_type !== "expenses" ? { view: filters.record_type } : {}),
    ...(filters.search.trim() ? { q: filters.search.trim() } : {}),
    ...(filters.reconcile_status ? { review: filters.reconcile_status as "needs_review" | "reconciled" } : {}),
    ...(filters.category_id ? { category: filters.category_id } : {}),
    ...(filters.funding_account_id ? { funding: filters.funding_account_id } : {}),
    ...(filters.channel_account_id ? { channel: filters.channel_account_id } : {}),
    ...(filters.settlement_role ? { role: filters.settlement_role } : {}),
    ...(filters.beneficiary_id ? { beneficiary: filters.beneficiary_id } : {}),
    ...(filters.detail_status ? { detail: filters.detail_status } : {}),
    ...(filters.accounting_type ? { accounting: filters.accounting_type } : {}),
    ...(filters.payer_user_id ? { payer: filters.payer_user_id } : {}),
    ...(filters.reimbursement_basis !== "submitted_and_reimbursed" ? { basis: filters.reimbursement_basis } : {}),
    ...(filters.exclude_needs_review ? { exclude_review: true } : {}),
  };
}

function countAdvancedFilters(filters: OverviewFilterState): number {
  let count = 0;
  if (filters.preset === "custom") count += 1;
  if (filters.category_id) count += 1;
  if (filters.funding_account_id) count += 1;
  if (filters.channel_account_id) count += 1;
  if (filters.settlement_role) count += 1;
  if (filters.beneficiary_id) count += 1;
  if (filters.detail_status) count += 1;
  if (filters.payer_user_id) count += 1;
  if (filters.accounting_type) count += 1;
  if (filters.reimbursement_basis !== "submitted_and_reimbursed") count += 1;
  if (filters.exclude_needs_review) count += 1;
  return count;
}

function buildQueryParams(filters: OverviewFilterState, includeLedgerOnly: boolean): string {
  const params = new URLSearchParams();
  if (filters.date_from) params.set("date_from", filters.date_from);
  if (filters.date_to) params.set("date_to", filters.date_to);
  if (filters.settlement_role) params.set("settlement_role", filters.settlement_role);
  if (filters.beneficiary_id) params.set("beneficiary_id", filters.beneficiary_id);
  if (filters.detail_status) params.set("detail_status", filters.detail_status);
  if (filters.category_id) params.set("category_id", filters.category_id);
  if (filters.funding_account_id) params.set("funding_account_id", filters.funding_account_id);
  if (filters.channel_account_id) params.set("channel_account_id", filters.channel_account_id);
  if (filters.payer_user_id) params.set("payer_user_id", filters.payer_user_id);
  if (filters.accounting_type) params.set("accounting_type", filters.accounting_type);
  if (filters.exclude_needs_review) params.set("exclude_needs_review", "true");
  params.set("reimbursement_basis", filters.reimbursement_basis);

  if (includeLedgerOnly) {
    params.set("record_type", filters.record_type);
    if (filters.reconcile_status) params.set("reconcile_status", filters.reconcile_status);
    if (filters.search.trim()) params.set("search", filters.search.trim());
    params.set("limit", String(filters.limit));
    params.set("offset", String(filters.offset));
  }
  const qs = params.toString();
  return qs ? `?${qs}` : "";
}

function makeSelect(
  name: string,
  options: Array<{ value: string; label: string }>,
  currentValue: string,
): HTMLSelectElement {
  const select = node("select");
  select.name = name;
  for (const item of options) {
    select.add(new Option(item.label, item.value, false, item.value === currentValue));
  }
  return select;
}

function labeled(text: string, control: HTMLElement): HTMLLabelElement {
  const label = node("label", text);
  label.append(control);
  return label;
}

function detailRow(label: string, value: string): HTMLDivElement {
  const item = node("div", undefined, "kv-item");
  item.append(node("span", label, "kv-label"), node("span", value, "kv-value"));
  return item;
}

function renderCoreMetrics(summary: SpendingSummaryResponse, onOpenReviewQueue: () => Promise<void>): HTMLElement {
  const grid = node("section", undefined, "metric-grid");
  const cur = summary.base_currency;

  const expenseSub: string[] = [`日常 ${summary.daily_item_count} 笔`];
  if (summary.reimbursement_deduction_base_cents > 0) {
    expenseSub.push(`报销扣减 ${formatMoney(summary.reimbursement_deduction_base_cents, cur)}`);
  }
  if (summary.asset_purchase_net_base_cents > 0) {
    expenseSub.push(`固定资产单列 ${formatMoney(summary.asset_purchase_net_base_cents, cur)}`);
  }
  if (summary.unmatched_refunds_base_cents > 0) {
    expenseSub.push(`未匹配退款冲减 ${formatMoney(summary.unmatched_refunds_base_cents, cur)}`);
  }

  const expenseCard = node("article", undefined, "panel metric-card metric-primary");
  expenseCard.append(
    node("p", "本期净支出", "metric-label"),
    node("p", formatMoney(summary.daily_expense_net_base_cents, cur), "metric-value"),
    node("p", expenseSub.join(" · "), "muted detail"),
  );

  const incomeSub: string[] = [];
  if (summary.operating_income_base_cents > 0) {
    incomeSub.push(`经常与理财 ${formatMoney(summary.operating_income_base_cents, cur)}`);
  }
  if (summary.shared_recovery_base_cents > 0) {
    incomeSub.push(`AA回款 ${formatMoney(summary.shared_recovery_base_cents, cur)}`);
  }
  if (summary.fx_gain_loss_base_cents !== 0) {
    incomeSub.push(`退款汇差 ${formatMoney(summary.fx_gain_loss_base_cents, cur, true)}`);
  }
  const incomeCard = node("article", undefined, "panel metric-card");
  incomeCard.append(
    node("p", "本期收入", "metric-label"),
    node("p", formatMoney(summary.total_income_base_cents, cur), "metric-value"),
    node("p", incomeSub.length ? incomeSub.join(" · ") : "不含内部互转与商户退款", "muted detail"),
  );

  const balanceTone =
    summary.net_balance_base_cents > 0
      ? "metric-value tone-gain"
      : summary.net_balance_base_cents < 0
        ? "metric-value tone-loss"
        : "metric-value";
  const balanceCard = node("article", undefined, "panel metric-card");
  balanceCard.append(
    node("p", "收支结余", "metric-label"),
    node("p", formatMoney(summary.net_balance_base_cents, cur, true), balanceTone),
    node("p", `总支出口径 ${formatMoney(summary.total_net_expense_base_cents, cur)}`, "muted detail"),
  );

  const totalPending = summary.needs_review_count + summary.income_needs_review_count;
  const reviewCard = node(
    "article",
    undefined,
    totalPending > 0 ? "panel metric-card metric-warn" : "panel metric-card",
  );
  reviewCard.append(
    node("p", "待核对记录", "metric-label"),
    node("p", `${totalPending} 笔`, "metric-value"),
    node(
      "p",
      totalPending > 0
        ? `待核消费 ${formatMoney(summary.needs_review_net_base_cents, cur)}${summary.exclude_needs_review ? "（已排除统计）" : "（已计入统计）"}`
        : "当前筛选范围内均已核清",
      "muted detail",
    ),
  );
  if (totalPending > 0) {
    const jump = node("button", "去处理", "ghost-btn");
    jump.type = "button";
    jump.addEventListener("click", () => void onOpenReviewQueue());
    reviewCard.append(jump);
  }

  grid.append(expenseCard, incomeCard, balanceCard, reviewCard);
  return grid;
}

function renderCategoryPanel(summary: SpendingSummaryResponse): HTMLElement {
  const panel = node("section", undefined, "panel");
  panel.append(node("h2", "支出分类"));
  const cur = summary.base_currency;

  const nonZeroTypes = summary.by_accounting_type.filter((row) => row.item_count > 0);
  if (nonZeroTypes.length > 1) {
    const typeBar = node("div", undefined, "type-chips");
    for (const row of nonZeroTypes) {
      const chip = node("div", undefined, row.included_in_daily_total ? "type-chip" : "type-chip chip-muted");
      chip.append(
        node("span", ACCOUNTING_TYPE_LABEL[row.accounting_type], "chip-title"),
        node("strong", formatMoney(row.net_base_cents, cur)),
        node("span", `${row.item_count} 笔${row.included_in_daily_total ? "" : " · 单列"}`, "muted detail"),
      );
      typeBar.append(chip);
    }
    panel.append(typeBar);
  }

  if (summary.by_category.length === 0) {
    panel.append(node("p", "当前筛选条件下暂无支出分类数据。", "muted empty-hint"));
    return panel;
  }

  const list = node("ul", undefined, "category-bars");
  for (const cat of summary.by_category) {
    const li = node("li", undefined, "category-bar-item");
    const header = node("div", undefined, "bar-header");
    header.append(
      node("strong", `${cat.category_name}（${cat.item_count} 笔）`),
      node("span", `${formatMoney(cat.net_base_cents, cur)} · ${formatShare(cat.share_bps)}`, "bar-amount"),
    );
    const track = node("div", undefined, "bar-track");
    const fill = node("div", undefined, "bar-fill");
    fill.style.width = `${Math.min(100, Math.max(cat.net_base_cents > 0 ? 2 : 0, cat.share_bps / 100))}%`;
    track.append(fill);
    li.append(header, track);

    if (cat.children.length > 0) {
      const subList = node("div", undefined, "sub-category-list");
      for (const child of cat.children) {
        subList.append(
          node(
            "span",
            `${child.category_name} ${formatMoney(child.net_base_cents, cur)}`,
            "sub-chip",
          ),
        );
      }
      li.append(subList);
    }
    list.append(li);
  }
  panel.append(list);
  return panel;
}

function renderSideSummaryPanel(
  summary: SpendingSummaryResponse,
  isHousehold: boolean,
): HTMLElement {
  const column = node("div", undefined, "overview-side");
  const cur = summary.base_currency;

  if (summary.credit_card_cycles.length > 0) {
    const ccPanel = node("section", undefined, "panel");
    ccPanel.append(
      node("h2", "信用卡本期账单"),
      node("p", `截至 ${summary.as_of_on}`, "muted detail"),
    );
    const list = node("ul", undefined, "cycle-list");
    for (const card of summary.credit_card_cycles) {
      const li = node("li", undefined, "cycle-item");
      const top = node("div", undefined, "bar-header");
      top.append(
        node("strong", card.account_name),
        node("strong", formatMoney(card.net_base_cents, cur), "bar-amount"),
      );
      li.append(
        top,
        node(
          "span",
          `${card.cycle_start_on} ~ ${card.cycle_end_on}${card.due_on ? ` · 还款日 ${card.due_on}` : ""} · ${card.item_count} 笔`,
          "muted detail",
        ),
      );
      list.append(li);
    }
    ccPanel.append(list);
    column.append(ccPanel);
  }

  const dimPanel = node("section", undefined, "panel");
  dimPanel.append(node("h2", "账户与渠道"));

  const renderDimGroup = (title: string, rows: Array<{ name: string; net: number; assetNet: number }>) => {
    const group = node("div", undefined, "dim-group");
    group.append(node("h3", title));
    if (rows.length === 0) {
      group.append(node("p", "暂无记录", "muted detail"));
    } else {
      const ul = node("ul", undefined, "dim-list");
      for (const row of rows) {
        const li = node("li");
        const parts = [formatMoney(row.net, cur)];
        if (row.assetNet > 0) parts.push(`含资产 ${formatMoney(row.assetNet, cur)}`);
        li.append(node("span", row.name), node("span", parts.join(" · "), "bar-amount"));
        ul.append(li);
      }
      group.append(ul);
    }
    return group;
  };

  dimPanel.append(
    renderDimGroup(
      "资金账户",
      summary.by_funding_account.map((row) => ({
        name: row.funding_account_name,
        net: row.net_base_cents,
        assetNet: row.asset_purchase_net_base_cents,
      })),
    ),
    renderDimGroup(
      "支付渠道",
      summary.by_payment_channel.map((row) => ({
        name: row.channel_account_name ?? "直连 / 无渠道",
        net: row.net_base_cents,
        assetNet: row.asset_purchase_net_base_cents,
      })),
    ),
  );

  if (isHousehold || summary.by_payer.length > 1) {
    dimPanel.append(
      renderDimGroup(
        "付款人",
        summary.by_payer.map((row) => ({
          name: row.payer_display_name ?? "未指定",
          net: row.net_base_cents,
          assetNet: row.asset_purchase_net_base_cents,
        })),
      ),
    );
  }

  if (summary.income_by_category.length > 0) {
    const incGroup = node("div", undefined, "dim-group");
    incGroup.append(node("h3", "收入分类"));
    const ul = node("ul", undefined, "dim-list");
    for (const cat of summary.income_by_category) {
      const li = node("li");
      li.append(
        node("span", `${cat.category_name}（${cat.income_count} 笔）`),
        node("span", `${formatMoney(cat.income_base_cents, cur)} · ${formatShare(cat.share_bps)}`, "bar-amount"),
      );
      ul.append(li);
    }
    incGroup.append(ul);
    dimPanel.append(incGroup);
  }

  column.append(dimPanel);
  return column;
}

function renderLedgerList(
  ledger: QueryLedgerResponse,
  spaceId: string,
  isHousehold: boolean,
  accountNames: ReadonlyMap<string, string>,
  beneficiaryNames: ReadonlyMap<string, string>,
  deps: OverviewUiDeps,
  onPageChange: (nextOffset: number) => void,
): HTMLElement {
  const panel = node("section", undefined, "panel");
  const head = node("div", undefined, "bar-header");
  head.append(node("h2", "消费明细"), node("span", `共 ${ledger.total_count} 笔`, "muted detail"));
  panel.append(head);

  if (ledger.items.length === 0) {
    panel.append(node("p", "当前筛选条件下没有消费记录。", "muted empty-hint"));
    return panel;
  }

  const list = node("div", undefined, "ledger-list");
  for (const item of ledger.items) {
    const details = node("details", undefined, "ledger-item");
    const summaryEl = node("summary", undefined, "ledger-row");

    const mainCol = node("div", undefined, "ledger-row-main");
    const titleLine = node("div", undefined, "ledger-title-line");
    titleLine.append(node("span", item.paid_on, "date-pill"), node("strong", item.title));
    if (item.merchant_name && item.merchant_name !== item.title) {
      titleLine.append(node("span", item.merchant_name, "muted"));
    }

    const badges = selectHighSignalRowBadges(item);
    for (const b of badges) {
      titleLine.append(node("span", b.text, b.className));
    }

    const categoryPath = item.parent_category_name
      ? `${item.parent_category_name} / ${item.category_name}`
      : item.category_name;
    const fundingCount = item.payment_legs?.filter((leg) => leg.leg_type === "funding_account").length ?? 0;
    const fundingName =
      item.funding_account_name ??
      (fundingCount > 0 ? "多账户组合" : item.payment.amount_cents === 0 ? "零自费" : "待补账户");
    const payPath = item.channel_account_name ? `${item.channel_account_name} → ${fundingName}` : fundingName;
    const metaParts = [categoryPath, payPath];
    if (item.beneficiary_id) {
      metaParts.push(beneficiaryNames.get(item.beneficiary_id) ?? "消费人");
    }
    if (isHousehold && item.payer_display_name) {
      metaParts.push(`付款：${item.payer_display_name}`);
    }

    mainCol.append(titleLine, node("span", metaParts.join(" · "), "muted detail"));

    const amountCol = node("div", undefined, "ledger-row-amount");
    amountCol.append(node("strong", formatMoney(item.net_base_cents, item.base_currency)));
    if (item.order_currency !== item.base_currency) {
      amountCol.append(
        node("span", `原币 ${formatMoney(item.allocated_order_cents, item.order_currency)}`, "muted detail"),
      );
    }
    if (item.refunded_principal_base_cents > 0 || item.reimbursement_deduction_base_cents > 0) {
      const subParts = [`原额 ${formatMoney(item.allocated_base_cents, item.base_currency)}`];
      if (item.refunded_principal_base_cents > 0) {
        subParts.push(`退 ${formatMoney(item.refunded_principal_base_cents, item.base_currency)}`);
      }
      if (item.reimbursement_deduction_base_cents > 0) {
        subParts.push(`报销 ${formatMoney(item.reimbursement_deduction_base_cents, item.base_currency)}`);
      }
      amountCol.append(node("span", subParts.join(" · "), "muted detail"));
    }

    summaryEl.append(mainCol, amountCol);

    // Flattened expanded detail body (hairline sections, zero nested boxes!)
    const body = node("div", undefined, "ledger-detail-body");
    const grid = node("div", undefined, "detail-grid");

    const itemSection = node("div", undefined, "detail-section");
    itemSection.append(
      node("h3", "金额拆解"),
      detailRow("消费口径", ACCOUNTING_TYPE_LABEL[item.accounting_type]),
      detailRow("付款角色", SETTLEMENT_ROLE_LABELS[item.settlement_role ?? "self"]),
      detailRow("原币毛额", formatMoney(item.gross_order_cents, item.order_currency)),
      ...(item.allocated_discount_cents > 0
        ? [detailRow("分摊折扣", `-${formatMoney(item.allocated_discount_cents, item.order_currency)}`)]
        : []),
      ...(item.allocated_shipping_cents > 0
        ? [detailRow("分摊运费", formatMoney(item.allocated_shipping_cents, item.order_currency))]
        : []),
      detailRow("本位币分摊", formatMoney(item.allocated_base_cents, item.base_currency)),
      ...(item.refunded_principal_base_cents > 0
        ? [detailRow("累计退款本金", formatMoney(item.refunded_principal_base_cents, item.base_currency))]
        : []),
      ...(item.reimbursement_deduction_base_cents > 0
        ? [detailRow("报销扣减", formatMoney(item.reimbursement_deduction_base_cents, item.base_currency))]
        : []),
      detailRow("净支出", formatMoney(item.net_base_cents, item.base_currency)),
      ...(item.note ? [detailRow("备注", item.note)] : []),
    );

    const paySection = node("div", undefined, "detail-section");
    const fxInfo =
      item.payment.fx_rate_num !== null && item.payment.fx_rate_den !== null
        ? `${FX_SOURCE_LABEL[item.payment.fx_source]} (${item.payment.fx_rate_num}/${item.payment.fx_rate_den})`
        : FX_SOURCE_LABEL[item.payment.fx_source];
    paySection.append(
      node("h3", "订单与支付"),
      detailRow("商户", item.order.merchant_name),
      detailRow("支付 / 下单日", `${item.payment.paid_on} / ${item.order.ordered_on}`),
      detailRow("实付金额", formatMoney(item.payment.amount_cents, item.payment.currency)),
      ...(item.payment.currency !== item.base_currency
        ? [
            detailRow("本位币实结", formatMoney(item.payment.base_amount_cents, item.base_currency)),
            detailRow("汇率来源", fxInfo),
          ]
        : []),
      ...(item.payment.order_count > 1 ? [detailRow("同支付订单", `${item.payment.order_count} 笔`)] : []),
      ...(item.payment.external_payment_no ? [detailRow("支付单号", item.payment.external_payment_no)] : []),
      ...(item.order.external_order_no ? [detailRow("订单号", item.order.external_order_no)] : []),
      ...(item.payment.reconcile_note ? [detailRow("核对说明", item.payment.reconcile_note)] : []),
    );

    if (item.payment_legs && item.payment_legs.length > 0) {
      const legText = item.payment_legs
        .map((leg) => {
          const who = leg.funding_account_id
            ? accountNames.get(leg.funding_account_id) ?? "资金账户"
            : leg.label || PAYMENT_LEG_LABELS[leg.leg_type];
          return `${who} ${formatMoney(leg.amount_cents, item.payment.currency)}`;
        })
        .join(" + ");
      paySection.append(detailRow("资金组成", legText));
    }

    grid.append(itemSection, paySection);
    body.append(grid);

    if (item.refunds.length > 0) {
      const refundSection = node("div", undefined, "detail-section");
      refundSection.append(node("h3", `退款记录（${item.refunds.length}）`));
      const rList = node("ul", undefined, "refund-list");
      for (const refund of item.refunds) {
        const li = node("li");
        const rMain = node(
          "span",
          `${refund.refunded_on} · 退 ${formatMoney(refund.amount_cents, refund.currency)}（实退 ${formatMoney(refund.base_amount_cents, item.base_currency)}）`,
        );
        const fxLabel = node(
          "span",
          refund.fx_gain_loss_base_cents !== 0
            ? `汇差 ${formatMoney(refund.fx_gain_loss_base_cents, item.base_currency, true)}`
            : "",
          refund.fx_gain_loss_base_cents > 0 ? "tone-gain" : refund.fx_gain_loss_base_cents < 0 ? "tone-loss" : "muted",
        );
        li.append(rMain, fxLabel);
        rList.append(li);
      }
      refundSection.append(rList);
      body.append(refundSection);
    }

    const attachmentsSection = createAttachmentSection({
      spaceId,
      targets: [
        { targetType: "order", targetId: item.order_id, label: "订单附件" },
        { targetType: "order_item", targetId: item.id, label: "明细附件" },
        { targetType: "payment", targetId: item.payment_id, label: "支付凭证" },
      ],
      title: "小票与发票附件",
      deps,
    });
    body.append(attachmentsSection.element);
    details.addEventListener("toggle", () => {
      if (details.open) void attachmentsSection.ensureLoaded();
    });

    details.append(summaryEl, body);
    list.append(details);
  }
  panel.append(list);

  appendLedgerPager(panel, ledger, ledger.items.length, onPageChange);
  return panel;
}

function appendLedgerPager(
  panel: HTMLElement,
  ledger: QueryLedgerResponse,
  rowCount: number,
  onPageChange: (offset: number) => void,
) {
  if (ledger.total_count > ledger.limit || ledger.offset > 0) {
    const pager = node("div", undefined, "pager");
    const from = rowCount ? ledger.offset + 1 : 0;
    const to = rowCount ? ledger.offset + rowCount : 0;
    const prevBtn = node("button", "上一页");
    prevBtn.type = "button";
    prevBtn.disabled = ledger.offset === 0;
    prevBtn.addEventListener("click", () => onPageChange(Math.max(0, ledger.offset - ledger.limit)));

    const nextBtn = node("button", "下一页");
    nextBtn.type = "button";
    nextBtn.disabled = !ledger.has_more;
    nextBtn.addEventListener("click", () => onPageChange(ledger.offset + ledger.limit));

    const btns = node("div", undefined, "actions");
    btns.append(prevBtn, nextBtn);
    pager.append(node("span", `第 ${from}–${to} 条，共 ${ledger.total_count} 条`, "muted detail"), btns);
    panel.append(pager);
  }
}

function renderReceipts(
  ledger: QueryLedgerResponse,
  view: Exclude<RecordType, "expenses">,
  accountNames: ReadonlyMap<string, string>,
  beneficiaryNames: ReadonlyMap<string, string>,
  onOpenReview: () => Promise<void>,
  onPageChange: (offset: number) => void,
) {
  const panel = node("section", undefined, "panel");
  const head = node("div", undefined, "bar-header");
  head.append(node("h2", RECORD_TYPE_LABELS[view]), node("span", `共 ${ledger.total_count} 笔`, "muted detail"));
  panel.append(head);

  const list = node("div", undefined, "ledger-list");
  function receiptCard(
    date: string,
    title: string,
    state: string,
    needsReview: boolean,
    amount: string,
    meta: string[],
    baseAmount?: string,
  ) {
    const card = node("article", undefined, "review-card");
    const top = node("div", undefined, "ledger-row");
    const main = node("div", undefined, "ledger-row-main");
    const titleLine = node("div", undefined, "ledger-title-line");
    titleLine.append(
      node("span", date, "date-pill"),
      node("strong", title),
      node("span", state, needsReview ? "badge badge-warn" : "badge badge-gain"),
    );
    main.append(titleLine, node("p", meta.join(" · "), "muted detail"));
    const amounts = node("div", undefined, "ledger-row-amount");
    amounts.append(node("strong", amount));
    if (baseAmount) amounts.append(node("span", `折合 ${baseAmount}`, "muted detail"));
    top.append(main, amounts);
    card.append(top);
    return card;
  }

  if (view === "incomes") {
    for (const income of ledger.incomes ?? []) {
      const needsReview = income.reconcile_status === "needs_review";
      const category = [income.parent_category_name, income.category_name].filter(Boolean).join(" / ");
      const account = income.destination_account_id
        ? accountNames.get(income.destination_account_id) ?? "资金账户"
        : "待补账户";
      const meta = [INCOME_TYPE_LABELS[income.income_type], category, `来源：${income.counterparty_name}`, `入账：${account}`];
      if (income.beneficiary_id) {
        meta.push(beneficiaryNames.get(income.beneficiary_id) ?? "受益人");
      }
      list.append(
        receiptCard(
          income.received_on,
          income.title,
          needsReview ? "待核对" : "已核对",
          needsReview,
          formatMoney(income.amount_cents, income.currency),
          meta,
          income.currency !== ledger.base_currency
            ? formatMoney(income.base_amount_cents, ledger.base_currency)
            : undefined,
        ),
      );
    }
  } else {
    for (const refund of ledger.orphan_refunds ?? []) {
      const status = refundStatusLabel(refund);
      const needsReview = refund.reconcile_status === "needs_review";
      const meta: string[] = [];
      if (refund.original_external_order_no) meta.push(`原单号：${refund.original_external_order_no}`);
      if (refund.external_refund_no) meta.push(`退款单号：${refund.external_refund_no}`);
      if (refund.candidate_title) {
        meta.push(`候选原单：${refund.candidate_title}`);
      }
      const card = receiptCard(
        refund.refunded_on,
        refund.counterparty_name ?? "未填写商户",
        status,
        needsReview,
        formatMoney(refund.amount_cents, refund.currency),
        meta.length ? meta : ["尚未关联原消费明细"],
        refund.currency !== ledger.base_currency
          ? formatMoney(refund.base_amount_cents, ledger.base_currency)
          : undefined,
      );
      if (needsReview) {
        const jump = node("button", "去待核对关联");
        jump.type = "button";
        jump.addEventListener("click", () => void onOpenReview());
        card.append(jump);
      }
      list.append(card);
    }
  }

  if (!list.childElementCount) {
    list.append(node("p", "当前筛选条件下暂无记录。", "muted empty-hint"));
  }
  panel.append(list);
  appendLedgerPager(
    panel,
    ledger,
    view === "incomes" ? ledger.incomes?.length ?? 0 : ledger.orphan_refunds?.length ?? 0,
    onPageChange,
  );
  return panel;
}

let detachOverviewShortcuts: (() => void) | null = null;

export async function buildOverviewPage(params: {
  selectedSpace: OverviewSpace;
  members: OverviewMember[];
  accounts: AccountItem[];
  categoryTree: CategoryTreeItem[];
  beneficiaries: BeneficiaryItem[];
  filters: OverviewFilterState;
  deps: OverviewUiDeps;
}): Promise<HTMLElement> {
  detachOverviewShortcuts?.();
  detachOverviewShortcuts = null;
  const { selectedSpace, members, accounts, categoryTree, beneficiaries, filters, deps } = params;
  const container = node("div", undefined, "overview");
  const isHousehold = selectedSpace.kind === "household";
  const base = `/api/spaces/${selectedSpace.id}`;

  const header = node("div", undefined, "overview-head");
  const titleBlock = node("div");
  titleBlock.append(
    node("h2", "收支总览", "page-title"),
    node(
      "p",
      `${selectedSpace.name} · 本位币 ${selectedSpace.base_currency} · ${selectedSpace.timezone}`,
      "muted detail",
    ),
  );
  header.append(titleBlock);
  container.append(header);

  // Onboarding container (shown ONLY when the space has 0 records total!)
  const onboardingHost = node("div");
  const dashboardHost = node("div", undefined, "overview-results");
  container.append(onboardingHost, dashboardHost);

  // Compact filter bar
  const filterPanel = node("section", undefined, "panel filter-panel");
  const quickBar = node("form", undefined, "overview-quick-bar");

  const presetRow = node("div", undefined, "preset-row");
  const presetButtons = new Map<DatePreset, HTMLButtonElement>();
  const syncPresetHighlight = () => {
    for (const [key, btn] of presetButtons) {
      btn.setAttribute("aria-pressed", String(filters.preset === key));
      btn.className = filters.preset === key ? "primary" : "";
    }
  };

  const dateFromInput = node("input");
  dateFromInput.type = "date";
  dateFromInput.name = "date_from";
  dateFromInput.value = filters.date_from;

  const dateToInput = node("input");
  dateToInput.type = "date";
  dateToInput.name = "date_to";
  dateToInput.value = filters.date_to;

  for (const [key, label] of [
    ["this_month", "本月"],
    ["last_month", "上月"],
    ["all", "全部"],
  ] as const) {
    const btn = node("button", label);
    btn.type = "button";
    btn.addEventListener("click", () => {
      const range = dateRangeForPreset(key, selectedSpace.timezone);
      filters.preset = key;
      filters.date_from = range.date_from;
      filters.date_to = range.date_to;
      filters.offset = 0;
      dateFromInput.value = filters.date_from;
      dateToInput.value = filters.date_to;
      syncPresetHighlight();
      syncAdvancedSummary();
      deps.onFiltersChange?.(overviewFiltersToRoute(filters));
      void refreshData();
    });
    presetButtons.set(key, btn);
    presetRow.append(btn);
  }
  syncPresetHighlight();

  const recordType = makeSelect("record_type", labelOptions(RECORD_TYPE_LABELS), filters.record_type);
  recordType.setAttribute("aria-label", "流水视图");
  recordType.addEventListener("change", () => {
    filters.record_type = recordType.value as RecordType;
    filters.offset = 0;
    syncSearchPlaceholder();
    deps.onFiltersChange?.(overviewFiltersToRoute(filters));
    void refreshData();
  });

  const searchInput = node("input");
  searchInput.type = "search";
  searchInput.name = "search";
  searchInput.setAttribute("aria-label", "关键词搜索");
  searchInput.title = "按 / 聚焦搜索";
  searchInput.value = filters.search;

  const reviewQuickBtn = node(
    "button",
    "仅看待核对",
    filters.reconcile_status === "needs_review" ? "primary" : "",
  );
  reviewQuickBtn.type = "button";
  reviewQuickBtn.setAttribute("aria-pressed", String(filters.reconcile_status === "needs_review"));
  reviewQuickBtn.addEventListener("click", () => {
    if (filters.reconcile_status === "needs_review") {
      filters.reconcile_status = "";
    } else {
      filters.reconcile_status = "needs_review";
      filters.exclude_needs_review = false;
      excludeCheckbox.checked = false;
    }
    reconcileSelect.value = filters.reconcile_status;
    reviewQuickBtn.className = filters.reconcile_status === "needs_review" ? "primary" : "";
    reviewQuickBtn.setAttribute("aria-pressed", String(filters.reconcile_status === "needs_review"));
    filters.offset = 0;
    deps.onFiltersChange?.(overviewFiltersToRoute(filters));
    void refreshData();
  });

  const applyBtn = node("button", "查询", "primary");
  applyBtn.type = "submit";

  quickBar.append(presetRow, recordType, searchInput, reviewQuickBtn, applyBtn);

  // Advanced filters collapsed by default!
  const advancedDetails = node("details", undefined, "advanced-filters");
  const advancedSummary = node("summary", "高级筛选");
  const advancedForm = node("div", undefined, "filter-form");

  const categorySelect = makeSelect(
    "category_id",
    [{ value: "", label: "全部分类" }, ...categoryOptions(categoryTree, true)],
    filters.category_id,
  );
  const settlementSelect = makeSelect(
    "settlement_role",
    [{ value: "", label: "全部" }, ...labelOptions(SETTLEMENT_ROLE_LABELS)],
    filters.settlement_role,
  );
  const beneficiarySelect = makeSelect(
    "beneficiary_id",
    [{ value: "", label: "全部" }, ...beneficiaryOptions(beneficiaries, true)],
    filters.beneficiary_id,
  );
  const detailSelect = makeSelect(
    "detail_status",
    [{ value: "", label: "全部" }, ...labelOptions(DETAIL_STATUS_LABELS)],
    filters.detail_status,
  );
  const fundingSelect = makeSelect(
    "funding_account_id",
    [
      { value: "", label: "全部资金账户" },
      ...accounts
        .filter((a) => a.account_kind === "funding_account")
        .map((a) => ({ value: a.id, label: a.is_archived ? `${a.name}（已归档）` : a.name })),
    ],
    filters.funding_account_id,
  );
  const channelSelect = makeSelect(
    "channel_account_id",
    [
      { value: "", label: "全部支付渠道" },
      ...accounts
        .filter((a) => a.account_kind === "payment_channel")
        .map((a) => ({ value: a.id, label: a.is_archived ? `${a.name}（已归档）` : a.name })),
    ],
    filters.channel_account_id,
  );
  const payerSelect = makeSelect(
    "payer_user_id",
    [{ value: "", label: "全部付款人" }, ...members.map((m) => ({ value: m.user_id, label: m.display_name }))],
    filters.payer_user_id,
  );
  const accountingSelect = makeSelect(
    "accounting_type",
    [
      { value: "", label: "全部口径" },
      { value: "daily_expense", label: "日常消费" },
      { value: "consumable_purchase", label: "消耗品" },
      { value: "reimbursable_advance", label: "可报销垫付" },
      { value: "asset_purchase", label: "固定资产" },
    ],
    filters.accounting_type,
  );
  const reconcileSelect = makeSelect(
    "reconcile_status",
    [
      { value: "", label: "全部状态" },
      { value: "reconciled", label: "已核对" },
      { value: "needs_review", label: "待核对" },
    ],
    filters.reconcile_status,
  );
  const basisSelect = makeSelect(
    "reimbursement_basis",
    [
      { value: "submitted_and_reimbursed", label: "已提交+已打款（默认）" },
      { value: "reimbursed_only", label: "仅已打款" },
    ],
    filters.reimbursement_basis,
  );
  const excludeCheckbox = node("input");
  excludeCheckbox.type = "checkbox";
  excludeCheckbox.name = "exclude_needs_review";
  excludeCheckbox.checked = filters.exclude_needs_review;
  const excludeLabel = node("label", undefined, "checkbox-field");
  excludeLabel.append(excludeCheckbox, document.createTextNode("汇总中排除待核对"));

  const resetBtn = node("button", "重置筛选");
  resetBtn.type = "button";

  advancedForm.append(
    labeled("开始日期", dateFromInput),
    labeled("结束日期", dateToInput),
    labeled("支出分类", categorySelect),
    labeled("资金账户", fundingSelect),
    labeled("支付渠道", channelSelect),
    labeled("消费口径", accountingSelect),
    labeled("核对状态", reconcileSelect),
    labeled("付款角色", settlementSelect),
    labeled("消费人", beneficiarySelect),
    labeled("明细状态", detailSelect),
    ...(isHousehold ? [labeled("付款人", payerSelect)] : []),
    labeled("报销口径", basisSelect),
    excludeLabel,
    resetBtn,
  );
  advancedDetails.append(advancedSummary, advancedForm);

  function syncAdvancedSummary() {
    const activeCount = countAdvancedFilters(filters);
    advancedSummary.textContent = activeCount > 0 ? `高级筛选（已选 ${activeCount} 项）` : "高级筛选";
  }
  syncAdvancedSummary();
  if (countAdvancedFilters(filters) > 0) advancedDetails.open = true;

  function syncSearchPlaceholder() {
    searchInput.placeholder =
      filters.record_type === "expenses"
        ? "搜索商品 / 商户 / 备注"
        : filters.record_type === "incomes"
          ? "搜索收入标题 / 来源"
          : "搜索退款单号 / 商户";
  }
  syncSearchPlaceholder();

  const syncFromControls = () => {
    if (dateFromInput.value !== filters.date_from || dateToInput.value !== filters.date_to) {
      filters.preset = dateFromInput.value || dateToInput.value ? "custom" : "all";
      syncPresetHighlight();
    }
    filters.date_from = dateFromInput.value;
    filters.date_to = dateToInput.value;
    filters.category_id = categorySelect.value;
    filters.settlement_role = settlementSelect.value;
    filters.beneficiary_id = beneficiarySelect.value;
    filters.detail_status = detailSelect.value;
    filters.funding_account_id = fundingSelect.value;
    filters.channel_account_id = channelSelect.value;
    filters.payer_user_id = isHousehold ? payerSelect.value : "";
    filters.accounting_type = accountingSelect.value;
    filters.reconcile_status = reconcileSelect.value;
    filters.reimbursement_basis = basisSelect.value as ReimbursementBasis;
    filters.exclude_needs_review = excludeCheckbox.checked;
    filters.search = searchInput.value;
    filters.offset = 0;
    reviewQuickBtn.className = filters.reconcile_status === "needs_review" ? "primary" : "";
    reviewQuickBtn.setAttribute("aria-pressed", String(filters.reconcile_status === "needs_review"));
    syncAdvancedSummary();
  };

  quickBar.append(advancedDetails);
  quickBar.addEventListener("submit", (event) => {
    event.preventDefault();
    syncFromControls();
    deps.onFiltersChange?.(overviewFiltersToRoute(filters));
    void refreshData();
  });

  resetBtn.addEventListener("click", () => {
    const fresh = createDefaultOverviewFilters(selectedSpace.timezone);
    Object.assign(filters, fresh, { record_type: filters.record_type });
    dateFromInput.value = filters.date_from;
    dateToInput.value = filters.date_to;
    categorySelect.value = "";
    settlementSelect.value = "";
    beneficiarySelect.value = "";
    detailSelect.value = "";
    fundingSelect.value = "";
    channelSelect.value = "";
    payerSelect.value = "";
    accountingSelect.value = "";
    reconcileSelect.value = "";
    basisSelect.value = filters.reimbursement_basis;
    searchInput.value = "";
    excludeCheckbox.checked = false;
    reviewQuickBtn.className = "";
    reviewQuickBtn.setAttribute("aria-pressed", "false");
    syncPresetHighlight();
    syncAdvancedSummary();
    deps.onFiltersChange?.(overviewFiltersToRoute(filters));
    void refreshData();
  });

  filterPanel.append(quickBar);
  const resultsRegion = node("div", undefined, "overview-results");
  const ledgerRegion = node("div");
  dashboardHost.append(filterPanel, resultsRegion, ledgerRegion);

  const accountNames = new Map(accounts.map((entry) => [entry.id, entry.name]));
  const beneficiaryNames = new Map(beneficiaries.map((entry) => [entry.id, entry.name]));

  let requestSeq = 0;

  async function spaceHasAnyRecords(summary: SpendingSummaryResponse, ledger: QueryLedgerResponse): Promise<boolean> {
    if (
      summary.item_count > 0 ||
      summary.total_income_base_cents > 0 ||
      summary.income_by_category.length > 0 ||
      summary.refund_count > 0 ||
      summary.unmatched_refunds_base_cents > 0 ||
      ledger.total_count > 0
    ) {
      return true;
    }
    const [allExp, allInc, allRef, allTrf] = await Promise.all([
      deps.api<{ total_count: number }>(`${base}/ledger?record_type=expenses&limit=1`).catch(() => ({ total_count: 0 })),
      deps.api<{ total_count: number }>(`${base}/ledger?record_type=incomes&limit=1`).catch(() => ({ total_count: 0 })),
      deps.api<{ total_count: number }>(`${base}/ledger?record_type=orphan_refunds&limit=1`).catch(() => ({ total_count: 0 })),
      deps.api<{ transfers: unknown[] }>(`${base}/transfers?limit=1`).catch(() => ({ transfers: [] })),
    ]);
    return allExp.total_count > 0 || allInc.total_count > 0 || allRef.total_count > 0 || allTrf.transfers.length > 0;
  }

  async function refreshData(message?: string): Promise<void> {
    const seq = ++requestSeq;
    applyBtn.disabled = true;
    resultsRegion.setAttribute("aria-busy", "true");
    ledgerRegion.setAttribute("aria-busy", "true");
    try {
      const view = filters.record_type;
      const [summary, ledger] = await Promise.all([
        deps.api<SpendingSummaryResponse>(`${base}/summary${buildQueryParams(filters, false)}`),
        deps.api<QueryLedgerResponse>(`${base}/ledger${buildQueryParams(filters, true)}`),
      ]);
      if (seq !== requestSeq) return;

      const hasAny = await spaceHasAnyRecords(summary, ledger);
      if (seq !== requestSeq) return;

      if (!hasAny) {
        dashboardHost.hidden = true;
        onboardingHost.hidden = false;
        onboardingHost.replaceChildren(
          renderOnboardingCard({
            api: deps.api,
            space: selectedSpace,
            accounts,
            onAccountsCreated: async (msg) => {
              await deps.onReloadPage(msg);
            },
            onQuickRecord: () => deps.onOpenQuickRecord("expense"),
            onGoImports: () => void deps.onOpenImports(),
            inform: deps.inform,
          }),
        );
        if (message) deps.inform(message);
        return;
      }

      onboardingHost.hidden = true;
      onboardingHost.replaceChildren();
      dashboardHost.hidden = false;

      const nodes: HTMLElement[] = [renderCoreMetrics(summary, deps.onOpenReviewQueue)];

      const hasBreakdown =
        summary.by_category.length > 0 ||
        summary.by_funding_account.length > 0 ||
        summary.credit_card_cycles.length > 0 ||
        summary.income_by_category.length > 0;
      if (hasBreakdown) {
        const split = node("div", undefined, "overview-grid");
        split.append(renderCategoryPanel(summary), renderSideSummaryPanel(summary, isHousehold));
        nodes.push(split);
      }

      const onPageChange = (nextOffset: number) => {
        filters.offset = nextOffset;
        void refreshData();
      };
      const listEl =
        view === "expenses"
          ? renderLedgerList(ledger, selectedSpace.id, isHousehold, accountNames, beneficiaryNames, deps, onPageChange)
          : renderReceipts(ledger, view, accountNames, beneficiaryNames, deps.onOpenReviewQueue, onPageChange);

      resultsRegion.replaceChildren(...nodes);
      ledgerRegion.replaceChildren(listEl);
      if (message) deps.inform(message);
    } catch (error) {
      if (seq !== requestSeq) return;
      deps.inform(error instanceof Error ? error.message : "读取收支总览失败，请稍后重试。", true);
    } finally {
      if (seq === requestSeq) {
        applyBtn.disabled = false;
        resultsRegion.setAttribute("aria-busy", "false");
        ledgerRegion.setAttribute("aria-busy", "false");
      }
    }
  }

  const onOverviewKeydown = (event: KeyboardEvent) => {
    if (!container.isConnected) {
      cleanupShortcuts();
      return;
    }
    const hasOpenDialog = Boolean(document.querySelector("dialog[open]"));
    if (
      shouldIgnoreShortcut(
        {
          defaultPrevented: event.defaultPrevented,
          isComposing: event.isComposing,
          metaKey: event.metaKey,
          ctrlKey: event.ctrlKey,
          altKey: event.altKey,
          target: event.target instanceof Element ? event.target : null,
        },
        document.activeElement,
        hasOpenDialog,
      )
    ) {
      return;
    }
    if (event.key === "/" && !dashboardHost.hidden) {
      event.preventDefault();
      searchInput.focus();
      searchInput.select();
    } else if ((event.key === "n" || event.key === "N") && !event.shiftKey) {
      event.preventDefault();
      deps.onOpenQuickRecord("expense");
    }
  };
  const cleanupShortcuts = () => {
    document.removeEventListener("keydown", onOverviewKeydown);
    if (detachOverviewShortcuts === cleanupShortcuts) detachOverviewShortcuts = null;
  };
  document.addEventListener("keydown", onOverviewKeydown);
  detachOverviewShortcuts = cleanupShortcuts;

  await refreshData();
  return container;
}
