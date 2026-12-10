import { AuthError } from "../auth/identity";

export const CATEGORY_DIRECTIONS = ["expense", "income"] as const;
export const SETTLEMENT_ROLES = ["self", "family_card", "proxy_pay"] as const;
export const DETAIL_STATUSES = ["detailed", "summary_only"] as const;

export async function hasBillModel(db: D1Database): Promise<boolean> {
  return (await db.prepare("SELECT 1 FROM sqlite_master WHERE type = 'table' AND name = 'payment_legs'").first()) !== null;
}

export function readEnum<T extends string>(value: unknown, options: readonly T[], field: string): T {
  const match = options.find((option) => value === option);
  if (match === undefined) throw new AuthError(400, `invalid_${field}`);
  return match;
}

export function readText(value: unknown, field: string, maxLength = 128): string {
  if (typeof value !== "string" || !value.trim() || value.trim().length > maxLength) {
    throw new AuthError(400, `invalid_${field}`);
  }
  return value.trim();
}

export function optionalText(value: unknown, field: string, maxLength = 128): string | null {
  return value === undefined || value === null ? null : readText(value, field, maxLength);
}

export function assertKeys(input: Record<string, unknown>, allowed: readonly string[]): void {
  if (Object.keys(input).some((key) => !allowed.includes(key))) throw new AuthError(400, "invalid_arguments");
}

export async function checkBillReferences(
  db: D1Database,
  spaceId: string,
  refs: {
    direction?: "expense" | "income";
    categoryId?: string | null;
    beneficiaryId?: string | null;
    channelId?: string | null;
    fundingId?: string | null;
    itemId?: string | null;
  },
): Promise<void> {
  const checks = [
    [refs.categoryId, "categories", "direction", refs.direction, "invalid_category_id"],
    [refs.beneficiaryId, "beneficiaries", null, null, "invalid_beneficiary_id"],
    [refs.channelId, "accounts", "account_kind", "payment_channel", "invalid_channel_account_id"],
    [refs.fundingId, "accounts", "account_kind", "funding_account", "invalid_funding_account_id"],
    [refs.itemId, "order_items", null, null, "invalid_order_item_id"],
  ] as const;
  await Promise.all(checks.map(async ([id, table, column, expected, error]) => {
    if (!id) return;
    const stmt = db.prepare(`SELECT 1 FROM ${table} WHERE space_id = ? AND id = ?${column ? ` AND ${column} = ?` : ""}`);
    if (!await stmt.bind(spaceId, id, ...(column ? [expected] : [])).first()) throw new AuthError(400, error);
  }));
}
