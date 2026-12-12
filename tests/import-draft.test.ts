import { FakeObjectStorage } from "./helpers/fake-object-storage";
import { FakeClock } from "../src/platform/clock";
import { reset } from "cloudflare:test";
import { afterEach, expect, it } from "vitest";
import { computeRequestHash } from "../src/ledger/idempotency";
import { applyMigrations } from "../src/platform/d1";
import { createTestSeam } from "./helpers/seam";

const path = "/api/imports/batches";
const origin = "https://ledger.example.com";
const chunks = ["first", "second"].map(source_row_key => [{
  source_row_key, occurred_on: "2026-01-01", direction: "neutral", amount_cents: 0, raw_status: "交易关闭",
}]);

afterEach(async () => { await reset(); });

async function setup(upgrade = false, manifest: object[][] = chunks, objects?: FakeObjectStorage) {
  const app = await createTestSeam({ ...(objects ? { objectStorage: objects } : {}), ...(upgrade ? { upToPrefix: "0011" } : {}),
    envOverrides: { PUBLIC_ORIGIN: origin, BOOTSTRAP_SECRET: "synthetic-bootstrap-for-local-testing" } });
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
  if (upgrade) {
    expect((await post(path, meta, full)).status).toBe(201);
    expect((await applyMigrations(app.db, app.migrations, { upToPrefix: "0012" })).applied)
      .toEqual(["0012_import_draft_grants.sql"]);
    expect((await app.db.prepare("PRAGMA foreign_key_check").all()).results).toEqual([]);
  }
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

it("upgrades populated 0011 and persists one approved batch through concurrent creates and rollback", async () => {
  const a = await setup(true);
  const [one, two] = await Promise.all([a.create(), a.create()]);
  expect(two.id).toBe(one.id);
  const grants = () => a.db.prepare("SELECT * FROM import_draft_grants").all().then(result => result.results);
  const before = await grants();
  expect(before).toMatchObject([{ batch_id: one.id, request_hash: a.grant.request_hash }]);
  expect((await applyMigrations(a.db, a.migrations, { upToPrefix: "0013" })).applied).toEqual(["0013_source_versions.sql"]);
  expect((await applyMigrations(a.db, a.migrations, { upToPrefix: "0014" })).applied).toEqual(["0014_monthly_reports.sql"]);
  expect((await applyMigrations(a.db, a.migrations, { upToPrefix: "0019" })).applied).toEqual(["0019_review_center.sql"]);
  expect((await applyMigrations(a.db, a.migrations)).applied).toEqual(["0020_reconciliation_day_grants.sql", "0021_import_originals.sql"]);
  expect((await applyMigrations(a.db, a.migrations)).applied).toEqual([]);
  expect((await a.db.prepare("PRAGMA foreign_key_check").all()).results).toEqual([]);
  expect(await grants()).toEqual(before);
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
  expect(await a.db.prepare("SELECT count(*) AS n FROM import_batches").first("n")).toBe(2);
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
  expect((await a.post("/api/files/presign", {}, a.draft)).status).toBe(403);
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
  expect((await a.post(url + "/commit", {}, a.full)).status).toBe(409);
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
  await a.db.prepare("UPDATE users SET default_space_id = ?").bind(a.other).run();
  await a.db.prepare("DELETE FROM space_members WHERE space_id = ?").bind(a.space_id).run();
  expect((await upload()).status).toBe(403);
  expect((await a.post(path, a.body, a.draft)).status).toBe(403);
  await a.db.prepare("INSERT INTO space_members SELECT id, created_by_user_id, 'owner', created_at FROM spaces WHERE id = ?")
    .bind(a.space_id).run();
  expect((await a.fetch("/api/tokens/" + a.issued.id, { method: "DELETE",
    headers: { ...a.web, Origin: origin, "Sec-Fetch-Site": "same-origin" } })).status).toBe(204);
  expect((await upload()).status).toBe(401);
  expect((await a.post(path, a.body, a.draft)).status).toBe(401);
  expect(await a.db.prepare("SELECT chunk_count FROM import_batches").first("chunk_count")).toBe(0);
});

it("supports keyed regular PAT retries and rejects changing the request under one key", async () => {
  const a = await setup();
  const headers = { ...a.full, "Idempotency-Key": "demo" };
  const first = await a.post(path, a.meta, headers);
  expect(first.status).toBe(201);
  expect(await (await a.post(path, a.meta, headers)).json()).toEqual(await first.json());
  expect((await a.post(path, { ...a.meta, filename: "changed.csv" }, headers)).status).toBe(409);
  const second = await a.issue({ name: "另一成员" });
  await a.db.batch([
    a.db.prepare("INSERT INTO users (id, display_name, created_at, updated_at) VALUES ('second', '示例', ?, ?)")
      .bind(a.clock.nowIso(), a.clock.nowIso()),
    a.db.prepare("INSERT INTO space_members VALUES (?, 'second', 'member', ?)").bind(a.space_id, a.clock.nowIso()),
    a.db.prepare("UPDATE personal_access_tokens SET user_id = 'second' WHERE id = ?").bind(second.id),
  ]);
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
  await a.db.prepare("UPDATE users SET default_space_id = ?").bind(a.other).run();
  await a.db.prepare("DELETE FROM space_members WHERE space_id = ?").bind(a.space_id).run();
  expect((await a.post(url + "/confirm", { preview_hash: next.preview_hash }, a.web)).status).toBe(403);
  expect((await a.fetch(url + "?version=1", { headers: a.web })).status).toBe(403);
  expect(await a.db.prepare("SELECT COUNT(*) FROM monthly_reports").raw()).toEqual([[1]]);
});

async function daySetup(manifest: object[][] = chunks) {
  const a = await setup(false, manifest);
  const root = "/api/spaces/" + a.space_id;
  const base = root + "/reconciliation";
  const day = base + "/day/2026-01-01";
  const grants = base + "/grants";
  const body = { expires_in_days: 1 };
  expect((await a.post(grants, body, a.web)).status).toBe(404);
  expect((await a.fetch(day)).status).toBe(404);
  a.env.RECONCILIATION_DAY_ENABLED = "true";
  const issue = async () => {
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
  for (const url of ["/mcp", "/api/files/presign", path, grants, day]) {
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
  await a.db.prepare("UPDATE spaces SET status='deleting' WHERE id=?").bind(a.space_id).run();
  expect((await a.fetch(day, { headers: removed.headers })).status).toBe(401);
  await a.db.prepare("UPDATE spaces SET status='active' WHERE id=?").bind(a.space_id).run();
  await a.db.prepare("UPDATE users SET default_space_id=?").bind(a.other).run();
  await a.db.prepare("DELETE FROM space_members WHERE space_id=?").bind(a.space_id).run();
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
  expect((await a.post(path + "/" + id + "/commit", {}, a.full)).status).toBe(200);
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

  // A new draft can contain missing rows for any day. Rolling it back restores coverage.
  const draft = await a.post(path, a.meta, a.full);
  const batch = await draft.json<{ id: string }>();
  expect(await a.read()).toEqual(pending);
  expect((await a.post(path + "/" + batch.id + "/rollback", {}, a.full)).status).toBe(200);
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
  await a.db.prepare("UPDATE order_items SET reconcile_status='needs_review' WHERE import_batch_id=?").bind(id).run();
  expect(await a.read()).toEqual({ ...pending, coverage: "complete" });
  expect(await (await a.post(monthly + "/preview", evidence, a.web)).json()).toMatchObject({
    after: { pending: true, sources: [{ pending: 1, pending_cents: 99 }] },
  });
  await a.db.prepare("UPDATE order_items SET reconcile_status='reconciled' WHERE import_batch_id=?").bind(id).run();
  // Simulate a legacy import without a verified manifest, despite matching monthly totals.
  await a.db.prepare("DELETE FROM import_draft_grants WHERE batch_id=?").bind(id).run();
  expect(await a.read()).toEqual({ ...pending, has_pending: false });
});

it("recovers a failed private object write, verifies retries and keeps the original after rollback", async () => {
  class Objects extends FakeObjectStorage {
    available = false;
    async fetch(request: Request) {
      if (!this.available) return new Response(null, { status: 503 });
      const { status } = await this.executePresignedPut(request.url, Object.fromEntries(request.headers),
        new Uint8Array(await request.arrayBuffer()));
      return new Response(null, { status });
    }
  }
  const objects = new Objects(new FakeClock());
  const a = await setup(false, chunks, objects);
  const { id } = await a.create();
  const base = "/api/spaces/" + a.space_id + "/import-batches/" + id;
  const download = () => a.fetch(base + "/original", { headers: a.web });
  expect((await a.original(id)).status).toBe(503);
  expect((await download()).status).toBe(404);
  expect((await a.post(base + "/commit", {}, a.web)).status).toBe(409);
  objects.available = true;
  expect((await a.original(id)).status).toBe(204);
  expect((await a.original(id)).status).toBe(204);
  const key = "spaces/" + a.space_id + "/imports/" + id + "/" + a.body.source_file_sha256;
  expect(objects.keys()).toEqual([key]);
  expect((await a.post(base + "/rollback", {}, a.web)).status).toBe(200);
  expect((await download()).status).toBe(200);
  expect(await a.db.prepare("SELECT COUNT(*) AS n FROM file_gc_jobs").first("n")).toBe(0);
  await objects.putRawObject(key, new TextEncoder().encode("corrupted statement"));
  expect((await download()).status).toBe(409);
  await a.db.prepare("UPDATE users SET default_space_id = ?").bind(a.other).run();
  await a.db.prepare("DELETE FROM space_members WHERE space_id = ?").bind(a.space_id).run();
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
  expect((await a.post(url + "/commit", {}, a.web)).status).toBe(200);
  expect((await put({})).status).toBe(409);
});
