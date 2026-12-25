import { centsToDecimalString, parseDecimalToCents } from "./account-payload";
import { createAttachmentSection } from "./attachments";
import type { AccountItem } from "./dictionaries";
import type { OverviewMember, OverviewSpace } from "./overview";

export type ReimbursementStatus = "draft" | "submitted" | "paid" | "cancelled";

export interface ReimbursementItemDetail {
  id: string;
  reimbursement_id: string;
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
  unpaid_base_cents: number;
  over_reimbursed_base_cents: number;
}

export interface ReimbursementPayoutDetail {
  id: string;
  reimbursement_id: string;
  order_item_id: string;
  order_item_title: string;
  payout_base_cents: number;
  reimbursed_account_id: string | null;
  reimbursed_account_name: string | null;
  paid_on: string;
  note: string | null;
  created_at: string;
}

export interface ReimbursementCashReturnDetail {
  id: string;
  reimbursement_id: string;
  order_item_id: string;
  order_item_title: string;
  amount_base_cents: number;
  return_account_id: string | null;
  return_account_name: string | null;
  returned_on: string;
  note: string | null;
  created_at: string;
}

export interface ReimbursementRecord {
  id: string;
  space_id: string;
  claimant_user_id: string;
  claimant_display_name: string;
  title: string;
  status: ReimbursementStatus;
  claim_excess_flagged: boolean;
  submitted_at: string | null;
  paid_at: string | null;
  cancelled_at: string | null;
  over_reimbursed_base_cents: number;
  version: number;
  note: string | null;
  created_at: string;
  updated_at: string;
  total_claimed_base_cents: number;
  total_reimbursed_base_cents: number;
  total_returned_base_cents: number;
  total_unpaid_base_cents: number;
  items: ReimbursementItemDetail[];
  payouts: ReimbursementPayoutDetail[];
  cash_returns: ReimbursementCashReturnDetail[];
}

interface ListReimbursementsResponse {
  space_id: string;
  base_currency: string;
  timezone: string;
  total_count: number;
  reimbursements: ReimbursementRecord[];
}

export interface OrderItemCandidate {
  id: string;
  title: string;
  merchant_name: string;
  paid_on: string;
  allocated_base_cents: number;
  refunded_principal_base_cents: number;
  reimbursement_deduction_base_cents: number;
  net_base_cents: number;
  accounting_type: string;
}

export interface ReimbursementsUiDeps {
  api<T>(path: string, method?: string, body?: object): Promise<T>;
  inform(text: string, isError?: boolean): void;
  onSelectSpace(spaceId: string): Promise<void>;
}

export const REIMBURSEMENT_ERRORS: Readonly<Record<string, string>> = {
  invalid_reimbursement_id: "报销单编号无效。",
  invalid_reimbursement_title: "请输入 1–200 个字符的报销单标题。",
  invalid_reimbursement_status: "报销单状态筛选无效。",
  invalid_reimbursement_items: "请添加至少一条有效的报销明细。",
  duplicate_order_item_id: "同一报销单不能重复挂载同一消费明细。",
  order_item_already_claimed: "该消费明细已归属其他有效报销单，不能重复挂载。",
  invalid_claimant_user_id: "请选择有效的报销人。",
  claimant_membership_required: "报销人必须是当前空间的活跃成员。",
  reimbursement_not_found: "未找到该报销单。",
  reimbursement_item_not_found: "未找到该报销明细。",
  order_item_not_reimbursable: "草稿导入中的明细不可加入报销单。",
  reimbursement_not_draft: "仅草稿状态的报销单允许此操作。",
  reimbursement_not_submitted: "仅已提交状态的报销单允许此操作。",
  reimbursement_not_over_reimbursed: "该报销单当前不存在超额待退回余额。",
  reimbursement_empty_items: "提交前请至少挂载一条消费明细。",
  reimbursement_claim_exceeds_net: "申报金额超过明细剩余可报销净额，请先调整申报额。",
  reimbursement_has_payouts: "已有打款流水的报销单不可退回草稿或取消。",
  reimbursement_in_use: "该报销单已产生打款或退回记录，无法删除。",
  reimbursement_has_attachments: "该报销单仍挂载附件，请先删除附件后再删除草稿。",
  payout_exceeds_claimed: "累计打款额超过该明细申报金额。",
  return_exceeds_over_reimbursed: "退回金额超过该明细当前超额余额。",
  reimbursement_write_conflict: "报销单或关联记录已被并发修改，请刷新后重试。",
  invalid_expected_version: "版本号参数无效。",
};

const STATUS_LABEL: Record<ReimbursementStatus, string> = {
  draft: "草稿",
  submitted: "已提交",
  paid: "已打款",
  cancelled: "已取消",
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

function formatMoney(cents: number, currency: string): string {
  const negative = cents < 0;
  const decimal = centsToDecimalString(Math.abs(cents));
  const [whole = "0", frac = "00"] = decimal.split(".");
  const grouped = whole.replace(/\B(?=(\d{3})+(?!\d))/g, ",");
  const prefix = CURRENCY_SYMBOL[currency] ?? `${currency} `;
  return `${negative ? "-" : ""}${prefix}${grouped}.${frac}`;
}

function labeled(text: string, control: HTMLElement): HTMLLabelElement {
  const label = node("label", text);
  label.append(control);
  return label;
}

function makeSelect(
  name: string,
  options: Array<{ value: string; label: string }>,
  currentValue = "",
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

function statusBadgeClass(reimb: ReimbursementRecord): string {
  if (reimb.over_reimbursed_base_cents > 0) return "badge badge-warn";
  if (reimb.status === "paid") return "badge badge-info";
  if (reimb.status === "submitted") return "badge badge-asset";
  return "badge";
}

interface DraftItemRowRef {
  row: HTMLDivElement;
  getValue(): { order_item_id: string; claimed_base_cents: number } | null;
}

function createDraftItemPicker(
  candidates: readonly OrderItemCandidate[],
  currency: string,
  initialItems: readonly { order_item_id: string; claimed_base_cents: number }[] = [],
): {
  wrapper: HTMLElement;
  collectItems(): Array<{ order_item_id: string; claimed_base_cents: number }>;
} {
  const wrapper = node("div", undefined, "reimb-item-picker");
  const rowsContainer = node("div", undefined, "reimb-picker-rows");
  const rowRefs: DraftItemRowRef[] = [];

  const candidateOptions = [
    { value: "", label: "请选择消费明细…" },
    ...candidates.map((item) => {
      const postRefund = Math.max(0, item.allocated_base_cents - item.refunded_principal_base_cents);
      return {
        value: item.id,
        label: `${item.paid_on} · ${item.title} (${item.merchant_name}) · 退后净额 ${formatMoney(postRefund, currency)}`,
      };
    }),
  ];
  const candidateById = new Map(candidates.map((c) => [c.id, c]));

  function addRow(initial?: { order_item_id: string; claimed_base_cents: number }) {
    const row = node("div", undefined, "reimb-picker-row");
    const opts = [...candidateOptions];
    if (initial && !candidateById.has(initial.order_item_id)) {
      opts.push({ value: initial.order_item_id, label: `明细 ${initial.order_item_id}` });
    }
    const select = makeSelect("order_item_id", opts, initial?.order_item_id ?? "");
    const amountInput = node("input");
    amountInput.type = "text";
    amountInput.placeholder = "申报金额（如 100.00）";
    amountInput.value = initial ? centsToDecimalString(initial.claimed_base_cents) : "";

    select.addEventListener("change", () => {
      const picked = candidateById.get(select.value);
      if (picked && !amountInput.value.trim()) {
        const postRefund = Math.max(0, picked.allocated_base_cents - picked.refunded_principal_base_cents);
        if (postRefund > 0) amountInput.value = centsToDecimalString(postRefund);
      }
    });

    const removeBtn = node("button", "移除", "danger");
    removeBtn.type = "button";
    const ref: DraftItemRowRef = {
      row,
      getValue() {
        const orderItemId = select.value.trim();
        const rawAmt = amountInput.value.trim();
        if (!orderItemId && !rawAmt) return null;
        if (!orderItemId) throw new Error("请选择明细行对应的消费记录。");
        const cents = parseDecimalToCents(rawAmt, false);
        if (!cents || cents <= 0) throw new Error("每条报销明细的申报金额必须大于 0。");
        return { order_item_id: orderItemId, claimed_base_cents: cents };
      },
    };
    removeBtn.addEventListener("click", () => {
      const idx = rowRefs.indexOf(ref);
      if (idx >= 0) rowRefs.splice(idx, 1);
      row.remove();
    });

    row.append(labeled("消费明细", select), labeled(`申报额 (${currency})`, amountInput), removeBtn);
    rowRefs.push(ref);
    rowsContainer.append(row);
  }

  if (initialItems.length > 0) {
    for (const item of initialItems) addRow(item);
  } else {
    addRow();
  }

  const addBtn = node("button", "+ 添加明细行");
  addBtn.type = "button";
  addBtn.addEventListener("click", () => addRow());

  wrapper.append(rowsContainer, addBtn);
  return {
    wrapper,
    collectItems() {
      const seen = new Set<string>();
      const out: Array<{ order_item_id: string; claimed_base_cents: number }> = [];
      for (const ref of rowRefs) {
        const val = ref.getValue();
        if (!val) continue;
        if (seen.has(val.order_item_id)) throw new Error("同一报销单不能重复选择同一条消费明细。");
        seen.add(val.order_item_id);
        out.push(val);
      }
      return out;
    },
  };
}

export async function buildReimbursementsPage(params: {
  spaces: OverviewSpace[];
  selectedSpace: OverviewSpace;
  defaultSpaceId: string | null;
  currentUserId: string;
  members: OverviewMember[];
  accounts: AccountItem[];
  orderItemCandidates: OrderItemCandidate[];
  deps: ReimbursementsUiDeps;
}): Promise<HTMLElement> {
  const { spaces, selectedSpace, defaultSpaceId, currentUserId, members, accounts, orderItemCandidates, deps } = params;

  const container = node("div", undefined, "overview");
  const cur = selectedSpace.base_currency;
  const isHousehold = selectedSpace.kind === "household";
  const base = `/api/spaces/${selectedSpace.id}/reimbursements`;
  const activeFundingAccounts = accounts.filter(
    (a) => a.account_kind === "funding_account" && !a.is_archived && a.currency === cur,
  );

  const header = node("div", undefined, "overview-head");
  const titleBlock = node("div");
  titleBlock.append(
    node("h2", "报销单管理", "page-title"),
    node(
      "p",
      `${isHousehold ? "家庭空间" : "个人空间"} · 本位币 ${cur} · 时区 ${selectedSpace.timezone}`,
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
  spaceSelect.addEventListener("change", () => void deps.onSelectSpace(spaceSelect.value));
  header.append(titleBlock, labeled("当前空间", spaceSelect));
  container.append(header);

  let statusFilter = "";
  const resultsRegion = node("div", undefined, "overview-results");

  async function runAction(button: HTMLButtonElement, task: () => Promise<void>, okMessage: string) {
    deps.inform("");
    button.disabled = true;
    try {
      await task();
      await refreshList();
      deps.inform(okMessage);
    } catch (error) {
      deps.inform(error instanceof Error ? error.message : "操作失败，请稍后重试。", true);
    } finally {
      button.disabled = false;
    }
  }

  const createDetails = node("details", undefined, "panel");
  const createSummary = node("summary", "+ 新建报销草稿");
  const createForm = node("form", undefined, "reimb-form");

  const titleInput = node("input");
  titleInput.name = "title";
  titleInput.required = true;
  titleInput.maxLength = 200;
  titleInput.placeholder = "例如：2026年2月差旅报销";

  const claimantSelect = makeSelect(
    "claimant_user_id",
    members.map((m) => ({ value: m.user_id, label: m.display_name })),
    currentUserId,
  );

  const noteInput = node("input");
  noteInput.name = "note";
  noteInput.maxLength = 500;
  noteInput.placeholder = "可选说明";

  const draftPicker = createDraftItemPicker(orderItemCandidates, cur);

  const createBtn = node("button", "创建草稿", "primary");
  createBtn.type = "submit";

  const topRow = node("div", undefined, "reimb-form-row");
  topRow.append(
    labeled("报销单标题", titleInput),
    ...(isHousehold && members.length > 0 ? [labeled("报销人", claimantSelect)] : []),
    labeled("备注", noteInput),
  );
  createForm.append(topRow, draftPicker.wrapper, createBtn);
  createForm.addEventListener("submit", (event) => {
    event.preventDefault();
    void runAction(
      createBtn,
      async () => {
        const items = draftPicker.collectItems();
        const payload: Record<string, unknown> = {
          title: titleInput.value.trim(),
          items,
          ...(isHousehold && claimantSelect.value ? { claimant_user_id: claimantSelect.value } : {}),
          ...(noteInput.value.trim() ? { note: noteInput.value.trim() } : {}),
        };
        await deps.api(base, "POST", payload);
        titleInput.value = "";
        noteInput.value = "";
        createDetails.open = false;
      },
      "报销草稿已创建。",
    );
  });
  createDetails.append(createSummary, createForm);
  container.append(createDetails);

  const filterBar = node("div", undefined, "preset-row");
  const filterButtons = new Map<string, HTMLButtonElement>();
  for (const [value, label] of [
    ["", "全部状态"],
    ["draft", "草稿"],
    ["submitted", "已提交"],
    ["paid", "已打款"],
    ["cancelled", "已取消"],
    ["over", "退款超额待退回"],
    ["excess_flagged", "申报超额阻塞"],
  ] as const) {
    const btn = node("button", label, value === statusFilter ? "primary" : "");
    btn.type = "button";
    btn.addEventListener("click", () => {
      statusFilter = value;
      for (const [k, b] of filterButtons) b.className = k === statusFilter ? "primary" : "";
      void refreshList();
    });
    filterButtons.set(value, btn);
    filterBar.append(btn);
  }
  container.append(filterBar, resultsRegion);

  function renderMetrics(allRows: readonly ReimbursementRecord[]): HTMLElement {
    const grid = node("section", undefined, "metric-grid");
    let draftCount = 0;
    let submittedUnpaid = 0;
    let submittedCount = 0;
    let overTotal = 0;
    let overCount = 0;
    let paidCount = 0;
    let excessFlagCount = 0;

    for (const r of allRows) {
      if (r.status === "cancelled") continue;
      if (r.claim_excess_flagged) excessFlagCount += 1;
      if (r.over_reimbursed_base_cents > 0) {
        overCount += 1;
        overTotal += r.over_reimbursed_base_cents;
      }
      if (r.status === "draft") draftCount += 1;
      else if (r.status === "submitted") {
        submittedCount += 1;
        submittedUnpaid += r.total_unpaid_base_cents;
      } else if (r.status === "paid") {
        paidCount += 1;
      }
    }

    const c1 = node("article", undefined, "panel metric-card metric-primary");
    c1.append(
      node("p", "已提交待打款", "metric-label"),
      node("p", formatMoney(submittedUnpaid, cur), "metric-value"),
      node("p", `${submittedCount} 张已提交 · ${draftCount} 张草稿`, "muted detail"),
    );

    const c2 = node("article", undefined, overCount > 0 ? "panel metric-card metric-warn" : "panel metric-card");
    c2.append(
      node("p", "退款超额待退回", "metric-label"),
      node("p", formatMoney(overTotal, cur), "metric-value"),
      node("p", overCount > 0 ? `${overCount} 张存在超额待退回` : "当前无超额待处理", "muted detail"),
    );

    const c3 = node("article", undefined, excessFlagCount > 0 ? "panel metric-card metric-warn" : "panel metric-card");
    c3.append(
      node("p", "申报超额阻塞", "metric-label"),
      node("p", `${excessFlagCount} 张`, "metric-value"),
      node("p", "需下调申报额后方可提交", "muted detail"),
    );

    const c4 = node("article", undefined, "panel metric-card");
    c4.append(
      node("p", "已打款", "metric-label"),
      node("p", `${paidCount} 张`, "metric-value"),
      node("p", `共 ${allRows.length} 张报销单`, "muted detail"),
    );

    grid.append(c1, c2, c3, c4);
    return grid;
  }

  function renderPayoutForm(reimb: ReimbursementRecord): HTMLElement {
    const box = node("div", undefined, "detail-box");
    box.append(node("h3", "登记报销打款入卡"));
    const unpaidItems = reimb.items.filter((item) => item.unpaid_base_cents > 0);
    if (unpaidItems.length === 0) {
      box.append(node("p", "该报销单全部明细已结清。", "muted detail"));
      return box;
    }

    const form = node("form", undefined, "reimb-form");
    const itemSelect = makeSelect(
      "order_item_id",
      unpaidItems.map((item) => ({
        value: item.order_item_id,
        label: `${item.order_item_title}（未结 ${formatMoney(item.unpaid_base_cents, cur)}）`,
      })),
      unpaidItems[0]!.order_item_id,
    );

    const amountInput = node("input");
    amountInput.type = "text";
    amountInput.name = "payout_base";
    amountInput.placeholder = "0.00";
    amountInput.value = centsToDecimalString(unpaidItems[0]!.unpaid_base_cents);

    itemSelect.addEventListener("change", () => {
      const picked = unpaidItems.find((i) => i.order_item_id === itemSelect.value);
      if (picked) amountInput.value = centsToDecimalString(picked.unpaid_base_cents);
    });

    const acctSelect = makeSelect(
      "reimbursed_account_id",
      [
        { value: "", label: "不指定入账账户" },
        ...activeFundingAccounts.map((a) => ({ value: a.id, label: `${a.name} (${a.currency})` })),
      ],
      "",
    );

    const paidOnInput = node("input");
    paidOnInput.type = "date";
    paidOnInput.name = "paid_on";

    const payoutNote = node("input");
    payoutNote.type = "text";
    payoutNote.name = "note";
    payoutNote.maxLength = 500;
    payoutNote.placeholder = "可选打款备注";

    const submitBtn = node("button", "登记打款", "primary");
    submitBtn.type = "submit";

    const topFields = node("div", undefined, "reimb-form-row");
    topFields.append(
      labeled("目标明细", itemSelect),
      labeled(`实收打款额 (${cur})`, amountInput),
      labeled("入账资金账户", acctSelect),
      labeled("到账日期（留空按空间今日）", paidOnInput),
      labeled("备注", payoutNote),
      submitBtn,
    );
    form.append(topFields);

    form.addEventListener("submit", (event) => {
      event.preventDefault();
      void runAction(
        submitBtn,
        async () => {
          const cents = parseDecimalToCents(amountInput.value.trim(), false);
          if (!cents || cents <= 0) throw new Error("打款金额必须大于 0。");
          await deps.api(`${base}/${reimb.id}/payouts`, "POST", {
            idempotency_key: crypto.randomUUID(),
            order_item_id: itemSelect.value,
            payout_base_cents: cents,
            ...(acctSelect.value ? { reimbursed_account_id: acctSelect.value } : {}),
            ...(paidOnInput.value ? { paid_on: paidOnInput.value } : {}),
            ...(payoutNote.value.trim() ? { note: payoutNote.value.trim() } : {}),
          });
        },
        "打款流水已登记。",
      );
    });

    box.append(form);
    return box;
  }

  function renderCashReturnForm(reimb: ReimbursementRecord): HTMLElement {
    const box = node("div", undefined, "detail-box");
    box.append(node("h3", "登记退款差额现金退回"));
    const overItems = reimb.items.filter((i) => i.over_reimbursed_base_cents > 0);
    if (overItems.length === 0) return box;

    const form = node("form", undefined, "reimb-form");
    const itemSelect = makeSelect(
      "order_item_id",
      overItems.map((i) => ({
        value: i.order_item_id,
        label: `${i.order_item_title}（超额 ${formatMoney(i.over_reimbursed_base_cents, cur)}）`,
      })),
      overItems[0]!.order_item_id,
    );

    const amountInput = node("input");
    amountInput.type = "text";
    amountInput.required = true;
    amountInput.value = centsToDecimalString(overItems[0]!.over_reimbursed_base_cents);
    itemSelect.addEventListener("change", () => {
      const picked = overItems.find((i) => i.order_item_id === itemSelect.value);
      if (picked) amountInput.value = centsToDecimalString(picked.over_reimbursed_base_cents);
    });

    const acctSelect = makeSelect(
      "return_account_id",
      [
        { value: "", label: "不指定退回资金账户" },
        ...activeFundingAccounts.map((a) => ({ value: a.id, label: `${a.name} (${a.currency})` })),
      ],
      "",
    );

    const returnedOnInput = node("input");
    returnedOnInput.type = "date";
    returnedOnInput.name = "returned_on";

    const returnNote = node("input");
    returnNote.type = "text";
    returnNote.maxLength = 500;
    returnNote.placeholder = "可选说明";

    const submitBtn = node("button", "登记现金退回", "primary");
    submitBtn.type = "submit";

    const row = node("div", undefined, "reimb-form-row");
    row.append(
      labeled("来源超额明细", itemSelect),
      labeled(`退回金额 (${cur})`, amountInput),
      labeled("退回资金账户", acctSelect),
      labeled("退回日期（留空按空间今日）", returnedOnInput),
      labeled("备注", returnNote),
      submitBtn,
    );
    form.append(row);

    form.addEventListener("submit", (event) => {
      event.preventDefault();
      void runAction(
        submitBtn,
        async () => {
          const cents = parseDecimalToCents(amountInput.value, false);
          if (!cents || cents <= 0) throw new Error("退回金额必须大于 0。");
          await deps.api(`${base}/${reimb.id}/cash-returns`, "POST", {
            order_item_id: itemSelect.value,
            amount_base_cents: cents,
            ...(acctSelect.value ? { return_account_id: acctSelect.value } : {}),
            ...(returnedOnInput.value ? { returned_on: returnedOnInput.value } : {}),
            ...(returnNote.value.trim() ? { note: returnNote.value.trim() } : {}),
          });
        },
        "现金退回已登记。",
      );
    });

    box.append(form);
    return box;
  }

  function renderReimbursementCard(reimb: ReimbursementRecord): HTMLElement {
    const details = node("details", undefined, "ledger-item");
    if (reimb.over_reimbursed_base_cents > 0 || reimb.claim_excess_flagged) {
      details.open = true;
    }

    const summaryEl = node("summary", undefined, "ledger-row");
    const mainCol = node("div", undefined, "ledger-row-main");
    const titleLine = node("div", undefined, "ledger-title-line");
    titleLine.append(node("span", STATUS_LABEL[reimb.status], statusBadgeClass(reimb)), node("strong", reimb.title));
    if (reimb.claim_excess_flagged) {
      titleLine.append(node("span", "申报超额阻塞", "badge badge-warn"));
    }
    if (reimb.over_reimbursed_base_cents > 0) {
      titleLine.append(node("span", `超额 ${formatMoney(reimb.over_reimbursed_base_cents, cur)}`, "badge badge-warn"));
    }

    const metaParts = [
      `报销人：${reimb.claimant_display_name}`,
      `${reimb.items.length} 条明细`,
      `已打款 ${formatMoney(reimb.total_reimbursed_base_cents, cur)}`,
    ];
    if (reimb.total_returned_base_cents > 0) {
      metaParts.push(`已退回 ${formatMoney(reimb.total_returned_base_cents, cur)}`);
    }
    if (reimb.note) metaParts.push(reimb.note);
    mainCol.append(titleLine, node("span", metaParts.join(" · "), "muted detail"));

    const amountCol = node("div", undefined, "ledger-row-amount");
    amountCol.append(
      node("strong", formatMoney(reimb.total_claimed_base_cents, cur)),
      node(
        "span",
        reimb.status === "cancelled"
          ? "已取消"
          : reimb.total_unpaid_base_cents > 0
            ? `未结 ${formatMoney(reimb.total_unpaid_base_cents, cur)}`
            : "已全部结清",
        "muted detail",
      ),
    );
    summaryEl.append(mainCol, amountCol);

    const body = node("div", undefined, "ledger-detail-body");

    const actionBar = node("div", undefined, "actions");
    if (reimb.status === "draft") {
      const submitBtn = node("button", "提交报销", "primary");
      submitBtn.type = "button";
      submitBtn.disabled = reimb.items.length === 0 || reimb.claim_excess_flagged;
      submitBtn.addEventListener("click", () => {
        void runAction(
          submitBtn,
          () => deps.api(`${base}/${reimb.id}/submit`, "POST", { expected_version: reimb.version }),
          "报销单已提交，相关消费明细已冻结分摊。",
        );
      });
      actionBar.append(submitBtn);

      const delBtn = node("button", "删除草稿", "danger");
      delBtn.type = "button";
      delBtn.addEventListener("click", () => {
        if (!window.confirm(`删除草稿报销单「${reimb.title}」？`)) return;
        void runAction(
          delBtn,
          () => deps.api(`${base}/${reimb.id}?expected_version=${reimb.version}`, "DELETE"),
          "草稿已删除。",
        );
      });
      actionBar.append(delBtn);
    } else if (reimb.status === "submitted" && reimb.payouts.length === 0) {
      const returnBtn = node("button", "退回草稿修改");
      returnBtn.type = "button";
      returnBtn.addEventListener("click", () => {
        if (!window.confirm(`将「${reimb.title}」退回草稿修改？`)) return;
        void runAction(
          returnBtn,
          () => deps.api(`${base}/${reimb.id}/return-to-draft`, "POST", { expected_version: reimb.version }),
          "报销单已退回草稿。",
        );
      });
      const cancelBtn = node("button", "取消报销单", "danger");
      cancelBtn.type = "button";
      cancelBtn.addEventListener("click", () => {
        if (!window.confirm(`取消报销单「${reimb.title}」？取消后明细可重新用于新报销单。`)) return;
        void runAction(
          cancelBtn,
          () => deps.api(`${base}/${reimb.id}/cancel`, "POST", { expected_version: reimb.version }),
          "报销单已取消。",
        );
      });
      actionBar.append(returnBtn, cancelBtn);
    }
    if (actionBar.childElementCount > 0) body.append(actionBar);

    const itemsBox = node("div", undefined, "detail-box");
    itemsBox.append(node("h3", `挂载消费明细（${reimb.items.length}）`));
    if (reimb.items.length === 0) {
      itemsBox.append(node("p", "暂无挂载明细，请编辑草稿添加。", "muted detail"));
    } else {
      const ul = node("ul", undefined, "refund-list");
      for (const item of reimb.items) {
        const li = node("li");
        const left = node(
          "span",
          `${item.paid_on} · ${item.order_item_title} (${item.merchant_name}) · 退后净额 ${formatMoney(item.post_refund_base_cents, cur)}`,
        );
        const rightParts = [
          `申报 ${formatMoney(item.claimed_base_cents, cur)}`,
          `已打款 ${formatMoney(item.reimbursed_base_cents, cur)}`,
        ];
        if (item.returned_base_cents > 0) rightParts.push(`已退回 ${formatMoney(item.returned_base_cents, cur)}`);
        if (item.over_reimbursed_base_cents > 0) rightParts.push(`超额 ${formatMoney(item.over_reimbursed_base_cents, cur)}`);
        li.append(left, node("span", rightParts.join(" · "), "bar-amount"));
        ul.append(li);
      }
      itemsBox.append(ul);
    }
    body.append(itemsBox);

    if (reimb.status === "draft") {
      const editDetails = node("details", undefined, "detail-box");
      editDetails.append(node("summary", "编辑草稿内容与申报明细"));
      const editForm = node("form", undefined, "reimb-form");
      const editTitle = node("input");
      editTitle.required = true;
      editTitle.maxLength = 200;
      editTitle.value = reimb.title;
      const editNote = node("input");
      editNote.maxLength = 500;
      editNote.value = reimb.note ?? "";
      const editPicker = createDraftItemPicker(
        orderItemCandidates,
        cur,
        reimb.items.map((i) => ({ order_item_id: i.order_item_id, claimed_base_cents: i.claimed_base_cents })),
      );
      const saveBtn = node("button", "保存修改", "primary");
      saveBtn.type = "submit";
      const editRow = node("div", undefined, "reimb-form-row");
      editRow.append(labeled("标题", editTitle), labeled("备注", editNote));
      editForm.append(editRow, editPicker.wrapper, saveBtn);
      editForm.addEventListener("submit", (event) => {
        event.preventDefault();
        void runAction(
          saveBtn,
          async () => {
            await deps.api(`${base}/${reimb.id}`, "PATCH", {
              title: editTitle.value.trim(),
              note: editNote.value.trim() || null,
              items: editPicker.collectItems(),
              expected_version: reimb.version,
            });
          },
          "报销草稿已保存。",
        );
      });
      editDetails.append(editForm);
      body.append(editDetails);
    }

    if (reimb.status === "submitted") body.append(renderPayoutForm(reimb));
    if (reimb.over_reimbursed_base_cents > 0 && reimb.status !== "cancelled") body.append(renderCashReturnForm(reimb));

    if (reimb.payouts.length > 0) {
      const pBox = node("div", undefined, "detail-box");
      pBox.append(node("h3", `打款流水（${reimb.payouts.length}）`));
      const ul = node("ul", undefined, "refund-list");
      for (const p of reimb.payouts) {
        const li = node("li");
        const parts = [p.paid_on, p.order_item_title];
        if (p.reimbursed_account_name) parts.push(`入账 ${p.reimbursed_account_name}`);
        if (p.note) parts.push(p.note);
        li.append(node("span", parts.join(" · ")), node("span", formatMoney(p.payout_base_cents, cur), "bar-amount"));
        ul.append(li);
      }
      pBox.append(ul);
      body.append(pBox);
    }

    if (reimb.cash_returns.length > 0) {
      const rBox = node("div", undefined, "detail-box");
      rBox.append(node("h3", `现金退回记录（${reimb.cash_returns.length}）`));
      const ul = node("ul", undefined, "refund-list");
      for (const ret of reimb.cash_returns) {
        const li = node("li");
        const parts = [ret.returned_on, ret.order_item_title];
        if (ret.return_account_name) parts.push(`退回自 ${ret.return_account_name}`);
        if (ret.note) parts.push(ret.note);
        li.append(node("span", parts.join(" · ")), node("span", formatMoney(ret.amount_base_cents, cur), "bar-amount"));
        ul.append(li);
      }
      rBox.append(ul);
      body.append(rBox);
    }

    const attachmentsSection = createAttachmentSection({
      spaceId: selectedSpace.id,
      targets: [{ targetType: "reimbursement", targetId: reimb.id, label: "报销单附件" }],
      title: "发票与报销附件",
      deps,
    });
    body.append(attachmentsSection.element);
    details.addEventListener("toggle", () => {
      if (details.open) void attachmentsSection.ensureLoaded();
    });
    if (details.open) void attachmentsSection.ensureLoaded();

    details.append(summaryEl, body);
    return details;
  }

  let seq = 0;
  async function refreshList() {
    const mySeq = ++seq;
    resultsRegion.setAttribute("aria-busy", "true");
    try {
      const allData = await deps.api<ListReimbursementsResponse>(`${base}?limit=200`);
      if (mySeq !== seq) return;
      const allRows = allData.reimbursements;
      const filtered =
        statusFilter === ""
          ? allRows
          : statusFilter === "excess_flagged"
            ? allRows.filter((r) => r.claim_excess_flagged && r.status !== "cancelled")
            : statusFilter === "over"
              ? allRows.filter((r) => r.over_reimbursed_base_cents > 0 && r.status !== "cancelled")
              : allRows.filter((r) => r.status === statusFilter);

      const listPanel = node("section", undefined, "panel");
      const head = node("div", undefined, "bar-header");
      head.append(node("h2", "报销单列表"), node("span", `显示 ${filtered.length} / ${allRows.length} 张`, "muted detail"));
      listPanel.append(head);

      if (filtered.length === 0) {
        listPanel.append(node("p", "当前筛选条件下暂无报销单。", "muted empty-hint"));
      } else {
        const list = node("div", undefined, "ledger-list");
        for (const row of filtered) list.append(renderReimbursementCard(row));
        listPanel.append(list);
      }

      resultsRegion.replaceChildren(renderMetrics(allRows), listPanel);
    } catch (error) {
      if (mySeq !== seq) return;
      deps.inform(error instanceof Error ? error.message : "读取报销单列表失败。", true);
    } finally {
      if (mySeq === seq) resultsRegion.setAttribute("aria-busy", "false");
    }
  }

  await refreshList();
  return container;
}
