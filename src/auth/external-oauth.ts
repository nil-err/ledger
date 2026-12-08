import type { LedgerEnv } from "../env";
import type { ClockPort } from "../platform/clock";
import { decodeBase64Url } from "./crypto";

export type OAuthProvider = "github" | "google";
export const OAUTH_PROVIDERS = ["github", "google"] as const;

interface AuthorizationRequest {
  provider: OAuthProvider;
  redirectUri: string;
  state: string;
  codeChallenge: string;
  nonce: string | null;
}

interface ExchangeRequest {
  provider: OAuthProvider;
  redirectUri: string;
  code: string;
  codeVerifier: string;
}

export interface ExternalIdentity {
  subject: string;
  displayName: string;
  // Google returns the nonce from its validated ID token.
  nonce: string | null;
}

export interface ExternalOAuthPort {
  supports(env: LedgerEnv, provider: OAuthProvider): boolean;
  authorizationUrl(env: LedgerEnv, request: AuthorizationRequest): string;
  exchange(env: LedgerEnv, request: ExchangeRequest): Promise<ExternalIdentity>;
}

const ENDPOINTS = {
  github: {
    authorize: "https://github.com/login/oauth/authorize",
    token: "https://github.com/login/oauth/access_token",
  },
  google: {
    authorize: "https://accounts.google.com/o/oauth2/v2/auth",
    token: "https://oauth2.googleapis.com/token",
  },
} as const;

function credentials(env: LedgerEnv, provider: OAuthProvider) {
  const [enabled, clientId, clientSecret] = provider === "github"
    ? [env.OAUTH_GITHUB_ENABLED, env.GITHUB_OAUTH_CLIENT_ID, env.GITHUB_OAUTH_CLIENT_SECRET]
    : [env.OAUTH_GOOGLE_ENABLED, env.GOOGLE_OAUTH_CLIENT_ID, env.GOOGLE_OAUTH_CLIENT_SECRET];
  if (enabled !== "true" || !clientId || !clientSecret) return null;
  return { clientId, clientSecret };
}

async function providerJson(url: string, options: RequestInit = {}): Promise<Record<string, unknown>> {
  const response = await fetch(url, { ...options, redirect: "manual", signal: AbortSignal.timeout(10_000) });
  if (!response.ok) throw new Error("OAuth provider rejected the request");
  return response.json();
}

async function googleIdentity(token: string, clientId: string, nowMs: number): Promise<ExternalIdentity> {
  const [header, payload, signature, extra] = token.split(".");
  if (!header || !payload || !signature || extra !== undefined) throw new Error("Invalid Google ID token");

  const decoder = new TextDecoder();
  const { alg, kid } = JSON.parse(decoder.decode(decodeBase64Url(header)));
  const claims = JSON.parse(decoder.decode(decodeBase64Url(payload)));
  if (alg !== "RS256" || typeof kid !== "string"
      || !["https://accounts.google.com", "accounts.google.com"].includes(claims.iss)
      || claims.aud !== clientId || (claims.azp !== undefined && claims.azp !== clientId)
      || !Number.isSafeInteger(claims.exp) || claims.exp * 1000 <= nowMs
      || typeof claims.sub !== "string" || !claims.sub
      || typeof claims.nonce !== "string") {
    throw new Error("Invalid Google ID token claims");
  }

  const { keys } = await providerJson("https://www.googleapis.com/oauth2/v3/certs") as {
    keys: (JsonWebKey & { kid: string; use: string })[];
  };
  const jwk = keys.find((key) => key.kid === kid && key.kty === "RSA" && key.use === "sig");
  if (!jwk) throw new Error("Unknown Google signing key");
  const algorithm = "RSASSA-PKCS1-v1_5";
  const key = await crypto.subtle.importKey("jwk", jwk, { name: algorithm, hash: "SHA-256" }, false, ["verify"]);
  if (!await crypto.subtle.verify(algorithm, key, decodeBase64Url(signature),
    new TextEncoder().encode(header + "." + payload))) {
    throw new Error("Invalid Google ID token signature");
  }

  return {
    subject: claims.sub,
    displayName: typeof claims.name === "string" ? claims.name : "Google 用户",
    nonce: claims.nonce,
  };
}

export class ProviderOAuth implements ExternalOAuthPort {
  constructor(private readonly clock: ClockPort) {}

  supports(env: LedgerEnv, provider: OAuthProvider): boolean {
    return credentials(env, provider) !== null;
  }

  authorizationUrl(env: LedgerEnv, request: AuthorizationRequest): string {
    const config = credentials(env, request.provider);
    if (!config) throw new Error("OAuth provider is disabled");

    const url = new URL(ENDPOINTS[request.provider].authorize);
    url.search = new URLSearchParams({
      client_id: config.clientId,
      redirect_uri: request.redirectUri,
      response_type: "code",
      state: request.state,
      code_challenge: request.codeChallenge,
      code_challenge_method: "S256",
    }).toString();
    if (request.provider === "google" && request.nonce) {
      url.searchParams.set("scope", "openid profile");
      url.searchParams.set("nonce", request.nonce);
    }
    return url.toString();
  }

  async exchange(env: LedgerEnv, request: ExchangeRequest): Promise<ExternalIdentity> {
    const { provider, redirectUri, code, codeVerifier } = request;
    const config = credentials(env, provider);
    if (!config) throw new Error("OAuth provider is disabled");

    const tokens = await providerJson(ENDPOINTS[provider].token, {
      method: "POST",
      headers: {
        Accept: "application/json",
        "User-Agent": "ledger",
      },
      body: new URLSearchParams({
        client_id: config.clientId,
        client_secret: config.clientSecret,
        code,
        code_verifier: codeVerifier,
        redirect_uri: redirectUri,
        grant_type: "authorization_code",
      }),
    });

    if (provider === "google") {
      if (typeof tokens.id_token !== "string") throw new Error("Missing Google ID token");
      return googleIdentity(tokens.id_token, config.clientId, this.clock.nowMs());
    }

    if (typeof tokens.access_token !== "string") throw new Error("Missing GitHub access token");
    const user = await providerJson("https://api.github.com/user", {
      headers: {
        Authorization: "Bearer " + tokens.access_token,
        Accept: "application/vnd.github+json",
        "User-Agent": "ledger",
      },
    });
    if (typeof user.id !== "number" || !Number.isSafeInteger(user.id) || user.id <= 0
        || typeof user.login !== "string") {
      throw new Error("Invalid GitHub user identity");
    }
    return {
      subject: String(user.id),
      displayName: typeof user.name === "string" && user.name.trim() ? user.name.trim() : user.login,
      nonce: null,
    };
  }
}
