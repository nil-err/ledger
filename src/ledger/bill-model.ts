import { AuthError } from "../auth/identity";
import { batchGuardStatement } from "../platform/d1";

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
  mode: "existing" | "active" = "existing",
): Promise<D1PreparedStatement[]> {
  const active = mode === "active" ? " AND ref.is_archived = 0" : "";
  const itemSource = `order_items ref
    JOIN orders o ON o.space_id = ref.space_id AND o.id = ref.order_id
    JOIN payments p ON p.space_id = o.space_id AND p.id = o.payment_id`;
  const posted = ` AND ref.reconcile_status != 'draft_import'
    AND o.reconcile_status != 'draft_import' AND p.reconcile_status != 'draft_import'`;
  const checks = [
    [refs.categoryId, "categories ref", ` AND ref.direction = ?${active}`, [refs.direction], "invalid_category_id"],
    [refs.beneficiaryId, "beneficiaries ref", "", [], "invalid_beneficiary_id"],
    [refs.channelId, "accounts ref", ` AND ref.account_kind = 'payment_channel'${active}`, [], "invalid_channel_account_id"],
    [refs.fundingId, "accounts ref", ` AND ref.account_kind = 'funding_account'${active}`, [], "invalid_funding_account_id"],
    [refs.itemId, itemSource, posted, [], "invalid_order_item_id"],
  ] as const;
  const references = checks.flatMap(([id, source, condition, values, error]) => id ? [{
    sql: `SELECT 1 FROM ${source} WHERE ref.space_id = ? AND ref.id = ?${condition}`,
    bindings: [spaceId, id, ...values],
    error,
  }] : []);
  await Promise.all(references.map(async ({ sql, bindings, error }) => {
    if (!await db.prepare(sql).bind(...bindings).first()) throw new AuthError(400, error);
  }));
  if (mode !== "active" || references.length === 0) return [];

  // Reuse the preflight predicates so archive or import transitions cannot race the write.
  return [batchGuardStatement(db, references.map(({ sql }) => `EXISTS (${sql})`).join(" AND "),
    references.flatMap(({ bindings }) => bindings))];
}
