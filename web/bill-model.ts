import type { AccountItem, BeneficiaryItem } from "./dictionaries";

export const SETTLEMENT_ROLE_LABELS = {
  self: "本人",
  family_card: "亲属卡",
  proxy_pay: "代付",
};

export const DETAIL_STATUS_LABELS = { detailed: "完整明细", summary_only: "占位摘要" };

export const INCOME_TYPE_LABELS = {
  real_income: "经常性收入",
  investment_income: "理财收益",
  shared_recovery: "AA及代付回款",
  asset_sale_proceeds: "闲置变现",
};

export const PAYMENT_LEG_LABELS = {
  funding_account: "资金账户",
  channel_promo: "渠道优惠",
  bank_promo: "银行立减",
  prepaid_benefit: "预付权益",
  third_party_covered: "第三方代付",
};

export interface PaymentLeg {
  leg_type: keyof typeof PAYMENT_LEG_LABELS;
  funding_account_id: string | null;
  amount_cents: number;
  base_amount_cents: number | null;
  label: string | null;
}

export interface IncomeItem {
  id: string;
  title: string;
  counterparty_name: string;
  income_type: keyof typeof INCOME_TYPE_LABELS;
  category_id: string;
  category_name: string;
  parent_category_name: string | null;
  destination_account_id: string | null;
  beneficiary_id: string | null;
  received_on: string;
  currency: string;
  amount_cents: number;
  base_amount_cents: number;
  reconcile_status: "reconciled" | "needs_review";
  reconcile_note: string | null;
  note: string | null;
  version: number;
}

export interface OrphanRefund {
  id: string;
  match_status: "candidate" | "unmatched";
  reconcile_status: "reconciled" | "needs_review";
  refunded_on: string;
  counterparty_name: string | null;
  external_refund_no: string | null;
  original_external_order_no: string | null;
  candidate_order_item_id: string | null;
  candidate_title: string | null;
  candidate_merchant_name: string | null;
  candidate_currency: string | null;
  candidate_allocated_order_cents: number | null;
  destination_account_id: string | null;
  channel_account_id: string | null;
  currency: string;
  amount_cents: number;
  base_amount_cents: number;
  version: number;
}

export type LedgerApi = <T>(path: string, method?: string, body?: object, idempotencyKey?: string) => Promise<T>;

export function labelOptions(labels: Record<string, string>) {
  return Object.entries(labels).map(([value, label]) => ({ value, label }));
}

export function activeAccountOptions(accounts: AccountItem[], kind: AccountItem["account_kind"]) {
  return accounts.filter((account) => !account.is_archived && account.account_kind === kind)
    .map((account) => ({ value: account.id, label: `${account.name}（${account.currency}）` }));
}

export function beneficiaryOptions(beneficiaries: BeneficiaryItem[], includeArchived = false) {
  return beneficiaries.filter((entry) => includeArchived || !entry.is_archived)
    .map((entry) => ({ value: entry.id, label: entry.name + (entry.is_archived ? "（已归档）" : "") }));
}

export function refundStatusLabel(refund: OrphanRefund) {
  if (refund.match_status === "candidate") return "候选退款";
  return refund.reconcile_status === "needs_review" ? "未匹配退款" : "已确认跨期孤儿退款";
}

/** Preserve a key on retry while the submitted payload stays the same. */
export function idempotencyKeyForSubmission() {
  let previous: { payload: string; key: string } | undefined;
  return (body: object) => {
    const payload = JSON.stringify(body);
    if (previous?.payload !== payload) previous = { payload, key: crypto.randomUUID() };
    return previous.key;
  };
}
