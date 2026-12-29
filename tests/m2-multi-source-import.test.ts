import { expect, it } from "vitest";
import type { SQLInputValue } from "node:sqlite";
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

async function setup(fileBacked = false) {
  const initialTime = "2026-06-15T16:30:00.000Z";
  const app = await createTestSeam({
    fileBacked,
    initialTime,
    envOverrides: { PUBLIC_ORIGIN: origin, BOOTSTRAP_SECRET: "synthetic-bootstrap-for-local-testing" },
  });
  function raw<T = unknown[]>(sql: string, ...params: SQLInputValue[]): T[] {
    return app.db.all<Record<string, unknown>>(sql, ...params).map((row) => Object.values(row)) as T[];
  }
  function request(method: string, path: string, body?: object, headers?: Record<string, string>) {
    return app.fetch(path, { method, headers: { ...common, ...headers },
      ...(body === undefined ? {} : { body: JSON.stringify(body) }) });
  }
  async function check<T = Record<string, unknown>>(response: Response | Promise<Response>, status = 200): Promise<T> {
    const res = await response;
    const json = (await res.json()) as T;
    expect(res.status, JSON.stringify(json)).toBe(status);
    return json;
  }
  const start = await request("POST", "/api/auth/bootstrap", { username: "demo-import-owner", password: "synthetic-password", invite_code: "synthetic-bootstrap-for-local-testing" });
  const cookie = start.headers.getSetCookie().find((value) => value.includes("ledger_session="))!.split(";")[0]!;
  const { csrf_token } = await check<{ csrf_token: string }>(request("GET", "/api/web/me", undefined, { Cookie: cookie }));
  const session = { Cookie: cookie, "X-CSRF-Token": csrf_token };
  async function token(scopes: string[]) {
    return (await check<{ token: string }>(request("POST", "/api/tokens", { name: "示例导入凭证", scopes }, session), 201)).token;
  }
  const pat = { Authorization: "Bearer " + await token(["ledger:read", "ledger:write"]) };
  const space = app.db.value<string>("SELECT default_space_id FROM users", "default_space_id")!;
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
    const endpoint = action === "commit" ? `/api/spaces/${space}/import-batches/${batch}/commit` : `${path}/${batch}/${action}`;
    const authHeaders = action === "commit" ? session : pat;
    return check<{ status: string; processed_count: number; conflicts?: { type: string; id: string }[] }>(
      request("POST", endpoint, { batch_size }, authHeaders), status);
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
  return { ...app, raw, create, path, chunk, check, request, session, pat, token, fund, fund2, step, finish, ingest, call, space };
}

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
  expect(a.db.value("SELECT COUNT(*) AS n FROM transfers", "n")).toBe(0);
  expect(a.db.value("SELECT base_currency_locked FROM spaces", "base_currency_locked")).toBe(0);
  expect(await a.call("manage_import_batch", { action: "list_records", batch_id: batch, disposition: "ignored" }))
    .toMatchObject({ total_count: 100 });
  const web = `/api/spaces/${a.space}/import-batches/${batch}`;
  await a.check(a.request("GET", web, undefined, a.session));
  await a.check(a.request("GET", web, undefined, a.pat), 403);
  await a.check(a.request("POST", web + "/commit", {}, { Cookie: a.session.Cookie }), 403);
  await a.check(a.request("POST", `${a.path}/${batch}/commit`, {}, a.pat), 403);
  expect(await a.step(batch)).toMatchObject({ status: "committing", processed_count: 50 });
  expect(await a.step(batch)).toMatchObject({ status: "committing", processed_count: 100 });
  // L-11: MCP manage_import_batch forbids direct commit; final commit must go through Web/HTTP confirmation.
  const mcpCommit = await a.check<{ result: { isError: boolean; structuredContent: { error: string } } }>(
    a.request("POST", "/mcp", {
      jsonrpc: "2.0", id: 2, method: "tools/call",
      params: { name: "manage_import_batch", arguments: { action: "commit", batch_id: batch } },
    }, { ...a.pat, Accept: "application/json" }),
  );
  expect(mcpCommit.result).toMatchObject({ isError: true, structuredContent: { error: "mcp_import_commit_forbidden" } });
  expect(await a.check(a.request("POST", web + "/commit", {}, a.session))).toMatchObject({ status: "committed" });
  expect(a.db.value("SELECT COUNT(*) AS n FROM transfers", "n")).toBe(1);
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
  const familyId = a.db.value<string>("SELECT id FROM payments WHERE external_payment_no = 'demo-family'", "id")!;
  const batch = await a.create("demo-commerce", "ecommerce");
  await a.chunk(batch, [pay("demo-skus", 101, { merchant_order_no: "demo-family", merchant_name: "商品商家",
    counterparty_name: "商品商家", items: [{ title: "示例商品甲", gross_order_cents: 50 }, { title: "示例商品乙", gross_order_cents: 51 }] })]);
  expect(a.db.value("SELECT detail_status FROM payments WHERE id = ?", "detail_status", familyId)).toBe("summary_only");
  await a.finish(batch);
  expect(a.db.value("SELECT detail_status FROM payments WHERE id = ?", "detail_status", familyId)).toBe("detailed");
  expect(a.db.get(`SELECT COUNT(*) AS n, SUM(i.allocated_payment_cents) AS cents FROM order_items i
    JOIN orders o ON o.id = i.order_id WHERE o.payment_id = ?`, familyId)).toEqual({ n: 2, cents: 101 });

  const bank = await a.create("demo-bank", "bank_statement");
  await a.chunk(bank, [pay("demo-bank-merge", 200, { bank_ref_no: "demo-merge" }),
    pay("demo-bank-fx", 100, { merchant_order_no: "demo-fx", currency: "USD", base_amount_cents: 709 })]);
  expect(a.db.value("SELECT SUM(amount_cents) AS n FROM payment_legs WHERE leg_type = 'bank_promo'", "n")).toBeNull();
  await a.finish(bank);
  const legs = a.db.all(`SELECT p.external_payment_no, p.amount_cents, p.promo_unsplit, l.amount_cents AS promo
    FROM payments p JOIN payment_legs l ON p.id = l.payment_id WHERE l.leg_type = 'bank_promo'
    ORDER BY p.external_payment_no`);
  expect(legs).toEqual([
    { external_payment_no: "demo-split-a", amount_cents: 100, promo_unsplit: 0, promo: 2 },
    { external_payment_no: "demo-split-b", amount_cents: 100, promo_unsplit: 0, promo: 1 },
  ]);
  expect(a.db.get(`SELECT p.base_amount_cents, p.fx_source, l.base_amount_cents AS leg_base
    FROM payments p JOIN payment_legs l ON p.id = l.payment_id WHERE p.external_payment_no = 'demo-fx'`))
    .toEqual({ base_amount_cents: 709, fx_source: "actual_settlement", leg_base: 709 });
  expect(a.db.value("SELECT COUNT(*) AS n FROM payments", "n")).toBe(4);
});

it("routes manual and frozen targets to review and continues after a post-upload edit", async () => {
  const a = await setup();
  await a.ingest("demo-payer", ["demo-one", "demo-two", "demo-three"].map((key) => pay(key, 100, { funding_account_id: a.fund })));
  const batch = await a.create("demo-bank", "bank_statement");
  a.db.run("UPDATE payments SET manually_edited_at = ? WHERE external_payment_no = 'demo-one'", second);
  await a.chunk(batch, ["demo-one", "demo-two", "demo-three"].map((key) => pay(key, 99)));
  expect(await a.step(batch, "commit", 1)).toMatchObject({ status: "committing", processed_count: 1 });
  a.db.run(`UPDATE order_items SET allocation_frozen = 1 WHERE order_id IN
    (SELECT id FROM orders WHERE external_order_no = 'demo-two')`);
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
  const frozenId = a.db.value<string>(`SELECT id FROM order_items WHERE order_id IN
    (SELECT id FROM orders WHERE external_order_no = 'demo-two')`, "id")!;
  const review = `/api/spaces/${a.space}/review-queue/resolve`;
  const approval = { action: "resolve_source_conflict", source_record_id: frozen.id, expected_version: frozen.version,
    resolution: "apply_incoming", expected_payment_version: frozen.targets[0]!.payment_version, reason: "示例冻结明细校准" };
  expect(await a.check(a.request("POST", review, approval, a.session), 409))
    .toMatchObject({ error: "adjust_frozen_allocation_required" });
  await a.check(a.request("POST", review, { ...approval, order_item_id: frozenId,
    allocated_order_cents: 99, allocated_payment_cents: 99, allocated_base_cents: 99 }, a.session));
  expect(a.db.get(`SELECT old_allocated_base_cents, new_allocated_base_cents FROM allocation_adjustments
    WHERE order_item_id = ?`, frozenId)).toEqual({ old_allocated_base_cents: 100, new_allocated_base_cents: 99 });
  expect(await a.call("resolve_review_item", { action: "list", type: "source_conflicts" })).toMatchObject({ total_count: 0 });
  expect(a.db.value("SELECT amount_cents FROM payments WHERE external_payment_no = 'demo-three'", "amount_cents")).toBe(99);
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
  const read = () => a.db.all<{ match_status: string }>("SELECT external_refund_no, match_status FROM refunds ORDER BY external_refund_no")
    .map((row) => row.match_status);
  expect(read()).toEqual(["matched", "candidate", "unmatched", "unmatched"]);
  expect(a.db.value("SELECT principal_base_cents FROM refunds WHERE external_refund_no = 'demo-ra'", "principal_base_cents")).toBe(25);
  await a.ingest("demo-history", [pay("demo-historical", 100, { occurred_on: "2025-01-01", funding_account_id: a.fund })]);
  expect(read()).toEqual(["matched", "candidate", "unmatched", "candidate"]);
});

it("returns locatable rollback conflicts, then deletes a draft in bounded resumable steps", async () => {
  const a = await setup();
  const batch = await a.create("demo-payer");
  await a.chunk(batch, Array.from({ length: 4 }, (_, i) => pay("demo-" + i, 100, { funding_account_id: a.fund })));
  const target = a.db.value<string>("SELECT id FROM payments WHERE external_payment_no = 'demo-0'", "id")!;
  a.db.run("UPDATE payments SET manually_edited_at = ? WHERE id = ?", second, target);
  expect(await a.step(batch, "rollback", 1, 409)).toMatchObject({ conflicts: [{ type: "payments", id: target }] });
  expect(a.db.value("SELECT status FROM import_batches WHERE id = ?", "status", batch)).toBe("draft");
  a.db.run("UPDATE payments SET manually_edited_at = NULL WHERE id = ?", target);
  expect(await a.step(batch, "rollback", 1)).toMatchObject({ status: "rolling_back" });
  await a.chunk(batch, [pay("extra")], 1, 409);
  await a.step(batch, "commit", 1, 409);
  await a.finish(batch, "rollback");
  expect(a.db.value("SELECT COUNT(*) AS n FROM payments", "n")).toBe(0);
  expect(a.db.value("SELECT COUNT(*) AS n FROM source_records", "n")).toBe(0);
  expect(a.db.all("PRAGMA foreign_key_check")).toEqual([]);
});

it("commits a staged purchase and its exact refund atomically in a single small step", async () => {
  const a = await setup();
  const batch = await a.create("demo-combined-post");
  await a.chunk(batch, [pay("demo-order", 100, { funding_account_id: a.fund }),
    refund("demo-refund", 23, { original_external_order_no: "demo-order_1" })]);
  expect(a.db.value("SELECT reconcile_status FROM refunds", "reconcile_status")).toBe("draft_import");
  expect(await a.step(batch)).toMatchObject({ status: "committed", processed_count: 2 });
  expect(a.db.get("SELECT match_status, principal_base_cents FROM refunds")).toEqual({
    match_status: "matched", principal_base_cents: 23,
  });
});

it.each([
  { debit: 80, channelAmounts: [100] },
  { debit: 350, channelAmounts: [100] },
  { debit: 300, channelAmounts: [100, 200] },
  { debit: 50, channelAmounts: [100, 200] },
])("posts a $debit-cent bank purchase separately from same-day channel payments $channelAmounts", async ({ debit, channelAmounts }) => {
  const a = await setup();
  const channelKeys = channelAmounts.map((_, i) => "demo-channel-" + i);
  await a.ingest("demo-channel", channelAmounts.map((amount, i) =>
    pay(channelKeys[i]!, amount, { funding_account_id: a.fund })));
  const bank = await a.ingest("demo-bank", [
    pay("demo-independent", debit, { funding_account_id: a.fund, occurred_at: day + "T18:30:00Z" }),
  ], "bank_statement");

  const result = a.db.all("SELECT external_payment_no, amount_cents FROM payments ORDER BY external_payment_no");
  expect(result).toEqual([
    ...channelAmounts.map((amount, i) => ({ external_payment_no: channelKeys[i], amount_cents: amount })),
    { external_payment_no: "demo-independent", amount_cents: debit },
  ]);
  expect(a.db.get("SELECT conflict_count, enriched_count FROM import_batches WHERE id = ?", bank))
    .toEqual({ conflict_count: 0, enriched_count: 0 });
  expect(a.db.value("SELECT COUNT(*) AS n FROM payment_legs WHERE leg_type = 'bank_promo'", "n")).toBe(0);
});

it("holds eligible same-second payments for review when a combined bank debit has no reference", async () => {
  const a = await setup();
  await a.ingest("demo-channel", [
    pay("demo-a", 100, { funding_account_id: a.fund }),
    pay("demo-b", 200, { funding_account_id: a.fund }),
    pay("demo-other-second", 240, { funding_account_id: a.fund, occurred_at: day + "T12:00:00Z" }),
    pay("demo-other-currency", 240, { funding_account_id: a.fund, currency: "USD", base_amount_cents: 1_700 }),
    pay("demo-settled", 240, { funding_account_id: a.fund }),
  ]);
  await a.ingest("demo-bank", [pay("demo-settled-receipt", 240, { external_trade_no: "demo-settled" })], "bank_statement");
  const bank = await a.ingest("demo-bank", [pay("demo-combined", 240, { funding_account_id: a.fund })], "bank_statement");
  expect(a.raw(`SELECT p.external_payment_no FROM source_record_links l
    JOIN payments p ON p.id=l.payment_id JOIN source_records s ON s.id=l.source_record_id
    WHERE s.import_batch_id=? AND l.link_role='conflict_target' ORDER BY 1`, bank))
    .toEqual([["demo-a"], ["demo-b"]]);
  const payments = a.db.all("SELECT external_payment_no, amount_cents FROM payments ORDER BY external_payment_no");
  expect(payments).toEqual([
    { external_payment_no: "demo-a", amount_cents: 100 },
    { external_payment_no: "demo-b", amount_cents: 200 },
    { external_payment_no: "demo-other-currency", amount_cents: 240 },
    { external_payment_no: "demo-other-second", amount_cents: 240 },
    { external_payment_no: "demo-settled", amount_cents: 240 },
  ]);
  const promos = a.db.all("SELECT amount_cents FROM payment_legs WHERE leg_type = 'bank_promo' ORDER BY amount_cents");
  expect(promos).toEqual([]);
});

it.each([
  { debit: 80, channelAmounts: [100], promos: [false], held: false },
  { debit: 100, channelAmounts: [100, 200], promos: [false, false], held: true },
  { debit: 80, channelAmounts: [100, 200], promos: [true, false], held: true },
  { debit: 100, channelAmounts: [100, 100], promos: [false, false], held: true },
  { debit: 300, channelAmounts: [100, 200], promos: [false, false], held: false },
  { debit: 80, channelAmounts: [100, 200], promos: [true, true], held: true },
])("reviews every plausible amount or unsplit promo for a date-only debit of $debit against $channelAmounts", async (scenario) => {
  const a = await setup();
  await a.ingest("demo-channel", scenario.channelAmounts.map((amount, i) =>
    pay("demo-pay-" + i, amount, { funding_account_id: a.fund, promo_unsplit: scenario.promos[i] })));
  const bank = await a.ingest("demo-bank", [
    pay("demo-bank-purchase", scenario.debit, { funding_account_id: a.fund, occurred_at: null }),
  ], "bank_statement");
  expect(a.db.get("SELECT conflict_count, enriched_count FROM import_batches WHERE id = ?", bank))
    .toEqual({ conflict_count: Number(scenario.held), enriched_count: 0 });
  expect(a.db.value("SELECT COUNT(*) AS n FROM payments", "n"))
    .toBe(scenario.channelAmounts.length + Number(!scenario.held));
});

it("rolls back after an active attachment is deleted and clears its used ticket and object file", async () => {
  const a = await setup();
  const batch = await a.create("demo-channel");
  await a.chunk(batch, [pay("demo-draft", 100, { funding_account_id: a.fund })]);
  const target = a.db.value<string>("SELECT id FROM payments WHERE import_batch_id = ?", "id", batch)!;
  const ticketRes = await a.call("request_attachment_upload", {
    space_id: a.space, target_type: "payment", target_id: target,
  }) as { upload_url: string };
  const ticket = new URL(ticketRes.upload_url).searchParams.get("ticket")!;
  const bytes = new TextEncoder().encode("%PDF-1.7\n% synthetic attachment\n");
  const form = new FormData();
  form.set("ticket", ticket);
  form.set("file", new File([bytes], "synthetic.pdf", { type: "application/pdf" }));
  const uploaded = await a.check<{ file: { id: string; sha256: string } }>(
    a.fetch("/api/web/files/upload-by-ticket", {
      method: "POST",
      headers: { Origin: origin, "Sec-Fetch-Site": "same-origin", ...a.session },
      body: form,
    }),
    201,
  );
  expect(a.objects.stat(uploaded.file.sha256)).not.toBeNull();
  expect(await a.step(batch, "rollback", 50, 409)).toMatchObject({
    conflicts: expect.arrayContaining([expect.objectContaining({ type: "file_links" })]),
  });

  await a.check(a.request("DELETE", "/api/web/files/" + uploaded.file.id, undefined, a.session));
  expect(a.objects.stat(uploaded.file.sha256)).toBeNull();
  expect(a.db.value("SELECT used_at FROM upload_tickets WHERE payment_id = ?", "used_at", target))
    .not.toBeNull();
  expect(await a.step(batch, "rollback")).toMatchObject({ status: "rolled_back", processed_count: 1 });
  expect(a.db.get("SELECT id FROM upload_tickets WHERE payment_id = ?", target)).toBeUndefined();
  expect(a.db.get("SELECT id FROM payments WHERE id = ?", target)).toBeUndefined();
});

it("blocks rollback while a live upload ticket exists and allows rollback once it expires", async () => {
  const a = await setup();
  const batch = await a.create("demo-channel");
  await a.chunk(batch, [pay("demo-draft", 100, { funding_account_id: a.fund })]);
  const target = a.db.value<string>("SELECT id FROM payments WHERE import_batch_id = ?", "id", batch)!;
  await a.call("request_attachment_upload", {
    space_id: a.space, target_type: "payment", target_id: target,
  });
  expect((await a.step(batch, "rollback", 50, 409)).conflicts).toHaveLength(1);
  a.clock.advanceByMs(16 * 60_000);
  expect(await a.step(batch, "rollback")).toMatchObject({ status: "rolled_back", processed_count: 1 });
  expect(a.db.value("SELECT COUNT(*) AS n FROM upload_tickets", "n")).toBe(0);
  expect(a.db.value("SELECT COUNT(*) AS n FROM payments", "n")).toBe(0);
});

it("commits later rows after a cross-platform duplicate of a posted refund", async () => {
  const a = await setup();
  await a.ingest("demo-channel", [pay("demo-order", 100, { funding_account_id: a.fund })]);
  const original = { original_external_order_no: "demo-order", external_refund_no: "demo-refund-number" };
  await a.ingest("demo-refunds", [refund("demo-first-refund", 23, original)]);
  const postedId = a.db.value<string>("SELECT id FROM refunds WHERE match_status = 'matched'", "id");
  const batch = await a.create("demo-other-platform");
  await a.chunk(batch, [
    pay("demo-before-duplicate", 100, { funding_account_id: a.fund }),
    refund("demo-duplicate-refund", 23, original),
    refund("demo-next-refund", 5, { original_external_order_no: "demo-order" }),
  ]);
  expect(await a.step(batch, "commit", 1)).toMatchObject({ status: "committing", processed_count: 1 });
  expect(await a.step(batch, "commit", 2)).toMatchObject({ status: "committed", processed_count: 3, conflict_count: 1 });
  expect(a.db.get(`SELECT s.disposition, s.disposition_reason, l.refund_id, l.link_role
    FROM source_records s JOIN source_record_links l ON l.source_record_id = s.id
    WHERE s.import_batch_id = ? AND s.source_row_key = 'demo-duplicate-refund'`, batch)).toEqual({
    disposition: "conflict", disposition_reason: "external_refund_already_recorded", refund_id: postedId,
    link_role: "conflict_target",
  });
  expect(a.db.value("SELECT SUM(amount_cents) AS cents FROM refunds WHERE reconcile_status != 'draft_import'", "cents"))
    .toBe(28);
});

it("retains status revisions, rejects regressions and keeps locked accounting unchanged", async () => {
  const a = await setup();
  const platform = "demo-overlap";
  const original = pay("demo-purchase", 20000, { funding_account_id: a.fund, source_account_id: "demo-wallet",
    source_updated_at: "2026-01-02T00:00:00Z", occurred_on: "2026-01-02", raw_status: "支付成功" });
  const first = await a.ingest(platform, [original]);
  a.db.run("UPDATE payments SET manually_edited_at = ?, reconcile_note = '手工备注'", second);
  const before = a.db.all("SELECT * FROM payments");
  const changed = { ...original, raw_status: "已退款", source_updated_at: "2026-02-03T00:00:00Z" };
  const batch = await a.create(platform);
  expect(await a.chunk(batch, [{ ...original, source_row_key: "demo-new-position" }, changed, changed]))
    .toMatchObject({ accepted_count: 1, deduped_count: 2 });
  const records = await a.call("manage_import_batch", { action: "list_records", batch_id: batch });
  expect(records).toMatchObject({ total_count: 1, source_records: [{
    source_account_id: "demo-wallet", source_row_key: "demo-purchase", disposition: "conflict",
    revision: { before: { batch_id: first, raw_status: "支付成功" }, after: { raw_status: "已退款" }, late: false },
  }] });
  a.db.run("UPDATE order_items SET allocation_frozen = 1");
  const items = a.db.all("SELECT * FROM order_items");
  await a.finish(batch);
  const revision = a.db.get<{ id: string; version: number }>("SELECT id, version FROM source_records WHERE import_batch_id = ?", batch);
  expect(await a.check(a.request("POST", `/api/spaces/${a.space}/review-queue/resolve`, {
    action: "resolve_source_conflict", source_record_id: revision!.id, expected_version: revision!.version,
    resolution: "apply_incoming", reason: "示例复核" }, a.session), 409))
    .toMatchObject({ error: "source_conflict_not_applicable" });
  const next = await a.create(platform);
  expect(await a.chunk(next, [changed, { ...original, raw_status: "处理中", source_updated_at: "2026-01-15T00:00:00Z" },
    { ...changed, amount_cents: 19000 }])).toMatchObject({ accepted_count: 2, deduped_count: 1 });
  await a.finish(next);
  expect(a.db.all<{ disposition_reason: string }>("SELECT disposition_reason FROM source_records WHERE disposition = 'conflict' ORDER BY rowid")
    .map((r) => r.disposition_reason)).toEqual(["source_status_changed", "late_source_version", "source_amount_conflict"]);
  expect(a.db.all("SELECT * FROM payments")).toEqual(before);
  expect(a.db.all("SELECT * FROM order_items")).toEqual(items);
  expect(a.db.value("SELECT COUNT(*) AS n FROM refunds", "n")).toBe(0);
  expect(await a.call("resolve_review_item", { action: "list", type: "source_conflicts" })).toMatchObject({ total_count: 3 });
});

it("counts only independent refund events and stages no second refund on revision", async () => {
  const a = await setup();
  const platform = "demo-wallet";
  const charge = pay("demo-charge", 20000, { funding_account_id: a.fund, raw_status: "已退款" });
  const returned = refund("demo-charge", 5000, { original_external_order_no: "demo-charge", raw_status: "退款成功" });
  await a.ingest(platform, [charge]);
  expect(a.db.value("SELECT COUNT(*) AS n FROM refunds", "n")).toBe(0);
  await a.ingest(platform, [returned]);
  const batch = await a.create(platform);
  expect(await a.chunk(batch, [charge, returned, { ...returned, raw_status: "退款处理中" }]))
    .toMatchObject({ accepted_count: 1, deduped_count: 2 });
  await a.finish(batch);
  expect(a.db.all("SELECT amount_cents, match_status FROM refunds"))
    .toEqual([{ amount_cents: 5000, match_status: "matched" }]);
  expect(a.db.get("SELECT allocated_payment_cents, allocation_frozen FROM order_items"))
    .toEqual({ allocated_payment_cents: 20000, allocation_frozen: 1 });
});

it("separates equal payments despite reused locators and quarantines missing transaction numbers", async () => {
  const a = await setup();
  const platform = "demo-equal";
  const row = pay("demo-one", 25, { funding_account_id: a.fund });
  const other = { ...row, external_trade_no: "demo-two", merchant_order_no: "demo-two" };
  await a.ingest(platform, [row, other, { ...row, external_trade_no: null },
    { ...row, direction: "refund", external_trade_no: null }]);
  expect(a.db.all("SELECT external_payment_no FROM payments ORDER BY external_payment_no"))
    .toEqual([{ external_payment_no: "demo-one" }, { external_payment_no: "demo-two" }]);
  expect(a.db.value("SELECT COUNT(*) AS n FROM source_records WHERE disposition_reason = 'missing_source_identifier'", "n")).toBe(2);
  expect(a.db.value("SELECT COUNT(*) AS n FROM refunds", "n")).toBe(0);
  const space_id = (await a.check<{ id: string }>(a.request("POST", "/api/spaces", { name: "示例家庭" }, a.session), 201)).id;
  const batch = await a.check<{ id: string }>(a.request("POST", a.path, { space_id, source_platform: platform,
    source_layer: "payer_channel", filename: "synthetic.csv" }, a.pat), 201);
  const separate = pay("demo-one", 25);
  expect(await a.check(a.request("POST", a.path + "/" + batch.id + "/chunks",
    { space_id, rows: [separate], chunk_index: 0 }, a.pat))).toMatchObject({ accepted_count: 1 });
  expect(a.db.value("SELECT COUNT(*) AS n FROM payments WHERE space_id = ?", "n", space_id)).toBe(1);
});

it("does not lose a payment to an overlapping reversible draft", async () => {
  const a = await setup();
  const row = pay("demo-draft");
  const original = await a.create("demo-overlap");
  await a.chunk(original, [row]);
  const next = await a.create("demo-overlap");
  await a.chunk(next, [row], 0, 409);
  await a.finish(original, "rollback");
  expect(await a.chunk(next, [row])).toMatchObject({ accepted_count: 1 });
  await a.finish(next);
  expect(a.db.value("SELECT COUNT(*) AS n FROM payments", "n")).toBe(1);
});

it("keeps equal identifiers in separate source accounts out of the automatic Payment matcher", async () => {
  const a = await setup();
  const row = pay("demo-shared", 42, { source_account_id: "demo-a", funding_account_id: a.fund });
  const other = { ...row, source_account_id: "demo-b" };
  await a.ingest("demo-wallet", [row]);
  const batch = await a.ingest("demo-wallet", [other]);
  expect(await a.call("manage_import_batch", { action: "list_records", batch_id: batch }))
    .toMatchObject({ source_records: [{ source_account_id: "demo-b", disposition_reason: "source_account_conflict",
      targets: [], revision: null }] });
  expect(await a.chunk(await a.create("demo-wallet"), [other, row])).toMatchObject({ deduped_count: 2 });
});

it.each(["demo-a", "demo-b"])("keeps distinct payer events when a merchant number equals the next trade number (%s)", async (account) => {
  const a = await setup();
  const platform = "demo-wallet";
  const first = pay("tx1", 100, { source_account_id: "demo-a", merchant_order_no: "tx2", funding_account_id: a.fund });
  const second = pay("tx2", 100, { source_account_id: account, merchant_order_no: "m2", funding_account_id: a.fund });
  await a.ingest(platform, [first]);
  await a.ingest(platform, [second]);
  expect(a.db.all(`SELECT s.external_trade_no, p.external_payment_no, p.amount_cents
    FROM source_records s JOIN source_record_links l ON l.space_id = s.space_id AND l.source_record_id = s.id
    JOIN payments p ON p.space_id = l.space_id AND p.id = l.payment_id
    WHERE s.source_platform = ? AND l.link_role = 'primary' ORDER BY s.external_trade_no`, platform))
    .toEqual(["tx1", "tx2"].map((id) => ({ external_trade_no: id, external_payment_no: id, amount_cents: 100 })));
  expect(await a.chunk(await a.create(platform), [second, { ...second, raw_status: "已退款" }]))
    .toMatchObject({ deduped_count: 1, accepted_count: 1 });
  expect(a.db.value("SELECT COUNT(*) AS n FROM payments", "n")).toBe(2);
});

function planned(a: Awaited<ReturnType<typeof setup>>, batch: string) {
  return a.db.value("SELECT json_extract(summary_json, '$.planned_refund_match_count') AS n FROM import_batches WHERE id = ?", "n", batch);
}

it.each(["single", "chunks", "steps", "batches"])("projects the same original across %s in both row orders", async (mode) => {
  const a = await setup();
  for (const reverse of [false, true]) {
    const key = reverse ? "late" : "early";
    const rows = [pay(key, 100, { funding_account_id: a.fund }),
      refund("credit-" + key, 25, { original_external_order_no: key, destination_account_id: a.fund })];
    if (reverse) rows.reverse();
    let batch = await a.create("demo");
    if (mode === "chunks" || mode === "batches") {
      await a.chunk(batch, [rows[0]!]);
      if (mode === "batches") {
        await a.finish(batch);
        if (reverse) expect(a.db.value("SELECT match_status FROM refunds WHERE external_refund_no = 'credit-late'", "match_status"))
          .toBe("unmatched");
        batch = await a.create("demo");
      }
      await a.chunk(batch, [rows[1]!], mode === "chunks" ? 1 : 0);
    } else await a.chunk(batch, rows);
    expect.soft(planned(a, batch)).toBe(reverse ? 0 : 1);
    if (mode === "steps") await a.step(batch, "commit", 1);
    await a.finish(batch);
    const result = a.db.get<{ id: string; version: number; match_status: string; allocation_frozen: number; external_payment_no: string }>(
      `SELECT r.id, r.version, r.match_status, i.allocation_frozen, p.external_payment_no
       FROM refunds r JOIN order_items i ON i.id = COALESCE(r.order_item_id,r.candidate_order_item_id)
       JOIN orders o ON o.id = i.order_id JOIN payments p ON p.id = o.payment_id WHERE r.external_refund_no = ?`,
      "credit-" + key,
    );
    expect(result).toMatchObject({ match_status: reverse ? "candidate" : "matched", allocation_frozen: Number(!reverse),
      external_payment_no: key });
    if (reverse) await a.call("resolve_review_item", { action: "link_orphan_refund", refund_id: result!.id,
      expected_version: result!.version, idempotency_key: "demo-link" });
  }
  expect(a.raw("SELECT COUNT(*), SUM(principal_base_cents) FROM refunds WHERE match_status='matched'"))
    .toEqual([[2, 50]]);
  expect(a.raw("SELECT SUM(allocation_frozen) FROM order_items")).toEqual([[2]]);
});

it("reserves earlier partial refunds across chunks without freezing ambiguous normalized originals", async () => {
  const a = await setup();
  await a.ingest("demo", [pay("limit")]);
  const batch = await a.create("demo");
  await a.chunk(batch, [refund("one", 70, { original_external_order_no: "limit" })]);
  await a.chunk(batch, [refund("two", 31, { original_external_order_no: "limit" }),
    refund("late", 20, { original_external_order_no: "late" }), pay("late_1"), pay("late_2"),
    pay("mid_1"), refund("middle", 20, { original_external_order_no: "mid" }), pay("mid_2")], 1);
  expect.soft(planned(a, batch)).toBe(1);
  await a.finish(batch);
  expect(a.raw("SELECT external_refund_no, match_status FROM refunds ORDER BY 1"))
    .toEqual([["late", "unmatched"], ["middle", "unmatched"], ["one", "matched"], ["two", "unmatched"]]);
  expect(a.raw("SELECT SUM(allocation_frozen) FROM order_items")).toEqual([[1]]);
});

it("does not freeze or propose another payment channel's exact number in either order", async () => {
  const a = await setup();
  async function channel(name: string) {
    return (await a.check<{ account: { id: string } }>(a.request("POST", `/api/spaces/${a.space}/accounts`,
      { name, account_kind: "payment_channel" }, a.session), 201)).account.id;
  }
  const first = await channel("示例渠道甲");
  const second = await channel("示例渠道乙");
  await a.ingest("demo-a", [pay("early", 100, { channel_account_id: first })]);
  const batch = await a.ingest("demo-b", ["early", "late"].map(key =>
    refund("credit-" + key, 25, { original_external_order_no: key, channel_account_id: second })));
  await a.ingest("demo-a", [pay("late", 100, { channel_account_id: first })]);
  expect.soft(planned(a, batch)).toBe(0);
  expect(a.raw("SELECT match_status, candidate_order_item_id FROM refunds"))
    .toEqual([["unmatched", null], ["unmatched", null]]);
  expect(a.raw("SELECT SUM(allocation_frozen) FROM order_items")).toEqual([[0]]);
});

it.each(["reference", "timestamp", "date"])("leaves a single bank debit against mixed funding for review by %s", async mode => {
  const a = await setup();
  const legs = [a.fund, a.fund2].map((funding_account_id, index) => ({
    leg_type: "funding_account", funding_account_id, amount_cents: [60, 40][index],
  }));
  await a.ingest("demo-wallet", [pay("mixed", 100, { payment_legs: legs }), pay("unknown", 90, { occurred_on: "2026-05-01" })]);
  const batch = await a.create("demo-bank", "bank_statement");
  await a.chunk(batch, [pay("single", 60, { funding_account_id: a.fund, occurred_at: mode === "date" ? null : second,
    merchant_order_no: mode === "reference" ? "mixed" : null })]);
  expect.soft(a.db.value("SELECT conflict_count FROM import_batches WHERE id=?", "conflict_count", batch)).toBe(1);
  await a.finish(batch);
  expect(a.raw(`SELECT external_payment_no, p.amount_cents, p.base_amount_cents, p.funding_account_id,
    p.reconcile_status, SUM(l.amount_cents), SUM(l.base_amount_cents) FROM payments p LEFT JOIN payment_legs l
    ON l.payment_id=p.id GROUP BY p.id ORDER BY 1`)).toEqual([
    ["mixed", 100, 100, null, "reconciled", 100, 100], ["unknown", 90, 90, null, "needs_review", null, null],
  ]);
  expect(a.raw("SELECT funding_account_id,amount_cents FROM payment_legs ORDER BY amount_cents DESC"))
    .toEqual([[a.fund, 60], [a.fund2, 40]]);
  expect(a.db.value("SELECT disposition FROM source_records WHERE source_row_key='single'", "disposition")).toBe("conflict");
});

it("withdraws an earlier preview when a later chunk introduces an ambiguous key", async () => {
  const a = await setup();
  const batch = await a.create("demo");
  await a.chunk(batch, [pay("prefix_1", 100, { merchant_order_no: "distinct" }),
    refund("before", 80, { original_external_order_no: "prefix" })]);
  expect(planned(a, batch)).toBe(1);
  await a.chunk(batch, [pay("prefix_２"), refund("after", 60, { original_external_order_no: "distinct" })], 1);
  expect(planned(a, batch)).toBe(1);
  expect(a.raw(`SELECT source_row_key, json_extract(planned_action_json,'$.plan.refund_match.status')
    FROM source_records WHERE direction='refund' ORDER BY 1`)).toEqual([["after", "matched"], ["before", null]]);
  await a.finish(batch);
  expect(a.raw("SELECT external_refund_no, match_status FROM refunds ORDER BY 1"))
    .toEqual([["after", "matched"], ["before", "unmatched"]]);
});

it("revokes an automatic historical candidate on collision and respects a confirmed orphan", async () => {
  const a = await setup();
  await a.ingest("demo", [refund("open", 10, { original_external_order_no: "group" }),
    refund("confirmed", 20, { original_external_order_no: "group" })]);
  const orphan = a.db.get<{ id: string; version: number }>("SELECT id, version FROM refunds WHERE external_refund_no='confirmed'");
  await a.call("resolve_review_item", { action: "confirm_orphan_refund", refund_id: orphan!.id, expected_version: orphan!.version });
  await a.ingest("demo", [pay("group_1")]);
  const states = () => a.raw("SELECT match_status, reconcile_status FROM refunds ORDER BY external_refund_no");
  expect(states()).toEqual([["unmatched", "reconciled"], ["candidate", "needs_review"]]);
  await a.ingest("demo", [pay("ｇroup_2")]);
  expect(states()).toEqual([["unmatched", "reconciled"], ["unmatched", "needs_review"]]);
});

it("checks leading zeros, multi-item orders, currency, dates and the inclusive 180-day hint window", async () => {
  const a = await setup();
  const batch = await a.create("demo");
  await a.chunk(batch, [
    pay("00123"), pay("split", 100, { items: [{ gross_order_cents: 20 }, { gross_order_cents: 80 }] }),
    pay("edge", 100, { raw_status: "退款", occurred_on: "2025-12-12", counterparty_name: "甲" }),
    pay("old", 100, { raw_status: "退款", occurred_on: "2025-12-11", counterparty_name: "乙" }),
    refund("a", 25, { original_external_order_no: "123" }),
    refund("b", 25, { original_external_order_no: "00123", currency: "USD", base_amount_cents: 175 }),
    refund("c", 25, { original_external_order_no: "00123", occurred_on: "2026-05-31" }),
    refund("d", 20, { original_external_order_no: "split" }),
    refund("e", 25, { merchant_order_no: null, counterparty_name: "甲" }),
    refund("f", 25, { merchant_order_no: null, counterparty_name: "乙" }),
    refund("g", 25, { original_external_order_no: "００１２３" }),
  ]);
  expect(planned(a, batch)).toBe(1);
  const expected = [["unmatched"], ["unmatched"], ["unmatched"], ["candidate"], ["candidate"], ["unmatched"], ["matched"]];
  expect(a.raw(`SELECT COALESCE(json_extract(planned_action_json,'$.plan.refund_match.status'),'unmatched')
    FROM source_records WHERE direction='refund' ORDER BY source_row_key`)).toEqual(expected);
  await a.finish(batch);
  expect(a.raw("SELECT match_status FROM refunds ORDER BY external_refund_no")).toEqual(expected);
  expect(a.raw("SELECT SUM(allocation_frozen) FROM order_items")).toEqual([[1]]);
});

it("does not trim a second numeric suffix from a parser-derived original and attach to a shorter key", async () => {
  const a = await setup();
  const batch = await a.ingest("demo", [
    pay("demo"), refund("demo_1_2", 25, { original_external_order_no: "demo_1" }),
    refund("later_1_2", 25, { original_external_order_no: "later_1" }), pay("later"),
  ]);
  expect(planned(a, batch)).toBe(0);
  expect(a.raw("SELECT match_status, candidate_order_item_id FROM refunds"))
    .toEqual([["unmatched", null], ["unmatched", null]]);
  expect(a.raw("SELECT SUM(allocation_frozen) FROM order_items")).toEqual([[0]]);
});

it("does not calibrate a different funding account or combine different accounts under one bank reference", async () => {
  const a = await setup();
  await a.ingest("demo-wallet", [
    pay("first", 100, { funding_account_id: a.fund, bank_ref_no: "combined" }),
    pay("second", 100, { funding_account_id: a.fund2, bank_ref_no: "combined" }),
  ]);
  await a.ingest("demo-bank", [
    pay("other", 80, { funding_account_id: a.fund2, merchant_order_no: "first" }),
    pay("combined-debit", 180, { bank_ref_no: "combined" }),
  ], "bank_statement");
  expect(a.raw("SELECT disposition FROM source_records WHERE source_layer='bank_statement'"))
    .toEqual([["conflict"], ["conflict"]]);
  expect(a.raw("SELECT amount_cents FROM payment_legs")).toEqual([[100], [100]]);
});

it("conserves own funds across a cross-month refund and credit repayment without recording another expense", async () => {
  const a = await setup();
  const { account: card } = await a.check<{ account: { id: string } }>(a.request("POST", `/api/spaces/${a.space}/accounts`,
    { name: "示例信用卡", account_kind: "funding_account", funding_subtype: "credit_card", billing_day: 5, due_day: 23 },
    a.session), 201);
  await a.ingest("demo-wallet", [pay("january", 20000, { occurred_on: "2026-01-15", occurred_at: null,
    funding_account_id: card.id, raw_status: "部分退款" })]);
  const credits = [
    refund("february", 5000, { original_external_order_no: "january", destination_account_id: card.id,
      occurred_on: "2026-02-01", occurred_at: null }),
    pay("repay", 15000, { direction: "transfer", transfer_type: "credit_repayment", from_account_id: a.fund,
      to_account_id: card.id, occurred_on: "2026-02-02", occurred_at: null }),
  ];
  await a.ingest("demo-wallet", credits);
  await a.ingest("demo-wallet", credits);
  expect(a.raw(`SELECT (SELECT SUM(amount_cents) FROM payment_legs WHERE funding_account_id = ?1)
    - (SELECT SUM(amount_cents) FROM refunds WHERE destination_account_id = ?1)
    - (SELECT SUM(amount_cents) FROM transfers WHERE to_account_id = ?1 AND from_account_id = ?2),
    (SELECT SUM(amount_cents) FROM transfers WHERE from_account_id = ?2)`, card.id, a.fund)).toEqual([[0, 15000]]);
  for (const [month, amount] of [["01", 15000], ["02", 0]]) {
    expect(await a.call("get_spending_summary", { date_from: `2026-${month}-01`, date_to: `2026-${month}-28` }))
      .toMatchObject({ total_net_expense_base_cents: amount });
  }
});

it("does not freeze an original that appeared in another batch after preview", async () => {
  const a = await setup();
  const batch = await a.create("demo");
  await a.chunk(batch, [refund("credit", 30, { original_external_order_no: "late" })]);
  expect(planned(a, batch)).toBe(0);
  await a.ingest("demo-other", [pay("late")]);
  await a.finish(batch);
  expect(a.raw("SELECT match_status, reconcile_status, order_item_id FROM refunds"))
    .toEqual([["candidate", "needs_review", null]]);
  expect(a.raw("SELECT allocation_frozen FROM order_items")).toEqual([[0]]);
});

it("keeps B's refund away from A's posted purchase when B's same number is under review", async () => {
  const a = await setup();
  const original = pay("shared", 100, { funding_account_id: a.fund, source_account_id: "wallet-a", raw_status: "部分退款" });
  await a.ingest("demo", [original]);
  await a.ingest("demo", [{ ...original, source_row_key: "other", source_account_id: "wallet-b" }]);
  expect(a.raw("SELECT disposition, disposition_reason FROM source_records WHERE source_row_key='other'"))
    .toEqual([["conflict", "source_account_conflict"]]);
  const batch = await a.create("demo");
  await a.chunk(batch, [
    refund("credit-b", 25, { source_account_id: "wallet-b", original_external_order_no: "shared" }),
    refund("hint-b", 25, { source_account_id: "wallet-b", original_external_order_no: "missing" }),
  ]);
  expect.soft(planned(a, batch)).toBe(0);
  await a.finish(batch);
  expect(a.raw("SELECT match_status,reconcile_status,order_item_id,candidate_order_item_id FROM refunds"))
    .toEqual(Array(2).fill(["unmatched", "needs_review", null, null]));
  expect(a.raw("SELECT allocation_frozen FROM order_items")).toEqual([[0]]);
  const valid = await a.ingest("demo", [refund("credit-a", 25, { source_account_id: "wallet-a", original_external_order_no: "shared" })]);
  expect(planned(a, valid)).toBe(1);
  expect(a.db.value("SELECT match_status FROM refunds WHERE external_refund_no='credit-a'", "match_status"))
    .toBe("matched");
});

it("honors the original source account for projected purchases and historical candidates", async () => {
  const a = await setup();
  const batch = await a.create("demo");
  const payment = (key: string) => pay(key, 100, { source_account_id: "wallet-a" });
  const credit = (key: string, account = "wallet-b") => refund("credit-" + key, 20,
    { source_account_id: account, original_external_order_no: key });
  const other = (key: string) => ({ ...payment(key), source_account_id: "wallet-b" });
  await a.chunk(batch, [payment("early"), other("early"), credit("early"), credit("late"), payment("late"), other("late"),
    credit("same", "wallet-a"), payment("same"), payment("chunk")]);
  await a.chunk(batch, [other("chunk"), credit("chunk")], 1);
  expect(a.raw("SELECT COUNT(*) FROM source_records WHERE disposition_reason='source_account_conflict'"))
    .toEqual([[3]]);
  expect.soft(planned(a, batch)).toBe(0);
  await a.finish(batch);
  expect(a.raw("SELECT original_external_order_no,match_status FROM refunds ORDER BY 1"))
    .toEqual([["chunk", "unmatched"], ["early", "unmatched"], ["late", "unmatched"], ["same", "candidate"]]);
  expect(a.raw("SELECT SUM(allocation_frozen) FROM order_items")).toEqual([[0]]);
});

it.each([
  { mode: "other", conflict: true },
  { mode: "mixed", conflict: true },
  { mode: "contradictory", conflict: true },
  { mode: "partial", conflict: true },
  { mode: "same", conflict: false },
  { mode: "same-window", conflict: true },
])("uses explicit bank funding evidence for $mode in both preview and commit", async ({ mode, conflict }) => {
  const a = await setup();
  await a.ingest("wallet", [pay("original", 100, { funding_account_id: a.fund })]);
  const leg = (funding_account_id: string, amount_cents: number) => ({ leg_type: "funding_account", funding_account_id, amount_cents });
  const payment_legs = mode === "mixed" ? [leg(a.fund, 40), leg(a.fund2, 40)] :
    [leg(mode === "other" || mode === "contradictory" ? a.fund2 : a.fund, mode === "partial" ? 60 : 80)];
  const batch = await a.create("bank", "bank_statement");
  await a.chunk(batch, [pay("debit", 80, {
    merchant_order_no: mode === "same-window" ? null : "original", payment_legs,
    ...(mode === "contradictory" ? { funding_account_id: a.fund } : {}),
  })]);
  expect.soft(a.raw(`SELECT conflict_count, json_extract(summary_json,'$.planned_enrichment_count')
    FROM import_batches WHERE id = ?`, batch)).toEqual([[Number(conflict), Number(!conflict)]]);
  await a.finish(batch);
  expect.soft(a.raw("SELECT disposition, disposition_reason FROM source_records WHERE source_row_key='debit'"))
    .toEqual(conflict ? [["conflict", mode === "same-window" ? "ambiguous_payment_match" : "incompatible_funding_legs"]]
      : [["enriched", null]]);
  expect(a.raw("SELECT amount_cents, platform_discount_cents, funding_account_id FROM payments"))
    .toEqual([[conflict ? 100 : 80, conflict ? 0 : 20, a.fund]]);
  expect(a.raw("SELECT leg_type, amount_cents, funding_account_id FROM payment_legs ORDER BY leg_type"))
    .toEqual(conflict ? [["funding_account", 100, a.fund]] : [["bank_promo", 20, null], ["funding_account", 80, a.fund]]);
});

it.each([
  { mode: "same-second", conflict: true },
  { mode: "date-only", conflict: true },
  { mode: "second-account-only", conflict: true },
  { mode: "different-time", conflict: false },
  { mode: "different-merchant", conflict: false },
  { mode: "different-amount", conflict: false },
  { mode: "disjoint-accounts", conflict: false },
])("checks split bank overlap for $mode before posting and on replay", async ({ mode, conflict }) => {
  const a = await setup();
  const leg = (funding_account_id: string, amount_cents: number) => ({ leg_type: "funding_account", funding_account_id, amount_cents });
  const wallet = mode === "second-account-only" ? { funding_account_id: a.fund2 } :
    { payment_legs: [leg(a.fund, 40), leg(a.fund2, 40)] };
  await a.ingest("wallet", [pay("orig", 80, wallet)]);
  const snapshot = () => ["payments", "payment_legs", "orders", "order_items"]
    .map(table => a.raw("SELECT * FROM " + table + " ORDER BY id"));
  const before = snapshot();
  const accounts = [a.fund, a.fund2];
  if (mode === "disjoint-accounts") {
    for (const i of [0, 1]) {
      const { account } = await a.check<{ account: { id: string } }>(a.request("POST", `/api/spaces/${a.space}/accounts`,
        { name: "独立账户" + i, account_kind: "funding_account", funding_subtype: "cash" }, a.session), 201);
      accounts[i] = account.id;
    }
  }
  const amount = mode === "different-amount" ? 90 : 80;
  const rows = [pay("debit", amount, {
    merchant_order_no: null, counterparty_name: mode === "different-merchant" ? "另一商户" : "示例 商户",
    occurred_at: mode === "date-only" ? null : mode === "different-time" ? day + "T12:00:00Z" : second,
    payment_legs: [leg(accounts[0]!, 40), leg(accounts[1]!, amount - 40)],
  })];
  const batch = await a.create("bank", "bank_statement");
  await a.chunk(batch, rows);
  expect.soft(a.raw(`SELECT conflict_count, json_extract(summary_json,'$.planned_enrichment_count')
    FROM import_batches WHERE id = ?`, batch)).toEqual([[Number(conflict), 0]]);
  if (conflict) expect.soft(snapshot()).toEqual(before);
  await a.finish(batch);
  const expected = { total_net_expense_base_cents: conflict ? 80 : 80 + amount };
  const summary = () => a.call("get_spending_summary", { date_from: day, date_to: day });
  expect(await summary()).toMatchObject(expected);
  if (conflict) {
    expect(a.raw(`SELECT l.link_role, p.external_payment_no FROM source_records s
      JOIN source_record_links l ON l.source_record_id = s.id JOIN payments p ON p.id = l.payment_id
      WHERE s.source_row_key = 'debit'`)).toEqual([["conflict_target", "orig"]]);
  }
  await a.ingest("bank", rows, "bank_statement");
  expect.soft(a.raw("SELECT source_row_key, disposition FROM source_records ORDER BY 1"))
    .toEqual([["debit", conflict ? "conflict" : "linked"], ["orig", "linked"]]);
  expect(await summary()).toMatchObject(expected);
  if (conflict) expect(snapshot()).toEqual(before);
  else expect(a.raw("SELECT COUNT(*) FROM payments")).toEqual([[2]]);
});

it.each([
  { count: 33, merchant: "last", reason: "ambiguous_payment_match", net: 2640 },
  { count: 33, merchant: "new", reason: null, net: 2720 },
  { count: 34, merchant: "last", reason: "payment_candidates_truncated", net: 2720 },
  { count: 34, merchant: "first", reason: "payment_candidates_truncated", net: 2720 },
  { count: 34, merchant: "new", reason: "payment_candidates_truncated", net: 2720 },
])("distinguishes a complete split candidate window from truncation ($count, $merchant)", async ({ count, merchant, reason, net }) => {
  const a = await setup();
  const payment_legs = [a.fund, a.fund2].map(funding_account_id => ({ leg_type: "funding_account", funding_account_id, amount_cents: 40 }));
  await a.ingest("wallet", Array.from({ length: count }, (_, i) => pay("orig" + i, 80,
    { counterparty_name: "示例商户" + i, payment_legs })));
  // The query breaks ties by payment ID, not by insertion order.
  const merchants = a.raw<[string]>("SELECT merchant_name FROM orders ORDER BY payment_id");
  const counterparty_name = merchant === "new" ? "独立商户" : merchants[merchant === "last" ? count - 1 : 0]![0];
  const rows = [pay("debit", 80, { merchant_order_no: null, occurred_at: null, counterparty_name, payment_legs })];
  const batch = await a.create("bank", "bank_statement");
  const original = () => ["payments", "payment_legs", "orders", "order_items"]
    .map(table => a.raw("SELECT * FROM " + table + " ORDER BY id"));
  const before = original();
  const summary = () => a.call("get_spending_summary", { date_from: day, date_to: day });
  await a.chunk(batch, rows);
  expect.soft(a.raw("SELECT conflict_count, enriched_count FROM import_batches WHERE id=?", batch))
    .toEqual([[Number(!!reason), 0]]);
  await a.finish(batch);
  expect.soft(await summary()).toMatchObject({ total_net_expense_base_cents: net });
  await a.ingest("bank", rows, "bank_statement");
  expect.soft(await summary()).toMatchObject({ total_net_expense_base_cents: net });
  expect.soft(a.raw("SELECT source_platform, disposition, disposition_reason, COUNT(*) FROM source_records GROUP BY 1,2,3 ORDER BY 1"))
    .toEqual([["bank", reason ? "conflict" : "linked", reason, 1], ["wallet", "linked", null, count]]);
  if (count === 34) expect.soft(a.raw(`SELECT COUNT(*) FROM source_record_links l JOIN source_records s
    ON s.id = l.source_record_id WHERE s.source_platform = 'bank'`)).toEqual([[0]]);
  if (reason) expect(original()).toEqual(before);
});

it("confirms consecutive months separately from live reports and preserves both versions after a late refund", async () => {
  const a = await setup();
  const base = `/api/spaces/${a.space}`;
  async function add(funding_subtype: string) {
    const result = await a.check<{ account: { id: string } }>(a.request("POST", base + "/accounts",
      { name: funding_subtype, account_kind: "funding_account", funding_subtype }, a.session), 201);
    return result.account.id;
  }
  const card = await add("credit_card");
  const debit = await add("debit_card");
  const jan = base + "/monthly/2026-01", feb = base + "/monthly/2026-02";
  const post = (url: string, body: object, status = 200) =>
    a.check(a.request("POST", url, body, a.session), status);
  const get = (url: string) => a.check(a.request("GET", url, undefined, a.session));
  const source = { source_account_id: "demo-a", occurred_at: null };
  const charge = pay("jan-charge", 20000, { ...source, funding_account_id: card, occurred_on: "2026-01-15" });
  const ignored = pay("closed", 50, { ...source, direction: "neutral", occurred_on: "2026-01-03" });
  const control = { source_platform: "demo", source_layer: "payer_channel", source_account_id: "demo-a",
    currency: "CNY", reference: "demo-export-01", count: 2, amount_cents: 20050 };
  const bank = { account_id: card, currency: "CNY", reference: "demo-bank-01",
    opening_cents: 0, debit_cents: 20000, credit_cents: 0, closing_cents: 20000 };
  const first = { sources: [control], statements: [bank,
    { ...bank, account_id: debit, opening_cents: 15000, closing_cents: 15000, debit_cents: 0 }] };
  await a.ingest("demo", [charge, ignored]);
  expect(await a.chunk(await a.create("demo"), [charge, ignored])).toMatchObject({ deduped_count: 2, row_count: 0 });
  expect(await post(jan + "/preview", { sources: first.sources })).toMatchObject({ after: {
    wallet_covered: true, bank_balanced: false, pending: false, sources: [{ processed: 1, excluded: 1, pending: 0 }] } });
  const original = await post(jan + "/preview", first);
  expect(original).toMatchObject({ before: null, after: { bank_balanced: true, total_net_expense_base_cents: 20000 } });
  expect(await post(jan + "/confirm", { ...first, preview_hash: original.preview_hash })).toMatchObject({ version: 1 });
  const credits = [
    refund("feb-refund", 5000, { ...source, original_external_order_no: "jan-charge", destination_account_id: card,
      occurred_on: "2026-02-01" }),
    pay("feb-repay", 15000, { ...source, direction: "transfer", transfer_type: "credit_repayment",
      from_account_id: debit, to_account_id: card, occurred_on: "2026-02-02" }),
  ];
  const stale = await post(jan + "/preview", first);
  const batch = await a.create("demo");
  await a.chunk(batch, credits);
  expect(await a.step(batch, "commit", 1)).toMatchObject({ status: "committing" });
  await post(feb + "/preview", {}, 409);
  await a.finish(batch);
  expect(await a.step(batch)).toMatchObject({ status: "committed" });
  expect(await a.chunk(await a.create("demo"), credits)).toMatchObject({ deduped_count: 2 });
  await post(jan + "/confirm", { ...first, preview_hash: stale.preview_hash }, 409);
  const febCard = { ...bank, reference: "demo-bank-02", opening_cents: 20000,
    debit_cents: 0, credit_cents: 20000, closing_cents: 0 };
  const febDebit = { ...bank, account_id: debit, reference: "demo-debit-02", opening_cents: 15000,
    debit_cents: 15000, closing_cents: 0 };
  const second = { sources: [{ ...control, reference: "demo-export-02", amount_cents: 20000 }],
    statements: [febCard, febDebit] };
  for (const mismatch of [{ closing_cents: 1 }, { debit_cents: 1, credit_cents: 20001 }]) {
    expect(await post(feb + "/preview", { ...second, statements: [{ ...febCard, ...mismatch }, febDebit] }))
      .toMatchObject({ after: { bank_balanced: false } });
  }
  const next = await post(feb + "/preview", second);
  expect(next).toMatchObject({ after: { bank_balanced: true, wallet_covered: true, total_net_expense_base_cents: 0,
    balances: expect.arrayContaining([expect.objectContaining({ id: card, movement_cents: -20000 }),
      expect.objectContaining({ id: debit, movement_cents: -15000 })]) } });
  await post(feb + "/confirm", { ...second, preview_hash: next.preview_hash });
  const revision = await post(jan + "/preview", first);
  expect(revision).toMatchObject({ expense_delta_base_cents: -5000, before: { version: 1, report: original.after },
    after: { total_net_expense_base_cents: 15000, refunds: [{ match_status: "matched", refunded_on: "2026-02-01" }] } });
  expect(await get(jan)).toMatchObject({ versions: [{ version: 1 }] });
  await post(jan + "/confirm", { ...first, preview_hash: revision.preview_hash });
  expect(await get(jan)).toMatchObject({ versions: [{ version: 2 }, { version: 1 }] });
  expect(await get(jan + "?version=1")).toMatchObject({ report: original.after });
  expect(await get(jan + "?version=2")).toMatchObject({ report: revision.after });
  expect((await a.request("POST", "/api/web/logout", undefined, a.session)).status).toBe(204);
  await post(jan + "/confirm", { ...first, preview_hash: revision.preview_hash }, 401);
  expect((await a.request("GET", jan, undefined, a.session)).status).toBe(401);
});

it("separates unresolved source versions and missing funds from export coverage", async () => {
  const a = await setup();
  const row = pay("no-funds", 90, { source_account_id: "demo" });
  await a.ingest("demo", [row, { ...row, raw_status: "新状态" }]);
  const url = `/api/spaces/${a.space}/monthly/2026-06/preview`;
  const source = { source_account_id: "demo", source_platform: "demo", source_layer: "payer_channel",
    currency: "CNY", reference: "demo-export", amount_cents: 90, count: 1 };
  const preview = (value: object) => a.check(a.request("POST", url, { sources: [value] }, a.session));
  expect(await preview(source)).toMatchObject({ after: { wallet_covered: true, pending: true, bank_balanced: false,
    sources: [{ pending: 2, revisions: 1, count: 1, amount_cents: 90 }],
    unassigned: [{ account_id: null, debit_cents: 90 }] } });
  expect(await preview({ ...source, amount_cents: 100 })).toMatchObject({ after: {
    wallet_covered: false, sources: [{ difference_cents: 10 }] } });
});

it.each([
  { mode: "single-leg", count: 1, debit: 50, reason: "ambiguous_payment_match" },
  { mode: "full", count: 33, debit: 3200, reason: null },
  { mode: "truncated", count: 34, debit: 3200, reason: "payment_candidates_truncated" },
  { mode: "late", count: 34, debit: 3200, reason: "payment_candidates_truncated" },
])("bank evidence boundary $mode keeps preview, posting, replay and monthly reconciliation consistent",
async ({ mode, count, debit, reason }) => {
  const a = await setup();
  const base = `/api/spaces/${a.space}`;
  const { account } = await a.check<{ account: { id: string } }>(a.request("POST", base + "/accounts",
    { name: "示例储蓄卡", account_kind: "funding_account", funding_subtype: "debit_card" }, a.session), 201);
  const purchases = Array.from({ length: count }, (_, i) => pay("purchase-" + i, 100, {
    funding_account_id: account.id, merchant_order_no: "shared-order", counterparty_name: "商户甲",
  }));
  await a.ingest("wallet", mode === "late" ? purchases.slice(0, 33) : purchases);
  const rows = [pay("receipt", debit, mode === "single-leg" ? {
    merchant_order_no: null, counterparty_name: "商户乙",
    payment_legs: [{ leg_type: "funding_account", amount_cents: debit, funding_account_id: account.id }],
  } : { merchant_order_no: "shared-order" })];
  const batch = await a.create("bank", "bank_statement");
  const snapshot = () => ["payments", "payment_legs", "orders", "order_items"].map(table =>
    a.raw("SELECT * FROM " + table + " ORDER BY id"));
  const before = snapshot();
  await a.chunk(batch, rows);
  const held = !!reason && mode !== "late";
  expect.soft(a.raw(`SELECT conflict_count,json_extract(summary_json,'$.planned_enrichment_count')
    FROM import_batches WHERE id=?`, batch)).toEqual([[Number(held), Number(!held)]]);
  expect(snapshot()).toEqual(before);
  if (mode === "late") await a.ingest("wallet", purchases.slice(33));
  const original = snapshot();
  await a.finish(batch);
  const expected = reason ? count * 100 : debit;
  for (let attempt = 0; attempt < 2; attempt++) {
    if (attempt) await a.ingest("bank", rows, "bank_statement");
    expect.soft(a.raw(`SELECT disposition, disposition_reason FROM source_records
      WHERE source_layer='bank_statement'`)).toEqual([[reason ? "conflict" : "enriched", reason]]);
    const links = a.raw(`SELECT l.link_role FROM source_record_links l JOIN source_records s
      ON s.id=l.source_record_id WHERE s.source_layer='bank_statement'`);
    expect.soft(links).toEqual(Array(reason === "payment_candidates_truncated" ? 0 : count)
      .fill([reason ? "conflict_target" : "settlement_calibration"]));
    expect.soft(a.raw("SELECT COALESCE(SUM(amount_cents),0) FROM payment_legs WHERE leg_type='bank_promo'"))
      .toEqual([[count * 100 - expected]]);
    const statement = { account_id: account.id, reference: "demo-statement", currency: "CNY", opening_cents: 4000,
      debit_cents: debit, credit_cents: 0, closing_cents: 4000 - debit };
    const preview = await a.check(a.request("POST", base + "/monthly/2026-06/preview", { statements: [statement] }, a.session));
    expect.soft(preview).toMatchObject({ after: { bank_balanced: !reason, pending: !!reason,
      total_net_expense_base_cents: expected, balances: [{ debit_cents: expected, difference_cents: expected - debit }] } });
    if (reason) expect.soft(snapshot()).toEqual(original);
  }
});

it("keeps payments on distinct payer platforms when the merchant order number collides", async () => {
  const a = await setup();
  const common = { funding_account_id: a.fund, merchant_order_no: "demo-shared" };
  const first = pay("demo-ali", 120, common);
  const next = pay("demo-wx", 340, { ...common, occurred_on: "2026-06-02", occurred_at: "2026-06-02T10:00:00Z" });
  await a.ingest("alipay", [first]);
  await a.ingest("wechat", [next]);
  expect(await a.chunk(await a.create("wechat"), [next])).toMatchObject({ deduped_count: 1 });
  expect(a.raw("SELECT external_payment_no, amount_cents FROM payments ORDER BY amount_cents"))
    .toEqual([["demo-ali", 120], ["demo-wx", 340]]);
  await a.ingest("demo-shop", [pay("demo-detail", 120, common)], "ecommerce");
  expect(a.raw("SELECT disposition_reason FROM source_records WHERE source_layer = 'ecommerce'"))
    .toEqual([["ambiguous_payment_match"]]);
});

it("reviews closures only against posted events in the same platform and account", async () => {
  const a = await setup();
  const paid = pay("demo-paid", 120, { raw_status: "支付成功", funding_account_id: a.fund, source_account_id: "demo-a" });
  const closed = { ...paid, direction: "neutral", raw_status: "交易关闭" };
  await a.ingest("alipay", [paid]);
  await a.ingest("wechat", [closed]);
  await a.ingest("alipay", [{ ...closed, source_account_id: "demo-b" }, { ...closed, external_trade_no: "demo-new" }]);
  expect(a.raw("SELECT count(*) FROM source_records WHERE disposition = 'ignored'")).toEqual([[3]]);
  const payments = a.db.all("SELECT * FROM payments");
  const rows = ["交易关闭", "已关闭", "已取消", "已撤销"].map(raw_status => ({ ...closed, raw_status }));
  await a.ingest("alipay", rows);
  expect(a.raw(`SELECT disposition_reason, json_extract(revision_json, '$.before.raw_status')
    FROM source_records WHERE disposition = 'conflict'`)).toEqual(rows.map(() => ["source_status_changed", "支付成功"]));
  expect(await a.chunk(await a.create("alipay"), rows)).toMatchObject({ deduped_count: 4 });
  expect(a.db.all("SELECT * FROM payments")).toEqual(payments);
});

it("imports 2400 new payments in bounded chunks after 3000 committed payments", async () => {
  const a = await setup(true);
  for (const count of [3000, 2400]) {
    const id = await a.create("wechat");
    for (let i = 0; i < count; i += 50) {
      const rows = Array.from({ length: 50 }, (_, j) => pay(`demo-${count}-${i + j}`, 100 + j, {
        funding_account_id: a.fund, merchant_order_no: `order-${count}-${i + j}`,
      }));
      const start = performance.now();
      expect(await a.chunk(id, rows, i / 50)).toMatchObject({ accepted_count: 50 });
      expect(performance.now() - start).toBeLessThan(5000);
    }
    for (let i = 0; i <= count / 50; i++) if ((await a.step(id)).status === "committed") break;
    expect(a.raw("SELECT status, conflict_count FROM import_batches WHERE id = ?", id)).toEqual([["committed", 0]]);
    expect(a.raw("SELECT count(*) FROM payments WHERE import_batch_id = ? AND reconcile_status != 'draft_import'", id))
      .toEqual([[count]]);
  }
}, 90000);
