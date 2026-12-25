import {
  buildAccountUpdatePayload,
  parseOptionalDay,
  type AccountKind,
  type FundingSubtype,
} from "./account-payload";
import { centsToYuanInput, formatMoney, parseOptionalYuanToCents, parseYuanToCents } from "./format";
import { field, node, textInput } from "./ui";

export type { AccountKind, FundingSubtype };
export type TransferType =
  | "bank_transfer"
  | "credit_repayment"
  | "top_up"
  | "withdrawal"
  | "investment_purchase"
  | "investment_redeem"
  | "other";
export type CategoryDirection = "expense" | "income";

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
  direction: CategoryDirection;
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

export interface BeneficiaryItem {
  id: string;
  name: string;
  linked_user_id: string | null;
  default_category_id: string | null;
  is_archived: boolean;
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
  invalid_balance_snapshot: "余额快照仅资金账户可用，请输入最多两位小数的有效金额。",
  account_not_found: "未找到该账户。",
  account_name_exists: "同一空间同类型下已存在同名账户。",
  account_in_use: "该账户已有历史记账或流转记录，无法删除，请改为归档。",
  account_archived: "已归档的资金账户不可用于新建内部流转。",
  funding_account_required: "内部流转只能在两个资金账户之间进行。",
  same_transfer_account: "转出账户与转入账户不能相同。",
  invalid_category_name: "请输入 1–120 个字符的分类名称。",
  invalid_category_level: "分类仅支持一级或二级，创建后不可变更层级。",
  invalid_category_parent: "二级分类必须选择所属的一级分类。",
  category_max_depth_exceeded: "分类最多两层，不能在二级分类下再建子分类。",
  invalid_sort_order: "排序值必须为整数。",
  category_not_found: "未找到该分类。",
  category_name_exists: "同级分类下已存在同名项。",
  category_in_use: "该分类下仍有子分类或历史记录，无法删除，请改为归档。",
  invalid_direction: "请选择支出或收入分类。",
  invalid_archive_flag: "归档状态无效。",
  invalid_beneficiary_id: "请选择当前空间的受益人。",
  invalid_beneficiary_name: "请输入有效的受益人名称。",
  invalid_linked_user_id: "请选择当前空间的成员。",
  invalid_default_category_id: "请选择当前空间的支出分类。",
  beneficiaries_unavailable: "当前空间暂不支持受益人设置。",
  beneficiary_not_found: "未找到该受益人。",
  beneficiary_already_exists: "当前空间已有同名受益人。",
  beneficiary_in_use: "该受益人已被历史记录引用，无法删除，请改为归档。",
  missing_beneficiary_updates: "请至少填写一项变更内容。",
  invalid_transfer_type: "请选择有效的流转类型。",
  invalid_amount: "金额必须大于 0（最多两位小数）。",
  invalid_fx_conversion: "跨币种流转请填写折合本位币金额或汇率。",
  invalid_calendar_date: "请输入有效日期（YYYY-MM-DD）。",
  invalid_idempotency_key: "请求标识无效，请重试。",
  idempotency_conflict: "重复提交的参数不一致，请刷新后重试。",
  idempotency_forbidden: "无权复用该请求标识。",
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
  investment: "理财账户",
  other: "其他",
};

const TRANSFER_TYPE_LABEL: Record<TransferType, string> = {
  bank_transfer: "银行转账",
  credit_repayment: "信用卡还款",
  top_up: "充值",
  withdrawal: "提现",
  investment_purchase: "理财申购",
  investment_redeem: "理财赎回",
  other: "其他",
};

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

async function runButton(button: HTMLButtonElement, deps: DictionaryUiDeps, task: () => Promise<void>) {
  deps.inform("");
  button.disabled = true;
  try {
    await task();
  } catch (error) {
    deps.inform(error instanceof Error ? error.message : "操作失败，请稍后重试。", true);
  } finally {
    button.disabled = false;
  }
}

function actionButton(label: string, deps: DictionaryUiDeps, task: () => Promise<void>, className?: string) {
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
    node("h2", "账户管理"),
    node("p", "资金账户记录银行卡、现金或零钱余额；支付渠道记录微信支付、支付宝等付款入口。有流水的账户可归档停用。", "muted"),
  );

  const base = `/api/spaces/${space.id}/accounts`;
  const accounts = [...initialAccounts];
  let showArchived = false;

  const kindSelect = selectInput<AccountKind>("account_kind", [
    ["funding_account", "资金账户（银行卡 / 零钱 / 现金）"],
    ["payment_channel", "支付渠道（微信支付 / 支付宝）"],
  ]);
  const subtypeSelect = selectInput(
    "funding_subtype",
    Object.entries(FUNDING_SUBTYPE_LABEL) as [FundingSubtype, string][],
  );
  const nameInput = textInput("name", "");
  nameInput.required = true;
  nameInput.maxLength = 120;
  nameInput.placeholder = "例如：日常储蓄卡 / 微信零钱";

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
  snapshotInput.inputMode = "decimal";
  snapshotInput.placeholder = "可选，如 1250.00";

  const subtypeField = field("账户子类型", subtypeSelect);
  const billingField = field("账单日 (1-31)", billingInput);
  const dueField = field("还款日 (1-31)", dueInput);
  const snapshotField = field("初始余额（元，可选）", snapshotInput);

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
      field("账户类型", kindSelect),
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
        const cents = parseOptionalYuanToCents(String(values.get("balance_snapshot") ?? ""), true);
        if (cents !== null) payload.balance_snapshot_cents = cents;
      }
      await deps.api(base, "POST", payload);
      await deps.reload("账户已创建。");
    },
  );

  const archivedCount = accounts.filter((a) => a.is_archived).length;
  const filterBar = node("div", undefined, "toolbar");
  if (archivedCount > 0) {
    const toggleBtn = actionButton(`显示已归档（${archivedCount}）`, deps, async () => {
      showArchived = !showArchived;
      toggleBtn.textContent = showArchived ? "隐藏已归档" : `显示已归档（${archivedCount}）`;
      renderList();
    });
    filterBar.append(toggleBtn);
  }

  const list = node("ul", undefined, "record-list");

  function renderList() {
    list.replaceChildren();
    const visible = showArchived ? accounts : accounts.filter((a) => !a.is_archived);
    if (!visible.length) {
      list.append(node("li", "暂无可用账户，请先在上方新增。", "muted"));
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
        metaParts.push(`余额快照 ${formatMoney(acct.balance_snapshot_cents, acct.currency)}${snapTime}`);
      }
      if (acct.is_archived) metaParts.push("已归档");

      info.append(node("strong", acct.name), node("span", metaParts.join(" · "), "muted detail"));

      const controls = node("div", undefined, "actions");
      const copyBtn = actionButton(
        "复制 ID",
        deps,
        async () => {
          if (navigator.clipboard) {
            await navigator.clipboard.writeText(acct.id);
            deps.inform(`已复制「${acct.name}」的账户 ID。`);
          } else {
            window.prompt("请复制账户 ID：", acct.id);
          }
        },
        "ghost-btn",
      );
      copyBtn.title = "复制账户 ID 供外部工具使用";

      controls.append(
        copyBtn,
        actionButton(acct.is_archived ? "恢复" : "归档", deps, async () => {
          await deps.api(`${base}/${acct.id}`, "PATCH", { is_archived: !acct.is_archived });
          await deps.reload(acct.is_archived ? "账户已恢复。" : "账户已归档（历史记录已保留）。");
        }),
        actionButton(
          "删除",
          deps,
          async () => {
            if (!window.confirm(`删除账户「${acct.name}」？删除后不可恢复；已有流水请改为归档。`)) return;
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
          Object.entries(FUNDING_SUBTYPE_LABEL) as [FundingSubtype, string][],
          acct.funding_subtype ?? "other",
        );
        editBillingInput = textInput("billing_day", acct.billing_day ? String(acct.billing_day) : "", "number");
        editBillingInput.min = "1";
        editBillingInput.max = "31";
        editDueInput = textInput("due_day", acct.due_day ? String(acct.due_day) : "", "number");
        editDueInput.min = "1";
        editDueInput.max = "31";
        const editSnapshotInput = textInput("balance_snapshot", centsToYuanInput(acct.balance_snapshot_cents));
        editSnapshotInput.inputMode = "decimal";
        editSnapshotInput.placeholder = "留空则清除快照";
        const recalibrateInput = node("input");
        recalibrateInput.type = "checkbox";
        recalibrateInput.name = "recalibrate_snapshot";
        recalibrateInput.value = "1";
        const recalibrateLabel = node("label", undefined, "checkbox-field");
        recalibrateLabel.append(recalibrateInput, document.createTextNode("更新快照校准时间"));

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
          field("余额快照（元）", editSnapshotInput),
          recalibrateLabel,
        );
      }

      editor.append(
        formBlock("保存修改", editFields, deps, async (values) => {
          const payload = buildAccountUpdatePayload(acct, {
            name: String(values.get("name") ?? ""),
            currency: String(values.get("currency") ?? acct.currency),
            ...(acct.account_kind === "funding_account"
              ? {
                  funding_subtype: String(values.get("funding_subtype") ?? acct.funding_subtype ?? "other") as FundingSubtype,
                  billing_day: String(values.get("billing_day") ?? ""),
                  due_day: String(values.get("due_day") ?? ""),
                  balance_snapshot: String(values.get("balance_snapshot") ?? ""),
                  recalibrate_snapshot: values.get("recalibrate_snapshot") === "1",
                }
              : {}),
          });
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

  panel.append(createForm);
  if (filterBar.childElementCount > 0) panel.append(filterBar);
  panel.append(list);
  renderList();
  return panel;
}

export function categoriesPanel(
  space: SpaceSummary,
  trees: Record<CategoryDirection, CategoryTreeItem[]>,
  direction: CategoryDirection,
  onDirectionChange: (direction: CategoryDirection) => void,
  deps: DictionaryUiDeps,
): HTMLElement {
  const panel = node("section", undefined, "panel");
  panel.append(
    node("h2", "收支分类"),
    node("p", "支持一级和二级分类，同级不能重名。点击一级分类可展开管理子分类。", "muted"),
  );

  const base = `/api/spaces/${space.id}/categories`;
  const tabs = node("div", undefined, "toolbar");
  const region = node("div");
  for (const [value, label] of [
    ["expense", "支出分类"],
    ["income", "收入分类"],
  ] as const) {
    const tab = node("button", label, value === direction ? "primary" : "");
    tab.type = "button";
    tab.setAttribute("aria-pressed", String(value === direction));
    tab.addEventListener("click", () => {
      onDirectionChange(value);
      for (const button of tabs.querySelectorAll("button[data-direction]")) {
        const selected = button === tab;
        button.classList.toggle("primary", selected);
        button.setAttribute("aria-pressed", String(selected));
      }
      region.replaceChildren(categoryTreeEditor(base, value, trees[value], deps));
    });
    tab.dataset.direction = value;
    tabs.append(tab);
  }
  tabs.append(
    actionButton("补齐默认分类", deps, async () => {
      const { seeded_count } = await deps.api<{ seeded_count: number }>(`${base}/seed-defaults`, "POST", {});
      await deps.reload(seeded_count > 0 ? `已补齐 ${seeded_count} 条默认分类。` : "默认分类已完整，无需补齐。");
    }),
  );
  region.append(categoryTreeEditor(base, direction, trees[direction], deps));
  panel.append(tabs, region);
  return panel;
}

function categoryTreeEditor(
  base: string,
  direction: CategoryDirection,
  initialTree: CategoryTreeItem[],
  deps: DictionaryUiDeps,
): HTMLElement {
  const editor = node("div");
  const query = `?direction=${direction}`;
  let showArchived = false;
  let allExpanded = false;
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
      await deps.api(base + query, "POST", payload);
      await deps.reload("分类已创建。");
    },
  );

  const toolbar = node("div", undefined, "toolbar");
  const expandAllBtn = node("button", "展开全部子分类");
  expandAllBtn.type = "button";
  expandAllBtn.addEventListener("click", () => {
    allExpanded = !allExpanded;
    expandAllBtn.textContent = allExpanded ? "折叠全部子分类" : "展开全部子分类";
    for (const el of treeContainer.querySelectorAll<HTMLDetailsElement>("details.category-group")) {
      el.open = allExpanded;
    }
  });
  toolbar.append(expandAllBtn);

  const archivedCount = initialTree.reduce(
    (sum, root) => sum + (root.is_archived ? 1 : 0) + root.children.filter((c) => c.is_archived).length,
    0,
  );
  if (archivedCount > 0) {
    const toggleBtn = actionButton(`显示已归档（${archivedCount}）`, deps, async () => {
      showArchived = !showArchived;
      toggleBtn.textContent = showArchived ? "隐藏已归档" : `显示已归档（${archivedCount}）`;
      renderTree();
    });
    toolbar.append(toggleBtn);
  }

  const treeContainer = node("div", undefined, "category-accordion");

  function renderCategoryActions(cat: CategoryItem) {
    const controls = node("div", undefined, "actions");
    controls.append(
      actionButton(cat.is_archived ? "恢复" : "归档", deps, async () => {
        await deps.api(`${base}/${cat.id}${query}`, "PATCH", { is_archived: !cat.is_archived });
        await deps.reload(cat.is_archived ? "分类已恢复。" : "分类已归档。");
      }),
      actionButton(
        "删除",
        deps,
        async () => {
          if (!window.confirm(`删除分类「${cat.name}」？删除后不可恢复；有子分类或历史记录请改为归档。`)) return;
          await deps.api(`${base}/${cat.id}${query}`, "DELETE");
          await deps.reload("分类已删除。");
        },
        "danger",
      ),
    );
    return controls;
  }

  function renderEditDetails(cat: CategoryItem) {
    const editorDetails = node("details", undefined, "inline-edit");
    editorDetails.append(node("summary", "编辑"));
    const editName = textInput("name", cat.name);
    editName.required = true;
    editName.maxLength = 120;
    const editSort = textInput("sort_order", String(cat.sort_order), "number");
    const editFields: HTMLElement[] = [field("名称", editName), field("排序", editSort)];

    if (cat.level === 2 && level1Options.length > 0) {
      const editParent = selectInput("parent_id", level1Options, cat.parent_id ?? undefined);
      editFields.push(field("所属一级分类", editParent));
    }

    editorDetails.append(
      formBlock("保存", editFields, deps, async (values) => {
        const payload: Record<string, unknown> = {
          name: String(values.get("name") ?? "").trim(),
          sort_order: Number(values.get("sort_order") ?? cat.sort_order),
        };
        if (cat.level === 2 && values.get("parent_id")) {
          payload.parent_id = String(values.get("parent_id"));
        }
        await deps.api(`${base}/${cat.id}${query}`, "PATCH", payload);
        await deps.reload("分类已更新。");
      }),
    );
    return editorDetails;
  }

  function renderTree() {
    treeContainer.replaceChildren();
    const visibleRoots = showArchived
      ? initialTree
      : initialTree.filter((root) => !root.is_archived || root.children.some((c) => !c.is_archived));
    if (!visibleRoots.length) {
      treeContainer.append(node("p", "暂无分类。", "muted empty-hint"));
      return;
    }

    for (const root of visibleRoots) {
      const children = showArchived ? root.children : root.children.filter((c) => !c.is_archived);
      const group = node(
        "details",
        undefined,
        `category-group${root.is_archived ? " archived-row" : ""}`,
      );
      group.open = allExpanded;

      const summary = node("summary", undefined, "category-group-summary");
      const titleGroup = node("div", undefined, "category-group-title");
      titleGroup.append(
        node("strong", root.name),
        node(
          "span",
          `${children.length} 个子分类${root.is_archived ? " · 已归档" : ""}`,
          "muted detail",
        ),
      );
      summary.append(titleGroup);
      group.append(summary);

      const groupBody = node("div", undefined, "category-group-body");
      const rootControlsRow = node("div", undefined, "row-main category-root-bar");
      rootControlsRow.append(node("span", `一级分类 · 排序 ${root.sort_order}`, "muted detail"), renderCategoryActions(root));
      groupBody.append(rootControlsRow, renderEditDetails(root));

      if (children.length > 0) {
        const subList = node("ul", undefined, "record-list category-sub-list");
        for (const child of children) {
          const li = node("li", undefined, child.is_archived ? "archived-row" : "");
          const rowMain = node("div", undefined, "row-main");
          const info = node("div");
          info.append(
            node("strong", child.name),
            node("span", `排序 ${child.sort_order}${child.is_archived ? " · 已归档" : ""}`, "muted detail"),
          );
          rowMain.append(info, renderCategoryActions(child));
          li.append(rowMain, renderEditDetails(child));
          subList.append(li);
        }
        groupBody.append(subList);
      } else {
        groupBody.append(node("p", "暂无二级分类。", "muted detail"));
      }

      group.append(groupBody);
      treeContainer.append(group);
    }
  }

  editor.append(createForm, toolbar, treeContainer);
  renderTree();
  return editor;
}

export function categoryOptions(tree: CategoryTreeItem[], includeArchived = false) {
  return tree
    .flatMap((root) => [
      root,
      ...root.children.map((child) => ({ ...child, name: `${root.name} / ${child.name}` })),
    ])
    .filter((category) => includeArchived || !category.is_archived)
    .map((category) => ({
      value: category.id,
      label: category.name + (category.is_archived ? "（已归档）" : ""),
    }));
}

export function beneficiariesPanel(
  space: SpaceSummary,
  beneficiaries: BeneficiaryItem[],
  members: Array<{ user_id: string; display_name: string }>,
  expenseTree: CategoryTreeItem[],
  deps: DictionaryUiDeps,
): HTMLElement {
  const panel = node("section", undefined, "panel");
  panel.append(
    node("h2", "消费人 / 受益人"),
    node("p", "用于区分亲属卡、代付或家庭消费的实际消费人。", "muted"),
  );
  const base = `/api/spaces/${space.id}/beneficiaries`;
  const memberOptions = members.map((member) => [member.user_id, member.display_name] as const);
  const expenseOptions = categoryOptions(expenseTree, true).map(({ value, label }) => [value, label] as const);

  function editForm(entry?: BeneficiaryItem) {
    const name = textInput("name", entry?.name ?? "");
    name.required = true;
    name.maxLength = 128;
    name.placeholder = "例如：家人 / 伴侣";
    const member = selectInput(
      "linked_user_id",
      [
        ["", "不关联"],
        ...memberOptions,
        ...(entry?.linked_user_id && !memberOptions.some(([id]) => id === entry.linked_user_id)
          ? [[entry.linked_user_id, "原关联成员（已退出）"] as const]
          : []),
      ],
      entry?.linked_user_id ?? "",
    );
    const category = selectInput(
      "default_category_id",
      [["", "不指定"], ...expenseOptions],
      entry?.default_category_id ?? "",
    );
    return formBlock(
      entry ? "保存" : "新增受益人",
      [field("名称", name), field("关联成员", member), field("默认支出分类", category)],
      deps,
      async (values) => {
        const linkedUserId = values.get("linked_user_id") || null;
        const payload = {
          name: String(values.get("name") ?? "").trim(),
          ...(!entry || linkedUserId !== entry.linked_user_id ? { linked_user_id: linkedUserId } : {}),
          default_category_id: values.get("default_category_id") || null,
        };
        await deps.api(entry ? `${base}/${entry.id}` : base, entry ? "PATCH" : "POST", payload);
        await deps.reload(entry ? "受益人已更新。" : "受益人已创建。");
      },
    );
  }

  const list = node("ul", undefined, "record-list");
  if (!beneficiaries.length) list.append(node("li", "暂无受益人。", "muted"));
  for (const entry of beneficiaries) {
    const row = node("li", undefined, entry.is_archived ? "archived-row" : "");
    const heading = node("div", undefined, "row-main");
    const info = node("div");
    info.append(node("strong", entry.name));
    const linkedMember = memberOptions.find(([id]) => id === entry.linked_user_id);
    const defaultCategory = expenseOptions.find(([id]) => id === entry.default_category_id);
    const details = [
      ...(entry.is_archived ? ["已归档"] : []),
      ...(linkedMember ? [linkedMember[1]] : []),
      ...(defaultCategory ? [defaultCategory[1]] : []),
    ];
    if (details.length) info.append(node("span", details.join(" · "), "muted detail"));
    const controls = node("div", undefined, "actions");
    controls.append(
      actionButton(entry.is_archived ? "恢复" : "归档", deps, async () => {
        await deps.api(`${base}/${entry.id}`, "PATCH", { is_archived: !entry.is_archived });
        await deps.reload(entry.is_archived ? "受益人已恢复。" : "受益人已归档。");
      }),
      actionButton(
        "删除",
        deps,
        async () => {
          if (!window.confirm(`删除受益人「${entry.name}」？删除后不可恢复；已有历史引用请改为归档。`)) return;
          await deps.api(`${base}/${entry.id}`, "DELETE");
          await deps.reload("受益人已删除。");
        },
        "danger",
      ),
    );
    heading.append(info, controls);
    const edit = node("details", undefined, "inline-edit");
    edit.append(node("summary", "编辑"), editForm(entry));
    row.append(heading, edit);
    list.append(row);
  }
  panel.append(editForm(), list);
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
    node("h2", "最近内部流转"),
    node("p", "银行互转、信用卡还款、充值提现均不计入收支汇总；也可随时在顶栏点「+ 记一笔」录入。", "muted"),
  );

  const activeFunding = accounts.filter((a) => a.account_kind === "funding_account" && !a.is_archived);
  const base = `/api/spaces/${space.id}/transfers`;

  if (activeFunding.length >= 2) {
    const accountOpts = activeFunding.map((a) => [a.id, `${a.name} (${a.currency})`] as const);
    const fromSelect = selectInput("from_account_id", accountOpts, accountOpts[0]?.[0]);
    const toSelect = selectInput("to_account_id", accountOpts, accountOpts[1]?.[0]);
    const typeSelect = selectInput("transfer_type", Object.entries(TRANSFER_TYPE_LABEL) as [TransferType, string][]);
    const amountInput = textInput("amount", "");
    amountInput.required = true;
    amountInput.inputMode = "decimal";
    amountInput.placeholder = "例如 500.00";
    const dateInput = textInput("transferred_on", "", "date");
    const noteInput = textInput("note", "");
    noteInput.maxLength = 500;
    noteInput.placeholder = "可选备注";

    const createDetails = node("details", undefined, "inline-edit");
    createDetails.append(
      node("summary", "+ 记录内部流转"),
      formBlock(
        "保存流转",
        [
          field("转出账户", fromSelect),
          field("转入账户", toSelect),
          field("流转类型", typeSelect),
          field(`金额（${space.base_currency}）`, amountInput),
          field("日期（留空为今日）", dateInput),
          field("备注", noteInput),
        ],
        deps,
        async (values) => {
          const fromId = String(values.get("from_account_id") ?? "");
          const toId = String(values.get("to_account_id") ?? "");
          if (fromId === toId) throw new Error("转出账户与转入账户不能相同。");
          const amountCents = parseYuanToCents(String(values.get("amount") ?? ""), {
            allowNegative: false,
            allowZero: false,
          });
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
          await deps.reload("内部流转已记录。");
        },
      ),
    );
    panel.append(createDetails);
  } else {
    panel.append(node("p", "至少需要 2 个活跃资金账户才能记录内部流转。", "muted detail"));
  }

  const list = node("ul", undefined, "record-list");
  if (!transfers.length) {
    list.append(node("li", "暂无内部流转记录。", "muted"));
  } else {
    for (const item of transfers) {
      const li = node("li");
      const info = node("div");
      const route = `${item.from_account_name ?? "未知账户"} → ${item.to_account_name ?? "未知账户"}`;
      const detailParts = [
        item.transferred_on,
        TRANSFER_TYPE_LABEL[item.transfer_type],
        formatMoney(item.amount_cents, item.currency),
      ];
      if (item.currency !== space.base_currency) {
        detailParts.push(`折合 ${formatMoney(item.base_amount_cents, space.base_currency)}`);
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
