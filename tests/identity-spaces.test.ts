import { reset } from "cloudflare:test";
import { afterEach, describe, expect, it } from "vitest";
import type { OAuthProvider } from "../src/auth/external-oauth";
import { isForeignKeysEnabled } from "../src/platform/d1";
import { FakeExternalOAuth } from "./helpers/fake-external-oauth";
import { createTestSeam } from "./helpers/seam";

const ORIGIN = "https://ledger.example.com";
const BOOTSTRAP = "demo-bootstrap-secret";
const TABLES = ["system_state", "users", "user_identities", "spaces", "space_members",
  "invite_code_redemptions", "web_sessions"] as const;

interface BrowserSession {
  cookie: string;
  csrf: string;
  userId: string;
  personalId: string;
}
interface Invite { id: string; code: string }

async function testApp(options: { bootstrap?: boolean; origin?: string; oauth?: FakeExternalOAuth } = {}) {
  const idp = options.oauth ?? new FakeExternalOAuth();
  const origin = options.origin ?? ORIGIN;
  const seam = await createTestSeam({
    upToPrefix: "0002",
    externalOAuth: idp,
    envOverrides: { PUBLIC_ORIGIN: origin, ...(options.bootstrap === false ? {} : { BOOTSTRAP_SECRET: BOOTSTRAP }) },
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
    bootstrap?: boolean; invite?: string; provider?: OAuthProvider; nonce?: string; session?: BrowserSession;
  } = {}) {
    const { bootstrap, invite, provider = "github", nonce, session } = opts;
    const response = await request(bootstrap ? "/api/auth/bootstrap" : "/api/auth/login", "POST", {
      provider, ...(bootstrap ? { secret: BOOTSTRAP } : {}), ...(invite ? { invite_code: invite } : {}),
    }, session);
    expect(response.status, await response.clone().text()).toBe(200);
    const cookie = response.headers.get("Set-Cookie")!.split(";")[0]!;
    const { authorization_url } = await response.json<{ authorization_url: string }>();
    const url = idp.authorize(authorization_url, subject, nonce);
    return { url, cookie, callback: () => request(url, "GET", undefined, undefined, {
      cookie: session ? cookie + "; " + session.cookie : cookie,
    }) };
  }

  async function sessionFrom(response: Response): Promise<BrowserSession> {
    expect(response.status, await response.clone().text()).toBe(303);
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
    return sessionFrom(await (await start(subject, opts)).callback());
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

describe("T2 admin bootstrap and external OAuth", () => {
  it("rejects unconfigured and incorrect bootstrap before recording login state", async () => {
    const disabled = await testApp({ bootstrap: false });
    expect((await disabled.request("/api/auth/bootstrap", "POST", { secret: BOOTSTRAP, provider: "github" })).status).toBe(403);
    const app = await testApp();
    expect((await app.request("/api/auth/bootstrap", "POST", { secret: "different", provider: "github" })).status).toBe(403);
    expect((await app.request("/api/auth/login", "POST", { provider: "github" })).status).toBe(403);
    expect(await app.db.prepare("SELECT 1 FROM oauth_login_states").first()).toBeNull();
    expect(Object.values(await app.counts())).toEqual(Array(TABLES.length).fill(0));
  });

  it("applies the T1–T2 prefix with foreign keys and atomically bootstraps exactly one admin", async () => {
    const app = await testApp();
    expect(app.migrationResult?.applied).toEqual(["0001_t1_foundation.sql", "0002_t2_identity_spaces.sql"]);
    expect(await isForeignKeysEnabled(app.db)).toBe(true);
    const [first, second] = await Promise.all([
      app.start("admin-first", { bootstrap: true }),
      app.start("admin-second", { bootstrap: true, provider: "google" }),
    ]);
    const responses = await Promise.all([first.callback(), second.callback()]);
    expect(responses.map((response) => response.status).sort()).toEqual([303, 409]);
    const winner = await app.sessionFrom(responses.find((response) => response.status === 303)!);
    expect(await app.counts()).toEqual({
      system_state: 1, users: 1, user_identities: 1, spaces: 1, space_members: 1,
      invite_code_redemptions: 0, web_sessions: 1,
    });
    expect(await app.db.prepare("SELECT 1 FROM oauth_login_states").first()).toBeNull();
    expect(await app.db.prepare("SELECT is_admin, default_space_id FROM users").first())
      .toEqual({ is_admin: 1, default_space_id: winner.personalId });
    expect(await app.db.prepare("SELECT role FROM space_members").first()).toEqual({ role: "owner" });
    expect(await app.db.prepare("PRAGMA foreign_key_check").all()).toMatchObject({ results: [] });
    await expect(app.db.prepare("UPDATE users SET default_space_id = 'missing-space'").run()).rejects.toThrow(/FOREIGN KEY/);
    expect((await app.request("/api/auth/bootstrap", "POST", { secret: BOOTSTRAP, provider: "github" })).status).toBe(409);
  });

  it("binds state to provider, browser and lifetime, and allows only one concurrent callback", async () => {
    const app = await testApp();
    const admin = await app.login("admin", { bootstrap: true });
    const active = await app.start("admin");
    const elsewhere = await app.start("admin");
    expect((await app.request(active.url, "HEAD", undefined, undefined, { cookie: active.cookie })).status).toBe(405);
    const wrongState = new URL(active.url);
    wrongState.searchParams.set("state", elsewhere.url.searchParams.get("state")!);
    const wrongProvider = new URL(active.url);
    wrongProvider.pathname = "/oauth/external/google/callback";
    for (const [url, cookie] of [[active.url, ""], [active.url, elsewhere.cookie], [wrongState, active.cookie],
      [wrongProvider, active.cookie]] as const) {
      expect((await app.request(url, "GET", undefined, undefined, { cookie })).status).toBe(400);
    }
    const race = await Promise.all([active.callback(), active.callback()]);
    expect(race.map((response) => response.status).sort()).toEqual([303, 400]);
    expect((await active.callback()).status).toBe(400);
    expect((await app.sessionFrom(race.find((response) => response.status === 303)!)).userId).toBe(admin.userId);
    app.clock.advanceByMinutes(10);
    expect((await elsewhere.callback()).status).toBe(400);
    expect(await app.counts()).toMatchObject({ users: 1, user_identities: 1, web_sessions: 2 });
  });

  it("requires a valid Google nonce and an invite for a new identity", async () => {
    const app = await testApp();
    const admin = await app.login("admin", { bootstrap: true });
    const invite = await app.issue(admin);
    const invalid = await app.start("demo-google", { provider: "google", invite: invite.code, nonce: "mismatch" });
    expect((await invalid.callback()).status).toBe(400);
    expect((await invalid.callback()).status).toBe(400);
    expect((await (await app.start("unknown")).callback()).status).toBe(403);
    expect(await app.counts()).toMatchObject({ users: 1, invite_code_redemptions: 0 });
    const google = await app.login("demo-google", { provider: "google", invite: invite.code });
    expect((await app.login("demo-google", { provider: "google" })).userId).toBe(google.userId);
  });

  it("configures production OAuth authorization only for enabled providers with credentials", async () => {
    const app = await createTestSeam({ upToPrefix: "0002", envOverrides: {
      BOOTSTRAP_SECRET: BOOTSTRAP,
      OAUTH_GITHUB_ENABLED: "false",
      GITHUB_OAUTH_CLIENT_ID: "example-github-client",
      GITHUB_OAUTH_CLIENT_SECRET: "example-github-secret",
      OAUTH_GOOGLE_ENABLED: "true",
      GOOGLE_OAUTH_CLIENT_ID: "example-google-client",
      GOOGLE_OAUTH_CLIENT_SECRET: "example-google-secret",
    } });
    expect(await (await app.fetch("/api/auth/options")).json()).toMatchObject({ providers: ["google"] });
    const start = await app.fetch("/api/auth/bootstrap", {
      method: "POST",
      headers: { Origin: ORIGIN, "Sec-Fetch-Site": "same-origin", "Content-Type": "application/json" },
      body: JSON.stringify({ provider: "google", secret: BOOTSTRAP }),
    });
    expect(start.status).toBe(200);
    const url = new URL((await start.json<{ authorization_url: string }>()).authorization_url);
    expect(url.origin).toBe("https://accounts.google.com");
    expect(url.searchParams.get("redirect_uri")).toBe(ORIGIN + "/oauth/external/google/callback");
    expect(url.searchParams.get("code_challenge_method")).toBe("S256");
    expect(url.searchParams.get("nonce")).toMatch(/^[A-Za-z0-9_-]{43}$/);
    expect(url.searchParams.has("client_secret")).toBe(false);
  });

  it("honors provider switches and adds Secure only on HTTPS", async () => {
    const app = await testApp({ origin: "http://localhost:8787", oauth: new FakeExternalOAuth(["github"]) });
    expect(await (await app.request("/api/auth/options")).json()).toMatchObject({ providers: ["github"] });
    expect((await app.request("/api/auth/bootstrap", "POST", { secret: BOOTSTRAP, provider: "google" })).status).toBe(403);
    const started = await app.start("admin", { bootstrap: true });
    const response = await started.callback();
    const sessionCookie = response.headers.getSetCookie().find((value) => value.startsWith("ledger_session="))!;
    expect(sessionCookie).toMatch(/HttpOnly/);
    expect(sessionCookie).toMatch(/SameSite=Lax/);
    expect(sessionCookie).not.toContain("Secure");
    expect((await app.sessionFrom(response)).cookie).toMatch(/^ledger_session=/);
  });

  it("issues a secure session, enforces session expiry and version and destroys the session on logout", async () => {
    const app = await testApp();
    const started = await app.start("admin", { bootstrap: true });
    const response = await started.callback();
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
    const responses = await Promise.all([a.callback(), b.callback()]);
    expect(responses.map((response) => response.status).sort()).toEqual([303, 409]);
    const after = await app.counts();
    expect(after).toEqual({
      system_state: 1, users: 2, user_identities: 2, spaces: 2, space_members: 2,
      invite_code_redemptions: 1, web_sessions: 2,
    });
    expect((await (await app.start("member-c", { invite: invite.code })).callback()).status).toBe(409);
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
    expect((await pending.callback()).status).toBe(409);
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
      ["/api/auth/login", "POST", { provider: "github" }],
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
