import { reset } from "cloudflare:test";
import { afterEach, describe, expect, it } from "vitest";
import { base64Url, decodeBase64Url, hashToken, randomToken } from "../src/auth/crypto";
import { cleanupOAuthCredentials } from "../src/auth/oauth-clients";
import type { LedgerEnv } from "../src/env";
import { isForeignKeysEnabled } from "../src/platform/d1";
import { FakeExternalOAuth } from "./helpers/fake-external-oauth";
import { createTestSeam } from "./helpers/seam";

const ORIGIN = "https://ledger.example.com";
const RESOURCE = ORIGIN + "/mcp";
const REDIRECT = "http://127.0.0.1:43210/callback?keep=value";
const ADMIN = "/api/admin/oauth/clients";
const METADATA = { client_name: "示例客户端", redirect_uris: [REDIRECT, "https://client.example.com/alternate"] };
const BROWSER_HEADERS = { Origin: ORIGIN, "Sec-Fetch-Site": "same-origin" };

const json = (body: unknown) => ({
  method: "POST", headers: { "Content-Type": "application/json" }, body: JSON.stringify(body),
});

interface TokenResponse {
  access_token: string;
  refresh_token: string;
  token_type: string;
  expires_in: number;
  scope: string;
}

async function setup(overrides: Partial<LedgerEnv> = {}) {
  const externalOAuth = new FakeExternalOAuth();
  const secret = randomToken();
  const bootstrap = randomToken();
  const seam = await createTestSeam({
    upToPrefix: "0004", externalOAuth,
    envOverrides: { JWT_SIGNING_SECRET: secret, BOOTSTRAP_SECRET: bootstrap, ...overrides },
  });
  const { db, fetch } = seam;

  async function signIn(subject: string, inviteCode?: string) {
    const response = await fetch(inviteCode === undefined ? "/api/auth/bootstrap" : "/api/auth/login", {
      ...json({ provider: "github", invite_code: inviteCode || undefined, secret: inviteCode === undefined ? bootstrap : undefined }),
      headers: { "Content-Type": "application/json", ...BROWSER_HEADERS },
    });
    expect(response.status, await response.clone().text()).toBe(200);
    const { authorization_url } = await response.json<{ authorization_url: string }>();
    const callback = externalOAuth.authorize(authorization_url, subject);
    const session = await fetch(callback.href, {
      headers: { Cookie: response.headers.get("Set-Cookie")!.split(";")[0]! },
    });
    expect(session.status).toBe(303);
    const cookie = session.headers.getSetCookie().find((value) => value.includes("ledger_session="))!.split(";")[0]!;
    const me = await fetch("/api/web/me", { headers: { Cookie: cookie } });
    const { csrf_token, user, default_space_id } = await me.json<{
      csrf_token: string; user: { id: string }; default_space_id: string;
    }>();
    return {
      user, default_space_id, cookie,
      headers: { ...BROWSER_HEADERS, Cookie: cookie, "X-CSRF-Token": csrf_token },
    };
  }

  async function register() {
    const response = await fetch("/oauth/register", json(METADATA));
    expect(response.status, await response.clone().text()).toBe(201);
    return (await response.json<{ client_id: string }>()).client_id;
  }

  async function authorize(clientId: string, scope = "ledger:read ledger:write", redirectUri = REDIRECT) {
    const verifier = randomToken();
    const expectedRedirect = new URL(redirectUri);
    const params = new URLSearchParams({
      client_id: clientId, redirect_uri: redirectUri, resource: RESOURCE, scope, response_type: "code",
      code_challenge: await hashToken(verifier), code_challenge_method: "S256", state: "client-state",
    });
    const url = "/oauth/authorize?" + params.toString();
    async function decide(headers: HeadersInit, decision = "approve") {
      return fetch(url, { method: "POST", body: new URLSearchParams({ decision }), headers });
    }
    async function approve(headers: HeadersInit) {
      const response = await decide(headers);
      expect(response.status, await response.clone().text()).toBe(303);
      const callback = new URL(response.headers.get("Location")!);
      expect(callback.origin + callback.pathname).toBe(expectedRedirect.origin + expectedRedirect.pathname);
      for (const [key, value] of expectedRedirect.searchParams) {
        expect(callback.searchParams.get(key)).toBe(value);
      }
      expect(callback.searchParams.get("state")).toBe("client-state");
      const code = callback.searchParams.get("code")!;
      expect(code).toMatch(/^[\w-]{43}$/);
      return code;
    }
    return { url, params, verifier, decide, approve };
  }

  function token(parameters: Record<string, string>) {
    return fetch("/oauth/token", { method: "POST", body: new URLSearchParams({ resource: RESOURCE, ...parameters }) });
  }

  function exchange(clientId: string, code: string, verifier: string, changes = {}) {
    return token({ grant_type: "authorization_code", client_id: clientId, code,
      redirect_uri: REDIRECT, code_verifier: verifier, ...changes });
  }

  function rotate(clientId: string, refreshToken: string, changes = {}) {
    return token({ grant_type: "refresh_token", client_id: clientId, refresh_token: refreshToken, ...changes });
  }

  async function tokenResult(response: Response) {
    expect(response.status, await response.clone().text()).toBe(200);
    expect(response.headers.get("Cache-Control")).toBe("no-store");
    expect(response.headers.get("Pragma")).toBe("no-cache");
    return response.json<TokenResponse>();
  }

  async function issue(clientId: string, headers: HeadersInit, scope?: string) {
    const auth = await authorize(clientId, scope);
    const code = await auth.approve(headers);
    return { code, verifier: auth.verifier, ...await tokenResult(await exchange(clientId, code, auth.verifier)) };
  }

  function mcp(accessToken: string, name: string, args = {}, path = "/mcp") {
    const req = json({ jsonrpc: "2.0", method: "tools/call", id: 1, params: { name, arguments: args } });
    return fetch(path, { ...req, headers: { ...req.headers, Authorization: "Bearer " + accessToken } });
  }

  async function family(code: string) {
    return db.prepare(`SELECT f.family_id, f.revoked_at, f.revoke_reason FROM oauth_auth_codes a
      JOIN oauth_refresh_families f ON f.family_id = a.issued_family_id WHERE a.code_hash = ?`)
      .bind(await hashToken(code)).first<{ family_id: string; revoked_at: string | null; revoke_reason: string | null }>();
  }

  async function rowCount(table: string) {
    return db.prepare("SELECT count(*) AS total FROM " + table).first<number>("total");
  }

  return { ...seam, secret, signIn, register, authorize, exchange, rotate, issue, tokenResult, mcp, family, rowCount };
}

afterEach(reset);

describe("T4 OAuth discovery, consent and MCP credentials", () => {
  it("applies the T1–T4 cumulative prefix with foreign keys and publishes discovery contracts", async () => {
    const app = await setup();
    expect(app.migrationResult?.applied).toEqual([
      "0001_t1_foundation.sql", "0002_t2_identity_spaces.sql", "0003_t3_pat.sql", "0004_t4_oauth21.sql",
    ]);
    expect(await isForeignKeysEnabled(app.db)).toBe(true);
    for (const path of ["/.well-known/oauth-protected-resource", "/.well-known/oauth-protected-resource/mcp"]) {
      const discovery = await app.fetch(path);
      expect(discovery.status).toBe(200);
      expect(await discovery.json()).toEqual({
        resource: RESOURCE, authorization_servers: [ORIGIN],
        scopes_supported: ["ledger:read", "ledger:write"], bearer_methods_supported: ["header"],
      });
    }
    expect(await (await app.fetch("/.well-known/oauth-authorization-server")).json()).toEqual({
      issuer: ORIGIN, authorization_endpoint: ORIGIN + "/oauth/authorize", token_endpoint: ORIGIN + "/oauth/token",
      registration_endpoint: ORIGIN + "/oauth/register", code_challenge_methods_supported: ["S256"],
      grant_types_supported: ["authorization_code", "refresh_token"], response_types_supported: ["code"],
      scopes_supported: ["ledger:read", "ledger:write"], token_endpoint_auth_methods_supported: ["none"],
    });
    const admin = await app.signIn("管理员");
    const client = await app.register();
    const issued = await app.issue(client, admin.headers);
    expect(await app.family(issued.code)).not.toBeNull();
    expect(await app.rowCount("oauth_refresh_tokens")).toBe(1);
    expect((await app.db.prepare("PRAGMA table_info(oauth_refresh_tokens)").all<{ name: string }>()).results
      .map(({ name }) => name)).not.toContain("replaced_by_token_id");
  });

  it("requires session and all CSRF checks and binds code, JWT and MCP authorization", async () => {
    const app = await setup();
    const admin = await app.signIn("管理员");
    const client = await app.register();
    const otherClient = await app.register();
    const auth = await app.authorize(client);
    expect((await app.fetch(auth.url)).status).toBe(401);
    expect((await auth.decide(BROWSER_HEADERS)).status).toBe(401);
    for (const changes of [
      { Origin: "https://other.example.com" }, { "Sec-Fetch-Site": "cross-site" }, { "X-CSRF-Token": randomToken() },
    ]) {
      expect((await auth.decide({ ...admin.headers, ...changes })).status).toBe(403);
    }
    expect(await app.rowCount("oauth_auth_codes")).toBe(0);

    for (const [name, value] of [
      ["resource", RESOURCE + "/"], ["redirect_uri", REDIRECT + "&changed=1"],
      ["scope", "ledger:admin"], ["code_challenge_method", "plain"], ["client_id", "unregistered"],
    ]) {
      const params = new URLSearchParams(auth.params);
      params.set(name!, value!);
      const response = await app.fetch("/oauth/authorize?" + params, { headers: admin.headers });
      expect(response.status, name).toBe(400);
      expect(response.headers.get("Location")).toBeNull();
    }
    const page = await app.fetch(auth.url, { headers: admin.headers });
    expect(page.status).toBe(200);
    expect(page.headers.get("Content-Security-Policy")).toContain("frame-ancestors 'none'");
    expect(await page.text()).toContain("示例客户端");

    const denied = await auth.decide({ ...admin.headers, Accept: "application/json" }, "deny");
    expect(denied.status).toBe(200);
    const { redirect_uri } = await denied.json<{ redirect_uri: string }>();
    expect(new URL(redirect_uri).searchParams.get("error")).toBe("access_denied");
    expect(await app.rowCount("oauth_auth_codes")).toBe(0);

    const code = await auth.approve(admin.headers);
    for (const fields of [
      { resource: "" }, { resource: "https://other.example.com/mcp" }, { code_verifier: randomToken() },
      { redirect_uri: METADATA.redirect_uris[1] }, { client_id: otherClient }, { scope: "ledger:read" },
    ]) {
      expect((await app.exchange(client, code, auth.verifier, fields)).status, JSON.stringify(fields)).toBe(400);
    }
    const issued = await app.tokenResult(await app.exchange(client, code, auth.verifier));
    expect(issued).toMatchObject({ expires_in: 900, token_type: "Bearer", scope: "ledger:read ledger:write" });
    const [jwsHeader, encodedClaims] = issued.access_token.split(".");
    const claims = JSON.parse(new TextDecoder().decode(decodeBase64Url(encodedClaims!)));
    expect(claims).toMatchObject({ iss: ORIGIN, aud: RESOURCE, sub: admin.user.id, cid: client,
      scope: issued.scope, tv: 1, jti: expect.any(String), iat: expect.any(Number), exp: expect.any(Number) });
    expect(claims).not.toHaveProperty("space_id");

    const encoder = new TextEncoder();
    const key = await crypto.subtle.importKey("raw", encoder.encode(app.secret),
      { name: "HMAC", hash: "SHA-256" }, false, ["sign"]);
    for (const changed of [{ aud: RESOURCE + "/" }, { iss: "https://other.example.com" },
      { scope: "ledger:admin" }, { iat: claims.iat + 1, exp: claims.exp + 1 }]) {
      const message = jwsHeader + "." + base64Url(encoder.encode(JSON.stringify({ ...claims, ...changed })));
      const signature = await crypto.subtle.sign("HMAC", key, encoder.encode(message));
      const wrongClaims = message + "." + base64Url(new Uint8Array(signature));
      expect((await app.mcp(wrongClaims, "list_spaces")).status).toBe(401);
    }
    expect((await app.mcp(issued.access_token, "list_spaces", {}, "/mcp?other=1")).status).toBe(401);
    expect((await app.mcp(issued.access_token, "list_spaces", {}, "https://other.example.com/mcp")).status).toBe(401);
    for (const path of [ADMIN, "/api/web/me", "/api/tokens"]) {
      expect((await app.fetch(path, {
        headers: { Cookie: admin.cookie, Authorization: "Bearer " + issued.access_token },
      })).status).toBe(403);
    }
    const household = await app.fetch("/api/spaces", {
      ...json({ name: "示例家庭" }), headers: { "Content-Type": "application/json", ...admin.headers },
    });
    expect(household.status, await household.clone().text()).toBe(201);
    const { id } = await household.json<{ id: string }>();
    const switched = await app.mcp(issued.access_token, "set_default_space", { space_id: id });
    expect(switched.status).toBe(200);
    expect(await switched.json()).toMatchObject({ result: { isError: false, structuredContent: { default_space_id: id } } });
    const listed = await app.mcp(issued.access_token, "list_spaces");
    expect(await listed.json()).toMatchObject({ result: { structuredContent: { default_space_id: id } } });
    await app.db.batch([
      app.db.prepare("UPDATE users SET default_space_id = ? WHERE id = ?").bind(admin.default_space_id, admin.user.id),
      app.db.prepare("DELETE FROM space_members WHERE space_id = ?").bind(id),
    ]);
    expect(await (await app.mcp(issued.access_token, "list_spaces")).json()).toMatchObject({
      result: { structuredContent: { default_space_id: admin.default_space_id, spaces: [{ space_id: admin.default_space_id }] } },
    });

    const readOnly = await app.issue(client, admin.headers, "ledger:read");
    const forbidden = await app.mcp(readOnly.access_token, "set_default_space", { space_id: admin.default_space_id });
    expect(forbidden.status).toBe(403);
    expect(forbidden.headers.get("WWW-Authenticate")).toContain('error="insufficient_scope"');
    app.clock.advanceByMinutes(15);
    expect((await app.mcp(readOnly.access_token, "list_spaces")).status).toBe(401);
    const fresh = await app.tokenResult(await app.rotate(client, issued.refresh_token));
    expect((await app.mcp(fresh.access_token, "list_spaces")).status).toBe(200);
    await app.db.prepare("UPDATE users SET token_version = token_version + 1 WHERE id = ?").bind(admin.user.id).run();
    expect((await app.mcp(fresh.access_token, "list_spaces")).status).toBe(401);
  });
});

describe("T4 one-time grants and retention", () => {
  it("commits one concurrent code exchange and revokes only its family on replay", async () => {
    const app = await setup();
    const admin = await app.signIn("管理员");
    const client = await app.register();
    const independent = await app.issue(client, admin.headers);
    const auth = await app.authorize(client);
    const code = await auth.approve(admin.headers);

    const results = await Promise.all(Array.from({ length: 2 }, () => app.exchange(client, code, auth.verifier)));
    expect(results.map(({ status }) => status).sort()).toEqual([200, 400]);
    expect(await results.find(({ status }) => status === 400)!.json()).toEqual({ error: "invalid_grant" });
    const winner = await results.find(({ status }) => status === 200)!.json<TokenResponse>();
    const family = await app.family(code);
    expect(family).toMatchObject({ revoked_at: app.clock.nowIso(), revoke_reason: "authorization_code_replay" });
    expect(await app.family(independent.code)).toMatchObject({ revoked_at: null });
    expect(await app.rowCount("oauth_refresh_families")).toBe(2);
    expect(await app.rowCount("oauth_refresh_tokens")).toBe(2);
    expect((await app.rotate(client, winner.refresh_token)).status).toBe(400);
    expect((await app.rotate(client, independent.refresh_token)).status).toBe(200);

    const expired = await auth.approve(admin.headers);
    app.clock.advanceByMinutes(5);
    expect((await app.exchange(client, expired, auth.verifier)).status).toBe(400);
    expect(await app.family(expired)).toBeNull();
  });

  it("issues access only for clients registered without the refresh grant", async () => {
    const app = await setup();
    const admin = await app.signIn("管理员");
    const registration = await app.fetch("/oauth/register", json({ ...METADATA, grant_types: ["authorization_code"] }));
    expect(registration.status).toBe(201);
    const { client_id } = await registration.json<{ client_id: string }>();
    const issued = await app.issue(client_id, admin.headers);
    expect(issued).not.toHaveProperty("refresh_token");
    expect(await app.family(issued.code)).toBeNull();
    expect((await app.exchange(client_id, issued.code, issued.verifier)).status).toBe(400);
    expect((await app.rotate(client_id, randomToken())).status).toBe(400);
  });

  it("keeps a single successor per parent and revokes all refresh tokens on concurrent reuse", async () => {
    const app = await setup();
    const admin = await app.signIn("管理员");
    const client = await app.register();
    const otherClient = await app.register();
    const issued = await app.issue(client, admin.headers);
    expect((await app.rotate(otherClient, issued.refresh_token)).status).toBe(400);
    expect((await app.rotate(client, issued.refresh_token, { resource: RESOURCE + "/" })).status).toBe(400);
    expect((await app.rotate(client, issued.refresh_token, { scope: "ledger:read" })).status).toBe(400);

    const successor = await app.tokenResult(await app.rotate(client, issued.refresh_token));
    const rows = (await app.db.prepare("SELECT * FROM oauth_refresh_tokens ORDER BY rowid").all<{
      id: string; token_hash: string; parent_token_id: string | null; consumed_at: string | null;
    }>()).results;
    expect(rows).toMatchObject([
      { token_hash: await hashToken(issued.refresh_token), parent_token_id: null, consumed_at: app.clock.nowIso() },
      { token_hash: await hashToken(successor.refresh_token), parent_token_id: rows[0]!.id, consumed_at: null },
    ]);

    const results = await Promise.all(Array.from({ length: 2 }, () => app.rotate(client, successor.refresh_token)));
    expect(results.map(({ status }) => status).sort()).toEqual([200, 400]);
    const winner = await results.find(({ status }) => status === 200)!.json<TokenResponse>();
    expect((await app.rotate(client, winner.refresh_token)).status).toBe(400);
    expect(await app.family(issued.code)).toMatchObject({ revoke_reason: "refresh_token_reuse" });
    expect(await app.rowCount("oauth_refresh_tokens")).toBe(3);
    expect(await app.db.prepare("SELECT count(*) AS total FROM oauth_refresh_tokens WHERE revoked_at IS NULL")
      .first<number>("total")).toBe(0);
  });

  it("retains a replay pointer after detaching a revoked chain, then deletes the entire family independently", async () => {
    const app = await setup();
    const admin = await app.signIn("管理员");
    const client = await app.register();
    const lease = await app.issue(client, admin.headers);
    await app.tokenResult(await app.rotate(client, lease.refresh_token));
    expect((await app.rotate(client, lease.refresh_token)).status).toBe(400);

    app.clock.advanceByDays(6);
    expect(await cleanupOAuthCredentials(app.db, app.clock)).toMatchObject({
      deleted_tokens: 2, deleted_codes: 0, deleted_families: 0, deleted_clients: 0,
    });
    expect(await app.family(lease.code)).toMatchObject({ revoke_reason: "refresh_token_reuse" });
    expect((await app.exchange(client, lease.code, lease.verifier)).status).toBe(400);
    expect(await app.rowCount("oauth_auth_codes")).toBe(1);
    app.clock.advanceByDays(1);
    expect(await cleanupOAuthCredentials(app.db, app.clock)).toMatchObject({
      deleted_tokens: 0, deleted_codes: 1, deleted_families: 1, deleted_clients: 0,
    });
    expect(await app.family(lease.code)).toBeNull();
    expect(await app.rowCount("oauth_clients")).toBe(1);
  });
});

describe("T4 DCR and administrator recovery", () => {
  it("limits bodies and client metadata and enforces the global dynamic cap atomically", async () => {
    let allow = false;
    const app = await setup({
      MAX_DYNAMIC_OAUTH_CLIENTS: "1",
      OAUTH_DCR_RATE_LIMITER: { async limit() { return { success: allow }; } },
    });
    expect((await app.fetch("/oauth/register", json(METADATA))).status).toBe(429);
    expect(await app.rowCount("oauth_clients")).toBe(0);
    allow = true;
    expect((await app.fetch("/oauth/register", json({ ...METADATA, extra: "x".repeat(8192) }))).status).toBe(413);
    for (const uris of [
      [], Array.from({ length: 21 }, (_, i) => "https://client.example.com/callback-" + (i + 1)),
      ["https://client.example.com/callback-1", "https://client.example.com/callback-1"],
      ["http://client.example.com/callback"], ["http://127.1/callback"], ["http://localhost.example.com/callback"],
      ["https://*.example.com/callback"], ["https://client.example.com/callback#"], ["https://@client.example.com"],
      ["https://name@client.example.com"], ["https:///client.example.com"],
    ]) {
      expect((await app.fetch("/oauth/register", json({ redirect_uris: uris }))).status, uris.join()).toBe(400);
    }
    for (const invalid of [
      { token_endpoint_auth_method: "client_secret_basic" }, { grant_types: ["client_credentials"] },
      { response_types: ["token"] },
    ]) {
      expect((await app.fetch("/oauth/register", json({ ...METADATA, ...invalid }))).status).toBe(400);
    }
    const valid = { redirect_uris: [REDIRECT, "http://[::1]:123/callback", "http://localhost/callback"] };
    const results = await Promise.all(Array.from({ length: 2 }, () => app.fetch("/oauth/register", json(valid))));
    expect(results.map(({ status }) => status).sort()).toEqual([201, 409]);
    expect(await results.find(({ status }) => status === 201)!.json()).toMatchObject({
      ...valid, token_endpoint_auth_method: "none", registration_type: "dynamic",
    });
    expect(await app.rowCount("oauth_clients")).toBe(1);
  });

  it("reclaims a truly redeemed dynamic client after Stage B, preserves active credentials and allows preregistration", async () => {
    const app = await setup({ MAX_DYNAMIC_OAUTH_CLIENTS: "3" });
    let admin = await app.signIn("管理员");
    const expiredClient = await app.register();
    const refreshClient = await app.register();
    const codeClient = await app.register();

    const adminWrite = async (path: string, body: unknown, headers = admin.headers) => app.fetch(path, {
      ...json(body), headers: { "Content-Type": "application/json", ...headers },
    });
    expect((await app.fetch(ADMIN)).status).toBe(401);
    expect((await app.fetch("/oauth/register", json(METADATA))).status).toBe(409);
    for (const changes of [
      { Origin: "" }, { "Sec-Fetch-Site": "" }, { "X-CSRF-Token": "" },
    ]) {
      for (const path of [ADMIN, ADMIN + "/cleanup"]) {
        expect((await adminWrite(path, METADATA, { ...admin.headers, ...changes })).status).toBe(403);
      }
    }

    const invite = await adminWrite("/api/admin/invites", {
      expires_at: new Date(app.clock.nowMs() + 3_600_000).toISOString(),
    });
    expect(invite.status, await invite.clone().text()).toBe(201);
    const { code: inviteCode } = await invite.json<{ code: string }>();
    const member = await app.signIn("成员", inviteCode);
    expect((await app.fetch(ADMIN, { headers: member.headers })).status).toBe(403);
    expect((await adminWrite(ADMIN, METADATA, member.headers)).status).toBe(403);

    const preregistration = await adminWrite(ADMIN, METADATA);
    expect(preregistration.status).toBe(201);
    const preregistered = await preregistration.json<{ registration_type: string; client_id: string }>();
    expect(preregistered.registration_type).toBe("preregistered");

    const expired = await app.issue(expiredClient, admin.headers);
    await app.tokenResult(await app.rotate(expiredClient, expired.refresh_token));
    // Move the live test clock so the client and its real refresh chain age naturally.
    app.clock.advanceByDays(31);
    admin = await app.signIn("管理员", "");
    expect((await app.issue(preregistered.client_id, admin.headers)).token_type).toBe("Bearer");
    const active = await app.issue(refreshClient, admin.headers);
    const pending = await app.authorize(codeClient);
    const pendingCode = await pending.approve(admin.headers);

    const cleanA = await adminWrite(ADMIN + "/cleanup", {});
    expect(cleanA.status, await cleanA.clone().text()).toBe(200);
    expect(await cleanA.json()).toMatchObject({ deleted_families: 0, deleted_clients: 0 });
    expect(await app.family(expired.code)).toMatchObject({ revoke_reason: "expired" });
    expect((await app.exchange(expiredClient, expired.code, expired.verifier)).status).toBe(400);

    app.clock.advanceByDays(6);
    // Recreate an unredeemed code to exercise the active-code cleanup barrier.
    const liveCode = await pending.approve(admin.headers);
    const cleanB = await adminWrite(ADMIN + "/cleanup", {});
    expect(cleanB.status, await cleanB.clone().text()).toBe(200);
    expect(await cleanB.json()).toMatchObject({ deleted_families: 1, deleted_clients: 1 });
    const list = await app.fetch(ADMIN, { headers: admin.headers });
    const { clients } = await list.json<{ clients: Array<{ client_id: string }> }>();
    expect(clients.map(({ client_id }) => client_id).sort()).toEqual([refreshClient, codeClient, preregistered.client_id].sort());
    expect((await app.rotate(refreshClient, active.refresh_token)).status).toBe(200);
    expect((await app.exchange(codeClient, pendingCode, pending.verifier)).status).toBe(400);
    expect((await app.exchange(codeClient, liveCode, pending.verifier)).status).toBe(200);
    expect(await app.register()).toBeTruthy();
  });

  it("omits DCR discovery when registration is disabled while keeping admin recovery available", async () => {
    const app = await setup({ OAUTH_DCR_ENABLED: "false" });
    expect((await app.fetch("/oauth/register", json(METADATA))).status).toBe(404);
    expect(await (await app.fetch("/.well-known/oauth-authorization-server")).json()).not.toHaveProperty("registration_endpoint");
    const admin = await app.signIn("管理员");
    expect((await app.fetch(ADMIN, { ...json(METADATA), headers: { "Content-Type": "application/json", ...admin.headers } })).status)
      .toBe(201);
  });

  it("allows up to 20 HTTPS redirect_uris in DCR for full OAuth flows and rejects 21", async () => {
    const app = await setup();
    const admin = await app.signIn("管理员");

    const sixRedirects = Array.from({ length: 6 }, (_, i) => `https://client.example.com/callback-${i + 1}`);
    const sixReg = await app.fetch("/oauth/register", json({ client_name: "多回调示例客户端", redirect_uris: sixRedirects }));
    expect(sixReg.status, await sixReg.clone().text()).toBe(201);
    const sixClient = await sixReg.json<{ client_id: string; redirect_uris: string[]; token_endpoint_auth_method: string }>();
    expect(sixClient).toMatchObject({ redirect_uris: sixRedirects, token_endpoint_auth_method: "none" });

    const sixthRedirect = sixRedirects[5]!;
    const sixAuth = await app.authorize(sixClient.client_id, "ledger:read", sixthRedirect);
    expect((await app.fetch(sixAuth.url, { headers: admin.headers })).status).toBe(200);
    const sixCode = await sixAuth.approve(admin.headers);
    const sixTokens = await app.tokenResult(await app.exchange(sixClient.client_id, sixCode, sixAuth.verifier, {
      redirect_uri: sixthRedirect,
    }));
    expect(sixTokens.scope).toBe("ledger:read");
    expect((await app.mcp(sixTokens.access_token, "list_spaces")).status).toBe(200);

    const twentyRedirects = Array.from({ length: 20 }, (_, i) => `https://client.example.com/callback-${i + 1}`);
    const twentyReg = await app.fetch("/oauth/register", json({ client_name: "上限回调示例客户端", redirect_uris: twentyRedirects }));
    expect(twentyReg.status, await twentyReg.clone().text()).toBe(201);
    const twentyClient = await twentyReg.json<{ client_id: string; redirect_uris: string[] }>();
    expect(twentyClient.redirect_uris).toEqual(twentyRedirects);

    const twentiethRedirect = twentyRedirects[19]!;
    const twentyAuth = await app.authorize(twentyClient.client_id, "ledger:read ledger:write", twentiethRedirect);
    const twentyCode = await twentyAuth.approve(admin.headers);
    const twentyTokens = await app.tokenResult(await app.exchange(twentyClient.client_id, twentyCode, twentyAuth.verifier, {
      redirect_uri: twentiethRedirect,
    }));
    expect(twentyTokens.scope).toBe("ledger:read ledger:write");
    expect((await app.mcp(twentyTokens.access_token, "list_spaces")).status).toBe(200);

    const twentyOneRedirects = Array.from({ length: 21 }, (_, i) => `https://client.example.com/callback-${i + 1}`);
    const overLimit = await app.fetch("/oauth/register", json({ redirect_uris: twentyOneRedirects }));
    expect(overLimit.status).toBe(400);
    expect(await overLimit.json()).toEqual({ error: "invalid_redirect_uri" });
  });

  it("falls back to ledger:read for blank authorize scope, ignores blank token scope, and rejects unknown scopes", async () => {
    const app = await setup();
    const admin = await app.signIn("管理员");
    const client = await app.register();

    const emptyAuth = await app.authorize(client, "");
    const emptyPage = await app.fetch(emptyAuth.url, { headers: admin.headers });
    expect(emptyPage.status, await emptyPage.clone().text()).toBe(200);
    expect(await emptyPage.text()).toContain("权限为 ledger:read");
    const emptyCode = await emptyAuth.approve(admin.headers);

    for (const invalidScope of ["admin", " ledger:read ", " ledger:read", "ledger:read "]) {
      const invalidCodeScope = await app.exchange(client, emptyCode, emptyAuth.verifier, { scope: invalidScope });
      expect(invalidCodeScope.status, invalidScope).toBe(400);
      expect(await invalidCodeScope.json()).toEqual({ error: "invalid_scope" });
    }

    const exchanged = await app.tokenResult(await app.exchange(client, emptyCode, emptyAuth.verifier, { scope: "" }));
    expect(exchanged.scope).toBe("ledger:read");
    expect((await app.mcp(exchanged.access_token, "list_spaces")).status).toBe(200);
    expect((await app.mcp(exchanged.access_token, "set_default_space", { space_id: admin.default_space_id })).status).toBe(403);

    for (const invalidScope of ["admin", " ledger:read ", " ledger:read", "ledger:read "]) {
      const invalidRefreshScope = await app.rotate(client, exchanged.refresh_token, { scope: invalidScope });
      expect(invalidRefreshScope.status, invalidScope).toBe(400);
      expect(await invalidRefreshScope.json()).toEqual({ error: "invalid_scope" });
    }

    const rotated = await app.tokenResult(await app.rotate(client, exchanged.refresh_token, { scope: "   " }));
    expect(rotated.scope).toBe("ledger:read");

    const whitespaceAuth = await app.authorize(client, "   ");
    const whitespacePage = await app.fetch(whitespaceAuth.url, { headers: admin.headers });
    expect(whitespacePage.status, await whitespacePage.clone().text()).toBe(200);
    expect(await whitespacePage.text()).toContain("权限为 ledger:read");
    const whitespaceCode = await whitespaceAuth.approve(admin.headers);
    const whitespaceTokens = await app.tokenResult(await app.exchange(client, whitespaceCode, whitespaceAuth.verifier));
    expect(whitespaceTokens.scope).toBe("ledger:read");

    for (const invalidScope of ["admin", "ledger:admin", "ledger:read admin", " ledger:read ", " ledger:read", "ledger:read "]) {
      const invalidAuth = await app.authorize(client, invalidScope);
      const response = await app.fetch(invalidAuth.url, { headers: admin.headers });
      expect(response.status, invalidScope).toBe(400);
      expect(response.headers.get("Location")).toBeNull();
      expect(await response.json()).toEqual({ error: "invalid_scope" });
    }
  });
});
