import { expect, it } from "vitest";
import { createTestSeam } from "./helpers/seam";

async function setup() {
  const origin = "https://ledger.example.com";
  const app = await createTestSeam({
    envOverrides: { PUBLIC_ORIGIN: origin, BOOTSTRAP_SECRET: "synthetic-bootstrap-for-local-testing" } });
  async function request(path: string, headers: Record<string, string>, body?: object, status = 200) {
    const response = await app.fetch(path, { method: body ? "POST" : "GET",
      headers: { Origin: origin, "Sec-Fetch-Site": "same-origin", "Content-Type": "application/json", ...headers },
      body: JSON.stringify(body) });
    expect(response.status, await response.clone().text()).toBe(status);
    return response;
  }
  const start = await request("/api/auth/bootstrap", {}, { username: "demo-owner", password: "synthetic-password", invite_code: "synthetic-bootstrap-for-local-testing" });
  const Cookie = start.headers.getSetCookie().find((s) => s.includes("ledger_session="))!.split(";")[0]!;
  const { csrf_token, spaces } = await (await request("/api/web/me", { Cookie })).json<{
    csrf_token: string;
    spaces: Array<{ id: string; kind: string }>;
  }>();
  const defaultSpaceId = spaces.find((s) => s.kind === "personal")!.id;
  const session = { Cookie, "X-CSRF-Token": csrf_token };
  const { token } = await (await request("/api/tokens", session,
    { name: "demo", scopes: ["ledger:read", "ledger:write"] }, 201)).json<{ token: string }>();
  const pat = { Authorization: "Bearer " + token };
  const path = "/api/imports/batches";
  async function stage(rows: object[], space_id?: string, status = 200) {
    const targetSpace = space_id ?? defaultSpaceId;
    const { id } = await (await request(path, pat, { space_id, source_platform: "demo",
      source_layer: "payer_channel", filename: "synthetic.csv" }, 201)).json<{ id: string }>();
    const chunk = async (status = 200) =>
      (await request(path + "/" + id + "/chunks", pat, { space_id, chunk_index: 0, rows }, status)).json();
    const commit = async (batch_size = 50) =>
      (await request(`/api/spaces/${targetSpace}/import-batches/${id}/commit`, session, { batch_size })).json();
    return { id, result: await chunk(status), chunk, commit };
  }
  const household = async () => (await request("/api/spaces", session, { name: "示例家庭" }, 201)).json<{ id: string }>();
  const classifyItem = (order_item_id: string, options: object = {}) => request(`/api/spaces/${defaultSpaceId}/review-queue/resolve`,
    session, { action: "resolve_item", order_item_id, accounting_type: "asset_purchase", ...options });
  return { db: app.db, stage, household, classifyItem };
}

const pay = (key: string, extra: object = {}) => ({
  source_row_key: key, direction: "expense", amount_cents: 100, occurred_on: "2026-06-01",
  external_trade_no: key, merchant_order_no: key, counterparty_name: "示例商户", ...extra,
});
const refund = (key: string, original: string) => ({
  ...pay(key), direction: "refund", occurred_on: "2026-06-10", amount_cents: 25, original_external_order_no: original,
});

it.each([43, 44, 250])("resumes the original batch at a refund with a %i-byte key", async (length) => {
  const { db, stage } = await setup();
  const key = "A".repeat(length);
  const rows = [pay("purchase", { external_trade_no: key + "_12" }), refund("return", key + "_1")];
  const batch = await stage(rows);
  expect(await batch.commit(1)).toMatchObject({ status: "committing", processed_count: 1 });
  expect(await batch.chunk()).toMatchObject({ idempotent_replay: true });
  expect((await stage(rows, undefined, 409)).result).toMatchObject({ error: "source_event_in_progress" });
  expect(await batch.commit(1)).toMatchObject({ status: "committed", processed_count: 2 });
  expect((await stage(rows)).result).toMatchObject({ deduped_count: 2, row_count: 0 });
  expect(await batch.commit()).toMatchObject({ status: "committed", processed_count: 2 });
  expect(db.all("SELECT match_status, principal_base_cents, original_external_order_no FROM refunds"))
    .toEqual([{ match_status: "matched", principal_base_cents: 25, original_external_order_no: key }]);
});

it("treats pattern characters literally and keeps unrelated, ambiguous and unique candidates distinct", async () => {
  const { db, stage, household } = await setup();
  const key = "示例*?[AB]%_".repeat(8);
  const other = await household();
  await (await stage([pay("other", { merchant_order_no: key + "_3" })], other.id)).commit();
  const hint = { raw_status: "退款", counterparty_name: "候选商家" };
  await (await stage([
    pay("literal", { merchant_order_no: key + "_42" }),
    pay("old", { merchant_order_no: "prefixXYZ_1", occurred_on: "2025-01-01", raw_status: "退款" }),
    pay("ambiguous_1"),
    pay("ambiguous_2"),
    pay("unique", hint),
    pay("first", { ...hint, counterparty_name: "多候选" }),
    pay("second", { ...hint, counterparty_name: "多候选" }),
  ])).commit();
  const batch = await stage([
    refund("a", key + "_1"),
    refund("b", "prefix*"),
    { ...refund("c", "missing"), counterparty_name: "候选商家" },
    { ...refund("d", "missing"), counterparty_name: "多候选" },
    refund("e", "ambiguous"),
  ]);
  expect(db.value("SELECT json_extract(summary_json, '$.planned_refund_match_count') AS n FROM import_batches WHERE id = ?", "n", batch.id)).toBe(1);
  expect(await batch.commit()).toMatchObject({ status: "committed", processed_count: 5 });
  expect(db.all<{ match_status: string; reconcile_status: string; has_item: number; has_cand: number }>(
    `SELECT match_status, reconcile_status, order_item_id IS NOT NULL AS has_item,
            candidate_order_item_id IS NOT NULL AS has_cand FROM refunds ORDER BY external_refund_no`,
  )).toEqual([
    { match_status: "matched", reconcile_status: "reconciled", has_item: 1, has_cand: 0 },
    { match_status: "unmatched", reconcile_status: "needs_review", has_item: 0, has_cand: 0 },
    { match_status: "candidate", reconcile_status: "needs_review", has_item: 0, has_cand: 1 },
    { match_status: "unmatched", reconcile_status: "needs_review", has_item: 0, has_cand: 0 },
    { match_status: "unmatched", reconcile_status: "needs_review", has_item: 0, has_cand: 0 },
  ]);
});

it("rejects zero refunds and records parser-classified neutral rows without posting money", async () => {
  const { db, stage } = await setup();
  const zero = { ...refund("zero", "original"), amount_cents: 0 };
  await stage([zero], undefined, 400);
  await (await stage([{ ...zero, direction: "neutral" }])).commit();
  expect(db.all("SELECT direction, disposition FROM source_records")).toEqual([{ direction: "neutral", disposition: "ignored" }]);
  expect(db.value("SELECT COUNT(*) AS n FROM refunds", "n")).toBe(0);
});

it.each([
  ["demo_1２", "demo_3", "demo_4"],
  ["A＊B_1", "A*B_3", "A*B_4"],
])("leaves NFKC-equivalent orders %s and %s unfrozen", async (first, second, original) => {
  const { db, stage } = await setup();
  await (await stage([pay(first), pay(second)])).commit();
  const batch = await stage([{ ...refund("return", original), occurred_on: "2026-06-01" }]);
  const planned = db.value("SELECT json_extract(summary_json, '$.planned_refund_match_count') AS n FROM import_batches WHERE id = ?", "n", batch.id);
  expect(await batch.commit()).toMatchObject({ status: "committed", processed_count: 1 });
  expect.soft(planned).toBe(0);
  expect.soft(db.all("SELECT match_status, reconcile_status, order_item_id, candidate_order_item_id FROM refunds"))
    .toEqual([{ match_status: "unmatched", reconcile_status: "needs_review", order_item_id: null, candidate_order_item_id: null }]);
  expect(db.all("SELECT allocation_frozen FROM order_items ORDER BY allocation_frozen"))
    .toEqual([{ allocation_frozen: 0 }, { allocation_frozen: 0 }]);
});

it("matches a unique NFKC key without admitting stale non-ASCII refund hints", async () => {
  const { db, stage } = await setup();
  await (await stage([
    pay("purchase", { external_trade_no: "Ａ＊B_１" }),
    pay("old", { merchant_order_no: "过期订单", raw_status: "退款", occurred_on: "2025-01-01" }),
  ])).commit();
  const batch = await stage([refund("a", "A*B_2"), refund("b", "missing")]);
  expect(await batch.commit()).toMatchObject({ status: "committed", processed_count: 2 });
  expect(db.all("SELECT match_status FROM refunds ORDER BY external_refund_no"))
    .toEqual([{ match_status: "matched" }, { match_status: "unmatched" }]);
});

it("falls back only after normalized keys miss, even if a literal prefix or unrelated Unicode key exists", async () => {
  const { db, stage } = await setup();
  await (await stage([
    pay("demo_12x"),
    pay("other", { merchant_order_no: "ＡＢＣ_1" }),
    pay("demo-small", { amount_cents: 10 }),
    pay("hint", { raw_status: "Partial REFUND" }),
  ])).commit();
  await (await stage([refund("a", "demo"), refund("b", "demo-small")])).commit();
  expect(db.all(`SELECT r.match_status, o.external_order_no FROM refunds r
    LEFT JOIN order_items i ON i.id = r.candidate_order_item_id
    LEFT JOIN orders o ON o.id = i.order_id ORDER BY r.external_refund_no`)).toEqual([
    { match_status: "candidate", external_order_no: "hint" },
    { match_status: "unmatched", external_order_no: null },
  ]);
});

it("applies a posted import refund to a reviewed Fixed Asset only on Web commit", async () => {
  const { db, stage, classifyItem } = await setup();
  await (await stage([pay("demo-asset")])).commit();
  await classifyItem(db.value<string>("SELECT id FROM order_items", "id")!);
  const batch = await stage([{ ...refund("return", "demo-asset"), amount_cents: 100 }]);
  expect(db.get("SELECT status, refunded_cents FROM fixed_assets")).toEqual({ status: "active", refunded_cents: 0 });
  await batch.commit();
  expect(db.get("SELECT status, refunded_cents, disposed_on FROM fixed_assets"))
    .toEqual({ status: "returned", refunded_cents: 100, disposed_on: "2026-06-10" });
});

it("deducts reviewed consumable stock only when a matched refund is committed", async () => {
  const { db, stage, classifyItem } = await setup();
  await (await stage([pay("demo-stock")])).commit();
  await classifyItem(db.value<string>("SELECT id FROM order_items", "id")!, {
    accounting_type: "consumable_purchase", new_consumable_name: "示例耗材", idempotency_key: crypto.randomUUID(),
  });
  const batch = await stage([{ ...refund("return", "demo-stock"), amount_cents: 100 }]);
  expect(db.get("SELECT unopened_stock FROM consumables")).toEqual({ unopened_stock: 1 });
  await batch.commit();
  expect(db.get("SELECT unopened_stock FROM consumables")).toEqual({ unopened_stock: 0 });
});
