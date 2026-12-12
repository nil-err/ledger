import { reviewCenter, reviewFilters, type History } from "./review-center";
import { IMPORT_ERRORS, type ImportConflict } from "./imports";
import { centsToDecimalString, parseDecimalToCents } from "./account-payload";
import { categoryOptions, type AccountItem, type BeneficiaryItem, type CategoryTreeItem } from "./dictionaries";
import {
  activeAccountOptions, beneficiaryOptions, idempotencyKeyForSubmission, INCOME_TYPE_LABELS, PAYMENT_LEG_LABELS,
  refundStatusLabel, type IncomeItem, type LedgerApi, type OrphanRefund, type PaymentLeg,
} from "./bill-model";
import type { OrderItemCandidate } from "./reimbursements";
import type { AccountingType, OverviewSpace } from "./overview";

export type ReviewQueueType = "order_items" | "payments" | "reimbursements" | "refunds" | "incomes" | "source_conflicts";
type ReviewSectionFilter = "all" | "items" | "frozen" | "payments" | "reimbursements" | "refunds" | "incomes" | "source_conflicts";

interface Sourced { source_account_ids?: string[] }
export interface ReviewQueueOrderItem extends Sourced {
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
  base_currency: string;
  gross_order_cents: number;
  allocated_order_cents: number;
  allocated_payment_cents: number;
  allocated_base_cents: number;
  refund_basis_anchor_order_cents: number;
  refund_basis_anchor_base_cents: number;
  refunded_order_cents: number;
  refunded_principal_base_cents: number;
  allocation_frozen: boolean;
  is_estimated: boolean;
  reconcile_status: "reconciled" | "needs_review";
  item_reconcile_status: "reconciled" | "needs_review";
  order_reconcile_status: "reconciled" | "needs_review";
  payment_reconcile_status: "reconciled" | "needs_review";
  paid_on: string;
  ordered_on: string;
  note: string | null;
  reconcile_note: string | null;
  reasons: string[];
  reason_labels: string[];
  recommended_actions: string[];
}

export interface ReviewQueuePaymentItemSummary {
  order_item_id: string;
  order_id: string;
  merchant_name: string;
  title: string;
  category_id: string;
  category_name: string;
  accounting_type: AccountingType;
  order_currency: string;
  allocated_order_cents: number;
  allocated_payment_cents: number;
  allocated_base_cents: number;
  refunded_order_cents: number;
  refunded_principal_base_cents: number;
  allocation_frozen: boolean;
  is_estimated: boolean;
  reconcile_status: "reconciled" | "needs_review";
}

export interface ReviewQueuePayment extends Sourced {
  payment_id: string;
  version: number;
  paid_on: string;
  paid_at: string;
  funding_account_id: string | null;
  funding_account_name: string | null;
  payment_legs?: PaymentLeg[];
  channel_account_id: string | null;
  channel_account_name: string | null;
  external_payment_no: string | null;
  currency: string;
  base_currency: string;
  amount_cents: number;
  base_amount_cents: number;
  platform_discount_cents: number;
  platform_fee_cents: number;
  expected_payment_cents: number;
  items_allocated_payment_cents: number;
  items_allocated_base_cents: number;
  payment_diff_cents: number;
  base_diff_cents: number;
  expected_payment_diff_cents: number;
  order_count: number;
  estimated_item_count: number;
  frozen_item_count: number;
  can_confirm_reconciled: boolean;
  reconcile_status: "needs_review";
  reconcile_note: string | null;
  reasons: string[];
  reason_labels: string[];
  items: ReviewQueuePaymentItemSummary[];
}

export interface ReviewQueueReimbursementItem {
  order_item_id: string;
  order_item_title: string;
  merchant_name: string;
  paid_on: string;
  allocated_base_cents: number;
  refunded_principal_base_cents: number;
  post_refund_base_cents: number;
  claimed_base_cents: number;
  reimbursed_base_cents: number;
  over_reimbursed_base_cents: number;
  unapplied_reserved_offset_base_cents: number;
  available_over_reimbursed_base_cents: number;
  other_non_draft_claimed_base_cents: number;
  max_claimable_base_cents: number;
}

export interface ReviewQueueReimbursement {
  reimbursement_id: string;
  title: string;
  status: "draft" | "submitted" | "reimbursed" | "over_reimbursed" | "settled";
  version: number;
  claimant_user_id: string;
  claimant_display_name: string;
  base_currency: string;
  claim_excess_flagged: boolean;
  over_reimbursed_base_cents: number;
  unapplied_reserved_offset_base_cents: number;
  available_over_reimbursed_base_cents: number;
  total_claimed_base_cents: number;
  total_reimbursed_base_cents: number;
  alert_kind: "draft_claim_excess" | "submitted_claim_excess" | "over_reimbursed";
  guidance: string;
  recommended_tool: "resolve_review_item" | "manage_reimbursement";
  recommended_action: string;
  items: ReviewQueueReimbursementItem[];
}

export interface ReviewQueueResponse {
  space_id: string;
  base_currency: string;
  timezone: string;
  filter_type: ReviewQueueType | null;
  total_count: number;
  counts: {
    order_items: number;
    source_conflicts?: number;
    estimated_items: number;
    frozen_items: number;
    payments: number;
    reimbursements: number;
    claim_excess_reimbursements: number;
    over_reimbursed_reimbursements: number;
  };
  order_items: ReviewQueueOrderItem[];
  payments: ReviewQueuePayment[];
  reimbursements: ReviewQueueReimbursement[];
  refunds?: (OrphanRefund & Sourced)[];
  source_conflicts?: ImportConflict[];
  incomes?: (IncomeItem & Sourced)[];
}

interface FrozenAdjustTarget {
  order_item_id: string;
  payment_id: string;
  payment_version: number;
  paid_on: string;
  merchant_name: string;
  title: string;
  order_currency: string;
  payment_currency: string;
  base_currency: string;
  allocated_order_cents: number;
  allocated_payment_cents: number;
  allocated_base_cents: number;
  refunded_order_cents: number;
  refunded_principal_base_cents: number;
  reconcile_status: "reconciled" | "needs_review";
}

export interface ReviewUiDeps {
  api: LedgerApi;
  inform(text: string, isError?: boolean): void;
  onSelectSpace(spaceId: string): Promise<void>;
  month: string;
  onOpenMonthly(month: string): Promise<void>;
  onOpenReimbursements(): Promise<void>;
  onReviewCountChange(totalCount: number): void;
}

export const REVIEW_ERRORS: Readonly<Record<string, string>> = {
  invalid_review_type: "待核对类型筛选参数无效。",
  invalid_title: "请输入 1–200 个字符的标题。",
  invalid_refund_id: "退款记录编号无效。",
  refund_not_found: "未找到该退款记录。",
  refund_write_conflict: "退款或原单状态已变化，请刷新队列后重试。",
  external_refund_already_recorded: "原单已有相同外部退款单号。",
  order_item_not_refundable: "该消费明细当前无法回挂退款。",
  refund_currency_mismatch: "退款币种与原消费明细币种不一致。",
  refund_exceeds_allocated_order: "退款金额超过该消费明细的剩余可退金额。",
  invalid_income_id: "收入记录编号无效。",
  income_not_found: "未找到该收入记录。",
  income_write_conflict: "收入或相关字典已变化，请刷新队列后重试。",
  invalid_destination_account_id: "请选择入账资金账户。",
  invalid_expected_version: "记录版本无效，请刷新队列。",
  invalid_expected_payment_version: "支付版本无效，请刷新队列。",
  invalid_reconcile_note: "核对说明最多 500 个字符。",
  funding_account_required: "请选择有效的资金账户，支付渠道不能用作资金账户。",
  payment_funding_incomplete: "请先补齐资金账户再确认支付核对。",
  payment_funding_already_present: "该支付的资金账户已补齐，或当前状态无法补齐，请刷新队列。",
  invalid_payment_legs: "资金腿与已有优惠腿合计最多 50 条。",
  invalid_leg_type: "资金构成类型无效。",
  invalid_label: "资金腿标签最多 200 个字符。",
  invalid_payment_leg_account: "每条资金腿须选择一个不同的资金账户。",
  payment_leg_discount_or_account_mismatch: "优惠腿或资金账户与原支付不一致，请刷新队列。",
  payment_leg_amount_mismatch: "资金腿合计须等于支付实付金额。",
  payment_leg_base_amount_mismatch: "资金腿的本位币金额与原支付实付本位币金额不一致。",
  invalid_payment_id: "支付记录编号无效。",
  payment_not_found: "未找到该支付记录。",
  payment_not_reconcilable: "草稿导入中的支付记录不能直接确认核对。",
  order_item_not_found: "未找到该消费明细。",
  order_item_not_resolvable: "草稿导入中的明细不能通过待核对队列直接确认。",
  order_item_not_adjustable: "当前状态下的消费明细不允许调整分摊额。",
  frozen_allocation_requires_explicit_adjustment:
    "该明细已冻结分摊，修改分摊额请使用「冻结明细显式审计调整」并填写原因。",
  allocation_below_refunded_minimum:
    "调整后的原币分摊或本位币分摊不能低于已累计退款下限，操作已完整回滚。",
  invalid_allocation_adjustment:
    "当剩余可退原币余额归零时，剩余未退本位币本金也必须归零。",
  allocation_adjustment_conflict: "支付版本或明细状态已被并发修改，请刷新队列后重试。",
  missing_allocation_updates: "请至少提供一项分摊金额变更。",
  invalid_reason: "请填写 1–500 个字符的调整或复核原因。",
  reconcile_note_required: "确认合并支付差额时必须填写复核说明。",
  estimated_items_must_be_resolved_first:
    "该支付下仍有未转精确的估算明细，请先确认所有估算明细后再复核支付差额。",
  review_write_conflict: "支付或明细状态已被并发修改，请刷新后重试。",
  category_archived: "不能将已归档分类分配给消费明细，请选择未归档分类。",
};

const ACCOUNTING_TYPE_LABEL: Record<AccountingType, string> = {
  daily_expense: "日常消费",
  consumable_purchase: "消耗品购置",
  reimbursable_advance: "可报销垫付",
  asset_purchase: "固定资产购置",
};

const REIMB_STATUS_LABEL: Record<ReviewQueueReimbursement["status"], string> = {
  draft: "草稿",
  submitted: "已提交",
  reimbursed: "已打款",
  over_reimbursed: "超额待冲抵",
  settled: "已结清",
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

function formatMoney(cents: number, currency: string, signed = false): string {
  const negative = cents < 0;
  const decimal = centsToDecimalString(Math.abs(cents));
  const [whole = "0", frac = "00"] = decimal.split(".");
  const grouped = whole.replace(/\B(?=(\d{3})+(?!\d))/g, ",");
  const prefix = CURRENCY_SYMBOL[currency] ?? `${currency} `;
  const sign = negative ? "-" : signed && cents > 0 ? "+" : "";
  return `${sign}${prefix}${grouped}.${frac}`;
}

function labeled(text: string, control: HTMLElement): HTMLLabelElement {
  const label = node("label", text);
  label.append(control);
  return label;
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

function detailRow(label: string, value: string): HTMLDivElement {
  const item = node("div", undefined, "kv-item");
  item.append(node("span", label, "kv-label"), node("span", value, "kv-value"));
  return item;
}

function buildCategoryOptions(
  categoryTree: CategoryTreeItem[],
  currentCategoryId: string,
): Array<{ value: string; label: string }> {
  const options: Array<{ value: string; label: string }> = [];
  for (const root of categoryTree) {
    if (!root.is_archived || root.id === currentCategoryId) {
      options.push({
        value: root.id,
        label: root.is_archived ? `${root.name}（当前·已归档）` : root.name,
      });
    }
    for (const child of root.children) {
      if (!child.is_archived || child.id === currentCategoryId) {
        options.push({
          value: child.id,
          label: `└ ${child.name}${child.is_archived ? "（当前·已归档）" : ""}`,
        });
      }
    }
  }
  return options;
}

function collectFrozenTargets(data: ReviewQueueResponse): FrozenAdjustTarget[] {
  const seen = new Set<string>();
  const targets: FrozenAdjustTarget[] = [];

  for (const item of data.order_items) {
    if (!item.allocation_frozen) continue;
    seen.add(item.order_item_id);
    targets.push({
      order_item_id: item.order_item_id,
      payment_id: item.payment_id,
      payment_version: item.payment_version,
      paid_on: item.paid_on,
      merchant_name: item.merchant_name,
      title: item.title,
      order_currency: item.order_currency,
      payment_currency: item.payment_currency,
      base_currency: item.base_currency,
      allocated_order_cents: item.allocated_order_cents,
      allocated_payment_cents: item.allocated_payment_cents,
      allocated_base_cents: item.allocated_base_cents,
      refunded_order_cents: item.refunded_order_cents,
      refunded_principal_base_cents: item.refunded_principal_base_cents,
      reconcile_status: item.reconcile_status,
    });
  }

  for (const payment of data.payments) {
    for (const item of payment.items) {
      if (!item.allocation_frozen || seen.has(item.order_item_id)) continue;
      seen.add(item.order_item_id);
      targets.push({
        order_item_id: item.order_item_id,
        payment_id: payment.payment_id,
        payment_version: payment.version,
        paid_on: payment.paid_on,
        merchant_name: item.merchant_name,
        title: item.title,
        order_currency: item.order_currency,
        payment_currency: payment.currency,
        base_currency: payment.base_currency,
        allocated_order_cents: item.allocated_order_cents,
        allocated_payment_cents: item.allocated_payment_cents,
        allocated_base_cents: item.allocated_base_cents,
        refunded_order_cents: item.refunded_order_cents,
        refunded_principal_base_cents: item.refunded_principal_base_cents,
        reconcile_status: item.reconcile_status,
      });
    }
  }

  return targets;
}

export async function buildReviewPage(params: {
  spaces: OverviewSpace[];
  selectedSpace: OverviewSpace;
  defaultSpaceId: string | null;
  categoryTree: CategoryTreeItem[];
  incomeCategoryTree: CategoryTreeItem[];
  accounts: AccountItem[];
  beneficiaries: BeneficiaryItem[];
  deps: ReviewUiDeps;
}): Promise<HTMLElement> {
  const { spaces, selectedSpace, defaultSpaceId, categoryTree, incomeCategoryTree, accounts, beneficiaries, deps } = params;
  const fundingOptions = activeAccountOptions(accounts, "funding_account");
  const accountNames = new Map(accounts.map((account) => [account.id, account.name]));
  const incomeCategories = categoryOptions(incomeCategoryTree);
  let history: History;
  let recentItems: OrderItemCandidate[] = [];
  const container = node("div", undefined, "review-page");
  const base = `/api/spaces/${selectedSpace.id}`;

  const header = node("div", undefined, "overview-head");
  const titleBlock = node("div");
  titleBlock.append(
    node("h2", "待核对队列", "page-title"),
    node(
      "p",
      `${selectedSpace.kind === "personal" ? "个人空间" : "家庭空间"} · 本位币 ${selectedSpace.base_currency}`,
      "muted detail",
    ),
  );

  const controls = node("div", undefined, "actions");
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
  const refreshBtn = node("button", "刷新队列");
  refreshBtn.type = "button";
  refreshBtn.addEventListener("click", () => void refreshQueue("待核对队列已刷新。"));
  const monthly = node("button", "查看月度差异");
  monthly.type = "button";
  monthly.onclick = () => void deps.onOpenMonthly(filters?.querySelector<HTMLInputElement>("input[type=month]")?.value ?? "");
  controls.append(labeled("当前空间", spaceSelect), refreshBtn, monthly);
  header.append(titleBlock, controls);
  container.append(header);

  const bodyRegion = node("div", undefined, "review-body");
  container.append(bodyRegion);

  let filters: HTMLFormElement;
  let filtered: ReviewQueueResponse;
  let activeSection: ReviewSectionFilter = "all";
  let requestSeq = 0;

  async function runAction(button: HTMLButtonElement, task: () => Promise<string>): Promise<void> {
    deps.inform("");
    button.disabled = true;
    try {
      const successMessage = await task();
      await refreshQueue(successMessage);
    } catch (error) {
      deps.inform(error instanceof Error ? error.message : "操作失败，请稍后重试。", true);
    } finally {
      button.disabled = false;
    }
  }

  function renderSummaryStrip(data: ReviewQueueResponse, frozenCount: number): HTMLElement {
    const grid = node("section", undefined, "metric-grid");

    const totalCard = node(
      "article",
      undefined,
      data.total_count > 0 ? "panel metric-card metric-warn" : "panel metric-card metric-primary",
    );
    totalCard.append(
      node("p", "待处理总计", "metric-label"),
      node("p", `${data.total_count} 项`, "metric-value"),
      node("p", "已严格排除草稿导入（draft_import）", "muted detail"),
    );

    const itemCard = node("article", undefined, "panel metric-card");
    itemCard.append(
      node("p", "估算与待核对明细", "metric-label"),
      node("p", `${data.counts.order_items} 笔`, "metric-value"),
      node(
        "p",
        `估算明细 ${data.counts.estimated_items} 笔 · 冻结可审计调整 ${frozenCount} 笔`,
        "muted detail",
      ),
    );

    const payCard = node("article", undefined, "panel metric-card");
    payCard.append(
      node("p", "支付差额与资金账户", "metric-label"),
      node("p", `${data.counts.payments} 笔`, "metric-value"),
      node("p", "核对实付与子明细合计差额", "muted detail"),
    );

    const reimbCard = node("article", undefined, "panel metric-card");
    reimbCard.append(
      node("p", "超额报销提醒", "metric-label"),
      node("p", `${data.counts.reimbursements} 单`, "metric-value"),
      node(
        "p",
        `申报超额 ${data.counts.claim_excess_reimbursements} 单 · 已打款待冲抵 ${data.counts.over_reimbursed_reimbursements} 单`,
        "muted detail",
      ),
    );

    grid.append(totalCard, itemCard, payCard, reimbCard);
    for (const [label, count] of [
      ["孤儿 / 候选退款", data.refunds?.length ?? 0],
      ["待补入账账户", data.incomes?.length ?? 0],
      ["多源导入冲突", data.counts.source_conflicts ?? 0],
    ] as const) {
      const card = node("article", undefined, "panel metric-card");
      card.append(node("p", label, "metric-label"), node("p", `${count} 笔`, "metric-value"));
      grid.append(card);
    }
    return grid;
  }

  function renderSectionFilterBar(data: ReviewQueueResponse, frozenCount: number): HTMLElement {
    const bar = node("div", undefined, "preset-row");
    const tabs: Array<{ key: ReviewSectionFilter; label: string }> = [
      { key: "all", label: `全部分区（${data.total_count}）` },
      { key: "items", label: `估算与待核对明细（${data.order_items.length}）` },
      { key: "frozen", label: `冻结明细审计调整（${frozenCount}）` },
      { key: "payments", label: `支付差额与资金账户（${data.payments.length}）` },
      { key: "source_conflicts", label: `多源导入冲突（${data.counts.source_conflicts ?? 0}）` },
      { key: "refunds", label: `孤儿 / 候选退款（${data.refunds?.length ?? 0}）` },
      { key: "incomes", label: `待补入账账户（${data.incomes?.length ?? 0}）` },
      { key: "reimbursements", label: `超额报销提醒（${data.reimbursements.length}）` },
    ];
    for (const tab of tabs) {
      const btn = node("button", tab.label, activeSection === tab.key ? "primary" : "");
      btn.type = "button";
      btn.setAttribute("aria-pressed", String(activeSection === tab.key));
      btn.addEventListener("click", () => {
        activeSection = tab.key;
        renderData(data, filtered);
      });
      bar.append(btn);
    }
    return bar;
  }

  function renderOrderItemsSection(items: ReviewQueueOrderItem[]): HTMLElement {
    const panel = node("section", undefined, "panel");
    const head = node("div", undefined, "bar-header");
    head.append(
      node("h2", "估算与待核对明细"),
      node("span", `共 ${items.length} 笔 · 支持内联修正元数据并一键确认`, "muted detail"),
    );
    panel.append(head);

    if (items.length === 0) {
      panel.append(node("p", "暂无估算或待核对明细。", "muted empty-hint"));
      return panel;
    }

    const list = node("div", undefined, "ledger-list");
    for (const item of items) {
      const card = node("article", undefined, "review-card");

      const top = node("div", undefined, "ledger-row");
      const mainCol = node("div", undefined, "ledger-row-main");
      const titleLine = node("div", undefined, "ledger-title-line");
      titleLine.append(
        node("span", item.paid_on, "date-pill"),
        node("strong", item.title),
      );
      if (item.merchant_name && item.merchant_name !== item.title) {
        titleLine.append(node("span", `@ ${item.merchant_name}`, "muted"));
      }

      const categoryPath = item.parent_category_name
        ? `${item.parent_category_name} / ${item.category_name}`
        : item.category_name;
      const metaParts = [
        categoryPath,
        ACCOUNTING_TYPE_LABEL[item.accounting_type],
        `本位币分摊 ${formatMoney(item.allocated_base_cents, item.base_currency)}`,
      ];
      if (item.order_currency !== item.base_currency) {
        metaParts.push(`原币 ${formatMoney(item.allocated_order_cents, item.order_currency)}`);
      }
      if (item.refunded_order_cents > 0 || item.refunded_principal_base_cents > 0) {
        metaParts.push(
          `累计退款下限：原币 ${formatMoney(item.refunded_order_cents, item.order_currency)} / 本金 ${formatMoney(item.refunded_principal_base_cents, item.base_currency)}`,
        );
      }
      const metaLine = node("p", metaParts.join(" · "), "muted detail");

      const badges = node("div", undefined, "badge-row");
      if (item.is_estimated) badges.append(node("span", "估算明细", "badge badge-warn"));
      if (item.allocation_frozen) badges.append(node("span", "分摊已冻结", "badge badge-asset"));
      for (const label of item.reason_labels) {
        badges.append(node("span", label, "badge"));
      }

      mainCol.append(titleLine, metaLine, badges);
      if (item.reconcile_note) {
        mainCol.append(node("p", `支付核对说明：${item.reconcile_note}`, "muted detail"));
      }

      const rightActions = node("div", undefined, "actions");
      const confirmBtn = node("button", "确认核对", "primary");
      confirmBtn.type = "button";
      confirmBtn.addEventListener("click", () => {
        void runAction(confirmBtn, async () => {
          const res = await deps.api<{ payment_cleared: boolean }>(`${base}/review-queue/resolve`, "POST", {
            action: "resolve_item",
            order_item_id: item.order_item_id,
            expected_payment_version: item.payment_version,
          });
          return res.payment_cleared
            ? `明细「${item.title}」已确认核对，所属订单与支付告警已同步清除。`
            : `明细「${item.title}」已确认核对。`;
        });
      });
      rightActions.append(confirmBtn);
      top.append(mainCol, rightActions);

      const editDetails = node("details", undefined, "inline-edit review-inline-edit");
      editDetails.append(node("summary", "内联修正标题 / 分类 / 消费口径 / 备注"));

      const titleInput = node("input");
      titleInput.type = "text";
      titleInput.name = "title";
      titleInput.required = true;
      titleInput.maxLength = 200;
      titleInput.value = item.title;

      const categorySelect = makeSelect(
        "category_id",
        buildCategoryOptions(categoryTree, item.category_id),
        item.category_id,
      );

      const typeSelect = makeSelect(
        "accounting_type",
        [
          { value: "daily_expense", label: "日常消费" },
          { value: "consumable_purchase", label: "消耗品购置" },
          { value: "reimbursable_advance", label: "可报销垫付" },
          { value: "asset_purchase", label: "固定资产购置" },
        ],
        item.accounting_type,
      );

      const noteInput = node("input");
      noteInput.type = "text";
      noteInput.name = "note";
      noteInput.maxLength = 500;
      noteInput.placeholder = "可选明细备注";
      noteInput.value = item.note ?? "";

      const saveBtn = node("button", "保存并确认核对", "primary");
      saveBtn.type = "submit";

      const editForm = node("form", undefined, "review-inline-form");
      editForm.append(
        labeled("标题", titleInput),
        labeled("分类", categorySelect),
        labeled("消费口径", typeSelect),
        labeled("备注", noteInput),
        saveBtn,
      );
      editForm.addEventListener("submit", (event) => {
        event.preventDefault();
        void runAction(saveBtn, async () => {
          const trimmedNote = noteInput.value.trim();
          const res = await deps.api<{ payment_cleared: boolean }>(`${base}/review-queue/resolve`, "POST", {
            action: "resolve_item",
            order_item_id: item.order_item_id,
            title: titleInput.value.trim(),
            category_id: categorySelect.value,
            accounting_type: typeSelect.value,
            note: trimmedNote || null,
            expected_payment_version: item.payment_version,
          });
          return res.payment_cleared
            ? `明细「${titleInput.value.trim()}」已保存修正，所属订单与支付告警已清除。`
            : `明细「${titleInput.value.trim()}」已保存修正并确认核对。`;
        });
      });

      editDetails.append(editForm);
      card.append(top, editDetails);
      list.append(card);
    }

    panel.append(list);
    return panel;
  }

  function renderFrozenAdjustSection(targets: FrozenAdjustTarget[]): HTMLElement {
    const panel = node("section", undefined, "panel");
    const head = node("div", undefined, "bar-header");
    head.append(
      node("h2", "冻结明细显式审计调整"),
      node(
        "span",
        `共 ${targets.length} 笔 · 严格校验原币/本位币双退款下限并写入 allocation_adjustments`,
        "muted detail",
      ),
    );
    panel.append(head);

    if (targets.length === 0) {
      panel.append(node("p", "当前待核对队列中暂无需要显式审计调整的冻结明细。", "muted empty-hint"));
      return panel;
    }

    const list = node("div", undefined, "ledger-list");
    for (const target of targets) {
      const card = node("article", undefined, "review-card");
      const titleLine = node("div", undefined, "ledger-title-line");
      titleLine.append(
        node("span", target.paid_on, "date-pill"),
        node("strong", target.title),
        node("span", `@ ${target.merchant_name}`, "muted"),
        node("span", "分摊已冻结", "badge badge-asset"),
      );

      const kvBox = node("div", undefined, "detail-box review-diff-box");
      kvBox.append(
        detailRow("当前订单原币分摊", formatMoney(target.allocated_order_cents, target.order_currency)),
        detailRow("当前支付币分摊", formatMoney(target.allocated_payment_cents, target.payment_currency)),
        detailRow("当前本位币分摊", formatMoney(target.allocated_base_cents, target.base_currency)),
        detailRow("累计已退原币下限（不可低于）", formatMoney(target.refunded_order_cents, target.order_currency)),
        detailRow(
          "累计已退本位币本金下限（不可低于）",
          formatMoney(target.refunded_principal_base_cents, target.base_currency),
        ),
      );

      const orderInput = node("input");
      orderInput.type = "text";
      orderInput.name = "allocated_order";
      orderInput.required = true;
      orderInput.value = centsToDecimalString(target.allocated_order_cents);

      const paymentInput = node("input");
      paymentInput.type = "text";
      paymentInput.name = "allocated_payment";
      paymentInput.required = true;
      paymentInput.value = centsToDecimalString(target.allocated_payment_cents);

      const baseInput = node("input");
      baseInput.type = "text";
      baseInput.name = "allocated_base";
      baseInput.required = true;
      baseInput.value = centsToDecimalString(target.allocated_base_cents);

      const reasonInput = node("input");
      reasonInput.type = "text";
      reasonInput.name = "reason";
      reasonInput.required = true;
      reasonInput.maxLength = 500;
      reasonInput.placeholder = "必填：审计调整原因（例如：核对电商实付单重新分配满减）";

      const submitBtn = node("button", "提交显式审计调整", "primary");
      submitBtn.type = "submit";

      const formEl = node("form", undefined, "review-inline-form");
      formEl.append(
        labeled(`新原币分摊（${target.order_currency}）`, orderInput),
        labeled(`新支付币分摊（${target.payment_currency}）`, paymentInput),
        labeled(`新本位币分摊（${target.base_currency}）`, baseInput),
        labeled("审计调整原因（必填）", reasonInput),
        submitBtn,
      );

      formEl.addEventListener("submit", (event) => {
        event.preventDefault();
        void runAction(submitBtn, async () => {
          const nextOrder = parseDecimalToCents(orderInput.value, false);
          const nextPayment = parseDecimalToCents(paymentInput.value, false);
          const nextBase = parseDecimalToCents(baseInput.value, false);
          if (nextOrder === null || nextPayment === null || nextBase === null) {
            throw new Error("请填写有效的非负分摊金额。");
          }
          const reason = reasonInput.value.trim();
          if (!reason) throw new Error("请填写审计调整原因。");

          const res = await deps.api<{
            payment: { reconcile_status: string };
            affected_reimbursements: Array<{ id: string }>;
          }>(`${base}/review-queue/resolve`, "POST", {
            action: "adjust_frozen_allocation",
            order_item_id: target.order_item_id,
            allocated_order_cents: nextOrder,
            allocated_payment_cents: nextPayment,
            allocated_base_cents: nextBase,
            reason,
            expected_payment_version: target.payment_version,
          });
          const extra =
            res.affected_reimbursements.length > 0
              ? `，并已联动重算 ${res.affected_reimbursements.length} 张关联报销单`
              : "";
          return `已记录冻结明细「${target.title}」显式审计调整${extra}。`;
        });
      });

      card.append(titleLine, kvBox, formEl);
      list.append(card);
    }

    panel.append(list);
    return panel;
  }

  const confirmPath = `${base}/review-queue/confirm`;
  const resolvePath = `${base}/review-queue/resolve`;

  function reviewForm(label: string, fields: HTMLElement[], submitTask: () => Promise<string>) {
    const form = node("form", undefined, "review-inline-form");
    const submit = node("button", label, "primary");
    submit.type = "submit";
    form.append(...fields, submit);
    form.addEventListener("submit", (event) => {
      event.preventDefault();
      if (!submit.disabled) void runAction(submit, submitTask);
    });
    return form;
  }

  function reviewButton(label: string, task: () => Promise<string>) {
    const button = node("button", label);
    button.type = "button";
    button.addEventListener("click", () => void runAction(button, task));
    return button;
  }

  function reviewPanel(title: string, empty: string, cards: HTMLElement[]) {
    const panel = node("section", undefined, "panel");
    panel.append(node("h2", title));
    const list = node("div", undefined, "ledger-list");
    if (!cards.length) list.append(node("p", empty, "muted empty-hint"));
    list.append(...cards);
    panel.append(list);
    return panel;
  }

  function renderRefundsSection(refunds: OrphanRefund[]) {
    const cards = refunds.map((refund) => {
      const card = node("article", undefined, "review-card");
      const title = node("div", undefined, "ledger-title-line");
      title.append(
        node("span", refund.refunded_on, "date-pill"),
        node("strong", refund.counterparty_name ?? "对方未提供"),
        node("span", refundStatusLabel(refund), "badge badge-warn"),
        node("strong", formatMoney(refund.amount_cents, refund.currency)),
      );
      const meta = node("div", undefined, "detail-box");
      const accountName = (id: string | null) => id ? accountNames.get(id) ?? "未命名账户" : "未指定";
      meta.append(
        detailRow("外部退款单号", refund.external_refund_no ?? "未提供"),
        detailRow("规范化原单号", refund.original_external_order_no ?? "未提供"),
        detailRow("本位币退款额", formatMoney(refund.base_amount_cents, selectedSpace.base_currency)),
        detailRow("入账账户 / 渠道", `${accountName(refund.destination_account_id)} / ${accountName(refund.channel_account_id)}`),
      );
      if (refund.candidate_order_item_id) {
        const candidate = [refund.candidate_title ?? refund.candidate_order_item_id, refund.candidate_merchant_name];
        if (refund.candidate_currency && refund.candidate_allocated_order_cents !== null) {
          candidate.push(formatMoney(refund.candidate_allocated_order_cents, refund.candidate_currency));
        }
        meta.append(detailRow("候选消费明细", candidate.filter(Boolean).join(" · ")));
      }

      const target = makeSelect("order_item_id", [
        { value: "", label: "选择近期消费明细" },
        ...recentItems.map((entry) => ({
          value: entry.id,
          label: `${entry.paid_on} · ${entry.title}（${entry.merchant_name}）`,
        })),
      ], "");
      const manual = node("input");
      manual.name = "manual_order_item_id";
      manual.maxLength = 128;
      manual.placeholder = "可填写较早的明细 ID";
      const common = { refund_id: refund.id, expected_version: refund.version };
      const keyForLink = idempotencyKeyForSubmission();

      async function link(orderItemId: string) {
        if (!orderItemId) throw new Error("请选择消费明细或填写明细 ID。");
        const item = await deps.api<{ space_id: string; id: string; payment_version: number; title: string;
          merchant_name: string; paid_on: string; currency: string; remaining_cents: number }>(
          `${base}/review-queue/target?order_item_id=${encodeURIComponent(orderItemId)}`);
        if (item.space_id !== selectedSpace.id || item.id !== orderItemId) throw new Error("原单已变化，请重新核对。");
        if (item.currency !== refund.currency || item.remaining_cents < refund.amount_cents)
          throw new Error("原单币种不符或可退余额不足。");
        if (!card.isConnected || !window.confirm([
          `退款 ${refund.refunded_on} · ${formatMoney(refund.amount_cents, refund.currency)}`,
          `关联至 ${item.paid_on} · ${item.merchant_name} · ${item.title} · ${item.id}`,
          `可退余额 ${formatMoney(item.remaining_cents,item.currency)} → ${formatMoney(item.remaining_cents-refund.amount_cents,item.currency)}`,
          "将改按原单归属并冻结分摊，可能影响报销。确认关联？",
        ].join("\n"))) return "未关联退款。";
        const body = { ...common, action: "link_orphan_refund", order_item_id: orderItemId, expected_payment_version: item.payment_version };
        await deps.api(confirmPath, "POST", body, keyForLink(body));
        return "退款已回挂原单。";
      }

      const actions = node("div", undefined, "actions");
      if (refund.match_status === "candidate") {
        const candidateId = refund.candidate_order_item_id;
        if (candidateId) actions.append(reviewButton("确认挂接候选", () => link(candidateId)));
        actions.append(reviewButton("驳回候选", async () => {
          await deps.api(confirmPath, "POST", { ...common, action: "reject_refund_candidate" });
          return "已驳回候选，可继续选择原单。";
        }));
      } else {
        const confirm = node("button", "确认为永久跨期孤儿");
        confirm.type = "button";
        confirm.addEventListener("click", () => {
          if (!window.confirm("确认将这笔退款按退款日期计入未匹配退款冲减，并结束本次核对？")) return;
          void runAction(confirm, async () => {
            await deps.api(confirmPath, "POST", { ...common, action: "confirm_orphan_refund" });
            return "已确认永久跨期孤儿退款。";
          });
        });
        actions.append(confirm);
      }
      card.append(title, meta, actions, reviewForm("回挂原单", [
        labeled("近期消费明细", target), labeled("手动指定消费明细 ID（优先）", manual),
      ], () => link(manual.value.trim() || target.value)));
      return card;
    });
    return reviewPanel("孤儿 / 候选退款", "暂无待核对退款。", cards);
  }

  function renderIncomeReviewSection(incomes: IncomeItem[]) {
    const cards = incomes.map((income) => {
      const card = node("article", undefined, "review-card");
      const title = node("div", undefined, "ledger-title-line");
      title.append(
        node("span", income.received_on, "date-pill"),
        node("strong", income.title),
        node("span", INCOME_TYPE_LABELS[income.income_type], "badge"),
        node("strong", formatMoney(income.amount_cents, income.currency)),
      );
      const categoryPath = [income.parent_category_name, income.category_name].filter(Boolean).join(" / ");
      card.append(title, node("p", `对方：${income.counterparty_name} · ${categoryPath} · 本位币 ${formatMoney(income.base_amount_cents, selectedSpace.base_currency)}`, "muted detail"),
        node("p", income.reconcile_note || "待补入账账户", "review-block-hint"));
      if (income.note) card.append(node("p", `备注：${income.note}`, "muted detail"));

      const funding = makeSelect("destination_account_id", [
        { value: "", label: "选择资金账户" }, ...fundingOptions,
      ], "");
      funding.required = true;
      const category = makeSelect("category_id", [
        { value: "", label: "选择收入分类" }, ...incomeCategories,
      ], incomeCategories.some((entry) => entry.value === income.category_id) ? income.category_id : "");
      category.required = true;
      const beneficiary = makeSelect("beneficiary_id", [
        { value: "", label: "未指定" }, ...beneficiaryOptions(beneficiaries, true),
      ], income.beneficiary_id ?? "");
      const note = node("input");
      note.name = "reconcile_note";
      note.maxLength = 500;
      note.value = income.reconcile_note ?? "";
      card.append(reviewForm("补齐并确认收入", [
        labeled("入账账户", funding), labeled("收入分类", category),
        labeled("受益人", beneficiary), labeled("核对说明", note),
      ], async () => {
        await deps.api(resolvePath, "POST", {
          action: "complete_income_account",
          income_id: income.id,
          expected_version: income.version,
          destination_account_id: funding.value,
          category_id: category.value,
          beneficiary_id: beneficiary.value || null,
          reconcile_note: note.value.trim() || null,
        });
        return "入账账户已补齐，收入已核对。";
      }));
      return card;
    });
    return reviewPanel("待补入账账户的收入", "暂无待核对收入。", cards);
  }

  function renderFundingForm(payment: ReviewQueuePayment) {
    const details = node("details", undefined, "inline-edit review-inline-edit");
    details.append(node("summary", "补齐资金账户"));
    const discounts = payment.payment_legs ?? [];
    for (const leg of discounts) {
      details.append(node("p", `保留 ${PAYMENT_LEG_LABELS[leg.leg_type]}${leg.label ? ` · ${leg.label}` : ""} · ${formatMoney(leg.amount_cents, payment.currency)}`, "muted detail"));
    }
    if (!fundingOptions.length) {
      details.append(node("p", "请先在设置中新增可用资金账户。", "muted detail"));
      return details;
    }

    const rows = node("div", undefined, "funding-rows");
    const add = node("button", "添加资金腿");
    add.type = "button";
    const entries = new Map<HTMLElement, { account: HTMLSelectElement; amount: HTMLInputElement }>();
    const limit = Math.min(fundingOptions.length, 50 - discounts.length);
    function syncRows() {
      add.disabled = entries.size >= limit;
      for (const [index, row] of Array.from(entries.keys()).entries()) {
        const remove = row.querySelector("button")!;
        remove.disabled = entries.size === 1;
        remove.setAttribute("aria-label", `移除第 ${index + 1} 条资金腿`);
        const single = entries.size === 1;
        const amount = entries.get(row)!.amount;
        amount.disabled = single;
        if (single) amount.value = centsToDecimalString(payment.amount_cents);
      }
    }
    function addRow() {
      const row = node("div", undefined, "funding-row");
      const account = makeSelect("funding_account_id", [
        { value: "", label: "选择资金账户" }, ...fundingOptions,
      ], "");
      account.required = true;
      const amount = node("input");
      amount.name = "leg_amount";
      amount.inputMode = "decimal";
      amount.required = true;
      const remove = node("button", "移除");
      remove.type = "button";
      remove.addEventListener("click", () => {
        entries.delete(row);
        row.remove();
        syncRows();
      });
      entries.set(row, { account, amount });
      row.append(labeled("资金账户", account), labeled(`实付金额（${payment.currency}）`, amount), remove);
      rows.append(row);
      syncRows();
    }
    add.addEventListener("click", () => {
      if (entries.size < limit) addRow();
    });
    addRow();

    details.append(reviewForm("保存资金账户", [rows, add], async () => {
      const legs = [...entries.values()].map(({ account, amount }) => ({
        leg_type: "funding_account",
        funding_account_id: account.value,
        amount_cents: parseDecimalToCents(amount.value, false),
      }));
      if (new Set(legs.map((leg) => leg.funding_account_id)).size !== legs.length) {
        throw new Error(REVIEW_ERRORS.invalid_payment_leg_account);
      }
      let total = 0n;
      for (const leg of legs) {
        if (!leg.amount_cents) throw new Error("每条资金腿的金额必须大于零。");
        total += BigInt(leg.amount_cents);
      }
      if (total !== BigInt(payment.amount_cents)) throw new Error(REVIEW_ERRORS.payment_leg_amount_mismatch);
      const result = await deps.api<{ payment: { reconcile_status: "reconciled" | "needs_review" } }>(resolvePath, "POST", {
        action: "complete_payment_funding",
        payment_id: payment.payment_id,
        expected_payment_version: payment.version,
        ...(legs.length === 1
          ? { funding_account_id: legs[0]!.funding_account_id }
          : { payment_legs: [...legs, ...discounts] }),
      });
      return result.payment.reconcile_status === "reconciled"
        ? "资金账户已补齐，支付已核对。" : "资金账户已补齐，请继续核对分摊差额。";
    }));
    return details;
  }

  function renderPaymentsSection(payments: ReviewQueuePayment[]): HTMLElement {
    const panel = node("section", undefined, "panel");
    const head = node("div", undefined, "bar-header");
    head.append(
      node("h2", "支付差额与资金账户"),
      node("span", `共 ${payments.length} 笔 · 核对分摊差额或补齐资金账户`, "muted detail"),
    );
    panel.append(head);

    if (payments.length === 0) {
      panel.append(node("p", "暂无待核对的支付记录。", "muted empty-hint"));
      return panel;
    }

    const list = node("div", undefined, "ledger-list");
    for (const payment of payments) {
      const card = node("article", undefined, "review-card");
      const titleLine = node("div", undefined, "ledger-title-line");
      const missingFunding = payment.reasons.includes("missing_funding_account");
      const funding = payment.funding_account_name ?? (missingFunding ? "待补账户"
        : payment.amount_cents === 0 ? "零自费" : "多资金腿");
      const payPath = `${payment.channel_account_name ?? "直连"} → ${funding}`;
      titleLine.append(
        node("span", payment.paid_on, "date-pill"),
        node("strong", `${payPath} · 实付 ${formatMoney(payment.amount_cents, payment.currency)}`),
      );
      if (payment.external_payment_no) {
        titleLine.append(node("span", `外部单号 ${payment.external_payment_no}`, "muted detail"));
      }

      const badges = node("div", undefined, "badge-row");
      badges.append(node("span", `${payment.order_count} 笔订单 / ${payment.items.length} 条明细`, "badge badge-info"));
      for (const label of payment.reason_labels) {
        badges.append(node("span", label, "badge badge-warn"));
      }

      const diffBox = node("div", undefined, "detail-box review-diff-box");
      diffBox.append(
        detailRow("支付实付额", formatMoney(payment.amount_cents, payment.currency)),
        detailRow("子明细支付币合计", formatMoney(payment.items_allocated_payment_cents, payment.currency)),
        detailRow("支付币差额（实付 − 合计）", formatMoney(payment.payment_diff_cents, payment.currency, true)),
        detailRow("订单理论应付额", formatMoney(payment.expected_payment_cents, payment.currency)),
        detailRow("本位币实结 / 明细合计", `${formatMoney(payment.base_amount_cents, payment.base_currency)} / ${formatMoney(payment.items_allocated_base_cents, payment.base_currency)}`),
        detailRow("本位币差额", formatMoney(payment.base_diff_cents, payment.base_currency, true)),
      );

      const childList = node("ul", undefined, "refund-list");
      for (const child of payment.items) {
        const li = node("li");
        const tags: string[] = [];
        if (child.is_estimated) tags.push("估算");
        if (child.allocation_frozen) tags.push("已冻结");
        if (child.reconcile_status === "needs_review") tags.push("待核对");
        li.append(
          node(
            "span",
            `${child.title}（${child.merchant_name} · ${child.category_name}${tags.length ? ` · ${tags.join("/")}` : ""}）`,
          ),
          node(
            "span",
            `支付币 ${formatMoney(child.allocated_payment_cents, payment.currency)} / 本位币 ${formatMoney(child.allocated_base_cents, payment.base_currency)}`,
            "bar-amount",
          ),
        );
        childList.append(li);
      }

      card.append(titleLine, badges, diffBox, childList);

      if (missingFunding) card.append(renderFundingForm(payment));
      if (payment.estimated_item_count > 0) {
        card.append(
          node(
            "p",
            `该支付下仍有 ${payment.estimated_item_count} 条估算明细未转精确，请先在上方「估算与待核对明细」补齐确认后再复核支付差额。`,
            "review-block-hint",
          ),
        );
      } else if (payment.can_confirm_reconciled) {
        const noteInput = node("input");
        noteInput.type = "text";
        noteInput.name = "reason";
        noteInput.required = true;
        noteInput.maxLength = 500;
        noteInput.placeholder = "必填：复核说明（例如：已核对满减尾差与平台积分抵扣）";
        noteInput.value = payment.reconcile_note ?? "";

        const confirmBtn = node("button", "一键确认已核对", "primary");
        confirmBtn.type = "submit";

        const formEl = node("form", undefined, "review-inline-form");
        formEl.append(labeled("复核说明（必填）", noteInput), confirmBtn);
        formEl.addEventListener("submit", (event) => {
          event.preventDefault();
          void runAction(confirmBtn, async () => {
            const reason = noteInput.value.trim();
            if (!reason) throw new Error("请填写复核说明。");
            const res = await deps.api<{
              cleared_order_count: number;
              cleared_item_count: number;
            }>(`${base}/review-queue/resolve`, "POST", {
              action: "confirm_payment_reconciled",
              payment_id: payment.payment_id,
              reason,
              expected_payment_version: payment.version,
            });
            return `已确认支付复核，同步清除 ${res.cleared_order_count} 笔订单与 ${res.cleared_item_count} 条明细告警。`;
          });
        });
        card.append(formEl);
      }

      list.append(card);
    }

    panel.append(list);
    return panel;
  }

  function renderReimbursementsSection(reimbursements: ReviewQueueReimbursement[]): HTMLElement {
    const panel = node("section", undefined, "panel");
    const head = node("div", undefined, "bar-header");
    head.append(
      node("h2", "超额报销提醒"),
      node("span", `共 ${reimbursements.length} 单 · 区分申报超额与已打款超额待冲抵`, "muted detail"),
    );
    panel.append(head);

    if (reimbursements.length === 0) {
      panel.append(node("p", "当前无超额报销提醒。", "muted empty-hint"));
      return panel;
    }

    const list = node("div", undefined, "ledger-list");
    for (const reimb of reimbursements) {
      const card = node("article", undefined, "review-card");
      const top = node("div", undefined, "ledger-row");
      const mainCol = node("div", undefined, "ledger-row-main");

      const titleLine = node("div", undefined, "ledger-title-line");
      titleLine.append(
        node("strong", reimb.title),
        node("span", REIMB_STATUS_LABEL[reimb.status], "badge"),
      );

      const badges = node("div", undefined, "badge-row");
      if (reimb.alert_kind === "draft_claim_excess") {
        badges.append(node("span", "草稿申报超额（阻塞提交）", "badge badge-warn"));
      } else if (reimb.alert_kind === "submitted_claim_excess") {
        badges.append(node("span", "已提交申报超额（需退回草稿）", "badge badge-warn"));
      } else {
        badges.append(node("span", "已打款超额待冲抵（over_reimbursed）", "badge badge-warn"));
      }

      const metaParts = [
        `报销人：${reimb.claimant_display_name}`,
        `申报合计 ${formatMoney(reimb.total_claimed_base_cents, reimb.base_currency)}`,
        `已打款 ${formatMoney(reimb.total_reimbursed_base_cents, reimb.base_currency)}`,
      ];
      if (reimb.over_reimbursed_base_cents > 0) {
        metaParts.push(
          `超额 ${formatMoney(reimb.over_reimbursed_base_cents, reimb.base_currency)}（待登记 ${formatMoney(reimb.available_over_reimbursed_base_cents, reimb.base_currency)}）`,
        );
      }

      mainCol.append(
        titleLine,
        node("p", metaParts.join(" · "), "muted detail"),
        badges,
        node("p", reimb.guidance, "detail"),
      );

      const jumpBtn = node("button", "前往报销管理处理", "primary");
      jumpBtn.type = "button";
      jumpBtn.addEventListener("click", () => {
        void deps.onOpenReimbursements();
      });
      top.append(mainCol, jumpBtn);

      const itemList = node("ul", undefined, "refund-list");
      for (const item of reimb.items) {
        const li = node("li");
        li.append(
          node("span", `${item.paid_on} · ${item.order_item_title}（${item.merchant_name}）`),
          node(
            "span",
            `申报 ${formatMoney(item.claimed_base_cents, reimb.base_currency)} · 退后净额 ${formatMoney(item.post_refund_base_cents, reimb.base_currency)} · 可申报上限 ${formatMoney(item.max_claimable_base_cents, reimb.base_currency)}${item.over_reimbursed_base_cents > 0 ? ` · 超额 ${formatMoney(item.over_reimbursed_base_cents, reimb.base_currency)}` : ""}`,
            "bar-amount",
          ),
        );
        itemList.append(li);
      }

      card.append(top, itemList);

      if (reimb.alert_kind === "draft_claim_excess" && reimb.items.length > 0) {
        const draftDetails = node("details", undefined, "inline-edit review-inline-edit");
        draftDetails.append(node("summary", "直接调低草稿申报额并清除超额标记"));

        const draftForm = node("form", undefined, "review-inline-form");
        const inputs: Array<{ orderItemId: string; input: HTMLInputElement }> = [];
        for (const item of reimb.items) {
          const suggested = Math.min(item.claimed_base_cents, item.max_claimable_base_cents);
          const inp = node("input");
          inp.type = "text";
          inp.name = `claim_${item.order_item_id}`;
          inp.value = suggested > 0 ? centsToDecimalString(suggested) : "";
          inp.placeholder = "留空或填 0 移除此明细";
          inputs.push({ orderItemId: item.order_item_id, input: inp });
          draftForm.append(
            labeled(
              `${item.order_item_title}（上限 ${formatMoney(item.max_claimable_base_cents, reimb.base_currency)}）`,
              inp,
            ),
          );
        }

        const updateDraftBtn = node("button", "更新草稿申报额", "primary");
        updateDraftBtn.type = "submit";
        draftForm.append(updateDraftBtn);

        draftForm.addEventListener("submit", (event) => {
          event.preventDefault();
          void runAction(updateDraftBtn, async () => {
            const nextItems: Array<{ order_item_id: string; claimed_base_cents: number }> = [];
            for (const entry of inputs) {
              const raw = entry.input.value.trim();
              if (!raw) continue;
              const cents = parseDecimalToCents(raw, false);
              if (cents !== null && cents > 0) {
                nextItems.push({ order_item_id: entry.orderItemId, claimed_base_cents: cents });
              }
            }
            const res = await deps.api<{ resolved: boolean; guidance: string }>(
              `${base}/review-queue/resolve`,
              "POST",
              {
                action: "resolve_reimbursement_excess_hint",
                reimbursement_id: reimb.reimbursement_id,
                items: nextItems,
                expected_version: reimb.version,
              },
            );
            return res.guidance;
          });
        });

        draftDetails.append(draftForm);
        card.append(draftDetails);
      }

      list.append(card);
    }

    panel.append(list);
    return panel;
  }

  function renderSourceConflicts(rows: ImportConflict[]) {
    return reviewPanel("多源导入冲突", "暂无多源导入冲突。", rows.map((row) => {
      const card = node("article", undefined, "ledger-card");
      const reason = row.disposition_reason ?? "";
      card.append(node("h3", row.counterparty_name ?? row.source_row_key), node("p",
        `${row.occurred_on} · ${row.source_platform} · ${row.source_account_id || "来源账户缺失"} · ${formatMoney(row.amount_cents, row.currency)}`, "muted"),
        node("p", IMPORT_ERRORS[reason] ?? reason));
      for (const target of row.targets) {
        if (target.payment_id) card.append(detailRow("目标支付", target.payment_id +
          (target.payment_amount_cents === null ? "" : ` · ${formatMoney(target.payment_amount_cents, row.currency)}`)));
      }
      if (row.batch_status !== "committed") {
        card.append(node("p", "批次提交后可处理此冲突。", "muted"));
        return card;
      }
      const engage = (resolution: string, note?: string, adjustments?: object) => deps.api(base + "/review-queue/resolve", "POST", {
        action: "resolve_source_conflict", source_record_id: row.id, expected_version: row.version, resolution,
        ...(note ? { reason: note, expected_payment_version: row.targets[0]?.payment_version } : {}), ...adjustments,
      });
      card.append(reviewButton("保留现有", async () => {
        await engage("keep_existing");
        return "新源行已忽略。";
      }));
      if (reason === "allocation_frozen") {
        card.append(node("p", IMPORT_ERRORS.adjust_frozen_allocation_required, "muted"));
        const target = row.targets.length === 1 ? row.targets[0] : undefined;
        const frozen = target?.frozen_items.length === 1 ? target.frozen_items[0] : undefined;
        if (frozen) {
          const reason = node("input");
          reason.required = true;
          reason.maxLength = 500;
          const amounts = ["原币分摊（分）", "实付分摊（分）", "本位币分摊（分）"].map((label) => {
            const control = node("input");
            control.type = "number";
            control.min = "0";
            control.step = "1";
            control.required = true;
            return { control, label };
          });
          card.append(node("p", frozen.title), reviewForm("审计调整并应用新源行", [
            ...amounts.map(({ control, label }) => labeled(label, control)), labeled("调整原因", reason),
          ], async () => {
            await engage("apply_incoming", reason.value, {
              order_item_id: frozen.id,
              allocated_order_cents: amounts[0]!.control.valueAsNumber,
              allocated_payment_cents: amounts[1]!.control.valueAsNumber,
              allocated_base_cents: amounts[2]!.control.valueAsNumber,
            });
            return "新源行已应用并记录审计调整。";
          }));
        }
      } else if ((reason === "manually_edited" || reason === "payment_version_changed") &&
        row.targets.length === 1 && row.targets[0]?.payment_version) {
        const note = node("input");
        note.required = true;
        note.maxLength = 500;
        card.append(reviewForm("强制应用新源行", [labeled("强制应用原因", note)], async () => {
          await engage("apply_incoming", note.value);
          return "新源行已应用。";
        }));
      }
      return card;
    }));
  }

  function renderData(all: ReviewQueueResponse, data: ReviewQueueResponse = all): void {
    const frozenTargets = collectFrozenTargets(data);
    const frozenCount = data === all ? frozenTargets.length : collectFrozenTargets(all).length;
    const nodes: HTMLElement[] = [
      renderSummaryStrip(all, frozenCount),
      renderSectionFilterBar(all, frozenCount),
    ];
    if (activeSection !== "reimbursements") {
      nodes.push(node("p","上方为全空间数量。筛选按交易日期生效，不含报销提醒。待核清空不代表银行已核平。","muted"),
        filters);
    }
    if (activeSection === "all" || activeSection === "payments" || activeSection === "refunds") {
      nodes.push(reviewCenter({ payments: activeSection==="refunds" ? [] : data.payments, accounts, history,
        api: deps.api, inform: deps.inform, run: runAction }));
    }
    if (data !== all && !data.order_items.length && !data.payments.length && !data.refunds?.length &&
        !data.incomes?.length && !data.source_conflicts?.length) {
      nodes.push(node("p","没有符合筛选条件的交易。","muted"));
    }

    if (data.total_count === 0) {
      const emptyPanel = node("section", undefined, "panel review-empty");
      emptyPanel.append(
        node("h2", "当前空间暂无待核对条目"),
        node("p", "当前没有需要处理的核对条目。", "muted"),
      );
      nodes.push(emptyPanel);
    } else {
      if (activeSection === "all" || activeSection === "items") {
        nodes.push(renderOrderItemsSection(data.order_items));
      }
      if (activeSection === "all" || activeSection === "frozen") {
        nodes.push(renderFrozenAdjustSection(frozenTargets));
      }
      if (activeSection === "all" || activeSection === "source_conflicts") {
        nodes.push(renderSourceConflicts(data.source_conflicts ?? []));
      }
      if (activeSection === "all" || activeSection === "payments") {
        nodes.push(renderPaymentsSection(data.payments));
      }
      if (activeSection === "all" || activeSection === "refunds") {
        nodes.push(renderRefundsSection(data.refunds ?? []));
      }
      if (activeSection === "all" || activeSection === "incomes") {
        nodes.push(renderIncomeReviewSection(data.incomes ?? []));
      }
      if (activeSection === "all" || activeSection === "reimbursements") {
        nodes.push(renderReimbursementsSection(data.reimbursements));
      }
    }

    bodyRegion.replaceChildren(...nodes);
  }

  async function refreshQueue(message?: string): Promise<void> {
    const seq = ++requestSeq;
    refreshBtn.disabled = true;
    bodyRegion.setAttribute("aria-busy", "true");
    try {
      const [data, decisions] = await Promise.all([
        deps.api<ReviewQueueResponse>(`${base}/review-queue?sources=1`),
        deps.api<History>(`${base}/review-queue/history`),
      ]);
      if (data.space_id !== selectedSpace.id || decisions.space_id !== selectedSpace.id) throw new Error("空间已变化，请刷新。");
      const candidates = data.refunds?.length
        ? await deps.api<{ items: OrderItemCandidate[] }>(`${base}/ledger?record_type=expenses&limit=50`).catch(() => null)
        : null;
      if (seq !== requestSeq) return;
      history = decisions;
      filtered = data;
      filters = reviewFilters(data, subset => {
        filtered = subset;
        renderData(data, subset);
      });
      recentItems = candidates?.items ?? [];
      deps.onReviewCountChange(data.total_count);
      if (deps.month) {
        filters.querySelector<HTMLInputElement>("input[type=month]")!.value = deps.month;
        filters.dispatchEvent(new Event("submit", { cancelable: true }));
      } else renderData(data);
      if (message) deps.inform(message);
    } catch (error) {
      if (seq !== requestSeq) return;
      bodyRegion.replaceChildren();
      deps.inform(error instanceof Error ? error.message : "读取待核对队列失败，请稍后重试。", true);
    } finally {
      if (seq === requestSeq) {
        refreshBtn.disabled = false;
        bodyRegion.setAttribute("aria-busy", "false");
      }
    }
  }

  await refreshQueue();
  return container;
}
