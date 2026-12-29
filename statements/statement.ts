import { normalizeWalletAccounts } from "../src/mapping-keys.ts";
import { excelWallTime, isClosedStatus } from "./transaction-fields.ts";
import { archive } from "./archive.ts";
import { ImportError, readStatementWithMeta, type Platform, type RecordLine } from "./formats.ts";
import { sha } from "./hash.ts";

const transfers = ["credit_repayment", "withdrawal", "top_up", "investment_purchase", "investment_redeem", "bank_transfer"] as const;
type Transfer = typeof transfers[number];
type Direction = "expense" | "income" | "refund" | "transfer" | "neutral";
export type Mapping = {
  source_account_id?: string;
  channel_account_id?: string;
  accounts?: Record<string, string>;
  beneficiaries?: Record<string, string>;
  decisions?: Record<string, Exclude<Direction, "transfer">>;
  routes?: { kind?: string; type: Transfer; method: string; from: string; to: string; trade?: string }[];
};
type Leg = { leg_type: "funding_account"; funding_account_id: string; amount_cents: number };
export type Row = {
  source_row_key: string;
  direction: Direction;
  amount_cents: number;
  occurred_at: string;
  raw_payload: Record<string, string>;
  currency: "CNY";
  payment_legs?: Leg[];
  needs_review?: boolean;
  review_reason?: string;
  [key: string]: unknown;
};

function validId(value: unknown) {
  return typeof value === "string" && value.length > 0 && value.length <= 256 && value === value.trim();
}
export function mapping(input: unknown): Mapping {
  if (!input || typeof input !== "object" || Array.isArray(input)) throw new ImportError("账户映射格式错误");
  const data = normalizeWalletAccounts(input as Record<string, unknown>) as Mapping;
  const dictionary = (x: unknown) =>
    x === undefined || (x && typeof x === "object" && !Array.isArray(x) && Object.values(x).every(validId));
  if (
    Object.keys(data).some(
      (key) => !["source_account_id", "accounts", "beneficiaries", "channel_account_id", "routes", "decisions"].includes(key),
    ) ||
    (data.source_account_id !== undefined && !validId(data.source_account_id)) ||
    (data.channel_account_id !== undefined && !validId(data.channel_account_id)) ||
    !dictionary(data.decisions) ||
    Object.values(data.decisions ?? {}).some((x) => !["expense", "income", "refund", "neutral"].includes(x)) ||
    !dictionary(data.accounts) ||
    !dictionary(data.beneficiaries) ||
    (data.routes !== undefined &&
      (!Array.isArray(data.routes) ||
        data.routes.some(
          (route) =>
            !route ||
            Object.keys(route).some((key) => !["kind", "type", "method", "from", "to", "trade"].includes(key)) ||
            (route.kind !== undefined && !validId(route.kind)) ||
            !transfers.includes(route.type) ||
            typeof route.method !== "string" ||
            !validId(route.from) ||
            !validId(route.to) ||
            route.from === route.to ||
            (route.trade !== undefined && !validId(route.trade)),
        )))
  ) {
    throw new ImportError("账户映射格式错误");
  }
  return data;
}

function cents(text: string) {
  const parts = /^[¥￥]?(\d+|\d{1,3}(?:,\d{3})+)(?:\.(\d{1,2}))?$/.exec(text.trim());
  if (!parts) throw new ImportError("金额格式错误");
  const value = Number(parts[1]!.replaceAll(",", "") + (parts[2] ?? "").padEnd(2, "0"));
  if (!Number.isSafeInteger(value)) throw new ImportError("金额越界");
  return value;
}

function timestamp(text: string, platform: Platform) {
  if (platform === "wechat") text = excelWallTime(text) ?? text;
  const local = text.replace(" ", "T");
  if (
    !/^\d{4}-\d\d-\d\dT\d\d:\d\d:\d\d$/.test(local) ||
    !Number.isFinite(Date.parse(local + "Z")) ||
    new Date(local + "Z").toISOString().slice(0, 19) !== local
  ) {
    throw new ImportError("交易时间无效");
  }
  return local + "+08:00";
}

function transferType(kind: string, title: string, status: string): Transfer | undefined {
  if (/信用卡还款|还信用卡/.test(kind) || (status === "还款成功" && /信用卡/.test(title))) return "credit_repayment";
  if (/零钱提现|余额提现/.test(kind) || (kind === "账户存取" && title.includes("提现"))) return "withdrawal";
  if (/零钱充值|余额充值/.test(kind) || (kind === "账户存取" && title.includes("充值"))) return "top_up";
  if (/理财|零钱通|余额宝|基金/.test(kind)) {
    const buy = /买入|申购|购买|转入/.test(kind + title);
    const sell = /卖出|赎回|转出|取出/.test(kind + title);
    if (buy !== sell) return buy ? "investment_purchase" : "investment_redeem";
  }
}

function classify(kind: string, title: string, status: string, flow: string, amount: number) {
  if (
    isClosedStatus(status) || /^(芝麻免押下单|解冻|解冻成功|冻结成功)$/.test(status) ||
    /^(芝麻免押下单|冻结|解冻)$/.test(kind)
  ) {
    return "neutral";
  }
  if (/失败|处理中|待付款|待确认|待收款/.test(status)) return;
  if (flow !== "支出" && (/退款/.test(kind) || status === "退款成功" || /已退还|已退回/.test(status))) {
    return amount ? "refund" : "neutral";
  }
  if (/退款/.test(kind) || (flow === "支出" && status === "退款成功")) return;
  if (/理财|零钱通|余额宝|基金/.test(kind)) {
    if (
      /收益|利息|分红/.test(title + kind) &&
      !/买入|卖出|申购|赎回|转入|转出/.test(title + kind) &&
      flow !== "支出" &&
      amount
    ) {
      return "investment_income";
    }
    return;
  }
  if (/账户存取|还款/.test(kind + status) || !status || status === "/") return;
  if (flow === "支出") return "expense";
  if (flow === "收入" && amount) return "income";
}

function lookup(dict: Mapping["accounts"], key: string) {
  return key && dict && Object.hasOwn(dict, key) ? dict[key] : undefined;
}

function funding(row: Row, method: string, config: Mapping) {
  if (!row.amount_cents) return;
  const parts = method.split(/[&＆+＋\n]/).map((part) => part.trim());
  const account = (key: string) => lookup(config.accounts, key);
  if (parts.length === 1 && !/[¥￥]/.test(method)) {
    row.funding_account_id = account(method);
    if (!row.funding_account_id) return "missing_account";
    return;
  }
  const legs: Leg[] = [];
  const sources = parts.filter((part) => account(part) || !/立减|红包|优惠|券/.test(part) || /[¥￥]/.test(part));
  if (sources.length < parts.length) row.promo_unsplit = true;
  if (sources.length === 1 && account(sources[0]!)) {
    row.funding_account_id = account(sources[0]!);
    return;
  }
  for (const part of sources) {
    const match = /^(.+?)\s*[¥￥]((?:\d+|\d{1,3}(?:,\d{3})+)(?:\.\d{1,2})?)$/.exec(part);
    if (!match) return "unsplit_payment";
    const id = account(match[1]!.trim());
    const value = cents(match[2]!);
    if (!id || !value || legs.some((leg) => leg.funding_account_id === id)) return "unsplit_payment";
    legs.push({ leg_type: "funding_account", funding_account_id: id, amount_cents: value });
  }
  if (legs.length > 50 || legs.reduce((sum, leg) => sum + BigInt(leg.amount_cents), 0n) !== BigInt(row.amount_cents)) {
    return "unsplit_payment";
  }
  row.payment_legs = legs;
}

function normalize(platform: Platform, { fields }: RecordLine, config: Mapping) {
  const wx = platform === "wechat";
  const get = (key: string) => fields[key]?.trim() ?? "";
  const clean = (value: string) => (value && value !== "/" ? value : undefined);
  const trade = clean(get(wx ? "交易单号" : "交易订单号"));
  const merchant = clean(get(wx ? "商户单号" : "商家订单号"));
  const status = get(wx ? "当前状态" : "交易状态");
  const kind = get(wx ? "交易类型" : "交易分类");
  const title = get(wx ? "商品" : "商品说明");
  const flow = get("收/支");
  const method = clean(get(wx ? "支付方式" : "收/付款方式")) ?? "";
  const amount = cents(get(wx ? "金额(元)" : "金额"));
  const time = timestamp(get("交易时间"), platform);
  const updated = clean(get("交易更新时间"));

  if ([trade, merchant, get("交易对方"), status].some((value) => value && value.length > 256)) {
    throw new ImportError("匹配字段超出接口长度限制");
  }

  // L-07: Compute stable row fingerprint before classification so rows without trade_no can be resolved or ignored.
  const rowKey = sha(JSON.stringify([platform, trade ?? Object.entries(fields).sort()]));
  const baseRow = {
    source_row_key: rowKey,
    amount_cents: amount,
    occurred_at: time,
    currency: "CNY" as const,
    external_trade_no: trade,
    merchant_order_no: merchant,
    counterparty_name: clean(get("交易对方")),
    raw_status: clean(status),
    title: clean(title)?.slice(0, 200),
    raw_payload: fields,
    channel_account_id: config.channel_account_id,
    source_account_id: config.source_account_id,
    ...(updated ? { source_updated_at: timestamp(updated, platform) } : {}),
  };

  const inferred = classify(kind, title, status, flow, amount);
  const decisionKey =
    (trade && config.decisions && Object.hasOwn(config.decisions, trade) ? trade : undefined) ??
    (config.decisions && Object.hasOwn(config.decisions, rowKey) ? rowKey : undefined);
  const decision = decisionKey ? config.decisions![decisionKey] : undefined;
  const classified = inferred ?? decision;
  const transfer = transferType(kind, title, status);
  const routes =
    config.routes?.filter(
      (r) =>
        r.method === method &&
        (!r.kind || r.kind === kind) &&
        (r.trade ? r.trade === trade || r.trade === rowKey : transfer === r.type),
    ) ?? [];
  const explicit = routes.filter((r) => r.trade);
  const matches = explicit.length ? explicit : routes;
  const internal = classified !== "neutral" && classified !== "refund" && (transfer || explicit.length);

  // L-07: Boundary rows emit a draftable `needs_review` row instead of hard-blocking the whole statement.
  const heldRow = (reason: string): { row: Row; reason: string; held: true } => ({
    held: true,
    reason,
    row: { ...baseRow, direction: "neutral", needs_review: true, review_reason: reason },
  });

  if (internal && (!amount || matches.length !== 1 || /失败|处理中|待付款/.test(status))) {
    return heldRow("transfer_mapping");
  }
  if ((explicit.length > 0 || (transfer && decision !== "neutral")) && decision) {
    return heldRow("conflicting_rules");
  }
  if (!internal && (!classified || (!amount && (classified === "income" || classified === "refund")))) {
    return heldRow("unknown_direction");
  }

  const direction = internal ? "transfer" : classified === "investment_income" ? "income" : classified!;
  const row: Row = { ...baseRow, direction };
  if (direction === "transfer") {
    const route = matches[0]!;
    row.transfer_type = route.type;
    row.from_account_id = route.from;
    row.to_account_id = route.to;
  }
  if (direction === "refund" || direction === "income") {
    if (direction === "refund") {
      row.external_refund_no = trade;
      row.original_external_order_no = !wx && trade && /_\d+$/.test(trade) ? trade.replace(/_\d+$/, "") : merchant;
    } else {
      row.income_type =
        classified === "investment_income"
          ? classified
          : /AA收款|代付回款/.test(kind + title)
            ? "shared_recovery"
            : "real_income";
    }
    row.destination_account_id = lookup(config.accounts, method);
    if (!row.destination_account_id) return { row, reason: "missing_destination", held: false };
  }
  if (direction === "expense") {
    if (/亲属卡|亲情卡|代付/.test(kind + title + method)) {
      row.settlement_role = /亲属卡|亲情卡/.test(kind + title + method) ? "family_card" : "proxy_pay";
      row.detail_status = "summary_only";
      row.beneficiary_id = lookup(config.beneficiaries, get("交易对方"));
    }
    return { row, reason: funding(row, method, config), held: false };
  }
  return { row, held: false };
}

export async function prepare(platform: Platform, input: Uint8Array, config: Mapping = {}, password?: string) {
  const { records, truncatedFooterLines } = await readStatementWithMeta(platform, input, password);
  return mapRecords(platform, input, records, config, truncatedFooterLines);
}

export function mapRecords(
  platform: Platform,
  input: Uint8Array,
  records: RecordLine[],
  config: Mapping,
  truncatedFooterLines = 0,
) {
  const rows: Row[] = [];
  const review: { line: number; reason: string; held: boolean }[] = [];
  const details = [];
  const errors: { line: number; reason: string }[] = [];
  let first = "";
  let last = "";
  const seen = new Map<string, string>();
  for (const record of records) {
    let normalized;
    try {
      normalized = normalize(platform, record, config);
    } catch (e) {
      if (!(e instanceof ImportError)) throw e;
      errors.push({ line: record.line, reason: e.message });
      continue;
    }
    const { row, reason, held } = normalized;
    const day = row.occurred_at.slice(0, 10);
    if (!first || day < first) first = day;
    if (day > last) last = day;
    details.push({ line: record.line, reason, held, row });
    if (reason) review.push({ line: record.line, reason, held });
    const previous = seen.get(row.source_row_key);
    const raw = JSON.stringify(row.raw_payload);
    if (previous && previous !== raw) throw new ImportError("交易单号重复且原文冲突");
    if (previous && !row.external_trade_no) throw new ImportError("缺少交易单号且原文重复");
    seen.set(row.source_row_key, raw);
    rows.push(row);
  }
  return {
    platform,
    records,
    truncated_footer_lines: truncatedFooterLines,
    extension: platform === "wechat" ? ".xlsx" : ".csv",
    original: input,
    hash: sha(input),
    mappingHash: sha(JSON.stringify(config)),
    rows,
    review,
    errors,
    error_count: errors.length,
    period: { first, last },
    channel: config.channel_account_id,
    source: config.source_account_id,
    details,
  };
}

export async function prepareFile(
  name: string,
  input: Uint8Array,
  config: Mapping,
  passwords: { zip?: string | undefined; xlsx?: string | undefined },
) {
  const extension = /\.zip$/i.test(name) ? ".zip" : undefined;
  let bytes = input;
  if (extension) {
    try {
      const entries = archive(input, "outer", passwords.zip);
      name = Object.keys(entries)[0]!;
      bytes = entries[name]!;
    } catch (error) {
      if (error instanceof ImportError) throw error;
      throw new ImportError("ZIP 格式或密码错误");
    }
  }
  if (!/\.(csv|xlsx)$/i.test(name)) throw new ImportError("请选择一份微信 XLSX、支付宝 CSV 或单文件 ZIP");
  const format = /\.xlsx$/i.test(name) ? "xlsx" : "csv";
  const { platform, records, truncatedFooterLines } = await readStatementWithMeta(format, bytes, passwords.xlsx);
  const bill = mapRecords(platform, input, records, config, truncatedFooterLines);
  return { ...bill, extension: extension ?? "." + format };
}
