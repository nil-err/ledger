import { formatMoney, parseYuanToCents } from "./format";

export type QuickTransferType =
  | "bank_transfer"
  | "credit_repayment"
  | "top_up"
  | "withdrawal"
  | "investment_purchase"
  | "investment_redeem"
  | "other";

export interface QuickExpenseInput {
  readonly title: string;
  readonly merchant?: string;
  readonly amountYuan: string;
  readonly categoryId: string;
  readonly fundingAccountId?: string;
  readonly channelAccountId?: string;
  readonly accountingType: string;
  readonly currency: string;
  readonly baseCurrency: string;
  readonly baseAmountYuan?: string;
  readonly paidOn?: string;
  readonly note?: string;
}

export function buildQuickExpensePayload(input: QuickExpenseInput): Record<string, unknown> {
  const title = input.title.trim();
  if (!title) throw new Error("请填写消费内容或商品名称。");
  const merchant = (input.merchant ?? "").trim() || title;
  if (!input.categoryId.trim()) throw new Error("请选择支出分类。");
  const amountCents = parseYuanToCents(input.amountYuan, { allowNegative: false, allowZero: false });
  const currency = input.currency.trim().toUpperCase();
  if (!/^[A-Z]{3}$/.test(currency)) throw new Error("币种需为三个大写字母，例如 CNY。");

  const payload: Record<string, unknown> = {
    merchant_name: merchant,
    title,
    category_id: input.categoryId,
    accounting_type: input.accountingType || "daily_expense",
    amount_cents: amountCents,
    payment_currency: currency,
    order_currency: currency,
    funding_account_id: input.fundingAccountId?.trim() || null,
  };
  if (input.channelAccountId?.trim()) payload.channel_account_id = input.channelAccountId.trim();
  if (input.paidOn?.trim()) payload.paid_on = input.paidOn.trim();
  if (input.note?.trim()) payload.note = input.note.trim();
  if (currency !== input.baseCurrency) {
    payload.base_amount_cents = parseYuanToCents(input.baseAmountYuan ?? "", {
      allowNegative: false,
      allowZero: false,
    });
  }
  return payload;
}

export interface QuickIncomeInput {
  readonly title: string;
  readonly counterparty: string;
  readonly amountYuan: string;
  readonly incomeType: string;
  readonly categoryId: string;
  readonly destinationAccountId?: string;
  readonly channelAccountId?: string;
  readonly currency: string;
  readonly baseCurrency: string;
  readonly baseAmountYuan?: string;
  readonly receivedOn?: string;
  readonly note?: string;
}

export function buildQuickIncomePayload(input: QuickIncomeInput): Record<string, unknown> {
  const title = input.title.trim();
  if (!title) throw new Error("请填写收入标题。");
  const counterparty = input.counterparty.trim() || title;
  if (!input.categoryId.trim()) throw new Error("请选择收入分类。");
  const amountCents = parseYuanToCents(input.amountYuan, { allowNegative: false, allowZero: false });
  const currency = input.currency.trim().toUpperCase();
  if (!/^[A-Z]{3}$/.test(currency)) throw new Error("币种需为三个大写字母，例如 CNY。");

  const payload: Record<string, unknown> = {
    title,
    counterparty_name: counterparty,
    income_type: input.incomeType || "real_income",
    category_id: input.categoryId,
    destination_account_id: input.destinationAccountId?.trim() || null,
    channel_account_id: input.channelAccountId?.trim() || null,
    amount_cents: amountCents,
    currency,
  };
  if (input.receivedOn?.trim()) payload.received_on = input.receivedOn.trim();
  if (input.note?.trim()) payload.note = input.note.trim();
  if (currency !== input.baseCurrency) {
    payload.base_amount_cents = parseYuanToCents(input.baseAmountYuan ?? "", {
      allowNegative: false,
      allowZero: false,
    });
  }
  return payload;
}

export interface QuickTransferInput {
  readonly fromAccountId: string;
  readonly toAccountId: string;
  readonly transferType: QuickTransferType;
  readonly amountYuan: string;
  readonly currency: string;
  readonly baseCurrency: string;
  readonly baseAmountYuan?: string;
  readonly transferredOn?: string;
  readonly note?: string;
}

export function buildQuickTransferPayload(input: QuickTransferInput): Record<string, unknown> {
  if (!input.fromAccountId || !input.toAccountId) throw new Error("请选择转出和转入资金账户。");
  if (input.fromAccountId === input.toAccountId) throw new Error("转出账户与转入账户不能相同。");
  const amountCents = parseYuanToCents(input.amountYuan, { allowNegative: false, allowZero: false });
  const currency = input.currency.trim().toUpperCase();
  const payload: Record<string, unknown> = {
    from_account_id: input.fromAccountId,
    to_account_id: input.toAccountId,
    transfer_type: input.transferType,
    currency,
    amount_cents: amountCents,
  };
  if (input.transferredOn?.trim()) payload.transferred_on = input.transferredOn.trim();
  if (input.note?.trim()) payload.note = input.note.trim();
  if (currency !== input.baseCurrency) {
    payload.base_amount_cents = parseYuanToCents(input.baseAmountYuan ?? "", {
      allowNegative: false,
      allowZero: false,
    });
  }
  return payload;
}

export interface QuickRefundInput {
  readonly orderItemId?: string;
  readonly counterparty?: string;
  readonly amountYuan: string;
  readonly currency: string;
  readonly baseCurrency: string;
  readonly baseAmountYuan?: string;
  readonly destinationAccountId?: string;
  readonly channelAccountId?: string;
  readonly refundedOn?: string;
  readonly note?: string;
}

export function buildQuickRefundPayload(input: QuickRefundInput): Record<string, unknown> {
  const amountCents = parseYuanToCents(input.amountYuan, { allowNegative: false, allowZero: false });
  const currency = input.currency.trim().toUpperCase();
  if (!/^[A-Z]{3}$/.test(currency)) throw new Error("币种需为三个大写字母，例如 CNY。");

  const payload: Record<string, unknown> = {
    amount_cents: amountCents,
    currency,
  };
  if (input.orderItemId?.trim()) {
    payload.order_item_id = input.orderItemId.trim();
  } else if (input.counterparty?.trim()) {
    payload.counterparty_name = input.counterparty.trim();
  }
  if (input.destinationAccountId?.trim()) payload.destination_account_id = input.destinationAccountId.trim();
  if (input.channelAccountId?.trim()) payload.channel_account_id = input.channelAccountId.trim();
  if (input.refundedOn?.trim()) payload.refunded_on = input.refundedOn.trim();
  if (input.note?.trim()) payload.note = input.note.trim();
  if (currency !== input.baseCurrency) {
    payload.base_amount_cents = parseYuanToCents(input.baseAmountYuan ?? "", {
      allowNegative: false,
      allowZero: false,
    });
  }
  return payload;
}

export function formatBankCardTitle(a: {
  funding_subtype: "credit_card" | "debit_card";
  name?: string;
  currency: string;
  is_archived?: boolean;
}): string {
  const kind = a.funding_subtype === "credit_card" ? "信用卡" : "储蓄卡";
  const label = a.name?.trim() || "未命名银行卡";
  return `${kind} · ${label}（${a.currency}）${a.is_archived ? " · 已归档" : ""}`;
}

export function formatMonthlyTotals(r: {
  base_currency: string;
  total_net_expense_base_cents: number;
  total_income_base_cents: number;
}): string {
  return `净支出 ${formatMoney(r.total_net_expense_base_cents, r.base_currency)} · 收入 ${formatMoney(r.total_income_base_cents, r.base_currency)}`;
}

export interface RowBadgeInput {
  reconcile_status: "reconciled" | "needs_review";
  accounting_type: "daily_expense" | "asset_purchase" | "consumable_purchase" | "reimbursable_advance";
  is_estimated: boolean;
  refunds: readonly unknown[];
  detail_status?: "detailed" | "summary_only" | undefined;
  promo_unsplit?: boolean | undefined;
  payment: { order_count: number };
}

const ACCOUNTING_SHORT_LABEL = {
  daily_expense: "日常消费",
  consumable_purchase: "消耗品",
  reimbursable_advance: "可报销垫付",
  asset_purchase: "固定资产",
} as const;

export function selectHighSignalRowBadges(item: RowBadgeInput): Array<{ text: string; className: string }> {
  const out: Array<{ text: string; className: string }> = [];
  if (item.reconcile_status === "needs_review") {
    out.push({ text: "待核对", className: "badge badge-warn" });
  }
  if (item.accounting_type !== "daily_expense") {
    out.push({
      text: ACCOUNTING_SHORT_LABEL[item.accounting_type],
      className: item.accounting_type === "asset_purchase" ? "badge badge-asset" : "badge badge-info",
    });
  }
  if (item.refunds.length > 0) {
    out.push({ text: `已退 ${item.refunds.length} 笔`, className: "badge badge-info" });
  } else if (item.is_estimated) {
    out.push({ text: "估算", className: "badge badge-warn" });
  } else if (item.detail_status === "summary_only") {
    out.push({ text: "占位摘要", className: "badge badge-warn" });
  } else if (item.promo_unsplit) {
    out.push({ text: "优惠未拆", className: "badge badge-warn" });
  } else if (item.payment.order_count > 1) {
    out.push({ text: "合并支付", className: "badge badge-info" });
  }
  return out.slice(0, 3);
}

export interface SavedImportMappingProfile {
  readonly space_id: string;
  readonly source_platform: string;
  readonly source_account_id: string;
  readonly mapping: Record<string, unknown>;
  readonly updated_at: string;
}

export interface PersistedWalletMapping {
  readonly kind: "wallet";
  readonly channel_account_id?: string;
  readonly accounts?: Record<string, string>;
  readonly beneficiaries?: Record<string, string>;
}

export function pickLatestProfile(
  profiles: readonly SavedImportMappingProfile[],
  platform: string,
): SavedImportMappingProfile | undefined {
  return [...profiles]
    .filter((p) => p.source_platform === platform)
    .sort((a, b) => (a.updated_at < b.updated_at ? 1 : a.updated_at > b.updated_at ? -1 : 0))[0];
}

export function extractWalletSavedMapping(profile: SavedImportMappingProfile): PersistedWalletMapping {
  const m = profile.mapping;
  const accounts =
    m.accounts && typeof m.accounts === "object" && !Array.isArray(m.accounts)
      ? (m.accounts as Record<string, string>)
      : m.account_map && typeof m.account_map === "object" && !Array.isArray(m.account_map)
        ? (m.account_map as Record<string, string>)
        : undefined;
  const beneficiaries =
    m.beneficiaries && typeof m.beneficiaries === "object" && !Array.isArray(m.beneficiaries)
      ? (m.beneficiaries as Record<string, string>)
      : undefined;
  const channel = typeof m.channel_account_id === "string" ? m.channel_account_id : undefined;
  return {
    kind: "wallet",
    ...(channel ? { channel_account_id: channel } : {}),
    ...(accounts ? { accounts } : {}),
    ...(beneficiaries ? { beneficiaries } : {}),
  };
}
