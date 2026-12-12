import type { ExternalOAuthPort } from "./auth/external-oauth";
import type { ClockPort } from "./platform/clock";
import type { ObjectStoragePort } from "./platform/object-storage";

export interface LedgerEnv {
  DB: D1Database;
  ASSETS?: Fetcher;
  PUBLIC_ORIGIN?: string;
  RECONCILIATION_DAY_ENABLED?: string;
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
  R2_S3_ENDPOINT?: string;
  R2_ACCOUNT_ID?: string;
  R2_BUCKET_NAME?: string;
  R2_ACCESS_KEY_ID?: string;
  R2_SECRET_ACCESS_KEY?: string;
  R2_REGION?: string;
  SPACE_STORAGE_QUOTA_BYTES?: string;
}

export interface AppDeps {
  clock: ClockPort;
  externalOAuth: ExternalOAuthPort;
  objectStorage?: ObjectStoragePort;
}
