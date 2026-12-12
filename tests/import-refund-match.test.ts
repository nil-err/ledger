import { reset } from "cloudflare:test";
import { afterEach, expect, it } from "vitest";
import { FakeExternalOAuth } from "./helpers/fake-external-oauth";
import { createTestSeam } from "./helpers/seam";

afterEach(async () => { await reset(); });

async function setup() {
  const idp = new FakeExternalOAuth();
  const origin = "https://ledger.example.com";
  const app = await createTestSeam({ externalOAuth: idp,
    envOverrides: { PUBLIC_ORIGIN: origin, BOOTSTRAP_SECRET: "demo-secret" } });
  async function request(path: string, headers: Record<string, string>, body?: object, status = 200) {
    const response = await app.fetch(path, { method: body ? "POST" : "GET",
      headers: { Origin: origin, "Sec-Fetch-Site": "same-origin", "Content-Type": "application/json", ...headers },
      body: JSON.stringify(body) });
    expect(response.status, await response.clone().text()).toBe(status);
    return response;
  }
  const start = await request("/api/auth/bootstrap", {}, { provider: "github", secret: "demo-secret" });
  const { authorization_url } = await start.json<{ authorization_url: string }>();
  const callback = await request(idp.authorize(authorization_url, "demo-owner").toString(),
    { Cookie: start.headers.getSetCookie()[0]!.split(";")[0]! }, undefined, 303);
  const Cookie = callback.headers.getSetCookie().find((s) => s.includes("ledger_session="))!.split(";")[0]!;
  const { csrf_token } = await (await request("/api/web/me", { Cookie })).json<{ csrf_token: string }>();
  const session = { Cookie, "X-CSRF-Token": csrf_token };
  const { token } = await (await request("/api/tokens", session,
    { name: "demo", scopes: ["ledger:read", "ledger:write"] }, 201)).json<{ token: string }>();
  const pat = { Authorization: "Bearer " + token };
  const path = "/api/imports/batches";
  async function stage(rows: object[], space_id?: string, status = 200) {
    const { id } = await (await request(path, pat, { space_id, source_platform: "demo",
      source_layer: "payer_channel", filename: "synthetic.csv" }, 201)).json<{ id: string }>();
    const chunk = async (status = 200) =>
      (await request(path + "/" + id + "/chunks", pat, { space_id, chunk_index: 0, rows }, status)).json();
    const commit = async (batch_size = 50) =>
      (await request(path + "/" + id + "/commit", pat, { space_id, batch_size })).json();
    return { id, result: await chunk(status), chunk, commit };
  }
  const household = async () => (await request("/api/spaces", session, { name: "示例家庭" }, 201)).json<{ id: string }>();
  return { db: app.db, stage, household };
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
  expect((await db.prepare("SELECT match_status, principal_base_cents, original_external_order_no FROM refunds").all()).results)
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
  expect(await db.prepare("SELECT json_extract(summary_json, '$.planned_refund_match_count') AS n FROM import_batches WHERE id = ?")
    .bind(batch.id).first("n")).toBe(1);
  expect(await batch.commit()).toMatchObject({ status: "committed", processed_count: 5 });
  expect(await db.prepare(`SELECT match_status, reconcile_status, order_item_id IS NOT NULL,
    candidate_order_item_id IS NOT NULL FROM refunds ORDER BY external_refund_no`).raw()).toEqual([
    ["matched", "reconciled", 1, 0],
    ["unmatched", "needs_review", 0, 0],
    ["candidate", "needs_review", 0, 1],
    ["unmatched", "needs_review", 0, 0],
    ["unmatched", "needs_review", 0, 0],
  ]);
});

it("rejects zero refunds and records CLI-classified neutral rows without posting money", async () => {
  const { db, stage } = await setup();
  const zero = { ...refund("zero", "original"), amount_cents: 0 };
  await stage([zero], undefined, 400);
  await (await stage([{ ...zero, direction: "neutral" }])).commit();
  expect(await db.prepare("SELECT direction, disposition FROM source_records").raw()).toEqual([["neutral", "ignored"]]);
  expect(await db.prepare("SELECT COUNT(*) AS n FROM refunds").first("n")).toBe(0);
});

it.each([
  ["demo_1２", "demo_3", "demo_4"],
  ["A＊B_1", "A*B_3", "A*B_4"],
])("leaves NFKC-equivalent orders %s and %s unfrozen", async (first, second, original) => {
  const { db, stage } = await setup();
  await (await stage([pay(first), pay(second)])).commit();
  const batch = await stage([{ ...refund("return", original), occurred_on: "2026-06-01" }]);
  const planned = await db.prepare("SELECT json_extract(summary_json, '$.planned_refund_match_count') AS n FROM import_batches WHERE id = ?")
    .bind(batch.id).first("n");
  expect(await batch.commit()).toMatchObject({ status: "committed", processed_count: 1 });
  expect.soft(planned).toBe(0);
  expect.soft(await db.prepare(`SELECT match_status, reconcile_status, order_item_id, candidate_order_item_id
    FROM refunds`).raw()).toEqual([["unmatched", "needs_review", null, null]]);
  expect(await db.prepare("SELECT allocation_frozen FROM order_items ORDER BY allocation_frozen").raw()).toEqual([[0], [0]]);
});

it("matches a unique NFKC key without admitting stale non-ASCII refund hints", async () => {
  const { db, stage } = await setup();
  await (await stage([
    pay("purchase", { external_trade_no: "Ａ＊B_１" }),
    pay("old", { merchant_order_no: "过期订单", raw_status: "退款", occurred_on: "2025-01-01" }),
  ])).commit();
  const batch = await stage([refund("a", "A*B_2"), refund("b", "missing")]);
  expect(await batch.commit()).toMatchObject({ status: "committed", processed_count: 2 });
  expect(await db.prepare("SELECT match_status FROM refunds ORDER BY external_refund_no").raw())
    .toEqual([["matched"], ["unmatched"]]);
});
