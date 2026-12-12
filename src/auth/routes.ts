import { registerDayGrants, registerDayRead } from "./reconciliation-day";
import type { Context, Hono } from "hono";
import { bodyLimit } from "hono/body-limit";
import { getCookie, setCookie } from "hono/cookie";
import type { AppDeps, LedgerEnv } from "../env";
import { hashToken, randomToken, secretsMatch, TOKEN_PATTERN } from "./crypto";
import { OAUTH_PROVIDERS } from "./external-oauth";
import type { OAuthProvider } from "./external-oauth";
import { AuthError, Identity, LOGIN_LIFETIME, SESSION_LIFETIME } from "./identity";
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

function cookieName(c: WebContext, kind: "login" | "session"): string {
  const prefix = new URL(c.req.url).protocol === "https:" ? "__Host-" : "";
  return prefix + "ledger_" + kind;
}

function readCookie(c: WebContext, kind: "login" | "session"): string | undefined {
  const value = getCookie(c, cookieName(c, kind));
  return value && TOKEN_PATTERN.test(value) ? value : undefined;
}

export async function readWebSession(c: WebContext, identity: Identity): Promise<WebSession | null> {
  const token = readCookie(c, "session");
  return token ? identity.session(token) : null;
}

function writeCookie(c: WebContext, kind: "login" | "session", value: string, maxAge: number) {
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

function oauthProvider(value: unknown): OAuthProvider {
  if (value !== "github" && value !== "google") throw new AuthError(404, "unknown_oauth_provider");
  return value;
}

function callbackUri(origin: string, provider: OAuthProvider): string {
  return origin + "/oauth/external/" + provider + "/callback";
}

export function registerIdentityRoutes(app: Hono<WebEnv>, { clock, externalOAuth }: AppDeps) {
  const identity = (c: WebContext) => new Identity(c.env.DB, clock);
  const spaces = (c: WebContext) => new Spaces(c.env.DB, clock, c.get("session"));
  const tokens = (c: WebContext) => new PersonalAccessTokens(c.env.DB, clock, c.get("session"));

  app.use("/api/*", async (c, next) => {
    c.header("Cache-Control", "no-store");
    await next();
  });
  app.use("/oauth/external/*", async (c, next) => {
    c.header("Cache-Control", "no-store");
    c.header("Referrer-Policy", "no-referrer");
    await next();
  });
  const apiLimit = (maxSize: number) => bodyLimit({
    maxSize,
    onError: (c) => c.json({ error: "request_too_large" }, 413),
  });
  const defaultLimit = apiLimit(8192);
  const importLimit = apiLimit(512 * 1024);
  app.use("/api/*", (c, next) =>
    (c.req.path.startsWith("/api/imports/") ? importLimit : defaultLimit)(c, next));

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
      bootstrap_available: !initialized && Boolean(c.env.BOOTSTRAP_SECRET),
      providers: OAUTH_PROVIDERS.filter((provider) => externalOAuth.supports(c.env, provider)),
    });
  });

  const start = (bootstrap: boolean) => async (c: WebContext) => {
    if (c.req.header("Authorization")) throw new AuthError(403, "credential_not_allowed");
    verifySameOriginWrite(c);
    const auth = identity(c);
    const sessionToken = readCookie(c, "session");
    const session = sessionToken ? await auth.session(sessionToken) : null;
    if (session) await verifyCsrf(c, session);
    const body = await input(c);
    if (bootstrap) {
      const secret = c.env.BOOTSTRAP_SECRET;
      if (!secret || typeof body.secret !== "string" || !await secretsMatch(secret, body.secret)) {
        throw new AuthError(403, "invalid_bootstrap_secret");
      }
      if (await auth.initialized()) throw new AuthError(409, "bootstrap_closed");
    } else if (!await auth.initialized()) {
      throw new AuthError(403, "bootstrap_required");
    }
    const provider = oauthProvider(body.provider);
    if (!externalOAuth.supports(c.env, provider)) throw new AuthError(403, "oauth_provider_disabled");

    const inviteCode = bootstrap ? null : body.invite_code ?? null;
    if (inviteCode !== null && (typeof inviteCode !== "string" || !TOKEN_PATTERN.test(inviteCode))) {
      throw new AuthError(400, "invalid_invite_code");
    }

    const state = randomToken();
    const binding = randomToken();
    const verifier = randomToken();
    const nonce = provider === "google" ? randomToken() : null;
    const authorization_url = externalOAuth.authorizationUrl(c.env, {
      provider, redirectUri: callbackUri(c.env.PUBLIC_ORIGIN!, provider),
      state, nonce, codeChallenge: await hashToken(verifier),
    });
    await auth.storeLogin({ provider, state, binding, nonce, verifier, bootstrap, inviteCode });
    writeCookie(c, "login", binding, LOGIN_LIFETIME);
    return c.json({ authorization_url });
  };

  app.post("/api/auth/bootstrap", start(true));
  app.post("/api/auth/login", start(false));
  app.get("/oauth/external/:provider/callback", async (c) => {
    if (c.req.raw.method !== "GET") return c.body(null, 405, { Allow: "GET" });
    try {
      verifyRequestOrigin(c);
      const provider = oauthProvider(c.req.param("provider"));
      if (!externalOAuth.supports(c.env, provider)) throw new AuthError(403, "oauth_provider_disabled");
      const state = c.req.query("state");
      const binding = readCookie(c, "login");
      if (!state || !TOKEN_PATTERN.test(state) || !binding) throw new AuthError(400, "invalid_oauth_state");

      const auth = identity(c);
      const pending = await auth.consumeLogin(provider, state, binding);
      if (pending.bootstrap && !c.env.BOOTSTRAP_SECRET) throw new AuthError(403, "bootstrap_disabled");
      const code = c.req.query("code");
      if (!code || code.length > 4096 || c.req.query("error")) throw new AuthError(400, "oauth_login_cancelled");

      const externalIdentity = await externalOAuth.exchange(c.env, {
        provider, code, codeVerifier: pending.pkce_verifier, redirectUri: callbackUri(c.env.PUBLIC_ORIGIN!, provider),
      }).catch(() => { throw new AuthError(502, "oauth_provider_error"); });
      const token = await auth.completeLogin(provider, externalIdentity, pending, readCookie(c, "session"));
      writeCookie(c, "login", "", 0);
      writeCookie(c, "session", token, SESSION_LIFETIME);
      return c.redirect("/", 303);
    } catch (error) {
      if (error instanceof AuthError && c.req.header("Accept")?.includes("text/html")) {
        return c.redirect("/?login_error=" + encodeURIComponent(error.code), 303);
      }
      throw error;
    }
  });

  const whoAmI = async (c: WebContext) => {
    const { user, csrfToken } = c.get("session");
    const available = await spaces(c).list();
    return c.json({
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
