import { AuthError, Identity, MOBILE_TOKEN_PREFIX } from "./identity";
import { authenticateOAuthAccess, oauthServer } from "./oauth-access";
import {
  authenticatePat,
  DRAFT_SCOPE,
  INGEST_SCOPE,
  touchPatLastUsed,
  type LedgerScope,
  type Principal,
} from "./pat";
import { readWebSession, type WebContext } from "./routes";
import type { ClockPort } from "../platform/clock";

export function parseBearerHeader(header: string | undefined): { present: boolean; token: string | null } {
  if (header === undefined) return { present: false, token: null };
  const match = /^Bearer\s+(\S+)$/i.exec(header.trim());
  return { present: true, token: match?.[1] ?? null };
}

export async function authenticatePatRequest(
  c: WebContext,
  clock: ClockPort,
  options: { allowDraft?: boolean; allowIngest?: boolean; requireIngestOnly?: boolean } = {},
): Promise<Principal> {
  c.header("Cache-Control", "no-store");
  c.header("Referrer-Policy", "no-referrer");

  const bearer = parseBearerHeader(c.req.header("Authorization"));
  if (!bearer.present) {
    const session = readWebSession(c, new Identity(c.env.DB, clock));
    if (session) {
      throw new AuthError(403, "credential_not_allowed");
    }
    throw new AuthError(401, "unauthorized");
  }

  if (!bearer.token) {
    throw new AuthError(401, "invalid_token");
  }
  // Native interactive tokens are never machine credentials: refuse instead of `invalid_token` retries.
  if (bearer.token.startsWith(MOBILE_TOKEN_PREFIX)) {
    throw new AuthError(403, "credential_not_allowed");
  }

  const pat = authenticatePat(c.env.DB, clock, bearer.token);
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

  const isDraft = pat.principal.scopes.includes(DRAFT_SCOPE);
  const isIngest = pat.principal.scopes.includes(INGEST_SCOPE);

  if (options.requireIngestOnly) {
    if (!isIngest) throw new AuthError(403, "insufficient_scope");
  } else {
    const requiredScope: LedgerScope =
      c.req.method === "GET" || c.req.method === "HEAD" ? "ledger:read" : "ledger:write";
    const allowedByLedger = pat.principal.scopes.includes(requiredScope);
    const allowedByDraft = Boolean(options.allowDraft && isDraft);
    const allowedByIngest = Boolean(options.allowIngest && isIngest);
    if (!allowedByLedger && !allowedByDraft && !allowedByIngest) {
      throw new AuthError(403, "insufficient_scope");
    }
  }

  if (pat.shouldTouchLastUsed) {
    try {
      touchPatLastUsed(c.env.DB, pat.principal.credentialId, clock.nowIso());
    } catch {}
  }

  return pat.principal;
}

export function patOnlyMiddleware(
  clock: ClockPort,
  options: { allowDraft?: boolean; allowIngest?: boolean } | boolean = {},
) {
  const opts = typeof options === "boolean" ? { allowDraft: options, allowIngest: options } : options;
  return async (c: WebContext, next: () => Promise<void>) => {
    const principal = await authenticatePatRequest(c, clock, opts);
    c.set("patPrincipal", principal);
    await next();
  };
}
