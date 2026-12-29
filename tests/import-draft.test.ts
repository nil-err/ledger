import { createHash } from "node:crypto";
import { writeFileSync } from "node:fs";
import { expect, it } from "vitest";
import { computeRequestHash } from "../src/ledger/idempotency";
import { createTestSeam } from "./helpers/seam";

const path = "/api/imports/batches";
const origin = "https://ledger.example.com";
const chunks = ["first", "second"].map(source_row_key => [{
  source_row_key, occurred_on: "2026-01-01", direction: "neutral", amount_cents: 0, raw_status: "交易关闭",
}]);

async function setup(manifest: object[][] = chunks, fileBacked = false) {
  const app = await createTestSeam({
    fileBacked,
    envOverrides: { PUBLIC_ORIGIN: origin, BOOTSTRAP_SECRET: "synthetic-bootstrap-for-local-testing" },
  });
  function post(url: string, body: object, headers: Record<string, string> = {}) {
    return app.fetch(url, { method: "POST", body: JSON.stringify(body),
      headers: { Origin: origin, "Sec-Fetch-Site": "same-origin", "Content-Type": "application/json", ...headers } });
  }
  const start = await post("/api/auth/bootstrap", { username: "demo", password: "synthetic-password", invite_code: "synthetic-bootstrap-for-local-testing" });
  const Cookie = start.headers.getSetCookie().find(s => s.includes("ledger_session="))!.split(";")[0]!;
  const me = await app.fetch("/api/web/me", { headers: { Cookie } });
  const { csrf_token, spaces } = await me.json<{ csrf_token: string; spaces: { id: string }[] }>();
  const web = { Cookie, "X-CSRF-Token": csrf_token };
  const other = (await (await post("/api/spaces", { name: "示例空间" }, web)).json<{ id: string }>()).id;
  const space_id = spaces[0]!.id;
  const meta = { space_id, source_platform: "demo", source_layer: "payer_channel", filename: "demo.csv" };
  const body = { ...meta, source_file_sha256: "a5891355d67e8622dfabcd9322ee700af5453aafc8bc7eebec02dcbfdba731bc", chunk_hashes: await Promise.all(manifest.map(computeRequestHash)) };
  const grant = { name: "示例导入", scopes: ["imports:draft"], space_id, request_hash: await computeRequestHash(body) };
  async function issue(input: object) {
    const res = await post("/api/tokens", input, web);
    expect(res.status).toBe(201);
    const { token, id } = await res.json<{ token: string; id: string }>();
    return { id, headers: { Authorization: "Bearer " + token } };
  }
  const full = (await issue({ name: "示例" })).headers;
  const issued = await issue(grant);
  const draft = { ...issued.headers, "Idempotency-Key": "demo-create" };
  function original(id: string, auth = issued.headers, value = "synthetic statement", space = space_id) {
    return app.fetch(path + "/" + id + "/original?space_id=" + space, { method: "PUT", body: value,
      headers: { ...auth, "Content-Type": "application/octet-stream" } });
  }
  async function create() {
    const res = await post(path, body, draft);
    expect(res.status, await res.clone().text()).toBe(201);
    return res.json<{ id: string; status: string }>();
  }
  return { ...app, body, meta, web, grant, full, draft, original, create, post, issue, space_id, other, issued };
}

it("persists one approved batch through concurrent creates and rollback on clean baseline schema", async () => {
  const a = await setup();
  expect((await a.post(path, a.meta, a.full)).status).toBe(201);
  const [one, two] = await Promise.all([a.create(), a.create()]);
  expect(two.id).toBe(one.id);
  const grants = () => a.db.all("SELECT * FROM import_draft_grants");
  const before = grants();
  expect(before).toMatchObject([{ batch_id: one.id, request_hash: a.grant.request_hash }]);
  expect(a.db.all("PRAGMA foreign_key_check")).toEqual([]);
  expect(grants()).toEqual(before);
  expect((await a.create()).id).toBe(one.id);
  expect((await a.post(path, a.body, a.issued.headers)).status).toBe(400);
  expect((await a.post(path, a.body, { ...a.draft, "Idempotency-Key": "other" })).status).toBe(409);
  expect((await a.post(path, { ...a.body, filename: "changed.csv" }, a.draft)).status).toBe(409);
  expect((await a.post(path, { ...a.body, chunk_hashes: [...a.body.chunk_hashes].reverse() }, a.draft)).status).toBe(409);
  expect((await a.post(path, { ...a.body, space_id: a.other }, a.draft)).status).toBe(403);
  expect((await a.post(path + "?space_id=" + a.other, a.body, a.draft)).status).toBe(400);
  expect((await a.post(path + "/" + one.id + "/rollback", {}, a.full)).status).toBe(200);
  a.clock.advanceByDays(8);
  expect(await a.create()).toMatchObject({ id: one.id, status: "rolled_back" });
  expect(a.db.value<number>("SELECT count(*) AS n FROM import_batches", "n")).toBe(2);
});

it("restricts draft PAT to the approved upload, including retries, MCP and missing chunks", async () => {
  const a = await setup();
  const { id } = await a.create();
  const url = path + "/" + id;
  const webUrl = "/api/spaces/" + a.space_id + "/import-batches/" + id;
  for (const action of ["commit", "rollback"]) {
    expect((await a.post(url + "/" + action, {}, a.draft)).status).toBe(403);
    expect((await a.post(webUrl + "/" + action, {}, { ...a.web, ...a.draft })).status).toBe(403);
    expect((await a.post("/mcp", { jsonrpc: "2.0", id: 1, method: "tools/call",
      params: { name: "manage_import_batch", arguments: { action, batch_id: id } } }, a.draft)).status).toBe(403);
  }
  expect((await a.fetch(path, { headers: a.draft })).status).toBe(403);
  expect((await a.post("/api/web/files", {}, a.draft)).status).toBe(403);
  const chunk = (chunk_index: number, rows = chunks[chunk_index], headers = a.issued.headers) =>
    a.post(url + "/chunks", { space_id: a.space_id, chunk_index, rows }, headers);
  expect((await chunk(0)).status).toBe(409);
  expect((await a.original(id, a.full)).status).toBe(403);
  expect((await a.original(id, a.issued.headers, "different")).status).toBe(409);
  expect((await a.original(id)).status).toBe(204);
  expect((await a.original(id)).status).toBe(204);
  expect((await a.original(id, a.issued.headers, "different")).status).toBe(409);
  for (const auth of [a.issued.headers, {}]) {
    expect((await a.fetch(url + "/original?space_id=" + a.space_id, { headers: auth })).ok).toBe(false);
  }
  expect((await a.fetch(url + "/original?space_id=" + a.other, { headers: a.full })).status).toBe(404);
  const file = await a.fetch(url + "/original?space_id=" + a.space_id, { headers: a.full });
  expect(file.headers.get("Cache-Control")).toContain("no-store");
  expect(file.headers.get("X-Content-SHA256")).toBe(a.body.source_file_sha256);
  expect(new TextDecoder().decode(await file.arrayBuffer())).toBe("synthetic statement");
  expect((await chunk(1, chunks[0])).status).toBe(409);
  expect((await chunk(2, chunks[0])).status).toBe(409);
  expect((await chunk(1, chunks[1], a.full)).status).toBe(403);
  expect((await chunk(1, chunks[1], (await a.issue(a.grant)).headers)).status).toBe(403);
  expect((await chunk(1)).status).toBe(200);
  expect(await (await chunk(1)).json()).toMatchObject({ idempotent_replay: true });
  expect((await a.post(webUrl + "/commit", {}, a.web)).status).toBe(409);
  expect((await a.post(url + "/commit", {}, a.full)).status).toBe(403);
  const mcp = await a.post("/mcp", { jsonrpc: "2.0", id: 2, method: "tools/call",
    params: { name: "manage_import_batch", arguments: { action: "commit", batch_id: id } } }, a.full);
  expect(await mcp.json()).toMatchObject({ result: { isError: true } });
  expect((await chunk(0)).status).toBe(200);
  expect(await (await a.post(webUrl + "/commit", {}, a.web)).json()).toMatchObject({ status: "committed", chunk_count: 2 });
});

it("denies mixed grants, removed membership, and revoked create and chunk retries", async () => {
  const a = await setup();
  for (const invalid of [{ scopes: ["imports:draft", "ledger:write"] }, { request_hash: undefined }, { space_id: undefined },
    { scopes: undefined }]) {
    expect((await a.post("/api/tokens", { ...a.grant, ...invalid }, a.web)).status).toBe(400);
  }
  const { id } = await a.create();
  const upload = () => a.post(path + "/" + id + "/chunks", { space_id: a.space_id, chunk_index: 0, rows: chunks[0] }, a.draft);
  a.db.run("UPDATE users SET default_space_id = ?", a.other);
  a.db.run("DELETE FROM space_members WHERE space_id = ?", a.space_id);
  expect((await upload()).status).toBe(403);
  expect((await a.post(path, a.body, a.draft)).status).toBe(403);
  a.db.run("INSERT INTO space_members SELECT id, created_by_user_id, 'owner', created_at FROM spaces WHERE id = ?", a.space_id);
  expect((await a.fetch("/api/tokens/" + a.issued.id, { method: "DELETE",
    headers: { ...a.web, Origin: origin, "Sec-Fetch-Site": "same-origin" } })).status).toBe(204);
  expect((await upload()).status).toBe(401);
  expect((await a.post(path, a.body, a.draft)).status).toBe(401);
  expect(a.db.value<number>("SELECT chunk_count FROM import_batches", "chunk_count")).toBe(0);
});

it("supports keyed regular PAT retries and rejects changing the request under one key", async () => {
  const a = await setup();
  const headers = { ...a.full, "Idempotency-Key": "demo" };
  const first = await a.post(path, a.meta, headers);
  expect(first.status).toBe(201);
  expect(await (await a.post(path, a.meta, headers)).json()).toEqual(await first.json());
  expect((await a.post(path, { ...a.meta, filename: "changed.csv" }, headers)).status).toBe(409);
  const second = await a.issue({ name: "另一成员" });
  a.db.tx(() => {
    a.db.run("INSERT INTO users (id, display_name, created_at, updated_at) VALUES ('second', '示例', ?, ?)", a.clock.nowIso(), a.clock.nowIso());
    a.db.run("INSERT INTO space_members VALUES (?, 'second', 'member', ?)", a.space_id, a.clock.nowIso());
    a.db.run("UPDATE personal_access_tokens SET user_id = 'second' WHERE id = ?", second.id);
  });
  expect((await a.post(path, a.meta, { ...second.headers, "Idempotency-Key": "demo" })).status).toBe(403);
});

it("binds monthly confirmation to the space, evidence and live membership", async () => {
  const a = await setup();
  const route = (id: string) => "/api/spaces/" + id + "/monthly/2026-03";
  const url = route(a.space_id);
  const evidence = { sources: [{ source_platform: "demo", source_account_id: "demo-source",
    currency: "CNY", source_layer: "payer_channel", count: 1, amount_cents: 99, reference: "demo" }] };
  const preview = await a.post(url + "/preview", evidence, a.web);
  expect(preview.status).toBe(200);
  const { preview_hash } = await preview.json<{ preview_hash: string }>();
  const body = { ...evidence, preview_hash };
  expect((await a.post(url + "/confirm", { preview_hash }, a.web)).status).toBe(409);
  expect((await a.post(route(a.other) + "/confirm", body, a.web)).status).toBe(409);
  expect((await a.post(url + "/confirm", body, { ...a.web, ...a.draft })).status).toBe(403);
  const first = await a.post(url + "/confirm", body, a.web);
  expect(await first.json()).toMatchObject({ version: 1, after: { wallet_covered: false, bank_balanced: false } });
  expect((await a.post(url + "/confirm", body, a.web)).status).toBe(409);
  expect((await a.fetch(route(a.other) + "?version=1", { headers: a.web })).status).toBe(404);
  const next = await (await a.post(url + "/preview", {}, a.web)).json<{ preview_hash: string }>();
  a.db.run("UPDATE users SET default_space_id = ?", a.other);
  a.db.run("DELETE FROM space_members WHERE space_id = ?", a.space_id);
  expect((await a.post(url + "/confirm", { preview_hash: next.preview_hash }, a.web)).status).toBe(403);
  expect((await a.fetch(url + "?version=1", { headers: a.web })).status).toBe(403);
  expect(a.db.value<number>("SELECT COUNT(*) AS n FROM monthly_reports", "n")).toBe(1);
});

async function daySetup(manifest: object[][] = chunks) {
  const a = await setup(manifest);
  const root = "/api/spaces/" + a.space_id;
  const base = root + "/reconciliation";
  const day = base + "/day/2026-01-01";
  const grants = base + "/grants";
  const body = { expires_in_days: 1 };
  expect((await a.post(grants, body, a.web)).status).toBe(404);
  expect((await a.fetch(day)).status).toBe(404);
  a.env.RECONCILIATION_DAY_ENABLED = "true";
  const issue = async () => {
    // Day grants are Reauth-protected; re-open the 10-minute window (the clock may have advanced).
    expect((await a.post("/api/auth/reauth", { password: "synthetic-password" }, a.web)).status).toBe(200);
    const res = await a.post(grants, body, a.web);
    expect(res.status).toBe(201);
    const { id, token } = await res.json<{ id: string; token: string }>();
    return { id, headers: { Authorization: "Bearer " + token } };
  };
  const { id, headers } = await issue();
  async function read(url = day) {
    const res = await a.fetch(url, { headers });
    expect(res.status).toBe(200);
    expect(res.headers.get("Cache-Control")).toBe("no-store");
    return res.json();
  }
  return { ...a, root, day, grants, headers, id, issueDay: issue, read };
}

it("isolates the day grant from Web, PAT, MCP, other spaces and other credentials", async () => {
  const a = await daySetup();
  const { day, headers, grants } = a;
  expect(await a.read()).toEqual({ date: "2026-01-01", coverage: "unknown", has_pending: false });
  for (const h of [a.web, a.full, a.draft, {}, { ...headers, ...a.web }]) {
    expect((await a.fetch(day, { headers: h })).status).toBe(401);
  }
  expect((await a.fetch(day.replace(a.space_id, a.other), { headers })).status).toBe(401);
  expect((await a.fetch(day.replace("01-01", "02-29"), { headers })).status).toBe(400);
  expect((await a.fetch(day + "?include=amount", { headers })).status).toBe(400);
  expect((await a.fetch(day, { method: "HEAD", headers })).status).toBe(405);
  for (const url of [path, "/api/tokens", "/api/web/me", a.root + "/monthly/2026-01", "/api/auth/options"]) {
    expect((await a.fetch(url, { headers })).status).toBe(403);
  }
  for (const url of ["/mcp", "/api/web/files", path, grants, day]) {
    expect((await a.post(url, {}, { ...headers, ...a.web })).status).toBe(403);
  }
  for (const body of [{}, { expires_in_days: 0 }, { expires_in_days: 1, scopes: ["ledger:read"] }]) {
    expect((await a.post(grants, body, a.web)).status).toBe(400);
  }
  expect((await a.post(grants, { expires_in_days: 1 }, { Cookie: a.web.Cookie })).status).toBe(403);
  const revoke = (url: string) => a.fetch(url + "/" + a.id, { method: "DELETE",
    headers: { ...a.web, Origin: origin, "Sec-Fetch-Site": "same-origin" } });
  expect((await revoke(grants.replace(a.space_id, a.other))).status).toBe(404);
  a.env.RECONCILIATION_DAY_ENABLED = "false";
  expect((await a.fetch(day, { headers })).status).toBe(404);
  expect((await revoke(grants)).status).toBe(204);
  a.env.RECONCILIATION_DAY_ENABLED = "true";
  expect((await a.fetch(day, { headers })).status).toBe(401);
  const expiring = await a.issueDay();
  a.clock.advanceByDays(1);
  expect((await a.fetch(day, { headers: expiring.headers })).status).toBe(401);
  const removed = await a.issueDay();
  a.db.run("UPDATE spaces SET status='deleting' WHERE id=?", a.space_id);
  expect((await a.fetch(day, { headers: removed.headers })).status).toBe(401);
  a.db.run("UPDATE spaces SET status='active' WHERE id=?", a.space_id);
  a.db.run("UPDATE users SET default_space_id=?", a.other);
  a.db.run("DELETE FROM space_members WHERE space_id=?", a.space_id);
  expect((await a.fetch(day, { headers: removed.headers })).status).toBe(401);
  expect((await a.post(grants, { expires_in_days: 1 }, a.web)).status).toBe(403);
});

it("separates source-day review from confirmed coverage and refuses incomplete imports", async () => {
  const source = { source_account_id: "demo-source", occurred_on: "2026-01-01", amount_cents: 99,
    direction: "expense", counterparty_name: "示例商户", external_trade_no: "example", source_row_key: "example" };
  const manifest = [[source], [{ ...chunks[1]![0]!, source_account_id: "demo-source", occurred_on: "2026-01-02" }]];
  const a = await daySetup(manifest);
  const { id } = await a.create();
  expect((await a.original(id)).status).toBe(204);
  const chunk = (chunk_index: number) => a.post(path + "/" + id + "/chunks",
    { space_id: a.space_id, chunk_index, rows: manifest[chunk_index] }, a.issued.headers);
  expect((await chunk(0)).status).toBe(200);
  expect(await a.read()).toEqual({ date: "2026-01-01", coverage: "partial", has_pending: false });
  expect((await chunk(1)).status).toBe(200);
  // P0-2: Formal import commit is strictly restricted to Web Session (rejects even ledger:write PAT)
  expect((await a.post(path + "/" + id + "/commit", {}, a.full)).status).toBe(403);
  expect((await a.post(a.root + "/import-batches/" + id + "/commit", {}, a.web)).status).toBe(200);
  const pending = { date: "2026-01-01", coverage: "partial", has_pending: true };
  expect(await a.read()).toEqual(pending);
  const monthly = a.root + "/monthly/2026-01";
  const evidence = { sources: [{ source_platform: "demo", source_account_id: "demo-source", currency: "CNY",
    source_layer: "payer_channel", count: 2, amount_cents: 99, reference: "demo" }] };
  const preview = await a.post(monthly + "/preview", evidence, a.web);
  const { preview_hash } = await preview.json<{ preview_hash: string }>();
  expect(await a.read()).toEqual(pending);
  expect((await a.post(monthly + "/confirm", { ...evidence, preview_hash }, a.web)).status).toBe(200);
  expect(await a.read()).toEqual({ ...pending, coverage: "complete" });
  expect(await a.read(a.day.slice(0, -1) + "2")).toEqual({ date: "2026-01-02", coverage: "complete", has_pending: false });
  expect(await a.read(a.day.slice(0, -1) + "3"))
    .toEqual({ date: "2026-01-03", coverage: "unknown", has_pending: false });
  const otherGrant = await a.post(a.grants.replace(a.space_id, a.other), { expires_in_days: 1 }, a.web);
  const { token } = await otherGrant.json<{ token: string }>();
  const otherDay = await a.fetch(a.day.replace(a.space_id, a.other), { headers: { Authorization: "Bearer " + token } });
  expect(await otherDay.json()).toEqual({ date: pending.date, coverage: "unknown", has_pending: false });

  // L-09: A draft batch in another month (2026-02) does NOT break 2026-01's confirmed coverage;
  // a draft batch containing a row in 2026-01 DOES downgrade 2026-01 until rolled back.
  const otherMonthDraft = await (await a.post(path, a.meta, a.full)).json<{ id: string }>();
  expect((await a.post(path + "/" + otherMonthDraft.id + "/chunks", {
    space_id: a.space_id, chunk_index: 0,
    rows: [{ source_row_key: "feb-draft", occurred_on: "2026-02-05", direction: "neutral", amount_cents: 0, raw_status: "交易关闭" }],
  }, a.full)).status).toBe(200);
  expect(await a.read()).toEqual({ ...pending, coverage: "complete" });
  expect((await a.post(path + "/" + otherMonthDraft.id + "/rollback", {}, a.full)).status).toBe(200);

  const sameMonthDraft = await (await a.post(path, a.meta, a.full)).json<{ id: string }>();
  expect((await a.post(path + "/" + sameMonthDraft.id + "/chunks", {
    space_id: a.space_id, chunk_index: 0,
    rows: [{ source_row_key: "jan-draft", occurred_on: "2026-01-15", direction: "neutral", amount_cents: 0, raw_status: "交易关闭" }],
  }, a.full)).status).toBe(200);
  expect(await a.read()).toEqual(pending);
  expect((await a.post(path + "/" + sameMonthDraft.id + "/rollback", {}, a.full)).status).toBe(200);
  expect(await a.read()).toEqual({ ...pending, coverage: "complete" });
  const queue = a.root + "/review-queue";
  const response = await a.fetch(queue + "?sources=1", { headers: a.web });
  const { payments } = await response.json<{ payments: { payment_id: string; version: number; source_account_ids: string[] }[] }>();
  expect(payments).toMatchObject([{ source_account_ids: ["demo-source"] }]);
  const created = await a.post(a.root + "/accounts", {
    name: "Demo", account_kind: "funding_account", funding_subtype: "debit_card",
  }, a.web);
  const { account } = await created.json<{ account: { id: string } }>();
  const fund = { action: "fund", remember: false, account_id: account.id,
    rows: payments.map(p => ({ id: p.payment_id, version: p.version })) };
  for (const headers of [a.headers, a.draft, a.full]) {
    expect((await a.post(queue + "/confirm", fund, { ...a.web, ...headers })).status).toBe(403);
  }
  const funded = await a.post(queue + "/confirm", fund, a.web);
  expect(funded.status, await funded.clone().text()).toBe(200);
  expect(await a.read()).toEqual({ ...pending, coverage: "complete", has_pending: false });
  expect(await (await a.post(monthly + "/preview", evidence, a.web)).json()).toMatchObject({
    before: { version: 1, report: { pending: true } },
    after: { pending: false, bank_balanced: false, balances: [{ debit_cents: 99 }] },
    expense_delta_base_cents: 0,
  });
  // An independent item review must survive a reconciled payment.
  a.db.run("UPDATE order_items SET reconcile_status='needs_review' WHERE import_batch_id=?", id);
  expect(await a.read()).toEqual({ ...pending, coverage: "complete" });
  expect(await (await a.post(monthly + "/preview", evidence, a.web)).json()).toMatchObject({
    after: { pending: true, sources: [{ pending: 1, pending_cents: 99 }] },
  });
  a.db.run("UPDATE order_items SET reconcile_status='reconciled' WHERE import_batch_id=?", id);
  // Simulate a legacy import without a verified manifest, despite matching monthly totals.
  a.db.run("DELETE FROM import_draft_grants WHERE batch_id=?", id);
  expect(await a.read()).toEqual({ ...pending, has_pending: false });
});

it("writes originals atomically to FileObjectStore, detects corruption, and cleans unreferenced originals on rollback (L-10)", async () => {
  const a = await setup();
  const { id } = await a.create();
  const base = "/api/spaces/" + a.space_id + "/import-batches/" + id;
  const download = () => a.fetch(base + "/original", { headers: a.web });
  expect((await download()).status).toBe(404);
  expect((await a.post(base + "/commit", {}, a.web)).status).toBe(409);
  expect((await a.original(id)).status).toBe(204);
  expect((await a.original(id)).status).toBe(204);
  expect(a.objects.stat(a.body.source_file_sha256)).not.toBeNull();
  expect((await download()).status).toBe(200);

  // Tamper the object on disk -> integrity check rejects corrupted download with 409
  const objPath = a.objects.pathFor(a.body.source_file_sha256);
  writeFileSync(objPath, "corrupted statement");
  expect((await download()).status).toBe(409);
  writeFileSync(objPath, "synthetic statement");
  expect((await download()).status).toBe(200);

  // Rollback removes unreferenced object from disk immediately (L-10)
  expect((await a.post(base + "/rollback", {}, a.web)).status).toBe(200);
  expect(a.objects.stat(a.body.source_file_sha256)).toBeNull();
  expect((await download()).status).toBe(404);

  // Non-member is blocked with 403
  a.db.run("UPDATE users SET default_space_id = ?", a.other);
  a.db.run("DELETE FROM space_members WHERE space_id = ?", a.space_id);
  expect((await download()).status).toBe(403);
});

it("requires same-origin CSRF, exact manifest and complete original for Web uploads", async () => {
  const a = await setup();
  const base = "/api/spaces/" + a.space_id + "/import-batches";
  const auth = { ...a.web, "Idempotency-Key":"test-web" };
  expect((await a.post(base, a.body, { ...auth, "X-CSRF-Token": "" })).status).toBe(403);
  expect((await a.post(base, { ...a.body, password: "forbidden" }, auth)).status).toBe(400);
  const created = await a.post(base, a.body, auth);
  expect(created.status).toBe(201);
  const { id } = await created.json<{id: string}>();
  const url = base + "/" + id;
  const headers = { ...a.web, Origin: origin, "Sec-Fetch-Site":"same-origin", "Content-Type":"application/octet-stream" };
  const put = (extra: Record<string,string>) => a.fetch(url + "/original", {
    method:"PUT", headers: { ...headers, ...extra }, body:"synthetic statement",
  });
  expect((await put({ Origin:"https://other.example.com" })).status).toBe(403);
  expect((await put({ "X-CSRF-Token":"" })).status).toBe(403);
  expect((await put({})).status).toBe(204);
  expect((await a.post(url + "/chunks", { chunk_index: 0, rows: [{ zip_password: "forbidden" }] }, a.web)).status).toBe(400);
  expect((await a.post(url + "/chunks", { chunk_index: 0, rows: chunks[1] }, a.web)).status).toBe(409);
  expect((await a.post(url + "/chunks", { chunk_index: 0, rows: chunks[0] }, a.web)).status).toBe(200);
  expect((await a.post(url + "/commit", {}, a.web)).status).toBe(409);
  expect((await a.post(url + "/chunks", { chunk_index: 1, rows: chunks[1] }, a.web)).status).toBe(200);
  expect((await a.post(url + "/commit", { batch_size: 301 }, a.web)).status).toBe(400);
  expect((await a.post(url + "/commit", { batch_size: 300 }, a.web)).status).toBe(200);
  expect((await put({})).status).toBe(409);
});

// LEDGER_COMMIT_BENCH=1 pnpm exec vitest run tests/import-draft.test.ts -t "Web commit benchmark"
it.runIf(process.env.LEDGER_COMMIT_BENCH === "1")("Web commit benchmark with two file-backed batches", async () => {
  const a = await setup(chunks, true);
  const base = "/api/spaces/" + a.space_id + "/import-batches";
  for (const [platform, count] of [["alipay", 3000], ["wechat", 2400]] as const) {
    const rows = Array.from({ length: count }, (_, i) => {
      const refund = i % 12 === 11;
      const key = platform + (refund ? "R" : "") + i;
      return {
        source_row_key: key, external_trade_no: key, merchant_order_no: key, counterparty_name: "示例商户",
        amount_cents: i % 12 >= 10 ? 500 : 100,
        ...(refund ? { direction: "refund", occurred_on: "2026-06-10",
          original_external_order_no: i % 120 === 11 ? "missing" : platform + (i - 1) }
          : { direction: "expense", occurred_on: "2026-06-01",
            ...(i % 12 === 10 ? { raw_status: i % 120 === 10 ? "退款" : "已支付" } : {}) }),
      };
    });
    const parts = Array.from({ length: count / 50 }, (_, i) => rows.slice(i * 50, i * 50 + 50));
    const original = rows.map(r => [r.source_row_key, r.direction, r.amount_cents].join(",")).join("\n");
    const created = await a.post(base, {
      ...a.meta, source_platform: platform, source_file_sha256: createHash("sha256").update(original).digest("hex"),
      chunk_hashes: await Promise.all(parts.map(computeRequestHash)),
    }, { ...a.web, "Idempotency-Key": "demo-" + platform });
    expect(created.status).toBe(201);
    const { id } = await created.json<{ id: string }>();
    const url = base + "/" + id;
    expect((await a.fetch(url + "/original", { method: "PUT", body: original, headers: {
      ...a.web, Origin: origin, "Sec-Fetch-Site": "same-origin", "Content-Type": "application/octet-stream",
    } })).status).toBe(204);
    for (const [chunk_index, rows] of parts.entries()) {
      expect((await a.post(url + "/chunks", { chunk_index, rows }, a.web)).status).toBe(200);
    }
    const start = performance.now();
    for (let offset = 0; offset < count; offset += 250) {
      const response = await a.post(url + "/commit", { batch_size: 250 }, a.web);
      expect(await response.json()).toMatchObject({
        status: offset + 250 >= count ? "committed" : "committing", processed_count: Math.min(offset + 250, count),
      });
    }
    const elapsed = performance.now() - start;
    console.log(platform, count, Math.round(elapsed), "ms");
    expect(elapsed).toBeLessThan(15_000);
    expect(a.db.get("SELECT needs_review_count, conflict_count FROM import_batches WHERE id = ?", id))
      .toEqual({ needs_review_count: count - count * 9 / 120, conflict_count: 0 });
    const matches = a.db.all(`SELECT r.external_refund_no, r.match_status, o.external_order_no
      FROM refunds r LEFT JOIN order_items i ON i.id = COALESCE(r.order_item_id, r.candidate_order_item_id)
      LEFT JOIN orders o ON o.id = i.order_id WHERE r.import_batch_id = ? ORDER BY r.rowid`, id);
    expect(matches).toEqual(rows.flatMap((row, i) => {
      if (row.direction !== "refund") return [];
      const candidate = platform === "alipay" && i === 11;
      const matched = i % 120 !== 11;
      return [{ external_refund_no: row.external_trade_no, match_status: matched ? "matched" : candidate ? "candidate" : "unmatched",
        external_order_no: matched || candidate ? platform + (i - 1) : null }];
    }));
  }
}, 120_000);
