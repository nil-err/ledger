import { createHash } from "node:crypto";
import { copyFileSync, mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { DatabaseSync } from "node:sqlite";
import { expect, it } from "vitest";
import { loadMigrationFilesFromDir } from "../tests/helpers/migrations-loader";
import { applyMigrations } from "../src/platform/d1";
import { binding, migrate } from "./database";
import { openLedger } from "./server";
import { verifyBackup } from "./verify";
import { PrivateObjects } from "./objects";

const origin = "https://ledger.example.com:8443";
const config = { TOTP_KEY: crypto.randomUUID(), PUBLIC_ORIGIN: origin, JWT_SIGNING_SECRET: crypto.randomUUID(), BOOTSTRAP_INVITE_CODE: crypto.randomUUID() };

it("upgrades a populated prefix, rolls back deferred failures and rejects downgrades", async () => {
  using db = new DatabaseSync(":memory:");
  const adapter = binding(db);
  const files = await loadMigrationFilesFromDir("migrations");
  await applyMigrations(adapter, files, { upToPrefix: "0011" });
  db.exec(`INSERT OR REPLACE INTO _batch_guard VALUES (1,1);
    INSERT INTO users (id, display_name, created_at, updated_at)
    VALUES ('synthetic', 'demo', '2026-05-01T00:00:00.000Z', '2026-05-01T00:00:00.000Z')`);
  expect((await migrate(db)).applied).toEqual(files.slice(11).map(file => file.name));
  expect((await migrate(db)).applied).toEqual([]);
  expect(db.prepare("SELECT id FROM users").get()?.id).toBe("synthetic");
  db.exec("CREATE TABLE child (parent REFERENCES _batch_guard(id) DEFERRABLE INITIALLY DEFERRED)");
  await expect(adapter.batch([adapter.prepare("INSERT INTO child VALUES (2)")])).rejects.toThrow(/FOREIGN KEY/);
  expect(db.prepare("SELECT * FROM child").get()).toBeUndefined();
  await expect(applyMigrations(adapter, [{ name: "9999_bad.sql", sql: "DELETE FROM _batch_guard; INVALID" }]))
    .rejects.toThrow();
  expect(db.prepare("SELECT ok FROM _batch_guard").get()?.ok).toBe(1);
  db.exec("INSERT INTO d1_migrations(name) VALUES('9999_future.sql')");
  await expect(migrate(db)).rejects.toThrow(/history/);
});

it("fails closed before bootstrap", async () => {
  await expect(openLedger(":memory:", { ...config, PUBLIC_ORIGIN: "http://example.com" })).rejects.toThrow();
  await expect(openLedger(":memory:", { ...config, BOOTSTRAP_INVITE_CODE: "" })).rejects.toThrow(/bootstrap/);
  await expect(openLedger(":memory:", { ...config, TOTP_KEY: "" })).rejects.toThrow(/TOTP/);
});

it("serves OAuth, MCP and private attachments across restart and cold restore", async ({ onTestFinished }) => {
  const root = mkdtempSync(join(tmpdir(), "ledger-"));
  const file = join(root, "ledger.sqlite");
  let ledger: Awaited<ReturnType<typeof openLedger>> | undefined;
  let local = "";
  async function start(path: string) {
    ledger = await openLedger(path, config);
    await new Promise<void>(resolve => ledger!.server.listen(0, "127.0.0.1", resolve));
    const address = ledger.server.address();
    if (!address || typeof address === "string") throw new Error("No listener");
    local = "http://127.0.0.1:" + address.port;
  }
  onTestFinished(async () => {
    await ledger?.close();
    rmSync(root, { recursive: true });
  });
  const send = (path: string, init: RequestInit = {}) => {
    const url = new URL(path, origin);
    expect(url.origin).toBe(origin);
    return fetch(local + url.pathname + url.search, { redirect: "manual", ...init });
  };
  const post = (path: string, data: object, headers: Record<string, string> = {}) =>
    send(path, { method: "POST", headers: { origin, "sec-fetch-site": "same-origin",
      "content-type": "application/json", ...headers }, body: JSON.stringify(data) });
  async function session(response: Response) {
    expect(response.status).toBe(200);
    const cookies = response.headers.getSetCookie();
    expect(cookies.length).toBe(1);
    const cookie = cookies.find(c => c.includes("ledger_session="))!.split(";")[0]!;
    const me = await send("/api/web/me", { headers: { cookie } });
    const info = await me.json<{ csrf_token: string; spaces: { id: string; kind: string }[]; user: { is_admin: boolean } }>();
    return { headers: { cookie, "x-csrf-token": info.csrf_token }, space: info.spaces[0]!.id, info };
  }
  const bootstrap = (username: string, invite_code = config.BOOTSTRAP_INVITE_CODE) =>
    post("/api/auth/bootstrap", { username, password: "synthetic-password", invite_code });
  await start(file);
  expect((await send("/health")).status).toBe(200);
  expect(await (await send("/")).text()).toContain("assets/index-");
  expect((await send("/api/web/me")).status).toBe(401);
  expect((await bootstrap("admin", "wrong")).status).toBe(403);
  expect((await post("/api/auth/bootstrap", {}, { origin: "https://example.com",
    "x-forwarded-host": "example.com" })).status).toBe(403);
  const attempts = await Promise.all([bootstrap("admin"), bootstrap("other-admin")]);
  expect(attempts.map(result => result.status).sort()).toEqual([200, 409]);
  const { headers, space, info } = await session(attempts.find(result => result.ok)!);
  expect(info.user.is_admin).toBe(true);
  expect(info.spaces).toMatchObject([{ kind: "personal" }]);
  expect((await bootstrap("admin")).status).toBe(409);
  const pat = await post("/api/tokens", { name: "example", scopes: ["ledger:read"] }, headers);
  const { token } = await pat.json<{ token: string }>();
  const rpc = { jsonrpc: "2.0", id: 1, method: "tools/list" };
  expect((await post("/mcp", rpc)).status).toBe(401);
  const tools = await post("/mcp", rpc, { authorization: "Bearer " + token });
  expect(await tools.json()).toHaveProperty("result.tools");
  const base = "/api/spaces/" + space;
  const account = await post(base + "/accounts", { name: "合成账户", currency: "CNY",
    account_kind: "funding_account", funding_subtype: "debit_card" }, headers);
  const { account: { id } } = await account.json<{ account: { id: string } }>();
  const { categories } = await (await send(base + "/categories", { headers })).json<{ categories: { id: string; level: number }[] }>();
  const purchase = await post(base + "/purchases", { idempotency_key: crypto.randomUUID(),
    category_id: categories.find(c => c.level === 2)!.id, funding_account_id: id, payment_currency: "CNY", amount_cents: 120, merchant_name: "示例" }, headers);
  expect(purchase.status, await purchase.clone().text()).toBe(201);
  const { payment } = await purchase.json<{ payment: { id: string } }>();
  const monthly = base + "/monthly/2026-05";
  const preview = await post(monthly + "/preview", {}, headers);
  expect(preview.status).toBe(200);
  const { preview_hash } = await preview.json<{ preview_hash: string }>();
  expect((await post(monthly + "/confirm", { preview_hash }, headers)).status).toBe(200);
  const bytes = "%PDF-1.4\nsynthetic\n%%EOF";
  const signed = await post("/api/web/files/presign", { space_id: space, target_type: "payment",
    target_id: payment.id, filename: "demo.pdf", mime_type: "application/pdf", size_bytes: bytes.length }, headers);
  expect(signed.status).toBe(201);
  const { upload, file: attachment } = await signed.json<{
    upload: { url: string; headers: Record<string, string> }; file: { id: string } }>();
  const put = { method: "PUT", headers: upload.headers, body: bytes };
  expect((await send(upload.url + "x", put)).status).toBe(403);
  expect((await send(upload.url, put)).status).toBe(200);
  expect((await send(upload.url, put)).status).toBe(412);
  const path = "/api/web/files/" + attachment.id;
  expect((await post(path + "/confirm", {}, headers)).status).toBe(200);
  const download = path + "/download-url";
  const invite = await post("/api/admin/invites", {
    expires_at: new Date(Date.now() + 60_000).toISOString(), max_uses: 1, role: "member" }, headers);
  const other = await session(await post("/api/auth/login", { username: "other", password: "synthetic-password",
    invite_code: (await invite.json<{ code: string }>()).code }));
  expect([403, 404]).toContain((await send(download, { headers: other.headers })).status);
  const restored = join(root, "restored.sqlite");
  await ledger!.close();
  ledger = undefined;
  copyFileSync(file, restored);
  verifyBackup(restored);
  for (const path of [file, restored]) {
    await start(path);
    expect((await bootstrap("admin")).status).toBe(409);
    expect((await send(monthly, { headers })).status).toBe(200);
    const url = await send(download, { headers });
    expect(url.status).toBe(200);
    const { download_url } = await url.json<{ download_url: string }>();
    expect(await (await send(download_url)).text()).toBe(bytes);
    await ledger!.close();
    ledger = undefined;
  }
  using damaged = new DatabaseSync(restored);
  damaged.exec("UPDATE local_objects SET bytes=zeroblob(length(bytes))");
  expect(() => verifyBackup(restored)).toThrow(/digest/);
});

it("supports opaque keys, ranged reads, conditional copies, pagination and deletion", async () => {
  using db = new DatabaseSync(":memory:");
  await migrate(db);
  const objects = new PrivateObjects(db, origin);
  const key = "example/../a";
  const upload = await objects.presignPut({ key, contentLength: 3, contentType: "application/octet-stream",
    expiresInSeconds: 60 });
  const request = new Request(upload.url, { method: "PUT", headers: upload.headers, body: "abc" });
  expect((await objects.fetch(request)).status).toBe(200);
  const head = await objects.headObject(key);
  expect(await objects.getObjectRange(key, 1, 2)).toEqual(Uint8Array.of(98, 99));
  const copy = { sourceKey: key, destinationKey: "example/b" };
  await expect(objects.copyObjectIfMatch({ ...copy, ifMatchEtag: "wrong" })).rejects.toMatchObject({ status: 412 });
  await objects.copyObjectIfMatch({ ...copy, ifMatchEtag: head!.etag });
  const first = await objects.listKeysByPrefix("example/", { maxKeys: 1 });
  expect(first.keys).toEqual([key]);
  expect((await objects.listKeysByPrefix("example/", { continuationToken: first.nextContinuationToken! })).keys)
    .toEqual([copy.destinationKey]);
  await objects.deleteObject(key);
  expect(await objects.headObject(key)).toBeNull();
  expect((await objects.headObject(copy.destinationKey))?.sizeBytes).toBe(3);
});

it("rejects a cold backup missing a committed import original", async ({ onTestFinished }) => {
  const root = mkdtempSync(join(tmpdir(), "ledger-"));
  onTestFinished(() => rmSync(root, { recursive: true }));
  const file = join(root, "ledger.sqlite");
  const bytes = Buffer.from("synthetic original");
  const digest = createHash("sha256").update(bytes).digest("hex");
  const key = `spaces/demo-space/imports/demo-batch/${digest}`;
  using db = new DatabaseSync(file);
  await migrate(db);
  new PrivateObjects(db, origin);
  db.exec(`INSERT INTO users (id, display_name, created_at, updated_at)
      VALUES ('demo-user', 'demo', '2026-05-01T00:00:00Z', '2026-05-01T00:00:00Z');
    INSERT INTO spaces (id, kind, name, created_by_user_id, created_at, updated_at)
      VALUES ('demo-space', 'personal', 'Demo', 'demo-user', '2026-05-01T00:00:00Z', '2026-05-01T00:00:00Z');`);
  db.prepare(`INSERT INTO import_batches (id, space_id, created_by_user_id, source_platform,
    filename, source_file_sha256, summary_json, status, created_at, committed_at)
    VALUES ('demo-batch', 'demo-space', 'demo-user', 'demo', 'demo.csv', ?, ?, 'committed',
      '2026-05-01T00:00:00Z', '2026-05-01T00:00:00Z')`)
    .run(digest, JSON.stringify({ expected_chunks: 1, original_size: bytes.length }));
  db.prepare("INSERT INTO local_objects VALUES (?, 'application/octet-stream', ?, ?)").run(key, digest, bytes);
  expect(() => verifyBackup(file)).not.toThrow();

  db.prepare("DELETE FROM local_objects WHERE key=?").run(key);
  expect(() => verifyBackup(file)).toThrow("Missing import original for batch demo-batch");

  const replacement = Buffer.alloc(bytes.length);
  const replacementDigest = createHash("sha256").update(replacement).digest("hex");
  db.prepare("INSERT INTO local_objects VALUES (?, 'application/octet-stream', ?, ?)")
    .run(key, replacementDigest, replacement);
  expect(() => verifyBackup(file)).toThrow("Import original size or digest mismatch for batch demo-batch");
});
