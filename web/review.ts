import { consumableChoice } from "./consumables";
import { assetChoice } from "./fixed-assets";
import {
  activeAccountOptions,
  beneficiaryOptions,
  idempotencyKeyForSubmission,
  INCOME_TYPE_LABELS,
  PAYMENT_LEG_LABELS,
  refundStatusLabel,
  type IncomeItem,
  type LedgerApi,
  type OrphanRefund,
  type PaymentLeg,
} from "./bill-model";
import { categoryOptions, type AccountItem, type BeneficiaryItem, type CategoryTreeItem } from "./dictionaries";
import { centsToYuanInput, formatMoney, parseYuanToCents } from "./format";
import { IMPORT_ERRORS, type ImportConflict } from "./imports";
import { createExpenseSearchPicker, type SearchableExpenseItem } from "./item-search";
import type { AccountingType, OverviewSpace } from "./overview";
import { reviewCenter, reviewFilters, type History } from "./review-center";
import type { ReviewSection } from "./router";
import { node } from "./ui";

export type ReviewQueueType =
  | "order_items"
  | "payments"
  | "reimbursements"
  | "refunds"
  | "incomes"
  | "source_conflicts";

interface Sourced {
  source_account_ids?: string[];
}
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
  returned_base_cents: number;
  over_reimbursed_base_cents: number;
  max_claimable_base_cents: number;
}

export interface ReviewQueueReimbursement {
  reimbursement_id: string;
  title: string;
  status: "draft" | "submitted" | "paid" | "cancelled";
  version: number;
  claimant_user_id: string;
  claimant_display_name: string;
  base_currency: string;
  claim_excess_flagged: boolean;
  over_reimbursed_base_cents: number;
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
  month: string;
  onMonthChange?: (month: string) => void;
  initialSection?: ReviewSection;
  onSectionChange?: (section: ReviewSection) => void;
  onOpenMonthly(month: string): Promise<void>;
  onOpenReimbursements(): Promise<void>;
  onReviewCountChange(totalCount: number): void;
}

export const REVIEW_ERRORS: Readonly<Record<string, string>> = {
  invalid_review_type: "待核对类型筛选参数无效。",
  invalid_title: "请输入 1–200 个字符的标题。",
  invalid_refund_id: "退款记录无效。",
  refund_not_found: "未找到该退款记录。",
  refund_write_conflict: "退款或原消费状态已变化，请刷新队列后重试。",
  external_refund_already_recorded: "原消费已有相同外部退款单号。",
  order_item_not_refundable: "该消费当前无法关联退款。",
  refund_currency_mismatch: "退款币种与原消费币种不一致。",
  refund_exceeds_allocated_order: "退款金额超过该消费的剩余可退金额。",
  invalid_income_id: "收入记录无效。",
  income_not_found: "未找到该收入记录。",
  income_write_conflict: "收入记录已变化，请刷新队列后重试。",
  invalid_destination_account_id: "请选择入账资金账户。",
  invalid_expected_version: "记录版本已过时，请刷新队列。",
  invalid_expected_payment_version: "支付版本已过时，请刷新队列。",
  invalid_reconcile_note: "核对说明最多 500 个字符。",
  funding_account_required: "请选择有效的资金账户（支付渠道不能作资金账户）。",
  payment_funding_incomplete: "请先补齐资金账户再确认核对。",
  payment_funding_already_present: "该笔支付的资金账户已补齐，请刷新队列。",
  invalid_payment_legs: "资金账户与优惠条目合计最多 50 条。",
  invalid_leg_type: "资金构成类型无效。",
  invalid_label: "标签最多 200 个字符。",
  invalid_payment_leg_account: "每条资金记录需选择不同的资金账户。",
  payment_leg_discount_or_account_mismatch: "优惠或资金账户与原支付不一致，请刷新。",
  payment_leg_amount_mismatch: "各资金账户金额之和须等于实付金额。",
  payment_leg_base_amount_mismatch: "折合本位币之和与原支付不一致。",
  invalid_payment_id: "支付记录无效。",
  payment_not_found: "未找到该支付记录。",
  payment_not_reconcilable: "草稿导入中的支付暂不能直接确认核对。",
  order_item_not_found: "未找到该消费明细。",
  order_item_not_resolvable: "草稿导入中的明细不能直接确认核对。",
  order_item_not_adjustable: "当前状态不允许调整分摊金额。",
  frozen_allocation_requires_explicit_adjustment: "该明细已冻结分摊，请填写调整金额与原因。",
  allocation_below_refunded_minimum: "调整后的分摊金额不能低于已累计退款额。",
  invalid_allocation_adjustment: "当可退原币余额归零时，未退本位币本金也必须归零。",
  allocation_adjustment_conflict: "记录已被并发修改，请刷新后重试。",
  missing_allocation_updates: "请至少修改一项分摊金额。",
  invalid_reason: "请填写 1–500 个字符的原因说明。",
  reconcile_note_required: "确认差额时请填写复核说明。",
  estimated_items_must_be_resolved_first: "请先确认该笔支付下所有估算明细，再复核支付差额。",
  review_write_conflict: "记录状态已变化，请刷新后重试。",
  category_archived: "不能选择已归档分类。",
};

const ACCOUNTING_TYPE_LABEL: Record<AccountingType, string> = {
  daily_expense: "日常消费",
  consumable_purchase: "消耗品",
  reimbursable_advance: "可报销垫付",
  asset_purchase: "固定资产",
};

const REIMB_STATUS_LABEL: Record<ReviewQueueReimbursement["status"], string> = {
  draft: "草稿",
  submitted: "已提交",
  paid: "已打款",
  cancelled: "已取消",
};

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
    select.add(new Option(item.label, item.value, false, item.value === currentValue));
  }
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
        label: root.is_archived ? `${root.name}（已归档）` : root.name,
      });
    }
    for (const child of root.children) {
      if (!child.is_archived || child.id === currentCategoryId) {
        options.push({
          value: child.id,
          label: `└ ${child.name}${child.is_archived ? "（已归档）" : ""}`,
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
  selectedSpace: OverviewSpace;
  categoryTree: CategoryTreeItem[];
  incomeCategoryTree: CategoryTreeItem[];
  accounts: AccountItem[];
  beneficiaries: BeneficiaryItem[];
  deps: ReviewUiDeps;
}): Promise<HTMLElement> {
  const { selectedSpace, categoryTree, incomeCategoryTree, accounts, beneficiaries, deps } = params;
  const fundingOptions = activeAccountOptions(accounts, "funding_account");
  const accountNames = new Map(accounts.map((account) => [account.id, account.name]));
  const incomeCategories = categoryOptions(incomeCategoryTree);
  let history: History;
  let recentItems: SearchableExpenseItem[] = [];
  let currentMonth = deps.month;
  const container = node("div", undefined, "review-page");
  const base = `/api/spaces/${selectedSpace.id}`;

  const header = node("div", undefined, "overview-head");
  const titleBlock = node("div");
  titleBlock.append(
    node("h2", "待核对", "page-title"),
    node("p", `${selectedSpace.name} · 仅包含已正式入账且需要人工确认的记录`, "muted detail"),
  );

  const controls = node("div", undefined, "actions");
  const refreshBtn = node("button", "刷新");
  refreshBtn.type = "button";
  refreshBtn.addEventListener("click", () => void refreshQueue("待核对列表已刷新。"));
  const monthlyBtn = node("button", "月度对账");
  monthlyBtn.type = "button";
  monthlyBtn.onclick = () =>
    void deps.onOpenMonthly(filters?.querySelector<HTMLInputElement>("input[type=month]")?.value ?? "");
  controls.append(refreshBtn, monthlyBtn);
  header.append(titleBlock, controls);
  container.append(header);

  const bodyRegion = node("div", undefined, "review-body");
  container.append(bodyRegion);

  let filters: HTMLFormElement;
  let filtered: ReviewQueueResponse;
  let activeSection: ReviewSection = deps.initialSection ?? "all";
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

  function renderCompactHeaderBar(data: ReviewQueueResponse, frozenCount: number): HTMLElement {
    const strip = node("section", undefined, "panel review-strip");
    const top = node("div", undefined, "bar-header");
    const countLabel = node("div", undefined, "ledger-title-line");
    countLabel.append(
      node("strong", data.total_count > 0 ? `共 ${data.total_count} 项待处理` : "当前无待核对记录"),
      node(
        "span",
        data.total_count > 0 ? "处理完毕后可前往月度对账核验余额" : "所有正式入账记录均已核清",
        "muted detail",
      ),
    );
    top.append(countLabel);

    const bar = node("div", undefined, "preset-row");
    const tabs: Array<{ key: ReviewSection; label: string; count: number }> = [
      { key: "all", label: "全部", count: data.total_count },
      { key: "payments", label: "补账户与差额", count: data.payments.length },
      { key: "items", label: "待核明细", count: data.order_items.length },
      { key: "refunds", label: "退款关联", count: data.refunds?.length ?? 0 },
      { key: "incomes", label: "待补收入账户", count: data.incomes?.length ?? 0 },
      { key: "source_conflicts", label: "导入冲突/边界", count: data.counts.source_conflicts ?? 0 },
      { key: "reimbursements", label: "报销提醒", count: data.reimbursements.length },
      ...(frozenCount > 0 ? [{ key: "frozen" as const, label: "冻结分摊调整", count: frozenCount }] : []),
    ];

    for (const tab of tabs) {
      if (tab.key !== "all" && tab.count === 0 && activeSection !== tab.key) continue;
      const btn = node("button", `${tab.label}（${tab.count}）`, activeSection === tab.key ? "primary" : "");
      btn.type = "button";
      btn.setAttribute("aria-pressed", String(activeSection === tab.key));
      btn.addEventListener("click", () => {
        activeSection = tab.key;
        deps.onSectionChange?.(tab.key);
        renderData(data, filtered);
      });
      bar.append(btn);
    }

    strip.append(top, bar);
    return strip;
  }

  function renderOrderItemsSection(items: ReviewQueueOrderItem[]): HTMLElement {
    const panel = node("section", undefined, "panel");
    const head = node("div", undefined, "bar-header");
    head.append(node("h2", "估算与待核明细"), node("span", `${items.length} 笔`, "muted detail"));
    panel.append(head);

    if (items.length === 0) {
      panel.append(node("p", "暂无待核对的消费明细。", "muted empty-hint"));
      return panel;
    }

    const list = node("div", undefined, "ledger-list");
    for (const item of items) {
      const card = node("article", undefined, "review-card");
      const top = node("div", undefined, "ledger-row");
      const mainCol = node("div", undefined, "ledger-row-main");
      const titleLine = node("div", undefined, "ledger-title-line");
      titleLine.append(node("span", item.paid_on, "date-pill"), node("strong", item.title));
      if (item.merchant_name && item.merchant_name !== item.title) {
        titleLine.append(node("span", item.merchant_name, "muted"));
      }
      if (item.is_estimated) titleLine.append(node("span", "估算", "badge badge-warn"));
      if (item.allocation_frozen) titleLine.append(node("span", "已冻结", "badge badge-asset"));

      const categoryPath = item.parent_category_name
        ? `${item.parent_category_name} / ${item.category_name}`
        : item.category_name;
      const metaParts = [
        categoryPath,
        ACCOUNTING_TYPE_LABEL[item.accounting_type],
        formatMoney(item.allocated_base_cents, item.base_currency),
        ...item.reason_labels,
      ];
      mainCol.append(titleLine, node("p", metaParts.join(" · "), "muted detail"));
      if (item.reconcile_note) {
        mainCol.append(node("p", `说明：${item.reconcile_note}`, "muted detail"));
      }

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
            ? `「${item.title}」已确认核对，关联支付提醒已同步清除。`
            : `「${item.title}」已确认核对。`;
        });
      });
      top.append(mainCol, confirmBtn);

      const editDetails = node("details", undefined, "inline-edit review-inline-edit");
      editDetails.append(node("summary", "修改标题 / 分类 / 口径后确认"));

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
          { value: "consumable_purchase", label: "消耗品" },
          { value: "reimbursable_advance", label: "可报销垫付" },
          { value: "asset_purchase", label: "固定资产" },
        ],
        item.accounting_type,
      );

      const noteInput = node("input");
      noteInput.type = "text";
      noteInput.name = "note";
      noteInput.maxLength = 500;
      noteInput.placeholder = "可选备注";
      noteInput.value = item.note ?? "";

      const saveBtn = node("button", "保存并确认", "primary");
      saveBtn.type = "submit";

      const asset = assetChoice(typeSelect);
      const stock = consumableChoice(typeSelect, deps.api, base, editDetails);
      const editForm = node("form", undefined, "review-inline-form");
      editForm.append(
        labeled("标题", titleInput),
        labeled("分类", categorySelect),
        labeled("消费口径", typeSelect),
        asset.label,
        stock.box,
        labeled("备注", noteInput),
        saveBtn,
      );
      editForm.addEventListener("submit", (event) => {
        event.preventDefault();
        void runAction(saveBtn, async () => {
          const trimmedNote = noteInput.value.trim();
          await deps.api(`${base}/review-queue/resolve`, "POST", {
            action: "resolve_item",
            order_item_id: item.order_item_id,
            title: titleInput.value.trim(),
            category_id: categorySelect.value,
            accounting_type: typeSelect.value,
            ...stock.value(),
            ...(typeSelect.value === "asset_purchase" ? { create_fixed_asset: asset.checkbox.checked } : {}),
            note: trimmedNote || null,
            expected_payment_version: item.payment_version,
          });
          return `「${titleInput.value.trim()}」已更新并确认核对。`;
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
      node("h2", "冻结明细金额调整"),
      node("span", `${targets.length} 笔 · 调整后不可低于累计已退金额`, "muted detail"),
    );
    panel.append(head);

    if (targets.length === 0) {
      panel.append(node("p", "暂无需要调整的冻结明细。", "muted empty-hint"));
      return panel;
    }

    const list = node("div", undefined, "ledger-list");
    for (const target of targets) {
      const card = node("article", undefined, "review-card");
      const titleLine = node("div", undefined, "ledger-title-line");
      titleLine.append(
        node("span", target.paid_on, "date-pill"),
        node("strong", target.title),
        node("span", target.merchant_name, "muted"),
        node("span", "分摊已冻结", "badge badge-asset"),
      );

      const kvBox = node("div", undefined, "detail-section");
      kvBox.append(
        detailRow("当前原币分摊", formatMoney(target.allocated_order_cents, target.order_currency)),
        detailRow("当前实付分摊", formatMoney(target.allocated_payment_cents, target.payment_currency)),
        detailRow("当前本位币分摊", formatMoney(target.allocated_base_cents, target.base_currency)),
        detailRow(
          "累计已退下限",
          `原币 ${formatMoney(target.refunded_order_cents, target.order_currency)} / 本位币 ${formatMoney(target.refunded_principal_base_cents, target.base_currency)}`,
        ),
      );

      const orderInput = node("input");
      orderInput.type = "text";
      orderInput.inputMode = "decimal";
      orderInput.name = "allocated_order";
      orderInput.required = true;
      orderInput.value = centsToYuanInput(target.allocated_order_cents);

      const paymentInput = node("input");
      paymentInput.type = "text";
      paymentInput.inputMode = "decimal";
      paymentInput.name = "allocated_payment";
      paymentInput.required = true;
      paymentInput.value = centsToYuanInput(target.allocated_payment_cents);

      const baseInput = node("input");
      baseInput.type = "text";
      baseInput.inputMode = "decimal";
      baseInput.name = "allocated_base";
      baseInput.required = true;
      baseInput.value = centsToYuanInput(target.allocated_base_cents);

      const reasonInput = node("input");
      reasonInput.type = "text";
      reasonInput.name = "reason";
      reasonInput.required = true;
      reasonInput.maxLength = 500;
      reasonInput.placeholder = "填写调整原因（如：重新分配满减）";

      const submitBtn = node("button", "提交调整", "primary");
      submitBtn.type = "submit";

      const formEl = node("form", undefined, "review-inline-form");
      formEl.append(
        labeled(`新原币分摊（${target.order_currency}）`, orderInput),
        labeled(`新实付分摊（${target.payment_currency}）`, paymentInput),
        labeled(`新本位币分摊（${target.base_currency}）`, baseInput),
        labeled("调整原因", reasonInput),
        submitBtn,
      );

      formEl.addEventListener("submit", (event) => {
        event.preventDefault();
        void runAction(submitBtn, async () => {
          const nextOrder = parseYuanToCents(orderInput.value, { allowNegative: false, allowZero: true });
          const nextPayment = parseYuanToCents(paymentInput.value, { allowNegative: false, allowZero: true });
          const nextBase = parseYuanToCents(baseInput.value, { allowNegative: false, allowZero: true });
          const reason = reasonInput.value.trim();
          if (!reason) throw new Error("请填写调整原因。");

          const res = await deps.api<{ affected_reimbursements: Array<{ id: string }> }>(
            `${base}/review-queue/resolve`,
            "POST",
            {
              action: "adjust_frozen_allocation",
              order_item_id: target.order_item_id,
              allocated_order_cents: nextOrder,
              allocated_payment_cents: nextPayment,
              allocated_base_cents: nextBase,
              reason,
              expected_payment_version: target.payment_version,
            },
          );
          const extra = res.affected_reimbursements.length
            ? `，已联动更新 ${res.affected_reimbursements.length} 张关联报销单`
            : "";
          return `已保存「${target.title}」的分摊调整${extra}。`;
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

  function reviewButton(label: string, task: () => Promise<string>, className?: string) {
    const button = node("button", label, className);
    button.type = "button";
    button.addEventListener("click", () => void runAction(button, task));
    return button;
  }

  function reviewPanel(title: string, empty: string, cards: HTMLElement[]) {
    const panel = node("section", undefined, "panel");
    const head = node("div", undefined, "bar-header");
    head.append(node("h2", title), node("span", `${cards.length} 项`, "muted detail"));
    panel.append(head);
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
        node("strong", refund.counterparty_name ?? "未填写商户"),
        node("span", refundStatusLabel(refund), "badge badge-warn"),
        node("strong", formatMoney(refund.amount_cents, refund.currency)),
      );
      const accountName = (id: string | null) => (id ? accountNames.get(id) ?? "资金账户" : "未指定");
      const metaParts = [
        `入账：${accountName(refund.destination_account_id)}`,
        ...(refund.external_refund_no ? [`退款单号：${refund.external_refund_no}`] : []),
        ...(refund.original_external_order_no ? [`原单号：${refund.original_external_order_no}`] : []),
      ];
      card.append(title, node("p", metaParts.join(" · "), "muted detail"));

      if (refund.candidate_order_item_id) {
        const candidateParts = [refund.candidate_title ?? "候选消费", refund.candidate_merchant_name];
        if (refund.candidate_currency && refund.candidate_allocated_order_cents !== null) {
          candidateParts.push(formatMoney(refund.candidate_allocated_order_cents, refund.candidate_currency));
        }
        card.append(node("p", `系统匹配候选原单：${candidateParts.filter(Boolean).join(" · ")}`, "detail"));
      }

      const picker = createExpenseSearchPicker({
        api: deps.api,
        spaceId: selectedSpace.id,
        baseCurrency: selectedSpace.base_currency,
        initialItems: recentItems,
        placeholder: "选择原消费记录（支持搜索全部历史消费）…",
      });

      const common = { refund_id: refund.id, expected_version: refund.version };
      const keyForLink = idempotencyKeyForSubmission();

      async function link(orderItemId: string) {
        if (!orderItemId) throw new Error("请先搜索并选择要关联的原消费记录。");
        const item = await deps.api<{
          space_id: string;
          id: string;
          payment_version: number;
          title: string;
          merchant_name: string;
          paid_on: string;
          currency: string;
          remaining_cents: number;
        }>(`${base}/review-queue/target?order_item_id=${encodeURIComponent(orderItemId)}`);
        if (item.space_id !== selectedSpace.id || item.id !== orderItemId) throw new Error("原单已变化，请刷新重试。");
        if (item.currency !== refund.currency || item.remaining_cents < refund.amount_cents) {
          throw new Error("原单币种不符或可退余额不足。");
        }
        if (
          !card.isConnected ||
          !window.confirm(
            [
              `退款 ${refund.refunded_on} · ${formatMoney(refund.amount_cents, refund.currency)}`,
              `关联至 ${item.paid_on} · ${item.merchant_name} · ${item.title}`,
              `可退余额 ${formatMoney(item.remaining_cents, item.currency)} → ${formatMoney(item.remaining_cents - refund.amount_cents, item.currency)}`,
              "确认关联后将改按原消费日期冲减并冻结分摊，继续？",
            ].join("\n"),
          )
        ) {
          return "已取消关联。";
        }
        const body = {
          ...common,
          action: "link_orphan_refund",
          order_item_id: orderItemId,
          expected_payment_version: item.payment_version,
        };
        await deps.api(confirmPath, "POST", body, keyForLink(body));
        return "退款已关联原消费。";
      }

      const actions = node("div", undefined, "actions");
      if (refund.match_status === "candidate") {
        const candidateId = refund.candidate_order_item_id;
        if (candidateId) actions.append(reviewButton("确认关联候选原单", () => link(candidateId), "primary"));
        actions.append(
          reviewButton("驳回候选", async () => {
            await deps.api(confirmPath, "POST", { ...common, action: "reject_refund_candidate" });
            return "已驳回候选，可手动搜索选择其他原单。";
          }),
        );
      } else {
        const confirmBtn = node("button", "确认为跨期孤儿退款");
        confirmBtn.type = "button";
        confirmBtn.addEventListener("click", () => {
          if (!window.confirm("确认将该退款按退款日期直接冲减当月支出并完成核对？")) return;
          void runAction(confirmBtn, async () => {
            await deps.api(confirmPath, "POST", { ...common, action: "confirm_orphan_refund" });
            return "已确认为跨期退款。";
          });
        });
        actions.append(confirmBtn);
      }

      const pickerWrap = node("div", undefined, "reimb-picker-col");
      pickerWrap.append(node("span", "搜索并关联原消费", "field-title"), picker.element);
      card.append(actions, reviewForm("关联原消费", [pickerWrap], () => link(picker.select.value)));
      return card;
    });
    return reviewPanel("退款关联", "暂无待核对退款。", cards);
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
      card.append(
        title,
        node("p", `来源：${income.counterparty_name} · ${categoryPath}`, "muted detail"),
      );

      const funding = makeSelect("destination_account_id", [{ value: "", label: "选择入账账户" }, ...fundingOptions], "");
      funding.required = true;
      const category = makeSelect(
        "category_id",
        [{ value: "", label: "选择收入分类" }, ...incomeCategories],
        incomeCategories.some((entry) => entry.value === income.category_id) ? income.category_id : "",
      );
      category.required = true;
      const beneficiary = makeSelect(
        "beneficiary_id",
        [{ value: "", label: "未指定" }, ...beneficiaryOptions(beneficiaries, true)],
        income.beneficiary_id ?? "",
      );
      const note = node("input");
      note.name = "reconcile_note";
      note.maxLength = 500;
      note.placeholder = "可选说明";
      note.value = income.reconcile_note ?? "";

      card.append(
        reviewForm(
          "补齐并确认",
          [
            labeled("入账账户", funding),
            labeled("收入分类", category),
            labeled("受益人", beneficiary),
            labeled("核对说明", note),
          ],
          async () => {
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
          },
        ),
      );
      return card;
    });
    return reviewPanel("待补入账账户的收入", "暂无待核对收入。", cards);
  }

  function renderFundingForm(payment: ReviewQueuePayment) {
    const details = node("details", undefined, "inline-edit review-inline-edit");
    details.append(node("summary", "补齐资金账户"));
    const discounts = payment.payment_legs ?? [];
    for (const leg of discounts) {
      details.append(
        node(
          "p",
          `已含 ${PAYMENT_LEG_LABELS[leg.leg_type]}${leg.label ? ` · ${leg.label}` : ""} · ${formatMoney(leg.amount_cents, payment.currency)}`,
          "muted detail",
        ),
      );
    }
    if (!fundingOptions.length) {
      details.append(node("p", "请先新建至少一个资金账户。", "muted detail"));
      return details;
    }

    const rows = node("div", undefined, "funding-rows");
    const add = node("button", "+ 拆分多账户");
    add.type = "button";
    const entries = new Map<HTMLElement, { account: HTMLSelectElement; amount: HTMLInputElement }>();
    const limit = Math.min(fundingOptions.length, 50 - discounts.length);

    function syncRows() {
      add.disabled = entries.size >= limit;
      for (const [index, row] of Array.from(entries.keys()).entries()) {
        const remove = row.querySelector("button")!;
        remove.disabled = entries.size === 1;
        remove.setAttribute("aria-label", `移除第 ${index + 1} 个账户`);
        const single = entries.size === 1;
        const amount = entries.get(row)!.amount;
        amount.disabled = single;
        if (single) amount.value = centsToYuanInput(payment.amount_cents);
      }
    }

    function addRow() {
      const row = node("div", undefined, "funding-row");
      const account = makeSelect("funding_account_id", [{ value: "", label: "选择资金账户" }, ...fundingOptions], "");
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
      row.append(labeled("资金账户", account), labeled(`金额（${payment.currency}）`, amount), remove);
      rows.append(row);
      syncRows();
    }

    add.addEventListener("click", () => {
      if (entries.size < limit) addRow();
    });
    addRow();

    details.append(
      reviewForm("保存资金账户", [rows, add], async () => {
        const legs = [...entries.values()].map(({ account, amount }) => ({
          leg_type: "funding_account",
          funding_account_id: account.value,
          amount_cents: parseYuanToCents(amount.value, { allowNegative: false, allowZero: false }),
        }));
        if (new Set(legs.map((leg) => leg.funding_account_id)).size !== legs.length) {
          throw new Error(REVIEW_ERRORS.invalid_payment_leg_account);
        }
        let total = 0n;
        for (const leg of legs) total += BigInt(leg.amount_cents);
        if (total !== BigInt(payment.amount_cents)) throw new Error(REVIEW_ERRORS.payment_leg_amount_mismatch);
        const result = await deps.api<{ payment: { reconcile_status: "reconciled" | "needs_review" } }>(
          resolvePath,
          "POST",
          {
            action: "complete_payment_funding",
            payment_id: payment.payment_id,
            expected_payment_version: payment.version,
            ...(legs.length === 1
              ? { funding_account_id: legs[0]!.funding_account_id }
              : { payment_legs: [...legs, ...discounts] }),
          },
        );
        return result.payment.reconcile_status === "reconciled"
          ? "资金账户已补齐并完成核对。"
          : "资金账户已补齐，请继续核对差额。";
      }),
    );
    return details;
  }

  function renderPaymentsSection(payments: ReviewQueuePayment[]): HTMLElement {
    const panel = node("section", undefined, "panel");
    const head = node("div", undefined, "bar-header");
    head.append(node("h2", "补账户与支付差额"), node("span", `${payments.length} 笔`, "muted detail"));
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
      const funding =
        payment.funding_account_name ?? (missingFunding ? "待补账户" : payment.amount_cents === 0 ? "零自费" : "多账户");
      const payPath = `${payment.channel_account_name ?? "直连"} → ${funding}`;
      titleLine.append(
        node("span", payment.paid_on, "date-pill"),
        node("strong", `${payPath} · ${formatMoney(payment.amount_cents, payment.currency)}`),
        ...payment.reason_labels.slice(0, 2).map((label) => node("span", label, "badge badge-warn")),
      );

      const diffBox = node("div", undefined, "detail-section");
      diffBox.append(
        detailRow("实付 / 明细合计", `${formatMoney(payment.amount_cents, payment.currency)} / ${formatMoney(payment.items_allocated_payment_cents, payment.currency)}`),
        detailRow("支付差额", formatMoney(payment.payment_diff_cents, payment.currency, true)),
        ...(payment.currency !== payment.base_currency
          ? [detailRow("本位币差额", formatMoney(payment.base_diff_cents, payment.base_currency, true))]
          : []),
      );

      const childList = node("ul", undefined, "refund-list");
      for (const child of payment.items) {
        const li = node("li");
        li.append(
          node("span", `${child.title}（${child.merchant_name} · ${child.category_name}）`),
          node("span", formatMoney(child.allocated_payment_cents, payment.currency), "bar-amount"),
        );
        childList.append(li);
      }

      card.append(titleLine, diffBox, childList);
      if (missingFunding) card.append(renderFundingForm(payment));

      if (payment.estimated_item_count > 0) {
        card.append(
          node(
            "p",
            `还有 ${payment.estimated_item_count} 条估算明细未确认，请先在上方「估算与待核明细」确认。`,
            "review-block-hint",
          ),
        );
      } else if (payment.can_confirm_reconciled) {
        const noteInput = node("input");
        noteInput.type = "text";
        noteInput.name = "reason";
        noteInput.required = true;
        noteInput.maxLength = 500;
        noteInput.placeholder = "填写复核说明（如：满减尾差已核对）";
        noteInput.value = payment.reconcile_note ?? "";

        const confirmBtn = node("button", "确认已核对", "primary");
        confirmBtn.type = "submit";

        const formEl = node("form", undefined, "review-inline-form");
        formEl.append(labeled("复核说明", noteInput), confirmBtn);
        formEl.addEventListener("submit", (event) => {
          event.preventDefault();
          void runAction(confirmBtn, async () => {
            const reason = noteInput.value.trim();
            if (!reason) throw new Error("请填写复核说明。");
            const res = await deps.api<{ cleared_order_count: number; cleared_item_count: number }>(
              `${base}/review-queue/resolve`,
              "POST",
              {
                action: "confirm_payment_reconciled",
                payment_id: payment.payment_id,
                reason,
                expected_payment_version: payment.version,
              },
            );
            return `已确认支付复核，同步清除 ${res.cleared_order_count} 笔订单与 ${res.cleared_item_count} 条明细提醒。`;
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
    head.append(node("h2", "报销超额提醒"), node("span", `${reimbursements.length} 单`, "muted detail"));
    panel.append(head);

    if (reimbursements.length === 0) {
      panel.append(node("p", "当前无报销超额提醒。", "muted empty-hint"));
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
        node(
          "span",
          reimb.alert_kind === "draft_claim_excess"
            ? "草稿申报超额"
            : reimb.alert_kind === "submitted_claim_excess"
              ? "已提交申报超额"
              : "退款超额待退回",
          "badge badge-warn",
        ),
      );

      const metaParts = [
        `申报 ${formatMoney(reimb.total_claimed_base_cents, reimb.base_currency)}`,
        `已打款 ${formatMoney(reimb.total_reimbursed_base_cents, reimb.base_currency)}`,
        ...(reimb.over_reimbursed_base_cents > 0
          ? [`需退回 ${formatMoney(reimb.over_reimbursed_base_cents, reimb.base_currency)}`]
          : []),
      ];
      mainCol.append(titleLine, node("p", metaParts.join(" · "), "muted detail"), node("p", reimb.guidance, "detail"));

      const jumpBtn = node("button", "前往报销管理", "primary");
      jumpBtn.type = "button";
      jumpBtn.addEventListener("click", () => void deps.onOpenReimbursements());
      top.append(mainCol, jumpBtn);

      const itemList = node("ul", undefined, "refund-list");
      for (const item of reimb.items) {
        const li = node("li");
        li.append(
          node("span", `${item.paid_on} · ${item.order_item_title}（${item.merchant_name}）`),
          node(
            "span",
            `申报 ${formatMoney(item.claimed_base_cents, reimb.base_currency)} · 可报上限 ${formatMoney(item.max_claimable_base_cents, reimb.base_currency)}`,
            "bar-amount",
          ),
        );
        itemList.append(li);
      }

      card.append(top, itemList);

      if (reimb.alert_kind === "draft_claim_excess" && reimb.items.length > 0) {
        const draftDetails = node("details", undefined, "inline-edit review-inline-edit");
        draftDetails.append(node("summary", "调低草稿申报额"));

        const draftForm = node("form", undefined, "review-inline-form");
        const inputs: Array<{ orderItemId: string; input: HTMLInputElement }> = [];
        for (const item of reimb.items) {
          const suggested = Math.min(item.claimed_base_cents, item.max_claimable_base_cents);
          const inp = node("input");
          inp.type = "text";
          inp.inputMode = "decimal";
          inp.name = `claim_${item.order_item_id}`;
          inp.value = suggested > 0 ? centsToYuanInput(suggested) : "";
          inp.placeholder = "留空则移除";
          inputs.push({ orderItemId: item.order_item_id, input: inp });
          draftForm.append(
            labeled(
              `${item.order_item_title}（上限 ${formatMoney(item.max_claimable_base_cents, reimb.base_currency)}）`,
              inp,
            ),
          );
        }

        const updateDraftBtn = node("button", "更新申报额", "primary");
        updateDraftBtn.type = "submit";
        draftForm.append(updateDraftBtn);

        draftForm.addEventListener("submit", (event) => {
          event.preventDefault();
          void runAction(updateDraftBtn, async () => {
            const nextItems: Array<{ order_item_id: string; claimed_base_cents: number }> = [];
            for (const entry of inputs) {
              const raw = entry.input.value.trim();
              if (!raw) continue;
              const cents = parseYuanToCents(raw, { allowNegative: false, allowZero: true });
              if (cents > 0) nextItems.push({ order_item_id: entry.orderItemId, claimed_base_cents: cents });
            }
            const res = await deps.api<{ guidance: string }>(`${base}/review-queue/resolve`, "POST", {
              action: "resolve_reimbursement_excess_hint",
              reimbursement_id: reimb.reimbursement_id,
              items: nextItems,
              expected_version: reimb.version,
            });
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
    return reviewPanel(
      "导入冲突与边界流水",
      "暂无导入冲突或边界待核流水。",
      rows.map((row) => {
        const card = node("article", undefined, "review-card");
        const reason = row.disposition_reason ?? "";
        const titleLine = node("div", undefined, "ledger-title-line");
        titleLine.append(
          node("span", row.occurred_on, "date-pill"),
          node("strong", row.counterparty_name ?? "未命名流水"),
          node("strong", formatMoney(row.amount_cents, row.currency)),
        );
        card.append(
          titleLine,
          node(
            "p",
            `${row.source_platform} · ${row.source_account_id || "未命名来源"} · ${IMPORT_ERRORS[reason] ?? reason}`,
            "muted detail",
          ),
        );

        for (const target of row.targets) {
          if (target.payment_amount_cents !== null) {
            card.append(detailRow("已存在支付金额", formatMoney(target.payment_amount_cents, row.currency)));
          }
        }
        if (row.batch_status !== "committed") {
          card.append(node("p", "请先在导入页提交对应批次后再处理。", "muted detail"));
          return card;
        }

        const engage = (resolution: string, note?: string, adjustments?: object) =>
          deps.api(base + "/review-queue/resolve", "POST", {
            action: "resolve_source_conflict",
            source_record_id: row.id,
            expected_version: row.version,
            resolution,
            ...(note ? { reason: note, expected_payment_version: row.targets[0]?.payment_version } : {}),
            ...adjustments,
          });

        const actions = node("div", undefined, "actions");
        actions.append(
          reviewButton("忽略此行（保留现有）", async () => {
            await engage("keep_existing");
            return "已忽略该条导入流水。";
          }),
        );
        card.append(actions);

        if (reason === "allocation_frozen") {
          card.append(node("p", IMPORT_ERRORS.adjust_frozen_allocation_required, "muted detail"));
          const target = row.targets.length === 1 ? row.targets[0] : undefined;
          const frozen = target?.frozen_items.length === 1 ? target.frozen_items[0] : undefined;
          if (frozen) {
            const reasonInput = node("input");
            reasonInput.required = true;
            reasonInput.maxLength = 500;
            reasonInput.placeholder = "填写调整原因";
            const amounts = ["原币分摊（元）", "实付分摊（元）", "本位币分摊（元）"].map((label) => {
              const control = node("input");
              control.type = "text";
              control.inputMode = "decimal";
              control.placeholder = "如 120.00";
              control.required = true;
              return { control, label };
            });
            card.append(
              node("p", `受影响消费：${frozen.title}`, "detail"),
              reviewForm(
                "调整分摊并应用",
                [...amounts.map(({ control, label }) => labeled(label, control)), labeled("调整原因", reasonInput)],
                async () => {
                  await engage("apply_incoming", reasonInput.value.trim(), {
                    order_item_id: frozen.id,
                    allocated_order_cents: parseYuanToCents(amounts[0]!.control.value, {
                      allowNegative: false,
                      allowZero: true,
                    }),
                    allocated_payment_cents: parseYuanToCents(amounts[1]!.control.value, {
                      allowNegative: false,
                      allowZero: true,
                    }),
                    allocated_base_cents: parseYuanToCents(amounts[2]!.control.value, {
                      allowNegative: false,
                      allowZero: true,
                    }),
                  });
                  return "已应用新账单行并记录分摊调整。";
                },
              ),
            );
          }
        } else if (
          (reason === "manually_edited" || reason === "payment_version_changed") &&
          row.targets.length === 1 &&
          row.targets[0]?.payment_version
        ) {
          const noteInput = node("input");
          noteInput.required = true;
          noteInput.maxLength = 500;
          noteInput.placeholder = "填写覆盖原因";
          card.append(
            reviewForm("覆盖应用新账单行", [labeled("覆盖原因", noteInput)], async () => {
              await engage("apply_incoming", noteInput.value.trim());
              return "已覆盖应用新账单行。";
            }),
          );
        }
        return card;
      }),
    );
  }

  function renderData(all: ReviewQueueResponse, data: ReviewQueueResponse = all): void {
    const frozenTargets = collectFrozenTargets(data);
    const frozenCount = data === all ? frozenTargets.length : collectFrozenTargets(all).length;
    const nodes: HTMLElement[] = [renderCompactHeaderBar(all, frozenCount)];

    if (all.total_count > 0 && activeSection !== "reimbursements") {
      const filterDetails = node("details", undefined, "panel filter-panel");
      filterDetails.open = Boolean(currentMonth);
      filterDetails.append(node("summary", "按账月 / 来源 / 关键词筛选"), filters);
      nodes.push(filterDetails);
    }

    if (activeSection === "all" || activeSection === "payments" || activeSection === "refunds") {
      const center = reviewCenter({
        payments: activeSection === "refunds" ? [] : data.payments,
        accounts,
        history,
        api: deps.api,
        inform: deps.inform,
        run: runAction,
      });
      if (center.childElementCount > 0) nodes.push(center);
    }

    if (
      data !== all &&
      !data.order_items.length &&
      !data.payments.length &&
      !data.refunds?.length &&
      !data.incomes?.length &&
      !data.source_conflicts?.length
    ) {
      nodes.push(node("p", "没有符合当前筛选条件的待核记录。", "muted"));
    }

    if (data.total_count === 0) {
      const emptyPanel = node("section", undefined, "panel review-empty");
      emptyPanel.append(
        node("h2", "全部核清，暂无待核对项"),
        node("p", "所有已入账的支出、收入与退款均已核对完成。可前往「月度对账」核平银行余额。", "muted"),
      );
      nodes.push(emptyPanel);
    } else {
      if ((activeSection === "all" && data.payments.length > 0) || activeSection === "payments") {
        nodes.push(renderPaymentsSection(data.payments));
      }
      if ((activeSection === "all" && data.order_items.length > 0) || activeSection === "items") {
        nodes.push(renderOrderItemsSection(data.order_items));
      }
      if ((activeSection === "all" && (data.refunds?.length ?? 0) > 0) || activeSection === "refunds") {
        nodes.push(renderRefundsSection(data.refunds ?? []));
      }
      if ((activeSection === "all" && (data.incomes?.length ?? 0) > 0) || activeSection === "incomes") {
        nodes.push(renderIncomeReviewSection(data.incomes ?? []));
      }
      if (
        (activeSection === "all" && (data.source_conflicts?.length ?? 0) > 0) ||
        activeSection === "source_conflicts"
      ) {
        nodes.push(renderSourceConflicts(data.source_conflicts ?? []));
      }
      if ((activeSection === "all" && data.reimbursements.length > 0) || activeSection === "reimbursements") {
        nodes.push(renderReimbursementsSection(data.reimbursements));
      }
      if (activeSection === "frozen" || (activeSection === "all" && frozenTargets.length > 0)) {
        nodes.push(renderFrozenAdjustSection(frozenTargets));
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
      if (data.space_id !== selectedSpace.id || decisions.space_id !== selectedSpace.id) {
        throw new Error("空间已变化，请刷新。");
      }
      const candidates = data.refunds?.length
        ? await deps.api<{ items: SearchableExpenseItem[] }>(`${base}/ledger?record_type=expenses&limit=500`).catch(
            () => null,
          )
        : null;
      if (seq !== requestSeq) return;
      history = decisions;
      filtered = data;
      filters = reviewFilters(
        data,
        (subset) => {
          filtered = subset;
          renderData(data, subset);
        },
        {
          onMonthChange: (nextMonth) => {
            if (nextMonth !== currentMonth) {
              currentMonth = nextMonth;
              deps.onMonthChange?.(nextMonth);
            }
          },
        },
      );
      recentItems = candidates?.items ?? [];
      deps.onReviewCountChange(data.total_count);
      if (currentMonth) {
        filters.querySelector<HTMLInputElement>("input[type=month]")!.value = currentMonth;
        filters.dispatchEvent(new Event("submit", { cancelable: true }));
      } else {
        renderData(data);
      }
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
