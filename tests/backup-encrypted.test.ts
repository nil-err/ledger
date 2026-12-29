import { execFileSync, spawnSync } from "node:child_process";
import { createHash } from "node:crypto";
import { existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { expect, it, onTestFinished } from "vitest";
import { openLedger } from "../selfhost/server";

const have = (command: string) => spawnSync("sh", ["-c", `command -v ${command}`]).status === 0;
const script = "scripts/backup-encrypted.sh";
const origin = "https://ledger.example.com:8443";

async function fixture() {
  const root = mkdtempSync(join(tmpdir(), "ledger-backup-"));
  const data = join(root, "data");
  const invite = crypto.randomUUID();
  mkdirSync(data, { mode: 0o700 });
  const ledger = await openLedger(join(data, "ledger.sqlite"), {
    TOTP_KEY: crypto.randomUUID(), PUBLIC_ORIGIN: origin, JWT_SIGNING_SECRET: crypto.randomUUID(),
    BOOTSTRAP_INVITE_CODE: invite,
  });
  onTestFinished(async () => {
    await ledger.close();
    rmSync(root, { recursive: true, force: true });
  });
  await new Promise<void>(resolve => ledger.server.listen(0, "127.0.0.1", resolve));
  const address = ledger.server.address();
  if (!address || typeof address === "string") throw new Error("No listener");
  const local = "http://127.0.0.1:" + address.port;
  const call = (path: string, init: RequestInit = {}) => fetch(local + path, { redirect: "manual", ...init });
  const jsonHeaders = (extra: Record<string, string> = {}) => ({ origin, "sec-fetch-site": "same-origin", "content-type": "application/json", ...extra });

  const boot = await call("/api/auth/bootstrap", { method: "POST", headers: jsonHeaders(),
    body: JSON.stringify({ username: "admin", password: "synthetic-password", invite_code: invite }) });
  const cookie = boot.headers.getSetCookie().find(c => c.includes("ledger_session="))!.split(";")[0]!;
  const me = await (await call("/api/web/me", { headers: { cookie } })).json() as { csrf_token: string; spaces: { id: string }[] };
  const headers = { cookie, "x-csrf-token": me.csrf_token };
  const space = me.spaces[0]!.id;
  const post = (path: string, body: object) => call(path, { method: "POST", headers: jsonHeaders(headers), body: JSON.stringify(body) });
  const { account } = await (await post(`/api/spaces/${space}/accounts`, { name: "合成账户", currency: "CNY",
    account_kind: "funding_account", funding_subtype: "debit_card" })).json() as { account: { id: string } };
  const { categories } = await (await call(`/api/spaces/${space}/categories`, { headers })).json() as { categories: { id: string; level: number }[] };
  const { payment } = await (await post(`/api/spaces/${space}/purchases`, { idempotency_key: crypto.randomUUID(),
    category_id: categories.find(c => c.level === 2)!.id, funding_account_id: account.id, payment_currency: "CNY", amount_cents: 120,
    merchant_name: "示例" })).json() as { payment: { id: string } };
  const form = new FormData();
  form.set("space_id", space);
  form.set("target_type", "payment");
  form.set("target_id", payment.id);
  form.set("file", new File(["%PDF-1.4\nsynthetic\n%%EOF"], "demo.pdf", { type: "application/pdf" }));
  const uploaded = await call("/api/web/files", { method: "POST", headers: { origin, "sec-fetch-site": "same-origin", ...headers }, body: form });
  expect(uploaded.status).toBe(201);
  const { file } = await uploaded.json() as { file: { sha256: string } };
  return { root, data, sha256: file.sha256 };
}

function run(env: Record<string, string>, extra: string[] = []) {
  return spawnSync("bash", [script, ...extra], { env: { ...process.env, ...env }, encoding: "utf8" });
}

function unpack(artifact: string, decrypt: string[], into: string) {
  mkdirSync(into, { mode: 0o700 });
  const bytes = execFileSync(decrypt[0]!, decrypt.slice(1), { input: readFileSync(artifact), maxBuffer: 1 << 28 });
  execFileSync("tar", ["-C", into, "-xf", "-"], { input: bytes });
}

const drill = (dir: string) => spawnSync(process.execPath, ["scripts/backup-restore-drill.mjs", "--verify-restored", dir], { encoding: "utf8" });

it("ships an offline end-to-end self-test", () => {
  const result = run({}, ["--self-test"]);
  expect(result.status, result.stderr).toBe(0);
  expect(result.stderr).toContain("self-test passed");
});

it.skipIf(!have("gpg"))("backs up a live WAL database with a symmetric passphrase and restores it through the full drill", async () => {
  const { root, data, sha256 } = await fixture();
  const pass = join(root, "pass");
  writeFileSync(pass, crypto.randomUUID(), { mode: 0o600 });
  writeFileSync(join(root, "bridge.json"), JSON.stringify({ schema: "bridge-status/v1", status: "ok" }));
  writeFileSync(join(data, "objects", createHash("sha256").update("synthetic orphan").digest("hex")), "synthetic orphan"); // reported, never deleted
  const env = { BACKUP_DATA_DIR: data, BACKUP_OUTPUT_DIR: join(root, "out"), BACKUP_GPG_PASSPHRASE_FILE: pass,
    BACKUP_SQLITE_MODE: "node", BACKUP_BRIDGE_STATUS_FILE: join(root, "bridge.json"), BACKUP_KEEP: "2" };

  // A group-readable passphrase file is refused, and so is a run without any encryption.
  writeFileSync(join(root, "loose"), "x", { mode: 0o644 });
  expect(run({ ...env, BACKUP_GPG_PASSPHRASE_FILE: join(root, "loose") }).status).toBe(1);
  expect(run({ BACKUP_DATA_DIR: data, BACKUP_OUTPUT_DIR: join(root, "plain") }).status).toBe(1);

  const result = run(env);
  expect(result.status, result.stderr).toBe(0);
  const artifact = result.stdout.trim();
  expect(artifact).toMatch(/ledger-backup-\d{8}T\d{6}Z\.tar\.gpg$/);
  expect(spawnSync("sha256sum", ["-c", "--quiet", artifact + ".sha256"], { cwd: join(root, "out") }).status).toBe(0);
  const meta = JSON.parse(readFileSync(artifact.replace(/\.tar\.gpg$/, ".meta.json"), "utf8"));
  expect(meta).toMatchObject({ encryption: "gpg-symmetric", objects: 2, bridge_status_included: true, decrypt_verified: true,
    verification: "node-drill" });
  expect(JSON.stringify(meta)).not.toMatch(/example|admin|synthetic/);

  const restored = join(root, "restored");
  unpack(artifact, ["gpg", "--batch", "--quiet", "--pinentry-mode", "loopback", "--passphrase-file", pass, "--decrypt"], restored);
  const listing = readdirSync(restored).join("\n");
  expect(listing).not.toMatch(/-wal|-shm/);
  expect(listing).toContain("bridge-status.json");
  const manifest = JSON.parse(readFileSync(join(restored, "manifest.json"), "utf8"));
  expect(manifest).toMatchObject({ format: "ledger-backup/v1", encryption: "gpg-symmetric", objects: { count: 2 },
    database: { integrity_check: "ok" }, bridge_status: { included: true } });
  expect(manifest.objects.entries.map((e: { sha256: string }) => e.sha256)).toContain(sha256);
  const checked = drill(restored);
  expect(checked.status, checked.stderr).toBe(0);
  expect(JSON.parse(checked.stdout)).toMatchObject({ ok: true, missing: 0, corrupt: 0, orphans: 1, live_sessions_after_revoke: 0 });
  expect(JSON.parse(checked.stdout).live_sessions_before_revoke).toBeGreaterThanOrEqual(1);

  // Retention keeps only the newest BACKUP_KEEP artifacts together with their sidecars.
  for (let i = 0; i < 2; i++) {
    await new Promise(resolve => setTimeout(resolve, 1100));
    expect(run(env).status).toBe(0);
  }
  const names = readdirSync(join(root, "out"));
  expect(names.filter(n => n.endsWith(".tar.gpg"))).toHaveLength(2);
  expect(names.filter(n => n.endsWith(".meta.json"))).toHaveLength(2);
  expect(names.filter(n => n.startsWith(".work"))).toEqual([]);
}, 60_000);

it.skipIf(!have("gpg") || !have("sqlite3"))("uses sqlite3, encrypts to a public key only and leaves decryption to the offline key holder", async () => {
  const { root, data } = await fixture();
  const secretHome = join(root, "gpg-secret"), publicHome = join(root, "gpg-public");
  for (const home of [secretHome, publicHome]) mkdirSync(home, { mode: 0o700 });
  const recipient = "restore@example.invalid";
  execFileSync("gpg", ["--batch", "--homedir", secretHome, "--passphrase", "", "--quick-generate-key", recipient, "default", "default", "never"],
    { stdio: "ignore" });
  const publicKey = execFileSync("gpg", ["--batch", "--homedir", secretHome, "--export", recipient]);
  execFileSync("gpg", ["--batch", "--homedir", publicHome, "--import"], { input: publicKey, stdio: ["pipe", "ignore", "ignore"] });

  const env = { BACKUP_DATA_DIR: data, BACKUP_OUTPUT_DIR: join(root, "out"), BACKUP_GPG_RECIPIENT: recipient,
    BACKUP_SQLITE_MODE: "sqlite3", GNUPGHOME: publicHome };
  const result = run(env);
  expect(result.status, result.stderr).toBe(0);
  const artifact = result.stdout.trim();
  expect(result.stderr).toContain("decrypt check skipped");
  const meta = JSON.parse(readFileSync(artifact.replace(/\.tar\.gpg$/, ".meta.json"), "utf8"));
  expect(meta).toMatchObject({ encryption: "gpg-recipient", decrypt_verified: false, bridge_status_included: false });
  // The public-key-only host cannot read it back; the offline holder can.
  expect(spawnSync("gpg", ["--batch", "--homedir", publicHome, "--decrypt", artifact]).status).not.toBe(0);
  const restored = join(root, "restored");
  unpack(artifact, ["gpg", "--batch", "--quiet", "--homedir", secretHome, "--decrypt"], restored);
  expect(drill(restored).status).toBe(0);
  // With the secret key present the same run also proves the artifact decrypts.
  const verified = run({ ...env, GNUPGHOME: secretHome, BACKUP_NAME_PREFIX: "second" });
  expect(verified.status, verified.stderr).toBe(0);
  expect(JSON.parse(readFileSync(verified.stdout.trim().replace(/\.tar\.gpg$/, ".meta.json"), "utf8"))).toMatchObject({ decrypt_verified: true });
}, 60_000);

it.skipIf(!have("gpg"))("publishes nothing when a referenced original is missing from the source", async () => {
  const { root, data, sha256 } = await fixture();
  const pass = join(root, "pass");
  writeFileSync(pass, crypto.randomUUID(), { mode: 0o600 });
  rmSync(join(data, "objects", sha256));
  const out = join(root, "out");
  const result = run({ BACKUP_DATA_DIR: data, BACKUP_OUTPUT_DIR: out, BACKUP_GPG_PASSPHRASE_FILE: pass });
  expect(result.status).toBe(1);
  expect(result.stderr).toContain("restore drill");
  expect(readdirSync(out).filter(n => n.startsWith("ledger-backup-"))).toEqual([]);
  expect(existsSync(join(out, ".lock"))).toBe(true);
}, 60_000);
