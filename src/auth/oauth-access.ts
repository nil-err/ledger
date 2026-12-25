import type { LedgerEnv } from "../env";
import type { ClockPort } from "../platform/clock";
import { base64Url, decodeBase64Url } from "./crypto";
import { AuthError } from "./identity";
import { ALL_SCOPES, type LedgerScope, type Principal } from "./pat";

export const ACCESS_TOKEN_SECONDS = 900;
const encoder = new TextEncoder();
const decoder = new TextDecoder();
const header = base64Url(encoder.encode(JSON.stringify({ alg: "HS256", typ: "at+jwt" })));

export function oauthServer(env: LedgerEnv) {
  const issuer = env.PUBLIC_ORIGIN;
  if (!issuer) return null;
  const url = URL.parse(issuer);
  if (!url || url.origin !== issuer || !["https:", "http:"].includes(url.protocol)) return null;
  return { issuer, resource: issuer + "/mcp" };
}

export function oauthScopes(scope: string): LedgerScope[] | null {
  const requested = scope.split(" ");
  const known = ALL_SCOPES.filter((item) => requested.includes(item));
  return known.length === requested.length ? known : null;
}

async function signingKey(secret: string) {
  return crypto.subtle.importKey("raw", encoder.encode(secret), { name: "HMAC", hash: "SHA-256" }, false, ["sign", "verify"]);
}

interface GrantClaims {
  sub: string;
  cid: string;
  scope: string;
  tv: number;
}

interface Claims extends GrantClaims {
  iss: string;
  aud: string;
  jti: string;
  iat: number;
  exp: number;
}

export async function signAccessToken(
  env: LedgerEnv,
  nowMs: number,
  grant: GrantClaims,
): Promise<string> {
  const server = oauthServer(env);
  if (!env.JWT_SIGNING_SECRET || !server) throw new Error("OAuth signing is unconfigured");
  const iat = Math.floor(nowMs / 1000);
  const claims: Claims = {
    ...grant,
    iss: server.issuer,
    aud: server.resource,
    jti: crypto.randomUUID(),
    iat,
    exp: iat + ACCESS_TOKEN_SECONDS,
  };
  const input = header + "." + base64Url(encoder.encode(JSON.stringify(claims)));
  const signature = await crypto.subtle.sign("HMAC", await signingKey(env.JWT_SIGNING_SECRET), encoder.encode(input));
  return input + "." + base64Url(new Uint8Array(signature));
}

async function verifyAccessToken(env: LedgerEnv, clock: ClockPort, token: string): Promise<Claims | null> {
  const server = oauthServer(env);
  if (!env.JWT_SIGNING_SECRET || !server || token.length > 4096) return null;
  const parts = token.split(".");
  const [protectedHeader, payload, signature] = parts;
  if (
    parts.length !== 3 ||
    protectedHeader !== header ||
    !payload ||
    !signature ||
    !/^[\w-]+$/.test(payload) ||
    !/^[\w-]{43}$/.test(signature)
  ) {
    return null;
  }
  let claims: Claims;
  try {
    const bytes = decodeBase64Url(signature);
    if (
      base64Url(bytes) !== signature ||
      !(await crypto.subtle.verify(
        "HMAC",
        await signingKey(env.JWT_SIGNING_SECRET),
        bytes,
        encoder.encode(header + "." + payload),
      ))
    ) {
      return null;
    }
    claims = JSON.parse(decoder.decode(decodeBase64Url(payload)));
  } catch {
    return null;
  }

  const now = Math.floor(clock.nowMs() / 1000);
  if (
    !claims ||
    claims.iss !== server.issuer ||
    claims.aud !== server.resource ||
    typeof claims.sub !== "string" ||
    !claims.sub ||
    typeof claims.cid !== "string" ||
    !claims.cid ||
    typeof claims.jti !== "string" ||
    !claims.jti ||
    !Number.isSafeInteger(claims.tv) ||
    claims.tv < 1 ||
    !Number.isSafeInteger(claims.iat) ||
    claims.iat > now ||
    !Number.isSafeInteger(claims.exp) ||
    claims.exp !== claims.iat + ACCESS_TOKEN_SECONDS ||
    claims.exp <= now ||
    typeof claims.scope !== "string" ||
    !oauthScopes(claims.scope)
  ) {
    return null;
  }
  return claims;
}

export async function authenticateOAuthAccess(
  env: LedgerEnv,
  clock: ClockPort,
  token: string,
  resource: string,
): Promise<{ principal: Principal; assertCredential(): void } | null> {
  if (resource !== oauthServer(env)?.resource) return null;
  const claims = await verifyAccessToken(env, clock, token);
  if (!claims) return null;

  const user = env.DB.get<{ display_name: string; default_space_id: string | null }>(
    "SELECT display_name, default_space_id FROM users WHERE id = ? AND token_version = ?",
    claims.sub,
    claims.tv,
  );
  if (!user) return null;

  return {
    principal: {
      userId: claims.sub,
      displayName: user.display_name,
      defaultSpaceId: user.default_space_id,
      credentialNamespace: "mcp_oauth",
      credentialId: claims.jti,
      scopes: oauthScopes(claims.scope)!,
      boundSpaceId: null,
    },
    assertCredential: () => {
      const stillValid =
        Math.floor(clock.nowMs() / 1000) < claims.exp &&
        Boolean(
          env.DB.get(
            "SELECT 1 FROM users WHERE id = ? AND token_version = ?",
            claims.sub,
            claims.tv,
          ),
        );
      if (!stillValid) throw new AuthError(401, "invalid_token");
    },
  };
}
