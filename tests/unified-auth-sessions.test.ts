import { createHmac, pbkdf2Sync } from "node:crypto";
import { readFileSync } from "node:fs";
import { resolve } from "node:path";
import { describe, expect, it } from "vitest";
import { base64Url, hashTokenSync, randomToken } from "../src/auth/crypto";
import { assertLiveWebSession, AuthError, Identity } from "../src/auth/identity";
import { authenticatePat } from "../src/auth/pat";
import { signAccessToken } from "../src/auth/oauth-access";
import { seedDefaultCategoriesInTx } from "../src/ledger/default-categories";
import { createAccount, type ActorContext } from "../src/ledger/dictionaries";
import { applyMigrations } from "../src/platform/sqlite";
import { createTestSeam } from "./helpers/seam";

const ORIGIN = "https://ledger.example.com";
const BOOTSTRAP = "synthetic-bootstrap-invite-for-unified-auth-0006";
const PASSWORD = "synthetic-password-0006";
const TOTP_KEY = "synthetic-totp-key-for-tests-0123456789abcdef";
const JWT_SECRET = "synthetic-jwt-signing-secret-for-tests-0123456789";
const DAY = 86_400_000;
const HOUR = 3_600_000;
const iso = (ms: number) => new Date(ms).toISOString();
const RECOVERY_RE = /^[0-9A-HJKMNP-TV-Z]{4}-[0-9A-HJKMNP-TV-Z]{4}-[0-9A-HJKMNP-TV-Z]{4}$/;
const MOBILE_RE = /^ldg_app_[A-Za-z0-9_-]{43}$/;

interface WebSess {
  cookie: string;
  csrf: string;
  userId: string;
  personalId: string;
  sessionId: string;
}

interface MobileLogin {
  token: string;
  session_id: string;
  session_kind: string;
  platform: string;
  device_label: string;
  expires_at: string;
  absolute_expires_at: string;
  totp_enabled: boolean;
  recovery_code_used: boolean;
  remaining_recovery_codes: number;
  user: { id: string };
  spaces: { id: string; kind: string }[];
}

type Overrides = Record<string, string | null>;

async function authApp(options: { initialized?: boolean; envOverrides?: Record<string, string> } = {}) {
  const seam = await createTestSeam({
    autoReauth: false,
    envOverrides: {
      PUBLIC_ORIGIN: ORIGIN,
      BOOTSTRAP_INVITE_CODE: BOOTSTRAP,
      TOTP_KEY,
      JWT_SIGNING_SECRET: JWT_SECRET,
      RECONCILIATION_DAY_ENABLED: "true",
      ...options.envOverrides,
    },
  });

  function web(path: string, method = "GET", body?: object, session?: WebSess, overrides: Overrides = {}) {
    const headers = new Headers();
    if (method !== "GET" && method !== "HEAD") {
      headers.set("Origin", ORIGIN);
      headers.set("Sec-Fetch-Site", "same-origin");
    }
    if (body !== undefined) headers.set("Content-Type", "application/json");
    if (session) {
      headers.set("Cookie", session.cookie);
      headers.set("X-CSRF-Token", session.csrf);
    }
    for (const [key, value] of Object.entries(overrides)) {
      if (value === null) headers.delete(key);
      else headers.set(key, value);
    }
    return seam.fetch(new Request(new URL(path, ORIGIN), {
      method,
      headers,
      ...(body !== undefined ? { body: JSON.stringify(body) } : {}),
    }));
  }

  function native(path: string, method = "GET", body?: object, token?: string, overrides: Overrides = {}) {
    const headers = new Headers({ "User-Agent": "LedgerDemo/1.0 (iPhone)" });
    if (token) headers.set("Authorization", "Bearer " + token);
    if (body !== undefined) headers.set("Content-Type", "application/json");
    for (const [key, value] of Object.entries(overrides)) {
      if (value === null) headers.delete(key);
      else headers.set(key, value);
    }
    return seam.fetch(new Request(new URL(path, ORIGIN), {
      method,
      headers,
      ...(body !== undefined ? { body: JSON.stringify(body) } : {}),
    }));
  }

  async function sessionFrom(response: Response): Promise<WebSess> {
    expect(response.status, await response.clone().text()).toBe(200);
    const cookie = response.headers.getSetCookie().find((value) => value.includes("ledger_session="))!.split(";")[0]!;
    const me = await web("/api/web/me", "GET", undefined, undefined, { Cookie: cookie });
    expect(me.status).toBe(200);
    const payload = await me.json<{
      user: { id: string };
      csrf_token: string;
      spaces: { kind: string; id: string }[];
      session: { id: string };
    }>();
    return {
      cookie,
      csrf: payload.csrf_token,
      userId: payload.user.id,
      personalId: payload.spaces.find((space) => space.kind === "personal")!.id,
      sessionId: payload.session.id,
    };
  }

  const bootstrap = async (username = "demo-owner") =>
    sessionFrom(await web("/api/auth/bootstrap", "POST", { username, password: PASSWORD, invite_code: BOOTSTRAP }));
  const login = async (username = "demo-owner", extra: object = {}) =>
    web("/api/auth/login", "POST", { username, password: PASSWORD, ...extra });
  const reauth = (session: WebSess, password = PASSWORD) => web("/api/auth/reauth", "POST", { password }, session);
  const reauthNative = (token: string, password = PASSWORD) =>
    native("/api/auth/reauth", "POST", { password }, token);
  const mobileLogin = (username = "demo-owner", extra: object = {}) =>
    native("/api/mobile/auth/login", "POST", {
      username,
      password: PASSWORD,
      platform: "ios",
      device_label: "Demo iPhone",
      ...extra,
    });
  async function mobile(username = "demo-owner", extra: object = {}): Promise<MobileLogin> {
    const response = await mobileLogin(username, extra);
    expect(response.status, await response.clone().text()).toBe(200);
    return response.json<MobileLogin>();
  }

  /** Admin invite (Reauth-protected) + redemption creating a second synthetic user. */
  async function invitee(admin: WebSess, username: string): Promise<WebSess> {
    expect((await reauth(admin)).status).toBe(200);
    const issued = await web("/api/admin/invites", "POST", {
      expires_at: iso(seam.clock.nowMs() + 60_000), max_uses: 1, role: "member",
    }, admin);
    expect(issued.status, await issued.clone().text()).toBe(201);
    const { code } = await issued.json<{ code: string }>();
    return sessionFrom(await login(username, { invite_code: code }));
  }

  async function enableTotp(session: WebSess, field: "code" | "totp_code" = "code") {
    expect((await reauth(session)).status).toBe(200);
    const start = await web("/api/web/totp/start", "POST", { password: PASSWORD }, session);
    expect(start.status, await start.clone().text()).toBe(200);
    const { uri, recovery } = await start.json<{ uri: string; recovery: string }>();
    const secret = new URL(uri).searchParams.get("secret")!;
    const bits = [...secret].map((c) => "ABCDEFGHIJKLMNOPQRSTUVWXYZ234567".indexOf(c).toString(2).padStart(5, "0")).join("");
    const key = Buffer.from(bits.match(/.{8}/g)!.map((x) => parseInt(x, 2)));
    const otp = () => {
      const buf = Buffer.alloc(8);
      buf.writeBigUInt64BE(BigInt(Math.floor(seam.clock.nowMs() / 30000)));
      const hmac = createHmac("sha1", key).update(buf).digest();
      return String((hmac.readUInt32BE(hmac[19]! & 15) & 0x7fffffff) % 1000000).padStart(6, "0");
    };
    const confirm = await web("/api/web/totp/confirm", "POST", { [field]: otp() }, session);
    const { recovery_codes: recoveryCodes } = await confirm.clone().json<{ recovery_codes: string[] }>();
    const bound = await sessionFrom(confirm);
    seam.clock.advanceBySeconds(31);
    return { otp, recoveryCodes, legacyRecovery: recovery, bound };
  }

  const count = (table: string) => seam.db.value<number>(`SELECT count(*) AS n FROM ${table}`, "n") ?? 0;
  const audit = () => seam.db.all<Record<string, string | null>>("SELECT * FROM security_audit_logs ORDER BY occurred_at, rowid");

  return {
    ...seam, web, native, sessionFrom, bootstrap, login, reauth, reauthNative, mobileLogin, mobile, invitee,
    enableTotp, count, audit,
  };
}

const pay = (key: string, amount = 100) => ({
  source_row_key: key, external_trade_no: key, merchant_order_no: key,
  occurred_on: "2026-06-01", occurred_at: "2026-06-01T10:00:00Z", direction: "expense", amount_cents: amount,
  counterparty_name: "示例商户",
});

describe("0006 migration shape", () => {
  it("only adds auth columns/tables/indexes and never drops, renames or touches ledger tables", () => {
    const sql = readFileSync(resolve(import.meta.dirname, "../migrations/0006_unified_auth_sessions.sql"), "utf8");
    const code = sql.replace(/--.*$/gm, "");
    expect(code).not.toMatch(/\bDROP\b|\bRENAME\b/i);
    const altered = [...code.matchAll(/ALTER TABLE\s+(\w+)/gi)].map((m) => m[1]);
    expect(new Set(altered)).toEqual(new Set(["web_sessions", "reconciliation_day_grants"]));
    const updated = [...code.matchAll(/UPDATE\s+(\w+)/gi)].map((m) => m[1]);
    expect(updated).toEqual(["web_sessions"]);
    const created = [...code.matchAll(/CREATE TABLE(?: IF NOT EXISTS)?\s+(\w+)/gi)].map((m) => m[1]);
    expect(created).toEqual(["totp_recovery_codes", "security_audit_logs"]);
    for (const ledger of ["purchases", "payments", "incomes", "transfers", "refunds", "fixed_assets", "consumables", "import_batches", "orders", "order_items"]) {
      expect(code).not.toMatch(new RegExp(`\\b${ledger}\\b`));
    }
  });
});

describe("Vector ⑤ zero-loss upgrade of a populated 0005 database", () => {
  it("keeps every row, legacy Web session, legacy recovery code, ldg_pat_ and ldg_day_ working after 0006", async () => {
    const seam = await createTestSeam({
      applyMigrations: false,
      fileBacked: true,
      autoReauth: false,
      envOverrides: { PUBLIC_ORIGIN: ORIGIN, TOTP_KEY, RECONCILIATION_DAY_ENABLED: "true" },
    });
    const { db, clock } = seam;
    expect(applyMigrations(db, seam.migrations.slice(0, 5)).applied.at(-1)).toBe("0005_consumables.sql");
    const now = clock.nowIso();
    const userId = "usr_demo_legacy";
    const spaceId = "spc_demo_legacy";
    const salt = randomToken();
    const passwordHash = base64Url(pbkdf2Sync(PASSWORD, salt, 600_000, 32, "sha256"));
    const legacyRecovery = randomToken();
    const webToken = randomToken();
    const patToken = "ldg_pat_" + randomToken();
    const dayToken = "ldg_day_" + randomToken();
    db.tx(() => {
      db.run("INSERT INTO system_state (singleton, initialized_at) VALUES (1, ?)", now);
      db.run("INSERT INTO users (id, display_name, is_admin, created_at, updated_at) VALUES (?, 'demo-legacy', 1, ?, ?)", userId, now, now);
      db.run(
        `INSERT INTO local_credentials (user_id, username, salt, password_hash, recovery_hash, last_step)
         VALUES (?, 'demo-legacy', ?, ?, ?, 0)`,
        userId, salt, passwordHash, hashTokenSync(legacyRecovery),
      );
      db.run(
        "INSERT INTO spaces (id, kind, name, created_by_user_id, created_at, updated_at) VALUES (?, 'personal', '个人空间', ?, ?, ?)",
        spaceId, userId, now, now,
      );
      db.run("INSERT INTO space_members (space_id, user_id, role, joined_at) VALUES (?, ?, 'owner', ?)", spaceId, userId, now);
      db.run("UPDATE users SET default_space_id = ? WHERE id = ?", spaceId, userId);
      seedDefaultCategoriesInTx(db, spaceId, now);
      db.run(
        `INSERT INTO accounts (id, space_id, name, account_kind, funding_subtype, created_at, updated_at)
         VALUES ('acct_demo_01', ?, '示例账户', 'funding_account', 'cash', ?, ?)`,
        spaceId, now, now,
      );
      const category = db.value<string>(
        "SELECT id FROM categories WHERE space_id = ? AND direction = 'income' ORDER BY id LIMIT 1", "id", spaceId,
      )!;
      // 5,371 synthetic ledger rows standing in for the production ledger volume.
      db.run(
        `WITH RECURSIVE n(i) AS (SELECT 1 UNION ALL SELECT i + 1 FROM n WHERE i < 5371)
         INSERT INTO incomes (
           id, space_id, income_type, category_id, destination_account_id, counterparty_name, title,
           currency, amount_cents, base_amount_cents, fx_source, received_at, received_on,
           idempotency_key, created_by_user_id, created_at, updated_at
         )
         SELECT 'inc_demo_' || i, ?, 'real_income', ?, 'acct_demo_01', '示例来源', '示例收入 ' || i,
                'CNY', i * 100, i * 100, 'same_currency', ?, '2026-06-01', 'demo-key-' || i, ?, ?, ?
         FROM n`,
        spaceId, category, now, userId, now, now,
      );
      db.run(
        `INSERT INTO web_sessions (id, token_hash, csrf_token_hash, user_id, token_version, expires_at, created_at)
         VALUES ('ses_demo_legacy', ?, ?, ?, 1, ?, ?)`,
        hashTokenSync(webToken), hashTokenSync(hashTokenSync("ledger:csrf:" + webToken)), userId, iso(clock.nowMs() + 5 * DAY), now,
      );
      db.run(
        `INSERT INTO personal_access_tokens (id, user_id, name, token_prefix, token_hash, scopes_json, created_at)
         VALUES ('pat_demo_legacy', ?, '示例令牌', ?, ?, '["ledger:read","ledger:write"]', ?)`,
        userId, patToken.slice(0, 16), hashTokenSync(patToken), now,
      );
      db.run(
        `INSERT INTO reconciliation_day_grants (id, token_hash, space_id, user_id, created_at, expires_at)
         VALUES ('day_demo_legacy', ?, ?, ?, ?, ?)`,
        hashTokenSync(dayToken), spaceId, userId, now, iso(clock.nowMs() + 10 * DAY),
      );
    });

    const tables = db
      .all<{ name: string }>("SELECT name FROM sqlite_schema WHERE type = 'table' AND name NOT LIKE 'sqlite_%' AND name <> 'schema_migrations'")
      .map((row) => row.name);
    const counts = () => Object.fromEntries(tables.map((t) => [t, db.value<number>(`SELECT count(*) AS n FROM ${t}`, "n")]));
    const ledgerSchemas = () =>
      db.all("SELECT name, sql FROM sqlite_schema WHERE name NOT IN ('web_sessions', 'reconciliation_day_grants') AND name NOT LIKE 'sqlite_%' AND name <> 'schema_migrations' ORDER BY name");
    const ledgerDigest = () => db.all("SELECT * FROM incomes ORDER BY id");
    const beforeCounts = counts();
    const beforeSchemas = ledgerSchemas();
    const beforeLedger = ledgerDigest();
    expect(beforeCounts.incomes).toBe(5371);

    expect(applyMigrations(db, seam.migrations).applied).toEqual(["0006_unified_auth_sessions.sql"]);

    expect(db.all("PRAGMA integrity_check")).toEqual([{ integrity_check: "ok" }]);
    expect(db.all("PRAGMA foreign_key_check")).toEqual([]);
    expect(counts()).toEqual(beforeCounts);
    expect(ledgerSchemas().filter((row) => !["totp_recovery_codes", "security_audit_logs"].includes((row as { name: string }).name) &&
      !String((row as { name: string }).name).startsWith("idx_totp_") && !String((row as { name: string }).name).startsWith("idx_security_") &&
      (row as { name: string }).name !== "idx_web_sessions_user_active")).toEqual(beforeSchemas);
    expect(ledgerDigest()).toEqual(beforeLedger);
    expect(db.get("SELECT session_kind, platform, absolute_expires_at, expires_at, reauthed_at FROM web_sessions"))
      .toEqual({ session_kind: "web", platform: "web", absolute_expires_at: iso(clock.nowMs() + 5 * DAY), expires_at: iso(clock.nowMs() + 5 * DAY), reauthed_at: null });

    // Legacy Web session keeps working and never slides past its original expiry.
    const cookie = { Cookie: "__Host-ledger_session=" + webToken };
    const me = await seam.fetch("/api/web/me", { headers: cookie });
    expect(me.status).toBe(200);
    expect(await me.json()).toMatchObject({ totp_enabled: true, remaining_recovery_codes: 0, reauth_expires_at: null });
    clock.advanceByMs(5 * DAY - 1);
    expect((await seam.fetch("/api/web/me", { headers: cookie })).status).toBe(200);
    clock.advanceByMs(1);
    expect((await seam.fetch("/api/web/me", { headers: cookie })).status).toBe(401);

    // Legacy PAT and legacy day grant keep working; the legacy grant displays a masked prefix.
    expect(authenticatePat(db, clock, patToken)).not.toBeNull();
    const day = await seam.fetch(`/api/spaces/${spaceId}/reconciliation/day/2026-06-01`, {
      headers: { Authorization: "Bearer " + dayToken },
    });
    expect(day.status).toBe(200);
    expect(db.value("SELECT token_prefix FROM reconciliation_day_grants", "token_prefix")).toBeNull();

    // Legacy single recovery code keeps its original semantics (disables TOTP) and still logs in.
    const recovered = await seam.fetch("/api/auth/login", {
      method: "POST",
      headers: { Origin: ORIGIN, "Sec-Fetch-Site": "same-origin", "Content-Type": "application/json" },
      body: JSON.stringify({ username: "demo-legacy", password: PASSWORD, code: legacyRecovery }),
    });
    expect(recovered.status, await recovered.clone().text()).toBe(200);
    expect(await recovered.json()).toMatchObject({ ok: true, recovery_code_used: true, totp_disabled_by_recovery: true });
    expect(db.value("SELECT count(*) AS n FROM incomes", "n")).toBe(5371);
  }, 60_000);
});

describe("native ldg_app_ direct login", () => {
  it("issues Bearer-only sessions with strict input, headers and zero Cookies", async () => {
    const empty = await authApp();
    expect((await empty.mobileLogin()).status).toBe(403);
    const app = await authApp();
    await app.bootstrap();
    for (const [extra, error] of [
      [{ platform: "android" }, "invalid_platform"],
      [{ platform: undefined }, "invalid_platform"],
      [{ device_label: "bad\u0007label" }, "invalid_device_label"],
      [{ device_label: "x".repeat(121) }, "invalid_device_label"],
      [{ invite_code: randomToken() }, "invalid_arguments"],
    ] as const) {
      const response = await app.mobileLogin("demo-owner", extra);
      expect(response.status, error).toBe(400);
      expect(await response.json()).toMatchObject({ error, code: error });
    }
    expect((await app.native("/api/mobile/auth/login", "POST", {
      username: "demo-owner", password: PASSWORD, platform: "ios",
    }, "ldg_app_" + randomToken())).status).toBe(403);
    expect((await app.native("/api/mobile/auth/login", "POST", { username: "demo-owner", password: PASSWORD, platform: "ios" },
      undefined, { Origin: "https://evil.example.org" })).status).toBe(403);
    expect((await app.native("/api/mobile/auth/login", "POST", { username: "demo-owner", password: PASSWORD, platform: "ios" },
      undefined, { "Sec-Fetch-Site": "cross-site" })).status).toBe(403);
    const wrong = await app.mobileLogin("demo-owner", { password: "wrong-password-0006" });
    expect(wrong.status).toBe(401);
    expect(await wrong.json()).toEqual({ error: "invalid_credentials", code: "invalid_credentials" });

    const response = await app.mobileLogin("demo-owner", { platform: "macos", device_label: undefined });
    expect(response.status).toBe(200);
    expect(response.headers.getSetCookie()).toEqual([]);
    expect(response.headers.get("Cache-Control")).toBe("no-store");
    expect(response.headers.get("Referrer-Policy")).toBe("no-referrer");
    const body = await response.json<MobileLogin & { reauth_expires_at: null }>();
    expect(body).toMatchObject({
      session_kind: "mobile", platform: "macos", device_label: "macOS App", totp_enabled: false,
      recovery_code_used: false, remaining_recovery_codes: 0, reauth_expires_at: null,
    });
    expect(body.token).toMatch(MOBILE_RE);
    expect(body.spaces).toHaveLength(1);
    expect(app.db.get("SELECT csrf_token_hash, session_kind, platform FROM web_sessions WHERE id = ?", body.session_id))
      .toEqual({ csrf_token_hash: "", session_kind: "mobile", platform: "macos" });
    expect(JSON.stringify(app.db.all("SELECT * FROM web_sessions"))).not.toContain(body.token);

    const me = await app.native("/api/mobile/auth/me", "GET", undefined, body.token);
    expect(me.status).toBe(200);
    const mePayload = await me.json<Record<string, unknown>>();
    expect(mePayload).not.toHaveProperty("csrf_token");
    expect(mePayload).toMatchObject({ reauth_expires_at: null, session: { session_kind: "mobile" } });
    expect(await (await app.native("/api/web/me", "GET", undefined, body.token)).json()).not.toHaveProperty("csrf_token");

    // Idempotent logout, then 401 session_expired / revoked; non-ldg_app_ credentials are refused.
    expect((await app.native("/api/mobile/auth/logout", "POST", undefined, body.token)).status).toBe(204);
    expect((await app.native("/api/mobile/auth/logout", "POST", undefined, body.token)).status).toBe(204);
    const after = await app.native("/api/mobile/auth/me", "GET", undefined, body.token);
    expect(after.status).toBe(401);
    expect(await after.json()).toEqual({ error: "session_expired", code: "session_expired", details: { reason: "revoked" } });
    expect((await app.native("/api/mobile/auth/logout", "POST", undefined, "ldg_pat_" + randomToken())).status).toBe(403);
  });
});

describe("Vector ① sliding renewal and rotation are hard-clamped at the absolute limit", () => {
  it("native: 6h throttle, 30d idle, day-89 rotation inherits the day-90 absolute expiry", async () => {
    const app = await authApp();
    await app.bootstrap();
    const t0 = app.clock.nowMs();
    const first = await app.mobile();
    expect(first.expires_at).toBe(iso(t0 + 30 * DAY));
    expect(first.absolute_expires_at).toBe(iso(t0 + 90 * DAY));
    const row = (id: string) =>
      app.db.get<{ last_seen_at: string; expires_at: string; absolute_expires_at: string }>(
        "SELECT last_seen_at, expires_at, absolute_expires_at FROM web_sessions WHERE id = ?", id)!;

    app.clock.advanceByMs(6 * HOUR - 1);
    expect((await app.native("/api/mobile/auth/me", "GET", undefined, first.token)).status).toBe(200);
    expect(row(first.session_id).last_seen_at).toBe(iso(t0)); // throttled: no write within 6 hours
    app.clock.advanceByMs(1);
    expect((await app.native("/api/spaces", "GET", undefined, first.token)).status).toBe(200);
    expect(row(first.session_id)).toMatchObject({ last_seen_at: iso(t0 + 6 * HOUR), expires_at: iso(t0 + 6 * HOUR + 30 * DAY) });

    for (const day of [29, 58, 87]) {
      app.clock.set(t0 + day * DAY);
      expect((await app.native("/api/spaces", "GET", undefined, first.token)).status).toBe(200);
      expect(row(first.session_id).expires_at).toBe(iso(Math.min(t0 + (day + 30) * DAY, t0 + 90 * DAY)));
    }

    app.clock.set(t0 + 89 * DAY);
    const rotated = await app.native("/api/mobile/auth/refresh", "POST", undefined, first.token);
    expect(rotated.status).toBe(200);
    const next = await rotated.json<MobileLogin>();
    expect(next.token).toMatch(MOBILE_RE);
    expect(next.token).not.toBe(first.token);
    expect(next.absolute_expires_at).toBe(iso(t0 + 90 * DAY));
    expect(next.expires_at).toBe(iso(t0 + 90 * DAY)); // never day 119
    expect(next).toMatchObject({ platform: "ios", device_label: "Demo iPhone" });
    expect((await app.native("/api/mobile/auth/me", "GET", undefined, first.token)).status).toBe(401);

    app.clock.set(t0 + 90 * DAY - 1);
    expect((await app.native("/api/mobile/auth/me", "GET", undefined, next.token)).status).toBe(200);
    expect(row(next.session_id).expires_at).toBe(iso(t0 + 90 * DAY));
    app.clock.set(t0 + 90 * DAY);
    const dead = await app.native("/api/mobile/auth/me", "GET", undefined, next.token);
    expect(dead.status).toBe(401);
    expect(await dead.json()).toMatchObject({ error: "session_expired", details: { reason: "expired" } });
    expect((await app.native("/api/mobile/auth/refresh", "POST", undefined, next.token)).status).toBe(401);

    const idle = await app.mobile();
    app.clock.advanceByMs(30 * DAY);
    expect((await app.native("/api/mobile/auth/me", "GET", undefined, idle.token)).status).toBe(401);
  });

  it("web: Cookie Max-Age 14d, 15-minute throttle, 7d idle clamped by the 14d absolute limit", async () => {
    const app = await authApp();
    const t0 = app.clock.nowMs();
    const response = await app.web("/api/auth/bootstrap", "POST", { username: "demo-owner", password: PASSWORD, invite_code: BOOTSTRAP });
    expect(response.headers.getSetCookie().find((c) => c.includes("ledger_session="))).toMatch(/Max-Age=1209600/);
    const owner = await app.sessionFrom(response);
    const row = () => app.db.get<{ last_seen_at: string; expires_at: string; absolute_expires_at: string }>(
      "SELECT last_seen_at, expires_at, absolute_expires_at FROM web_sessions WHERE id = ?", owner.sessionId)!;
    expect(row()).toEqual({ last_seen_at: iso(t0), expires_at: iso(t0 + 7 * DAY), absolute_expires_at: iso(t0 + 14 * DAY) });
    app.clock.advanceByMinutes(14);
    await app.web("/api/web/me", "GET", undefined, owner);
    expect(row().last_seen_at).toBe(iso(t0));
    app.clock.advanceByMinutes(1);
    await app.web("/api/web/me", "GET", undefined, owner);
    expect(row()).toMatchObject({ last_seen_at: iso(t0 + 15 * 60_000), expires_at: iso(t0 + 15 * 60_000 + 7 * DAY) });
    for (const day of [6, 12]) {
      app.clock.set(t0 + day * DAY);
      expect((await app.web("/api/web/me", "GET", undefined, owner)).status).toBe(200);
      expect(row().expires_at).toBe(iso(Math.min(t0 + (day + 7) * DAY, t0 + 14 * DAY)));
    }
    app.clock.set(t0 + 14 * DAY - 1);
    expect((await app.web("/api/web/me", "GET", undefined, owner)).status).toBe(200);
    app.clock.set(t0 + 14 * DAY);
    expect((await app.web("/api/web/me", "GET", undefined, owner)).status).toBe(401);
  });
});

describe("Vector ② kicks, sign-out-everywhere and token_version beat in-flight writes", () => {
  it("revokes single devices and all sessions immediately and re-checks credentials inside write transactions", async () => {
    const app = await authApp();
    const owner = await app.bootstrap();
    const a = await app.mobile();
    const b = await app.mobile("demo-owner", { device_label: "Demo iPad" });

    const listed = await app.web("/api/web/sessions", "GET", undefined, owner);
    const { sessions } = await listed.json<{ sessions: Record<string, unknown>[] }>();
    expect(sessions).toHaveLength(3);
    expect(sessions.filter((s) => s.is_current)).toEqual([expect.objectContaining({ id: owner.sessionId, session_kind: "web" })]);
    expect(JSON.stringify(sessions)).not.toMatch(/token_hash|csrf/);

    const kick = () => app.web("/api/web/sessions/" + a.session_id, "DELETE", undefined, owner);
    const denied = await kick();
    expect(denied.status).toBe(403);
    expect(await denied.json()).toEqual({ error: "reauth_required", code: "reauth_required", details: { reauth_window_seconds: 600 } });
    expect((await app.reauth(owner)).status).toBe(200);
    expect((await kick()).status).toBe(204);
    const kicked = await app.native("/api/mobile/auth/me", "GET", undefined, a.token);
    expect(kicked.status).toBe(401);
    expect(await kicked.json()).toMatchObject({ error: "session_expired", details: { reason: "revoked" } });

    // A native token can only kick native sessions; logging out itself needs no Reauth.
    expect((await app.reauthNative(b.token)).status).toBe(200);
    expect((await app.native("/api/mobile/auth/sessions/" + owner.sessionId, "DELETE", undefined, b.token)).status).toBe(404);

    // Race: snapshot an authenticated actor, then sign out everywhere before its write transaction runs.
    const stale = new Identity(app.db, app.clock).mobileSession(b.token)!;
    const ctx: ActorContext = {
      db: app.db, clock: app.clock, userId: stale.user.id, credentialNamespace: "web",
      assertCredential: () => assertLiveWebSession(app.db, app.clock, stale.id, stale.user.id),
    };
    const versionBefore = app.db.value<number>("SELECT token_version FROM users", "token_version")!;
    const revokeAll = await app.native("/api/mobile/auth/revoke-all", "POST", undefined, b.token);
    expect(revokeAll.status).toBe(200);
    expect(app.db.value<number>("SELECT token_version FROM users", "token_version")).toBe(versionBefore + 1);
    const accountsBefore = app.count("accounts");
    expect(() => createAccount(ctx, owner.personalId, { name: "竞态账户", account_kind: "funding_account", funding_subtype: "cash" }))
      .toThrow(AuthError);
    expect(app.count("accounts")).toBe(accountsBefore);
    const lateWrite = await app.native(`/api/spaces/${owner.personalId}/accounts`, "POST",
      { name: "迟到账户", account_kind: "funding_account", funding_subtype: "cash" }, b.token);
    expect(lateWrite.status).toBe(401);
    expect(app.count("accounts")).toBe(accountsBefore);
    expect((await app.web("/api/web/me", "GET", undefined, owner)).status).toBe(401);
    expect(app.db.value("SELECT count(*) AS n FROM web_sessions WHERE revoked_at IS NULL", "n")).toBe(0);

    // Concurrent sign-out-everywhere vs native write: either the write fully lands first or fully fails.
    const web2 = await app.sessionFrom(await app.login());
    expect((await app.reauth(web2)).status).toBe(200);
    const c = await app.mobile();
    const [writeRes, revokeRes] = await Promise.all([
      app.native(`/api/spaces/${owner.personalId}/accounts`, "POST", { name: "并发账户", account_kind: "funding_account", funding_subtype: "cash" }, c.token),
      app.web("/api/web/sessions/revoke-all", "POST", {}, web2),
    ]);
    expect(revokeRes.status).toBe(200);
    expect([201, 401]).toContain(writeRes.status);
    expect(app.count("accounts")).toBe(accountsBefore + (writeRes.status === 201 ? 1 : 0));
    expect((await app.native(`/api/spaces/${owner.personalId}/accounts`, "POST",
      { name: "再次写入", account_kind: "funding_account", funding_subtype: "cash" }, c.token)).status).toBe(401);
  });
});

describe("Vector ③ cross-space access stays blocked for native sessions", () => {
  it("rejects foreign personal spaces and drops household access as soon as membership is removed", async () => {
    const app = await authApp();
    const owner = await app.bootstrap();
    const member = await app.invitee(owner, "demo-member");
    const ownerApp = await app.mobile();
    const memberApp = await app.mobile("demo-member");
    for (const [method, path, body] of [
      ["GET", `/api/spaces/${member.personalId}/summary`],
      ["GET", `/api/spaces/${member.personalId}/ledger`],
      ["POST", `/api/spaces/${member.personalId}/accounts`, { name: "越界账户", account_kind: "funding_account", funding_subtype: "cash" }],
    ] as const) {
      const response = await app.native(path, method, body, ownerApp.token);
      expect(response.status, path).toBe(403);
    }
    expect(app.count("accounts")).toBe(0);

    expect((await app.reauth(owner)).status).toBe(200);
    const household = await (await app.web("/api/spaces", "POST", { name: "示例家庭" }, owner)).json<{ id: string }>();
    const invite = await (await app.web(`/api/spaces/${household.id}/invites`, "POST", {
      expires_at: iso(app.clock.nowMs() + 60_000), max_uses: 1, role: "member",
    }, owner)).json<{ code: string }>();
    expect((await app.login("demo-member", { invite_code: invite.code })).status).toBe(200);
    expect((await app.native(`/api/spaces/${household.id}/summary`, "GET", undefined, memberApp.token)).status).toBe(200);
    expect((await app.web(`/api/spaces/${household.id}/members/${member.userId}`, "DELETE", undefined, owner)).status).toBe(204);
    expect((await app.native(`/api/spaces/${household.id}/summary`, "GET", undefined, memberApp.token)).status).toBe(403);
    expect((await app.native(`/api/spaces/${household.id}/accounts`, "POST",
      { name: "移除后写入", account_kind: "funding_account", funding_subtype: "cash" }, memberApp.token)).status).toBe(403);
  });
});

describe("Vector ④ double credentials never fall back to the Cookie", () => {
  it("returns 401 for an invalid Bearer even when a valid Cookie is attached", async () => {
    const app = await authApp();
    const owner = await app.bootstrap();
    const live = await app.mobile();
    const revoked = await app.mobile();
    expect((await app.native("/api/mobile/auth/logout", "POST", undefined, revoked.token)).status).toBe(204);
    const withCookie = (token: string) => ({ Authorization: "Bearer " + token, Cookie: owner.cookie, "X-CSRF-Token": owner.csrf });

    for (const token of ["ldg_app_" + randomToken(), revoked.token, "ldg_app_short"]) {
      const me = await app.web("/api/web/me", "GET", undefined, undefined, withCookie(token));
      expect(me.status).toBe(401);
      expect(await me.json()).toMatchObject({ error: "session_expired" });
      const write = await app.web(`/api/spaces/${owner.personalId}/accounts`, "POST",
        { name: "混用账户", account_kind: "funding_account", funding_subtype: "cash" }, undefined, withCookie(token));
      expect(write.status).toBe(401);
      expect((await app.web("/api/auth/reauth", "POST", { password: PASSWORD }, undefined, withCookie(token))).status).toBe(401);
    }
    // Unknown PAT-shaped Bearer + Cookie on an ingest route: 401, never the Cookie identity.
    const pat = await app.web(`/api/spaces/${owner.personalId}/import-mappings`, "GET", undefined, undefined,
      withCookie("ldg_pat_" + randomToken()));
    expect(pat.status).toBe(401);
    // Valid native token mixed with a valid Cookie is refused outright.
    const mixed = await app.web("/api/web/me", "GET", undefined, undefined, withCookie(live.token));
    expect(mixed.status).toBe(403);
    expect(await mixed.json()).toMatchObject({ error: "credential_not_allowed" });
    // Cross-site browser signals on a native Bearer request are refused.
    expect((await app.native("/api/web/me", "GET", undefined, live.token, { Origin: "https://evil.example.org" })).status).toBe(403);
    expect((await app.native("/api/web/me", "GET", undefined, live.token, { "Sec-Fetch-Site": "cross-site" })).status).toBe(403);
    // A Web write cannot pass with an empty CSRF field, and native session material never works as a Cookie.
    const emptyCsrf = await app.web(`/api/spaces/${owner.personalId}/accounts`, "POST",
      { name: "空令牌", account_kind: "funding_account", funding_subtype: "cash" }, owner, { "X-CSRF-Token": "" });
    expect(emptyCsrf.status).toBe(403);
    for (const value of [live.token, live.token.slice("ldg_app_".length)]) {
      expect((await app.web("/api/web/me", "GET", undefined, undefined, { Cookie: "__Host-ledger_session=" + value })).status).toBe(401);
    }
    expect(app.count("accounts")).toBe(0);
  });
});

describe("Vector ⑥ commit/rollback boundary per credential", () => {
  it("forbids PAT/OAuth commit, lets ldg_app_ commit, and keeps machine rollback draft-only", async () => {
    const app = await authApp();
    const owner = await app.bootstrap();
    expect((await app.reauth(owner)).status).toBe(200);
    const created = await app.web("/api/tokens", "POST", { name: "示例令牌", scopes: ["ledger:read", "ledger:write"] }, owner);
    expect(created.status).toBe(201);
    const pat = (await created.json<{ token: string }>()).token;
    const jwt = await signAccessToken(app.env, app.clock.nowMs(), {
      sub: owner.userId, cid: "demo-client", scope: "ledger:read ledger:write",
      tv: app.db.value<number>("SELECT token_version FROM users", "token_version")!,
    });
    const appToken = (await app.mobile()).token;
    const bearer = (token: string) => ({ Authorization: "Bearer " + token, "Content-Type": "application/json" });
    const post = (path: string, token: string, body: object = { batch_size: 50 }) =>
      app.fetch(path, { method: "POST", headers: bearer(token), body: JSON.stringify(body) });
    const mcp = (token: string, args: object) =>
      app.fetch("/mcp", {
        method: "POST",
        headers: { ...bearer(token), Accept: "application/json" },
        body: JSON.stringify({ jsonrpc: "2.0", id: 1, method: "tools/call", params: { name: "manage_import_batch", arguments: args } }),
      });

    const batch = (await (await post("/api/imports/batches", pat, { source_platform: "demo", source_layer: "payer_channel", filename: "synthetic.csv" })).json<{ id: string }>()).id;
    expect((await post(`/api/imports/batches/${batch}/chunks`, pat, { rows: [pay("demo-1"), pay("demo-2", 250)], chunk_index: 0 })).status).toBe(200);
    const space = owner.personalId;
    const ledgerRows = () => ["payments", "orders", "order_items", "source_records", "import_batches"].map((t) => app.count(t));

    for (const token of [pat, jwt]) {
      const hard = await post(`/api/imports/batches/${batch}/commit`, token);
      expect(hard.status).toBe(403);
      expect(await hard.json()).toMatchObject({ error: token === pat ? "web_session_required" : "credential_not_allowed" });
      const web = await post(`/api/spaces/${space}/import-batches/${batch}/commit`, token);
      expect(web.status).toBe(403);
      expect(await web.json()).toMatchObject({ error: "credential_not_allowed" });
      const tool = await (await mcp(token, { action: "commit", batch_id: batch })).json<{ result: { isError: boolean; structuredContent: unknown } }>();
      expect(tool.result.isError).toBe(true);
      expect(JSON.stringify(tool.result)).toContain("mcp_import_commit_forbidden");
    }
    expect((await app.fetch("/api/spaces/" + space + "/import-batches/" + batch, { headers: bearer(appToken) })).status).toBe(200);

    // Human confirmation over the native session commits (bounded steps), recorded with the real channel.
    let status = "";
    for (let i = 0; i < 10 && status !== "committed"; i++) {
      const step = await post(`/api/spaces/${space}/import-batches/${batch}/commit`, appToken);
      expect(step.status, await step.clone().text()).toBe(200);
      status = (await step.json<{ status: string }>()).status;
    }
    expect(status).toBe("committed");
    expect(app.db.get("SELECT actor_kind, outcome FROM security_audit_logs WHERE event = 'import_commit' LIMIT 1"))
      .toEqual({ actor_kind: "mobile", outcome: "ok" });
    expect(app.db.value("SELECT count(*) AS n FROM idempotency_records WHERE credential_namespace NOT IN ('web','mcp_oauth','pat')", "n")).toBe(0);

    // Machine credentials can never roll back a committed batch: formal ledger rows stay untouched.
    const before = ledgerRows();
    const patRollback = await post(`/api/imports/batches/${batch}/rollback`, pat);
    expect(patRollback.status).toBe(409);
    expect(await patRollback.json()).toMatchObject({ error: "import_batch_not_rollbackable" });
    const oauthRollback = await (await mcp(jwt, { action: "rollback", batch_id: batch })).json<{ result: { isError: boolean } }>();
    expect(oauthRollback.result.isError).toBe(true);
    expect(JSON.stringify(oauthRollback)).toContain("import_batch_not_rollbackable");
    expect((await post(`/api/spaces/${space}/import-batches/${batch}/rollback`, pat)).status).toBe(403);
    expect(ledgerRows()).toEqual(before);

    // ldg_app_ is refused on every machine / admin / token / destructive surface.
    const forbidden: [string, string, object | undefined, string][] = [
      ["POST", "/mcp", { jsonrpc: "2.0", id: 1, method: "ping" }, "credential_not_allowed"],
      ["GET", "/api/imports/batches", undefined, "credential_not_allowed"],
      ["GET", "/api/tokens", undefined, "web_session_required"],
      ["POST", "/api/tokens", { name: "移动端令牌" }, "web_session_required"],
      ["GET", "/api/admin/invites", undefined, "web_session_required"],
      ["POST", "/api/admin/invites", {}, "web_session_required"],
      ["POST", `/api/spaces/${space}/dissolve`, { confirm_name: "个人空间" }, "web_session_required"],
      ["POST", `/api/spaces/${space}/export/json`, undefined, "web_session_required"],
      ["GET", `/api/spaces/${space}/reconciliation/grants`, undefined, "web_session_required"],
      ["POST", `/api/spaces/${space}/reconciliation/grants`, { expires_in_days: 1 }, "web_session_required"],
      ["PATCH", `/api/spaces/${space}`, { name: "改名" }, "web_session_required"],
      ["POST", "/api/spaces", { name: "新家庭" }, "web_session_required"],
      ["POST", "/api/web/password", {}, "web_session_required"],
      ["POST", "/api/web/totp/start", {}, "web_session_required"],
      ["POST", "/api/web/sessions/revoke-all", {}, "web_session_required"],
      ["GET", "/api/web/sessions", undefined, "web_session_required"],
      ["POST", "/api/web/files/inspect-ticket", {}, "web_session_required"],
      ["GET", "/oauth/authorize", undefined, "credential_not_allowed"],
      ["GET", "/upload", undefined, "credential_not_allowed"],
    ];
    const versionBefore = app.db.value("SELECT token_version FROM users", "token_version");
    for (const [method, path, body, error] of forbidden) {
      const response = await app.fetch(path, {
        method, headers: bearer(appToken), ...(body !== undefined ? { body: JSON.stringify(body) } : {}),
      });
      expect(response.status, `${method} ${path}`).toBe(403);
      expect(await response.json(), `${method} ${path}`).toMatchObject({ error });
    }
    expect(app.count("personal_access_tokens")).toBe(1);
    expect(app.db.value("SELECT token_version FROM users", "token_version")).toBe(versionBefore);
    expect(app.db.value("SELECT count(*) AS n FROM spaces WHERE status = 'active'", "n")).toBe(1);
  });
});

describe("10-minute Reauth window", () => {
  it("gates every high-risk route, is bound to one session, and closes after 600 seconds", async () => {
    const app = await authApp();
    const owner = await app.bootstrap();
    const member = await app.invitee(owner, "demo-member");
    const other = await app.sessionFrom(await app.login());
    app.clock.advanceByMinutes(11); // close the window opened while inviting
    const routes: [string, string, object?][] = [
      ["POST", "/api/web/password", { current_password: PASSWORD, new_password: "another-password-0006" }],
      ["POST", "/api/web/sessions/revoke-all", {}],
      ["DELETE", "/api/web/sessions/" + other.sessionId],
      ["POST", "/api/web/totp/start", { password: PASSWORD }],
      ["POST", "/api/web/totp/disable", { password: PASSWORD, code: "000000" }],
      ["POST", "/api/web/totp/recovery-codes", { code: "000000" }],
      ["POST", "/api/tokens", { name: "高危令牌" }],
      ["DELETE", "/api/tokens/pat_demo_missing"],
      ["POST", "/api/admin/invites", { expires_at: iso(app.clock.nowMs() + 60_000), max_uses: 1, role: "member" }],
      ["DELETE", "/api/admin/invites/inv_demo_missing"],
      ["POST", `/api/spaces/${owner.personalId}/dissolve`, { confirm_name: "个人空间" }],
      ["POST", `/api/spaces/${owner.personalId}/export/json`],
      ["PATCH", `/api/spaces/${owner.personalId}/members/${member.userId}`, { role: "owner" }],
      ["DELETE", `/api/spaces/${owner.personalId}/members/${member.userId}`],
      ["POST", `/api/spaces/${owner.personalId}/reconciliation/grants`, { expires_in_days: 1 }],
      ["DELETE", `/api/spaces/${owner.personalId}/reconciliation/grants/day_demo_missing`],
    ];
    const snapshot = () => ["personal_access_tokens", "invite_codes", "reconciliation_day_grants", "space_members"].map((t) => app.count(t));
    const before = snapshot();
    for (const [method, path, body] of routes) {
      const response = await app.web(path, method, body, owner);
      expect(response.status, `${method} ${path}`).toBe(403);
      expect(await response.json(), `${method} ${path}`).toEqual({
        error: "reauth_required", code: "reauth_required", details: { reauth_window_seconds: 600 },
      });
    }
    expect(snapshot()).toEqual(before);
    expect((await app.web("/api/web/me", "GET", undefined, owner)).status).toBe(200);

    const wrong = await app.reauth(owner, "wrong-password-0006");
    expect(wrong.status).toBe(401);
    expect(await wrong.json()).toMatchObject({ error: "invalid_credentials" });
    expect((await app.web("/api/auth/reauth", "POST", { password: PASSWORD, extra: true }, owner)).status).toBe(400);
    const ok = await app.reauth(owner);
    expect(ok.status).toBe(200);
    const reauthAt = app.clock.nowMs();
    expect(await ok.json()).toEqual({ reauthed: true, reauth_expires_at: iso(reauthAt + 600_000), reauth_window_seconds: 600 });
    expect(await (await app.web("/api/web/me", "GET", undefined, owner)).json()).toMatchObject({ reauth_expires_at: iso(reauthAt + 600_000) });
    // The window never leaks to another session of the same user.
    expect((await app.web("/api/tokens", "POST", { name: "借用窗口" }, other)).status).toBe(403);

    app.clock.advanceBySeconds(600);
    expect((await app.web("/api/tokens", "POST", { name: "窗口末尾" }, owner)).status).toBe(201);
    app.clock.advanceBySeconds(1);
    expect((await app.web("/api/tokens", "POST", { name: "窗口已过" }, owner)).status).toBe(403);
    expect(await (await app.web("/api/web/me", "GET", undefined, owner)).json()).toMatchObject({ reauth_expires_at: null });

    // Native sessions re-authenticate with their own Bearer and the same window semantics.
    const native = await app.mobile();
    expect((await app.native("/api/mobile/auth/revoke-all", "POST", undefined, native.token)).status).toBe(403);
    const nativeOk = await app.reauthNative(native.token);
    expect(nativeOk.status).toBe(200);
    expect(await (await app.native("/api/mobile/auth/me", "GET", undefined, native.token)).json())
      .toMatchObject({ reauth_expires_at: iso(app.clock.nowMs() + 600_000) });
    const denials = app.db.value<number>("SELECT count(*) AS n FROM security_audit_logs WHERE outcome = 'denied' AND error_code = 'reauth_required'", "n");
    expect(denials).toBeGreaterThanOrEqual(routes.length + 2);
  }, 30_000);
});

describe("TOTP with multiple one-time recovery codes", () => {
  it("keeps zero-enumeration order, consumes single codes without disabling TOTP and resets codes", async () => {
    const app = await authApp();
    const owner = await app.bootstrap();
    const { otp, recoveryCodes, legacyRecovery, bound } = await app.enableTotp(owner);
    expect(recoveryCodes).toHaveLength(8);
    for (const code of recoveryCodes) expect(code).toMatch(RECOVERY_RE);
    expect(new Set(recoveryCodes).size).toBe(8);
    const stored = JSON.stringify(app.db.all("SELECT * FROM totp_recovery_codes"));
    for (const code of recoveryCodes) {
      expect(stored).not.toContain(code);
      expect(stored).not.toContain(code.replace(/-/g, ""));
    }
    expect(await (await app.web("/api/web/me", "GET", undefined, bound)).json()).toMatchObject({ totp_enabled: true, remaining_recovery_codes: 8 });

    const wrongPassword = await app.login("demo-owner", { password: "wrong-password-0006", totp_code: otp() });
    expect(wrongPassword.status).toBe(401);
    expect(await wrongPassword.json()).toEqual({ error: "invalid_credentials", code: "invalid_credentials" });
    const unknown = await app.login("demo-nobody", { totp_code: otp() });
    expect(await unknown.json()).toEqual({ error: "invalid_credentials", code: "invalid_credentials" });
    const missing = await app.login();
    expect(missing.status).toBe(401);
    expect(await missing.json()).toEqual({ error: "totp_required", code: "totp_required", details: { totp_required: true } });
    const badCode = await app.login("demo-owner", { totp_code: "000000" });
    expect(await badCode.json()).toMatchObject({ error: "totp_invalid", details: { totp_required: true } });
    const nativeMissing = await app.mobileLogin();
    expect(await nativeMissing.json()).toMatchObject({ error: "totp_required" });

    const step = otp();
    const replay = await Promise.all([app.login("demo-owner", { totp_code: step }), app.login("demo-owner", { totp_code: step })]);
    expect(replay.map((r) => r.status).sort()).toEqual([200, 401]);

    const recovered = await app.login("demo-owner", { recovery_code: recoveryCodes[0]!.toLowerCase() });
    expect(recovered.status).toBe(200);
    expect(await recovered.json()).toEqual({ ok: true, recovery_code_used: true, remaining_recovery_codes: 7 });
    expect(app.db.value("SELECT last_step IS NOT NULL AS on_ FROM local_credentials", "on_")).toBe(1);
    const reused = await app.login("demo-owner", { recovery_code: recoveryCodes[0] });
    expect(await reused.json()).toMatchObject({ error: "totp_invalid" });
    expect((await app.login("demo-owner", { password: "wrong-password-0006", recovery_code: recoveryCodes[1] })).status).toBe(401);
    expect(app.db.value("SELECT count(*) AS n FROM totp_recovery_codes WHERE used_at IS NULL", "n")).toBe(7);

    const viaNative = await app.mobile("demo-owner", { recovery_code: recoveryCodes[1] });
    expect(viaNative).toMatchObject({ recovery_code_used: true, remaining_recovery_codes: 6, totp_enabled: true });

    // Reset: Reauth + TOTP code; every previous code (multi and legacy single) stops working.
    const fresh = await app.sessionFrom(await app.login("demo-owner", { recovery_code: recoveryCodes[2] }));
    expect((await app.web("/api/web/totp/recovery-codes", "POST", { code: otp() }, fresh)).status).toBe(403);
    expect((await app.reauth(fresh)).status).toBe(200);
    app.clock.advanceBySeconds(31);
    expect((await app.web("/api/web/totp/recovery-codes", "POST", { code: "000000" }, fresh)).status).toBe(401);
    const reset = await app.web("/api/web/totp/recovery-codes", "POST", { code: otp() }, fresh);
    expect(reset.status).toBe(200);
    const { recovery_codes: renewed, remaining_recovery_codes: remaining } = await reset.json<{ recovery_codes: string[]; remaining_recovery_codes: number }>();
    expect(remaining).toBe(8);
    expect(renewed.filter((code) => recoveryCodes.includes(code))).toEqual([]);
    expect(await (await app.login("demo-owner", { recovery_code: recoveryCodes[3] })).json()).toMatchObject({ error: "totp_invalid" });
    expect(await (await app.login("demo-owner", { code: legacyRecovery })).json()).toMatchObject({ error: "totp_invalid" });
    expect((await app.login("demo-owner", { code: renewed[0] })).status).toBe(200);
    expect(app.db.value("SELECT last_step IS NOT NULL AS on_ FROM local_credentials", "on_")).toBe(1);
  }, 30_000);
});

describe("TOTP disable after losing the authenticator", () => {
  it("signs in with a recovery code, disables TOTP with another one and rejects consumed codes", async () => {
    const app = await authApp();
    const owner = await app.bootstrap();
    const first = await app.enableTotp(owner);
    // Authenticator lost: sign in with a recovery code only.
    const lost = await app.sessionFrom(await app.login("demo-owner", { recovery_code: first.recoveryCodes[0] }));
    expect((await app.web("/api/web/totp/disable", "POST", { password: PASSWORD, recovery_code: first.recoveryCodes[1] }, lost)).status).toBe(403);
    expect((await app.reauth(lost)).status).toBe(200);
    const consumed = await app.web("/api/web/totp/disable", "POST", { password: PASSWORD, recovery_code: first.recoveryCodes[0] }, lost);
    expect(consumed.status).toBe(401);
    expect(await consumed.json()).toMatchObject({ error: "totp_invalid" });
    expect((await app.web("/api/web/totp/disable", "POST", { password: "wrong-password-0006", recovery_code: first.recoveryCodes[1] }, lost)).status).toBe(401);
    expect(app.db.value("SELECT last_step IS NOT NULL AS on_ FROM local_credentials", "on_")).toBe(1);
    expect(app.db.value("SELECT count(*) AS n FROM totp_recovery_codes WHERE used_at IS NULL", "n")).toBe(7);

    const disabled = await app.web("/api/web/totp/disable", "POST", { password: PASSWORD, recovery_code: first.recoveryCodes[1] }, lost);
    expect(disabled.status, await disabled.clone().text()).toBe(200);
    expect(await disabled.json()).toEqual({ ok: true, recovery_code_used: true });
    expect(app.db.get("SELECT encrypted_seed, recovery_hash, last_step FROM local_credentials"))
      .toEqual({ encrypted_seed: null, recovery_hash: null, last_step: null });
    expect(app.count("totp_recovery_codes")).toBe(0);
    expect((await app.web("/api/web/me", "GET", undefined, lost)).status).toBe(401);
    expect(app.audit().filter((row) => row.session_id === lost.sessionId).map((row) => `${row.event}:${row.outcome}`))
      .toEqual(expect.arrayContaining(["totp_disable:invalid", "totp_disable:ok", "totp_recovery_used:ok"]));

    // The consumed code is dead everywhere: login and a second disable both fail.
    expect(await (await app.login("demo-owner", { recovery_code: first.recoveryCodes[1] })).json())
      .toMatchObject({ error: "invalid_credentials" });
    const plain = await app.sessionFrom(await app.login());
    expect((await app.reauth(plain)).status).toBe(200);
    expect((await app.web("/api/web/totp/disable", "POST", { password: PASSWORD, recovery_code: first.recoveryCodes[1] }, plain)).status).toBe(401);

    // Re-bind with `totp_code`, then disable with the legacy single recovery code from `start`.
    const second = await app.enableTotp(plain, "totp_code");
    expect(second.recoveryCodes).toHaveLength(8);
    expect((await app.reauth(second.bound)).status).toBe(200);
    const legacy = await app.web("/api/web/totp/disable", "POST", { password: PASSWORD, recovery_code: second.legacyRecovery }, second.bound);
    expect(legacy.status).toBe(200);
    expect(await legacy.json()).toEqual({ ok: true, recovery_code_used: true });
    expect(app.db.value("SELECT last_step FROM local_credentials", "last_step")).toBeNull();
  }, 30_000);
});

describe("security audit, RFC 9457 negotiation and day-grant prefixes", () => {
  it("persists security events without secrets", async () => {
    const app = await authApp();
    const owner = await app.bootstrap();
    expect((await app.login("demo-owner", { password: "wrong-password-0006" })).status).toBe(401);
    expect((await app.reauth(owner, "wrong-password-0006")).status).toBe(401);
    expect((await app.reauth(owner)).status).toBe(200);
    const pat = await (await app.web("/api/tokens", "POST", { name: "审计令牌" }, owner)).json<{ token: string; id: string }>();
    expect((await app.web("/api/tokens/" + pat.id, "DELETE", undefined, owner)).status).toBe(204);
    const native = await app.mobile();
    const { recoveryCodes, bound } = await app.enableTotp(owner);
    expect((await app.login("demo-owner", { recovery_code: recoveryCodes[0] })).status).toBe(200);
    expect((await app.web("/api/web/sessions/revoke-all", "POST", {}, bound)).status).toBe(403);
    const rows = app.audit();
    const events = rows.map((row) => `${row.event}:${row.outcome}`);
    for (const expected of ["bootstrap:ok", "login:invalid", "reauth:invalid", "reauth:ok", "token_create:ok", "token_revoke:ok",
      "login:ok", "totp_enable:ok", "totp_recovery_used:ok", "session_revoke_all:denied"]) {
      expect(events, expected).toContain(expected);
    }
    expect(rows.find((row) => row.event === "login" && row.actor_id === null && row.outcome === "invalid")).toBeTruthy();
    expect(rows.some((row) => row.actor_kind === "mobile" || row.target_type === "mobile_session")).toBe(true);
    const dump = JSON.stringify(rows);
    for (const secret of [PASSWORD, "wrong-password-0006", pat.token, native.token, owner.cookie.split("=")[1]!, owner.csrf,
      ...recoveryCodes, hashTokenSync(native.token), BOOTSTRAP]) {
      expect(dump).not.toContain(secret);
    }
  }, 30_000);

  it("negotiates application/problem+json while keeping legacy JSON and protocol errors untouched", async () => {
    const app = await authApp();
    const owner = await app.bootstrap();
    const problem = await app.web("/api/web/me", "GET", undefined, undefined, { Accept: "application/problem+json" });
    expect(problem.status).toBe(401);
    expect(problem.headers.get("Content-Type")).toBe("application/problem+json");
    expect(problem.headers.get("Vary")).toContain("Accept");
    const body = await problem.json<Record<string, unknown>>();
    expect(body).toMatchObject({
      type: "urn:ledger:problem:session_required", title: "Unauthorized", status: 401,
      code: "session_required", error: "session_required",
    });
    expect(body.request_id).toMatch(/^[0-9a-f-]{36}$/);
    expect(typeof body.detail).toBe("string");

    const reauth = await app.web("/api/tokens", "POST", { name: "协商" }, owner, { Accept: "application/json, application/problem+json" });
    expect(reauth.status).toBe(403);
    expect(await reauth.json()).toMatchObject({ code: "reauth_required", status: 403, details: { reauth_window_seconds: 600 } });

    const legacy = await app.web("/api/web/me", "GET", undefined, undefined, { Accept: "application/json" });
    expect(legacy.headers.get("Content-Type")).toMatch(/^application\/json/);
    expect(legacy.headers.get("Vary")).toContain("Accept");
    expect(await legacy.json()).toEqual({ error: "session_required", code: "session_required" });
    const zero = await app.web("/api/web/me", "GET", undefined, undefined, { Accept: "application/problem+json;q=0, application/json" });
    expect(await zero.json()).toEqual({ error: "session_required", code: "session_required" });

    const oauth = await app.fetch("/oauth/token", {
      method: "POST",
      headers: { "Content-Type": "application/x-www-form-urlencoded", Accept: "application/problem+json" },
      body: "grant_type=authorization_code&code=invalid",
    });
    expect(oauth.headers.get("Content-Type")).toMatch(/^application\/json/);
    const oauthBody = await oauth.json<Record<string, unknown>>();
    expect(typeof oauthBody.error).toBe("string");
    expect(oauthBody).not.toHaveProperty("code");
    expect(oauthBody).not.toHaveProperty("type");
    const mcp = await app.fetch("/mcp", {
      method: "POST",
      headers: { "Content-Type": "application/json", Accept: "application/problem+json" },
      body: JSON.stringify({ jsonrpc: "2.0", id: 1, method: "ping" }),
    });
    expect(mcp.status).toBe(401);
    expect(await mcp.json()).toEqual({ error: "unauthorized" });
  });

  it("stores ldg_day_<8> prefixes for new grants and masks legacy ones", async () => {
    const app = await authApp();
    const owner = await app.bootstrap();
    const now = app.clock.nowIso();
    app.db.run(
      `INSERT INTO reconciliation_day_grants (id, token_hash, space_id, user_id, created_at, expires_at)
       VALUES ('day_demo_legacy', ?, ?, ?, ?, ?)`,
      hashTokenSync("ldg_day_" + randomToken()), owner.personalId, owner.userId, now, iso(app.clock.nowMs() + DAY),
    );
    const grants = `/api/spaces/${owner.personalId}/reconciliation/grants`;
    expect((await app.web(grants, "POST", { expires_in_days: 1 }, owner)).status).toBe(403);
    expect((await app.reauth(owner)).status).toBe(200);
    const created = await app.web(grants, "POST", { expires_in_days: 1 }, owner);
    expect(created.status).toBe(201);
    const { token, token_prefix: prefix } = await created.json<{ token: string; token_prefix: string }>();
    expect(prefix).toBe(token.slice(0, 16));
    expect(prefix).toMatch(/^ldg_day_[A-Za-z0-9_-]{8}$/);
    const list = await (await app.web(grants, "GET", undefined, owner)).json<{ grants: { id: string; token_prefix: string }[] }>();
    expect(Object.fromEntries(list.grants.map((g) => [g.id === "day_demo_legacy" ? "legacy" : "new", g.token_prefix])))
      .toEqual({ legacy: "ldg_day_***", new: prefix });
    expect(JSON.stringify(list)).not.toContain(token);
  });
});

describe("OpenAPI 3.1 pilot contract", () => {
  it("declares 3.1.0 and every documented operation is a routed server endpoint", async () => {
    const spec = readFileSync(resolve(import.meta.dirname, "../api/openapi.yaml"), "utf8");
    expect(spec).toMatch(/^openapi: 3\.1\.0$/m);
    const operations: [string, string][] = [];
    let current = "";
    for (const line of spec.split("\n")) {
      const path = /^ {2}(\/[^:]+):\s*$/.exec(line);
      if (path) current = path[1]!;
      const method = /^ {4}(get|post|put|patch|delete):\s*$/.exec(line);
      if (method && current) operations.push([method[1]!.toUpperCase(), current]);
      if (/^components:/.test(line)) break;
    }
    expect(operations.length).toBeGreaterThanOrEqual(20);
    const app = await authApp();
    await app.bootstrap();
    for (const [method, template] of operations) {
      const path = template
        .replace("{spaceId}", "spc_demo")
        .replace("{batchId}", "batch_demo")
        .replace("{sessionId}", "00000000-0000-4000-8000-000000000000")
        .replace("{action}", "start");
      const response = await app.web(path, method, method === "GET" ? undefined : {});
      const body = await response.text();
      expect(response.status === 404 && body.includes('"not_found"'), `${method} ${template} -> ${response.status} ${body}`).toBe(false);
    }
  });
});
