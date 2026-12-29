import { registerDayGrants, registerDayRead } from "./reconciliation-day";
import type { Context, Hono } from "hono";
import { bodyLimit } from "hono/body-limit";
import { getCookie, setCookie } from "hono/cookie";
import type { AppDeps, LedgerEnv } from "../env";
import { hashTokenSync, secretsMatchSync, TOKEN_PATTERN } from "./crypto";
import { bootstrapInviteCode, LocalAuth } from "./local";
import { AuthError, Identity, SESSION_LIFETIME } from "./identity";
import type { WebSession } from "./identity";
import { PersonalAccessTokens, type Principal } from "./pat";
import { authenticatePatRequest } from "./pat-middleware";
import { SpaceData } from "./space-data";
import { Spaces } from "./spaces";

export type WebEnv = {
  Bindings: LedgerEnv;
  Variables: { session: WebSession; patPrincipal?: Principal };
};
export type WebContext = Context<WebEnv>;

export function verifyRequestOrigin(c: WebContext) {
  if (!c.env.PUBLIC_ORIGIN || c.env.PUBLIC_ORIGIN !== new URL(c.req.url).origin) {
    throw new AuthError(403, "invalid_origin");
  }
}

export function verifySameOriginWrite(c: WebContext) {
  verifyRequestOrigin(c);
  if (c.req.header("Origin") !== c.env.PUBLIC_ORIGIN) throw new AuthError(403, "invalid_origin");
  const site = c.req.header("Sec-Fetch-Site");
  if (site !== undefined && site !== "same-origin") throw new AuthError(403, "invalid_fetch_site");
}

export function verifyCsrf(c: WebContext, session: WebSession) {
  const token = c.req.header("X-CSRF-Token");
  if (!token || !TOKEN_PATTERN.test(token) || !secretsMatchSync(session.csrfHash, hashTokenSync(token))) {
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

export function readWebSession(c: WebContext, identity: Identity): WebSession | null {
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

const INGEST_SPACE_MAPPING_RE = /^\/api\/spaces\/([^/]+)\/import-mappings$/;
const INGEST_EVIDENCE_DRAFT_RE = /^\/api\/spaces\/([^/]+)\/monthly\/[^/]+\/evidence-draft$/;

function matchIngestAllowedSpacePath(method: string, path: string): string | null {
  if (method === "GET") {
    const m = INGEST_SPACE_MAPPING_RE.exec(path);
    return m ? decodeURIComponent(m[1]!) : null;
  }
  if (method === "POST") {
    const m = INGEST_EVIDENCE_DRAFT_RE.exec(path);
    return m ? decodeURIComponent(m[1]!) : null;
  }
  return null;
}

export function registerIdentityRoutes(app: Hono<WebEnv>, { clock, objects }: AppDeps) {
  const identity = (c: WebContext) => new Identity(c.env.DB, clock);
  const spaces = (c: WebContext) => new Spaces(c.env.DB, clock, c.get("session"));
  const tokens = (c: WebContext) => new PersonalAccessTokens(c.env.DB, clock, c.get("session"));

  app.use("/api/*", async (c, next) => {
    c.header("Cache-Control", "no-store");
    await next();
  });
  const apiLimit = (maxSize: number) =>
    bodyLimit({
      maxSize,
      onError: (c) => c.json({ error: "request_too_large" }, 413),
    });
  const defaultLimit = apiLimit(16 * 1024);
  const importLimit = apiLimit(512 * 1024);
  const attachmentLimit = apiLimit(21 * 1024 * 1024);
  const originalLimit = apiLimit(32 * 1024 * 1024);

  app.use("/api/*", (c, next) => {
    const p = c.req.path;
    if (c.req.method === "PUT" && p.endsWith("/original")) {
      return originalLimit(c, next);
    }
    if (
      c.req.method === "POST" &&
      (p === "/api/web/files" || p === "/api/web/files/upload-by-ticket" || p === "/api/files")
    ) {
      return attachmentLimit(c, next);
    }
    const isLargeJson =
      p.startsWith("/api/imports/") ||
      /^\/api\/spaces\/[^/]+\/import-batches(?:\/|$)/.test(p) ||
      /^\/api\/spaces\/[^/]+\/import-mappings(?:\/|$)/.test(p) ||
      /^\/api\/spaces\/[^/]+\/monthly\//.test(p);
    return (isLargeJson ? importLimit : defaultLimit)(c, next);
  });

  registerDayRead(app, clock);

  for (const path of ["/api/web/*", "/api/admin/*", "/api/spaces/*", "/api/tokens/*"]) {
    app.use(path, async (c, next) => {
      verifyRequestOrigin(c);

      if (c.req.header("Authorization")) {
        const ingestSpaceId = matchIngestAllowedSpacePath(c.req.method, c.req.path);
        if (!ingestSpaceId) {
          throw new AuthError(403, "credential_not_allowed");
        }
        const principal = await authenticatePatRequest(c, clock, { requireIngestOnly: true });
        if (principal.boundSpaceId !== ingestSpaceId) {
          throw new AuthError(403, "space_access_required");
        }
        c.set("patPrincipal", principal);
        await next();
        return;
      }

      const writes = !["GET", "HEAD", "OPTIONS"].includes(c.req.method);
      if (writes) verifySameOriginWrite(c);
      const session = readWebSession(c, identity(c));
      if (!session) throw new AuthError(401, "session_required");
      if (writes) verifyCsrf(c, session);
      c.set("session", session);
      await next();
    });
  }

  registerDayGrants(app, clock);

  app.use("/api/admin/*", async (c, next) => {
    if (c.get("session").user.is_admin !== 1) throw new AuthError(403, "admin_required");
    await next();
  });

  app.get("/api/auth/options", (c) => {
    const id = identity(c);
    const initialized = id.initialized();
    return c.json({
      initialized,
      bootstrap_available: !initialized && (bootstrapInviteCode(c.env)?.trim().length ?? 0) >= 32,
      authenticated: Boolean(readWebSession(c, id)),
    });
  });

  for (const action of ["bootstrap", "login"]) {
    app.post("/api/auth/" + action, async (c) => {
      const url = new URL(c.req.url);
      if (url.protocol !== "https:" && !["localhost", "127.0.0.1", "[::1]"].includes(url.hostname)) {
        throw new AuthError(403, "invalid_origin");
      }
      if (c.req.header("Authorization")) throw new AuthError(403, "credential_not_allowed");
      verifySameOriginWrite(c);
      const session = readWebSession(c, identity(c));
      if (session) verifyCsrf(c, session);
      const token = await new LocalAuth(c.env, clock).login(
        await input(c),
        action === "bootstrap",
        readCookie(c, "session"),
      );
      writeCookie(c, "session", token, SESSION_LIFETIME);
      return c.json({ ok: true });
    });
  }

  app.post("/api/web/password", async (c) => {
    const issued = await new LocalAuth(c.env, clock).changePassword(c.get("session"), await input(c));
    writeCookie(c, "session", issued.token, SESSION_LIFETIME);
    return c.json({ ok: true, csrf_token: issued.csrfToken });
  });

  app.post("/api/web/sessions/revoke-all", (c) => {
    identity(c).revokeAllSessions(c.get("session"));
    writeCookie(c, "session", "", 0);
    return c.json({ ok: true });
  });

  app.post("/api/web/totp/:action", async (c) => {
    const action = c.req.param("action");
    const result = await new LocalAuth(c.env, clock).configure(c.get("session"), action, await input(c));
    if (action === "disable") writeCookie(c, "session", "", 0);
    if (result.token) writeCookie(c, "session", result.token, SESSION_LIFETIME);
    return c.json(result.payload);
  });

  const whoAmI = (c: WebContext) => {
    const { user, csrfToken } = c.get("session");
    const available = spaces(c).list();
    return c.json({
      damaged_objects: c.env.OBJECTS?.damagedObjectCount ?? 0,
      totp_enabled: Boolean(
        c.env.DB.get("SELECT 1 FROM local_credentials WHERE user_id = ? AND last_step IS NOT NULL", user.id),
      ),
      user: { id: user.id, display_name: user.display_name, is_admin: user.is_admin === 1 },
      default_space_id:
        available.find((space) => space.id === user.default_space_id)?.id ??
        available.find((space) => space.kind === "personal")?.id ??
        null,
      csrf_token: csrfToken,
      spaces: available,
    });
  };
  app.get("/api/web/me", whoAmI);
  app.get("/api/spaces", (c) => c.json({ spaces: spaces(c).list() }));
  app.post("/api/web/logout", (c) => {
    identity(c).logout(c.get("session"));
    writeCookie(c, "session", "", 0);
    return c.body(null, 204);
  });
  app.post("/api/spaces", async (c) => c.json({ id: spaces(c).createHousehold(await input(c)) }, 201));
  app.put("/api/spaces/:spaceId/default", (c) => {
    spaces(c).setDefault(c.req.param("spaceId"));
    return c.body(null, 204);
  });
  app.patch("/api/spaces/:spaceId", async (c) => {
    spaces(c).updateSettings(c.req.param("spaceId"), await input(c));
    return c.body(null, 204);
  });
  const spaceData = (c: WebContext) => new SpaceData(c.env.DB, clock, c.get("session"), c.req.param("spaceId")!);
  app.post("/api/spaces/:spaceId/export/:format", (c) => {
    const format = c.req.param("format");
    if (format !== "json" && format !== "zip") throw new AuthError(400, "invalid_arguments");
    const body = spaceData(c).export(format);
    c.header("Content-Type", format === "json" ? "application/json; charset=utf-8" : "application/zip");
    c.header("Content-Disposition", `attachment; filename="ledger.${format}"`);
    return c.body(body);
  });
  app.get("/api/spaces/:spaceId/dissolve", (c) => c.json(spaceData(c).preview()));
  app.post("/api/spaces/:spaceId/dissolve", async (c) => {
    spaceData(c).dissolve((await input(c)).confirm_name, objects ?? c.env.OBJECTS);
    return c.body(null, 204);
  });
  app.get("/api/spaces/:spaceId/members", (c) =>
    c.json({ members: spaces(c).members(c.req.param("spaceId")) }),
  );
  app.patch("/api/spaces/:spaceId/members/:userId", async (c) => {
    const { role } = await input(c);
    if (role !== "owner" && role !== "member") throw new AuthError(400, "invalid_space_role");
    spaces(c).editMember(c.req.param("spaceId"), c.req.param("userId"), role, false);
    return c.body(null, 204);
  });
  app.delete("/api/spaces/:spaceId/members/:userId", (c) => {
    spaces(c).editMember(c.req.param("spaceId"), c.req.param("userId"), null, false);
    return c.body(null, 204);
  });
  app.post("/api/spaces/:spaceId/leave", (c) => {
    spaces(c).editMember(c.req.param("spaceId"), c.get("session").user.id, null, true);
    return c.body(null, 204);
  });

  app.get("/api/tokens", (c) => c.json({ tokens: tokens(c).list() }));
  app.post("/api/tokens", async (c) => c.json(tokens(c).create(await input(c)), 201));
  app.delete("/api/tokens/:tokenId", (c) => {
    tokens(c).revoke(c.req.param("tokenId"));
    return c.body(null, 204);
  });

  for (const base of ["/api/admin/invites", "/api/spaces/:spaceId/invites"]) {
    const target = (c: WebContext) => c.req.param("spaceId") ?? null;
    app.get(base, (c) => c.json({ invites: spaces(c).listInvites(target(c)) }));
    app.post(base, async (c) => c.json(spaces(c).issueInvite(target(c), await input(c)), 201));
    app.delete(base + "/:inviteId", (c) => {
      spaces(c).revokeInvite(target(c), c.req.param("inviteId")!);
      return c.body(null, 204);
    });
  }
}
