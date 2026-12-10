import { reset } from "cloudflare:test";
import { afterEach, expect, it } from "vitest";
import { FakeExternalOAuth } from "./helpers/fake-external-oauth";
import { createTestSeam } from "./helpers/seam";

const origin = "https://ledger.example.com";
const common = { "Content-Type": "application/json", Origin: origin, "Sec-Fetch-Site": "same-origin" };
const day = "2026-06-01";
const second = day + "T10:00:00Z";
const pay = (key: string, amount = 100, extra: object = {}) => ({
  source_row_key: key, external_trade_no: key, merchant_order_no: key,
  occurred_on: day, occurred_at: second, direction: "expense", amount_cents: amount,
  counterparty_name: "示例商户", ...extra,
});
const refund = (key: string, amount: number, extra: object = {}) => ({
  ...pay(key, amount), direction: "refund", occurred_on: "2026-06-10", ...extra,
});

async function setup() {
  const idp = new FakeExternalOAuth();
  const app = await createTestSeam({ externalOAuth: idp,
    envOverrides: { PUBLIC_ORIGIN: origin, BOOTSTRAP_SECRET: "demo-secret" } });
  function request(method: string, path: string, body?: object, headers?: Record<string, string>) {
    return app.fetch(path, { method, headers: { ...common, ...headers },
      ...(body === undefined ? {} : { body: JSON.stringify(body) }) });
  }
  async function check<T = Record<string, unknown>>(response: Response | Promise<Response>, status = 200): Promise<T> {
    const res = await response;
    const json = await res.json<T>();
    expect(res.status, JSON.stringify(json)).toBe(status);
    return json;
  }
  const start = await request("POST", "/api/auth/bootstrap", { provider: "github", secret: "demo-secret" });
  const { authorization_url } = await check<{ authorization_url: string }>(start);
  const callback = await request("GET", idp.authorize(authorization_url, "demo-import-owner").toString(),
    undefined, { Cookie: start.headers.getSetCookie()[0]!.split(";")[0]! });
  expect(callback.status).toBe(303);
  const cookie = callback.headers.getSetCookie().find((value) => value.includes("ledger_session="))!.split(";")[0]!;
  const { csrf_token } = await check<{ csrf_token: string }>(request("GET", "/api/web/me", undefined, { Cookie: cookie }));
  const session = { Cookie: cookie, "X-CSRF-Token": csrf_token };
  async function token(scopes: string[]) {
    return (await check<{ token: string }>(request("POST", "/api/tokens", { name: "示例导入凭证", scopes }, session), 201)).token;
  }
  const pat = { Authorization: "Bearer " + await token(["ledger:read", "ledger:write"]) };
  const space = (await app.db.prepare("SELECT default_space_id FROM users").first<string>("default_space_id"))!;
  async function account(name: string) {
    const { account } = await check<{ account: { id: string } }>(request("POST", `/api/spaces/${space}/accounts`,
      { name, account_kind: "funding_account", funding_subtype: "cash" }, session), 201);
    return account.id;
  }
  const fund = await account("示例账户甲");
  const fund2 = await account("示例账户乙");
  const path = "/api/imports/batches";
  async function create(source_platform: string, source_layer = "payer_channel") {
    return (await check<{ id: string }>(request("POST", path, { source_platform, source_layer, filename: "synthetic.csv" }, pat), 201)).id;
  }
  async function chunk(batch: string, rows: object[], chunk_index = 0, status = 200) {
    return check(request("POST", `${path}/${batch}/chunks`, { rows, chunk_index }, pat), status);
  }
  async function step(batch: string, action = "commit", batch_size = 50, status = 200) {
    return check<{ status: string; processed_count: number; conflicts?: { type: string; id: string }[] }>(
      request("POST", `${path}/${batch}/${action}`, { batch_size }, pat), status);
  }
  async function finish(batch: string, action = "commit") {
    const end = action === "commit" ? "committed" : "rolled_back";
    for (let i = 0; i < 10; i++) if ((await step(batch, action)).status === end) return;
    throw new Error("batch did not reach " + end);
  }
  async function ingest(platform: string, rows: object[], layer?: string) {
    const id = await create(platform, layer);
    await chunk(id, rows);
    await finish(id);
    return id;
  }
  async function call(name: string, args: object) {
    const output = await check<{ result: { structuredContent: Record<string, unknown>; isError: boolean } }>(
      request("POST", "/mcp", { jsonrpc: "2.0", id: 1, method: "tools/call", params: { name, arguments: args } },
        { ...pat, Accept: "application/json" }));
    expect(output.result.isError, JSON.stringify(output.result.structuredContent)).toBe(false);
    return output.result.structuredContent;
  }
  return { ...app, create, path, chunk, check, request, session, pat, token, fund, fund2, step, finish, ingest, call, space };
}
afterEach(async () => { await reset(); });

it("isolates PAT and Web credentials, accepts large chunks, globally dedupes and stages transfers", async () => {
  const a = await setup();
  await a.check(a.request("GET", a.path, undefined, a.session), 403);
  await a.check(a.request("POST", a.path, {}, { Authorization: "Bearer " + await a.token(["ledger:read"]) }), 403);
  const batch = await a.create("demo-a");
  const noise = (i: number) => ({ ...pay("noise-" + i), raw_status: "交易关闭", raw_payload: { fake: "a".repeat(220) } });
  const rows = Array.from({ length: 100 }, (_, i) => i === 0 ? { ...pay("transfer"), direction: "transfer",
    transfer_type: "bank_transfer", from_account_id: a.fund, to_account_id: a.fund2 } : noise(i));
  expect(JSON.stringify(rows).length).toBeGreaterThan(8192);
  expect(await a.chunk(batch, rows)).toMatchObject({ accepted_count: 100, row_count: 100 });
  expect(await a.chunk(batch, rows)).toMatchObject({ idempotent_replay: true, row_count: 100 });
  await a.chunk(batch, [noise(101)], 0, 409);
  expect(await a.chunk(batch, [noise(5), noise(102)], 1)).toMatchObject({ accepted_count: 1, deduped_count: 1 });
  const duplicate = await a.create("demo-a");
  expect(await a.chunk(duplicate, [noise(5)])).toMatchObject({ row_count: 0, deduped_count: 1 });
  await a.chunk(batch, [{ ...noise(103), raw_payload: { fake: "a".repeat(512 * 1024) } }], 3, 413);
  expect(await a.db.prepare("SELECT COUNT(*) AS n FROM transfers").first("n")).toBe(0);
  expect(await a.db.prepare("SELECT base_currency_locked FROM spaces").first("base_currency_locked")).toBe(0);
  expect(await a.call("manage_import_batch", { action: "list_records", batch_id: batch, disposition: "ignored" }))
    .toMatchObject({ total_count: 100 });
  const web = `/api/spaces/${a.space}/import-batches/${batch}`;
  await a.check(a.request("GET", web, undefined, a.session));
  await a.check(a.request("GET", web, undefined, a.pat), 403);
  await a.check(a.request("POST", web + "/commit", {}, { Cookie: a.session.Cookie }), 403);
  expect(await a.step(batch)).toMatchObject({ status: "committing", processed_count: 50 });
  expect(await a.step(batch)).toMatchObject({ status: "committing", processed_count: 100 });
  expect(await a.call("manage_import_batch", { action: "commit", batch_id: batch })).toMatchObject({ status: "committed" });
  expect(await a.db.prepare("SELECT COUNT(*) AS n FROM transfers").first("n")).toBe(1);
  expect(await a.call("query_ledger", { record_type: "source_records" })).toMatchObject({ total_count: 101 });
});

it("enriches a family-card placeholder in place and calibrates split bank promotions and actual FX", async () => {
  const a = await setup();
  await a.ingest("demo-payer", [
    pay("demo-family", 101, { settlement_role: "family_card", funding_account_id: a.fund }),
    pay("demo-split-a", 102, { bank_ref_no: "demo-merge", promo_unsplit: true, funding_account_id: a.fund, merchant_order_no: "demo-a" }),
    pay("demo-split-b", 101, { bank_ref_no: "demo-merge", promo_unsplit: true, funding_account_id: a.fund, merchant_order_no: "demo-b" }),
    pay("demo-fx", 100, { currency: "USD", base_amount_cents: 688, funding_account_id: a.fund }),
  ]);
  const familyId = await a.db.prepare("SELECT id FROM payments WHERE external_payment_no = 'demo-family'").first("id");
  const batch = await a.create("demo-commerce", "ecommerce");
  await a.chunk(batch, [pay("demo-skus", 101, { merchant_order_no: "demo-family", merchant_name: "商品商家",
    counterparty_name: "商品商家", items: [{ title: "示例商品甲", gross_order_cents: 50 }, { title: "示例商品乙", gross_order_cents: 51 }] })]);
  expect(await a.db.prepare("SELECT detail_status FROM payments WHERE id = ?").bind(familyId).first("detail_status")).toBe("summary_only");
  await a.finish(batch);
  expect(await a.db.prepare("SELECT detail_status FROM payments WHERE id = ?").bind(familyId).first("detail_status")).toBe("detailed");
  expect(await a.db.prepare(`SELECT COUNT(*) AS n, SUM(i.allocated_payment_cents) AS cents FROM order_items i
    JOIN orders o ON o.id = i.order_id WHERE o.payment_id = ?`).bind(familyId).first()).toEqual({ n: 2, cents: 101 });

  const bank = await a.create("demo-bank", "bank_statement");
  await a.chunk(bank, [pay("demo-bank-merge", 200, { bank_ref_no: "demo-merge" }),
    pay("demo-bank-fx", 100, { merchant_order_no: "demo-fx", currency: "USD", base_amount_cents: 709 })]);
  expect(await a.db.prepare("SELECT SUM(amount_cents) AS n FROM payment_legs WHERE leg_type = 'bank_promo'").first("n")).toBeNull();
  await a.finish(bank);
  const legs = await a.db.prepare(`SELECT p.external_payment_no, p.amount_cents, p.promo_unsplit, l.amount_cents AS promo
    FROM payments p JOIN payment_legs l ON p.id = l.payment_id WHERE l.leg_type = 'bank_promo'
    ORDER BY p.external_payment_no`).all();
  expect(legs.results).toEqual([
    { external_payment_no: "demo-split-a", amount_cents: 100, promo_unsplit: 0, promo: 2 },
    { external_payment_no: "demo-split-b", amount_cents: 100, promo_unsplit: 0, promo: 1 },
  ]);
  expect(await a.db.prepare(`SELECT p.base_amount_cents, p.fx_source, l.base_amount_cents AS leg_base
    FROM payments p JOIN payment_legs l ON p.id = l.payment_id WHERE p.external_payment_no = 'demo-fx'`).first())
    .toEqual({ base_amount_cents: 709, fx_source: "actual_settlement", leg_base: 709 });
  expect(await a.db.prepare("SELECT COUNT(*) AS n FROM payments").first("n")).toBe(4);
});

it("routes manual and frozen targets to review and continues after a post-upload edit", async () => {
  const a = await setup();
  await a.ingest("demo-payer", ["demo-one", "demo-two", "demo-three"].map((key) => pay(key, 100, { funding_account_id: a.fund })));
  const batch = await a.create("demo-bank", "bank_statement");
  await a.db.prepare("UPDATE payments SET manually_edited_at = ? WHERE external_payment_no = 'demo-one'").bind(second).run();
  await a.chunk(batch, ["demo-one", "demo-two", "demo-three"].map((key) => pay(key, 99)));
  expect(await a.step(batch, "commit", 1)).toMatchObject({ status: "committing", processed_count: 1 });
  await a.db.prepare(`UPDATE order_items SET allocation_frozen = 1 WHERE order_id IN
    (SELECT id FROM orders WHERE external_order_no = 'demo-two')`).run();
  expect(await a.step(batch, "commit", 2)).toMatchObject({ status: "committed", processed_count: 3 });
  const result = await a.call("resolve_review_item", { action: "list", type: "source_conflicts" });
  expect(result.total_count).toBe(2);
  const conflicts = result.source_conflicts as { id: string; version: number; disposition_reason: string;
    targets: { payment_version: number }[] }[];
  const edited = conflicts.find((row) => row.disposition_reason === "manually_edited")!;
  const frozen = conflicts.find((row) => row.disposition_reason === "allocation_frozen")!;
  await a.call("resolve_review_item", { action: "resolve_source_conflict", source_record_id: edited.id,
    expected_version: edited.version, resolution: "apply_incoming", expected_payment_version: edited.targets[0]!.payment_version,
    reason: "核对示例银行扣款" });
  const frozenId = await a.db.prepare(`SELECT id FROM order_items WHERE order_id IN
    (SELECT id FROM orders WHERE external_order_no = 'demo-two')`).first("id");
  const review = `/api/spaces/${a.space}/review-queue/resolve`;
  const approval = { action: "resolve_source_conflict", source_record_id: frozen.id, expected_version: frozen.version,
    resolution: "apply_incoming", expected_payment_version: frozen.targets[0]!.payment_version, reason: "示例冻结明细校准" };
  expect(await a.check(a.request("POST", review, approval, a.session), 409))
    .toMatchObject({ error: "adjust_frozen_allocation_required" });
  await a.check(a.request("POST", review, { ...approval, order_item_id: frozenId,
    allocated_order_cents: 99, allocated_payment_cents: 99, allocated_base_cents: 99 }, a.session));
  expect(await a.db.prepare(`SELECT old_allocated_base_cents, new_allocated_base_cents FROM allocation_adjustments
    WHERE order_item_id = ?`).bind(frozenId).first()).toEqual({ old_allocated_base_cents: 100, new_allocated_base_cents: 99 });
  expect(await a.call("resolve_review_item", { action: "list", type: "source_conflicts" })).toMatchObject({ total_count: 0 });
  expect(await a.db.prepare("SELECT amount_cents FROM payments WHERE external_payment_no = 'demo-three'").first("amount_cents")).toBe(99);
});

it("matches exact refunds, flags unique heuristic candidates and proposes historical links", async () => {
  const a = await setup();
  await a.ingest("demo-payer", [
    pay("demo-exact", 100, { counterparty_name: "示例商户甲", funding_account_id: a.fund }),
    pay("demo-unique", 70, { counterparty_name: "示例商户乙", raw_status: "部分退款", funding_account_id: a.fund }),
    ...["demo-ambiguous-a", "demo-ambiguous-b"].map((key) => pay(key, 60,
      { counterparty_name: "示例商户丙", raw_status: "refund", funding_account_id: a.fund })),
  ]);
  await a.ingest("demo-refunds", [
    refund("demo-ra", 25, { original_external_order_no: "demo-exact_1" }),
    refund("demo-rb", 30, { counterparty_name: " 示例 商户 乙 " }),
    refund("demo-rc", 35, { counterparty_name: "示例商户丙" }),
    refund("demo-rd", 40, { original_external_order_no: "demo-historical" }),
  ]);
  const read = () => a.db.prepare("SELECT external_refund_no, match_status FROM refunds ORDER BY external_refund_no")
    .all().then((res) => res.results.map((row) => row.match_status));
  expect(await read()).toEqual(["matched", "candidate", "unmatched", "unmatched"]);
  expect(await a.db.prepare("SELECT principal_base_cents FROM refunds WHERE external_refund_no = 'demo-ra'")
    .first("principal_base_cents")).toBe(25);
  await a.ingest("demo-history", [pay("demo-historical", 100, { occurred_on: "2025-01-01", funding_account_id: a.fund })]);
  expect(await read()).toEqual(["matched", "candidate", "unmatched", "candidate"]);
});

it("returns locatable rollback conflicts, then deletes a draft in bounded resumable steps", async () => {
  const a = await setup();
  const batch = await a.create("demo-payer");
  await a.chunk(batch, Array.from({ length: 4 }, (_, i) => pay("demo-" + i, 100, { funding_account_id: a.fund })));
  const target = (await a.db.prepare("SELECT id FROM payments WHERE external_payment_no = 'demo-0'").first("id"))!;
  await a.db.prepare("UPDATE payments SET manually_edited_at = ? WHERE id = ?").bind(second, target).run();
  expect(await a.step(batch, "rollback", 1, 409)).toMatchObject({ conflicts: [{ type: "payments", id: target }] });
  expect(await a.db.prepare("SELECT status FROM import_batches WHERE id = ?").bind(batch).first("status")).toBe("draft");
  await a.db.prepare("UPDATE payments SET manually_edited_at = NULL WHERE id = ?").bind(target).run();
  expect(await a.step(batch, "rollback", 1)).toMatchObject({ status: "rolling_back" });
  await a.chunk(batch, [pay("extra")], 1, 409);
  await a.step(batch, "commit", 1, 409);
  await a.finish(batch, "rollback");
  expect(await a.db.prepare("SELECT COUNT(*) AS n FROM payments").first("n")).toBe(0);
  expect(await a.db.prepare("SELECT COUNT(*) AS n FROM source_records").first("n")).toBe(0);
  expect((await a.db.prepare("PRAGMA foreign_key_check").all()).results).toEqual([]);
});

it("commits a staged purchase and its exact refund atomically in a single small step", async () => {
  const a = await setup();
  const batch = await a.create("demo-combined-post");
  await a.chunk(batch, [pay("demo-order", 100, { funding_account_id: a.fund }),
    refund("demo-refund", 23, { original_external_order_no: "demo-order_1" })]);
  expect(await a.db.prepare("SELECT reconcile_status FROM refunds").first("reconcile_status")).toBe("draft_import");
  expect(await a.step(batch)).toMatchObject({ status: "committed", processed_count: 2 });
  expect(await a.db.prepare("SELECT match_status, principal_base_cents FROM refunds").first()).toEqual({
    match_status: "matched", principal_base_cents: 23,
  });
});
