import type { Hono } from "hono";
import { bodyLimit } from "hono/body-limit";
import type { AppDeps } from "../env";
import { randomToken, TOKEN_PATTERN } from "./crypto";
import { AuthError, Identity, type WebSession } from "./identity";
import { oauthScopes, oauthServer } from "./oauth-access";
import { cleanupOAuthCredentials, findOAuthClient, listOAuthClients, OAUTH_GRANTS, registerOAuthClient } from "./oauth-clients";
import { OAuthGrants } from "./oauth-grants";
import { ALL_SCOPES } from "./pat";
import { input, readWebSession, verifyCsrf, verifyRequestOrigin, verifySameOriginWrite, type WebContext, type WebEnv } from "./routes";

function serverFor(c: WebContext) {
  const server = oauthServer(c.env);
  if (!server) throw new AuthError(404, "oauth_unavailable");
  return server;
}

function checkedParameters(params: URLSearchParams): URLSearchParams {
  const keys = new Set<string>();
  for (const [key] of params) {
    if (keys.has(key)) throw new AuthError(400, "invalid_request");
    keys.add(key);
  }
  return params;
}

async function formParameters(c: WebContext) {
  if (c.req.header("Content-Type")?.split(";")[0]?.trim().toLowerCase() !== "application/x-www-form-urlencoded") {
    throw new AuthError(400, "invalid_request");
  }
  return checkedParameters(new URLSearchParams(await c.req.text()));
}

function required(params: URLSearchParams, name: string): string {
  const value = params.get(name);
  if (!value) throw new AuthError(400, "invalid_request");
  return value;
}

function resourceFor(c: WebContext, params: URLSearchParams) {
  const { resource } = serverFor(c);
  if (params.get("resource") !== resource) throw new AuthError(400, "invalid_target");
  return resource;
}

function requestedScope(value: string) {
  const scopes = oauthScopes(value);
  if (!scopes) throw new AuthError(400, "invalid_scope");
  return scopes.join(" ");
}

async function authorizationRequest(c: WebContext) {
  const params = checkedParameters(new URL(c.req.url).searchParams);
  const clientId = required(params, "client_id");
  const redirectUri = required(params, "redirect_uri");
  const client = await findOAuthClient(c.env.DB, clientId);
  if (!client?.redirect_uris.includes(redirectUri) || !client.grant_types.includes("authorization_code")) {
    throw new AuthError(400, "invalid_client_or_redirect_uri");
  }
  if (params.get("response_type") !== "code") throw new AuthError(400, "unsupported_response_type");
  const challenge = required(params, "code_challenge");
  if (params.get("code_challenge_method") !== "S256" || !TOKEN_PATTERN.test(challenge)) {
    throw new AuthError(400, "invalid_request");
  }
  const rawScope = params.get("scope");
  return {
    client, clientId, redirectUri, challenge,
    resource: resourceFor(c, params),
    scope: requestedScope(rawScope === null || rawScope.trim() === "" ? "ledger:read" : rawScope),
    state: params.get("state"),
  };
}

function escapeHtml(value: string): string {
  return value.replace(/[&<>"']/g, (char) => ({
    "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;", "'": "&#39;",
  })[char]!);
}

function consentPage(
  c: WebContext, session: WebSession | null, request: Awaited<ReturnType<typeof authorizationRequest>>,
) {
  const nonce = randomToken();
  c.header("Content-Security-Policy",
    "default-src 'none'; script-src 'nonce-" + nonce + "'; connect-src 'self'; frame-ancestors 'none'; base-uri 'none'; form-action 'none'");
  const content = session ? `
    <p>${escapeHtml(session.user.display_name)}，是否允许 ${escapeHtml(request.client.client_name)} 访问 Ledger？</p>
    <p>权限为 ${escapeHtml(request.scope)}。授权结果将发送至 ${escapeHtml(new URL(request.redirectUri).host)}。</p>
    <button type="button" value="approve">允许</button>
    <button type="button" value="deny">拒绝</button>
    <p id="status" role="status"></p>
    <script nonce="${nonce}">
      for (const button of document.querySelectorAll("button")) {
        button.addEventListener("click", async () => {
          for (const control of document.querySelectorAll("button")) control.disabled = true;
          try {
            const response = await fetch(location.href, {
              method: "POST",
              headers: { "X-CSRF-Token": "${session.csrfToken}", "Accept": "application/json" },
              body: new URLSearchParams({ decision: button.value }),
            });
            if (!response.ok) throw new Error();
            location.assign((await response.json()).redirect_uri);
          } catch {
            document.getElementById("status").textContent = "提交失败，请重试。";
            for (const control of document.querySelectorAll("button")) control.disabled = false;
          }
        });
      }
    </script>` : `<p>请先登录 Ledger，再回到此页继续授权。</p>
    <p><a href="/" target="_blank" rel="noopener noreferrer">打开登录页</a> <a href="">继续授权</a></p>`;
  return c.html(`<!doctype html><html lang="zh-CN"><head><meta charset="utf-8">
    <meta name="viewport" content="width=device-width, initial-scale=1"><title>Ledger 授权</title></head>
    <body><main><h1>Ledger 授权</h1>${content}</main></body></html>`, session ? 200 : 401);
}

export function registerOAuthRoutes(app: Hono<WebEnv>, { clock }: AppDeps) {
  const grants = (c: WebContext) => new OAuthGrants(c.env, clock);
  const sessionFor = (c: WebContext) => readWebSession(c, new Identity(c.env.DB, clock));

  const protectedResource = (c: WebContext) => {
    const { issuer, resource } = serverFor(c);
    return c.json({
      resource, authorization_servers: [issuer], scopes_supported: ALL_SCOPES, bearer_methods_supported: ["header"],
    });
  };
  app.get("/.well-known/oauth-protected-resource", protectedResource);
  app.get("/.well-known/oauth-protected-resource/mcp", protectedResource);
  app.get("/.well-known/oauth-authorization-server", (c) => {
    const { issuer } = serverFor(c);
    return c.json({
      issuer,
      authorization_endpoint: issuer + "/oauth/authorize",
      token_endpoint: issuer + "/oauth/token",
      ...(c.env.OAUTH_DCR_ENABLED === "false" ? {} : { registration_endpoint: issuer + "/oauth/register" }),
      code_challenge_methods_supported: ["S256"],
      scopes_supported: ALL_SCOPES,
      grant_types_supported: OAUTH_GRANTS,
      response_types_supported: ["code"],
      token_endpoint_auth_methods_supported: ["none"],
    });
  });

  const limitedBody = bodyLimit({
    maxSize: 8192,
    onError: (c) => c.json({ error: "request_too_large" }, 413),
  });
  app.use("/oauth/*", async (c, next) => {
    c.header("Cache-Control", "no-store");
    c.header("Referrer-Policy", "no-referrer");
    await next();
  });
  app.get("/oauth/authorize", async (c) => {
    verifyRequestOrigin(c);
    if (c.req.header("Authorization")) throw new AuthError(403, "credential_not_allowed");
    return consentPage(c, await sessionFor(c), await authorizationRequest(c));
  });
  app.post("/oauth/authorize", limitedBody, async (c) => {
    verifySameOriginWrite(c);
    if (c.req.header("Authorization")) throw new AuthError(403, "credential_not_allowed");
    const session = await sessionFor(c);
    if (!session) throw new AuthError(401, "session_required");
    await verifyCsrf(c, session);
    const request = await authorizationRequest(c);
    const decision = (await formParameters(c)).get("decision");
    if (decision !== "approve" && decision !== "deny") throw new AuthError(400, "invalid_request");
    const redirect = new URL(request.redirectUri);
    for (const key of ["code", "error", "state"]) redirect.searchParams.delete(key);
    if (request.state !== null) redirect.searchParams.set("state", request.state);
    if (decision === "approve") {
      redirect.searchParams.set("code", await grants(c).approve(session, request));
    } else {
      redirect.searchParams.set("error", "access_denied");
    }
    return c.req.header("Accept") === "application/json"
      ? c.json({ redirect_uri: redirect.href })
      : c.redirect(redirect.href, 303);
  });

  app.post("/oauth/token", limitedBody, async (c) => {
    c.header("Pragma", "no-cache");
    if (!c.env.JWT_SIGNING_SECRET) return c.json({ error: "temporarily_unavailable" }, 503);
    if (c.req.header("Authorization")) throw new AuthError(400, "invalid_client");
    const params = await formParameters(c);
    if (params.has("client_secret")) throw new AuthError(400, "invalid_client");
    const grant = params.get("grant_type");
    if (grant !== "authorization_code" && grant !== "refresh_token") throw new AuthError(400, "unsupported_grant_type");
    const clientId = required(params, "client_id");
    const resource = resourceFor(c, params);
    const client = await findOAuthClient(c.env.DB, clientId);
    if (!client) throw new AuthError(400, "invalid_client");
    if (!client.grant_types.includes(grant)) throw new AuthError(400, "unauthorized_client");
    const rawScope = params.get("scope");
    const scope = rawScope === null || rawScope.trim() === "" ? null : requestedScope(rawScope);

    if (grant === "authorization_code") {
      const redirectUri = required(params, "redirect_uri");
      if (!client.redirect_uris.includes(redirectUri)) throw new AuthError(400, "invalid_grant");
      return c.json(await grants(c).exchangeCode({
        clientId, resource, scope, redirectUri,
        code: required(params, "code"),
        verifier: required(params, "code_verifier"),
        issueRefresh: client.grant_types.includes("refresh_token"),
      }));
    }
    return c.json(await grants(c).rotateRefresh({ clientId, resource, scope, token: required(params, "refresh_token") }));
  });

  // The fallback bounds per-isolate work. The binding provides rate limiting across requests at the edge.
  const registrations = new Map<string, number>();
  let window = -1;
  app.post("/oauth/register", async (c, next) => {
    serverFor(c);
    if (c.env.OAUTH_DCR_ENABLED === "false") throw new AuthError(404, "registration_disabled");
    const key = c.req.header("CF-Connecting-IP") ?? "unknown";
    if (c.env.OAUTH_DCR_RATE_LIMITER) {
      if (!(await c.env.OAUTH_DCR_RATE_LIMITER.limit({ key })).success) {
        return c.json({ error: "rate_limited" }, 429);
      }
    } else {
      const minute = Math.floor(clock.nowMs() / 60_000);
      if (window !== minute) {
        window = minute;
        registrations.clear();
      }
      const count = registrations.get(key) ?? 0;
      if (count >= 20 || (!count && registrations.size >= 1024)) return c.json({ error: "rate_limited" }, 429);
      registrations.set(key, count + 1);
    }
    await next();
  }, limitedBody, async (c) => {
    const configured = Number(c.env.MAX_DYNAMIC_OAUTH_CLIENTS ?? 100);
    const limit = Number.isSafeInteger(configured) && configured >= 0 ? configured : 100;
    return c.json(await registerOAuthClient(c.env.DB, clock, await input(c), limit), 201);
  });

  app.get("/api/admin/oauth/clients", async (c) => c.json({ clients: await listOAuthClients(c.env.DB) }));
  app.post("/api/admin/oauth/clients", async (c) => c.json(await registerOAuthClient(c.env.DB, clock, await input(c)), 201));
  app.post("/api/admin/oauth/clients/cleanup", async (c) => c.json(await cleanupOAuthCredentials(c.env.DB, clock)));
}
