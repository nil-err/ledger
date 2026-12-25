import { openCreateAccountModal } from "./account-modal";
import {
  activeAccountOptions,
  idempotencyKeyForSubmission,
  INCOME_TYPE_LABELS,
  labelOptions,
  type LedgerApi,
} from "./bill-model";
import { categoryOptions, type AccountItem, type CategoryTreeItem, type TransferType } from "./dictionaries";
import { centsToYuanInput, formatMoney } from "./format";
import { createExpenseSearchPicker, type SearchableExpenseItem } from "./item-search";
import { field, node, textInput } from "./ui";
import {
  buildQuickExpensePayload,
  buildQuickIncomePayload,
  buildQuickRefundPayload,
  buildQuickTransferPayload,
} from "./ux-helpers";
export {
  buildQuickExpensePayload,
  buildQuickIncomePayload,
  buildQuickRefundPayload,
  buildQuickTransferPayload,
  type QuickExpenseInput,
  type QuickIncomeInput,
  type QuickRefundInput,
  type QuickTransferInput,
} from "./ux-helpers";

export type QuickRecordTab = "expense" | "income" | "transfer" | "refund";

export interface QuickRecordSpace {
  readonly id: string;
  readonly name: string;
  readonly base_currency: string;
  readonly timezone: string;
}

const ACCOUNTING_TYPE_OPTIONS = [
  { value: "daily_expense", label: "日常消费" },
  { value: "consumable_purchase", label: "消耗品购置" },
  { value: "reimbursable_advance", label: "可报销垫付" },
  { value: "asset_purchase", label: "固定资产购置" },
] as const;

const TRANSFER_TYPE_OPTIONS: ReadonlyArray<{ value: TransferType; label: string }> = [
  { value: "credit_repayment", label: "信用卡还款" },
  { value: "bank_transfer", label: "银行转账" },
  { value: "top_up", label: "充值" },
  { value: "withdrawal", label: "提现" },
  { value: "investment_purchase", label: "理财申购" },
  { value: "investment_redeem", label: "理财赎回" },
  { value: "other", label: "其他流转" },
];

function makeSelect(name: string, options: ReadonlyArray<{ value: string; label: string }>, selected = "") {
  const select = node("select");
  select.name = name;
  for (const item of options) {
    select.add(new Option(item.label, item.value, false, item.value === selected));
  }
  return select;
}

export function openQuickRecordModal(params: {
  api: LedgerApi;
  space: QuickRecordSpace;
  initialTab?: QuickRecordTab;
  onRecorded: (message: string, kind: QuickRecordTab) => void | Promise<void>;
}): HTMLDialogElement {
  const { api, space, initialTab = "expense", onRecorded } = params;
  const dialog = node("dialog", undefined, "modal-dialog modal-wide");
  dialog.setAttribute("aria-label", "记一笔");

  const header = node("div", undefined, "modal-head");
  const titleWrap = node("div");
  titleWrap.append(
    node("h2", "记一笔"),
    node("span", `${space.name} · 本位币 ${space.base_currency}`, "muted detail"),
  );
  const closeBtn = node("button", "关闭", "ghost-btn");
  closeBtn.type = "button";
  closeBtn.addEventListener("click", () => dialog.close());
  header.append(titleWrap, closeBtn);

  const tabBar = node("div", undefined, "segmented-tabs");
  const errorBox = node("p", "", "modal-error");
  errorBox.hidden = true;
  const body = node("div", undefined, "modal-body");
  body.append(node("p", "正在加载账户与分类…", "muted"));

  dialog.append(header, tabBar, errorBox, body);
  dialog.addEventListener("close", () => dialog.remove());
  dialog.addEventListener("click", (event) => {
    if (event.target === dialog) dialog.close();
  });
  document.body.append(dialog);
  dialog.showModal();

  let currentTab: QuickRecordTab = initialTab;
  let accounts: AccountItem[] = [];
  let expenseCategories: CategoryTreeItem[] = [];
  let incomeCategories: CategoryTreeItem[] = [];
  let recentExpenses: SearchableExpenseItem[] = [];

  const tabButtons = new Map<QuickRecordTab, HTMLButtonElement>();
  const tabs: ReadonlyArray<readonly [QuickRecordTab, string]> = [
    ["expense", "支出"],
    ["income", "收入"],
    ["transfer", "内部流转"],
    ["refund", "退款"],
  ];

  function showError(msg: string) {
    errorBox.textContent = msg;
    errorBox.hidden = !msg;
  }

  for (const [key, label] of tabs) {
    const btn = node("button", label, key === currentTab ? "seg-tab active" : "seg-tab");
    btn.type = "button";
    btn.setAttribute("aria-pressed", String(key === currentTab));
    btn.addEventListener("click", () => {
      currentTab = key;
      for (const [k, b] of tabButtons) {
        b.className = k === currentTab ? "seg-tab active" : "seg-tab";
        b.setAttribute("aria-pressed", String(k === currentTab));
      }
      showError("");
      renderActiveForm();
    });
    tabButtons.set(key, btn);
    tabBar.append(btn);
  }

  const base = `/api/spaces/${encodeURIComponent(space.id)}`;

  async function loadDictionaries() {
    try {
      const [acctRes, expCatRes, incCatRes, ledgerRes] = await Promise.all([
        api<{ accounts: AccountItem[] }>(`${base}/accounts?include_archived=false`),
        api<{ tree: CategoryTreeItem[] }>(`${base}/categories?direction=expense&include_archived=false`),
        api<{ tree: CategoryTreeItem[] }>(`${base}/categories?direction=income&include_archived=false`),
        api<{ items: SearchableExpenseItem[] }>(`${base}/ledger?record_type=expenses&limit=100`),
      ]);
      accounts = acctRes.accounts;
      expenseCategories = expCatRes.tree;
      incomeCategories = incCatRes.tree;
      recentExpenses = ledgerRes.items;
      renderActiveForm();
    } catch (error) {
      body.replaceChildren(
        node("p", error instanceof Error ? error.message : "加载表单选项失败，请关闭重试。", "tone-loss"),
      );
    }
  }

  function inlineCreateAccountHint(labelText: string) {
    const row = node("div", undefined, "inline-callout");
    row.append(node("span", labelText, "muted detail"));
    const btn = node("button", "+ 新建账户");
    btn.type = "button";
    btn.addEventListener("click", () => {
      openCreateAccountModal({
        api,
        spaceId: space.id,
        baseCurrency: space.base_currency,
        onCreated: (created) => {
          accounts = [...accounts, created];
          renderActiveForm();
        },
      });
    });
    row.append(btn);
    return row;
  }

  function renderExpenseForm() {
    const form = node("form", undefined, "modal-form");
    const fundingOpts = activeAccountOptions(accounts, "funding_account");
    const channelOpts = activeAccountOptions(accounts, "payment_channel");
    const catOpts = categoryOptions(expenseCategories, false);
    const defaultCat = catOpts.find((c) => c.label.includes("餐饮"))?.value ?? catOpts[0]?.value ?? "";
    const defaultFunding = fundingOpts[0]?.value ?? "";

    const amountInput = textInput("amount", "");
    amountInput.required = true;
    amountInput.inputMode = "decimal";
    amountInput.placeholder = "例如 28.50";

    const titleInput = textInput("title", "");
    titleInput.required = true;
    titleInput.maxLength = 200;
    titleInput.placeholder = "例如：午餐咖啡 / 地铁充值";

    const merchantInput = textInput("merchant_name", "");
    merchantInput.maxLength = 200;
    merchantInput.placeholder = "选填，默认同标题";

    const categorySelect = makeSelect("category_id", [{ value: "", label: "选择支出分类" }, ...catOpts], defaultCat);
    categorySelect.required = true;

    const fundingSelect = makeSelect("funding_account_id", [{ value: "", label: "暂不指定（进入待核对）" }, ...fundingOpts], defaultFunding);
    const channelSelect = makeSelect("channel_account_id", [{ value: "", label: "无渠道 / 直连" }, ...channelOpts], "");
    const accountingSelect = makeSelect("accounting_type", ACCOUNTING_TYPE_OPTIONS, "daily_expense");

    const currencyInput = textInput("currency", space.base_currency);
    currencyInput.required = true;
    currencyInput.maxLength = 3;
    currencyInput.pattern = "[A-Za-z]{3}";

    const baseAmountInput = textInput("base_amount", "");
    baseAmountInput.inputMode = "decimal";
    baseAmountInput.placeholder = "折合本位币（元）";
    const baseWrap = field(`本位币实结（${space.base_currency}）`, baseAmountInput);

    const dateInput = textInput("paid_on", "", "date");
    const noteInput = textInput("note", "");
    noteInput.maxLength = 500;
    noteInput.placeholder = "可选备注";

    const syncCurrency = () => {
      const selectedAcct = accounts.find((a) => a.id === fundingSelect.value);
      if (selectedAcct && document.activeElement === fundingSelect) {
        currencyInput.value = selectedAcct.currency;
      }
      const foreign = currencyInput.value.trim().toUpperCase() !== space.base_currency;
      baseWrap.hidden = !foreign;
      baseAmountInput.required = foreign;
    };
    fundingSelect.addEventListener("change", syncCurrency);
    currencyInput.addEventListener("input", syncCurrency);
    syncCurrency();

    if (fundingOpts.length === 0) {
      form.append(inlineCreateAccountHint("还没有资金账户。你可以先记一笔（之后再补账户），或立刻新建一个。"));
    }

    const grid = node("div", undefined, "modal-grid");
    grid.append(
      field(`金额（元）`, amountInput),
      field("消费内容", titleInput),
      field("支出分类", categorySelect),
      field("资金账户", fundingSelect),
      field("商户（可选）", merchantInput),
      field("支付渠道（可选）", channelSelect),
      field("消费日期（留空为今日）", dateInput),
      field("消费口径", accountingSelect),
    );

    const more = node("details", undefined, "modal-more");
    more.append(node("summary", "外币与备注（可选）"));
    const moreGrid = node("div", undefined, "modal-grid");
    moreGrid.append(field("币种", currencyInput), baseWrap, field("备注", noteInput));
    more.append(moreGrid);

    const submitBtn = node("button", "保存支出", "primary");
    submitBtn.type = "submit";
    const cancelBtn = node("button", "取消");
    cancelBtn.type = "button";
    cancelBtn.addEventListener("click", () => dialog.close());
    const actions = node("div", undefined, "modal-actions");
    actions.append(cancelBtn, submitBtn);

    form.append(grid, more, actions);

    const keyFor = idempotencyKeyForSubmission();
    form.addEventListener("submit", async (event) => {
      event.preventDefault();
      showError("");
      submitBtn.disabled = true;
      try {
        const payload = buildQuickExpensePayload({
          title: titleInput.value,
          merchant: merchantInput.value,
          amountYuan: amountInput.value,
          categoryId: categorySelect.value,
          fundingAccountId: fundingSelect.value,
          channelAccountId: channelSelect.value,
          accountingType: accountingSelect.value,
          currency: currencyInput.value,
          baseCurrency: space.base_currency,
          baseAmountYuan: baseAmountInput.value,
          paidOn: dateInput.value,
          note: noteInput.value,
        });
        await api(`${base}/purchases`, "POST", payload, keyFor(payload));
        const formatted = formatMoney(payload.amount_cents as number, payload.payment_currency as string);
        dialog.close();
        await onRecorded(`已记一笔支出「${payload.title as string}」${formatted}。`, "expense");
      } catch (error) {
        showError(error instanceof Error ? error.message : "保存支出失败，请重试。");
      } finally {
        submitBtn.disabled = false;
      }
    });

    body.replaceChildren(form);
    amountInput.focus();
  }

  function renderIncomeForm() {
    const form = node("form", undefined, "modal-form");
    const fundingOpts = activeAccountOptions(accounts, "funding_account");
    const channelOpts = activeAccountOptions(accounts, "payment_channel");
    const catOpts = categoryOptions(incomeCategories, false);

    const amountInput = textInput("amount", "");
    amountInput.required = true;
    amountInput.inputMode = "decimal";
    amountInput.placeholder = "例如 5000.00";

    const titleInput = textInput("title", "");
    titleInput.required = true;
    titleInput.maxLength = 200;
    titleInput.placeholder = "例如：月度工资 / 闲置售出";

    const counterpartyInput = textInput("counterparty_name", "");
    counterpartyInput.required = true;
    counterpartyInput.maxLength = 200;
    counterpartyInput.placeholder = "例如：公司 / 交易对方";

    const typeSelect = makeSelect("income_type", labelOptions(INCOME_TYPE_LABELS), "real_income");
    const categorySelect = makeSelect("category_id", [{ value: "", label: "选择收入分类" }, ...catOpts], catOpts[0]?.value ?? "");
    categorySelect.required = true;
    const destinationSelect = makeSelect("destination_account_id", [{ value: "", label: "暂不指定（进入待核对）" }, ...fundingOpts], fundingOpts[0]?.value ?? "");
    const channelSelect = makeSelect("channel_account_id", [{ value: "", label: "无渠道 / 直连" }, ...channelOpts], "");

    const currencyInput = textInput("currency", space.base_currency);
    currencyInput.required = true;
    currencyInput.maxLength = 3;
    const baseAmountInput = textInput("base_amount", "");
    baseAmountInput.inputMode = "decimal";
    const baseWrap = field(`本位币实结（${space.base_currency}）`, baseAmountInput);

    const dateInput = textInput("received_on", "", "date");
    const noteInput = textInput("note", "");
    noteInput.maxLength = 500;

    const syncCurrency = () => {
      const selectedAcct = accounts.find((a) => a.id === destinationSelect.value);
      if (selectedAcct && document.activeElement === destinationSelect) {
        currencyInput.value = selectedAcct.currency;
      }
      const foreign = currencyInput.value.trim().toUpperCase() !== space.base_currency;
      baseWrap.hidden = !foreign;
      baseAmountInput.required = foreign;
    };
    destinationSelect.addEventListener("change", syncCurrency);
    currencyInput.addEventListener("input", syncCurrency);
    syncCurrency();

    const grid = node("div", undefined, "modal-grid");
    grid.append(
      field("收入金额（元）", amountInput),
      field("收入标题", titleInput),
      field("来源 / 付款方", counterpartyInput),
      field("收入分类", categorySelect),
      field("收入类型", typeSelect),
      field("入账账户", destinationSelect),
      field("支付渠道（可选）", channelSelect),
      field("入账日期（留空为今日）", dateInput),
    );

    const more = node("details", undefined, "modal-more");
    more.append(node("summary", "外币与备注（可选）"));
    const moreGrid = node("div", undefined, "modal-grid");
    moreGrid.append(field("币种", currencyInput), baseWrap, field("备注", noteInput));
    more.append(moreGrid);

    const submitBtn = node("button", "保存收入", "primary");
    submitBtn.type = "submit";
    const cancelBtn = node("button", "取消");
    cancelBtn.type = "button";
    cancelBtn.addEventListener("click", () => dialog.close());
    const actions = node("div", undefined, "modal-actions");
    actions.append(cancelBtn, submitBtn);

    form.append(grid, more, actions);

    const keyFor = idempotencyKeyForSubmission();
    form.addEventListener("submit", async (event) => {
      event.preventDefault();
      showError("");
      submitBtn.disabled = true;
      try {
        const payload = buildQuickIncomePayload({
          title: titleInput.value,
          counterparty: counterpartyInput.value,
          amountYuan: amountInput.value,
          incomeType: typeSelect.value,
          categoryId: categorySelect.value,
          destinationAccountId: destinationSelect.value,
          channelAccountId: channelSelect.value,
          currency: currencyInput.value,
          baseCurrency: space.base_currency,
          baseAmountYuan: baseAmountInput.value,
          receivedOn: dateInput.value,
          note: noteInput.value,
        });
        await api(`${base}/incomes`, "POST", payload, keyFor(payload));
        const formatted = formatMoney(payload.amount_cents as number, payload.currency as string);
        dialog.close();
        await onRecorded(`已记一笔收入「${payload.title as string}」${formatted}。`, "income");
      } catch (error) {
        showError(error instanceof Error ? error.message : "保存收入失败，请重试。");
      } finally {
        submitBtn.disabled = false;
      }
    });

    body.replaceChildren(form);
    amountInput.focus();
  }

  function renderTransferForm() {
    const form = node("form", undefined, "modal-form");
    const fundingOpts = activeAccountOptions(accounts, "funding_account");
    if (fundingOpts.length < 2) {
      form.append(
        inlineCreateAccountHint("内部流转需要至少 2 个活跃资金账户（例如银行卡还款信用卡、银行卡充值微信零钱）。"),
      );
      body.replaceChildren(form);
      return;
    }

    const fromSelect = makeSelect("from_account_id", fundingOpts, fundingOpts[0]?.value ?? "");
    const toSelect = makeSelect("to_account_id", fundingOpts, fundingOpts[1]?.value ?? "");
    const typeSelect = makeSelect("transfer_type", TRANSFER_TYPE_OPTIONS, "bank_transfer");
    const amountInput = textInput("amount", "");
    amountInput.required = true;
    amountInput.inputMode = "decimal";
    amountInput.placeholder = "例如 500.00";

    const dateInput = textInput("transferred_on", "", "date");
    const noteInput = textInput("note", "");
    noteInput.maxLength = 500;
    noteInput.placeholder = "可选备注";

    const baseAmountInput = textInput("base_amount", "");
    baseAmountInput.inputMode = "decimal";
    const baseWrap = field(`折合本位币（${space.base_currency}）`, baseAmountInput);

    const resolveCurrency = () =>
      accounts.find((a) => a.id === fromSelect.value)?.currency ?? space.base_currency;

    const syncCurrency = () => {
      const cur = resolveCurrency();
      const foreign = cur !== space.base_currency;
      baseWrap.hidden = !foreign;
      baseAmountInput.required = foreign;
    };
    fromSelect.addEventListener("change", syncCurrency);
    syncCurrency();

    const grid = node("div", undefined, "modal-grid");
    grid.append(
      field("转出账户", fromSelect),
      field("转入账户", toSelect),
      field("流转类型", typeSelect),
      field("金额（元）", amountInput),
      baseWrap,
      field("流转日期（留空为今日）", dateInput),
      field("备注（可选）", noteInput),
    );

    const submitBtn = node("button", "保存流转", "primary");
    submitBtn.type = "submit";
    const cancelBtn = node("button", "取消");
    cancelBtn.type = "button";
    cancelBtn.addEventListener("click", () => dialog.close());
    const actions = node("div", undefined, "modal-actions");
    actions.append(cancelBtn, submitBtn);

    form.append(
      node("p", "账户间互转、信用卡还款、零钱充值均不计入日常收支总额。", "muted detail"),
      grid,
      actions,
    );

    const keyFor = idempotencyKeyForSubmission();
    form.addEventListener("submit", async (event) => {
      event.preventDefault();
      showError("");
      submitBtn.disabled = true;
      try {
        const currency = resolveCurrency();
        const payload = buildQuickTransferPayload({
          fromAccountId: fromSelect.value,
          toAccountId: toSelect.value,
          transferType: typeSelect.value as TransferType,
          amountYuan: amountInput.value,
          currency,
          baseCurrency: space.base_currency,
          baseAmountYuan: baseAmountInput.value,
          transferredOn: dateInput.value,
          note: noteInput.value,
        });
        await api(`${base}/transfers`, "POST", payload, keyFor(payload));
        const formatted = formatMoney(payload.amount_cents as number, currency);
        dialog.close();
        await onRecorded(`内部流转 ${formatted} 已保存。`, "transfer");
      } catch (error) {
        showError(error instanceof Error ? error.message : "保存内部流转失败，请重试。");
      } finally {
        submitBtn.disabled = false;
      }
    });

    body.replaceChildren(form);
    amountInput.focus();
  }

  function renderRefundForm() {
    const form = node("form", undefined, "modal-form");
    const fundingOpts = activeAccountOptions(accounts, "funding_account");
    const channelOpts = activeAccountOptions(accounts, "payment_channel");

    const amountInput = textInput("amount", "");
    amountInput.required = true;
    amountInput.inputMode = "decimal";
    amountInput.placeholder = "例如 28.50";

    const currencyInput = textInput("currency", space.base_currency);
    currencyInput.required = true;
    currencyInput.maxLength = 3;

    const baseAmountInput = textInput("base_amount", "");
    baseAmountInput.inputMode = "decimal";
    const baseWrap = field(`本位币实退（${space.base_currency}）`, baseAmountInput);

    const counterpartyInput = textInput("counterparty_name", "");
    counterpartyInput.maxLength = 200;
    counterpartyInput.placeholder = "未关联原消费时可填商户名";

    const destinationSelect = makeSelect("destination_account_id", [{ value: "", label: "暂不指定" }, ...fundingOpts], fundingOpts[0]?.value ?? "");
    const channelSelect = makeSelect("channel_account_id", [{ value: "", label: "无渠道 / 直连" }, ...channelOpts], "");
    const dateInput = textInput("refunded_on", "", "date");
    const noteInput = textInput("note", "");
    noteInput.maxLength = 500;
    noteInput.placeholder = "可选备注";

    const picker = createExpenseSearchPicker({
      api,
      spaceId: space.id,
      baseCurrency: space.base_currency,
      initialItems: recentExpenses,
      placeholder: "不关联原单（记为待核退款）",
      onChange: (item) => {
        if (item) {
          const remaining = Math.max(0, item.allocated_base_cents - item.refunded_principal_base_cents);
          if (!amountInput.value.trim() && remaining > 0) {
            amountInput.value = centsToYuanInput(item.allocated_order_cents ?? remaining);
          }
          if (item.order_currency) currencyInput.value = item.order_currency;
          syncCurrency();
        }
      },
    });

    const syncCurrency = () => {
      const foreign = currencyInput.value.trim().toUpperCase() !== space.base_currency;
      baseWrap.hidden = !foreign;
      baseAmountInput.required = foreign;
    };
    currencyInput.addEventListener("input", syncCurrency);
    syncCurrency();

    const pickerWrap = node("div", undefined, "modal-full");
    pickerWrap.append(node("span", "关联原消费明细（可选，推荐）", "field-title"), picker.element);

    const grid = node("div", undefined, "modal-grid");
    grid.append(
      field("退款金额（元）", amountInput),
      field("退款入账账户", destinationSelect),
      field("退款日期（留空为今日）", dateInput),
      field("支付渠道（可选）", channelSelect),
      field("商户 / 对方（未关联原单时）", counterpartyInput),
      field("币种", currencyInput),
      baseWrap,
      field("备注（可选）", noteInput),
    );

    const submitBtn = node("button", "保存退款", "primary");
    submitBtn.type = "submit";
    const cancelBtn = node("button", "取消");
    cancelBtn.type = "button";
    cancelBtn.addEventListener("click", () => dialog.close());
    const actions = node("div", undefined, "modal-actions");
    actions.append(cancelBtn, submitBtn);

    form.append(pickerWrap, grid, actions);

    const keyFor = idempotencyKeyForSubmission();
    form.addEventListener("submit", async (event) => {
      event.preventDefault();
      showError("");
      submitBtn.disabled = true;
      try {
        const payload = buildQuickRefundPayload({
          orderItemId: picker.select.value,
          counterparty: counterpartyInput.value,
          amountYuan: amountInput.value,
          currency: currencyInput.value,
          baseCurrency: space.base_currency,
          baseAmountYuan: baseAmountInput.value,
          destinationAccountId: destinationSelect.value,
          channelAccountId: channelSelect.value,
          refundedOn: dateInput.value,
          note: noteInput.value,
        });
        await api(`${base}/refunds`, "POST", payload, keyFor(payload));
        const formatted = formatMoney(payload.amount_cents as number, payload.currency as string);
        dialog.close();
        await onRecorded(
          payload.order_item_id ? `退款 ${formatted} 已关联原消费并冲减净支出。` : `退款 ${formatted} 已保存，可在待核对队列关联原单。`,
          "refund",
        );
      } catch (error) {
        showError(error instanceof Error ? error.message : "保存退款失败，请重试。");
      } finally {
        submitBtn.disabled = false;
      }
    });

    body.replaceChildren(form);
    amountInput.focus();
  }

  function renderActiveForm() {
    if (currentTab === "expense") renderExpenseForm();
    else if (currentTab === "income") renderIncomeForm();
    else if (currentTab === "transfer") renderTransferForm();
    else renderRefundForm();
  }

  void loadDictionaries();
  return dialog;
}
