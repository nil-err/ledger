import { registerDayGrants, registerDayRead } from "./reconciliation-day";
import type { Context, Hono } from "hono";
import { bodyLimit } from "hono/body-limit";
import { getCookie, setCookie } from "hono/cookie";
import type { AppDeps, LedgerEnv } from "../env";
import { hashToken, secretsMatch, TOKEN_PATTERN } from "./crypto";
import { bootstrapInviteCode, LocalAuth } from "./local";
import { AuthError, Identity, SESSION_LIFETIME } from "./identity";
import type { WebSession } from "./identity";
import { PersonalAccessTokens, type Principal } from "./pat";
import { Spaces } from "./spaces";

export type WebEnv = { Bindings: LedgerEnv; Variables: { session: WebSession; patPrincipal?: Principal } };
export type WebContext = Context<WebEnv>;

export function verifyRequestOrigin(c: WebContext) {
  if (!c.env.PUBLIC_ORIGIN || c.env.PUBLIC_ORIGIN !== new URL(c.req.url).origin) {
    throw new AuthError(403, "invalid_origin");
  }
}

export function verifySameOriginWrite(c: WebContext) {
  verifyRequestOrigin(c);
  if (c.req.header("Origin") !== c.env.PUBLIC_ORIGIN) throw new AuthError(403, "invalid_origin");
  if (c.req.header("Sec-Fetch-Site") !== "same-origin") throw new AuthError(403, "invalid_fetch_site");
}

export async function verifyCsrf(c: WebContext, session: WebSession) {
  const token = c.req.header("X-CSRF-Token");
  if (!token || !TOKEN_PATTERN.test(token) || !await secretsMatch(session.csrfHash, await hashToken(token))) {
    throw new AuthError(403, "invalid_csrf_token");
  }
}

function cookieName(c: WebContext, kind: "session"): string {
  const prefix = new URL(c.req.url).protocol === "https:" ? "__Host-" : "";
  return prefix + "ledger_" + kind;
}

function readCookie(c: WebContext, kind: "session"): string | undefined {
  const value = getCookie(c, cookieName(c, kind));
  return value && TOKEN_PATTERN.test(value) ? value : undefined;
}

export async function readWebSession(c: WebContext, identity: Identity): Promise<WebSession | null> {
  const token = readCookie(c, "session");
  return token ? identity.session(token) : null;
}

function writeCookie(c: WebContext, kind: "session", value: string, maxAge: number) {
  setCookie(c, cookieName(c, kind), value, {
    httpOnly: true,
    sameSite: "Lax",
    secure: new URL(c.req.url).protocol === "https:",
    path: "/",
    maxAge,
  });
}

export async function input(c: WebContext): Promise<Record<string, unknown>> {
  if (c.req.header("Content-Type")?.split(";")[0]?.trim().toLowerCase() !== "application/json") {
    throw new AuthError(400, "invalid_json");
  }
  const body: unknown = await c.req.json().catch(() => null);
  if (!body || typeof body !== "object" || Array.isArray(body)) throw new AuthError(400, "invalid_json");
  return body as Record<string, unknown>;
}

export function registerIdentityRoutes(app: Hono<WebEnv>, { clock }: AppDeps) {
  const identity = (c: WebContext) => new Identity(c.env.DB, clock);
  const spaces = (c: WebContext) => new Spaces(c.env.DB, clock, c.get("session"));
  const tokens = (c: WebContext) => new PersonalAccessTokens(c.env.DB, clock, c.get("session"));

  app.use("/api/*", async (c, next) => {
    c.header("Cache-Control", "no-store");
    await next();
  });
  const apiLimit = (maxSize: number) => bodyLimit({
    maxSize,
    onError: (c) => c.json({ error: "request_too_large" }, 413),
  });
  const defaultLimit = apiLimit(8192);
  const importLimit = apiLimit(512 * 1024);
  const originalLimit = apiLimit(32 * 1024 * 1024);
  app.use("/api/*", (c, next) => {
    const imports = c.req.path.startsWith("/api/imports/") ||
      /^\/api\/spaces\/[^/]+\/import-batches(?:\/|$)/.test(c.req.path);
    if (!imports) return defaultLimit(c, next);
    return (c.req.method === "PUT" && c.req.path.endsWith("/original") ? originalLimit : importLimit)(c, next);
  });

  registerDayRead(app, clock);
  for (const path of ["/api/web/*", "/api/admin/*", "/api/spaces/*", "/api/tokens/*"]) {
    app.use(path, async (c, next) => {
      verifyRequestOrigin(c);
      if (c.req.header("Authorization")) throw new AuthError(403, "credential_not_allowed");
      const writes = !["GET", "HEAD", "OPTIONS"].includes(c.req.method);
      if (writes) verifySameOriginWrite(c);
      const session = await readWebSession(c, identity(c));
      if (!session) throw new AuthError(401, "session_required");
      if (writes) await verifyCsrf(c, session);
      c.set("session", session);
      await next();
    });
  }

  registerDayGrants(app, clock);

  app.use("/api/admin/*", async (c, next) => {
    if (c.get("session").user.is_admin !== 1) throw new AuthError(403, "admin_required");
    await next();
  });

  app.get("/api/auth/options", async (c) => {
    const initialized = await identity(c).initialized();
    return c.json({
      initialized,
      bootstrap_available: !initialized && (bootstrapInviteCode(c.env)?.trim().length ?? 0) >= 32,
    });
  });

  for (const action of ["bootstrap", "login"]) {
    app.post("/api/auth/" + action, async c => {
      const url = new URL(c.req.url);
      if (url.protocol !== "https:" && !["localhost", "127.0.0.1", "[::1]"].includes(url.hostname)) {
        throw new AuthError(403, "invalid_origin");
      }
      if (c.req.header("Authorization")) throw new AuthError(403, "credential_not_allowed");
      verifySameOriginWrite(c);
      const session = await readWebSession(c, identity(c));
      if (session) await verifyCsrf(c, session);
      const token = await new LocalAuth(c.env, clock).login(await input(c), action === "bootstrap", readCookie(c, "session"));
      writeCookie(c, "session", token, SESSION_LIFETIME);
      return c.json({ ok: true });
    });
  }

  app.post("/api/web/totp/:action", async c => {
    const action = c.req.param("action");
    const result = await new LocalAuth(c.env, clock).configure(c.get("session"), action, await input(c));
    if (action === "disable") writeCookie(c, "session", "", 0);
    if (result.token) writeCookie(c, "session", result.token, SESSION_LIFETIME);
    return c.json(result.payload);
  });

  const whoAmI = async (c: WebContext) => {
    const { user, csrfToken } = c.get("session");
    const available = await spaces(c).list();
    return c.json({
      totp_enabled: Boolean(await c.env.DB.prepare("SELECT 1 FROM local_credentials WHERE user_id=? AND last_step IS NOT NULL")
        .bind(user.id).first()),
      user: { id: user.id, display_name: user.display_name, is_admin: user.is_admin === 1 },
      default_space_id: available.find((space) => space.id === user.default_space_id)?.id
        ?? available.find((space) => space.kind === "personal")?.id ?? null,
      csrf_token: csrfToken,
      spaces: available,
    });
  };
  app.get("/api/web/me", whoAmI);
  app.get("/api/spaces", async (c) => c.json({ spaces: await spaces(c).list() }));
  app.post("/api/web/logout", async (c) => {
    await identity(c).logout(c.get("session"));
    writeCookie(c, "session", "", 0);
    return c.body(null, 204);
  });
  app.post("/api/spaces", async (c) => c.json({ id: await spaces(c).createHousehold(await input(c)) }, 201));
  app.put("/api/spaces/:spaceId/default", async (c) => {
    await spaces(c).setDefault(c.req.param("spaceId"));
    return c.body(null, 204);
  });
  app.patch("/api/spaces/:spaceId", async (c) => {
    await spaces(c).updateSettings(c.req.param("spaceId"), await input(c));
    return c.body(null, 204);
  });
  app.get("/api/spaces/:spaceId/members", async (c) =>
    c.json({ members: await spaces(c).members(c.req.param("spaceId")) }));
  app.patch("/api/spaces/:spaceId/members/:userId", async (c) => {
    const { role } = await input(c);
    if (role !== "owner" && role !== "member") throw new AuthError(400, "invalid_space_role");
    await spaces(c).editMember(c.req.param("spaceId"), c.req.param("userId"), role, false);
    return c.body(null, 204);
  });
  app.delete("/api/spaces/:spaceId/members/:userId", async (c) => {
    await spaces(c).editMember(c.req.param("spaceId"), c.req.param("userId"), null, false);
    return c.body(null, 204);
  });
  app.post("/api/spaces/:spaceId/leave", async (c) => {
    await spaces(c).editMember(c.req.param("spaceId"), c.get("session").user.id, null, true);
    return c.body(null, 204);
  });

  app.get("/api/tokens", async (c) => c.json({ tokens: await tokens(c).list() }));
  app.post("/api/tokens", async (c) => c.json(await tokens(c).create(await input(c)), 201));
  app.delete("/api/tokens/:tokenId", async (c) => {
    await tokens(c).revoke(c.req.param("tokenId"));
    return c.body(null, 204);
  });

  for (const base of ["/api/admin/invites", "/api/spaces/:spaceId/invites"]) {
    const target = (c: WebContext) => c.req.param("spaceId") ?? null;
    app.get(base, async (c) => c.json({ invites: await spaces(c).listInvites(target(c)) }));
    app.post(base, async (c) => c.json(await spaces(c).issueInvite(target(c), await input(c)), 201));
    app.delete(base + "/:inviteId", async (c) => {
      await spaces(c).revokeInvite(target(c), c.req.param("inviteId")!);
      return c.body(null, 204);
    });
  }
}
