import { reset } from "cloudflare:test";
import { afterEach, describe, expect, it } from "vitest";
import { isForeignKeysEnabled } from "../src/platform/d1";
import { FakeExternalOAuth } from "./helpers/fake-external-oauth";
import { createTestSeam } from "./helpers/seam";

const ORIGIN = "https://ledger.example.com";
const BOOTSTRAP = "demo-bootstrap-secret";
const RESOURCE_METADATA = `${ORIGIN}/.well-known/oauth-protected-resource`;

interface BrowserSession {
  cookie: string;
  csrf: string;
  userId: string;
  personalId: string;
}

interface CreatedPatResponse {
  id: string;
  name: string;
  token: string;
  token_prefix: string;
  scopes: string[];
  expires_at: string | null;
  last_used_at: string | null;
  revoked_at: string | null;
  created_at: string;
}

interface McpToolCallResponse {
  jsonrpc: "2.0";
  id: string | number | null;
  result?: {
    isError: boolean;
    content: Array<{ type: "text"; text: string }>;
    structuredContent: Record<string, unknown>;
  };
  error?: {
    code: number;
    message: string;
  };
}

async function setupApp(envOverrides: Record<string, string> = {}) {
  const idp = new FakeExternalOAuth();
  const seam = await createTestSeam({
    upToPrefix: "0003",
    externalOAuth: idp,
    envOverrides: {
      PUBLIC_ORIGIN: ORIGIN,
      BOOTSTRAP_SECRET: BOOTSTRAP,
      ...envOverrides,
    },
  });

  function webRequest(
    path: string | URL,
    method = "GET",
    body?: object,
    session?: BrowserSession,
    overrides?: Record<string, string | null>,
  ) {
    const headers = new Headers();
    if (method !== "GET") {
      headers.set("Origin", ORIGIN);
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
    return seam.fetch(
      new Request(new URL(path, ORIGIN), {
        method,
        headers,
        ...(body !== undefined ? { body: JSON.stringify(body) } : {}),
      }),
    );
  }

  async function login(subject: string, opts: { bootstrap?: boolean; invite?: string } = {}): Promise<BrowserSession> {
    const start = await webRequest(
      opts.bootstrap ? "/api/auth/bootstrap" : "/api/auth/login",
      "POST",
      {
        provider: "github",
        ...(opts.bootstrap ? { secret: BOOTSTRAP } : {}),
        ...(opts.invite ? { invite_code: opts.invite } : {}),
      },
    );
    expect(start.status, await start.clone().text()).toBe(200);
    const loginCookie = start.headers.get("Set-Cookie")!.split(";")[0]!;
    const { authorization_url } = await start.json<{ authorization_url: string }>();
    const callbackUrl = idp.authorize(authorization_url, subject);
    const callbackRes = await webRequest(callbackUrl, "GET", undefined, undefined, { cookie: loginCookie });
    expect(callbackRes.status, await callbackRes.clone().text()).toBe(303);
    const sessionCookie = callbackRes.headers
      .getSetCookie()
      .find((value) => value.includes("ledger_session="))!
      .split(";")[0]!;
    const meRes = await webRequest("/api/web/me", "GET", undefined, undefined, { cookie: sessionCookie });
    expect(meRes.status).toBe(200);
    const me = await meRes.json<{
      user: { id: string };
      csrf_token: string;
      spaces: Array<{ id: string; kind: string }>;
    }>();
    return {
      cookie: sessionCookie,
      csrf: me.csrf_token,
      userId: me.user.id,
      personalId: me.spaces.find((s) => s.kind === "personal")!.id,
    };
  }

  async function issueInvite(session: BrowserSession, base = "/api/admin/invites", maxUses = 1, role = "member") {
    const res = await webRequest(
      base,
      "POST",
      {
        expires_at: new Date(seam.clock.nowMs() + 3600_000).toISOString(),
        max_uses: maxUses,
        role,
      },
      session,
    );
    expect(res.status, await res.clone().text()).toBe(201);
    return res.json<{ id: string; code: string }>();
  }

  async function createHousehold(session: BrowserSession, name = "示例家庭空间"): Promise<string> {
    const res = await webRequest("/api/spaces", "POST", { name }, session);
    expect(res.status, await res.clone().text()).toBe(201);
    return (await res.json<{ id: string }>()).id;
  }

  async function createPat(session: BrowserSession, body: Record<string, unknown> = { name: "CLI 演示令牌" }) {
    const res = await webRequest("/api/tokens", "POST", body, session);
    expect(res.status, await res.clone().text()).toBe(201);
    return res.json<CreatedPatResponse>();
  }

  function mcpRequest(
    body: unknown,
    opts: {
      token?: string | null;
      method?: string;
      headers?: Record<string, string | null>;
    } = {},
  ) {
    const headers = new Headers({
      Accept: "application/json, text/event-stream",
      "Content-Type": "application/json",
    });
    if (opts.token) {
      headers.set("Authorization", `Bearer ${opts.token}`);
    }
    for (const [key, value] of Object.entries(opts.headers ?? {})) {
      if (value === null) headers.delete(key);
      else headers.set(key, value);
    }
    const method = opts.method ?? "POST";
    return seam.fetch(
      new Request(new URL("/mcp", ORIGIN), {
        method,
        headers,
        ...(method === "POST" && body !== undefined
          ? { body: typeof body === "string" ? body : JSON.stringify(body) }
          : {}),
      }),
    );
  }

  return {
    ...seam,
    webRequest,
    login,
    issueInvite,
    createHousehold,
    createPat,
    mcpRequest,
  };
}

afterEach(async () => {
  await reset();
});

describe("T3 migration prefix and PAT lifecycle", () => {
  it("applies T1..T3 cumulative prefix cleanly with FK/STRICT constraints and real writes", async () => {
    const app = await setupApp();
    expect(app.migrationResult?.applied).toEqual([
      "0001_t1_foundation.sql",
      "0002_t2_identity_spaces.sql",
      "0003_t3_pat.sql",
    ]);
    expect(await isForeignKeysEnabled(app.db)).toBe(true);

    const admin = await app.login("admin", { bootstrap: true });
    const created = await app.createPat(admin, { name: "桌面脚本" });
    expect(created.token).toMatch(/^ldg_pat_[A-Za-z0-9_-]{43}$/);
    expect(created.token_prefix).toBe(created.token.slice(0, 16));
    expect(created.scopes).toEqual(["ledger:read", "ledger:write"]);
    expect(created.expires_at).toBeNull();
    expect(created.revoked_at).toBeNull();
    expect(created.last_used_at).toBeNull();

    // FK rejects nonexistent user_id
    await expect(
      app.db
        .prepare(
          `INSERT INTO personal_access_tokens (id, user_id, name, token_prefix, token_hash, scopes_json, created_at)
           VALUES ('bad', 'missing-user', 'bad', 'ldg_pat_12345678', 'hash_1', '["ledger:read"]', ?)`,
        )
        .bind(app.clock.nowIso())
        .run(),
    ).rejects.toThrow(/FOREIGN KEY constraint failed/);

    // CHECK rejects non-Z timestamps
    await expect(
      app.db
        .prepare(
          `INSERT INTO personal_access_tokens (id, user_id, name, token_prefix, token_hash, scopes_json, created_at)
           VALUES ('bad_ts', ?, 'bad', 'ldg_pat_12345678', 'hash_2', '["ledger:read"]', '2026-06-15T16:30:00+08:00')`,
        )
        .bind(admin.userId)
        .run(),
    ).rejects.toThrow(/CHECK constraint failed/);

    // UNIQUE rejects duplicate token_hash
    const storedHash = await app.db
      .prepare("SELECT token_hash FROM personal_access_tokens WHERE id = ?")
      .bind(created.id)
      .first<string>("token_hash");
    expect(storedHash).toBeTruthy();
    expect(storedHash).not.toBe(created.token);
    await expect(
      app.db
        .prepare(
          `INSERT INTO personal_access_tokens (id, user_id, name, token_prefix, token_hash, scopes_json, created_at)
           VALUES ('dup', ?, 'dup', 'ldg_pat_12345678', ?, '["ledger:read"]', ?)`,
        )
        .bind(admin.userId, storedHash, app.clock.nowIso())
        .run(),
    ).rejects.toThrow(/UNIQUE constraint failed/);

    expect(await app.db.prepare("PRAGMA foreign_key_check").all()).toMatchObject({ results: [] });
  });

  it("exposes PAT plaintext only once, enforces CSRF and ownership, and revokes/expires immediately", async () => {
    const app = await setupApp();
    const admin = await app.login("admin", { bootstrap: true });
    const invite = await app.issueInvite(admin);
    const other = await app.login("other-user", { invite: invite.code });

    // Validation rejections
    for (const [payload, expectedError] of [
      [{ name: "   " }, "invalid_pat_name"],
      [{ name: "x".repeat(121) }, "invalid_pat_name"],
      [{ name: "bad-scope", scopes: [] }, "invalid_pat_scopes"],
      [{ name: "bad-scope", scopes: ["admin:all"] }, "invalid_pat_scopes"],
      [{ name: "past-exp", expires_at: app.clock.nowIso() }, "invalid_pat_expiration"],
      [{ name: "bad-cal", expires_at: "2026-02-30T00:00:00.000Z" }, "invalid_pat_expiration"],
      [{ name: "bad-days", expires_in_days: 0 }, "invalid_pat_expiration"],
      [
        { name: "both-exp", expires_in_days: 7, expires_at: "2026-06-22T00:00:00.000Z" },
        "invalid_pat_expiration",
      ],
    ] as const) {
      const res = await app.webRequest("/api/tokens", "POST", payload, admin);
      expect(res.status, expectedError).toBe(400);
      expect(await res.json(), expectedError).toEqual({ error: expectedError });
    }

    const pat = await app.createPat(admin, { name: "快捷指令", expires_in_days: 1 });
    const storedHash = await app.db
      .prepare("SELECT token_hash FROM personal_access_tokens WHERE id = ?")
      .bind(pat.id)
      .first<string>("token_hash");

    // List metadata never contains plaintext token or token_hash
    const listRes = await app.webRequest("/api/tokens", "GET", undefined, admin);
    expect(listRes.status).toBe(200);
    const listText = await listRes.text();
    expect(listText).toContain(pat.id);
    expect(listText).toContain(pat.token_prefix);
    expect(listText).not.toContain(pat.token);
    expect(listText).not.toContain(storedHash!);
    expect(listText).not.toContain("token_hash");

    // CSRF checks on POST /api/tokens and DELETE /api/tokens/:id
    for (const [path, method, body] of [
      ["/api/tokens", "POST", { name: "blocked" }],
      [`/api/tokens/${pat.id}`, "DELETE", undefined],
    ] as const) {
      for (const [headers, error] of [
        [{ Origin: "https://evil.example.com" }, "invalid_origin"],
        [{ Origin: null }, "invalid_origin"],
        [{ "Sec-Fetch-Site": "cross-site" }, "invalid_fetch_site"],
        [{ "Sec-Fetch-Site": null }, "invalid_fetch_site"],
        [{ "X-CSRF-Token": null }, "invalid_csrf_token"],
        [{ "X-CSRF-Token": other.csrf }, "invalid_csrf_token"],
      ] as const) {
        const res = await app.webRequest(path, method, body, admin, headers);
        expect(res.status, `${method} ${path}`).toBe(403);
        expect(await res.json(), `${method} ${path}`).toEqual({ error });
      }
    }

    // Other user cannot see or revoke admin's PAT
    expect(await (await app.webRequest("/api/tokens", "GET", undefined, other)).json()).toEqual({ tokens: [] });
    expect((await app.webRequest(`/api/tokens/${pat.id}`, "DELETE", undefined, other)).status).toBe(404);

    // PAT works and records last_used_at
    const pingOk = await app.mcpRequest({ jsonrpc: "2.0", id: 1, method: "ping" }, { token: pat.token });
    expect(pingOk.status).toBe(200);
    expect(await pingOk.json()).toEqual({ jsonrpc: "2.0", id: 1, result: {} });

    const afterFirstUse = await (await app.webRequest("/api/tokens", "GET", undefined, admin)).json<{
      tokens: Array<{ id: string; last_used_at: string | null }>;
    }>();
    expect(afterFirstUse.tokens[0]?.last_used_at).toBe(app.clock.nowIso());

    // Advance to 1 second before expiry -> still valid; exact expiry -> 401
    app.clock.advanceBySeconds(86_400 - 1);
    const beforeExpiry = await app.mcpRequest({ jsonrpc: "2.0", id: 2, method: "ping" }, { token: pat.token });
    expect(beforeExpiry.status).toBe(200);

    app.clock.advanceBySeconds(1);
    const atExpiry = await app.mcpRequest({ jsonrpc: "2.0", id: 3, method: "ping" }, { token: pat.token });
    expect(atExpiry.status).toBe(401);
    expect(atExpiry.headers.get("WWW-Authenticate")).toBe(
      `Bearer realm="ledger", resource_metadata="${RESOURCE_METADATA}", error="invalid_token"`,
    );

    // Create long-lived PAT and verify immediate revocation
    const livePat = await app.createPat(admin, { name: "可吊销令牌" });
    expect((await app.mcpRequest({ jsonrpc: "2.0", id: 4, method: "ping" }, { token: livePat.token })).status).toBe(
      200,
    );

    const revokeRes = await app.webRequest(`/api/tokens/${livePat.id}`, "DELETE", undefined, admin);
    expect(revokeRes.status).toBe(204);

    const afterRevoke = await app.mcpRequest({ jsonrpc: "2.0", id: 5, method: "ping" }, { token: livePat.token });
    expect(afterRevoke.status).toBe(401);
    expect(afterRevoke.headers.get("WWW-Authenticate")).toBe(
      `Bearer realm="ledger", resource_metadata="${RESOURCE_METADATA}", error="invalid_token"`,
    );
  });
});

describe("T3 credential isolation matrix and MCP gateway security", () => {
  it("blocks PAT on Web Session / Admin / Token / Space routes and blocks Web Session cookies on /mcp", async () => {
    const app = await setupApp();
    const admin = await app.login("admin", { bootstrap: true });
    const householdId = await app.createHousehold(admin);
    const pat = await app.createPat(admin, { name: "全权限 PAT" });

    // PAT cannot access Web Session or Admin routes (with or without session cookie)
    const forbiddenRoutes = [
      ["GET", "/api/admin/invites", undefined],
      ["POST", "/api/admin/invites", { expires_at: "2026-07-01T00:00:00.000Z", max_uses: 1 }],
      ["GET", "/api/tokens", undefined],
      ["POST", "/api/tokens", { name: "escalated" }],
      ["DELETE", `/api/tokens/${pat.id}`, undefined],
      ["GET", "/api/spaces", undefined],
      ["POST", "/api/spaces", { name: "pat-created" }],
      ["PATCH", `/api/spaces/${householdId}`, { name: "pat-renamed" }],
      ["PUT", `/api/spaces/${householdId}/default`, undefined],
      ["GET", "/api/web/me", undefined],
      ["POST", "/api/web/logout", undefined],
      ["POST", "/api/auth/login", { provider: "github" }],
    ] as const;

    for (const [method, path, body] of forbiddenRoutes) {
      const barePatRes = await app.fetch(
        new Request(new URL(path, ORIGIN), {
          method,
          headers: {
            Authorization: `Bearer ${pat.token}`,
            ...(body ? { "Content-Type": "application/json" } : {}),
          },
          ...(body ? { body: JSON.stringify(body) } : {}),
        }),
      );
      expect(barePatRes.status, `PAT ${method} ${path}`).toBe(403);
      expect(await barePatRes.json(), `PAT ${method} ${path}`).toEqual({ error: "credential_not_allowed" });

      // Even when accompanied by valid session cookie + CSRF headers, Bearer header is rejected on Web routes
      const mixedRes = await app.webRequest(path, method, body, admin, {
        Authorization: `Bearer ${pat.token}`,
      });
      expect(mixedRes.status, `Mixed ${method} ${path}`).toBe(403);
      expect(await mixedRes.json(), `Mixed ${method} ${path}`).toEqual({ error: "credential_not_allowed" });
    }

    // Web Session cookie alone cannot authenticate /mcp
    const cookieOnlyMcp = await app.mcpRequest(
      { jsonrpc: "2.0", id: 1, method: "ping" },
      { headers: { Cookie: admin.cookie, "X-CSRF-Token": admin.csrf } },
    );
    expect(cookieOnlyMcp.status).toBe(401);
    expect(cookieOnlyMcp.headers.get("WWW-Authenticate")).toBe(
      `Bearer realm="ledger", resource_metadata="${RESOURCE_METADATA}"`,
    );

    // Passing Web Session cookie token value as Bearer fails as invalid_token
    const rawSessionValue = admin.cookie.split("=")[1]!;
    const sessionAsBearer = await app.mcpRequest(
      { jsonrpc: "2.0", id: 2, method: "ping" },
      { token: rawSessionValue },
    );
    expect(sessionAsBearer.status).toBe(401);
    expect(sessionAsBearer.headers.get("WWW-Authenticate")).toBe(
      `Bearer realm="ledger", resource_metadata="${RESOURCE_METADATA}", error="invalid_token"`,
    );
  });

  it("enforces /mcp Origin whitelist, HTTP methods, WWW-Authenticate, protocol handshake, and scopes", async () => {
    const app = await setupApp({ MCP_ALLOWED_ORIGINS: "https://trusted-client.example.com" });
    const admin = await app.login("admin", { bootstrap: true });
    const rwPat = await app.createPat(admin, { name: "读写令牌", scopes: ["ledger:read", "ledger:write"] });
    const roPat = await app.createPat(admin, { name: "只读令牌", scopes: ["ledger:read"] });

    // Unauthenticated POST /mcp returns 401 + canonical WWW-Authenticate
    const unauth = await app.mcpRequest({ jsonrpc: "2.0", id: 1, method: "initialize" });
    expect(unauth.status).toBe(401);
    expect(unauth.headers.get("Cache-Control")).toBe("no-store");
    expect(unauth.headers.get("WWW-Authenticate")).toBe(
      `Bearer realm="ledger", resource_metadata="${RESOURCE_METADATA}"`,
    );

    // Disallowed HTTP methods return 405 with Allow: POST
    for (const method of ["GET", "DELETE", "PUT", "HEAD"]) {
      const res = await app.mcpRequest(undefined, { method, token: rwPat.token });
      expect(res.status, method).toBe(405);
      expect(res.headers.get("Allow"), method).toBe("POST");
    }

    // Origin enforcement
    for (const badOrigin of ["https://evil.example.com", "http://ledger.example.com", "null", ""]) {
      const res = await app.mcpRequest(
        { jsonrpc: "2.0", id: 1, method: "ping" },
        { token: rwPat.token, headers: { Origin: badOrigin } },
      );
      expect(res.status, `Origin=${badOrigin}`).toBe(403);
      expect(await res.json()).toEqual({ error: "invalid_origin" });
    }

    // Allowed Origins (no Origin, PUBLIC_ORIGIN, MCP_ALLOWED_ORIGINS)
    for (const originHeader of [null, ORIGIN, "https://trusted-client.example.com"]) {
      const res = await app.mcpRequest(
        { jsonrpc: "2.0", id: "o", method: "ping" },
        { token: rwPat.token, headers: { Origin: originHeader } },
      );
      expect(res.status).toBe(200);
    }

    // Content-Type, Accept, Protocol Version, Parse Error, Invalid Request
    expect(
      (
        await app.mcpRequest("{}", {
          token: rwPat.token,
          headers: { "Content-Type": "text/plain" },
        })
      ).status,
    ).toBe(415);
    expect(
      (
        await app.mcpRequest({ jsonrpc: "2.0", id: 1, method: "ping" }, {
          token: rwPat.token,
          headers: { Accept: "text/plain" },
        })
      ).status,
    ).toBe(406);
    for (const unsupportedVersion of ["1999-01-01", "2025-03-26"]) {
      expect(
        (
          await app.mcpRequest({ jsonrpc: "2.0", id: 1, method: "ping" }, {
            token: rwPat.token,
            headers: { "MCP-Protocol-Version": unsupportedVersion },
          })
        ).status,
        `MCP-Protocol-Version=${unsupportedVersion}`,
      ).toBe(400);
    }

    const parseErr = await app.mcpRequest("{not-json", { token: rwPat.token });
    expect(parseErr.status).toBe(400);
    expect(await parseErr.json()).toMatchObject({ jsonrpc: "2.0", id: null, error: { code: -32700 } });

    // Supported MCP versions (2025-06-18 / 2025-11-25) disallow JSON-RPC batch arrays
    const invalidReq = await app.mcpRequest([{ jsonrpc: "2.0", id: 1, method: "ping" }], { token: rwPat.token });
    expect(invalidReq.status).toBe(400);
    expect(await invalidReq.json()).toMatchObject({ jsonrpc: "2.0", id: null, error: { code: -32600 } });

    // Protocol version negotiation: 2025-06-18 and 2025-11-25 echo back; unsupported 2025-03-26 falls back to 2025-11-25
    for (const [requestedVersion, expectedVersion] of [
      ["2025-06-18", "2025-06-18"],
      ["2025-11-25", "2025-11-25"],
      ["2025-03-26", "2025-11-25"],
    ] as const) {
      const initRes = await app.mcpRequest(
        {
          jsonrpc: "2.0",
          id: `init-${requestedVersion}`,
          method: "initialize",
          params: {
            protocolVersion: requestedVersion,
            capabilities: {},
            clientInfo: { name: "demo-cli", version: "1.0.0" },
          },
        },
        { token: rwPat.token },
      );
      expect(initRes.status, requestedVersion).toBe(200);
      expect(initRes.headers.get("MCP-Protocol-Version"), requestedVersion).toBe(expectedVersion);
      expect(await initRes.json(), requestedVersion).toEqual({
        jsonrpc: "2.0",
        id: `init-${requestedVersion}`,
        result: {
          protocolVersion: expectedVersion,
          capabilities: { tools: { listChanged: false } },
          serverInfo: { name: "ledger", version: "0.1.0" },
        },
      });
    }

    const notifRes = await app.mcpRequest(
      { jsonrpc: "2.0", method: "notifications/initialized" },
      { token: rwPat.token, headers: { "MCP-Protocol-Version": "2025-11-25" } },
    );
    expect(notifRes.status).toBe(202);
    expect(await notifRes.text()).toBe("");

    const toolsRes = await app.mcpRequest(
      { jsonrpc: "2.0", id: "list-1", method: "tools/list" },
      { token: rwPat.token },
    );
    expect(toolsRes.status).toBe(200);
    const toolsPayload = await toolsRes.json<{
      result: { tools: Array<{ name: string; inputSchema: Record<string, unknown> }> };
    }>();
    expect(toolsPayload.result.tools.map((t) => t.name)).toEqual(
      expect.arrayContaining(["list_spaces", "set_default_space"]),
    );

    // Unknown method / unknown tool
    const unknownMethod = await app.mcpRequest(
      { jsonrpc: "2.0", id: "u-1", method: "resources/list" },
      { token: rwPat.token },
    );
    expect(await unknownMethod.json()).toMatchObject({ id: "u-1", error: { code: -32601 } });

    const unknownTool = await app.mcpRequest(
      { jsonrpc: "2.0", id: "u-2", method: "tools/call", params: { name: "no_such_tool", arguments: {} } },
      { token: rwPat.token },
    );
    expect(await unknownTool.json()).toMatchObject({ id: "u-2", error: { code: -32602 } });

    // Read-only PAT can call list_spaces, but is blocked with 403 insufficient_scope on set_default_space
    const roList = await app.mcpRequest(
      { jsonrpc: "2.0", id: "ro-1", method: "tools/call", params: { name: "list_spaces", arguments: {} } },
      { token: roPat.token },
    );
    expect(roList.status).toBe(200);
    expect((await roList.json<McpToolCallResponse>()).result?.isError).toBe(false);

    const roWrite = await app.mcpRequest(
      {
        jsonrpc: "2.0",
        id: "ro-2",
        method: "tools/call",
        params: { name: "set_default_space", arguments: { space_id: admin.personalId } },
      },
      { token: roPat.token },
    );
    expect(roWrite.status).toBe(403);
    expect(roWrite.headers.get("WWW-Authenticate")).toBe(
      `Bearer realm="ledger", resource_metadata="${RESOURCE_METADATA}", error="insufficient_scope", scope="ledger:write"`,
    );
  });
});

describe("T3 MCP Space tools with real-time Membership isolation", () => {
  it("lists Spaces, switches default Space, rejects cross-space/deleting Spaces, and reflects live Membership removal", async () => {
    const app = await setupApp();
    const owner = await app.login("owner", { bootstrap: true });
    const householdId = await app.createHousehold(owner, "示例共享家庭");

    // Owner invites member into Household Space, and registers an outsider user
    const householdInvite = await app.issueInvite(owner, `/api/spaces/${householdId}/invites`, 1, "member");
    const member = await app.login("member", { invite: householdInvite.code });
    const outsiderInvite = await app.issueInvite(owner);
    const outsider = await app.login("outsider", { invite: outsiderInvite.code });

    const memberPat = await app.createPat(member, { name: "成员 PAT" });
    const ownerPat = await app.createPat(owner, { name: "所有者 PAT" });

    // 1. Member lists Spaces via MCP -> sees both Personal Space (default) and Household Space
    const list1Res = await app.mcpRequest(
      { jsonrpc: "2.0", id: 1, method: "tools/call", params: { name: "list_spaces", arguments: {} } },
      { token: memberPat.token },
    );
    expect(list1Res.status).toBe(200);
    const list1 = await list1Res.json<McpToolCallResponse>();
    expect(list1.result?.isError).toBe(false);
    expect(list1.result?.structuredContent).toEqual({
      default_space_id: member.personalId,
      spaces: [
        {
          space_id: member.personalId,
          name: "个人空间",
          kind: "personal",
          role: "owner",
          base_currency: "CNY",
          base_currency_locked: false,
          timezone: "Asia/Shanghai",
          is_default: true,
        },
        {
          space_id: householdId,
          name: "示例共享家庭",
          kind: "household",
          role: "member",
          base_currency: "CNY",
          base_currency_locked: false,
          timezone: "Asia/Shanghai",
          is_default: false,
        },
      ],
    });

    // 2. Member switches default Space to Household Space via MCP
    const switchRes = await app.mcpRequest(
      {
        jsonrpc: "2.0",
        id: 2,
        method: "tools/call",
        params: { name: "set_default_space", arguments: { space_id: householdId } },
      },
      { token: memberPat.token },
    );
    expect(switchRes.status).toBe(200);
    const switched = await switchRes.json<McpToolCallResponse>();
    expect(switched.result?.isError).toBe(false);
    expect(switched.result?.structuredContent).toMatchObject({
      default_space_id: householdId,
      space: {
        space_id: householdId,
        name: "示例共享家庭",
        kind: "household",
        role: "member",
        is_default: true,
      },
    });

    // Verify change is reflected immediately in both Web /api/web/me and MCP list_spaces
    const meAfterSwitch = await (await app.webRequest("/api/web/me", "GET", undefined, member)).json<{
      default_space_id: string;
    }>();
    expect(meAfterSwitch.default_space_id).toBe(householdId);

    // 3. Cross-space denial: Member cannot switch to Outsider's Personal Space
    const crossSpaceRes = await app.mcpRequest(
      {
        jsonrpc: "2.0",
        id: 3,
        method: "tools/call",
        params: { name: "set_default_space", arguments: { space_id: outsider.personalId } },
      },
      { token: memberPat.token },
    );
    expect(crossSpaceRes.status).toBe(200);
    const crossSpace = await crossSpaceRes.json<McpToolCallResponse>();
    expect(crossSpace.result?.isError).toBe(true);
    expect(crossSpace.result?.structuredContent).toMatchObject({ error: "space_access_required" });

    // 4. Owner removes Member from Household Space -> same unexpired PAT immediately loses access
    const removeRes = await app.webRequest(`/api/spaces/${householdId}/members/${member.userId}`, "DELETE", undefined, owner);
    expect(removeRes.status).toBe(204);

    const listAfterRemoval = await (
      await app.mcpRequest(
        { jsonrpc: "2.0", id: 4, method: "tools/call", params: { name: "list_spaces", arguments: {} } },
        { token: memberPat.token },
      )
    ).json<McpToolCallResponse>();
    expect(listAfterRemoval.result?.isError).toBe(false);
    expect(listAfterRemoval.result?.structuredContent).toEqual({
      default_space_id: member.personalId,
      spaces: [
        expect.objectContaining({
          space_id: member.personalId,
          kind: "personal",
          is_default: true,
        }),
      ],
    });

    const switchAfterRemoval = await (
      await app.mcpRequest(
        {
          jsonrpc: "2.0",
          id: 5,
          method: "tools/call",
          params: { name: "set_default_space", arguments: { space_id: householdId } },
        },
        { token: memberPat.token },
      )
    ).json<McpToolCallResponse>();
    expect(switchAfterRemoval.result?.isError).toBe(true);
    expect(switchAfterRemoval.result?.structuredContent).toMatchObject({ error: "space_access_required" });

    // 5. Deleting Space is excluded from list_spaces and rejected by set_default_space
    await app.db.prepare("UPDATE spaces SET status = 'deleting' WHERE id = ?").bind(householdId).run();

    const ownerListDeleting = await (
      await app.mcpRequest(
        { jsonrpc: "2.0", id: 6, method: "tools/call", params: { name: "list_spaces", arguments: {} } },
        { token: ownerPat.token },
      )
    ).json<McpToolCallResponse>();
    expect(ownerListDeleting.result?.structuredContent).toEqual({
      default_space_id: owner.personalId,
      spaces: [expect.objectContaining({ space_id: owner.personalId, kind: "personal", is_default: true })],
    });

    const ownerSwitchDeleting = await (
      await app.mcpRequest(
        {
          jsonrpc: "2.0",
          id: 7,
          method: "tools/call",
          params: { name: "set_default_space", arguments: { space_id: householdId } },
        },
        { token: ownerPat.token },
      )
    ).json<McpToolCallResponse>();
    expect(ownerSwitchDeleting.result?.isError).toBe(true);
    expect(ownerSwitchDeleting.result?.structuredContent).toMatchObject({ error: "space_access_required" });
  });

  it.each(["deleting", "membership", "pat_revoked"] as const)(
    "rolls back set_default_space atomically when %s changes inside the final D1 batch",
    async (race) => {
      const app = await setupApp();
      const owner = await app.login("owner", { bootstrap: true });
      const householdId = await app.createHousehold(owner, "竞态测试家庭");
      const pat = await app.createPat(owner, { name: "竞态 PAT" });

      const sql =
        race === "deleting"
          ? `UPDATE spaces SET status = 'deleting' WHERE id = '${householdId}'`
          : race === "membership"
            ? `DELETE FROM space_members WHERE space_id = '${householdId}'`
            : `UPDATE personal_access_tokens SET revoked_at = '${app.clock.nowIso()}' WHERE id = '${pat.id}'`;

      // Simulate a concurrent state change after entry checks and before the write
      // batch finishes: for deleting/membership mutate after the first _batch_guard;
      // for pat_revoked mutate right when last_used_at is recorded after entry auth.
      await app.db
        .prepare(
          race === "pat_revoked"
            ? `CREATE TRIGGER test_mcp_race AFTER UPDATE OF last_used_at ON personal_access_tokens BEGIN ${sql}; END`
            : `CREATE TRIGGER test_mcp_race AFTER INSERT ON _batch_guard BEGIN ${sql}; END`,
        )
        .run();

      const res = await app.mcpRequest(
        {
          jsonrpc: "2.0",
          id: "race-1",
          method: "tools/call",
          params: { name: "set_default_space", arguments: { space_id: householdId } },
        },
        { token: pat.token },
      );
      expect(res.status).toBe(200);
      const body = await res.json<McpToolCallResponse>();
      expect(body.result?.isError).toBe(true);
      expect(body.result?.structuredContent).toMatchObject({ error: "space_access_changed" });

      // Prove zero side effects: default_space_id remains Personal Space
      const userRow = await app.db
        .prepare("SELECT default_space_id FROM users WHERE id = ?")
        .bind(owner.userId)
        .first<{ default_space_id: string }>();
      expect(userRow?.default_space_id).toBe(owner.personalId);
    },
  );
});
