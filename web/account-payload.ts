export type AccountKind = "payment_channel" | "funding_account";
export type FundingSubtype = "debit_card" | "credit_card" | "cash" | "stored_value" | "other";

export interface AccountEditBaseline {
  readonly account_kind: AccountKind;
  readonly currency: string;
  readonly balance_snapshot_cents: number | null;
}

export interface AccountEditFormValues {
  readonly name: string;
  readonly currency?: string;
  readonly funding_subtype?: FundingSubtype;
  readonly billing_day?: string;
  readonly due_day?: string;
  readonly balance_snapshot?: string;
  readonly recalibrate_snapshot?: boolean;
}

export function parseDecimalToCents(raw: string, allowNegative: boolean): number | null {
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

export function centsToDecimalString(cents: number | null): string {
  if (cents === null) return "";
  const negative = cents < 0;
  const abs = Math.abs(cents);
  const whole = Math.floor(abs / 100);
  const frac = String(abs % 100).padStart(2, "0");
  return `${negative ? "-" : ""}${whole}.${frac}`;
}

export function parseOptionalDay(raw: string): number | null {
  const trimmed = raw.trim();
  if (!trimmed) return null;
  const num = Number(trimmed);
  if (!Number.isSafeInteger(num) || num < 1 || num > 31) {
    throw new Error("账单日 / 还款日须为 1–31 的整数。");
  }
  return num;
}

/**
 * Builds the PATCH request body for editing an Account.
 * Omits `balance_snapshot_cents` unless the user actually changed/cleared the snapshot
 * amount or explicitly opted to recalibrate the snapshot timestamp, preventing unrelated
 * edits (e.g. renaming an account) from overwriting `balance_snapshot_at`.
 */
export function buildAccountUpdatePayload(
  baseline: AccountEditBaseline,
  values: AccountEditFormValues,
): Record<string, unknown> {
  const payload: Record<string, unknown> = {
    name: values.name.trim(),
    currency: (values.currency ?? baseline.currency).trim().toUpperCase(),
  };

  if (baseline.account_kind === "funding_account") {
    const nextSubtype = values.funding_subtype ?? "other";
    payload.funding_subtype = nextSubtype;
    if (nextSubtype === "credit_card") {
      payload.billing_day = parseOptionalDay(values.billing_day ?? "");
      payload.due_day = parseOptionalDay(values.due_day ?? "");
    } else {
      payload.billing_day = null;
      payload.due_day = null;
    }

    const rawSnap = (values.balance_snapshot ?? "").trim();
    const nextSnapshotCents = rawSnap ? parseDecimalToCents(rawSnap, true) : null;
    const recalibrate = Boolean(values.recalibrate_snapshot);
    if (
      nextSnapshotCents !== baseline.balance_snapshot_cents ||
      (recalibrate && nextSnapshotCents !== null)
    ) {
      payload.balance_snapshot_cents = nextSnapshotCents;
    }
  }

  return payload;
}
