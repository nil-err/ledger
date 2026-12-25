import type { LedgerApi } from "./bill-model";
import { parseOptionalDay, type AccountKind, type FundingSubtype } from "./account-payload";
import type { AccountItem } from "./dictionaries";
import { parseOptionalYuanToCents } from "./format";
import { field, node, textInput } from "./ui";

export interface PresetAccountSpec {
  readonly key: string;
  readonly name: string;
  readonly account_kind: AccountKind;
  readonly funding_subtype?: FundingSubtype;
  readonly hint: string;
}

export const PRESET_ACCOUNTS: readonly PresetAccountSpec[] = [
  {
    key: "wechat_wallet",
    name: "微信零钱",
    account_kind: "funding_account",
    funding_subtype: "stored_value",
    hint: "资金账户 · 储值余额",
  },
  {
    key: "alipay_balance",
    name: "支付宝余额",
    account_kind: "funding_account",
    funding_subtype: "stored_value",
    hint: "资金账户 · 储值余额",
  },
  {
    key: "default_bank_card",
    name: "默认银行卡",
    account_kind: "funding_account",
    funding_subtype: "debit_card",
    hint: "资金账户 · 借记卡",
  },
  {
    key: "wechat_pay_channel",
    name: "微信支付",
    account_kind: "payment_channel",
    hint: "支付渠道",
  },
  {
    key: "alipay_channel",
    name: "支付宝",
    account_kind: "payment_channel",
    hint: "支付渠道",
  },
];

export async function createPresetAccounts(params: {
  api: LedgerApi;
  spaceId: string;
  baseCurrency: string;
  existingAccounts: readonly AccountItem[];
  selectedKeys: readonly string[];
}): Promise<{ created: AccountItem[]; skipped: number }> {
  const { api, spaceId, baseCurrency, existingAccounts, selectedKeys } = params;
  const selected = new Set(selectedKeys);
  const existing = new Set(
    existingAccounts.map((a) => `${a.account_kind}:${a.name.trim().toLowerCase()}`),
  );
  const created: AccountItem[] = [];
  let skipped = 0;

  for (const spec of PRESET_ACCOUNTS) {
    if (!selected.has(spec.key)) continue;
    const sig = `${spec.account_kind}:${spec.name.trim().toLowerCase()}`;
    if (existing.has(sig)) {
      skipped += 1;
      continue;
    }
    const payload: Record<string, unknown> = {
      account_kind: spec.account_kind,
      name: spec.name,
      currency: baseCurrency,
      ...(spec.account_kind === "funding_account" ? { funding_subtype: spec.funding_subtype ?? "other" } : {}),
    };
    try {
      const res = await api<{ account: AccountItem }>(`/api/spaces/${encodeURIComponent(spaceId)}/accounts`, "POST", payload);
      created.push(res.account);
      existing.add(sig);
    } catch (error) {
      const code = (error as { code?: string })?.code;
      if (code === "account_name_exists") {
        skipped += 1;
      } else {
        throw error;
      }
    }
  }

  return { created, skipped };
}

const SUBTYPE_OPTIONS: ReadonlyArray<readonly [FundingSubtype, string]> = [
  ["debit_card", "借记卡"],
  ["credit_card", "信用卡"],
  ["stored_value", "储值余额"],
  ["cash", "现金"],
  ["investment", "理财账户"],
  ["other", "其他"],
];

export function openCreateAccountModal(params: {
  api: LedgerApi;
  spaceId: string;
  baseCurrency: string;
  defaultKind?: AccountKind;
  onCreated: (account: AccountItem) => void | Promise<void>;
  onError?: (message: string) => void;
}): HTMLDialogElement {
  const { api, spaceId, baseCurrency, defaultKind = "funding_account", onCreated, onError } = params;
  const dialog = node("dialog", undefined, "modal-dialog");
  dialog.setAttribute("aria-label", "新建账户");

  const header = node("div", undefined, "modal-head");
  header.append(node("h2", "新建账户"));
  const closeBtn = node("button", "关闭", "ghost-btn");
  closeBtn.type = "button";
  closeBtn.addEventListener("click", () => dialog.close());
  header.append(closeBtn);

  const errorBox = node("p", "", "modal-error");
  errorBox.hidden = true;

  const form = node("form", undefined, "modal-form");
  const kindSelect = node("select");
  kindSelect.name = "account_kind";
  kindSelect.add(new Option("资金账户（银行卡 / 零钱 / 现金）", "funding_account", false, defaultKind === "funding_account"));
  kindSelect.add(new Option("支付渠道（微信支付 / 支付宝等）", "payment_channel", false, defaultKind === "payment_channel"));

  const subtypeSelect = node("select");
  subtypeSelect.name = "funding_subtype";
  for (const [value, label] of SUBTYPE_OPTIONS) {
    subtypeSelect.add(new Option(label, value));
  }

  const nameInput = textInput("name", "");
  nameInput.required = true;
  nameInput.maxLength = 120;
  nameInput.placeholder = "例如：日常储蓄卡 / 美元信用卡 / 微信零钱";

  const currencyInput = textInput("currency", baseCurrency);
  currencyInput.required = true;
  currencyInput.pattern = "[A-Za-z]{3}";
  currencyInput.maxLength = 3;

  const billingInput = textInput("billing_day", "", "number");
  billingInput.min = "1";
  billingInput.max = "31";
  billingInput.placeholder = "1-31";
  const dueInput = textInput("due_day", "", "number");
  dueInput.min = "1";
  dueInput.max = "31";
  dueInput.placeholder = "1-31";
  const snapshotInput = textInput("balance_snapshot", "");
  snapshotInput.inputMode = "decimal";
  snapshotInput.placeholder = "可选，如 1500.00";

  const subtypeWrap = field("账户子类型", subtypeSelect);
  const billingWrap = field("账单日（可选）", billingInput);
  const dueWrap = field("还款日（可选）", dueInput);
  const snapshotWrap = field("当前余额快照（元，可选）", snapshotInput);

  const syncVisibility = () => {
    const isFunding = kindSelect.value === "funding_account";
    const isCredit = isFunding && subtypeSelect.value === "credit_card";
    subtypeWrap.hidden = !isFunding;
    snapshotWrap.hidden = !isFunding;
    billingWrap.hidden = !isCredit;
    dueWrap.hidden = !isCredit;
  };
  kindSelect.addEventListener("change", syncVisibility);
  subtypeSelect.addEventListener("change", syncVisibility);
  syncVisibility();

  const submitBtn = node("button", "创建账户", "primary");
  submitBtn.type = "submit";
  const cancelBtn = node("button", "取消");
  cancelBtn.type = "button";
  cancelBtn.addEventListener("click", () => dialog.close());
  const footer = node("div", undefined, "modal-actions");
  footer.append(cancelBtn, submitBtn);

  const grid = node("div", undefined, "modal-grid");
  grid.append(
    field("账户类型", kindSelect),
    subtypeWrap,
    field("账户名称", nameInput),
    field("币种", currencyInput),
    billingWrap,
    dueWrap,
    snapshotWrap,
  );
  form.append(errorBox, grid, footer);

  form.addEventListener("submit", async (event) => {
    event.preventDefault();
    errorBox.hidden = true;
    errorBox.textContent = "";
    submitBtn.disabled = true;
    try {
      const accountKind = kindSelect.value as AccountKind;
      const payload: Record<string, unknown> = {
        account_kind: accountKind,
        name: nameInput.value.trim(),
        currency: currencyInput.value.trim().toUpperCase(),
      };
      if (accountKind === "funding_account") {
        const subtype = subtypeSelect.value as FundingSubtype;
        payload.funding_subtype = subtype;
        if (subtype === "credit_card") {
          const b = parseOptionalDay(billingInput.value);
          const d = parseOptionalDay(dueInput.value);
          if (b !== null) payload.billing_day = b;
          if (d !== null) payload.due_day = d;
        }
        const cents = parseOptionalYuanToCents(snapshotInput.value, true);
        if (cents !== null) payload.balance_snapshot_cents = cents;
      }
      const res = await api<{ account: AccountItem }>(
        `/api/spaces/${encodeURIComponent(spaceId)}/accounts`,
        "POST",
        payload,
      );
      dialog.close();
      await onCreated(res.account);
    } catch (error) {
      const msg = error instanceof Error ? error.message : "创建账户失败，请重试。";
      errorBox.textContent = msg;
      errorBox.hidden = false;
      onError?.(msg);
    } finally {
      submitBtn.disabled = false;
    }
  });

  dialog.addEventListener("close", () => dialog.remove());
  dialog.addEventListener("click", (event) => {
    if (event.target === dialog) dialog.close();
  });

  dialog.append(header, form);
  document.body.append(dialog);
  dialog.showModal();
  nameInput.focus();
  return dialog;
}
