import { CATEGORY_DIRECTIONS, hasBillModel, readEnum } from "./bill-model";
import { AuthError, guardedBatch } from "../auth/identity";
import { spaceWriteGuard, type SpaceRole } from "../auth/spaces";
import { isValidCalendarDate, type ClockPort, type UtcTimestamp } from "../platform/clock";
import { batchGuardStatement } from "../platform/d1";
import { ensureDefaultCategoriesForSpace } from "./default-categories";
import type { IdempotencyCredentialNamespace } from "./idempotency";

export const ACCOUNT_KINDS = ["payment_channel", "funding_account"] as const;
export type AccountKind = (typeof ACCOUNT_KINDS)[number];

export const FUNDING_SUBTYPES = [
  "debit_card",
  "credit_card",
  "cash",
  "stored_value",
  "investment",
  "other",
] as const;
export type FundingSubtype = (typeof FUNDING_SUBTYPES)[number];

export interface ActorContext {
  readonly db: D1Database;
  readonly clock: ClockPort;
  readonly userId: string;
  readonly credentialNamespace: IdempotencyCredentialNamespace;
  credentialGuard(): D1PreparedStatement;
}

export interface ActiveSpace {
  readonly id: string;
  readonly kind: "personal" | "household";
  readonly name: string;
  readonly base_currency: string;
  readonly base_currency_locked: boolean;
  readonly timezone: string;
  readonly role: SpaceRole;
}

export interface AccountRecord {
  readonly id: string;
  readonly space_id: string;
  readonly name: string;
  readonly account_kind: AccountKind;
  readonly funding_subtype: FundingSubtype | null;
  readonly currency: string;
  readonly billing_day: number | null;
  readonly due_day: number | null;
  readonly balance_snapshot_cents: number | null;
  readonly balance_snapshot_at: UtcTimestamp | null;
  readonly is_archived: boolean;
  readonly created_at: UtcTimestamp;
  readonly updated_at: UtcTimestamp;
}

export type CategoryDirection = (typeof CATEGORY_DIRECTIONS)[number];

export interface CategoryRecord {
  direction: CategoryDirection;
  readonly id: string;
  readonly space_id: string;
  readonly level: 1 | 2;
  readonly parent_id: string | null;
  readonly name: string;
  readonly sort_order: number;
  readonly is_archived: boolean;
  readonly created_at: UtcTimestamp;
  readonly updated_at: UtcTimestamp;
}

export interface CategoryTreeNode extends CategoryRecord {
  readonly children: CategoryRecord[];
}

interface ActiveSpaceRow {
  id: string;
  kind: "personal" | "household";
  name: string;
  base_currency: string;
  base_currency_locked: number;
  timezone: string;
  role: SpaceRole;
}

interface AccountRow {
  id: string;
  space_id: string;
  name: string;
  account_kind: AccountKind;
  funding_subtype: FundingSubtype | null;
  currency: string;
  billing_day: number | null;
  due_day: number | null;
  balance_snapshot_cents: number | null;
  balance_snapshot_at: string | null;
  is_archived: number;
  created_at: string;
  updated_at: string;
}

interface CategoryRow {
  direction: CategoryDirection;
  id: string;
  space_id: string;
  level: 1 | 2;
  parent_id: string | null;
  name: string;
  sort_order: number;
  is_archived: number;
  created_at: string;
  updated_at: string;
}

const CURRENCY_RE = /^[A-Z]{3}$/;
const ISO_UTC_MS_RE = /^\d{4}-\d\d-\d\dT\d\d:\d\d:\d\d\.\d{3}Z$/;

function errorMessageOf(error: unknown): string {
  if (error instanceof Error) {
    return error.cause instanceof Error ? `${error.message} | ${error.cause.message}` : error.message;
  }
  return String(error);
}

function hasOwn(obj: Record<string, unknown>, key: string): boolean {
  return Object.prototype.hasOwnProperty.call(obj, key);
}

function parseName(value: unknown, errorCode: string): string {
  if (typeof value !== "string") throw new AuthError(400, errorCode);
  const trimmed = value.trim();
  if (!trimmed || trimmed.length > 120) throw new AuthError(400, errorCode);
  return trimmed;
}

export function parseCurrency(value: unknown, fallback?: string): string {
  if (value === undefined || value === null || value === "") {
    if (fallback !== undefined) return fallback;
    throw new AuthError(400, "invalid_currency");
  }
  if (typeof value !== "string" || !CURRENCY_RE.test(value)) {
    throw new AuthError(400, "invalid_currency");
  }
  return value;
}

function parseAccountKind(value: unknown): AccountKind {
  if (value !== "payment_channel" && value !== "funding_account") {
    throw new AuthError(400, "invalid_account_kind");
  }
  return value;
}

function parseFundingSubtype(value: unknown): FundingSubtype {
  if (typeof value !== "string" || !(FUNDING_SUBTYPES as readonly string[]).includes(value)) {
    throw new AuthError(400, "invalid_funding_subtype");
  }
  return value as FundingSubtype;
}

function parseDayOfMonth(value: unknown, errorCode: string): number | null {
  if (value === undefined || value === null) return null;
  if (typeof value !== "number" || !Number.isSafeInteger(value) || value < 1 || value > 31) {
    throw new AuthError(400, errorCode);
  }
  return value;
}

function parseBalanceSnapshotCents(value: unknown): number | null {
  if (value === undefined || value === null) return null;
  if (
    typeof value !== "number" ||
    !Number.isSafeInteger(value) ||
    value < -Number.MAX_SAFE_INTEGER ||
    value > Number.MAX_SAFE_INTEGER
  ) {
    throw new AuthError(400, "invalid_balance_snapshot");
  }
  return value;
}

function parseOptionalUtcTimestamp(value: unknown, errorCode: string): UtcTimestamp | null {
  if (value === undefined || value === null) return null;
  if (
    typeof value !== "string" ||
    !ISO_UTC_MS_RE.test(value) ||
    !isValidCalendarDate(value.slice(0, 10)) ||
    !Number.isFinite(Date.parse(value)) ||
    new Date(value).toISOString() !== value
  ) {
    throw new AuthError(400, errorCode);
  }
  return value;
}

function parseSortOrder(value: unknown, fallback = 0): number {
  if (value === undefined || value === null) return fallback;
  if (
    typeof value !== "number" ||
    !Number.isSafeInteger(value) ||
    value < -1_000_000 ||
    value > 1_000_000
  ) {
    throw new AuthError(400, "invalid_sort_order");
  }
  return value;
}

function parseBoolean(value: unknown, errorCode: string): boolean {
  if (typeof value !== "boolean") throw new AuthError(400, errorCode);
  return value;
}

function toAccountRecord(row: AccountRow): AccountRecord {
  return {
    id: row.id,
    space_id: row.space_id,
    name: row.name,
    account_kind: row.account_kind,
    funding_subtype: row.funding_subtype,
    currency: row.currency,
    billing_day: row.billing_day,
    due_day: row.due_day,
    balance_snapshot_cents: row.balance_snapshot_cents,
    balance_snapshot_at: row.balance_snapshot_at,
    is_archived: row.is_archived === 1,
    created_at: row.created_at,
    updated_at: row.updated_at,
  };
}

function toCategoryRecord(row: CategoryRow): CategoryRecord {
  return {
    direction: row.direction,
    id: row.id,
    space_id: row.space_id,
    level: row.level,
    parent_id: row.parent_id,
    name: row.name,
    sort_order: row.sort_order,
    is_archived: row.is_archived === 1,
    created_at: row.created_at,
    updated_at: row.updated_at,
  };
}

export function buildCategoryTree(categories: readonly CategoryRecord[]): CategoryTreeNode[] {
  const childrenByParent = new Map<string, CategoryRecord[]>();
  const roots: CategoryRecord[] = [];
  for (const cat of categories) {
    if (cat.level === 1) {
      roots.push(cat);
    } else if (cat.parent_id !== null) {
      const list = childrenByParent.get(cat.parent_id) ?? [];
      list.push(cat);
      childrenByParent.set(cat.parent_id, list);
    }
  }
  return roots.map((root) => ({
    ...root,
    children: childrenByParent.get(root.id) ?? [],
  }));
}

/**
 * Resolves the target Space (explicit `requestedSpaceId` or the User's current default Space)
 * and verifies real-time active Space status + active Membership in `space_members`.
 */
export async function resolveActiveSpace(
  db: D1Database,
  userId: string,
  requestedSpaceId?: unknown,
): Promise<ActiveSpace> {
  let targetSpaceId: string | null;

  if (requestedSpaceId !== undefined && requestedSpaceId !== null) {
    if (typeof requestedSpaceId !== "string" || !requestedSpaceId.trim() || requestedSpaceId.length > 128) {
      throw new AuthError(400, "invalid_space_id");
    }
    targetSpaceId = requestedSpaceId.trim();
  } else {
    const userRow = await db
      .prepare("SELECT default_space_id FROM users WHERE id = ?")
      .bind(userId)
      .first<{ default_space_id: string | null }>();
    targetSpaceId = userRow?.default_space_id ?? null;
  }

  if (!targetSpaceId) {
    throw new AuthError(403, "space_access_required");
  }

  const row = await db
    .prepare(
      `SELECT s.id, s.kind, s.name, s.base_currency, s.base_currency_locked, s.timezone, sm.role
       FROM spaces s
       JOIN space_members sm ON sm.space_id = s.id
       WHERE s.id = ? AND sm.user_id = ? AND s.status = 'active'`,
    )
    .bind(targetSpaceId, userId)
    .first<ActiveSpaceRow>();

  if (!row) {
    throw new AuthError(403, "space_access_required");
  }

  return {
    id: row.id,
    kind: row.kind,
    name: row.name,
    base_currency: row.base_currency,
    base_currency_locked: row.base_currency_locked === 1,
    timezone: row.timezone,
    role: row.role,
  };
}

export async function listAccounts(
  ctx: ActorContext,
  requestedSpaceId?: unknown,
  options: { accountKind?: AccountKind; includeArchived?: boolean } = {},
): Promise<{ space: ActiveSpace; accounts: AccountRecord[] }> {
  const space = await resolveActiveSpace(ctx.db, ctx.userId, requestedSpaceId);
  const includeArchived = options.includeArchived ?? true;
  const accountKind = options.accountKind ?? null;

  const { results } = await ctx.db
    .prepare(
      `SELECT id, space_id, name, account_kind, funding_subtype, currency,
              billing_day, due_day, balance_snapshot_cents, balance_snapshot_at,
              is_archived, created_at, updated_at
       FROM accounts
       WHERE space_id = ?
         AND (? IS NULL OR account_kind = ?)
         AND (? = 1 OR is_archived = 0)
       ORDER BY account_kind ASC, is_archived ASC, name ASC, id ASC`,
    )
    .bind(space.id, accountKind, accountKind, Number(includeArchived))
    .all<AccountRow>();

  return {
    space,
    accounts: results.map(toAccountRecord),
  };
}

export async function createAccount(
  ctx: ActorContext,
  requestedSpaceId: unknown,
  input: Record<string, unknown>,
): Promise<{ space: ActiveSpace; account: AccountRecord }> {
  const space = await resolveActiveSpace(ctx.db, ctx.userId, requestedSpaceId);
  const name = parseName(input.name, "invalid_account_name");
  const accountKind = parseAccountKind(input.account_kind);
  const currency = parseCurrency(input.currency, space.base_currency);

  let fundingSubtype: FundingSubtype | null = null;
  let billingDay: number | null = null;
  let dueDay: number | null = null;
  let balanceSnapshotCents: number | null = null;
  let balanceSnapshotAt: UtcTimestamp | null = null;

  if (accountKind === "payment_channel") {
    if (input.funding_subtype !== undefined && input.funding_subtype !== null) {
      throw new AuthError(400, "invalid_funding_subtype");
    }
    if (
      (input.billing_day !== undefined && input.billing_day !== null) ||
      (input.due_day !== undefined && input.due_day !== null)
    ) {
      throw new AuthError(400, "invalid_billing_schedule");
    }
    if (
      (input.balance_snapshot_cents !== undefined && input.balance_snapshot_cents !== null) ||
      (input.balance_snapshot_at !== undefined && input.balance_snapshot_at !== null)
    ) {
      throw new AuthError(400, "invalid_balance_snapshot");
    }
  } else {
    fundingSubtype = parseFundingSubtype(input.funding_subtype);
    billingDay = parseDayOfMonth(input.billing_day, "invalid_billing_schedule");
    dueDay = parseDayOfMonth(input.due_day, "invalid_billing_schedule");
    if (fundingSubtype !== "credit_card" && (billingDay !== null || dueDay !== null)) {
      throw new AuthError(400, "invalid_billing_schedule");
    }
    balanceSnapshotCents = parseBalanceSnapshotCents(input.balance_snapshot_cents);
    const requestedAt = parseOptionalUtcTimestamp(input.balance_snapshot_at, "invalid_balance_snapshot");
    if (balanceSnapshotCents !== null) {
      balanceSnapshotAt = requestedAt ?? ctx.clock.nowIso();
    } else if (requestedAt !== null) {
      throw new AuthError(400, "invalid_balance_snapshot");
    }
  }

  const id = crypto.randomUUID();
  const nowIso = ctx.clock.nowIso();

  try {
    await guardedBatch(
      ctx.db,
      [
        ctx.credentialGuard(),
        spaceWriteGuard(ctx.db, space.id, ctx.userId),
        ctx.db
          .prepare(
            `INSERT INTO accounts (
               id, space_id, name, account_kind, funding_subtype, currency,
               billing_day, due_day, balance_snapshot_cents, balance_snapshot_at,
               is_archived, created_at, updated_at
             ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, 0, ?, ?)`,
          )
          .bind(
            id,
            space.id,
            name,
            accountKind,
            fundingSubtype,
            currency,
            billingDay,
            dueDay,
            balanceSnapshotCents,
            balanceSnapshotAt,
            nowIso,
            nowIso,
          ),
      ],
      new AuthError(409, "space_access_changed"),
    );
  } catch (error) {
    if (errorMessageOf(error).includes("UNIQUE constraint failed")) {
      throw new AuthError(409, "account_name_exists");
    }
    throw error;
  }

  return {
    space,
    account: {
      id,
      space_id: space.id,
      name,
      account_kind: accountKind,
      funding_subtype: fundingSubtype,
      currency,
      billing_day: billingDay,
      due_day: dueDay,
      balance_snapshot_cents: balanceSnapshotCents,
      balance_snapshot_at: balanceSnapshotAt,
      is_archived: false,
      created_at: nowIso,
      updated_at: nowIso,
    },
  };
}

export async function updateAccount(
  ctx: ActorContext,
  requestedSpaceId: unknown,
  accountId: string,
  input: Record<string, unknown>,
): Promise<{ space: ActiveSpace; account: AccountRecord }> {
  const space = await resolveActiveSpace(ctx.db, ctx.userId, requestedSpaceId);
  if (!accountId.trim()) throw new AuthError(400, "invalid_account_id");

  const existing = await ctx.db
    .prepare(
      `SELECT id, space_id, name, account_kind, funding_subtype, currency,
              billing_day, due_day, balance_snapshot_cents, balance_snapshot_at,
              is_archived, created_at, updated_at
       FROM accounts
       WHERE id = ? AND space_id = ?`,
    )
    .bind(accountId, space.id)
    .first<AccountRow>();

  if (!existing) throw new AuthError(404, "account_not_found");

  if (hasOwn(input, "account_kind") && input.account_kind !== undefined && input.account_kind !== existing.account_kind) {
    throw new AuthError(400, "invalid_account_kind");
  }

  const mutableKeys = [
    "name",
    "funding_subtype",
    "currency",
    "billing_day",
    "due_day",
    "balance_snapshot_cents",
    "balance_snapshot_at",
    "is_archived",
  ] as const;
  if (!mutableKeys.some((key) => hasOwn(input, key) && input[key] !== undefined)) {
    throw new AuthError(400, "missing_account_updates");
  }

  const nextName =
    hasOwn(input, "name") && input.name !== undefined
      ? parseName(input.name, "invalid_account_name")
      : existing.name;
  const nextCurrency =
    hasOwn(input, "currency") && input.currency !== undefined
      ? parseCurrency(input.currency)
      : existing.currency;
  const nextArchived =
    hasOwn(input, "is_archived") && input.is_archived !== undefined
      ? parseBoolean(input.is_archived, "invalid_archive_flag")
      : existing.is_archived === 1;

  let nextSubtype: FundingSubtype | null = existing.funding_subtype;
  let nextBillingDay: number | null = existing.billing_day;
  let nextDueDay: number | null = existing.due_day;
  let nextBalanceCents: number | null = existing.balance_snapshot_cents;
  let nextBalanceAt: UtcTimestamp | null = existing.balance_snapshot_at;

  const nowIso = ctx.clock.nowIso();

  if (existing.account_kind === "payment_channel") {
    if (hasOwn(input, "funding_subtype") && input.funding_subtype !== null && input.funding_subtype !== undefined) {
      throw new AuthError(400, "invalid_funding_subtype");
    }
    if (
      (hasOwn(input, "billing_day") && input.billing_day !== null && input.billing_day !== undefined) ||
      (hasOwn(input, "due_day") && input.due_day !== null && input.due_day !== undefined)
    ) {
      throw new AuthError(400, "invalid_billing_schedule");
    }
    if (
      (hasOwn(input, "balance_snapshot_cents") &&
        input.balance_snapshot_cents !== null &&
        input.balance_snapshot_cents !== undefined) ||
      (hasOwn(input, "balance_snapshot_at") &&
        input.balance_snapshot_at !== null &&
        input.balance_snapshot_at !== undefined)
    ) {
      throw new AuthError(400, "invalid_balance_snapshot");
    }
  } else {
    if (hasOwn(input, "funding_subtype") && input.funding_subtype !== undefined) {
      nextSubtype = parseFundingSubtype(input.funding_subtype);
    }
    if (hasOwn(input, "billing_day") && input.billing_day !== undefined) {
      nextBillingDay = parseDayOfMonth(input.billing_day, "invalid_billing_schedule");
    }
    if (hasOwn(input, "due_day") && input.due_day !== undefined) {
      nextDueDay = parseDayOfMonth(input.due_day, "invalid_billing_schedule");
    }
    if (nextSubtype !== "credit_card") {
      if (
        (hasOwn(input, "billing_day") && nextBillingDay !== null) ||
        (hasOwn(input, "due_day") && nextDueDay !== null)
      ) {
        throw new AuthError(400, "invalid_billing_schedule");
      }
      // Changing subtype away from credit_card clears credit-card-only schedule fields.
      nextBillingDay = null;
      nextDueDay = null;
    }

    const centsProvided = hasOwn(input, "balance_snapshot_cents") && input.balance_snapshot_cents !== undefined;
    const atProvided = hasOwn(input, "balance_snapshot_at") && input.balance_snapshot_at !== undefined;
    if (centsProvided) {
      nextBalanceCents = parseBalanceSnapshotCents(input.balance_snapshot_cents);
      if (nextBalanceCents === null) {
        if (atProvided && input.balance_snapshot_at !== null) {
          throw new AuthError(400, "invalid_balance_snapshot");
        }
        nextBalanceAt = null;
      } else {
        const parsedAt = atProvided
          ? parseOptionalUtcTimestamp(input.balance_snapshot_at, "invalid_balance_snapshot")
          : null;
        nextBalanceAt = parsedAt ?? nowIso;
      }
    } else if (atProvided) {
      const parsedAt = parseOptionalUtcTimestamp(input.balance_snapshot_at, "invalid_balance_snapshot");
      if (parsedAt === null || nextBalanceCents === null) {
        throw new AuthError(400, "invalid_balance_snapshot");
      }
      nextBalanceAt = parsedAt;
    }
  }

  try {
    const batchResults = await guardedBatch(
      ctx.db,
      [
        ctx.credentialGuard(),
        spaceWriteGuard(ctx.db, space.id, ctx.userId),
        batchGuardStatement(
          ctx.db,
          "EXISTS (SELECT 1 FROM accounts WHERE id = ? AND space_id = ?)",
          [accountId, space.id],
        ),
        ctx.db
          .prepare(
            `UPDATE accounts
             SET name = ?, funding_subtype = ?, currency = ?,
                 billing_day = ?, due_day = ?,
                 balance_snapshot_cents = ?, balance_snapshot_at = ?,
                 is_archived = ?, updated_at = ?
             WHERE id = ? AND space_id = ?`,
          )
          .bind(
            nextName,
            nextSubtype,
            nextCurrency,
            nextBillingDay,
            nextDueDay,
            nextBalanceCents,
            nextBalanceAt,
            Number(nextArchived),
            nowIso,
            accountId,
            space.id,
          ),
        ctx.db
          .prepare(
            `SELECT id, space_id, name, account_kind, funding_subtype, currency,
                    billing_day, due_day, balance_snapshot_cents, balance_snapshot_at,
                    is_archived, created_at, updated_at
             FROM accounts
             WHERE id = ? AND space_id = ?`,
          )
          .bind(accountId, space.id),
      ],
      new AuthError(409, "space_access_changed"),
    );

    const updatedRow = batchResults[4]?.results[0] as AccountRow | undefined;
    if (!updatedRow) throw new AuthError(404, "account_not_found");
    return { space, account: toAccountRecord(updatedRow) };
  } catch (error) {
    if (errorMessageOf(error).includes("UNIQUE constraint failed")) {
      throw new AuthError(409, "account_name_exists");
    }
    throw error;
  }
}

export async function deleteAccount(
  ctx: ActorContext,
  requestedSpaceId: unknown,
  accountId: string,
): Promise<{ space: ActiveSpace }> {
  const space = await resolveActiveSpace(ctx.db, ctx.userId, requestedSpaceId);
  if (!accountId.trim()) throw new AuthError(400, "invalid_account_id");

  const existing = await ctx.db
    .prepare("SELECT id FROM accounts WHERE id = ? AND space_id = ?")
    .bind(accountId, space.id)
    .first<{ id: string }>();
  if (!existing) throw new AuthError(404, "account_not_found");

  try {
    await guardedBatch(
      ctx.db,
      [
        ctx.credentialGuard(),
        spaceWriteGuard(ctx.db, space.id, ctx.userId),
        batchGuardStatement(
          ctx.db,
          "EXISTS (SELECT 1 FROM accounts WHERE id = ? AND space_id = ?)",
          [accountId, space.id],
        ),
        ctx.db.prepare("DELETE FROM accounts WHERE id = ? AND space_id = ?").bind(accountId, space.id),
      ],
      new AuthError(409, "space_access_changed"),
    );
  } catch (error) {
    if (errorMessageOf(error).includes("FOREIGN KEY constraint failed")) {
      throw new AuthError(409, "account_in_use");
    }
    throw error;
  }

  return { space };
}

export async function listCategories(
  ctx: ActorContext,
  requestedSpaceId?: unknown,
  options: { includeArchived?: boolean; direction?: unknown } = {},
): Promise<{ space: ActiveSpace; categories: CategoryRecord[]; tree: CategoryTreeNode[] }> {
  const space = await resolveActiveSpace(ctx.db, ctx.userId, requestedSpaceId);
  const includeArchived = options.includeArchived ?? true;
  const direction = readEnum(options.direction ?? "expense", CATEGORY_DIRECTIONS, "direction");
  const m1 = await hasBillModel(ctx.db);
  if (!m1 && direction === "income") return { space, categories: [], tree: [] };

  const { results } = await ctx.db
    .prepare(
      `SELECT id, space_id, ${m1 ? "direction" : "'expense' AS direction"}, level, parent_id, name, sort_order, is_archived, created_at, updated_at
       FROM categories
       WHERE space_id = ? AND (? = 1 OR is_archived = 0)${m1 ? " AND direction = ?" : ""}
       ORDER BY level ASC, sort_order ASC, name ASC, id ASC`,
    )
    .bind(space.id, Number(includeArchived), ...(m1 ? [direction] : []))
    .all<CategoryRow>();

  const categories = results.map(toCategoryRecord);
  return {
    space,
    categories,
    tree: buildCategoryTree(categories),
  };
}

export async function createCategory(
  ctx: ActorContext,
  requestedSpaceId: unknown,
  input: Record<string, unknown>,
): Promise<{ space: ActiveSpace; category: CategoryRecord }> {
  const space = await resolveActiveSpace(ctx.db, ctx.userId, requestedSpaceId);
  const m1 = await hasBillModel(ctx.db);
  const direction = readEnum(input.direction === undefined ? "expense" : input.direction, CATEGORY_DIRECTIONS, "direction");
  if (!m1 && direction === "income") throw new AuthError(400, "invalid_direction");
  const directionColumn = m1 ? ", direction" : "";
  const directionFilter = m1 ? " AND direction = ?" : "";
  const directionValues = m1 ? [direction] : [];
  const name = parseName(input.name, "invalid_category_name");
  const sortOrder = parseSortOrder(input.sort_order, 0);
  const upsert = input.upsert === undefined ? false : parseBoolean(input.upsert, "invalid_arguments");

  const rawParentId =
    input.parent_id === undefined || input.parent_id === null || input.parent_id === ""
      ? null
      : typeof input.parent_id === "string"
        ? input.parent_id.trim()
        : null;
  if (
    input.parent_id !== undefined &&
    input.parent_id !== null &&
    input.parent_id !== "" &&
    (typeof input.parent_id !== "string" || !rawParentId)
  ) {
    throw new AuthError(400, "invalid_category_parent");
  }

  let level: 1 | 2;
  if (input.level === undefined || input.level === null) {
    level = rawParentId === null ? 1 : 2;
  } else if (input.level === 1 || input.level === 2) {
    level = input.level;
  } else {
    throw new AuthError(400, "invalid_category_level");
  }

  if (level === 1 && rawParentId !== null) {
    throw new AuthError(400, "invalid_category_parent");
  }
  if (level === 2 && rawParentId === null) {
    throw new AuthError(400, "invalid_category_parent");
  }

  if (level === 2 && rawParentId !== null) {
    const parent = await ctx.db
      .prepare(`SELECT id, level FROM categories WHERE id = ? AND space_id = ?${directionFilter}`)
      .bind(rawParentId, space.id, ...directionValues)
      .first<{ id: string; level: number }>();
    if (!parent) {
      throw new AuthError(400, "invalid_category_parent");
    }
    if (parent.level !== 1) {
      throw new AuthError(400, "category_max_depth_exceeded");
    }
  }

  const id = crypto.randomUUID();
  const nowIso = ctx.clock.nowIso();

  const conflict = m1
    ? "DO NOTHING"
    : "DO UPDATE SET sort_order = excluded.sort_order, is_archived = 0, updated_at = excluded.updated_at";
  const insertSql = `INSERT INTO categories (
    id, space_id, level, parent_id, parent_level, name, sort_order, is_archived, created_at, updated_at${directionColumn}
  ) VALUES (?, ?, ?, ?, 1, ?, ?, 0, ?, ?${m1 ? ", ?" : ""})
  ${upsert ? `ON CONFLICT(space_id${directionColumn}, COALESCE(parent_id, ''), name) ${conflict}` : ""}`;

  try {
    const batchResults = await guardedBatch(
      ctx.db,
      [
        ctx.credentialGuard(),
        spaceWriteGuard(ctx.db, space.id, ctx.userId),
        ctx.db
          .prepare(insertSql)
          .bind(id, space.id, level, rawParentId, name, sortOrder, nowIso, nowIso, ...directionValues),
        ctx.db
          .prepare(
            `SELECT id, space_id, ${m1 ? "direction" : "'expense' AS direction"}, level, parent_id, name, sort_order, is_archived, created_at, updated_at
             FROM categories
             WHERE space_id = ? AND COALESCE(parent_id, '') = COALESCE(?, '') AND name = ?${directionFilter}`,
          )
          .bind(space.id, rawParentId, name, ...directionValues),
      ],
      new AuthError(409, "space_access_changed"),
    );

    const row = batchResults[3]?.results[0] as CategoryRow | undefined;
    if (!row) throw new AuthError(409, "space_access_changed");
    return { space, category: toCategoryRecord(row) };
  } catch (error) {
    const msg = errorMessageOf(error);
    if (msg.includes("UNIQUE constraint failed")) {
      throw new AuthError(409, "category_name_exists");
    }
    if (msg.includes("FOREIGN KEY constraint failed")) {
      throw new AuthError(400, "invalid_category_parent");
    }
    throw error;
  }
}

export async function updateCategory(
  ctx: ActorContext,
  requestedSpaceId: unknown,
  categoryId: string,
  input: Record<string, unknown>,
): Promise<{ space: ActiveSpace; category: CategoryRecord }> {
  const space = await resolveActiveSpace(ctx.db, ctx.userId, requestedSpaceId);
  const m1 = await hasBillModel(ctx.db);
  if (!categoryId.trim()) throw new AuthError(400, "invalid_category_id");

  const existing = await ctx.db
    .prepare(
      `SELECT id, space_id, ${m1 ? "direction" : "'expense' AS direction"}, level, parent_id, name, sort_order, is_archived, created_at, updated_at
       FROM categories
       WHERE id = ? AND space_id = ?`,
    )
    .bind(categoryId, space.id)
    .first<CategoryRow>();

  if (!existing) throw new AuthError(404, "category_not_found");

  if (input.direction !== undefined && readEnum(input.direction, CATEGORY_DIRECTIONS, "direction") !== existing.direction) {
    throw new AuthError(400, "invalid_direction");
  }
  if (hasOwn(input, "level") && input.level !== undefined && input.level !== existing.level) {
    throw new AuthError(400, "invalid_category_level");
  }

  const mutableKeys = ["name", "sort_order", "parent_id", "is_archived"] as const;
  if (!mutableKeys.some((key) => hasOwn(input, key) && input[key] !== undefined)) {
    throw new AuthError(400, "missing_category_updates");
  }

  const nextName =
    hasOwn(input, "name") && input.name !== undefined
      ? parseName(input.name, "invalid_category_name")
      : existing.name;
  const nextSortOrder =
    hasOwn(input, "sort_order") && input.sort_order !== undefined
      ? parseSortOrder(input.sort_order, existing.sort_order)
      : existing.sort_order;
  const nextArchived =
    hasOwn(input, "is_archived") && input.is_archived !== undefined
      ? parseBoolean(input.is_archived, "invalid_archive_flag")
      : existing.is_archived === 1;

  let nextParentId: string | null = existing.parent_id;
  if (hasOwn(input, "parent_id") && input.parent_id !== undefined) {
    if (existing.level === 1) {
      if (input.parent_id !== null && input.parent_id !== "") {
        throw new AuthError(400, "invalid_category_parent");
      }
      nextParentId = null;
    } else {
      if (typeof input.parent_id !== "string" || !input.parent_id.trim()) {
        throw new AuthError(400, "invalid_category_parent");
      }
      nextParentId = input.parent_id.trim();
      if (nextParentId === existing.id) {
        throw new AuthError(400, "invalid_category_parent");
      }
      const parent = await ctx.db
        .prepare(`SELECT id, level FROM categories WHERE id = ? AND space_id = ?${m1 ? " AND direction = ?" : ""}`)
        .bind(nextParentId, space.id, ...(m1 ? [existing.direction] : []))
        .first<{ id: string; level: number }>();
      if (!parent) throw new AuthError(400, "invalid_category_parent");
      if (parent.level !== 1) throw new AuthError(400, "category_max_depth_exceeded");
    }
  }

  const nowIso = ctx.clock.nowIso();

  try {
    const batchResults = await guardedBatch(
      ctx.db,
      [
        ctx.credentialGuard(),
        spaceWriteGuard(ctx.db, space.id, ctx.userId),
        batchGuardStatement(
          ctx.db,
          "EXISTS (SELECT 1 FROM categories WHERE id = ? AND space_id = ?)",
          [categoryId, space.id],
        ),
        ctx.db
          .prepare(
            `UPDATE categories
             SET name = ?, sort_order = ?, parent_id = ?, is_archived = ?, updated_at = ?
             WHERE id = ? AND space_id = ?`,
          )
          .bind(nextName, nextSortOrder, nextParentId, Number(nextArchived), nowIso, categoryId, space.id),
        ctx.db
          .prepare(
            `SELECT id, space_id, ${m1 ? "direction" : "'expense' AS direction"}, level, parent_id, name, sort_order, is_archived, created_at, updated_at
             FROM categories
             WHERE id = ? AND space_id = ?`,
          )
          .bind(categoryId, space.id),
      ],
      new AuthError(409, "space_access_changed"),
    );

    const updated = batchResults[4]?.results[0] as CategoryRow | undefined;
    if (!updated) throw new AuthError(404, "category_not_found");
    return { space, category: toCategoryRecord(updated) };
  } catch (error) {
    const msg = errorMessageOf(error);
    if (msg.includes("UNIQUE constraint failed")) {
      throw new AuthError(409, "category_name_exists");
    }
    if (msg.includes("FOREIGN KEY constraint failed")) {
      throw new AuthError(400, "invalid_category_parent");
    }
    throw error;
  }
}

export async function deleteCategory(
  ctx: ActorContext,
  requestedSpaceId: unknown,
  categoryId: string,
  requestedDirection?: unknown,
): Promise<{ space: ActiveSpace }> {
  const space = await resolveActiveSpace(ctx.db, ctx.userId, requestedSpaceId);
  if (!categoryId.trim()) throw new AuthError(400, "invalid_category_id");

  const direction = requestedDirection === undefined ? null : readEnum(requestedDirection, CATEGORY_DIRECTIONS, "direction");
  const m1 = direction !== null && await hasBillModel(ctx.db);
  if (!m1 && direction === "income") throw new AuthError(404, "category_not_found");
  const existing = await ctx.db
    .prepare(`SELECT id FROM categories WHERE id = ? AND space_id = ?${m1 ? " AND direction = ?" : ""}`)
    .bind(categoryId, space.id, ...(m1 ? [direction] : []))
    .first<{ id: string }>();
  if (!existing) throw new AuthError(404, "category_not_found");

  try {
    await guardedBatch(
      ctx.db,
      [
        ctx.credentialGuard(),
        spaceWriteGuard(ctx.db, space.id, ctx.userId),
        batchGuardStatement(
          ctx.db,
          "EXISTS (SELECT 1 FROM categories WHERE id = ? AND space_id = ?)",
          [categoryId, space.id],
        ),
        ctx.db.prepare("DELETE FROM categories WHERE id = ? AND space_id = ?").bind(categoryId, space.id),
      ],
      new AuthError(409, "space_access_changed"),
    );
  } catch (error) {
    if (errorMessageOf(error).includes("FOREIGN KEY constraint failed")) {
      throw new AuthError(409, "category_in_use");
    }
    throw error;
  }

  return { space };
}

export async function seedDefaultCategories(
  ctx: ActorContext,
  requestedSpaceId?: unknown,
): Promise<{
  space: ActiveSpace;
  seeded_count: number;
  categories: CategoryRecord[];
  tree: CategoryTreeNode[];
}> {
  const space = await resolveActiveSpace(ctx.db, ctx.userId, requestedSpaceId);
  const { insertedCount } = await ensureDefaultCategoriesForSpace(
    ctx.db,
    space.id,
    ctx.clock.nowIso(),
    [ctx.credentialGuard(), spaceWriteGuard(ctx.db, space.id, ctx.userId)],
  );
  const listed = await listCategories(ctx, space.id, { includeArchived: true });
  return {
    space,
    seeded_count: insertedCount,
    categories: listed.categories,
    tree: listed.tree,
  };
}
