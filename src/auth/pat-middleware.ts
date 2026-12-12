import { AuthError, Identity } from "./identity";
import { authenticateOAuthAccess, oauthServer } from "./oauth-access";
import { authenticatePat, DRAFT_SCOPE, touchPatLastUsed, type LedgerScope } from "./pat";
import { readWebSession, type WebContext } from "./routes";
import type { ClockPort } from "../platform/clock";

function parseBearerHeader(header: string | undefined): { present: boolean; token: string | null } {
  if (header === undefined) return { present: false, token: null };
  const match = /^Bearer\s+(\S+)$/i.exec(header.trim());
  return { present: true, token: match?.[1] ?? null };
}

async function recordPatLastUsed(
  c: WebContext,
  db: D1Database,
  patId: string,
  nowIso: string,
): Promise<void> {
  const update = touchPatLastUsed(db, patId, nowIso).catch(() => {});
  try {
    c.executionCtx.waitUntil(update);
  } catch {
    await update;
  }
}

export function patOnlyMiddleware(clock: ClockPort, allowDraft = false) {
  return async (c: WebContext, next: () => Promise<void>) => {
    c.header("Cache-Control", "no-store");
    c.header("Referrer-Policy", "no-referrer");

    const bearer = parseBearerHeader(c.req.header("Authorization"));
    if (!bearer.present) {
      const session = await readWebSession(c, new Identity(c.env.DB, clock));
      if (session) {
        throw new AuthError(403, "credential_not_allowed");
      }
      throw new AuthError(401, "unauthorized");
    }

    if (!bearer.token) {
      throw new AuthError(401, "invalid_token");
    }

    const pat = await authenticatePat(c.env.DB, clock, bearer.token);
    if (!pat) {
      const mcpResource = oauthServer(c.env)?.resource;
      const oauthAuth = mcpResource
        ? await authenticateOAuthAccess(c.env, clock, bearer.token, mcpResource)
        : null;
      if (oauthAuth) {
        throw new AuthError(403, "credential_not_allowed");
      }
      throw new AuthError(401, "invalid_token");
    }

    const requiredScope: LedgerScope =
      c.req.method === "GET" || c.req.method === "HEAD" ? "ledger:read" : "ledger:write";
    if (!pat.principal.scopes.includes(requiredScope) && !(allowDraft && pat.principal.scopes.includes(DRAFT_SCOPE))) {
      throw new AuthError(403, "insufficient_scope");
    }

    if (pat.shouldTouchLastUsed) {
      await recordPatLastUsed(c, c.env.DB, pat.principal.credentialId, clock.nowIso());
    }

    c.set("patPrincipal", pat.principal);
    await next();
  };
}
