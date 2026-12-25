import type { UtcTimestamp } from "../platform/clock";
import type { LedgerDb } from "../platform/sqlite";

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

const INCOME_TREE: readonly DefaultCategoryGroup[] = (
  [
    ["工资薪酬", "工资", "奖金"],
    ["理财收益", "利息", "分红"],
    ["兼职副业", "劳务报酬", "经营收入"],
    ["人情红包", "红包", "礼金"],
    ["闲置变现", "二手出售"],
    ["AA/代付回款", "AA 回款", "代付回款"],
    ["其他收入", "其他"],
  ] as const
).map(([name, ...children], index) => ({
  name,
  sortOrder: (index + 1) * 10,
  children: children.map((child, childIndex) => ({
    name: child,
    sortOrder: (childIndex + 1) * 10,
  })),
}));

/**
 * Idempotently seeds both default expense and income category trees inside the caller's
 * active SQLite transaction.
 */
export function seedDefaultCategoriesInTx(
  db: LedgerDb,
  spaceId: string,
  nowIso: UtcTimestamp,
): number {
  let inserted = 0;

  const insertTree = (tree: readonly DefaultCategoryGroup[], direction: "expense" | "income") => {
    for (const group of tree) {
      const parentRes = db.run(
        `INSERT INTO categories (id, space_id, direction, level, parent_id, name, sort_order, created_at, updated_at)
         VALUES (?, ?, ?, 1, NULL, ?, ?, ?, ?)
         ON CONFLICT(space_id, direction, COALESCE(parent_id, ''), name) DO NOTHING`,
        crypto.randomUUID(),
        spaceId,
        direction,
        group.name,
        group.sortOrder,
        nowIso,
        nowIso,
      );
      inserted += parentRes.changes;

      const parent = db.get<{ id: string }>(
        `SELECT id FROM categories WHERE space_id = ? AND direction = ? AND level = 1 AND name = ?`,
        spaceId,
        direction,
        group.name,
      );
      if (!parent) continue;

      for (const child of group.children) {
        const childRes = db.run(
          `INSERT INTO categories (id, space_id, direction, level, parent_id, name, sort_order, created_at, updated_at)
           VALUES (?, ?, ?, 2, ?, ?, ?, ?, ?)
           ON CONFLICT(space_id, direction, COALESCE(parent_id, ''), name) DO NOTHING`,
          crypto.randomUUID(),
          spaceId,
          direction,
          parent.id,
          child.name,
          child.sortOrder,
          nowIso,
          nowIso,
        );
        inserted += childRes.changes;
      }
    }
  };

  insertTree(DEFAULT_CATEGORY_TREE, "expense");
  insertTree(INCOME_TREE, "income");
  return inserted;
}
