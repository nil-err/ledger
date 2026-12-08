import type { ExternalOAuthPort } from "./auth/external-oauth";
import type { ClockPort } from "./platform/clock";

export interface LedgerEnv {
  DB: D1Database;
  ASSETS?: Fetcher;
  PUBLIC_ORIGIN?: string;
  MCP_ALLOWED_ORIGINS?: string;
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
