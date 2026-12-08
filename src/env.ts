import type { ExternalOAuthPort } from "./auth/external-oauth";
import type { ClockPort } from "./platform/clock";

export interface LedgerEnv {
  DB: D1Database;
  ASSETS?: Fetcher;
  PUBLIC_ORIGIN?: string;
  MCP_ALLOWED_ORIGINS?: string;
  JWT_SIGNING_SECRET?: string;
  OAUTH_DCR_ENABLED?: string;
  MAX_DYNAMIC_OAUTH_CLIENTS?: string;
  OAUTH_DCR_RATE_LIMITER?: RateLimit;
  BOOTSTRAP_SECRET?: string;
  OAUTH_GITHUB_ENABLED?: string;
  GITHUB_OAUTH_CLIENT_ID?: string;
  GITHUB_OAUTH_CLIENT_SECRET?: string;
  OAUTH_GOOGLE_ENABLED?: string;
  GOOGLE_OAUTH_CLIENT_ID?: string;
  GOOGLE_OAUTH_CLIENT_SECRET?: string;
}

export interface AppDeps {
  clock: ClockPort;
  externalOAuth: ExternalOAuthPort;
}
