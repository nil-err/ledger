import { registerDayGrants, registerDayRead } from "./reconciliation-day";
import type { Context, Hono } from "hono";
import { bodyLimit } from "hono/body-limit";
import { getCookie, setCookie } from "hono/cookie";
import type { AppDeps, LedgerEnv } from "../env";
import { hashTokenSync, secretsMatchSync, TOKEN_PATTERN } from "./crypto";
import { audited, recordSecurityEvent, requireRecentReauth, sessionActor } from "./audit";
import { bootstrapInviteCode, LocalAuth } from "./local";
import {
  AuthError,
  Identity,
  MOBILE_TOKEN_PREFIX,
  REAUTH_WINDOW_SECONDS,
  WEB_ABSOLUTE_LIFETIME,
} from "./identity";
import type { IssuedMobileSession, WebSession } from "./identity";
import { PersonalAccessTokens, type Principal } from "./pat";
import { authenticatePatRequest, parseBearerHeader } from "./pat-middleware";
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

/**
 * Layer 2 native Bearer guard: rejects browser cross-site signals (`Origin` / `Sec-Fetch-Site`).
 * Native requests never read Cookies and never rely on (empty) CSRF fields.
 */
export function verifyNativeRequest(c: WebContext) {
  const origin = c.req.header("Origin");
  if (origin !== undefined && origin !== c.env.PUBLIC_ORIGIN) throw new AuthError(403, "invalid_origin");
  const site = c.req.header("Sec-Fetch-Site");
  if (site !== undefined && site !== "same-origin") throw new AuthError(403, "invalid_fetch_site");
}

/**
 * Called only after the Bearer itself was validated: an invalid Bearer is always `401` (never
 * rescued by a Cookie), while a valid native Bearer mixed with a Web session Cookie is refused.
 */
export function rejectMixedCookie(c: WebContext) {
  if (getCookie(c, cookieName(c, "session")) !== undefined) throw new AuthError(403, "credential_not_allowed");
}

const MOBILE_SPACE_RESOURCE_RE =
  /^\/api\/spaces\/[^/]+\/(?:summary|ledger|purchases|incomes|transfers|refunds|accounts|categories|beneficiaries|review-queue|fixed-assets|consumables|reimbursements|monthly|import-mappings|import-batches|order-items)(?:\/.*)?$/;

/**
 * Default-deny route matrix for `ldg_app_` on the shared `/api/{web,admin,spaces,tokens}` surface.
 * Allows the personal high-frequency loop (incl. human-confirmed import `commit`/`rollback`);
 * denies `/api/admin/*`, `/api/tokens*`, dissolve, export, invites, member writes, day grants,
 * space settings and every account-security route under `/api/web/*`.
 */
export function isMobileAllowedPath(method: string, path: string): boolean {
  if (path === "/api/web/me") return method === "GET";
  if (path === "/api/web/files" || path.startsWith("/api/web/files/")) return !/-ticket$/.test(path);
  if (path === "/api/spaces") return method === "GET";
  if (/^\/api\/spaces\/[^/]+\/default$/.test(path)) return method === "PUT";
  if (/^\/api\/spaces\/[^/]+\/members$/.test(path)) return method === "GET";
  return MOBILE_SPACE_RESOURCE_RE.test(path);
}

/** Resolves a `ldg_app_` Bearer to its live mobile session or fails with `401 session_expired`. */
export function authenticateMobileToken(identity: Identity, token: string): WebSession {
  const session = identity.mobileSession(token);
  if (!session) {
    throw new AuthError(401, "session_expired", { reason: identity.mobileFailureReason(token) });
  }
  return session;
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
  const userAgent = (c: WebContext) => c.req.header("User-Agent") ?? null;
  const reauthGate = (c: WebContext, event: string, targetType?: string, targetId?: string) =>
    requireRecentReauth(c.env.DB, clock, c.get("session"), event, {
      userAgent: userAgent(c),
      targetType: targetType ?? null,
      targetId: targetId ?? null,
    });
  const recoveryUsedEvent = (c: WebContext, userId: string, sessionId: string | null, kind: "web" | "mobile" = "web") =>
    recordSecurityEvent(c.env.DB, clock, {
      actorKind: kind,
      actorId: userId,
      sessionId,
      event: "totp_recovery_used",
      outcome: "ok",
      userAgent: userAgent(c),
    });
  const mePayload = (c: WebContext, session: WebSession) => {
    const { user, csrfToken } = session;
    const available = new Spaces(c.env.DB, clock, session).list();
    const local = new LocalAuth(c.env, clock);
    return {
      damaged_objects: c.env.OBJECTS?.damagedObjectCount ?? 0,
      totp_enabled: local.totpEnabled(user.id),
      remaining_recovery_codes: local.remainingRecoveryCodes(user.id),
      reauth_expires_at: identity(c).currentReauthExpiresAt(session),
      user: { id: user.id, display_name: user.display_name, is_admin: user.is_admin === 1 },
      default_space_id:
        available.find((space) => space.id === user.default_space_id)?.id ??
        available.find((space) => space.kind === "personal")?.id ??
        null,
      ...(session.kind === "web" ? { csrf_token: csrfToken } : {}),
      session: {
        id: session.id,
        session_kind: session.kind,
        platform: session.platform,
        device_label: session.deviceLabel,
        expires_at: session.expiresAt,
        absolute_expires_at: session.absoluteExpiresAt,
      },
      spaces: available,
    };
  };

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
        const bearer = parseBearerHeader(c.req.header("Authorization"));
        // Branch A: native interactive session (`ldg_app_`), prefix-routed, never falls back to Cookies.
        if (bearer.token?.startsWith(MOBILE_TOKEN_PREFIX)) {
          verifyNativeRequest(c);
          if (!isMobileAllowedPath(c.req.method, c.req.path)) {
            recordSecurityEvent(c.env.DB, clock, {
              actorKind: "mobile",
              event: "credential_not_allowed",
              targetType: "route",
              targetId: `${c.req.method} ${c.req.path}`,
              outcome: "denied",
              errorCode: "web_session_required",
              userAgent: c.req.header("User-Agent") ?? null,
            });
            throw new AuthError(403, "web_session_required");
          }
          c.set("session", authenticateMobileToken(identity(c), bearer.token));
          rejectMixedCookie(c);
          await next();
          return;
        }
        // Branch B: space-bound `imports:ingest` PAT (2 endpoints only).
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
      const body = await input(c);
      const result = await audited(
        c.env.DB,
        clock,
        { actorKind: "anonymous", event: action, userAgent: userAgent(c) },
        () => new LocalAuth(c.env, clock).login(body, action === "bootstrap", readCookie(c, "session"), {
          userAgent: c.req.header("User-Agent"),
        }),
        (login) => ({ actorId: login.userId }),
      );
      if (result.recoveryCodeUsed) recoveryUsedEvent(c, result.userId, null);
      writeCookie(c, "session", result.token, WEB_ABSOLUTE_LIFETIME);
      return c.json({
        ok: true,
        ...(result.recoveryCodeUsed
          ? {
              recovery_code_used: true,
              remaining_recovery_codes: new LocalAuth(c.env, clock).remainingRecoveryCodes(result.userId),
              ...(result.totpDisabledByRecovery ? { totp_disabled_by_recovery: true } : {}),
            }
          : {}),
      });
    });
  }

  // --- 10-minute Reauth window (Web Cookie + CSRF, or native `ldg_app_` Bearer) ---
  app.post("/api/auth/reauth", async (c) => {
    c.header("Referrer-Policy", "no-referrer");
    verifyRequestOrigin(c);
    let session: WebSession | null;
    if (c.req.header("Authorization") !== undefined) {
      const bearer = parseBearerHeader(c.req.header("Authorization"));
      if (!bearer.token?.startsWith(MOBILE_TOKEN_PREFIX)) throw new AuthError(403, "credential_not_allowed");
      verifyNativeRequest(c);
      session = authenticateMobileToken(identity(c), bearer.token);
      rejectMixedCookie(c);
    } else {
      verifySameOriginWrite(c);
      session = readWebSession(c, identity(c));
      if (!session) throw new AuthError(401, "session_required");
      verifyCsrf(c, session);
    }
    const current = session;
    const body = await input(c);
    const result = await audited(
      c.env.DB,
      clock,
      { ...sessionActor(current), event: "reauth", userAgent: userAgent(c) },
      () => new LocalAuth(c.env, clock).reauth(current, body),
    );
    return c.json({
      reauthed: true,
      reauth_expires_at: result.reauthExpiresAt,
      reauth_window_seconds: REAUTH_WINDOW_SECONDS,
    });
  });

  app.post("/api/web/password", async (c) => {
    const session = c.get("session");
    reauthGate(c, "password_change");
    const body = await input(c);
    const issued = await audited(
      c.env.DB,
      clock,
      { ...sessionActor(session), event: "password_change", userAgent: userAgent(c) },
      () => new LocalAuth(c.env, clock).changePassword(session, body),
    );
    writeCookie(c, "session", issued.token, WEB_ABSOLUTE_LIFETIME);
    return c.json({ ok: true, csrf_token: issued.csrfToken });
  });

  app.post("/api/web/sessions/revoke-all", async (c) => {
    const session = c.get("session");
    reauthGate(c, "session_revoke_all");
    await audited(
      c.env.DB,
      clock,
      { ...sessionActor(session), event: "session_revoke_all", targetType: "user", targetId: session.user.id, userAgent: userAgent(c) },
      () => identity(c).revokeAllSessions(session),
    );
    writeCookie(c, "session", "", 0);
    return c.json({ ok: true });
  });

  app.get("/api/web/sessions", (c) => c.json({ sessions: identity(c).listSessions(c.get("session")) }));

  app.delete("/api/web/sessions/:sessionId", async (c) => {
    const session = c.get("session");
    const targetId = c.req.param("sessionId");
    if (targetId === session.id) {
      identity(c).logout(session);
      recordSecurityEvent(c.env.DB, clock, { ...sessionActor(session), event: "logout", targetType: "session", targetId, outcome: "ok", userAgent: userAgent(c) });
      writeCookie(c, "session", "", 0);
      return c.body(null, 204);
    }
    reauthGate(c, "session_revoke", "session", targetId);
    await audited(
      c.env.DB,
      clock,
      { ...sessionActor(session), event: "session_revoke", targetType: "session", targetId, userAgent: userAgent(c) },
      () => identity(c).revokeSession(session, targetId),
    );
    return c.body(null, 204);
  });

  const TOTP_EVENTS: Record<string, string> = {
    start: "totp_enroll_start",
    confirm: "totp_enable",
    disable: "totp_disable",
    "recovery-codes": "totp_recovery_reset",
  };
  app.post("/api/web/totp/:action", async (c) => {
    const session = c.get("session");
    const action = c.req.param("action");
    const event = TOTP_EVENTS[action] ?? "totp_config";
    // `confirm` is bound to the pending enrollment opened by a re-authenticated `start` on this session.
    if (action !== "confirm") reauthGate(c, event);
    const body = await input(c);
    const result = await audited(
      c.env.DB,
      clock,
      { ...sessionActor(session), event, userAgent: userAgent(c) },
      () => new LocalAuth(c.env, clock).configure(session, action, body),
    );
    if (result.payload.recovery_code_used === true) recoveryUsedEvent(c, session.user.id, session.id);
    if (action === "disable") writeCookie(c, "session", "", 0);
    if (result.token) writeCookie(c, "session", result.token, WEB_ABSOLUTE_LIFETIME);
    return c.json(result.payload);
  });

  const whoAmI = (c: WebContext) => c.json(mePayload(c, c.get("session")));
  app.get("/api/web/me", whoAmI);
  app.get("/api/spaces", (c) => c.json({ spaces: spaces(c).list() }));
  app.post("/api/web/logout", (c) => {
    const session = c.get("session");
    identity(c).logout(session);
    recordSecurityEvent(c.env.DB, clock, { ...sessionActor(session), event: "logout", outcome: "ok", userAgent: userAgent(c) });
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
  app.post("/api/spaces/:spaceId/export/:format", async (c) => {
    reauthGate(c, "space_export", "space", c.req.param("spaceId"));
    const format = c.req.param("format");
    if (format !== "json" && format !== "zip") throw new AuthError(400, "invalid_arguments");
    const body = await audited(
      c.env.DB,
      clock,
      { ...sessionActor(c.get("session")), event: "space_export", targetType: "space", targetId: c.req.param("spaceId"), userAgent: userAgent(c) },
      () => spaceData(c).export(format),
    );
    c.header("Content-Type", format === "json" ? "application/json; charset=utf-8" : "application/zip");
    c.header("Content-Disposition", `attachment; filename="ledger.${format}"`);
    return c.body(body);
  });
  app.get("/api/spaces/:spaceId/dissolve", (c) => c.json(spaceData(c).preview()));
  app.post("/api/spaces/:spaceId/dissolve", async (c) => {
    reauthGate(c, "space_dissolve", "space", c.req.param("spaceId"));
    const body = await input(c);
    await audited(
      c.env.DB,
      clock,
      { ...sessionActor(c.get("session")), event: "space_dissolve", targetType: "space", targetId: c.req.param("spaceId"), userAgent: userAgent(c) },
      () => spaceData(c).dissolve(body.confirm_name, objects ?? c.env.OBJECTS),
    );
    return c.body(null, 204);
  });
  app.get("/api/spaces/:spaceId/members", (c) =>
    c.json({ members: spaces(c).members(c.req.param("spaceId")) }),
  );
  const memberAudit = (c: WebContext) => ({
    ...sessionActor(c.get("session")),
    event: "member_change",
    targetType: "space_member",
    targetId: `${c.req.param("spaceId")}:${c.req.param("userId")}`,
    userAgent: userAgent(c),
  });
  app.patch("/api/spaces/:spaceId/members/:userId", async (c) => {
    reauthGate(c, "member_change", "space_member", c.req.param("userId"));
    const { role } = await input(c);
    if (role !== "owner" && role !== "member") throw new AuthError(400, "invalid_space_role");
    await audited(c.env.DB, clock, memberAudit(c), () =>
      spaces(c).editMember(c.req.param("spaceId"), c.req.param("userId"), role, false),
    );
    return c.body(null, 204);
  });
  app.delete("/api/spaces/:spaceId/members/:userId", async (c) => {
    reauthGate(c, "member_change", "space_member", c.req.param("userId"));
    await audited(c.env.DB, clock, memberAudit(c), () =>
      spaces(c).editMember(c.req.param("spaceId"), c.req.param("userId"), null, false),
    );
    return c.body(null, 204);
  });
  app.post("/api/spaces/:spaceId/leave", (c) => {
    spaces(c).editMember(c.req.param("spaceId"), c.get("session").user.id, null, true);
    return c.body(null, 204);
  });

  app.get("/api/tokens", (c) => c.json({ tokens: tokens(c).list() }));
  app.post("/api/tokens", async (c) => {
    reauthGate(c, "token_create", "pat");
    const body = await input(c);
    const created = await audited(
      c.env.DB,
      clock,
      { ...sessionActor(c.get("session")), event: "token_create", targetType: "pat", userAgent: userAgent(c) },
      () => tokens(c).create(body),
      (pat) => ({ targetId: pat.id }),
    );
    return c.json(created, 201);
  });
  app.delete("/api/tokens/:tokenId", async (c) => {
    reauthGate(c, "token_revoke", "pat", c.req.param("tokenId"));
    await audited(
      c.env.DB,
      clock,
      { ...sessionActor(c.get("session")), event: "token_revoke", targetType: "pat", targetId: c.req.param("tokenId"), userAgent: userAgent(c) },
      () => tokens(c).revoke(c.req.param("tokenId")),
    );
    return c.body(null, 204);
  });

  for (const base of ["/api/admin/invites", "/api/spaces/:spaceId/invites"]) {
    const admin = base === "/api/admin/invites";
    const target = (c: WebContext) => c.req.param("spaceId") ?? null;
    app.get(base, (c) => c.json({ invites: spaces(c).listInvites(target(c)) }));
    app.post(base, async (c) => {
      if (admin) reauthGate(c, "invite_create", "invite");
      const body = await input(c);
      const issued = admin
        ? await audited(
            c.env.DB,
            clock,
            { ...sessionActor(c.get("session")), event: "invite_create", targetType: "invite", userAgent: userAgent(c) },
            () => spaces(c).issueInvite(null, body),
            (invite) => ({ targetId: (invite as { id?: string }).id ?? null }),
          )
        : spaces(c).issueInvite(target(c), body);
      return c.json(issued, 201);
    });
    app.delete(base + "/:inviteId", async (c) => {
      if (admin) {
        reauthGate(c, "invite_revoke", "invite", c.req.param("inviteId"));
        await audited(
          c.env.DB,
          clock,
          { ...sessionActor(c.get("session")), event: "invite_revoke", targetType: "invite", targetId: c.req.param("inviteId"), userAgent: userAgent(c) },
          () => spaces(c).revokeInvite(null, c.req.param("inviteId")!),
        );
      } else {
        spaces(c).revokeInvite(target(c), c.req.param("inviteId")!);
      }
      return c.body(null, 204);
    });
  }

  registerMobileAuthRoutes(app, clock, { mePayload, userAgent, recoveryUsedEvent });
}

interface MobileRouteHelpers {
  mePayload: (c: WebContext, session: WebSession) => Record<string, unknown>;
  userAgent: (c: WebContext) => string | null;
  recoveryUsedEvent: (c: WebContext, userId: string, sessionId: string | null, kind?: "web" | "mobile") => void;
}

function mobileSessionPayload(issued: IssuedMobileSession) {
  return {
    token: issued.token,
    session_id: issued.sessionId,
    session_kind: "mobile" as const,
    platform: issued.platform,
    device_label: issued.deviceLabel,
    expires_at: issued.expiresAt,
    absolute_expires_at: issued.absoluteExpiresAt,
  };
}

/**
 * Layer 2 native Apple session endpoints (`/api/mobile/auth/*`): Bearer `ldg_app_` only,
 * never `Set-Cookie`, `Cache-Control: no-store` + `Referrer-Policy: no-referrer`.
 */
function registerMobileAuthRoutes(app: Hono<WebEnv>, clock: AppDeps["clock"], helpers: MobileRouteHelpers) {
  const { mePayload, userAgent, recoveryUsedEvent } = helpers;
  const identity = (c: WebContext) => new Identity(c.env.DB, clock);

  app.use("/api/mobile/*", async (c, next) => {
    c.header("Cache-Control", "no-store");
    c.header("Referrer-Policy", "no-referrer");
    verifyRequestOrigin(c);
    await next();
  });

  const requireMobile = (c: WebContext): { session: WebSession; token: string } => {
    verifyNativeRequest(c);
    const bearer = parseBearerHeader(c.req.header("Authorization"));
    if (!bearer.present) throw new AuthError(401, "session_required");
    if (!bearer.token?.startsWith(MOBILE_TOKEN_PREFIX)) throw new AuthError(403, "credential_not_allowed");
    const session = authenticateMobileToken(identity(c), bearer.token);
    rejectMixedCookie(c);
    return { session, token: bearer.token };
  };
  const reauthGate = (c: WebContext, session: WebSession, event: string, targetId?: string) =>
    requireRecentReauth(c.env.DB, clock, session, event, {
      userAgent: userAgent(c),
      targetType: targetId ? "session" : "user",
      targetId: targetId ?? session.user.id,
    });

  app.post("/api/mobile/auth/login", async (c) => {
    const url = new URL(c.req.url);
    if (url.protocol !== "https:" && !["localhost", "127.0.0.1", "[::1]"].includes(url.hostname)) {
      throw new AuthError(403, "invalid_origin");
    }
    if (c.req.header("Authorization") !== undefined) throw new AuthError(403, "credential_not_allowed");
    verifyNativeRequest(c);
    rejectMixedCookie(c);
    const body = await input(c);
    const local = new LocalAuth(c.env, clock);
    const result = await audited(
      c.env.DB,
      clock,
      { actorKind: "anonymous", event: "login", targetType: "mobile_session", userAgent: userAgent(c) },
      () => local.mobileLogin(body),
      (login) => ({ actorId: login.userId, sessionId: login.session.sessionId, targetId: login.session.sessionId }),
    );
    if (result.recoveryCodeUsed) recoveryUsedEvent(c, result.userId, result.session.sessionId, "mobile");
    const session = identity(c).mobileSession(result.session.token);
    if (!session) throw new AuthError(401, "invalid_credentials");
    const me = mePayload(c, session);
    return c.json({
      ...mobileSessionPayload(result.session),
      totp_enabled: me.totp_enabled,
      recovery_code_used: result.recoveryCodeUsed,
      remaining_recovery_codes: me.remaining_recovery_codes,
      ...(result.totpDisabledByRecovery ? { totp_disabled_by_recovery: true } : {}),
      reauth_expires_at: null,
      user: me.user,
      default_space_id: me.default_space_id,
      spaces: me.spaces,
    });
  });

  app.post("/api/mobile/auth/refresh", async (c) => {
    const { session } = requireMobile(c);
    const issued = await audited(
      c.env.DB,
      clock,
      { ...sessionActor(session), event: "session_refresh", targetType: "session", targetId: session.id, userAgent: userAgent(c) },
      () => identity(c).refreshMobile(session),
    );
    return c.json(mobileSessionPayload(issued));
  });

  // Idempotent, no Reauth: an expired or revoked well-formed token still returns 204.
  app.post("/api/mobile/auth/logout", (c) => {
    verifyNativeRequest(c);
    const bearer = parseBearerHeader(c.req.header("Authorization"));
    if (!bearer.present) throw new AuthError(401, "session_required");
    if (!bearer.token?.startsWith(MOBILE_TOKEN_PREFIX)) throw new AuthError(403, "credential_not_allowed");
    const userId = identity(c).revokeMobileToken(bearer.token);
    if (userId) {
      recordSecurityEvent(c.env.DB, clock, { actorKind: "mobile", actorId: userId, event: "logout", outcome: "ok", userAgent: userAgent(c) });
    }
    return c.body(null, 204);
  });

  app.get("/api/mobile/auth/me", (c) => c.json(mePayload(c, requireMobile(c).session)));

  app.get("/api/mobile/auth/sessions", (c) => {
    const { session } = requireMobile(c);
    return c.json({ sessions: identity(c).listSessions(session) });
  });

  app.delete("/api/mobile/auth/sessions/:sessionId", async (c) => {
    const { session } = requireMobile(c);
    const targetId = c.req.param("sessionId");
    if (targetId === session.id) {
      identity(c).logout(session);
      recordSecurityEvent(c.env.DB, clock, { ...sessionActor(session), event: "logout", targetType: "session", targetId, outcome: "ok", userAgent: userAgent(c) });
      return c.body(null, 204);
    }
    reauthGate(c, session, "session_revoke", targetId);
    await audited(
      c.env.DB,
      clock,
      { ...sessionActor(session), event: "session_revoke", targetType: "session", targetId, userAgent: userAgent(c) },
      () => identity(c).revokeSession(session, targetId, { mobileOnly: true }),
    );
    return c.body(null, 204);
  });

  app.post("/api/mobile/auth/revoke-all", async (c) => {
    const { session } = requireMobile(c);
    reauthGate(c, session, "session_revoke_all");
    await audited(
      c.env.DB,
      clock,
      { ...sessionActor(session), event: "session_revoke_all", targetType: "user", targetId: session.user.id, userAgent: userAgent(c) },
      () => identity(c).revokeAllSessions(session),
    );
    return c.json({ ok: true });
  });
}
