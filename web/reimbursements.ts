import { centsToDecimalString, parseDecimalToCents } from "./account-payload";
import { createAttachmentSection } from "./attachments";
import type { AccountItem } from "./dictionaries";
import type { OverviewMember, OverviewSpace } from "./overview";

export type ReimbursementStatus =
  | "draft"
  | "submitted"
  | "reimbursed"
  | "over_reimbursed"
  | "settled";

export type ReimbursementAdjustmentType = "cash_return" | "next_claim_offset";
export type ReimbursementAdjustmentStatus = "reserved" | "applied" | "cancelled";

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
  unpaid_base_cents: number;
  over_reimbursed_base_cents: number;
  unapplied_reserved_offset_base_cents: number;
  available_over_reimbursed_base_cents: number;
}

export interface ReimbursementOffsetApplicationDetail {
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

export interface ReimbursementPayoutDetail {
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
  created_at: string;
  offset_applications: ReimbursementOffsetApplicationDetail[];
}

export interface ReimbursementAdjustmentDetail {
  id: string;
  reimbursement_id: string;
  reimbursement_title: string;
  order_item_id: string;
  order_item_title: string;
  adjustment_type: ReimbursementAdjustmentType;
  status: ReimbursementAdjustmentStatus;
  amount_base_cents: number;
  applied_base_cents: number;
  remaining_base_cents: number;
  offset_target_reimbursement_id: string | null;
  offset_target_reimbursement_title: string | null;
  settled_on: string;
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
  reimbursed_at: string | null;
  over_reimbursed_base_cents: number;
  settled_at: string | null;
  version: number;
  note: string | null;
  created_at: string;
  updated_at: string;
  total_claimed_base_cents: number;
  total_reimbursed_base_cents: number;
  total_unpaid_base_cents: number;
  incoming_reserved_offset_base_cents: number;
  available_target_offset_base_cents: number;
  items: ReimbursementItemDetail[];
  payouts: ReimbursementPayoutDetail[];
  adjustments: ReimbursementAdjustmentDetail[];
  incoming_offsets: ReimbursementAdjustmentDetail[];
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
  invalid_claimant_user_id: "请选择有效的报销人。",
  claimant_membership_required: "报销人必须是当前空间的活跃成员。",
  reimbursement_not_found: "未找到该报销单。",
  reimbursement_item_not_found: "未找到该报销明细。",
  reimbursement_adjustment_not_found: "未找到该超额调整记录。",
  offset_target_not_found: "未找到目标报销单。",
  order_item_not_reimbursable: "草稿导入中的明细不可加入报销单。",
  reimbursement_not_draft: "仅草稿状态的报销单允许此操作。",
  reimbursement_not_submitted: "仅已提交状态的报销单允许此操作。",
  reimbursement_not_over_reimbursed: "仅超额待冲抵状态的报销单允许登记调整。",
  reimbursement_empty_items: "提交前请至少挂载一条消费明细。",
  reimbursement_claim_exceeds_net: "申报金额超过明细剩余可报销净额，请先调整申报额。",
  reimbursement_has_payouts: "已有打款流水的报销单不可退回草稿。",
  reimbursement_in_use: "该报销单已被冲抵或打款记录引用，无法删除。",
  reimbursement_has_attachments: "该报销单仍挂载附件或存在定稿中的附件，请先删除附件后再删除草稿。",
  payout_exceeds_claimed: "累计打款额超过该明细申报金额。",
  reimbursement_write_conflict: "报销单或关联记录已被并发修改，请刷新后重试。",
  adjustment_exceeds_over_reimbursed: "调整金额超过当前未预留的超额余额。",
  invalid_offset_target_status: "下期冲抵仅可指向同空间的草稿或已提交报销单。",
  offset_self_reference: "报销单不能指向自身进行下期冲抵。",
  offset_cycle_detected: "检测到循环冲抵，请更换目标报销单。",
  offset_exceeds_target_balance: "冲抵金额超过目标报销单的剩余可抵余额。",
  offset_target_mismatch: "所选冲抵预留记录指向了其他报销单，已拒绝并回滚。",
  offset_adjustment_not_reserved: "仅预留中的下期冲抵记录可在打款时应用。",
  offset_exceeds_adjustment_remaining: "累计应用金额超过该冲抵预留额度。",
  offset_applied_mismatch: "冲抵应用明细之和与抵扣总额不一致。",
  adjustment_not_cancellable: "仅存在未应用余额的预留下期冲抵可取消或释放余款。",
  reserved_offset_exceeds_target_balance: "目标报销单剩余未结余额不能低于尚未应用的预留冲抵总额，请先应用冲抵或取消预留。",
  reserved_offset_exceeds_over_reimbursed: "当前存在预留中的下期冲抵，请先取消预留后再调增分摊。",
  invalid_paid_at: "打款时间格式无效，请使用有效 ISO 时间。",
  invalid_expected_version: "版本号参数无效。",
};

const STATUS_LABEL: Record<ReimbursementStatus, string> = {
  draft: "草稿",
  submitted: "已提交",
  reimbursed: "已打款",
  over_reimbursed: "超额待冲抵",
  settled: "已结清",
};

const ADJUSTMENT_TYPE_LABEL: Record<ReimbursementAdjustmentType, string> = {
  cash_return: "现金退回",
  next_claim_offset: "下期冲抵",
};

const ADJUSTMENT_STATUS_LABEL: Record<ReimbursementAdjustmentStatus, string> = {
  reserved: "预留中",
  applied: "已应用",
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

function statusBadgeClass(status: ReimbursementStatus): string {
  if (status === "over_reimbursed") return "badge badge-warn";
  if (status === "reimbursed" || status === "settled") return "badge badge-info";
  if (status === "submitted") return "badge badge-asset";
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
        if (postRefund > 0) {
          amountInput.value = centsToDecimalString(postRefund);
        }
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

    row.append(
      labeled("消费明细", select),
      labeled(`申报额 (${currency})`, amountInput),
      removeBtn,
    );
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
        if (seen.has(val.order_item_id)) {
          throw new Error("同一报销单不能重复选择同一条消费明细。");
        }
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
  const {
    spaces,
    selectedSpace,
    defaultSpaceId,
    currentUserId,
    members,
    accounts,
    orderItemCandidates,
    deps,
  } = params;

  const container = node("div", undefined, "overview");
  const cur = selectedSpace.base_currency;
  const isHousehold = selectedSpace.kind === "household";
  const base = `/api/spaces/${selectedSpace.id}/reimbursements`;
  const activeFundingAccounts = accounts.filter(
    (a) => a.account_kind === "funding_account" && !a.is_archived,
  );

  // Header + Space switcher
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

  // Create draft reimbursement panel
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

  // Filter row
  const filterBar = node("div", undefined, "preset-row");
  const filterButtons = new Map<string, HTMLButtonElement>();
  for (const [value, label] of [
    ["", "全部状态"],
    ["draft", "草稿"],
    ["submitted", "已提交"],
    ["reimbursed", "已打款"],
    ["over_reimbursed", "超额待冲抵"],
    ["settled", "已结清"],
    ["excess_flagged", "申报超额阻塞"],
  ] as const) {
    const btn = node("button", label, value === statusFilter ? "primary" : "");
    btn.type = "button";
    btn.addEventListener("click", () => {
      statusFilter = value;
      for (const [k, b] of filterButtons) {
        b.className = k === statusFilter ? "primary" : "";
      }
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
    let doneCount = 0;
    let excessFlagCount = 0;

    for (const r of allRows) {
      if (r.claim_excess_flagged) excessFlagCount += 1;
      if (r.status === "draft") draftCount += 1;
      else if (r.status === "submitted") {
        submittedCount += 1;
        submittedUnpaid += r.total_unpaid_base_cents;
      } else if (r.status === "over_reimbursed") {
        overCount += 1;
        overTotal += r.over_reimbursed_base_cents;
      } else {
        doneCount += 1;
      }
    }

    const c1 = node("article", undefined, "panel metric-card metric-primary");
    c1.append(
      node("p", "已提交待打款", "metric-label"),
      node("p", formatMoney(submittedUnpaid, cur), "metric-value"),
      node("p", `${submittedCount} 张已提交 · ${draftCount} 张草稿`, "muted detail"),
    );

    const c2 = node(
      "article",
      undefined,
      overCount > 0 ? "panel metric-card metric-warn" : "panel metric-card",
    );
    c2.append(
      node("p", "退款超额待冲抵", "metric-label"),
      node("p", formatMoney(overTotal, cur), "metric-value"),
      node("p", overCount > 0 ? `${overCount} 张处于超额待处理` : "当前无超额待冲抵报销单", "muted detail"),
    );

    const c3 = node(
      "article",
      undefined,
      excessFlagCount > 0 ? "panel metric-card metric-warn" : "panel metric-card",
    );
    c3.append(
      node("p", "申报超额阻塞", "metric-label"),
      node("p", `${excessFlagCount} 张`, "metric-value"),
      node("p", "需下调申报额后方可提交", "muted detail"),
    );

    const c4 = node("article", undefined, "panel metric-card");
    c4.append(
      node("p", "已打款 / 已结清", "metric-label"),
      node("p", `${doneCount} 张`, "metric-value"),
      node("p", `共 ${allRows.length} 张报销单`, "muted detail"),
    );

    grid.append(c1, c2, c3, c4);
    return grid;
  }

  function renderPayoutForm(reimb: ReimbursementRecord): HTMLElement {
    const box = node("div", undefined, "detail-box");
    box.append(node("h3", "登记打款（支持部分打款与预留冲抵过账）"));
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

    const cashInput = node("input");
    cashInput.type = "text";
    cashInput.name = "cash_payout";
    cashInput.placeholder = "0.00";
    cashInput.value = centsToDecimalString(unpaidItems[0]!.unpaid_base_cents);

    itemSelect.addEventListener("change", () => {
      const picked = unpaidItems.find((i) => i.order_item_id === itemSelect.value);
      if (picked) cashInput.value = centsToDecimalString(picked.unpaid_base_cents);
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

    const topFields = node("div", undefined, "reimb-form-row");
    topFields.append(
      labeled("目标明细", itemSelect),
      labeled(`实收现金 (${cur})`, cashInput),
      labeled("入账资金账户", acctSelect),
      labeled("打款日期（留空按空间今日）", paidOnInput),
      labeled("备注", payoutNote),
    );
    form.append(topFields);

    const reservedIncoming = reimb.incoming_offsets.filter(
      (adj) => adj.status === "reserved" && adj.remaining_base_cents > 0,
    );
    const offsetInputs: Array<{ adjustmentId: string; input: HTMLInputElement }> = [];
    if (reservedIncoming.length > 0) {
      const offsetBox = node("div", undefined, "reimb-subbox");
      offsetBox.append(node("strong", "可应用的预留下期冲抵（填 0 或留空则本次不抵扣）"));
      for (const adj of reservedIncoming) {
        const inp = node("input");
        inp.type = "text";
        inp.placeholder = "0.00";
        inp.value = "";
        offsetInputs.push({ adjustmentId: adj.id, input: inp });
        offsetBox.append(
          labeled(
            `来自「${adj.reimbursement_title}」· ${adj.order_item_title}（可用 ${formatMoney(adj.remaining_base_cents, cur)}）`,
            inp,
          ),
        );
      }
      form.append(offsetBox);
    }

    const submitBtn = node("button", "登记打款", "primary");
    submitBtn.type = "submit";
    form.append(submitBtn);

    form.addEventListener("submit", (event) => {
      event.preventDefault();
      void runAction(
        submitBtn,
        async () => {
          const rawCash = cashInput.value.trim();
          const cashCents = rawCash ? (parseDecimalToCents(rawCash, false) ?? 0) : 0;
          const apps: Array<{ adjustment_id: string; applied_base_cents: number }> = [];
          let offsetTotal = 0;
          for (const entry of offsetInputs) {
            const raw = entry.input.value.trim();
            if (!raw) continue;
            const cents = parseDecimalToCents(raw, false);
            if (!cents || cents <= 0) continue;
            apps.push({ adjustment_id: entry.adjustmentId, applied_base_cents: cents });
            offsetTotal += cents;
          }
          if (cashCents + offsetTotal <= 0) {
            throw new Error("现金实收与冲抵抵扣之和必须大于 0。");
          }
          await deps.api(`${base}/${reimb.id}/payouts`, "POST", {
            idempotency_key: crypto.randomUUID(),
            order_item_id: itemSelect.value,
            cash_payout_base_cents: cashCents,
            offset_applied_base_cents: offsetTotal,
            ...(apps.length > 0 ? { offset_applications: apps } : {}),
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

  function renderAdjustmentForm(
    reimb: ReimbursementRecord,
    allRows: readonly ReimbursementRecord[],
  ): HTMLElement {
    const box = node("div", undefined, "detail-box");
    box.append(node("h3", "登记超额调整（现金退回 / 下期冲抵预留）"));
    const availableItems = reimb.items.filter((i) => i.available_over_reimbursed_base_cents > 0);
    if (availableItems.length === 0) {
      box.append(node("p", "当前超额已全部预留至下期冲抵，等待目标报销单过账或取消预留。", "muted detail"));
      return box;
    }

    const eligibleTargets = allRows.filter(
      (candidate) =>
        candidate.id !== reimb.id &&
        (candidate.status === "draft" || candidate.status === "submitted") &&
        candidate.available_target_offset_base_cents > 0,
    );

    const form = node("form", undefined, "reimb-form");
    const itemSelect = makeSelect(
      "order_item_id",
      availableItems.map((i) => ({
        value: i.order_item_id,
        label: `${i.order_item_title}（可调超额 ${formatMoney(i.available_over_reimbursed_base_cents, cur)}）`,
      })),
      availableItems[0]!.order_item_id,
    );

    const typeSelect = makeSelect(
      "adjustment_type",
      [
        { value: "cash_return", label: "现金退回（立即结清）" },
        { value: "next_claim_offset", label: "下期冲抵（预留，过账时生效）" },
      ],
      "cash_return",
    );

    const targetSelect = makeSelect(
      "offset_target_reimbursement_id",
      eligibleTargets.length > 0
        ? eligibleTargets.map((t) => ({
            value: t.id,
            label: `${t.title}（${STATUS_LABEL[t.status]} · 可抵 ${formatMoney(t.available_target_offset_base_cents, cur)}）`,
          }))
        : [{ value: "", label: "暂无可用的草稿/已提交目标报销单" }],
      eligibleTargets[0]?.id ?? "",
    );
    const targetWrap = labeled("目标报销单", targetSelect);
    targetWrap.hidden = true;

    typeSelect.addEventListener("change", () => {
      targetWrap.hidden = typeSelect.value !== "next_claim_offset";
    });

    const amountInput = node("input");
    amountInput.type = "text";
    amountInput.required = true;
    amountInput.value = centsToDecimalString(availableItems[0]!.available_over_reimbursed_base_cents);
    itemSelect.addEventListener("change", () => {
      const picked = availableItems.find((i) => i.order_item_id === itemSelect.value);
      if (picked) amountInput.value = centsToDecimalString(picked.available_over_reimbursed_base_cents);
    });

    const settledOnInput = node("input");
    settledOnInput.type = "date";
    settledOnInput.name = "settled_on";

    const adjNote = node("input");
    adjNote.type = "text";
    adjNote.maxLength = 500;
    adjNote.placeholder = "可选说明";

    const submitBtn = node("button", "提交调整", "primary");
    submitBtn.type = "submit";

    const row = node("div", undefined, "reimb-form-row");
    row.append(
      labeled("来源超额明细", itemSelect),
      labeled("调整方式", typeSelect),
      targetWrap,
      labeled(`金额 (${cur})`, amountInput),
      labeled("日期（留空按空间今日）", settledOnInput),
      labeled("备注", adjNote),
      submitBtn,
    );
    form.append(row);

    form.addEventListener("submit", (event) => {
      event.preventDefault();
      void runAction(
        submitBtn,
        async () => {
          const cents = parseDecimalToCents(amountInput.value, false);
          if (!cents || cents <= 0) throw new Error("调整金额必须大于 0。");
          const adjType = typeSelect.value as ReimbursementAdjustmentType;
          if (adjType === "next_claim_offset" && !targetSelect.value) {
            throw new Error("请先创建或选择一张同空间的草稿/已提交报销单作为冲抵目标。");
          }
          await deps.api(`${base}/${reimb.id}/adjustments`, "POST", {
            order_item_id: itemSelect.value,
            adjustment_type: adjType,
            amount_base_cents: cents,
            ...(adjType === "next_claim_offset"
              ? { offset_target_reimbursement_id: targetSelect.value }
              : {}),
            ...(settledOnInput.value ? { settled_on: settledOnInput.value } : {}),
            ...(adjNote.value.trim() ? { note: adjNote.value.trim() } : {}),
          });
        },
        typeSelect.value === "cash_return" ? "现金退回已登记。" : "下期冲抵已预留。",
      );
    });

    box.append(form);
    return box;
  }

  function renderReimbursementCard(
    reimb: ReimbursementRecord,
    allRows: readonly ReimbursementRecord[],
  ): HTMLElement {
    const details = node("details", undefined, "ledger-item");
    if (reimb.status === "over_reimbursed" || reimb.claim_excess_flagged) {
      details.open = true;
    }

    const summaryEl = node("summary", undefined, "ledger-row");
    const mainCol = node("div", undefined, "ledger-row-main");
    const titleLine = node("div", undefined, "ledger-title-line");
    titleLine.append(
      node("span", STATUS_LABEL[reimb.status], statusBadgeClass(reimb.status)),
      node("strong", reimb.title),
    );
    if (reimb.claim_excess_flagged) {
      titleLine.append(node("span", "申报超额阻塞", "badge badge-warn"));
    }
    if (reimb.over_reimbursed_base_cents > 0) {
      titleLine.append(
        node("span", `超额 ${formatMoney(reimb.over_reimbursed_base_cents, cur)}`, "badge badge-warn"),
      );
    }

    const metaParts = [
      `报销人：${reimb.claimant_display_name}`,
      `${reimb.items.length} 条明细`,
      `已打款 ${formatMoney(reimb.total_reimbursed_base_cents, cur)}`,
    ];
    if (reimb.incoming_reserved_offset_base_cents > 0) {
      metaParts.push(`预留转入冲抵 ${formatMoney(reimb.incoming_reserved_offset_base_cents, cur)}`);
    }
    if (reimb.note) metaParts.push(reimb.note);
    mainCol.append(titleLine, node("span", metaParts.join(" · "), "muted detail"));

    const amountCol = node("div", undefined, "ledger-row-amount");
    amountCol.append(
      node("strong", formatMoney(reimb.total_claimed_base_cents, cur)),
      node(
        "span",
        reimb.total_unpaid_base_cents > 0
          ? `未结 ${formatMoney(reimb.total_unpaid_base_cents, cur)}`
          : "已全部结清",
        "muted detail",
      ),
    );
    summaryEl.append(mainCol, amountCol);

    const body = node("div", undefined, "ledger-detail-body");

    // Top action bar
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

      if (reimb.payouts.length === 0 && reimb.adjustments.length === 0) {
        if (reimb.incoming_offsets.length === 0) {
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
        } else if (reimb.incoming_reserved_offset_base_cents > 0 || reimb.items.length > 0) {
          const cancelBtn = node("button", "取消草稿并释放预留", "danger");
          cancelBtn.type = "button";
          cancelBtn.addEventListener("click", () => {
            if (
              !window.confirm(
                `取消草稿「${reimb.title}」将释放全部指向它的预留下期冲抵并清空明细（保留审计引用），确认继续？`,
              )
            ) {
              return;
            }
            void runAction(
              cancelBtn,
              () => deps.api(`${base}/${reimb.id}/cancel`, "POST", { expected_version: reimb.version }),
              "草稿已取消，预留下期冲抵已释放。",
            );
          });
          actionBar.append(cancelBtn);
        } else {
          actionBar.append(node("span", "已取消（保留审计引用）", "badge badge-muted"));
        }
      }
    } else if (reimb.status === "submitted" && reimb.payouts.length === 0) {
      const returnBtn = node("button", "退回草稿修改");
      returnBtn.type = "button";
      returnBtn.addEventListener("click", () => {
        const msg =
          reimb.incoming_reserved_offset_base_cents > 0
            ? `退回「${reimb.title}」至草稿将同时取消指向它的预留下期冲抵并释放来源超额，确认继续？`
            : `将「${reimb.title}」退回草稿修改？`;
        if (!window.confirm(msg)) return;
        void runAction(
          returnBtn,
          () => deps.api(`${base}/${reimb.id}/return-to-draft`, "POST", { expected_version: reimb.version }),
          "报销单已退回草稿。",
        );
      });
      actionBar.append(returnBtn);
    }
    if (actionBar.childElementCount > 0) {
      body.append(actionBar);
    }

    // Items detail box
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
          `已结 ${formatMoney(item.reimbursed_base_cents, cur)}`,
        ];
        if (item.over_reimbursed_base_cents > 0) {
          rightParts.push(`超额 ${formatMoney(item.over_reimbursed_base_cents, cur)}`);
        }
        li.append(left, node("span", rightParts.join(" · "), "bar-amount"));
        ul.append(li);
      }
      itemsBox.append(ul);
    }
    body.append(itemsBox);

    // Inline draft editor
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
        reimb.items.map((i) => ({
          order_item_id: i.order_item_id,
          claimed_base_cents: i.claimed_base_cents,
        })),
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

    if (reimb.status === "submitted") {
      body.append(renderPayoutForm(reimb));
    }

    if (reimb.status === "over_reimbursed") {
      body.append(renderAdjustmentForm(reimb, allRows));
    }

    // Payouts list
    if (reimb.payouts.length > 0) {
      const pBox = node("div", undefined, "detail-box");
      pBox.append(node("h3", `打款流水（${reimb.payouts.length}）`));
      const ul = node("ul", undefined, "refund-list");
      for (const p of reimb.payouts) {
        const li = node("li");
        const parts = [
          p.paid_on,
          p.order_item_title,
          `现金 ${formatMoney(p.cash_payout_base_cents, cur)}`,
          `冲抵 ${formatMoney(p.offset_applied_base_cents, cur)}`,
        ];
        if (p.reimbursed_account_name) parts.push(`入账 ${p.reimbursed_account_name}`);
        if (p.note) parts.push(p.note);
        li.append(
          node("span", parts.join(" · ")),
          node("span", `合计 ${formatMoney(p.total_settled_base_cents, cur)}`, "bar-amount"),
        );
        if (p.offset_applications.length > 0) {
          const appText = p.offset_applications
            .map((a) => `应用「${a.source_reimbursement_title}」${formatMoney(a.applied_base_cents, cur)}`)
            .join("；");
          li.append(node("span", appText, "muted detail"));
        }
        ul.append(li);
      }
      pBox.append(ul);
      body.append(pBox);
    }

    // Outgoing adjustments list
    if (reimb.adjustments.length > 0) {
      const aBox = node("div", undefined, "detail-box");
      aBox.append(node("h3", `超额调整与转出冲抵（${reimb.adjustments.length}）`));
      const ul = node("ul", undefined, "refund-list");
      for (const adj of reimb.adjustments) {
        const li = node("li");
        const desc = [
          adj.settled_on,
          ADJUSTMENT_TYPE_LABEL[adj.adjustment_type],
          ADJUSTMENT_STATUS_LABEL[adj.status],
          adj.order_item_title,
          formatMoney(adj.amount_base_cents, cur),
        ];
        if (adj.offset_target_reimbursement_title) {
          desc.push(`目标：${adj.offset_target_reimbursement_title}`);
        }
        if (adj.adjustment_type === "next_claim_offset" && adj.status === "reserved") {
          desc.push(`已应用 ${formatMoney(adj.applied_base_cents, cur)} / 剩余 ${formatMoney(adj.remaining_base_cents, cur)}`);
        }
        li.append(node("span", desc.join(" · ")));
        if (
          adj.adjustment_type === "next_claim_offset" &&
          adj.status === "reserved" &&
          adj.remaining_base_cents > 0
        ) {
          const isPartial = adj.applied_base_cents > 0;
          const cancelBtn = node("button", isPartial ? "释放余款" : "取消预留", "danger");
          cancelBtn.type = "button";
          cancelBtn.addEventListener("click", () => {
            void runAction(
              cancelBtn,
              () => deps.api(`${base}/${reimb.id}/adjustments/${adj.id}/cancel`, "POST", {}),
              isPartial
                ? "未应用冲抵余款已释放回来源超额，已应用记录已保留。"
                : "预留下期冲抵已取消，来源超额已释放。",
            );
          });
          li.append(cancelBtn);
        }
        ul.append(li);
      }
      aBox.append(ul);
      body.append(aBox);
    }

    // Incoming offsets list
    if (reimb.incoming_offsets.length > 0) {
      const inBox = node("div", undefined, "detail-box");
      inBox.append(node("h3", `转入下期冲抵（${reimb.incoming_offsets.length}）`));
      const ul = node("ul", undefined, "refund-list");
      for (const inc of reimb.incoming_offsets) {
        const li = node("li");
        li.append(
          node(
            "span",
            `来自「${inc.reimbursement_title}」· ${inc.order_item_title} · ${ADJUSTMENT_STATUS_LABEL[inc.status]}`,
          ),
          node(
            "span",
            `总额 ${formatMoney(inc.amount_base_cents, cur)} · 已用 ${formatMoney(inc.applied_base_cents, cur)}`,
            "bar-amount",
          ),
        );
        ul.append(li);
      }
      inBox.append(ul);
      body.append(inBox);
    }

    // Direct-to-R2 invoice/receipt attachments for this Reimbursement
    const attachmentsSection = createAttachmentSection({
      spaceId: selectedSpace.id,
      targets: [{ targetType: "reimbursement", targetId: reimb.id, label: "报销单附件" }],
      title: "发票与报销附件",
      deps,
    });
    body.append(attachmentsSection.element);
    details.addEventListener("toggle", () => {
      if (details.open) {
        void attachmentsSection.ensureLoaded();
      }
    });
    if (details.open) {
      void attachmentsSection.ensureLoaded();
    }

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
            ? allRows.filter((r) => r.claim_excess_flagged)
            : allRows.filter((r) => r.status === statusFilter);

      const listPanel = node("section", undefined, "panel");
      const head = node("div", undefined, "bar-header");
      head.append(
        node("h2", "报销单列表"),
        node("span", `显示 ${filtered.length} / ${allRows.length} 张`, "muted detail"),
      );
      listPanel.append(head);

      if (filtered.length === 0) {
        listPanel.append(node("p", "当前筛选条件下暂无报销单。", "muted empty-hint"));
      } else {
        const list = node("div", undefined, "ledger-list");
        for (const row of filtered) {
          list.append(renderReimbursementCard(row, allRows));
        }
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
