import { AuthError } from "../auth/identity";
import type { LedgerDb } from "../platform/sqlite";

export const CATEGORY_DIRECTIONS = ["expense", "income"] as const;
export const SETTLEMENT_ROLES = ["self", "family_card", "proxy_pay"] as const;
export const DETAIL_STATUSES = ["detailed", "summary_only"] as const;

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

/**
 * Synchronously validates bill model foreign references (intended to run inside `db.tx()`).
 */
export function assertBillReferences(
  db: LedgerDb,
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
): void {
  const active = mode === "active" ? " AND ref.is_archived = 0" : "";
  if (refs.categoryId) {
    const ok = db.get(
      `SELECT 1 FROM categories ref WHERE ref.space_id = ? AND ref.id = ? AND ref.direction = ?${active}`,
      spaceId,
      refs.categoryId,
      refs.direction ?? "expense",
    );
    if (!ok) throw new AuthError(400, "invalid_category_id");
  }
  if (refs.beneficiaryId) {
    const ok = db.get(
      "SELECT 1 FROM beneficiaries ref WHERE ref.space_id = ? AND ref.id = ?",
      spaceId,
      refs.beneficiaryId,
    );
    if (!ok) throw new AuthError(400, "invalid_beneficiary_id");
  }
  if (refs.channelId) {
    const ok = db.get(
      `SELECT 1 FROM accounts ref WHERE ref.space_id = ? AND ref.id = ? AND ref.account_kind = 'payment_channel'${active}`,
      spaceId,
      refs.channelId,
    );
    if (!ok) throw new AuthError(400, "invalid_channel_account_id");
  }
  if (refs.fundingId) {
    const ok = db.get(
      `SELECT 1 FROM accounts ref WHERE ref.space_id = ? AND ref.id = ? AND ref.account_kind = 'funding_account'${active}`,
      spaceId,
      refs.fundingId,
    );
    if (!ok) throw new AuthError(400, "invalid_funding_account_id");
  }
  if (refs.itemId) {
    const ok = db.get(
      `SELECT 1 FROM order_items ref
       JOIN orders o ON o.space_id = ref.space_id AND o.id = ref.order_id
       JOIN payments p ON p.space_id = o.space_id AND p.id = o.payment_id
       WHERE ref.space_id = ? AND ref.id = ?
         AND ref.reconcile_status != 'draft_import'
         AND o.reconcile_status != 'draft_import'
         AND p.reconcile_status != 'draft_import'`,
      spaceId,
      refs.itemId,
    );
    if (!ok) throw new AuthError(400, "invalid_order_item_id");
  }
}
