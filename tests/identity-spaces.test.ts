import { createHmac } from "node:crypto";
import { reset } from "cloudflare:test";
import { afterEach, describe, expect, it } from "vitest";
import { isForeignKeysEnabled } from "../src/platform/d1";
import { createTestSeam } from "./helpers/seam";

const ORIGIN = "https://ledger.example.com";
const BOOTSTRAP = crypto.randomUUID();
const TABLES = ["system_state", "users", "local_credentials", "spaces", "space_members",
  "invite_code_redemptions", "web_sessions"] as const;

interface BrowserSession {
  cookie: string;
  csrf: string;
  userId: string;
  personalId: string;
}
interface Invite { id: string; code: string }

async function testApp(options: { bootstrap?: boolean; origin?: string } = {}) {
  const origin = options.origin ?? ORIGIN;
  const seam = await createTestSeam({
    upToPrefix: "0002",
    envOverrides: { PUBLIC_ORIGIN: origin, ...(options.bootstrap === false ? {} : { BOOTSTRAP_INVITE_CODE: BOOTSTRAP }) },
  });

  function request(path: string | URL, method = "GET", body?: object, session?: BrowserSession,
    overrides?: Record<string, string | null>) {
    const headers = new Headers();
    if (method !== "GET") {
      headers.set("Origin", origin);
      headers.set("Sec-Fetch-Site", "same-origin");
    }
    if (body !== undefined) headers.set("Content-Type", "application/json");
    if (session) {
      headers.set("Cookie", session.cookie);
      headers.set("X-CSRF-Token", session.csrf);
    }
    for (const [key, value] of Object.entries(overrides ?? {})) {
      if (value === null) headers.delete(key);
      else headers.set(key, value);
    }
    return seam.fetch(new Request(new URL(path, origin), {
      method, headers, ...(body !== undefined ? { body: JSON.stringify(body) } : {}),
    }));
  }

  async function start(subject: string, opts: {
    bootstrap?: boolean; invite?: string; session?: BrowserSession;
  } = {}) {
    const { bootstrap, invite, session } = opts;
    return { submit: () => request(bootstrap ? "/api/auth/bootstrap" : "/api/auth/login", "POST", {
      username: subject, password: "synthetic-password", invite_code: bootstrap ? BOOTSTRAP : invite,
    }, session) };
  }

  async function sessionFrom(response: Response): Promise<BrowserSession> {
    expect(response.status, await response.clone().text()).toBe(200);
    const cookie = response.headers.getSetCookie().find((value) => value.includes("ledger_session="))!.split(";")[0]!;
    const me = await request("/api/web/me", "GET", undefined, undefined, { cookie });
    expect(me.status).toBe(200);
    const payload = await me.json<{
      user: { id: string }; csrf_token: string; spaces: { kind: string; id: string }[];
    }>();
    return {
      cookie, csrf: payload.csrf_token, userId: payload.user.id,
      personalId: payload.spaces.find((space) => space.kind === "personal")!.id,
    };
  }

  async function login(subject: string, opts?: Parameters<typeof start>[1]) {
    return sessionFrom(await (await start(subject, opts)).submit());
  }

  async function counts() {
    const results = await seam.db.batch<{ count: number }>(
      TABLES.map((table) => seam.db.prepare("SELECT count(*) AS count FROM " + table)),
    );
    return Object.fromEntries(TABLES.map((table, index) => [table, results[index]!.results[0]!.count]));
  }

  async function issue(session: BrowserSession, base = "/api/admin/invites", maxUses = 1, role = "member") {
    const response = await request(base, "POST", {
      expires_at: new Date(seam.clock.nowMs() + 60_000).toISOString(), max_uses: maxUses, role,
    }, session);
    expect(response.status, await response.clone().text()).toBe(201);
    return response.json<Invite>();
  }

  async function createHousehold(session: BrowserSession) {
    const response = await request("/api/spaces", "POST", { name: "示例家庭" }, session);
    expect(response.status, await response.clone().text()).toBe(201);
    return (await response.json<{ id: string }>()).id;
  }

  return { ...seam, start, request, sessionFrom, login, counts, issue, createHousehold };
}

afterEach(async () => { await reset(); });

describe("T2 admin bootstrap and local login", () => {
  it("rejects unconfigured and incorrect bootstrap before recording login state", async () => {
    const disabled = await testApp({ bootstrap: false });
    expect((await disabled.request("/api/auth/bootstrap", "POST", { invite_code: BOOTSTRAP })).status).toBe(403);
    const app = await testApp();
    const body = { username: "new-admin", password: "synthetic-password", invite_code: "different" };
    const invalid = await app.request("/api/auth/bootstrap", "POST", body);
    expect(invalid.status).toBe(403);
    expect(await invalid.json()).toMatchObject({ error: "invalid_bootstrap_invite_code" });
    expect((await app.request("/api/auth/login", "POST", {  })).status).toBe(403);
    expect(await app.db.prepare("SELECT 1 FROM oauth_login_states").first()).toBeNull();
    expect(Object.values(await app.counts())).toEqual(Array(TABLES.length).fill(0));
  });

  it("closes bootstrap when a User already exists without a system state row", async () => {
    const app = await testApp();
    const now = new Date(app.clock.nowMs()).toISOString();
    await app.db.prepare(`INSERT INTO users (id, display_name, created_at, updated_at)
      VALUES ('demo-legacy', 'demo', ?, ?)`).bind(now, now).run();
    expect(await (await app.request("/api/auth/options")).json())
      .toMatchObject({ initialized: true, bootstrap_available: false });
    const attempt = await (await app.start("new-admin", { bootstrap: true })).submit();
    expect(attempt.status).toBe(409);
    expect(await attempt.json()).toMatchObject({ error: "bootstrap_closed" });
    expect(await app.counts()).toMatchObject({ users: 1, system_state: 0 });
  });

  it("applies the T1–T2 prefix with foreign keys and atomically bootstraps exactly one admin", async () => {
    const app = await testApp();
    expect(app.migrationResult?.applied).toEqual(["0001_t1_foundation.sql", "0002_t2_identity_spaces.sql"]);
    expect(await isForeignKeysEnabled(app.db)).toBe(true);
    const [first, second] = await Promise.all([
      app.start("admin-first", { bootstrap: true }),
      app.start("admin-second", { bootstrap: true }),
    ]);
    const responses = await Promise.all([first.submit(), second.submit()]);
    expect(responses.map((response) => response.status).sort()).toEqual([200, 409]);
    const winner = await app.sessionFrom(responses.find((response) => response.status === 200)!);
    expect(await app.counts()).toEqual({
      system_state: 1, users: 1, local_credentials: 1, spaces: 1, space_members: 1,
      invite_code_redemptions: 0, web_sessions: 1,
    });
    expect(await app.db.prepare("SELECT 1 FROM oauth_login_states").first()).toBeNull();
    expect(await app.db.prepare("SELECT is_admin, default_space_id FROM users").first())
      .toEqual({ is_admin: 1, default_space_id: winner.personalId });
    expect(await app.db.prepare("SELECT role FROM space_members").first()).toEqual({ role: "owner" });
    expect(await app.db.prepare("PRAGMA foreign_key_check").all()).toMatchObject({ results: [] });
    await expect(app.db.prepare("UPDATE users SET default_space_id = 'missing-space'").run()).rejects.toThrow(/FOREIGN KEY/);
    expect((await app.request("/api/auth/bootstrap", "POST", { invite_code: BOOTSTRAP })).status).toBe(409);
  });

  it("rejects retired callbacks, wrong credentials and excessive attempts", async () => {
    const app = await testApp();
    await app.login("admin", { bootstrap: true });
    expect((await app.request("/oauth/external/github/callback")).status).toBe(404);
    for (let i = 0; i < 10; i++) {
      const result = await app.request("/api/auth/login", "POST", { username: "ADMIN", password: "incorrect-password" });
      expect(result.status).toBe(i < 9 ? 401 : 429);
    }
    app.clock.advanceByMinutes(1);
    await app.login("admin");
  });

  it.each(["disable", "recover"])("binds a seed to the session and supports %s without replay", async mode => {
    const app = await testApp();
    app.env.TOTP_KEY = crypto.randomUUID();
    const password = "synthetic-password";
    const admin = await app.login("admin", { bootstrap: true });
    const second = await app.login("admin");
    const post = (action: string, body: object, session?: BrowserSession) =>
      app.request("/api/web/totp/" + action, "POST", body, session ?? admin);
    const begin = await post("start", { password });
    expect(begin.status).toBe(200);
    expect(begin.headers.get("Cache-Control")).toBe("no-store");
    const { uri, recovery } = await begin.json<{ uri: string; recovery: string }>();
    const secret = new URL(uri).searchParams.get("secret")!;
    const stored = await app.db.prepare("SELECT * FROM local_credentials").first();
    expect([password, recovery, secret].some(v => JSON.stringify(stored).includes(v))).toBe(false);
    const bits = [...secret].map(c => "ABCDEFGHIJKLMNOPQRSTUVWXYZ234567".indexOf(c).toString(2).padStart(5, "0")).join("");
    const key = Buffer.from(bits.match(/.{8}/g)!.map(x => parseInt(x, 2)));
    const otp = () => {
      const buf = Buffer.alloc(8);
      buf.writeBigUInt64BE(BigInt(Math.floor(app.clock.nowMs() / 30000)));
      const hmac = createHmac("sha1", key).update(buf).digest();
      return String((hmac.readUInt32BE(hmac[19]! & 15) & 0x7fffffff) % 1000000).padStart(6, "0");
    };
    const code = otp();
    expect((await post("confirm", { code }, second)).status).toBe(401);
    expect((await post("confirm", { code: "invalid" })).status).toBe(401);
    expect(await app.db.prepare("SELECT last_step FROM local_credentials").first("last_step")).toBeNull();
    const bound = await app.sessionFrom(await post("confirm", { code }));
    for (const session of [admin, second]) expect((await app.request("/api/web/me", "GET", undefined, session)).status).toBe(401);
    const login = (value: string) => app.request("/api/auth/login", "POST", { username: "admin", password, code: value });
    expect((await login("")).status).toBe(401);
    expect((await login(code)).status).toBe(401);
    app.clock.advanceByMinutes(1);
    const fresh = otp();
    const attempts = await Promise.all([login(fresh), login(fresh)]);
    expect(attempts.map(r => r.status).sort()).toEqual([200, 401]);
    app.clock.advanceByMinutes(1);
    if (mode === "disable") {
      expect((await post("disable", { password: "wrong-password", code: otp() }, bound)).status).toBe(401);
      expect((await post("disable", { password, code: otp() }, bound)).status).toBe(200);
    } else {
      expect((await login(recovery)).status).toBe(200);
    }
    expect((await app.request("/api/web/me", "GET", undefined, bound)).status).toBe(401);
    expect((await login(recovery)).status).toBe(401);
    expect((await login("")).status).toBe(200);
  });

  it("uses unprefixed cookies on local HTTP", async () => {
    const app = await testApp({ origin: "http://localhost:8787" });
    const started = await app.start("admin", { bootstrap: true });
    const response = await started.submit();
    const sessionCookie = response.headers.getSetCookie().find((value) => value.startsWith("ledger_session="))!;
    expect(sessionCookie).toMatch(/HttpOnly/);
    expect(sessionCookie).toMatch(/SameSite=Lax/);
    expect(sessionCookie).not.toContain("Secure");
    expect((await app.sessionFrom(response)).cookie).toMatch(/^ledger_session=/);
  });

  it("issues a secure session, enforces session expiry and version and destroys the session on logout", async () => {
    const app = await testApp();
    const started = await app.start("admin", { bootstrap: true });
    const response = await started.submit();
    expect(response.headers.getSetCookie().find((cookie) => cookie.startsWith("__Host-ledger_session=")))
      .toMatch(/(?=.*Path=\/)(?=.*HttpOnly)(?=.*SameSite=Lax)(?=.*Secure)/);
    const admin = await app.sessionFrom(response);
    expect(await app.db.prepare("SELECT token_hash, csrf_token_hash FROM web_sessions").first())
      .not.toMatchObject({ csrf_token_hash: admin.csrf });
    expect((await app.request("/api/web/logout", "POST", undefined, admin)).status).toBe(204);
    expect(await app.db.prepare("SELECT 1 FROM web_sessions").first()).toBeNull();
    expect((await app.request("/api/web/me", "GET", undefined, admin)).status).toBe(401);

    const renewed = await app.login("admin");
    await app.db.prepare("UPDATE users SET token_version = token_version + 1").run();
    expect((await app.request("/api/web/me", "GET", undefined, renewed)).status).toBe(401);
    const live = await app.login("admin");
    app.clock.advanceByDays(7);
    expect((await app.request("/api/web/me", "GET", undefined, live)).status).toBe(401);
  });
});

describe("T2 invite redemption and Space-first access", () => {
  it("uses only the last invite slot once, exposes the code only at creation, and rejects exhaustion", async () => {
    const app = await testApp();
    const admin = await app.login("admin", { bootstrap: true });
    const invite = await app.issue(admin);
    const inventory = await app.request("/api/admin/invites", "GET", undefined, admin);
    const listed = await inventory.text();
    expect(listed).toContain(invite.id);
    expect(listed).not.toContain(invite.code);
    expect(listed).not.toContain("code_hash");
    expect(await app.db.prepare("SELECT code_hash FROM invite_codes").first("code_hash")).not.toBe(invite.code);

    const [a, b] = await Promise.all([
      app.start("member-a", { invite: invite.code }),
      app.start("member-b", { invite: invite.code }),
    ]);
    const responses = await Promise.all([a.submit(), b.submit()]);
    expect(responses.map((response) => response.status).sort()).toEqual([200, 409]);
    const after = await app.counts();
    expect(after).toEqual({
      system_state: 1, users: 2, local_credentials: 2, spaces: 2, space_members: 2,
      invite_code_redemptions: 1, web_sessions: 2,
    });
    expect((await (await app.start("member-c", { invite: invite.code })).submit()).status).toBe(409);
    expect(await app.counts()).toEqual(after);
    expect(await app.db.prepare("SELECT used_count FROM invite_codes").first("used_count")).toBe(1);
  });

  it.each(["expired", "revoked", "deleting"] as const)("rolls back a %s Household Space invitation", async (rejected) => {
    const app = await testApp();
    const owner = await app.login("admin", { bootstrap: true });
    const space = await app.createHousehold(owner);
    const path = "/api/spaces/" + space + "/invites";
    const invite = await app.issue(owner, path);
    const pending = await app.start("prospective-member", { invite: invite.code });
    if (rejected === "expired") app.clock.advanceByMinutes(1);
    if (rejected === "revoked") expect((await app.request(path + "/" + invite.id, "DELETE", undefined, owner)).status).toBe(204);
    if (rejected === "deleting") await app.db.prepare("UPDATE spaces SET status = 'deleting' WHERE id = ?").bind(space).run();
    const before = await app.counts();
    expect((await pending.submit()).status).toBe(409);
    expect(await app.counts()).toEqual(before);
    expect(await app.db.prepare("SELECT used_count, last_write_token FROM invite_codes").first())
      .toEqual({ used_count: 0, last_write_token: "" });
  });

  it("enforces all three CSRF conditions across every Web Session write route", async () => {
    const app = await testApp();
    const admin = await app.login("admin", { bootstrap: true });
    const spaceId = await app.createHousehold(admin);
    const space = "/api/spaces/" + spaceId;
    const invite = await app.issue(admin);
    const member = await app.login("member", { invite: invite.code });
    const inviteInput = { max_uses: 2, expires_at: "2026-06-16T00:00:00.000Z" };
    const routes = [
      ["/api/web/totp/start", "POST", {}],
      ["/api/web/logout", "POST", undefined],
      ["/api/admin/invites", "POST", inviteInput],
      ["/api/admin/invites/" + invite.id, "DELETE", undefined],
      ["/api/spaces", "POST", { name: "Rejected space" }],
      [space, "PATCH", { name: "Rejected rename" }],
      [space + "/default", "PUT", undefined],
      [space + "/leave", "POST", undefined],
      [space + "/members/" + admin.userId, "PATCH", { role: "member" }],
      [space + "/members/" + admin.userId, "DELETE", undefined],
      [space + "/invites", "POST", inviteInput],
      [space + "/invites/" + invite.id, "DELETE", undefined],
      ["/api/auth/login", "POST", {  }],
    ] as const;
    const before = await app.counts();
    for (const [path, method, body] of routes) {
      for (const [headers, error] of [
        [{ Origin: "https://other.example.com" }, "invalid_origin"],
        [{ Origin: null }, "invalid_origin"],
        [{ "Sec-Fetch-Site": "same-site" }, "invalid_fetch_site"],
        [{ "Sec-Fetch-Site": null }, "invalid_fetch_site"],
        [{ "X-CSRF-Token": null }, "invalid_csrf_token"],
        [{ "X-CSRF-Token": member.csrf }, "invalid_csrf_token"],
      ] as const) {
        const response = await app.request(path, method, body, admin, headers);
        expect(response.status, path).toBe(403);
        expect(await response.json(), path).toEqual({ error });
      }
    }
    expect(await app.counts()).toEqual(before);
    expect((await app.request("/api/admin/invites", "GET", undefined, member)).status).toBe(403);
    expect((await app.request("/api/admin/invites", "POST", inviteInput, member)).status).toBe(403);
  });

  it("manages members, roles, settings, defaults and exit while isolating each Space", async () => {
    const app = await testApp();
    const owner = await app.login("admin", { bootstrap: true });
    const spaceId = await app.createHousehold(owner);
    const space = "/api/spaces/" + spaceId;
    expect((await app.request(space, "PATCH", { name: "示例家庭账本", timezone: "Pacific/Auckland" }, owner)).status).toBe(204);
    expect((await app.request(space, "PATCH", { timezone: "+08:00" }, owner)).status).toBe(400);
    expect((await app.request(space, "PATCH", { timezone: "UTC+8" }, owner)).status).toBe(400);
    expect((await app.request(space, "PATCH", { base_currency: "USD" }, owner)).status).toBe(204);
    await app.db.prepare("UPDATE spaces SET base_currency_locked = 1 WHERE id = ?").bind(spaceId).run();
    expect((await app.request(space, "PATCH", { base_currency: "JPY" }, owner)).status).toBe(409);
    expect((await app.request(space + "/leave", "POST", undefined, owner)).status).toBe(409);
    expect((await app.request(space + "/members/" + owner.userId, "DELETE", undefined, owner)).status).toBe(409);
    expect((await app.request(space + "/members/" + owner.userId, "PATCH", { role: "member" }, owner)).status).toBe(409);

    const householdInvite = await app.issue(owner, space + "/invites", 2);
    const member = await app.login("new-member", { invite: householdInvite.code });
    const other = await app.login("existing-user", { invite: (await app.issue(owner)).code });
    expect((await app.request(space + "/members", "GET", undefined, other)).status).toBe(403);
    expect((await app.request(space + "/default", "PUT", undefined, other)).status).toBe(403);
    const joined = await app.login("existing-user", { invite: householdInvite.code, session: other });
    expect(joined.userId).toBe(other.userId);
    expect((await app.request("/api/web/me", "GET", undefined, other)).status).toBe(401);
    const members = await app.request(space + "/members", "GET", undefined, member);
    expect(await members.json()).toMatchObject({ members: expect.arrayContaining([
      { user_id: owner.userId, role: "owner", display_name: "admin", joined_at: expect.any(String) },
      { user_id: member.userId, role: "member", display_name: "new-member", joined_at: expect.any(String) },
    ]) });
    expect((await app.request(space + "/default", "PUT", undefined, member)).status).toBe(204);
    const current = await app.request("/api/web/me", "GET", undefined, member);
    expect(await current.json()).toMatchObject({ default_space_id: spaceId, spaces: expect.arrayContaining([
      expect.objectContaining({ id: spaceId, timezone: "Pacific/Auckland", base_currency: "USD" }),
      expect.objectContaining({ id: member.personalId, role: "owner" }),
    ]) });
    expect((await app.request(space, "PATCH", { name: "Forbidden" }, member)).status).toBe(403);
    expect((await app.request(space + "/invites", "GET", undefined, member)).status).toBe(403);
    expect((await app.request(space + "/members/" + member.userId, "PATCH", { role: "owner" }, owner)).status).toBe(204);
    expect((await app.request(space, "PATCH", { name: "新名称" }, member)).status).toBe(204);
    expect((await app.request(space + "/members/" + member.userId, "DELETE", undefined, owner)).status).toBe(204);
    expect((await app.request(space, "PATCH", { name: "Stale member" }, member)).status).toBe(403);
    expect(await (await app.request("/api/web/me", "GET", undefined, member)).json())
      .toMatchObject({ default_space_id: member.personalId });
    expect((await app.request(space + "/leave", "POST", undefined, joined)).status).toBe(204);

    await app.db.prepare("UPDATE spaces SET status = 'deleting' WHERE id = ?").bind(spaceId).run();
    expect((await app.request(space, "PATCH", { name: "Deleting" }, owner)).status).toBe(403);
    expect((await app.request(space + "/default", "PUT", undefined, owner)).status).toBe(403);
    expect((await app.request(space + "/invites/" + householdInvite.id, "DELETE", undefined, owner)).status).toBe(403);
  });

  it("keeps an Owner when both Household Space Owners try to leave concurrently", async () => {
    const app = await testApp();
    const first = await app.login("first-owner", { bootstrap: true });
    const spaceId = await app.createHousehold(first);
    const base = "/api/spaces/" + spaceId;
    const invite = await app.issue(first, base + "/invites", 1, "owner");
    const second = await app.login("second-owner", { invite: invite.code });
    const outcomes = await Promise.all([first, second].map((session) =>
      app.request(base + "/leave", "POST", undefined, session),
    ));
    expect(outcomes.map((response) => response.status).sort()).toEqual([204, 409]);
    expect(await app.db.prepare("SELECT role FROM space_members WHERE space_id = ?").bind(spaceId).all())
      .toMatchObject({ results: [{ role: "owner" }] });
  });

  it.each(["status", "membership", "role"])("rechecks %s in the final real D1 batch", async (change) => {
    const app = await testApp();
    const admin = await app.login("admin", { bootstrap: true });
    const spaceId = await app.createHousehold(admin);
    const sql = change === "status" ? "UPDATE spaces SET status = 'deleting' WHERE kind = 'household'"
      : change === "membership" ? "DELETE FROM space_members WHERE space_id IN (SELECT id FROM spaces WHERE kind = 'household')"
      : "UPDATE space_members SET role = 'member' WHERE space_id IN (SELECT id FROM spaces WHERE kind = 'household')";
    // The first guard checks the Web Session. Simulate a permission change after
    // the entry check and before the Space guard, inside the real transaction.
    await app.db.prepare(`CREATE TRIGGER test_space_write_race AFTER INSERT ON _batch_guard BEGIN ${sql}; END`).run();
    const result = await app.request("/api/spaces/" + spaceId, "PATCH", { name: "Must roll back" }, admin);
    expect(result.status).toBe(409);
    expect(await app.db.prepare(`SELECT s.status, s.name, m.role FROM spaces s JOIN space_members m
      ON s.id = m.space_id WHERE s.id = ?`).bind(spaceId).first())
      .toEqual({ status: "active", name: "示例家庭", role: "owner" });
  });
});
