import { execFileSync, spawnSync } from "node:child_process";
import { readFileSync, cpSync, mkdtempSync, renameSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { expect, it } from "vitest";
import { FileObjectStore, sha256Hex } from "../src/platform/object-store";
import { applyMigrations, LedgerDb, loadMigrationsFromDir } from "../src/platform/sqlite";
import { migrate } from "./database";
import { formatSanitizedErrorLog, openLedger } from "./server";
import { verifyBackup } from "./verify";

const origin = "https://ledger.example.com:8443";
const config = {
  TOTP_KEY: crypto.randomUUID(),
  PUBLIC_ORIGIN: origin,
  JWT_SIGNING_SECRET: crypto.randomUUID(),
  BOOTSTRAP_INVITE_CODE: crypto.randomUUID(),
};

it("migrates cleanly, rolls back failed migrations, and rejects incompatible history", () => {
  const db = LedgerDb.open(":memory:");
  try {
    const files = loadMigrationsFromDir("migrations");
    expect(migrate(db).applied).toEqual(files.map((f) => f.name));
    expect(migrate(db).applied).toEqual([]);

    expect(() =>
      applyMigrations(db, [
        { name: "9999_bad.sql", sql: "INSERT INTO system_state VALUES (1, '2026-05-01T00:00:00.000Z'); INVALID SQL" },
      ]),
    ).toThrow();
    expect(db.get("SELECT 1 FROM system_state")).toBeUndefined();

    db.run("INSERT INTO schema_migrations (name, applied_at) VALUES ('9999_future.sql', '2026-05-01T00:00:00.000Z')");
    expect(() => migrate(db)).toThrow(/history/);
  } finally {
    db.close();
  }
});

it("fails closed before bootstrap and redacts secrets in structured error logs (L-04)", async () => {
  await expect(openLedger(":memory:", { ...config, PUBLIC_ORIGIN: "http://example.com" })).rejects.toThrow();
  await expect(openLedger(":memory:", { ...config, BOOTSTRAP_INVITE_CODE: "" })).rejects.toThrow(/bootstrap/);
  await expect(openLedger(":memory:", { ...config, TOTP_KEY: "" })).rejects.toThrow(/TOTP/);

  const logged = formatSanitizedErrorLog(
    "http_request_error",
    new Error("upstream failed with Bearer secret_token_123 and ldg_pat_abc123"),
    { method: "POST", path: "/api/web/login" },
  );
  const parsed = JSON.parse(logged) as Record<string, string>;
  expect(parsed.event).toBe("http_request_error");
  expect(parsed.method).toBe("POST");
  expect(parsed.path).toBe("/api/web/login");
  expect(parsed.message).not.toContain("secret_token_123");
  expect(parsed.message).not.toContain("ldg_pat_abc123");
  expect(parsed.message).toContain("[REDACTED]");
});

it("serves OAuth, MCP, WAL SQLite, filesystem attachments, and /health 503 across restart and cold restore", async ({ onTestFinished }) => {
  const root = mkdtempSync(join(tmpdir(), "ledger-"));
  const file = join(root, "ledger.sqlite");
  let ledger: Awaited<ReturnType<typeof openLedger>> | undefined;
  let local = "";

  async function start(path: string, objectsDir?: string) {
    ledger = await openLedger(path, config, objectsDir ? { objectsDir } : {});
    await new Promise<void>((resolve) => ledger!.server.listen(0, "127.0.0.1", resolve));
    const address = ledger.server.address();
    if (!address || typeof address === "string") throw new Error("No listener");
    local = "http://127.0.0.1:" + address.port;
  }

  onTestFinished(async () => {
    await ledger?.close();
    rmSync(root, { recursive: true, force: true });
  });

  const send = (path: string, init: RequestInit = {}) => {
    const url = new URL(path, origin);
    expect(url.origin).toBe(origin);
    return fetch(local + url.pathname + url.search, { redirect: "manual", ...init });
  };
  const post = (path: string, data: object, headers: Record<string, string> = {}) =>
    send(path, {
      method: "POST",
      headers: {
        origin,
        "sec-fetch-site": "same-origin",
        "content-type": "application/json",
        ...headers,
      },
      body: JSON.stringify(data),
    });

  async function session(response: Response) {
    expect(response.status).toBe(200);
    const cookies = response.headers.getSetCookie();
    expect(cookies.length).toBe(1);
    const cookie = cookies.find((c) => c.includes("ledger_session="))!.split(";")[0]!;
    const me = await send("/api/web/me", { headers: { cookie } });
    const info = (await me.json()) as {
      csrf_token: string;
      spaces: { id: string; kind: string }[];
      user: { is_admin: boolean };
    };
    return { headers: { cookie, "x-csrf-token": info.csrf_token }, space: info.spaces[0]!.id, info };
  }

  const bootstrap = (username: string, invite_code: string = config.BOOTSTRAP_INVITE_CODE) =>
    post("/api/auth/bootstrap", { username, password: "synthetic-password", invite_code });

  await start(file);
  expect(ledger!.db.value<string>("PRAGMA journal_mode", "journal_mode")?.toLowerCase()).toBe("wal");
  expect((await send("/health")).status).toBe(200);
  expect(await (await send("/")).text()).toContain("assets/index-");
  expect((await send("/api/web/me")).status).toBe(401);
  expect((await bootstrap("admin", "wrong")).status).toBe(403);
  expect(
    (
      await post(
        "/api/auth/bootstrap",
        {},
        { origin: "https://example.com", "x-forwarded-host": "example.com" },
      )
    ).status,
  ).toBe(403);

  const attempts = await Promise.all([bootstrap("admin"), bootstrap("other-admin")]);
  expect(attempts.map((result) => result.status).sort()).toEqual([200, 409]);
  const { headers, space, info } = await session(attempts.find((result) => result.ok)!);
  expect(info.user.is_admin).toBe(true);
  expect(info.spaces).toMatchObject([{ kind: "personal" }]);
  expect((await bootstrap("admin")).status).toBe(409);

  // PAT creation and admin invites sit behind the 10-minute Reauth window.
  expect((await post("/api/auth/reauth", { password: "synthetic-password" }, headers)).status).toBe(200);
  const pat = await post("/api/tokens", { name: "example", scopes: ["ledger:read"] }, headers);
  const { token } = (await pat.json()) as { token: string };
  const rpc = { jsonrpc: "2.0", id: 1, method: "tools/list" };
  expect((await post("/mcp", rpc)).status).toBe(401);
  const tools = await post("/mcp", rpc, { authorization: "Bearer " + token });
  expect(await tools.json()).toHaveProperty("result.tools");

  const base = "/api/spaces/" + space;
  const account = await post(
    base + "/accounts",
    { name: "合成账户", currency: "CNY", account_kind: "funding_account", funding_subtype: "debit_card" },
    headers,
  );
  const {
    account: { id },
  } = (await account.json()) as { account: { id: string } };
  const { categories } = (await (await send(base + "/categories", { headers })).json()) as {
    categories: { id: string; level: number }[];
  };
  const purchase = await post(
    base + "/purchases",
    {
      idempotency_key: crypto.randomUUID(),
      category_id: categories.find((c) => c.level === 2)!.id,
      funding_account_id: id,
      payment_currency: "CNY",
      amount_cents: 120,
      merchant_name: "示例",
    },
    headers,
  );
  expect(purchase.status, await purchase.clone().text()).toBe(201);
  const { payment } = (await purchase.json()) as { payment: { id: string } };

  const monthly = base + "/monthly/2026-05";
  const preview = await post(monthly + "/preview", {}, headers);
  expect(preview.status).toBe(200);
  const { preview_hash } = (await preview.json()) as { preview_hash: string };
  expect((await post(monthly + "/confirm", { preview_hash }, headers)).status).toBe(200);

  // Single-step multipart upload to filesystem object store
  const pdfBytes = "%PDF-1.4\nsynthetic\n%%EOF";
  const form = new FormData();
  form.set("space_id", space);
  form.set("target_type", "payment");
  form.set("target_id", payment.id);
  form.set("file", new File([pdfBytes], "demo.pdf", { type: "application/pdf" }));
  const uploaded = await send("/api/web/files", {
    method: "POST",
    headers: { origin, "sec-fetch-site": "same-origin", ...headers },
    body: form,
  });
  expect(uploaded.status, await uploaded.clone().text()).toBe(201);
  const { file: attachment } = (await uploaded.json()) as { file: { id: string; sha256: string } };

  const contentPath = `/api/web/files/${attachment.id}/content?disposition=attachment`;
  const invite = await post(
    "/api/admin/invites",
    { expires_at: new Date(Date.now() + 60_000).toISOString(), max_uses: 1, role: "member" },
    headers,
  );
  const other = await session(
    await post("/api/auth/login", {
      username: "other",
      password: "synthetic-password",
      invite_code: ((await invite.json()) as { code: string }).code,
    }),
  );
  expect([403, 404]).toContain((await send(contentPath, { headers: other.headers })).status);

  // Exercise the packaged verification CLI while the live database still has WAL writes.
  const backupRoot = mkdtempSync(join(tmpdir(), "ledger-drill-"));
  onTestFinished(() => rmSync(backupRoot, { recursive: true, force: true }));
  const backup = join(backupRoot, "snapshot");
  const drill = () => execFileSync(process.execPath, ["scripts/backup-restore-drill.mjs", root, backup],
    { encoding: "utf8", stdio: "pipe" });
  const drilled = drill();
  expect(drilled).toContain("Corruption detected: object");
  expect(JSON.parse(drilled.trim().split("\n").at(-1)!)).toMatchObject({
    ok: true, integrity_check: "ok", foreign_key_violations: 0, missing: 0, wrong_size: 0, corrupt: 0, orphans: 0,
    live_sessions_after_revoke: 0,
  });
  expect(JSON.parse(drilled.trim().split("\n").at(-1)!).live_sessions_before_revoke).toBeGreaterThanOrEqual(2);
  expect(readFileSync(join(backup, "SHA256SUMS"), "utf8")).toContain(attachment.sha256 + "  objects/" + attachment.sha256);
  expect(() => drill()).toThrow();

  // The offline checker covers every referenced object. Orphans are listed and never deleted.
  const check = (...extra: string[]) => spawnSync(process.execPath, ["scripts/backup-restore-drill.mjs", "--verify-restored", backup, ...extra],
    { encoding: "utf8" });
  expect(check().status).toBe(0);
  const orphan = join(backup, "objects", "f".repeat(64));
  writeFileSync(orphan, "synthetic orphan");
  const orphaned = check();
  expect(orphaned.status).toBe(0);
  expect(JSON.parse(orphaned.stdout)).toMatchObject({ orphans: 1, missing: 0 });
  expect(readFileSync(orphan, "utf8")).toBe("synthetic orphan");
  rmSync(orphan);
  const stored = join(backup, "objects", attachment.sha256);
  renameSync(stored, stored + ".moved");
  const missing = check();
  expect(missing.status).toBe(1);
  expect(JSON.parse(missing.stdout)).toMatchObject({ ok: false, failures: expect.arrayContaining(["missing_objects"]), missing: 1 });
  renameSync(stored + ".moved", stored);
  const bytes = readFileSync(stored);
  writeFileSync(stored, Buffer.alloc(bytes.length));
  expect(JSON.parse(check().stdout)).toMatchObject({ ok: false, corrupt: 1 });
  writeFileSync(stored, bytes);
  expect(check().status).toBe(0);
  verifyBackup(join(backup, "ledger.sqlite"));
  expect(readFileSync(join(root, "objects", attachment.sha256), "utf8")).toBe(pdfBytes);

  // Run maintenance hook cleanly
  ledger!.runMaintenance();

  // Verify /health returns 503 when DB is closed (L-04)
  ledger!.db.close();
  expect((await send("/health")).status).toBe(503);

  // Cold restore verification (SQLite + objects directory)
  await ledger!.close();
  ledger = undefined;
  const restoredDir = mkdtempSync(join(tmpdir(), "ledger-restored-"));
  onTestFinished(() => rmSync(restoredDir, { recursive: true, force: true }));
  cpSync(root, restoredDir, { recursive: true });
  const restoredFile = join(restoredDir, "ledger.sqlite");
  const restoredObjects = join(restoredDir, "objects");
  verifyBackup(restoredFile, restoredObjects);

  for (const [dbPath, objDir] of [
    [file, join(root, "objects")],
    [restoredFile, restoredObjects],
  ] as const) {
    await start(dbPath, objDir);
    expect((await bootstrap("admin")).status).toBe(409);
    expect((await send(monthly, { headers })).status).toBe(200);
    const dl = await send(contentPath, { headers });
    expect(dl.status).toBe(200);
    expect(await dl.text()).toBe(pdfBytes);
    await ledger!.close();
    ledger = undefined;
  }

  new FileObjectStore(restoredObjects).delete(attachment.sha256);
  await start(restoredFile, restoredObjects);
  expect(await (await send("/api/web/me", { headers })).json()).toMatchObject({ damaged_objects: 1 });
  expect((await send(monthly, { headers })).status).toBe(200);
  expect((await send(contentPath, { headers })).ok).toBe(false);
  await ledger!.close();
  ledger = undefined;

  // Corrupt object bytes on disk -> offline verifyBackup catches digest mismatch
  writeFileSync(join(restoredObjects, attachment.sha256), Buffer.alloc(pdfBytes.length));
  expect(() => verifyBackup(restoredFile, restoredObjects)).toThrow(/digest/);
});

it("rejects a cold backup missing a committed import original, while ignoring rolled_back batches (L-10)", async ({ onTestFinished }) => {
  const root = mkdtempSync(join(tmpdir(), "ledger-"));
  onTestFinished(() => rmSync(root, { recursive: true, force: true }));
  const file = join(root, "ledger.sqlite");
  const objectsDir = join(root, "objects");
  const bytes = Buffer.from("synthetic original");
  const digest = sha256Hex(bytes);

  const db = LedgerDb.open(file);
  try {
    migrate(db);
    const store = new FileObjectStore(objectsDir);
    store.put(bytes, digest);
    db.exec(`INSERT INTO users (id, display_name, created_at, updated_at)
        VALUES ('demo-user', 'demo', '2026-05-01T00:00:00Z', '2026-05-01T00:00:00Z');
      INSERT INTO spaces (id, kind, name, created_by_user_id, created_at, updated_at)
        VALUES ('demo-space', 'personal', 'Demo', 'demo-user', '2026-05-01T00:00:00Z', '2026-05-01T00:00:00Z');`);
    db.run(
      `INSERT INTO import_batches (id, space_id, created_by_user_id, source_platform,
        filename, source_file_sha256, summary_json, status, created_at, committed_at)
       VALUES ('demo-batch', 'demo-space', 'demo-user', 'demo', 'demo.csv', ?, ?, 'committed',
         '2026-05-01T00:00:00Z', '2026-05-01T00:00:00Z')`,
      digest,
      JSON.stringify({ expected_chunks: 1, original_size: bytes.length }),
    );
    // Also add a rolled_back batch pointing to a deleted digest — must NOT fail verification
    db.run(
      `INSERT INTO import_batches (id, space_id, created_by_user_id, source_platform,
        filename, source_file_sha256, summary_json, status, created_at, rolled_back_at)
       VALUES ('rolled-back-batch', 'demo-space', 'demo-user', 'demo', 'old.csv', ?, ?, 'rolled_back',
         '2026-05-01T00:00:00Z', '2026-05-01T00:02:00Z')`,
      "a".repeat(64),
      JSON.stringify({ expected_chunks: 1, original_size: 42 }),
    );
  } finally {
    db.close();
  }

  expect(() => verifyBackup(file, objectsDir)).not.toThrow();

  const store = new FileObjectStore(objectsDir);
  store.delete(digest);
  expect(() => verifyBackup(file, objectsDir)).toThrow("Missing import original for batch demo-batch");

  const runtime = await openLedger(file, config);
  try {
    await new Promise<void>(resolve => runtime.server.listen(0, "127.0.0.1", resolve));
    const address = runtime.server.address();
    if (!address || typeof address === "string") throw Error();
    const health = await fetch("http://127.0.0.1:" + address.port + "/health");
    expect(health.status).toBe(200);
    expect(await health.json()).toMatchObject({ status: "ok", damaged_objects: 1 });
    runtime.objects.put(bytes);
    runtime.runMaintenance();
    expect(runtime.objects.damagedObjectCount).toBe(0);
  } finally {
    await runtime.close();
  }

  writeFileSync(join(objectsDir, digest), Buffer.alloc(bytes.length));
  expect(() => verifyBackup(file, objectsDir)).toThrow("Import original digest mismatch for batch demo-batch");
});
