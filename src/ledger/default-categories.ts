import type { UtcTimestamp } from "../platform/clock";
import { AuthError, guardedBatch } from "../auth/identity";

export interface DefaultCategoryGroup {
  readonly name: string;
  readonly sortOrder: number;
  readonly children: readonly { readonly name: string; readonly sortOrder: number }[];
}

export const DEFAULT_CATEGORY_TREE: readonly DefaultCategoryGroup[] = [
  {
    name: "餐饮",
    sortOrder: 10,
    children: [
      { name: "三餐", sortOrder: 10 },
      { name: "咖啡饮品", sortOrder: 20 },
      { name: "零食生鲜", sortOrder: 30 },
      { name: "外卖聚餐", sortOrder: 40 },
    ],
  },
  {
    name: "交通",
    sortOrder: 20,
    children: [
      { name: "通勤", sortOrder: 10 },
      { name: "打车", sortOrder: 20 },
      { name: "油费停车", sortOrder: 30 },
      { name: "城际出行", sortOrder: 40 },
    ],
  },
  {
    name: "购物",
    sortOrder: 30,
    children: [
      { name: "日用百货", sortOrder: 10 },
      { name: "服饰美妆", sortOrder: 20 },
      { name: "数码家电", sortOrder: 30 },
    ],
  },
  {
    name: "居家",
    sortOrder: 40,
    children: [
      { name: "房租物业", sortOrder: 10 },
      { name: "水电网", sortOrder: 20 },
      { name: "家居维修", sortOrder: 30 },
    ],
  },
  {
    name: "医疗健康",
    sortOrder: 50,
    children: [
      { name: "门诊药品", sortOrder: 10 },
      { name: "体检保健", sortOrder: 20 },
      { name: "运动健身", sortOrder: 30 },
    ],
  },
  {
    name: "文化娱乐",
    sortOrder: 60,
    children: [
      { name: "影音订阅", sortOrder: 10 },
      { name: "书籍课程", sortOrder: 20 },
      { name: "休闲旅游", sortOrder: 30 },
    ],
  },
  {
    name: "人情往来",
    sortOrder: 70,
    children: [
      { name: "礼品红包", sortOrder: 10 },
      { name: "孝敬家人", sortOrder: 20 },
    ],
  },
  {
    name: "差旅报销",
    sortOrder: 80,
    children: [
      { name: "差旅交通", sortOrder: 10 },
      { name: "差旅住宿", sortOrder: 20 },
      { name: "办公垫付", sortOrder: 30 },
    ],
  },
] as const;

export const DEFAULT_CATEGORY_COUNT = DEFAULT_CATEGORY_TREE.reduce(
  (sum, group) => sum + 1 + group.children.length,
  0,
);

// Keep each multi-row INSERT well below Cloudflare D1's 100 bound parameters limit (9 * 9 = 81).
const MAX_ROWS_PER_INSERT = 9;

interface CategorySeedRow {
  readonly id: string;
  readonly spaceId: string;
  readonly level: 1 | 2;
  readonly parentId: string | null;
  readonly name: string;
  readonly sortOrder: number;
  readonly nowIso: UtcTimestamp;
}

function buildInsertChunkStatements(db: D1Database, rows: readonly CategorySeedRow[]): D1PreparedStatement[] {
  const statements: D1PreparedStatement[] = [];
  for (let i = 0; i < rows.length; i += MAX_ROWS_PER_INSERT) {
    const chunk = rows.slice(i, i + MAX_ROWS_PER_INSERT);
    const placeholders = chunk.map(() => "(?, ?, ?, ?, 1, ?, ?, 0, ?, ?)").join(", ");
    const bindings: unknown[] = [];
    for (const row of chunk) {
      bindings.push(
        row.id,
        row.spaceId,
        row.level,
        row.parentId,
        row.name,
        row.sortOrder,
        row.nowIso,
        row.nowIso,
      );
    }
    statements.push(
      db
        .prepare(
          `INSERT INTO categories (
             id, space_id, level, parent_id, parent_level, name, sort_order, is_archived, created_at, updated_at
           ) VALUES ${placeholders}
           ON CONFLICT(space_id, COALESCE(parent_id, ''), name) DO NOTHING`,
        )
        .bind(...bindings),
    );
  }
  return statements;
}

/**
 * Checks whether the incremental T5 `categories` table exists in the current D1 schema.
 * Keeps cumulative T1..T2 / T1..T3 test prefixes fully runnable without referencing unmigrated tables.
 */
export async function hasCategoriesTable(db: D1Database): Promise<boolean> {
  const row = await db
    .prepare("SELECT 1 AS present FROM sqlite_master WHERE type = 'table' AND name = 'categories'")
    .first<{ present: number }>();
  return row?.present === 1;
}

/**
 * Builds atomic multi-row INSERT statements to initialize the default Chinese two-level
 * Category tree inside the same `db.batch()` that creates a new Space.
 */
export function buildDefaultCategorySeedStatements(
  db: D1Database,
  spaceId: string,
  nowIso: UtcTimestamp,
): D1PreparedStatement[] {
  const level1Rows: CategorySeedRow[] = [];
  const level2Rows: CategorySeedRow[] = [];

  for (const group of DEFAULT_CATEGORY_TREE) {
    const parentId = crypto.randomUUID();
    level1Rows.push({
      id: parentId,
      spaceId,
      level: 1,
      parentId: null,
      name: group.name,
      sortOrder: group.sortOrder,
      nowIso,
    });
    for (const child of group.children) {
      level2Rows.push({
        id: crypto.randomUUID(),
        spaceId,
        level: 2,
        parentId,
        name: child.name,
        sortOrder: child.sortOrder,
        nowIso,
      });
    }
  }

  return [
    ...buildInsertChunkStatements(db, level1Rows),
    ...buildInsertChunkStatements(db, level2Rows),
  ];
}

/**
 * Idempotently backfills missing default Chinese two-level Categories for an existing Space,
 * reusing already-present level-1 parent IDs so partial or pre-existing trees stay intact.
 */
export async function ensureDefaultCategoriesForSpace(
  db: D1Database,
  spaceId: string,
  nowIso: UtcTimestamp,
  guards: readonly D1PreparedStatement[] = [],
  guardFailure: AuthError = new AuthError(409, "space_access_changed"),
): Promise<{ insertedCount: number }> {
  const beforeRow = await db
    .prepare("SELECT count(*) AS count FROM categories WHERE space_id = ?")
    .bind(spaceId)
    .first<{ count: number }>();
  const beforeCount = beforeRow?.count ?? 0;

  const level1Rows: CategorySeedRow[] = DEFAULT_CATEGORY_TREE.map((group) => ({
    id: crypto.randomUUID(),
    spaceId,
    level: 1,
    parentId: null,
    name: group.name,
    sortOrder: group.sortOrder,
    nowIso,
  }));

  await guardedBatch(db, [...guards, ...buildInsertChunkStatements(db, level1Rows)], guardFailure);

  const existingParents = await db
    .prepare("SELECT id, name FROM categories WHERE space_id = ? AND level = 1")
    .bind(spaceId)
    .all<{ id: string; name: string }>();
  const parentIdByName = new Map(existingParents.results.map((row) => [row.name, row.id]));

  const level2Rows: CategorySeedRow[] = [];
  for (const group of DEFAULT_CATEGORY_TREE) {
    const parentId = parentIdByName.get(group.name);
    if (!parentId) continue;
    for (const child of group.children) {
      level2Rows.push({
        id: crypto.randomUUID(),
        spaceId,
        level: 2,
        parentId,
        name: child.name,
        sortOrder: child.sortOrder,
        nowIso,
      });
    }
  }

  if (level2Rows.length > 0) {
    await guardedBatch(db, [...guards, ...buildInsertChunkStatements(db, level2Rows)], guardFailure);
  }

  const afterRow = await db
    .prepare("SELECT count(*) AS count FROM categories WHERE space_id = ?")
    .bind(spaceId)
    .first<{ count: number }>();
  const afterCount = afterRow?.count ?? beforeCount;

  return { insertedCount: Math.max(0, afterCount - beforeCount) };
}
