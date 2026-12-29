import { unzipSync } from "fflate";
import { parse } from "csv-parse/sync";
import { createHmac } from "node:crypto";
import { describe, expect, it, vi } from "vitest";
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

  function counts() {
    return Object.fromEntries(
      TABLES.map((table) => [table, seam.db.value<number>("SELECT count(*) AS count FROM " + table, "count") ?? 0]),
    );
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
    expect(Object.values(app.counts())).toEqual(Array(TABLES.length).fill(0));
  });

  it("closes bootstrap when a User already exists without a system state row", async () => {
    const app = await testApp();
    const now = new Date(app.clock.nowMs()).toISOString();
    app.db.run(
      `INSERT INTO users (id, display_name, created_at, updated_at)
       VALUES ('demo-legacy', 'demo', ?, ?)`,
      now,
      now,
    );
    expect(await (await app.request("/api/auth/options")).json())
      .toMatchObject({ initialized: true, bootstrap_available: false });
    const attempt = await (await app.start("new-admin", { bootstrap: true })).submit();
    expect(attempt.status).toBe(409);
    expect(await attempt.json()).toMatchObject({ error: "bootstrap_closed" });
    expect(app.counts()).toMatchObject({ users: 1, system_state: 0 });
  });

  it("applies the baseline schema with foreign keys and atomically bootstraps exactly one admin", async () => {
    const app = await testApp();
    expect(app.migrationResult?.applied).toEqual(app.migrations.map((file) => file.name));
    expect(app.db.value<number>("PRAGMA foreign_keys", "foreign_keys")).toBe(1);
    const [first, second] = await Promise.all([
      app.start("admin-first", { bootstrap: true }),
      app.start("admin-second", { bootstrap: true }),
    ]);
    const responses = await Promise.all([first.submit(), second.submit()]);
    expect(responses.map((response) => response.status).sort()).toEqual([200, 409]);
    const winner = await app.sessionFrom(responses.find((response) => response.status === 200)!);
    expect(app.counts()).toEqual({
      system_state: 1, users: 1, local_credentials: 1, spaces: 1, space_members: 1,
      invite_code_redemptions: 0, web_sessions: 1,
    });
    expect(app.db.get("SELECT is_admin, default_space_id FROM users"))
      .toEqual({ is_admin: 1, default_space_id: winner.personalId });
    expect(app.db.get("SELECT role FROM space_members")).toEqual({ role: "owner" });
    expect(app.db.all("PRAGMA foreign_key_check")).toEqual([]);
    expect(() => app.db.run("UPDATE users SET default_space_id = 'missing-space'")).toThrow(/FOREIGN KEY/);
    expect((await app.request("/api/auth/bootstrap", "POST", { invite_code: BOOTSTRAP })).status).toBe(409);
  });

  it("rejects retired callbacks, wrong credentials and excessive attempts", async () => {
    const app = await testApp();
    await app.login("admin", { bootstrap: true });
    expect((await app.request("/oauth/external/github/callback")).status).toBe(404);
    for (let i = 0; i < 11; i++) {
      const result = await app.request("/api/auth/login", "POST", { username: "ADMIN", password: "incorrect-password" });
      expect(result.status).toBe(i < 10 ? 401 : 429);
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
    const stored = app.db.get("SELECT * FROM local_credentials");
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
    expect(app.db.value("SELECT last_step FROM local_credentials", "last_step")).toBeNull();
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
      // The confirm-issued session is fresh: TOTP disable requires its own 10-minute Reauth first.
      expect((await post("disable", { password, code: otp() }, bound)).status).toBe(403);
      expect((await app.request("/api/auth/reauth", "POST", { password }, bound)).status).toBe(200);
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
    expect(app.db.get("SELECT token_hash, csrf_token_hash FROM web_sessions"))
      .not.toMatchObject({ csrf_token_hash: admin.csrf });
    expect((await app.request("/api/web/logout", "POST", undefined, admin)).status).toBe(204);
    expect(app.db.get("SELECT 1 FROM web_sessions")).toBeUndefined();
    expect((await app.request("/api/web/me", "GET", undefined, admin)).status).toBe(401);

    const renewed = await app.login("admin");
    app.db.run("UPDATE users SET token_version = token_version + 1");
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
    expect(app.db.value("SELECT code_hash FROM invite_codes", "code_hash")).not.toBe(invite.code);

    const [a, b] = await Promise.all([
      app.start("member-a", { invite: invite.code }),
      app.start("member-b", { invite: invite.code }),
    ]);
    const responses = await Promise.all([a.submit(), b.submit()]);
    expect(responses.map((response) => response.status).sort()).toEqual([200, 409]);
    const after = app.counts();
    expect(after).toEqual({
      system_state: 1, users: 2, local_credentials: 2, spaces: 2, space_members: 2,
      invite_code_redemptions: 1, web_sessions: 2,
    });
    expect((await (await app.start("member-c", { invite: invite.code })).submit()).status).toBe(409);
    expect(app.counts()).toEqual(after);
    expect(app.db.value("SELECT used_count FROM invite_codes", "used_count")).toBe(1);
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
    if (rejected === "deleting") app.db.run("UPDATE spaces SET status = 'deleting' WHERE id = ?", space);
    const before = app.counts();
    expect((await pending.submit()).status).toBe(409);
    expect(app.counts()).toEqual(before);
    expect(app.db.get("SELECT used_count FROM invite_codes")).toEqual({ used_count: 0 });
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
      [space + "/export/json", "POST", undefined],
      [space + "/export/zip", "POST", undefined],
      [space + "/dissolve", "POST", { confirm_name: "示例家庭" }],
      [space + "/members/" + admin.userId, "PATCH", { role: "member" }],
      [space + "/members/" + admin.userId, "DELETE", undefined],
      [space + "/invites", "POST", inviteInput],
      [space + "/invites/" + invite.id, "DELETE", undefined],
      ["/api/auth/login", "POST", {  }],
    ] as const;
    const before = app.counts();
    for (const [path, method, body] of routes) {
      for (const [headers, error] of [
        [{ Origin: "https://other.example.com" }, "invalid_origin"],
        [{ Origin: null }, "invalid_origin"],
        [{ "Sec-Fetch-Site": "same-site" }, "invalid_fetch_site"],
        [{ "Sec-Fetch-Site": null, "X-CSRF-Token": null }, "invalid_csrf_token"],
        [{ "X-CSRF-Token": null }, "invalid_csrf_token"],
        [{ "X-CSRF-Token": member.csrf }, "invalid_csrf_token"],
      ] as const) {
        const response = await app.request(path, method, body, admin, headers);
        expect(response.status, path).toBe(403);
        expect(await response.json(), path).toEqual({ error, code: error });
      }
    }
    expect(app.counts()).toEqual(before);
    expect((await app.request("/api/admin/invites", "GET", undefined, member)).status).toBe(403);
    expect((await app.request("/api/admin/invites", "POST", inviteInput, member)).status).toBe(403);
  });

  it("manages members, roles, settings, defaults and exit while isolating each Space", async () => {
    const app = await testApp();
    const owner = await app.login("admin", { bootstrap: true });
    const spaceId = await app.createHousehold(owner);
    const space = "/api/spaces/" + spaceId;
    expect((await app.request(space, "PATCH", { name: "示例家庭账本", timezone: "Pacific/Auckland" }, owner, { "Sec-Fetch-Site": null })).status).toBe(204);
    expect((await app.request(space, "PATCH", { timezone: "+08:00" }, owner)).status).toBe(400);
    expect((await app.request(space, "PATCH", { timezone: "UTC+8" }, owner)).status).toBe(400);
    expect((await app.request(space, "PATCH", { base_currency: "USD" }, owner)).status).toBe(204);
    app.db.run("UPDATE spaces SET base_currency_locked = 1 WHERE id = ?", spaceId);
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

    app.db.run("UPDATE spaces SET status = 'deleting' WHERE id = ?", spaceId);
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
    expect(app.db.all("SELECT role FROM space_members WHERE space_id = ?", spaceId))
      .toEqual([{ role: "owner" }]);
  });

  it.each(["status", "membership", "role"] as const)("enforces %s inside the BEGIN IMMEDIATE transaction without leaking writes", async (change) => {
    const app = await testApp();
    const admin = await app.login("admin", { bootstrap: true });
    const spaceId = await app.createHousehold(admin);
    if (change === "status") {
      app.db.run("UPDATE spaces SET status = 'deleting' WHERE id = ?", spaceId);
    } else if (change === "membership") {
      app.db.run("DELETE FROM space_members WHERE space_id = ?", spaceId);
    } else {
      app.db.run("UPDATE space_members SET role = 'member' WHERE space_id = ?", spaceId);
    }
    const result = await app.request("/api/spaces/" + spaceId, "PATCH", { name: "Must not apply" }, admin);
    expect(result.status).toBe(403);
    expect(app.db.get("SELECT name FROM spaces WHERE id = ?", spaceId)).toEqual({ name: "示例家庭" });
  });
});

describe("Owner Space data", () => {
  async function household() {
    const app = await testApp();
    const owner = await app.login("demo-owner", { bootstrap: true });
    const id = await app.createHousehold(owner);
    const base = "/api/spaces/" + id;
    const invite = await app.issue(owner, base + "/invites", 2);
    const member = await app.login("demo-member", { invite: invite.code });
    const pat = await app.request("/api/tokens", "POST", {
      name: "demo", scopes: ["imports:draft"], space_id: id, request_hash: "a".repeat(43),
    }, member);
    expect(pat.status).toBe(201);
    const { token } = await pat.json<{ token: string }>();
    const account = await app.request(base + "/accounts", "POST", {
      name: "示例账户", currency: "CNY", account_kind: "funding_account", funding_subtype: "debit_card",
    }, owner);
    const category = app.db.value("SELECT id FROM categories WHERE level=2 AND direction='expense' AND space_id=?", "id", id);
    const purchase = await app.request(base + "/purchases", "POST", {
      idempotency_key: crypto.randomUUID(), category_id: category,
      funding_account_id: (await account.json<{ account: { id: string } }>()).account.id,
      payment_currency: "CNY", amount_cents: 120, merchant_name: "示例", accounting_type: "asset_purchase",
    }, owner);
    expect(purchase.status).toBe(201);
    expect((await app.request(base + "/consumables", "POST", {
      action: "create", name: "示例耗材", unopened_stock: 2, idempotency_key: crypto.randomUUID(),
    }, owner)).status).toBe(200);
    const assetId = app.db.value<string>("SELECT id FROM fixed_assets WHERE space_id=?", "id", id)!;
    app.db.run(`INSERT INTO fixed_asset_upload_tickets (id,token_hash,space_id,user_id,fixed_asset_id,expires_at,created_at)
      VALUES (?,?,?,?,?,?,?)`, crypto.randomUUID(), crypto.randomUUID(), id, owner.userId, assetId,
      app.clock.nowIso(), app.clock.nowIso());
    function attachment(filename: string, space = id) {
      const { sha256, sizeBytes } = app.objects.put(Buffer.from("binary-only:" + filename));
      const fileId = crypto.randomUUID();
      app.db.run("INSERT INTO files VALUES (?, ?, ?, ?, ?, 'application/pdf', ?, ?)",
        fileId, space, owner.userId, sha256, filename, sizeBytes, app.clock.nowIso());
      if (space === id) app.db.run("INSERT INTO fixed_asset_file_links VALUES (?,?,?,?,?)",
        crypto.randomUUID(), space, fileId, assetId, app.clock.nowIso());
      return sha256;
    }
    return { ...app, owner, member, base, id, invite, token, attachment };
  }

  it("limits both downloads and dissolution to the live Owner Web Session", async () => {
    const { request, owner, member, base, token } = await household();
    for (const [suffix, method] of [["/export/json", "POST"], ["/export/zip", "POST"],
      ["/dissolve", "GET"], ["/dissolve", "POST"]] as const) {
      const body = method === "GET" ? undefined : { confirm_name: "示例家庭" };
      expect((await request(base + suffix, method, body, member)).status).toBe(403);
      expect((await request(base + suffix, method, body, owner, { Authorization: "Bearer " + token })).status).toBe(403);
    }
    const personal = "/api/spaces/" + owner.personalId;
    expect((await request(personal + "/export/json", "POST", undefined, owner)).status).toBe(200);
    expect((await request(personal + "/dissolve", "GET", undefined, owner)).status).toBe(403);
    expect((await request(personal + "/dissolve", "POST", { confirm_name: "demo-owner" }, owner)).status).toBe(403);
  });

  it("exports all business tables and only this Space, with safe CSV and no credential or binary payload", async () => {
    const { request, owner, db, id, base, attachment, token, invite } = await household();
    const names = ["=1+1", "+1", "-2", "@demo", "\tvalue", "\rvalue", '示例,"收据"\r\n文件'];
    for (const name of names) attachment(name);
    attachment("foreign-only", owner.personalId);
    const excluded = ["invite_codes", "fixed_asset_upload_tickets", "upload_tickets", "reconciliation_day_grants", "import_draft_grants"];
    const tables = db.all<{ name: string }>(
      "SELECT name FROM sqlite_schema s WHERE type='table' AND EXISTS (SELECT 1 FROM pragma_table_info(s.name) WHERE name='space_id')",
    ).map(row => row.name).filter(name => !excluded.includes(name)).sort();
    const json = await request(base + "/export/json", "POST", undefined, owner);
    const zip = await request(base + "/export/zip", "POST", undefined, owner);
    for (const response of [json, zip]) {
      expect(response.status).toBe(200);
      expect(response.headers.get("cache-control")).toBe("no-store");
      expect(response.headers.get("content-disposition")).toMatch(/^attachment/);
    }
    const text = await json.text();
    const result = JSON.parse(text);
    expect(result).toMatchObject({ schema_version: 1, space: { id }, exported_at: expect.any(String),
      counts: { consumables: 1, consumable_logs: 1, fixed_assets: 1, fixed_asset_file_links: names.length, files: names.length, payments: 1, payment_legs: 1, orders: 1, order_items: 1 } });
    expect(Object.keys(result.counts).sort()).toEqual(tables);
    const files = unzipSync(new Uint8Array(await zip.arrayBuffer()));
    expect(Object.keys(files).sort()).toEqual([...tables, "spaces"].map(key => key + ".csv").sort());
    for (const table of tables) {
      expect(result[table]).toHaveLength(result.counts[table]);
      for (const row of result[table]) expect(row.space_id).toBe(id);
    }
    const contents = [text];
    for (const [name, bytes] of Object.entries(files)) {
      expect([...bytes.slice(0, 3)]).toEqual([239, 187, 191]);
      contents.push(Buffer.from(bytes).toString());
      const rows = parse<{ filename: string }>(bytes, { bom: true, columns: true });
      if (name === "files.csv") expect(rows.map(row => row.filename).sort())
        .toEqual(names.map((name, index) => index < 6 ? "'" + name : name).sort());
    }
    for (const secret of [token, invite.code, owner.personalId, "foreign-only", "binary-only:", owner.csrf,
      "password_hash", "salt", "encrypted_seed", "recovery_hash", "token_hash", "web_sessions", "oauth_",
      db.value<string>("SELECT token_hash FROM personal_access_tokens", "token_hash")!, ...excluded]) {
      expect(contents.join("\n")).not.toContain(secret);
    }
  });

  it("rejects an attachment whose multipart body finishes after dissolution", async () => {
    const app = await household();
    const { owner, base, db, id } = app;
    const form = new FormData();
    form.set("space_id", id);
    form.set("target_type", "payment");
    form.set("target_id", db.value<string>("SELECT id FROM payments WHERE space_id=?", "id", id)!);
    form.set("file", new File(["%PDF-1.4\nsynthetic\n%%EOF"], "demo.pdf", { type: "application/pdf" }));
    const multipart = new Response(form);
    const bytes = new Uint8Array(await multipart.arrayBuffer());
    const stream = new TransformStream<Uint8Array, Uint8Array>();
    const writer = stream.writable.getWriter();
    const upload = app.fetch("/api/web/files", {
      method: "POST", duplex: "half", body: stream.readable,
      headers: { Origin: ORIGIN, "Sec-Fetch-Site": "same-origin", Cookie: owner.cookie,
        "X-CSRF-Token": owner.csrf, "Content-Type": multipart.headers.get("Content-Type")! },
    });
    await writer.write(bytes.subarray(0, 10));
    expect((await app.request(base + "/dissolve", "POST", { confirm_name: "示例家庭" }, owner)).status).toBe(204);
    await writer.write(bytes.subarray(10));
    await writer.close();
    expect((await upload).status).toBe(403);
    expect(app.objects.listDigests()).toEqual([]);
    expect(db.all("PRAGMA foreign_key_check")).toEqual([]);
  });

  it("cleans objects only after commit and keeps going after an unlink failure", async () => {
    const { owner, base, db, id, attachment, objects, request } = await household();
    const one = attachment("one");
    const two = attachment("two");
    const missing = attachment("missing");
    objects.delete(missing);
    const dissolve = () => request(base + "/dissolve", "POST", { confirm_name: "示例家庭" }, owner);
    db.exec(`CREATE TEMP TRIGGER abort_dissolution BEFORE DELETE ON spaces
      BEGIN SELECT RAISE(ABORT, 'synthetic rollback'); END`);
    const error = vi.spyOn(console, "error").mockImplementation(() => {});
    try {
      expect((await dissolve()).status).toBe(500);
    } finally {
      error.mockRestore();
    }
    expect(db.get("SELECT status FROM spaces WHERE id=?", id)).toEqual({ status: "active" });
    expect(objects.stat(one)).not.toBeNull();
    expect(objects.stat(two)).not.toBeNull();
    db.exec("DROP TRIGGER abort_dissolution");
    const remove = objects.delete.bind(objects);
    const warn = vi.spyOn(console, "warn").mockImplementation(() => {});
    const unlink = vi.spyOn(objects, "delete").mockImplementation(digest => {
      if (digest === one) throw Object.assign(new Error("unlink"), { code: "EACCES" });
      return remove(digest);
    });
    try {
      expect((await dissolve()).status).toBe(204);
      expect(JSON.parse(warn.mock.calls[0]![0])).toMatchObject({
        event: "space_object_cleanup_failed", code: "EACCES", sha256: one,
      });
      expect(warn).toHaveBeenCalledTimes(1);
      expect(objects.stat(two)).toBeNull();
      expect(db.get("SELECT 1 FROM spaces WHERE id=?", id)).toBeUndefined();
    } finally {
      unlink.mockRestore();
      warn.mockRestore();
    }
  });

  it("rolls back blocked attempts, then removes dependent rows, defaults and only unshared objects", async () => {
    const { owner, member, base, db, id, clock, attachment, objects, request, start, invite } = await household();
    const path = base + "/dissolve";
    const body = { confirm_name: "示例家庭" };
    const shared = attachment("shared");
    attachment("shared", owner.personalId);
    const protectedByBatch = attachment("other-batch");
    db.run(`INSERT INTO import_batches
      (id, space_id, created_by_user_id, source_platform, filename, source_file_sha256, summary_json, status, created_at)
      VALUES ('other', ?, ?, 'demo', 'demo', ?, ?, 'draft', ?)`,
      owner.personalId, owner.userId, protectedByBatch,
      JSON.stringify({ original_size: objects.stat(protectedByBatch)!.sizeBytes }), clock.nowIso());
    const unique = attachment("unique");
    const original = objects.put(Buffer.from("demo-original"));
    db.run(`INSERT INTO import_batches
      (id, space_id, created_by_user_id, source_platform, filename, source_file_sha256, summary_json, status, created_at)
      VALUES ('batch', ?, ?, 'demo', 'demo', ?, ?, 'committing', ?)`,
      id, owner.userId, original.sha256, JSON.stringify({ original_size: original.sizeBytes }), clock.nowIso());
    for (const session of [owner, member]) expect((await request(base + "/default", "PUT", undefined, session)).status).toBe(204);
    expect(await (await request(path, "GET", undefined, owner)).json()).toMatchObject({
      name: body.confirm_name, counts: { files: 3, payments: 1, import_batches: 1, personal_access_tokens: 1,
        invite_codes: 1, space_members: 2 },
    });
    expect((await request(path, "POST", { confirm_name: "示例家庭 " }, owner)).status).toBe(400);
    expect((await request(path, "POST", body, owner)).status).toBe(409);
    expect(db.get("SELECT status FROM spaces WHERE id=?", id)).toEqual({ status: "active" });
    db.run("UPDATE import_batches SET status='draft' WHERE space_id=?", id);
    const pending = await start("late-member", { invite: invite.code });
    const [first, second, late] = await Promise.all([
      request(path, "POST", body, owner), request(path, "POST", body, owner), pending.submit(),
    ]);
    expect([first.status, second.status].sort()).toEqual([204, 403]);
    expect(late.status).toBe(409);
    expect((await request(base, "PATCH", { name: "late" }, owner)).status).toBe(403);
    expect(db.get("SELECT 1 FROM spaces WHERE id=?", id)).toBeUndefined();
    for (const table of ["invite_codes", "invite_code_redemptions", "personal_access_tokens", "import_draft_grants",
      "consumables", "consumable_logs", "fixed_assets", "fixed_asset_file_links", "fixed_asset_upload_tickets", "payments"]) expect(db.get("SELECT 1 FROM " + table)).toBeUndefined();
    for (const session of [owner, member]) {
      expect(db.get("SELECT default_space_id FROM users WHERE id=?", session.userId))
        .toEqual({ default_space_id: session.personalId });
    }
    expect(db.all("PRAGMA foreign_key_check")).toEqual([]);
    expect(db.all("SELECT space_id FROM import_batches")).toEqual([{ space_id: owner.personalId }]);
    expect(objects.stat(protectedByBatch)).not.toBeNull();
    expect(objects.stat(shared)).not.toBeNull();
    expect(objects.stat(unique)).toBeNull();
    expect(objects.stat(original.sha256)).toBeNull();
  });
});
