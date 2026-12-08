export type AccountKind = "payment_channel" | "funding_account";
export type FundingSubtype = "debit_card" | "credit_card" | "cash" | "stored_value" | "other";
export type TransferType = "bank_transfer" | "credit_repayment" | "top_up" | "withdrawal" | "other";

export interface SpaceSummary {
  id: string;
  name: string;
  base_currency: string;
  timezone: string;
}

export interface AccountItem {
  id: string;
  space_id: string;
  name: string;
  account_kind: AccountKind;
  funding_subtype: FundingSubtype | null;
  currency: string;
  billing_day: number | null;
  due_day: number | null;
  balance_snapshot_cents: number | null;
  balance_snapshot_at: string | null;
  is_archived: boolean;
  created_at: string;
  updated_at: string;
}

export interface CategoryItem {
  id: string;
  space_id: string;
  level: 1 | 2;
  parent_id: string | null;
  name: string;
  sort_order: number;
  is_archived: boolean;
  created_at: string;
  updated_at: string;
}

export interface CategoryTreeItem extends CategoryItem {
  children: CategoryItem[];
}

export interface TransferItem {
  id: string;
  from_account_id: string;
  to_account_id: string;
  from_account_name?: string;
  to_account_name?: string;
  transfer_type: TransferType;
  currency: string;
  amount_cents: number;
  base_amount_cents: number;
  transferred_on: string;
  note: string | null;
}

export interface DictionaryUiDeps {
  api<T>(path: string, method?: string, body?: object): Promise<T>;
  inform(text: string, isError?: boolean): void;
  reload(message?: string): Promise<void>;
  formatDateTime(iso: string): string;
}

export const DICTIONARY_ERRORS: Readonly<Record<string, string>> = {
  invalid_account_name: "请输入 1–120 个字符的账户名称。",
  invalid_account_kind: "账户类型无效，且创建后不可更改。",
  invalid_funding_subtype: "资金账户必须选择子类型，支付渠道不可设置子类型。",
  invalid_currency: "币种需为三个大写字母，例如 CNY。",
  invalid_billing_schedule: "账单日和还款日仅信用卡可用，须为 1–31 的整数。",
  invalid_balance_snapshot: "余额校准快照仅资金账户可用，请输入最多两位小数的有效金额。",
  account_not_found: "未找到该账户。",
  account_name_exists: "同一空间同类型下已存在同名账户。",
  account_in_use: "该账户已被历史流转或记账记录引用，无法硬删除，请使用归档。",
  account_archived: "已归档的资金账户不可用于新建内部流转。",
  funding_account_required: "内部流转仅允许选择同空间的两个资金账户（不可选支付渠道）。",
  same_transfer_account: "转出账户与转入账户不能相同。",
  invalid_category_name: "请输入 1–120 个字符的分类名称。",
  invalid_category_level: "分类仅支持一级或二级，且创建后不可更改层级。",
  invalid_category_parent: "二级分类必须归属于同一空间下的一级分类。",
  category_max_depth_exceeded: "分类最多仅支持两层，不可在二级分类下继续建子分类。",
  invalid_sort_order: "排序值必须为整数。",
  category_not_found: "未找到该分类。",
  category_name_exists: "同一父级下已存在同名分类。",
  category_in_use: "该分类下存在子分类或历史记录引用，无法硬删除，请使用归档。",
  invalid_transfer_type: "请选择有效的内部流转类型。",
  invalid_amount: "金额必须为正数（最多两位小数）。",
  invalid_fx_conversion: "跨币种流转需提供本位币实结金额或整数汇率比率。",
  invalid_calendar_date: "请输入有效的公历日期（YYYY-MM-DD）。",
  invalid_idempotency_key: "幂等键无效。",
  idempotency_conflict: "幂等键已被不同请求内容占用，请勿复用。",
  idempotency_forbidden: "无权复用其他用户或凭证的幂等键。",
};

const ACCOUNT_KIND_LABEL: Record<AccountKind, string> = {
  funding_account: "资金账户",
  payment_channel: "支付渠道",
};

const FUNDING_SUBTYPE_LABEL: Record<FundingSubtype, string> = {
  debit_card: "借记卡",
  credit_card: "信用卡",
  cash: "现金",
  stored_value: "储值余额",
  other: "其他",
};

const TRANSFER_TYPE_LABEL: Record<TransferType, string> = {
  bank_transfer: "银行转账",
  credit_repayment: "信用卡还款",
  top_up: "充值",
  withdrawal: "提现",
  other: "其他",
};

function node<K extends keyof HTMLElementTagNameMap>(tag: K, text?: string, className?: string) {
  const el = document.createElement(tag);
  if (text !== undefined) el.textContent = text;
  if (className) el.className = className;
  return el;
}

function field(label: string, control: HTMLInputElement | HTMLSelectElement) {
  const wrapper = node("label", label);
  wrapper.append(control);
  return wrapper;
}

function textInput(name: string, value = "", type = "text") {
  const input = node("input");
  input.type = type;
  input.name = name;
  input.value = value;
  return input;
}

function selectInput<T extends string>(name: string, entries: readonly (readonly [T, string])[], selected?: T) {
  const select = node("select");
  select.name = name;
  for (const [value, label] of entries) {
    const opt = node("option", label);
    opt.value = value;
    if (selected === value) opt.selected = true;
    select.append(opt);
  }
  return select;
}

function parseDecimalToCents(raw: string, allowNegative: boolean): number | null {
  const trimmed = raw.trim();
  if (!trimmed) return null;
  const match = /^(-)?(\d+)(?:\.(\d{1,2}))?$/.exec(trimmed);
  if (!match) throw new Error("请输入最多两位小数的数字金额（例如 128.50）。");
  const negative = Boolean(match[1]);
  if (negative && !allowNegative) throw new Error("金额必须为正数。");
  const whole = BigInt(match[2]!);
  const frac = BigInt((match[3] ?? "").padEnd(2, "0"));
  const absCents = whole * 100n + frac;
  const signed = negative ? -absCents : absCents;
  if (signed < BigInt(-Number.MAX_SAFE_INTEGER) || signed > BigInt(Number.MAX_SAFE_INTEGER)) {
    throw new Error("金额超出允许范围。");
  }
  return Number(signed);
}

function formatCents(cents: number, currency: string): string {
  const negative = cents < 0;
  const abs = Math.abs(cents);
  const whole = Math.floor(abs / 100);
  const frac = String(abs % 100).padStart(2, "0");
  return `${currency} ${negative ? "-" : ""}${whole.toLocaleString("en-US")}.${frac}`;
}

function centsToDecimalString(cents: number | null): string {
  if (cents === null) return "";
  const negative = cents < 0;
  const abs = Math.abs(cents);
  const whole = Math.floor(abs / 100);
  const frac = String(abs % 100).padStart(2, "0");
  return `${negative ? "-" : ""}${whole}.${frac}`;
}

function parseOptionalDay(raw: string): number | null {
  const trimmed = raw.trim();
  if (!trimmed) return null;
  const num = Number(trimmed);
  if (!Number.isSafeInteger(num) || num < 1 || num > 31) {
    throw new Error("账单日 / 还款日须为 1–31 的整数。");
  }
  return num;
}

async function runButton(
  button: HTMLButtonElement,
  deps: DictionaryUiDeps,
  task: () => Promise<void>,
) {
  deps.inform("");
  button.disabled = true;
  try {
    await task();
  } catch (error) {
    const message = error instanceof Error ? error.message : "操作失败，请稍后重试。";
    deps.inform(message, true);
  } finally {
    button.disabled = false;
  }
}

function actionButton(
  label: string,
  deps: DictionaryUiDeps,
  task: () => Promise<void>,
  className?: string,
) {
  const btn = node("button", label, className);
  btn.type = "button";
  btn.addEventListener("click", () => void runButton(btn, deps, task));
  return btn;
}

function formBlock(
  submitLabel: string,
  fields: HTMLElement[],
  deps: DictionaryUiDeps,
  onSubmit: (values: FormData) => Promise<void>,
) {
  const form = node("form");
  const submit = node("button", submitLabel, "primary");
  submit.type = "submit";
  form.append(...fields, submit);
  form.addEventListener("submit", (event) => {
    event.preventDefault();
    const values = new FormData(form);
    void runButton(submit, deps, () => onSubmit(values));
  });
  return form;
}

export function accountsPanel(
  space: SpaceSummary,
  initialAccounts: AccountItem[],
  deps: DictionaryUiDeps,
): HTMLElement {
  const panel = node("section", undefined, "panel");
  panel.append(
    node("h2", "账户字典（资金账户与支付渠道）"),
    node(
      "p",
      "区分资金来源（Funding Account，支持余额校准快照与信用卡账单日/还款日）与支付通道（Payment Channel）。已被历史记录引用的账户请归档以保留完整引用。",
      "muted",
    ),
  );

  const base = `/api/spaces/${space.id}/accounts`;
  let accounts = [...initialAccounts];
  let showArchived = true;

  const kindSelect = selectInput<AccountKind>("account_kind", [
    ["funding_account", "资金账户（Funding Account）"],
    ["payment_channel", "支付渠道（Payment Channel）"],
  ]);
  const subtypeSelect = selectInput<FundingSubtype>("funding_subtype", [
    ["debit_card", "借记卡"],
    ["credit_card", "信用卡"],
    ["cash", "现金"],
    ["stored_value", "储值余额"],
    ["other", "其他"],
  ]);
  const nameInput = textInput("name", "");
  nameInput.required = true;
  nameInput.maxLength = 120;
  nameInput.placeholder = "例如：示例借记卡 / 示例支付渠道";

  const currencyInput = textInput("currency", space.base_currency);
  currencyInput.required = true;
  currencyInput.pattern = "[A-Z]{3}";
  currencyInput.maxLength = 3;

  const billingInput = textInput("billing_day", "", "number");
  billingInput.min = "1";
  billingInput.max = "31";
  const dueInput = textInput("due_day", "", "number");
  dueInput.min = "1";
  dueInput.max = "31";
  const snapshotInput = textInput("balance_snapshot", "");
  snapshotInput.placeholder = "可选，如 1250.00";

  const subtypeField = field("资金子类型", subtypeSelect);
  const billingField = field("账单日 (1-31)", billingInput);
  const dueField = field("还款日 (1-31)", dueInput);
  const snapshotField = field("初始余额快照", snapshotInput);

  function syncCreateVisibility() {
    const isFunding = kindSelect.value === "funding_account";
    const isCredit = isFunding && subtypeSelect.value === "credit_card";
    subtypeField.hidden = !isFunding;
    snapshotField.hidden = !isFunding;
    billingField.hidden = !isCredit;
    dueField.hidden = !isCredit;
  }
  kindSelect.addEventListener("change", syncCreateVisibility);
  subtypeSelect.addEventListener("change", syncCreateVisibility);
  syncCreateVisibility();

  const createForm = formBlock(
    "新增账户",
    [
      field("账户层级", kindSelect),
      subtypeField,
      field("账户名称", nameInput),
      field("币种", currencyInput),
      billingField,
      dueField,
      snapshotField,
    ],
    deps,
    async (values) => {
      const accountKind = String(values.get("account_kind")) as AccountKind;
      const payload: Record<string, unknown> = {
        account_kind: accountKind,
        name: String(values.get("name") ?? "").trim(),
        currency: String(values.get("currency") ?? space.base_currency).trim().toUpperCase(),
      };
      if (accountKind === "funding_account") {
        const subtype = String(values.get("funding_subtype")) as FundingSubtype;
        payload.funding_subtype = subtype;
        if (subtype === "credit_card") {
          const b = parseOptionalDay(String(values.get("billing_day") ?? ""));
          const d = parseOptionalDay(String(values.get("due_day") ?? ""));
          if (b !== null) payload.billing_day = b;
          if (d !== null) payload.due_day = d;
        }
        const cents = parseDecimalToCents(String(values.get("balance_snapshot") ?? ""), true);
        if (cents !== null) payload.balance_snapshot_cents = cents;
      }
      await deps.api(base, "POST", payload);
      await deps.reload("账户已创建。");
    },
  );

  const filterBar = node("div", undefined, "toolbar");
  const toggleBtn = actionButton("隐藏已归档", deps, async () => {
    showArchived = !showArchived;
    toggleBtn.textContent = showArchived ? "隐藏已归档" : "显示已归档";
    renderList();
  });
  filterBar.append(toggleBtn);

  const list = node("ul", undefined, "record-list");

  function renderList() {
    list.replaceChildren();
    const visible = showArchived ? accounts : accounts.filter((a) => !a.is_archived);
    if (!visible.length) {
      list.append(node("li", "暂无账户，请先新增资金账户或支付渠道。", "muted"));
      return;
    }

    for (const acct of visible) {
      const li = node("li", undefined, acct.is_archived ? "archived-row" : "");
      const info = node("div");
      const kindMeta =
        acct.account_kind === "funding_account" && acct.funding_subtype
          ? `${ACCOUNT_KIND_LABEL[acct.account_kind]} · ${FUNDING_SUBTYPE_LABEL[acct.funding_subtype]}`
          : ACCOUNT_KIND_LABEL[acct.account_kind];
      const metaParts = [kindMeta, acct.currency];
      if (acct.funding_subtype === "credit_card" && (acct.billing_day || acct.due_day)) {
        metaParts.push(`账单日 ${acct.billing_day ?? "-"} / 还款日 ${acct.due_day ?? "-"}`);
      }
      if (acct.balance_snapshot_cents !== null) {
        const snapTime = acct.balance_snapshot_at ? ` (${deps.formatDateTime(acct.balance_snapshot_at)})` : "";
        metaParts.push(`余额快照 ${formatCents(acct.balance_snapshot_cents, acct.currency)}${snapTime}`);
      }
      if (acct.is_archived) metaParts.push("已归档");

      info.append(node("strong", acct.name), node("span", metaParts.join(" · "), "muted detail"));

      const controls = node("div", undefined, "actions");
      controls.append(
        actionButton(acct.is_archived ? "恢复" : "归档", deps, async () => {
          await deps.api(`${base}/${acct.id}`, "PATCH", { is_archived: !acct.is_archived });
          await deps.reload(acct.is_archived ? "账户已恢复。" : "账户已归档（历史引用已保留）。");
        }),
        actionButton(
          "删除",
          deps,
          async () => {
            if (!window.confirm(`删除账户「${acct.name}」？若已被历史记录引用，请改为归档。`)) return;
            await deps.api(`${base}/${acct.id}`, "DELETE");
            await deps.reload("账户已删除。");
          },
          "danger",
        ),
      );

      const editor = node("details", undefined, "inline-edit");
      editor.append(node("summary", acct.account_kind === "funding_account" ? "编辑 / 余额快照" : "编辑"));
      const editName = textInput("name", acct.name);
      editName.required = true;
      editName.maxLength = 120;
      const editCurrency = textInput("currency", acct.currency);
      editCurrency.required = true;
      editCurrency.pattern = "[A-Z]{3}";
      editCurrency.maxLength = 3;

      const editFields: HTMLElement[] = [field("名称", editName), field("币种", editCurrency)];
      let editSubtypeSelect: HTMLSelectElement | null = null;
      let editBillingInput: HTMLInputElement | null = null;
      let editDueInput: HTMLInputElement | null = null;

      if (acct.account_kind === "funding_account") {
        editSubtypeSelect = selectInput<FundingSubtype>(
          "funding_subtype",
          [
            ["debit_card", "借记卡"],
            ["credit_card", "信用卡"],
            ["cash", "现金"],
            ["stored_value", "储值余额"],
            ["other", "其他"],
          ],
          acct.funding_subtype ?? "other",
        );
        editBillingInput = textInput("billing_day", acct.billing_day ? String(acct.billing_day) : "", "number");
        editBillingInput.min = "1";
        editBillingInput.max = "31";
        editDueInput = textInput("due_day", acct.due_day ? String(acct.due_day) : "", "number");
        editDueInput.min = "1";
        editDueInput.max = "31";
        const editSnapshotInput = textInput("balance_snapshot", centsToDecimalString(acct.balance_snapshot_cents));
        editSnapshotInput.placeholder = "留空则清除快照";

        const editBillField = field("账单日", editBillingInput);
        const editDueField = field("还款日", editDueInput);
        const syncEditCredit = () => {
          const isCard = editSubtypeSelect?.value === "credit_card";
          editBillField.hidden = !isCard;
          editDueField.hidden = !isCard;
        };
        editSubtypeSelect.addEventListener("change", syncEditCredit);
        syncEditCredit();

        editFields.push(
          field("子类型", editSubtypeSelect),
          editBillField,
          editDueField,
          field("余额校准快照", editSnapshotInput),
        );
      }

      editor.append(
        formBlock("保存修改", editFields, deps, async (values) => {
          const payload: Record<string, unknown> = {
            name: String(values.get("name") ?? "").trim(),
            currency: String(values.get("currency") ?? acct.currency).trim().toUpperCase(),
          };
          if (acct.account_kind === "funding_account") {
            const nextSub = String(values.get("funding_subtype")) as FundingSubtype;
            payload.funding_subtype = nextSub;
            if (nextSub === "credit_card") {
              payload.billing_day = parseOptionalDay(String(values.get("billing_day") ?? ""));
              payload.due_day = parseOptionalDay(String(values.get("due_day") ?? ""));
            } else {
              payload.billing_day = null;
              payload.due_day = null;
            }
            const rawSnap = String(values.get("balance_snapshot") ?? "").trim();
            payload.balance_snapshot_cents = rawSnap ? parseDecimalToCents(rawSnap, true) : null;
          }
          await deps.api(`${base}/${acct.id}`, "PATCH", payload);
          await deps.reload("账户信息已更新。");
        }),
      );

      const headerRow = node("div", undefined, "row-main");
      headerRow.append(info, controls);
      li.append(headerRow, editor);
      list.append(li);
    }
  }

  panel.append(createForm, filterBar, list);
  renderList();
  return panel;
}

export function categoriesPanel(
  space: SpaceSummary,
  initialTree: CategoryTreeItem[],
  deps: DictionaryUiDeps,
): HTMLElement {
  const panel = node("section", undefined, "panel");
  panel.append(
    node("h2", "二级分类（Category）"),
    node("p", "每个空间自动初始化默认中文二级分类，数据库严格限制最多两层无环且同父级不重名。", "muted"),
  );

  const base = `/api/spaces/${space.id}/categories`;
  let showArchived = true;
  const level1Options = initialTree.map((root) => [root.id, root.name] as const);

  const levelSelect = selectInput<"1" | "2">("level", [
    ["1", "一级分类"],
    ["2", "二级分类"],
  ]);
  const parentSelect = selectInput(
    "parent_id",
    level1Options.length ? level1Options : ([["", "请先创建一级分类"]] as const),
  );
  const nameInput = textInput("name", "");
  nameInput.required = true;
  nameInput.maxLength = 120;
  nameInput.placeholder = "例如：宠物 / 猫粮";
  const sortInput = textInput("sort_order", "0", "number");

  const parentField = field("所属一级分类", parentSelect);
  const syncLevel = () => {
    parentField.hidden = levelSelect.value !== "2";
  };
  levelSelect.addEventListener("change", syncLevel);
  syncLevel();

  const createForm = formBlock(
    "新增分类",
    [field("层级", levelSelect), parentField, field("分类名称", nameInput), field("排序", sortInput)],
    deps,
    async (values) => {
      const level = Number(values.get("level")) as 1 | 2;
      const payload: Record<string, unknown> = {
        level,
        name: String(values.get("name") ?? "").trim(),
        sort_order: Number(values.get("sort_order") ?? 0),
      };
      if (level === 2) {
        const parentId = String(values.get("parent_id") ?? "").trim();
        if (!parentId) throw new Error("二级分类必须选择所属一级分类。");
        payload.parent_id = parentId;
      }
      await deps.api(base, "POST", payload);
      await deps.reload("分类已创建。");
    },
  );

  const toolbar = node("div", undefined, "toolbar");
  const toggleBtn = actionButton("隐藏已归档", deps, async () => {
    showArchived = !showArchived;
    toggleBtn.textContent = showArchived ? "隐藏已归档" : "显示已归档";
    renderTree();
  });
  const seedBtn = actionButton("补齐默认中文分类", deps, async () => {
    const res = await deps.api<{ seeded_count: number }>(`${base}/seed-defaults`, "POST", {});
    await deps.reload(res.seeded_count > 0 ? `已补齐 ${res.seeded_count} 条默认分类。` : "默认分类已完整，无需补齐。");
  });
  toolbar.append(toggleBtn, seedBtn);

  const list = node("ul", undefined, "record-list category-tree");

  function renderCategoryItem(cat: CategoryItem, isChild: boolean) {
    const li = node("li", undefined, `${isChild ? "category-child" : "category-parent"}${cat.is_archived ? " archived-row" : ""}`);
    const info = node("div");
    const meta = [`${cat.level === 1 ? "一级" : "二级"}`, `排序 ${cat.sort_order}`];
    if (cat.is_archived) meta.push("已归档");
    info.append(node("strong", cat.name), node("span", meta.join(" · "), "muted detail"));

    const controls = node("div", undefined, "actions");
    controls.append(
      actionButton(cat.is_archived ? "恢复" : "归档", deps, async () => {
        await deps.api(`${base}/${cat.id}`, "PATCH", { is_archived: !cat.is_archived });
        await deps.reload(cat.is_archived ? "分类已恢复。" : "分类已归档。");
      }),
      actionButton(
        "删除",
        deps,
        async () => {
          if (!window.confirm(`删除分类「${cat.name}」？若存在子分类或历史引用，请改为归档。`)) return;
          await deps.api(`${base}/${cat.id}`, "DELETE");
          await deps.reload("分类已删除。");
        },
        "danger",
      ),
    );

    const editor = node("details", undefined, "inline-edit");
    editor.append(node("summary", "编辑"));
    const editName = textInput("name", cat.name);
    editName.required = true;
    editName.maxLength = 120;
    const editSort = textInput("sort_order", String(cat.sort_order), "number");
    const editFields: HTMLElement[] = [field("名称", editName), field("排序", editSort)];

    if (cat.level === 2 && level1Options.length > 0) {
      const editParent = selectInput("parent_id", level1Options, cat.parent_id ?? undefined);
      editFields.push(field("所属一级分类", editParent));
    }

    editor.append(
      formBlock("保存", editFields, deps, async (values) => {
        const payload: Record<string, unknown> = {
          name: String(values.get("name") ?? "").trim(),
          sort_order: Number(values.get("sort_order") ?? cat.sort_order),
        };
        if (cat.level === 2 && values.get("parent_id")) {
          payload.parent_id = String(values.get("parent_id"));
        }
        await deps.api(`${base}/${cat.id}`, "PATCH", payload);
        await deps.reload("分类已更新。");
      }),
    );

    const rowMain = node("div", undefined, "row-main");
    rowMain.append(info, controls);
    li.append(rowMain, editor);
    return li;
  }

  function renderTree() {
    list.replaceChildren();
    const visibleRoots = showArchived
      ? initialTree
      : initialTree.filter((root) => !root.is_archived || root.children.some((c) => !c.is_archived));
    if (!visibleRoots.length) {
      list.append(node("li", "暂无分类。", "muted"));
      return;
    }
    for (const root of visibleRoots) {
      list.append(renderCategoryItem(root, false));
      const children = showArchived ? root.children : root.children.filter((c) => !c.is_archived);
      for (const child of children) {
        list.append(renderCategoryItem(child, true));
      }
    }
  }

  panel.append(createForm, toolbar, list);
  renderTree();
  return panel;
}

export function transfersPanel(
  space: SpaceSummary,
  accounts: AccountItem[],
  transfers: TransferItem[],
  deps: DictionaryUiDeps,
): HTMLElement {
  const panel = node("section", undefined, "panel");
  panel.append(
    node("h2", "内部资金流转（Transfer）"),
    node("p", "记录同空间两个活跃资金账户之间的内部流转（如信用卡还款、银行互转、充值提现），不计入收支汇总。", "muted"),
  );

  const activeFunding = accounts.filter((a) => a.account_kind === "funding_account" && !a.is_archived);
  const base = `/api/spaces/${space.id}/transfers`;

  if (activeFunding.length >= 2) {
    const accountOpts = activeFunding.map((a) => [a.id, `${a.name} (${a.currency})`] as const);
    const fromSelect = selectInput("from_account_id", accountOpts, accountOpts[0]?.[0]);
    const toSelect = selectInput("to_account_id", accountOpts, accountOpts[1]?.[0]);
    const typeSelect = selectInput<TransferType>("transfer_type", [
      ["bank_transfer", "银行转账"],
      ["credit_repayment", "信用卡还款"],
      ["top_up", "充值"],
      ["withdrawal", "提现"],
      ["other", "其他"],
    ]);
    const amountInput = textInput("amount", "");
    amountInput.required = true;
    amountInput.placeholder = "例如 500.00";
    const dateInput = textInput("transferred_on", "", "date");
    const noteInput = textInput("note", "");
    noteInput.maxLength = 500;
    noteInput.placeholder = "可选备注";

    panel.append(
      formBlock(
        "记录内部流转",
        [
          field("转出资金账户", fromSelect),
          field("转入资金账户", toSelect),
          field("流转类型", typeSelect),
          field(`金额 (${space.base_currency})`, amountInput),
          field("日期（留空按空间时区今日）", dateInput),
          field("备注", noteInput),
        ],
        deps,
        async (values) => {
          const fromId = String(values.get("from_account_id") ?? "");
          const toId = String(values.get("to_account_id") ?? "");
          if (fromId === toId) throw new Error("转出账户与转入账户不能相同。");
          const amountCents = parseDecimalToCents(String(values.get("amount") ?? ""), false);
          if (!amountCents || amountCents <= 0) throw new Error("金额必须为正数。");
          const transferredOn = String(values.get("transferred_on") ?? "").trim();
          const note = String(values.get("note") ?? "").trim();
          await deps.api(base, "POST", {
            idempotency_key: crypto.randomUUID(),
            from_account_id: fromId,
            to_account_id: toId,
            transfer_type: String(values.get("transfer_type")),
            currency: space.base_currency,
            amount_cents: amountCents,
            ...(transferredOn ? { transferred_on: transferredOn } : {}),
            ...(note ? { note } : {}),
          });
          await deps.reload("内部资金流转已记录。");
        },
      ),
    );
  } else {
    panel.append(node("p", "至少需要两个未归档的资金账户才可记录内部资金流转。", "muted"));
  }

  const list = node("ul", undefined, "record-list");
  if (!transfers.length) {
    list.append(node("li", "暂无内部资金流转记录。", "muted"));
  } else {
    for (const item of transfers) {
      const li = node("li");
      const info = node("div");
      const route = `${item.from_account_name ?? item.from_account_id} → ${item.to_account_name ?? item.to_account_id}`;
      const detailParts = [
        item.transferred_on,
        TRANSFER_TYPE_LABEL[item.transfer_type],
        formatCents(item.amount_cents, item.currency),
      ];
      if (item.currency !== space.base_currency) {
        detailParts.push(`折合 ${formatCents(item.base_amount_cents, space.base_currency)}`);
      }
      if (item.note) detailParts.push(item.note);
      info.append(node("strong", route), node("span", detailParts.join(" · "), "muted detail"));
      li.append(info);
      list.append(li);
    }
  }
  panel.append(list);
  return panel;
}
