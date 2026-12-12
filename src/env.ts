import type { ClockPort } from "./platform/clock";
import type { ObjectStoragePort } from "./platform/object-storage";

export interface LedgerEnv {
  DB: D1Database;
  IMPORT_ORIGINALS?: {
    put(key: string, value: ArrayBuffer): Promise<unknown>;
    get(key: string): Promise<{ arrayBuffer(): Promise<ArrayBuffer> } | null>;
  };
  ASSETS?: Fetcher;
  PUBLIC_ORIGIN?: string;
  RECONCILIATION_DAY_ENABLED?: string;
  MCP_ALLOWED_ORIGINS?: string;
  JWT_SIGNING_SECRET?: string;
  OAUTH_DCR_ENABLED?: string;
  MAX_DYNAMIC_OAUTH_CLIENTS?: string;
  OAUTH_DCR_RATE_LIMITER?: RateLimit;
  BOOTSTRAP_INVITE_CODE?: string;
  BOOTSTRAP_SECRET?: string;
  TOTP_KEY?: string;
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
  objectStorage?: ObjectStoragePort;
}
