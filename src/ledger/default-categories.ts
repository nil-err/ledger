import { hasBillModel } from "./bill-model";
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

const INCOME_TREE = [
  ["工资薪酬", "工资", "奖金"],
  ["理财收益", "利息", "分红"],
  ["兼职副业", "劳务报酬", "经营收入"],
  ["人情红包", "红包", "礼金"],
  ["闲置变现", "二手出售"],
  ["AA/代付回款", "AA 回款", "代付回款"],
  ["其他收入", "其他"],
] as const;

export async function hasCategoriesTable(db: D1Database): Promise<boolean> {
  return (await db.prepare("SELECT 1 FROM sqlite_master WHERE type = 'table' AND name = 'categories'").first()) !== null;
}

/** Parent IDs are resolved inside the write batch, including when seeding over existing trees. */
export async function buildDefaultCategorySeedStatements(
  db: D1Database,
  spaceId: string,
  nowIso: UtcTimestamp,
): Promise<D1PreparedStatement[]> {
  const m1 = await hasBillModel(db);
  const statements: D1PreparedStatement[] = [];
  const addTree = (tree: readonly DefaultCategoryGroup[], direction: "expense" | "income") => {
    const directionColumn = m1 ? ", direction" : "";
    const parentDirection = m1 ? " AND p.direction = ?" : "";
    const bindRows = (rows: readonly { name: string; sort: number; parent: string | null }[], level: 1 | 2) => {
      for (let start = 0; start < rows.length; start += 20) {
        const chunk = rows.slice(start, start + 20);
        const parentId = level === 1 ? "NULL" : `(SELECT p.id FROM categories p
          WHERE p.space_id = ? AND p.level = 1 AND p.name = seeds.parent_name${parentDirection})`;
        statements.push(db.prepare(
          `WITH seeds(id, name, sort_order, parent_name) AS (VALUES ${chunk.map(() => "(?, ?, ?, ?)").join(", ")})
           INSERT INTO categories (id, space_id, level, parent_id, name, sort_order, created_at, updated_at${directionColumn})
           SELECT seeds.id, ?, ${level}, ${parentId}, seeds.name, seeds.sort_order, ?, ?${m1 ? ", ?" : ""}
           FROM seeds WHERE 1
           ON CONFLICT(space_id${directionColumn}, COALESCE(parent_id, ''), name) DO NOTHING`,
        ).bind(
          ...chunk.flatMap((row) => [crypto.randomUUID(), row.name, row.sort, row.parent]),
          spaceId, ...(level === 2 ? [spaceId, ...(m1 ? [direction] : [])] : []),
          nowIso, nowIso, ...(m1 ? [direction] : []),
        ));
      }
    };
    bindRows(tree.map((group) => ({ name: group.name, sort: group.sortOrder, parent: null })), 1);
    bindRows(tree.flatMap((group) => group.children.map((child) => ({
      name: child.name, sort: child.sortOrder, parent: group.name,
    }))), 2);
  };
  addTree(DEFAULT_CATEGORY_TREE, "expense");
  if (m1) {
    addTree(INCOME_TREE.map(([name, ...children], index) => ({
      name,
      sortOrder: (index + 1) * 10,
      children: children.map((child, childIndex) => ({ name: child, sortOrder: (childIndex + 1) * 10 })),
    })), "income");
  }
  return statements;
}

export async function ensureDefaultCategoriesForSpace(
  db: D1Database,
  spaceId: string,
  nowIso: UtcTimestamp,
  guards: readonly D1PreparedStatement[] = [],
  guardFailure: AuthError = new AuthError(409, "space_access_changed"),
): Promise<{ insertedCount: number }> {
  const statements = await buildDefaultCategorySeedStatements(db, spaceId, nowIso);
  const results = await guardedBatch(db, [...guards, ...statements], guardFailure);
  return { insertedCount: results.slice(guards.length).reduce((sum, row) => sum + row.meta.changes, 0) };
}
