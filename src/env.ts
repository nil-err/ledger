import type { ClockPort } from "./platform/clock";
import type { FileObjectStore } from "./platform/object-store";
import type { LedgerDb } from "./platform/sqlite";

export interface StaticAssetHandler {
  fetch(request: Request): Promise<Response>;
}

export interface LedgerEnv {
  DB: LedgerDb;
  OBJECTS?: FileObjectStore;
  ASSETS?: StaticAssetHandler | undefined;
  PUBLIC_ORIGIN?: string;
  LETTERROOST_BASE_URL?: string;
  RECONCILIATION_DAY_ENABLED?: string;
  MCP_ALLOWED_ORIGINS?: string;
  JWT_SIGNING_SECRET?: string;
  OAUTH_DCR_ENABLED?: string;
  MAX_DYNAMIC_OAUTH_CLIENTS?: string;
  BOOTSTRAP_INVITE_CODE?: string;
  BOOTSTRAP_SECRET?: string;
  TOTP_KEY?: string;
  SPACE_STORAGE_QUOTA_BYTES?: string;
}

export interface AppDeps {
  clock: ClockPort;
  objects?: FileObjectStore;
}
