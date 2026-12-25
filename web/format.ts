export const CURRENCY_SYMBOL: Readonly<Record<string, string>> = {
  CNY: "¥",
  USD: "$",
  EUR: "€",
  GBP: "£",
  HKD: "HK$",
  JPY: "JPY ",
};

const MAX_SAFE_BIGINT = BigInt(Number.MAX_SAFE_INTEGER);
const MIN_SAFE_BIGINT = BigInt(-Number.MAX_SAFE_INTEGER);
const dateTimeFormatter = new Intl.DateTimeFormat("zh-CN", { dateStyle: "medium", timeStyle: "short" });

export interface ParseYuanOptions {
  readonly allowNegative?: boolean;
  readonly allowZero?: boolean;
}

/**
 * Parses a decimal yuan string (e.g. "28.50", "-120.05", "1,234.5") into exact integer cents
 * using pure string + BigInt arithmetic (zero floating-point rounding error).
 */
export function parseOptionalYuanToCents(raw: string, allowNegative = false): number | null {
  const trimmed = raw.trim();
  if (!trimmed) return null;
  let cleaned = trimmed;
  if (trimmed.includes(",")) {
    if (!/^[+-]?\d{1,3}(?:,\d{3})+(?:\.\d{1,2})?$/.test(trimmed)) {
      throw new Error("请输入最多两位小数的有效金额（小数点请使用英文句点 .，例如 1,234.56）。");
    }
    cleaned = trimmed.replace(/,/g, "");
  }
  const match = /^([+-])?(\d+)(?:\.(\d{1,2}))?$/.exec(cleaned);
  if (!match) {
    throw new Error("请输入最多两位小数的有效金额（例如 28.50）。");
  }
  const negative = match[1] === "-";
  if (negative && !allowNegative) {
    throw new Error("金额不能为负数。");
  }
  const whole = BigInt(match[2]!);
  const frac = BigInt((match[3] ?? "").padEnd(2, "0"));
  const absCents = whole * 100n + frac;
  const signed = negative ? -absCents : absCents;
  if (signed < MIN_SAFE_BIGINT || signed > MAX_SAFE_BIGINT) {
    throw new Error("金额超出允许范围。");
  }
  return Number(signed);
}

export function parseYuanToCents(raw: string, options: ParseYuanOptions = {}): number {
  const { allowNegative = false, allowZero = true } = options;
  const parsed = parseOptionalYuanToCents(raw, allowNegative);
  if (parsed === null) {
    throw new Error("请输入金额。");
  }
  if (!allowZero && parsed === 0) {
    throw new Error("金额必须大于 0。");
  }
  return parsed;
}

/**
 * Formats integer cents to an exact decimal string for form inputs (e.g. 12050 -> "120.50").
 */
export function centsToYuanInput(cents: number | null | undefined): string {
  if (cents === null || cents === undefined) return "";
  if (!Number.isSafeInteger(cents)) return "";
  const big = BigInt(cents);
  const negative = big < 0n;
  const abs = negative ? -big : big;
  const whole = abs / 100n;
  const frac = String(abs % 100n).padStart(2, "0");
  return `${negative ? "-" : ""}${whole.toString()}.${frac}`;
}

/**
 * Formats integer cents for display with currency symbol and thousands separators (e.g. ¥1,200.50).
 */
export function formatMoney(cents: number, currency: string, signed = false): string {
  const big = BigInt(Math.trunc(cents));
  const negative = big < 0n;
  const abs = negative ? -big : big;
  const whole = (abs / 100n).toString().replace(/\B(?=(\d{3})+(?!\d))/g, ",");
  const frac = String(abs % 100n).padStart(2, "0");
  const prefix = CURRENCY_SYMBOL[currency] ?? `${currency} `;
  const sign = negative ? "-" : signed && big > 0n ? "+" : "";
  return `${sign}${prefix}${whole}.${frac}`;
}

export function formatShare(shareBps: number): string {
  const whole = Math.floor(shareBps / 100);
  const tenths = Math.floor((shareBps % 100) / 10);
  return `${whole}.${tenths}%`;
}

export function formatDateTime(iso: string): string {
  const parsed = new Date(iso);
  if (Number.isNaN(parsed.getTime())) return iso;
  return dateTimeFormatter.format(parsed);
}
