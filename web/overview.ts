import { centsToDecimalString, parseDecimalToCents, type FundingSubtype } from "./account-payload";
import { createAttachmentSection } from "./attachments";
import { categoryOptions, type AccountItem, type BeneficiaryItem, type CategoryTreeItem } from "./dictionaries";
import {
  activeAccountOptions, beneficiaryOptions, DETAIL_STATUS_LABELS, idempotencyKeyForSubmission, INCOME_TYPE_LABELS,
  labelOptions, PAYMENT_LEG_LABELS, refundStatusLabel, SETTLEMENT_ROLE_LABELS,
  type IncomeItem, type LedgerApi, type OrphanRefund, type PaymentLeg,
} from "./bill-model";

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

const RECORD_TYPE_LABELS = { expenses: "消费明细", incomes: "收入流水", orphan_refunds: "孤儿 / 候选退款" };
type RecordType = keyof typeof RECORD_TYPE_LABELS;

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
  onSelectSpace(spaceId: string): Promise<void>;
  onOpenReviewQueue?: () => Promise<void>;
}

export const OVERVIEW_ERRORS: Readonly<Record<string, string>> = {
  invalid_settlement_role: "请选择有效的付款角色。",
  invalid_detail_status: "请选择有效的明细状态。",
  invalid_record_type: "请选择有效的流水视图。",
  invalid_income_type: "请选择有效的收入类型。",
  invalid_category_id: "请选择当前空间中对应方向的可用分类。",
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
  invalid_fx_conversion: "跨币种记账请填写有效的本位币实结金额或整数汇率。",
  income_write_conflict: "收入或相关字典已变化，请刷新后重试。",
  external_income_already_recorded: "该外部收入单号已登记。",
  incomes_unavailable: "当前空间暂不支持记录收入。",
  invalid_date_range: "起始日期不能晚于结束日期。",
  invalid_accounting_type: "请选择有效的消费口径。",
  invalid_reconcile_status: "请选择有效的核对状态。",
  invalid_reimbursement_basis: "请选择有效的报销扣减口径。",
  invalid_exclude_needs_review: "排除待核对参数无效。",
  invalid_search: "搜索关键词不能超过 200 个字符。",
  invalid_limit: "每页条数须在 1–200 之间。",
  invalid_offset: "分页偏移量无效。",
};

const ACCOUNTING_TYPE_LABEL: Record<AccountingType, string> = {
  daily_expense: "日常消费",
  consumable_purchase: "消耗品购置",
  reimbursable_advance: "可报销垫付",
  asset_purchase: "固定资产购置",
};

const FX_SOURCE_LABEL: Record<"same_currency" | "actual_settlement" | "manual_ratio", string> = {
  same_currency: "同币种",
  actual_settlement: "实际结算额",
  manual_ratio: "显式整数汇率",
};

const CURRENCY_SYMBOL: Readonly<Record<string, string>> = {
  CNY: "¥",
  USD: "$",
  EUR: "€",
  GBP: "£",
  HKD: "HK$",
  JPY: "JPY ",
};

function node<K extends keyof HTMLElementTagNameMap>(tag: K, text?: string, className?: string) {
  const element = document.createElement(tag);
  if (text !== undefined) element.textContent = text;
  if (className) element.className = className;
  return element;
}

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
    // Fall back to local date parts if the browser does not recognize the IANA timezone.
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

export function createDefaultOverviewFilters(timeZone: string): OverviewFilterState {
  const range = dateRangeForPreset("this_month", timeZone);
  return {
    preset: "this_month",
    date_from: range.date_from,
    date_to: range.date_to,
    record_type: "expenses",
    settlement_role: "",
    beneficiary_id: "",
    detail_status: "",
    category_id: "",
    funding_account_id: "",
    channel_account_id: "",
    payer_user_id: "",
    accounting_type: "",
    reconcile_status: "",
    exclude_needs_review: false,
    reimbursement_basis: "submitted_and_reimbursed",
    search: "",
    limit: 50,
    offset: 0,
  };
}

function formatMoney(cents: number, currency: string, signed = false): string {
  const negative = cents < 0;
  const decimal = centsToDecimalString(Math.abs(cents));
  const [whole = "0", frac = "00"] = decimal.split(".");
  const grouped = whole.replace(/\B(?=(\d{3})+(?!\d))/g, ",");
  const prefix = CURRENCY_SYMBOL[currency] ?? `${currency} `;
  const sign = negative ? "-" : signed && cents > 0 ? "+" : "";
  return `${sign}${prefix}${grouped}.${frac}`;
}

function formatShare(shareBps: number): string {
  const whole = Math.floor(shareBps / 100);
  const tenths = Math.floor((shareBps % 100) / 10);
  return `${whole}.${tenths}%`;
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
    const option = node("option", item.label);
    option.value = item.value;
    select.append(option);
  }
  select.value = currentValue;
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

function renderMetricsCards(summary: SpendingSummaryResponse): HTMLElement {
  const grid = node("section", undefined, "metric-grid");
  const cur = summary.base_currency;

  const dailyCard = node("article", undefined, "panel metric-card metric-primary");
  const basisCaption =
    summary.reimbursement_basis === "reimbursed_only" ? "仅已打款口径" : "已提交+已打款口径";
  dailyCard.append(
    node("p", `日常净支出（本位币 · ${basisCaption}）`, "metric-label"),
    node("p", formatMoney(summary.daily_expense_net_base_cents, cur), "metric-value"),
    node(
      "p",
      `${summary.daily_item_count} 笔 · 扣退款本金 ${formatMoney(summary.daily_expense_refunded_principal_base_cents, cur)} · 报销扣减 ${formatMoney(summary.reimbursement_deduction_base_cents, cur)}`,
      "muted detail",
    ),
  );

  const assetCard = node("article", undefined, "panel metric-card");
  assetCard.append(
    node("p", "固定资产购置（单列）", "metric-label"),
    node("p", formatMoney(summary.asset_purchase_net_base_cents, cur), "metric-value"),
    node("p", `${summary.asset_purchase_count} 笔 · 不混入日常月度支出`, "muted detail"),
  );

  const fxTone =
    summary.fx_gain_loss_base_cents > 0
      ? "metric-value tone-gain"
      : summary.fx_gain_loss_base_cents < 0
        ? "metric-value tone-loss"
        : "metric-value";
  const fxCard = node("article", undefined, "panel metric-card");
  fxCard.append(
    node("p", "退款汇差（单列）", "metric-label"),
    node("p", formatMoney(summary.fx_gain_loss_base_cents, cur, true), fxTone),
    node(
      "p",
      `${summary.refund_count} 笔退款 · 正为汇兑收益，负为汇兑损失`,
      "muted detail",
    ),
  );

  const reviewCard = node(
    "article",
    undefined,
    summary.needs_review_count > 0 ? "panel metric-card metric-warn" : "panel metric-card",
  );
  reviewCard.append(
    node("p", "待核对明细", "metric-label"),
    node("p", formatMoney(summary.needs_review_net_base_cents, cur), "metric-value"),
    node(
      "p",
      summary.needs_review_count > 0
        ? `${summary.needs_review_count} 笔 · ${summary.exclude_needs_review ? "已从汇总排除" : "已纳入汇总统计"}`
        : "当前筛选范围内无待核对记录",
      "muted detail",
    ),
  );

  grid.append(
    dailyCard,
    assetCard,
    metricCard("明细净支出", formatMoney(summary.total_all_items_net_base_cents, cur)),
    metricCard("未匹配退款冲减", formatMoney(-summary.unmatched_refunds_base_cents, cur, true)),
    metricCard("区间总净支出", formatMoney(summary.total_net_expense_base_cents, cur, true)),
    fxCard,
    reviewCard,
  );
  return grid;
}

function renderNeedsReviewBanner(
  summary: SpendingSummaryResponse,
  filters: OverviewFilterState,
  onQuickReview: () => void,
  onOpenReviewQueue?: () => Promise<void>,
): HTMLElement | null {
  if (summary.needs_review_count === 0) return null;
  const banner = node("section", undefined, "review-banner");
  const textBox = node("div");
  const stateHint = summary.exclude_needs_review ? "已从当前统计排除" : "已默认纳入统计（不丢单）";
  textBox.append(
    node(
      "strong",
      `待核对提醒：存在 ${summary.needs_review_count} 笔待核对明细，净额 ${formatMoney(summary.needs_review_net_base_cents, summary.base_currency)}`,
    ),
    node("span", `${stateHint}，可前往待核对队列集中修正或就地筛选。`, "detail muted"),
  );
  const actions = node("div", undefined, "actions");
  if (onOpenReviewQueue) {
    const queueBtn = node("button", "前往待核对队列", "primary");
    queueBtn.type = "button";
    queueBtn.addEventListener("click", () => void onOpenReviewQueue());
    actions.append(queueBtn);
  }
  const btn = node(
    "button",
    filters.reconcile_status === "needs_review" ? "查看全部状态流水" : "仅看待核对流水",
    !onOpenReviewQueue && filters.reconcile_status !== "needs_review" ? "primary" : "",
  );
  btn.type = "button";
  btn.addEventListener("click", onQuickReview);
  actions.append(btn);
  banner.append(textBox, actions);
  return banner;
}

function renderCategoryAndTypePanel(summary: SpendingSummaryResponse): HTMLElement {
  const panel = node("section", undefined, "panel");
  panel.append(node("h2", "分类汇总与消费口径"));
  const cur = summary.base_currency;

  const typeBar = node("div", undefined, "type-chips");
  for (const row of summary.by_accounting_type) {
    const chip = node("div", undefined, row.included_in_daily_total ? "type-chip" : "type-chip chip-muted");
    const chipDetails = [`${row.item_count} 笔`];
    if (row.reimbursement_deduction_base_cents > 0) {
      chipDetails.push(`报销扣减 ${formatMoney(row.reimbursement_deduction_base_cents, cur)}`);
    }
    if (!row.included_in_daily_total) chipDetails.push("单列");
    chip.append(
      node("span", ACCOUNTING_TYPE_LABEL[row.accounting_type], "chip-title"),
      node("strong", formatMoney(row.net_base_cents, cur)),
      node("span", chipDetails.join(" · "), "muted detail"),
    );
    typeBar.append(chip);
  }
  panel.append(typeBar);

  if (summary.by_category.length === 0) {
    panel.append(node("p", "当前筛选条件下暂无分类支出记录。", "muted empty-hint"));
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
            `${child.category_name} ${formatMoney(child.net_base_cents, cur)} (${formatShare(child.share_bps)})`,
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

function renderCardsAndDimensionsPanel(
  summary: SpendingSummaryResponse,
  isHousehold: boolean,
): HTMLElement {
  const column = node("div", undefined, "overview-side");
  const cur = summary.base_currency;

  if (summary.credit_card_cycles.length > 0) {
    const ccPanel = node("section", undefined, "panel");
    ccPanel.append(
      node("h2", "信用卡当期账单消费"),
      node("p", `按空间时区基准日 ${summary.as_of_on} 推算当前账单周期`, "muted detail"),
    );
    const list = node("ul", undefined, "cycle-list");
    for (const card of summary.credit_card_cycles) {
      const li = node("li", undefined, "cycle-item");
      const top = node("div", undefined, "bar-header");
      top.append(
        node("strong", card.account_name),
        node("strong", formatMoney(card.net_base_cents, cur), "bar-amount"),
      );
      const windowText = `周期 ${card.cycle_start_on} ~ ${card.cycle_end_on}（账单日 ${card.billing_day} 号${card.due_on ? ` · 还款日 ${card.due_on}` : ""}）`;
      const detailParts = [
        `消费总额 ${formatMoney(card.gross_base_cents, cur)}`,
        `退款本金 ${formatMoney(card.refunded_principal_base_cents, cur)}`,
        `${card.item_count} 笔`,
      ];
      if (card.asset_purchase_net_base_cents > 0) {
        detailParts.push(`含资产 ${formatMoney(card.asset_purchase_net_base_cents, cur)}`);
      }
      if (card.needs_review_count > 0) {
        detailParts.push(`${card.needs_review_count} 笔待核对`);
      }
      li.append(
        top,
        node("span", windowText, "muted detail"),
        node("span", detailParts.join(" · "), "muted detail"),
      );
      list.append(li);
    }
    ccPanel.append(list);
    column.append(ccPanel);
  }

  const dimPanel = node("section", undefined, "panel");
  dimPanel.append(node("h2", "账户、渠道与付款人"));

  const renderDimGroup = (
    title: string,
    rows: Array<{ name: string; net: number; assetNet: number; count: number; assetCount: number }>,
  ) => {
    const group = node("div", undefined, "dim-group");
    group.append(node("h3", title));
    if (rows.length === 0) {
      group.append(node("p", "暂无记录", "muted detail"));
    } else {
      const ul = node("ul", undefined, "dim-list");
      for (const row of rows) {
        const li = node("li");
        const left = node("span", row.name);
        const amountParts = [formatMoney(row.net, cur)];
        if (row.assetNet > 0) {
          amountParts.push(`资产 ${formatMoney(row.assetNet, cur)}`);
        }
        const right = node("span", amountParts.join(" · "), "bar-amount");
        li.append(left, right);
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
        count: row.item_count,
        assetCount: row.asset_purchase_count,
      })),
    ),
    renderDimGroup(
      "支付渠道",
      summary.by_payment_channel.map((row) => ({
        name: row.channel_account_name ?? "直连 / 无渠道",
        net: row.net_base_cents,
        assetNet: row.asset_purchase_net_base_cents,
        count: row.item_count,
        assetCount: row.asset_purchase_count,
      })),
    ),
  );

  if (isHousehold || summary.by_payer.length > 1) {
    dimPanel.append(
      renderDimGroup(
        "付款人",
        summary.by_payer.map((row) => ({
          name: row.payer_display_name ?? "未指定付款人",
          net: row.net_base_cents,
          assetNet: row.asset_purchase_net_base_cents,
          count: row.item_count,
          assetCount: row.asset_purchase_count,
        })),
      ),
    );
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
  head.append(
    node("h2", "消费明细"),
    node("span", `共 ${ledger.total_count} 条明细`, "muted detail"),
  );
  panel.append(head);

  if (ledger.items.length === 0) {
    panel.append(node("p", "当前筛选条件下没有匹配的收支明细。", "muted empty-hint"));
  }

  const list = node("div", undefined, "ledger-list");
  for (const item of ledger.items) {
    const details = node("details", undefined, "ledger-item");
    const summaryEl = node("summary", undefined, "ledger-row");

    const mainCol = node("div", undefined, "ledger-row-main");
    const titleLine = node("div", undefined, "ledger-title-line");
    titleLine.append(
      node("span", item.paid_on, "date-pill"),
      node("strong", item.title),
    );
    if (item.merchant_name && item.merchant_name !== item.title) {
      titleLine.append(node("span", `@ ${item.merchant_name}`, "muted"));
    }

    const metaLine = node("div", undefined, "ledger-meta-line");
    const categoryPath = item.parent_category_name
      ? `${item.parent_category_name} / ${item.category_name}`
      : item.category_name;
    const fundingCount = item.payment_legs?.filter((leg) => leg.leg_type === "funding_account").length ?? 0;
    const fundingName = item.funding_account_name ?? (fundingCount > 0 ? "多资金腿"
      : item.payment.amount_cents === 0 ? "零自费" : "待补账户");
    const payPath = `${item.channel_account_name ?? "直连"} → ${fundingName}`;
    const metaParts = [categoryPath, payPath];
    if (item.beneficiary_id) metaParts.push(`消费人 / 受益人：${beneficiaryNames.get(item.beneficiary_id) ?? "未命名受益人"}`);
    if (isHousehold && item.payer_display_name) {
      metaParts.push(`付款人：${item.payer_display_name}`);
    }
    metaLine.append(node("span", metaParts.join(" · "), "muted detail"));

    const badges = node("div", undefined, "badge-row");
    badges.append(
      node(
        "span",
        ACCOUNTING_TYPE_LABEL[item.accounting_type],
        item.accounting_type === "asset_purchase" ? "badge badge-asset" : "badge",
      ),
    );
    if (item.reconcile_status === "needs_review") {
      badges.append(node("span", "待核对", "badge badge-warn"));
    }
    badges.append(node("span", SETTLEMENT_ROLE_LABELS[item.settlement_role ?? "self"], "badge badge-info"));
    if (item.detail_status === "summary_only") badges.append(node("span", "占位摘要", "badge badge-warn"));
    if (item.promo_unsplit) badges.append(node("span", "优惠未拆分", "badge badge-warn"));
    for (const leg of item.payment_legs ?? []) {
      const parts = [PAYMENT_LEG_LABELS[leg.leg_type]];
      if (leg.funding_account_id) parts.push(accountNames.get(leg.funding_account_id) ?? "未命名账户");
      if (leg.label) parts.push(leg.label);
      parts.push(formatMoney(leg.amount_cents, item.payment.currency));
      badges.append(node("span", parts.join(" · "), "badge"));
    }
    if (item.is_estimated) {
      badges.append(node("span", "估算明细", "badge badge-warn"));
    }
    if (item.allocation_frozen) {
      badges.append(node("span", "分摊已冻结", "badge"));
    }
    if (item.payment.order_count > 1) {
      badges.append(node("span", `合并支付 ×${item.payment.order_count} 订单`, "badge badge-info"));
    }
    if (item.refunds.length > 0) {
      badges.append(node("span", `已退款 ${item.refunds.length} 笔`, "badge badge-info"));
    }

    mainCol.append(titleLine, metaLine, badges);

    const amountCol = node("div", undefined, "ledger-row-amount");
    amountCol.append(node("strong", formatMoney(item.net_base_cents, item.base_currency)));
    if (item.order_currency !== item.base_currency) {
      amountCol.append(
        node("span", `原币 ${formatMoney(item.allocated_order_cents, item.order_currency)}`, "muted detail"),
      );
    }
    if (item.refunded_principal_base_cents > 0 || item.reimbursement_deduction_base_cents > 0) {
      const subParts = [`原分摊 ${formatMoney(item.allocated_base_cents, item.base_currency)}`];
      if (item.refunded_principal_base_cents > 0) {
        subParts.push(`退本金 ${formatMoney(item.refunded_principal_base_cents, item.base_currency)}`);
      }
      if (item.reimbursement_deduction_base_cents > 0) {
        subParts.push(`报销扣减 ${formatMoney(item.reimbursement_deduction_base_cents, item.base_currency)}`);
      }
      amountCol.append(node("span", subParts.join(" · "), "muted detail"));
    }

    summaryEl.append(mainCol, amountCol);

    const body = node("div", undefined, "ledger-detail-body");
    const grid = node("div", undefined, "detail-grid");

    const itemCard = node("div", undefined, "detail-box");
    itemCard.append(
      node("h3", "明细与分摊拆解"),
      detailRow("数量", String(item.quantity)),
      detailRow("原币毛额", formatMoney(item.gross_order_cents, item.order_currency)),
      detailRow("订单分摊折扣", formatMoney(item.allocated_discount_cents, item.order_currency)),
      detailRow("订单分摊运费", formatMoney(item.allocated_shipping_cents, item.order_currency)),
      detailRow("订单原币分摊", formatMoney(item.allocated_order_cents, item.order_currency)),
      detailRow("支付币分摊", formatMoney(item.allocated_payment_cents, item.payment_currency)),
      detailRow("本位币分摊", formatMoney(item.allocated_base_cents, item.base_currency)),
      detailRow("累计退款本金", formatMoney(item.refunded_principal_base_cents, item.base_currency)),
      detailRow("有效报销扣减", formatMoney(item.reimbursement_deduction_base_cents, item.base_currency)),
      detailRow("净支出（本位币）", formatMoney(item.net_base_cents, item.base_currency)),
    );
    if (item.note) itemCard.append(detailRow("明细备注", item.note));

    const payCard = node("div", undefined, "detail-box");
    const fxInfo =
      item.payment.fx_rate_num !== null && item.payment.fx_rate_den !== null
        ? `${FX_SOURCE_LABEL[item.payment.fx_source]} (${item.payment.fx_rate_num}/${item.payment.fx_rate_den})`
        : FX_SOURCE_LABEL[item.payment.fx_source];
    payCard.append(
      node("h3", "所属订单与合并支付"),
      detailRow("商户", item.order.merchant_name),
      detailRow("下单日期", item.order.ordered_on),
      detailRow("支付日期", item.payment.paid_on),
      detailRow("支付实付", formatMoney(item.payment.amount_cents, item.payment.currency)),
      detailRow("本位币实结", formatMoney(item.payment.base_amount_cents, item.base_currency)),
      detailRow("汇率折算方式", fxInfo),
      detailRow("同支付订单数", `${item.payment.order_count} 笔`),
    );
    if (item.payment.platform_discount_cents > 0) {
      payCard.append(
        detailRow("平台立减", formatMoney(item.payment.platform_discount_cents, item.payment.currency)),
      );
    }
    if (item.payment.platform_fee_cents > 0) {
      payCard.append(
        detailRow("平台手续费", formatMoney(item.payment.platform_fee_cents, item.payment.currency)),
      );
    }
    if (item.payment.external_payment_no) {
      payCard.append(detailRow("外部支付单号", item.payment.external_payment_no));
    }
    if (item.order.external_order_no) {
      payCard.append(detailRow("外部订单号", item.order.external_order_no));
    }
    if (item.payment.reconcile_note) {
      payCard.append(detailRow("核对说明", item.payment.reconcile_note));
    }

    grid.append(itemCard, payCard);
    body.append(grid);

    const refundBox = node("div", undefined, "detail-box refund-box");
    refundBox.append(node("h3", `关联退款记录（${item.refunds.length}）`));
    if (item.refunds.length === 0) {
      refundBox.append(node("p", "暂无关联退款记录。", "muted detail"));
    } else {
      const rList = node("ul", undefined, "refund-list");
      for (const refund of item.refunds) {
        const li = node("li");
        const rMain = node(
          "span",
          `${refund.refunded_on} · 退原币 ${formatMoney(refund.amount_cents, refund.currency)} · 扣本金 ${formatMoney(refund.principal_base_cents, item.base_currency)} · 实退 ${formatMoney(refund.base_amount_cents, item.base_currency)}`,
        );
        const fxLabel = node(
          "span",
          `汇差 ${formatMoney(refund.fx_gain_loss_base_cents, item.base_currency, true)}`,
          refund.fx_gain_loss_base_cents > 0
            ? "tone-gain"
            : refund.fx_gain_loss_base_cents < 0
              ? "tone-loss"
              : "muted",
        );
        li.append(rMain, fxLabel);
        if (refund.external_refund_no || refund.note) {
          const extra = [
            refund.external_refund_no ? `单号 ${refund.external_refund_no}` : "",
            refund.note ?? "",
          ]
            .filter(Boolean)
            .join(" · ");
          li.append(node("span", extra, "muted detail"));
        }
        rList.append(li);
      }
      refundBox.append(rList);
    }
    body.append(refundBox);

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
      if (details.open) {
        void attachmentsSection.ensureLoaded();
      }
    });

    details.append(summaryEl, body);
    list.append(details);
  }
  panel.append(list);

  appendLedgerPager(panel, ledger, ledger.items.length, onPageChange);
  return panel;
}

function appendLedgerPager(
  panel: HTMLElement, ledger: QueryLedgerResponse, rowCount: number, onPageChange: (offset: number) => void,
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

    pager.append(
      node("span", `显示第 ${from}–${to} 条，共 ${ledger.total_count} 条`, "muted detail"),
      (() => {
        const btns = node("div", undefined, "actions");
        btns.append(prevBtn, nextBtn);
        return btns;
      })(),
    );
    panel.append(pager);
  }
}

function metricCard(label: string, value: string) {
  const card = node("article", undefined, "panel metric-card");
  card.append(node("p", label, "metric-label"), node("p", value, "metric-value"));
  return card;
}

function renderIncomeSummary(summary: SpendingSummaryResponse) {
  const currency = summary.base_currency;
  const panel = node("section", undefined, "panel");
  panel.append(node("h2", "收入与收支结余"));
  const kpis = node("div", undefined, "metric-grid");
  kpis.append(
    metricCard("总收入", formatMoney(summary.total_income_base_cents, currency)),
    metricCard("收支结余", formatMoney(summary.net_balance_base_cents, currency, true)),
    metricCard("经营性收入合计（经常性收入与理财收益）", formatMoney(summary.operating_income_base_cents, currency)),
  );
  panel.append(kpis);
  const types = node("div", undefined, "detail-box");
  for (const type of Object.keys(INCOME_TYPE_LABELS) as Array<keyof typeof INCOME_TYPE_LABELS>) {
    types.append(detailRow(INCOME_TYPE_LABELS[type], formatMoney(summary[`${type}_base_cents`], currency)));
  }
  panel.append(types);
  if (summary.income_needs_review_count > 0) {
    panel.append(node("p", `待核对收入 ${summary.income_needs_review_count} 笔 · ${formatMoney(summary.income_needs_review_base_cents, currency)} · ${summary.exclude_needs_review ? "已排除" : "已纳入汇总"}`, "review-block-hint"));
  }

  const categories = node("ul", undefined, "refund-list");
  function categoryRow(category: IncomeCategorySummary, child = false) {
    const row = node("li");
    row.append(
      node("span", `${child ? "└ " : ""}${category.category_name} · ${category.income_count} 笔`),
      node("span", `${formatShare(category.share_bps)} · ${formatMoney(category.income_base_cents, currency)}`),
    );
    return row;
  }
  for (const category of summary.income_by_category) {
    categories.append(categoryRow(category));
    for (const child of category.children ?? []) categories.append(categoryRow(child, true));
  }
  if (!categories.childElementCount) categories.append(node("li", "当前区间无收入分类数据。", "muted"));
  panel.append(node("h3", "收入分类占比"), categories);
  return panel;
}

function renderExpenseGroups(summary: SpendingSummaryResponse, beneficiaryNames: ReadonlyMap<string, string>) {
  const panel = node("section", undefined, "panel");
  panel.append(node("h2", "支出分组"));
  const grid = node("div", undefined, "detail-grid");
  function groupList<T extends ExpenseGroup>(heading: string, rows: T[], label: (row: T) => string) {
    const column = node("div", undefined, "detail-box");
    column.append(node("h3", heading));
    for (const row of rows) {
      column.append(detailRow(`${label(row)} · ${row.item_count} 笔`,
        formatMoney(row.net_base_cents, summary.base_currency)));
    }
    if (!rows.length) column.append(node("p", "暂无数据。", "muted"));
    return column;
  }
  grid.append(
    groupList("按付款角色", summary.by_settlement_role, (row) => SETTLEMENT_ROLE_LABELS[row.settlement_role]),
    groupList("按消费人 / 受益人", summary.by_beneficiary, (row) =>
      row.beneficiary_id ? beneficiaryNames.get(row.beneficiary_id) ?? "未命名受益人" : "未指定"),
  );
  panel.append(grid);
  return panel;
}

function renderReceipts(
  ledger: QueryLedgerResponse,
  view: Exclude<RecordType, "expenses">,
  accountNames: ReadonlyMap<string, string>,
  beneficiaryNames: ReadonlyMap<string, string>,
  onOpenReview: OverviewUiDeps["onOpenReviewQueue"],
  onPageChange: (offset: number) => void,
) {
  const panel = node("section", undefined, "panel");
  panel.append(node("h2", RECORD_TYPE_LABELS[view]));
  const list = node("div", undefined, "ledger-list");

  function receiptCard(date: string, title: string, state: string, needsReview: boolean,
    amount: string, meta: string[], baseAmount?: string) {
    const card = node("article", undefined, "review-card");
    const top = node("div", undefined, "ledger-row");
    const main = node("div", undefined, "ledger-row-main");
    const titleLine = node("div", undefined, "ledger-title-line");
    titleLine.append(node("span", date, "date-pill"), node("strong", title),
      node("span", state, needsReview ? "badge badge-warn" : "badge"));
    main.append(titleLine, node("p", meta.join(" · "), "muted detail"));
    const amounts = node("div", undefined, "ledger-row-amount");
    amounts.append(node("strong", amount));
    if (baseAmount) amounts.append(node("span", `本位币 ${baseAmount}`, "muted detail"));
    top.append(main, amounts);
    card.append(top);
    return card;
  }

  if (view === "incomes") {
    for (const income of ledger.incomes ?? []) {
      const needsReview = income.reconcile_status === "needs_review";
      const category = [income.parent_category_name, income.category_name].filter(Boolean).join(" / ");
      const account = income.destination_account_id
        ? accountNames.get(income.destination_account_id) ?? "未命名账户" : "待补账户";
      const beneficiary = income.beneficiary_id
        ? beneficiaryNames.get(income.beneficiary_id) ?? "未命名受益人" : "未指定";
      list.append(receiptCard(income.received_on, income.title, needsReview ? "待核对" : "已核对",
        needsReview, formatMoney(income.amount_cents, income.currency),
        [INCOME_TYPE_LABELS[income.income_type], category, `对方：${income.counterparty_name}`,
          `入账：${account}`, `受益人：${beneficiary}`],
        income.currency !== ledger.base_currency ? formatMoney(income.base_amount_cents, ledger.base_currency) : undefined));
    }
  } else {
    for (const refund of ledger.orphan_refunds ?? []) {
      const status = refundStatusLabel(refund);
      const needsReview = refund.reconcile_status === "needs_review";
      const meta = [`规范化原单号：${refund.original_external_order_no ?? "未提供"}`];
      if (refund.external_refund_no) meta.push(`退款单号：${refund.external_refund_no}`);
      if (refund.candidate_order_item_id) {
        meta.push(`候选明细：${refund.candidate_title ?? refund.candidate_order_item_id}`);
        if (refund.candidate_merchant_name) meta.push(refund.candidate_merchant_name);
        if (refund.candidate_currency && refund.candidate_allocated_order_cents !== null) {
          meta.push(formatMoney(refund.candidate_allocated_order_cents, refund.candidate_currency));
        }
      }
      const card = receiptCard(refund.refunded_on, refund.counterparty_name ?? "对方未提供", status, needsReview,
        formatMoney(refund.amount_cents, refund.currency), meta,
        refund.currency !== ledger.base_currency ? formatMoney(refund.base_amount_cents, ledger.base_currency) : undefined);
      if (needsReview && onOpenReview) {
        const jump = node("button", "前往待核对处理");
        jump.type = "button";
        jump.addEventListener("click", () => void onOpenReview());
        card.append(jump);
      }
      list.append(card);
    }
  }
  if (!list.childElementCount) list.append(node("p", "当前筛选条件下没有匹配的流水。", "muted empty-hint"));
  panel.append(list);
  appendLedgerPager(panel, ledger,
    view === "incomes" ? ledger.incomes?.length ?? 0 : ledger.orphan_refunds?.length ?? 0, onPageChange);
  return panel;
}

function renderIncomeForm(
  space: OverviewSpace, accounts: AccountItem[], incomeCategories: CategoryTreeItem[],
  beneficiaries: BeneficiaryItem[], deps: OverviewUiDeps, refresh: (message: string) => Promise<void>,
) {
  const details = node("details", undefined, "inline-edit");
  details.append(node("summary", "记录收入"));
  const form = node("form", undefined, "filter-form");
  function input(name: string, value = "", maxLength = 200) {
    const control = node("input");
    control.name = name;
    control.defaultValue = value;
    control.maxLength = maxLength;
    return control;
  }
  const title = input("title");
  const counterparty = input("counterparty_name");
  const amount = input("amount");
  title.required = counterparty.required = amount.required = true;
  amount.inputMode = "decimal";
  const currency = input("currency", space.base_currency, 3);
  currency.required = true;
  currency.pattern = "[A-Za-z]{3}";
  const baseAmount = input("base_amount");
  baseAmount.inputMode = "decimal";
  const baseField = labeled(`本位币实结金额（${space.base_currency}）`, baseAmount);
  const date = input("received_on");
  date.type = "date";
  const type = makeSelect("income_type", labelOptions(INCOME_TYPE_LABELS), "real_income");
  const category = makeSelect("category_id", [
    { value: "", label: "选择收入分类" }, ...categoryOptions(incomeCategories),
  ], "");
  category.required = true;
  const destination = makeSelect("destination_account_id", [
    { value: "", label: "待补账户" }, ...activeAccountOptions(accounts, "funding_account"),
  ], "");
  const channel = makeSelect("channel_account_id", [
    { value: "", label: "无渠道" }, ...activeAccountOptions(accounts, "payment_channel"),
  ], "");
  const beneficiary = makeSelect("beneficiary_id", [
    { value: "", label: "未指定" }, ...beneficiaryOptions(beneficiaries),
  ], "");
  const linkedItem = input("linked_order_item_id", "", 128);
  const linkedField = labeled("关联消费明细 ID（可选）", linkedItem);
  const note = input("note", "", 500);

  function syncFields() {
    const foreign = currency.value.trim().toUpperCase() !== space.base_currency;
    baseField.hidden = !foreign;
    baseAmount.disabled = !foreign;
    baseAmount.required = foreign;
    linkedField.hidden = type.value !== "shared_recovery";
    linkedItem.disabled = linkedField.hidden;
  }
  currency.addEventListener("input", syncFields);
  type.addEventListener("change", syncFields);
  syncFields();

  const submit = node("button", "保存收入", "primary");
  submit.type = "submit";
  form.append(
    labeled("标题", title), labeled("交易对方", counterparty), labeled("收入类型", type),
    labeled("收入分类", category), labeled("入账账户", destination), labeled("支付渠道", channel),
    labeled("受益人", beneficiary), linkedField, labeled("金额", amount), labeled("币种", currency),
    baseField, labeled("入账日期（默认空间当日）", date), labeled("备注", note), submit,
  );

  let submissionKey = idempotencyKeyForSubmission();
  form.addEventListener("submit", async (event) => {
    event.preventDefault();
    if (submit.disabled) return;
    submit.disabled = true;
    deps.inform("");
    try {
      const amountCents = parseDecimalToCents(amount.value, false);
      if (!amountCents) throw new Error("收入金额必须大于零。");
      const payload = {
        title: title.value.trim(),
        counterparty_name: counterparty.value.trim(),
        income_type: type.value,
        category_id: category.value,
        destination_account_id: destination.value || null,
        channel_account_id: channel.value || null,
        beneficiary_id: beneficiary.value || null,
        ...(type.value === "shared_recovery" ? { linked_order_item_id: linkedItem.value.trim() || null } : {}),
        amount_cents: amountCents,
        currency: currency.value.trim().toUpperCase(),
        ...(baseAmount.disabled ? {} : { base_amount_cents: parseDecimalToCents(baseAmount.value, false) }),
        ...(date.value ? { received_on: date.value } : {}),
        note: note.value.trim() || null,
      };
      await deps.api(`/api/spaces/${space.id}/incomes`, "POST", payload, submissionKey(payload));
      form.reset();
      syncFields();
      details.open = false;
      submissionKey = idempotencyKeyForSubmission();
      await refresh(payload.destination_account_id ? "收入已记录。" : "收入已记录，请在待核对队列补齐入账账户。");
    } catch (error) {
      deps.inform(error instanceof Error ? error.message : "记录收入失败，请稍后重试。", true);
    } finally {
      submit.disabled = false;
    }
  });
  details.append(form);
  return details;
}

export async function buildOverviewPage(params: {
  spaces: OverviewSpace[];
  selectedSpace: OverviewSpace;
  defaultSpaceId: string | null;
  members: OverviewMember[];
  accounts: AccountItem[];
  categoryTree: CategoryTreeItem[];
  incomeCategoryTree: CategoryTreeItem[];
  beneficiaries: BeneficiaryItem[];
  filters: OverviewFilterState;
  deps: OverviewUiDeps;
}): Promise<HTMLElement> {
  const { spaces, selectedSpace, defaultSpaceId, members, accounts, categoryTree, incomeCategoryTree, beneficiaries, filters, deps } = params;
  const container = node("div", undefined, "overview");
  const isHousehold = selectedSpace.kind === "household";

  // Top header with space switcher
  const header = node("div", undefined, "overview-head");
  const titleBlock = node("div");
  titleBlock.append(
    node("h2", "收支总览与筛选", "page-title"),
    node(
      "p",
      `${selectedSpace.kind === "personal" ? "个人空间" : "家庭空间"} · 本位币 ${selectedSpace.base_currency} · 时区 ${selectedSpace.timezone}`,
      "muted detail",
    ),
  );

  const spaceSelect = makeSelect(
    "space_switcher",
    spaces.map((space) => ({
      value: space.id,
      label: `${space.name}（${space.kind === "personal" ? "个人" : "家庭"}${space.id === defaultSpaceId ? " · 默认" : ""}）`,
    })),
    selectedSpace.id,
  );
  spaceSelect.addEventListener("change", () => {
    void deps.onSelectSpace(spaceSelect.value);
  });
  header.append(titleBlock, labeled("当前空间", spaceSelect));
  container.append(header);

  // Filter bar
  const filterPanel = node("section", undefined, "panel filter-panel");
  const presetRow = node("div", undefined, "preset-row");
  const presetButtons = new Map<DatePreset, HTMLButtonElement>();

  const dateFromInput = node("input");
  dateFromInput.type = "date";
  dateFromInput.name = "date_from";
  dateFromInput.value = filters.date_from;

  const dateToInput = node("input");
  dateToInput.type = "date";
  dateToInput.name = "date_to";
  dateToInput.value = filters.date_to;

  const syncPresetHighlight = () => {
    for (const [key, btn] of presetButtons) {
      btn.setAttribute("aria-pressed", String(filters.preset === key));
      btn.className = filters.preset === key ? "primary" : "";
    }
  };

  for (const [key, label] of [
    ["this_month", "本月"],
    ["last_month", "上月"],
    ["all", "全部时间"],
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
      void refreshData();
    });
    presetButtons.set(key, btn);
    presetRow.append(btn);
  }
  syncPresetHighlight();

  const categorySelect = makeSelect("category_id", [
    { value: "", label: "全部分类" }, ...categoryOptions(categoryTree, true),
  ], filters.category_id);
  const settlementSelect = makeSelect("settlement_role", [
    { value: "", label: "全部" }, ...labelOptions(SETTLEMENT_ROLE_LABELS),
  ], filters.settlement_role);
  const beneficiarySelect = makeSelect("beneficiary_id", [
    { value: "", label: "全部" }, ...beneficiaryOptions(beneficiaries, true),
  ], filters.beneficiary_id);
  const detailSelect = makeSelect("detail_status", [
    { value: "", label: "全部" }, ...labelOptions(DETAIL_STATUS_LABELS),
  ], filters.detail_status);

  const fundingOptions = [
    { value: "", label: "全部资金账户" },
    ...accounts
      .filter((a) => a.account_kind === "funding_account")
      .map((a) => ({ value: a.id, label: a.is_archived ? `${a.name}（已归档）` : a.name })),
  ];
  const fundingSelect = makeSelect("funding_account_id", fundingOptions, filters.funding_account_id);

  const channelOptions = [
    { value: "", label: "全部支付渠道" },
    ...accounts
      .filter((a) => a.account_kind === "payment_channel")
      .map((a) => ({ value: a.id, label: a.is_archived ? `${a.name}（已归档）` : a.name })),
  ];
  const channelSelect = makeSelect("channel_account_id", channelOptions, filters.channel_account_id);

  const payerOptions = [
    { value: "", label: "全部付款人" },
    ...members.map((m) => ({ value: m.user_id, label: m.display_name })),
  ];
  const payerSelect = makeSelect("payer_user_id", payerOptions, filters.payer_user_id);

  const accountingSelect = makeSelect(
    "accounting_type",
    [
      { value: "", label: "全部口径" },
      { value: "daily_expense", label: "日常消费" },
      { value: "consumable_purchase", label: "消耗品购置" },
      { value: "reimbursable_advance", label: "可报销垫付" },
      { value: "asset_purchase", label: "固定资产购置" },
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
  basisSelect.addEventListener("change", () => {
    filters.reimbursement_basis = basisSelect.value as ReimbursementBasis;
    void refreshData();
  });

  const searchInput = node("input");
  searchInput.type = "search";
  searchInput.name = "search";
  searchInput.placeholder = "商品 / 商户 / 备注";
  searchInput.value = filters.search;

  const excludeCheckbox = node("input");
  excludeCheckbox.type = "checkbox";
  excludeCheckbox.name = "exclude_needs_review";
  excludeCheckbox.checked = filters.exclude_needs_review;
  const excludeLabel = node("label", undefined, "checkbox-field");
  excludeLabel.append(excludeCheckbox, document.createTextNode("排除待核对"));

  const applyBtn = node("button", "应用筛选", "primary");
  applyBtn.type = "submit";
  const resetBtn = node("button", "重置");
  resetBtn.type = "button";

  const filterForm = node("form", undefined, "filter-form");
  filterForm.append(
    labeled("开始日期", dateFromInput),
    labeled("结束日期", dateToInput),
    labeled("支出分类", categorySelect),
    labeled("付款角色", settlementSelect),
    labeled("消费人 / 受益人", beneficiarySelect),
    labeled("明细状态", detailSelect),
    labeled("资金账户", fundingSelect),
    labeled("支付渠道", channelSelect),
    ...(isHousehold ? [labeled("付款人", payerSelect)] : []),
    labeled("消费口径", accountingSelect),
    labeled("核对状态", reconcileSelect),
    labeled("报销口径", basisSelect),
    labeled("关键词", searchInput),
    excludeLabel,
    applyBtn,
    resetBtn,
  );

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
  };

  filterForm.addEventListener("submit", (event) => {
    event.preventDefault();
    syncFromControls();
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
    syncPresetHighlight();
    void refreshData();
  });

  filterPanel.append(presetRow, filterForm);
  container.append(filterPanel);

  const resultsRegion = node("div", undefined, "overview-results");
  container.append(resultsRegion);
  const ledgerPanel = node("section", undefined, "overview-results");
  const ledgerToolbar = node("div", undefined, "panel");
  const recordType = makeSelect("record_type", labelOptions(RECORD_TYPE_LABELS), filters.record_type);
  recordType.addEventListener("change", () => {
    filters.record_type = recordType.value as RecordType;
    filters.offset = 0;
    syncRecordType();
    void refreshData();
  });

  const incomeForm = renderIncomeForm(selectedSpace, accounts, incomeCategoryTree, beneficiaries, deps, async (message) => {
    deps.onReviewQueueChanged();
    filters.offset = 0;
    await refreshData(message);
  });
  const ledgerRegion = node("div");
  ledgerToolbar.append(labeled("流水视图", recordType), incomeForm);
  ledgerPanel.append(ledgerToolbar, ledgerRegion);
  container.append(ledgerPanel);

  function syncRecordType() {
    incomeForm.hidden = filters.record_type !== "incomes";
    searchInput.placeholder = filters.record_type === "expenses" ? "商品 / 商户 / 备注"
      : filters.record_type === "incomes" ? "标题 / 对方" : "退款单号 / 对方";
  }

  syncRecordType();
  const accountNames = new Map(accounts.map((entry) => [entry.id, entry.name]));
  const beneficiaryNames = new Map(beneficiaries.map((entry) => [entry.id, entry.name]));

  const base = `/api/spaces/${selectedSpace.id}`;
  let requestSeq = 0;

  async function refreshData(message?: string): Promise<void> {
    const seq = ++requestSeq;
    deps.inform("");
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

      const nodes: HTMLElement[] = [];
      const banner = renderNeedsReviewBanner(
        summary,
        filters,
        () => {
          if (filters.reconcile_status === "needs_review") {
            filters.reconcile_status = "";
          } else {
            filters.reconcile_status = "needs_review";
            filters.exclude_needs_review = false;
            excludeCheckbox.checked = false;
          }
          filters.record_type = "expenses";
          recordType.value = "expenses";
          syncRecordType();
          reconcileSelect.value = filters.reconcile_status;
          filters.offset = 0;
          void refreshData();
        },
        deps.onOpenReviewQueue,
      );
      if (banner) nodes.push(banner);

      nodes.push(renderMetricsCards(summary));

      const split = node("div", undefined, "overview-grid");
      split.append(
        renderCategoryAndTypePanel(summary),
        renderCardsAndDimensionsPanel(summary, isHousehold),
      );
      nodes.push(split);

      nodes.push(renderIncomeSummary(summary), renderExpenseGroups(summary, beneficiaryNames));
      const onPageChange = (nextOffset: number) => {
        filters.offset = nextOffset;
        void refreshData();
      };
      const list = view === "expenses"
        ? renderLedgerList(ledger, selectedSpace.id, isHousehold, accountNames, beneficiaryNames, deps, onPageChange)
        : renderReceipts(ledger, view, accountNames, beneficiaryNames, deps.onOpenReviewQueue, onPageChange);
      resultsRegion.replaceChildren(...nodes);
      ledgerRegion.replaceChildren(list);
      if (message) deps.inform(message);
    } catch (error) {
      if (seq !== requestSeq) return;
      const msg = error instanceof Error ? error.message : "读取收支总览失败，请稍后重试。";
      deps.inform(msg, true);
    } finally {
      if (seq === requestSeq) {
        applyBtn.disabled = false;
        resultsRegion.setAttribute("aria-busy", "false");
        ledgerRegion.setAttribute("aria-busy", "false");
      }
    }
  }

  await refreshData();
  return container;
}
