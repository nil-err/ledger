import type { ClockPort } from "./platform/clock";

export interface LedgerEnv {
  DB: D1Database;
  ASSETS?: Fetcher;
  PUBLIC_ORIGIN?: string;
}

export interface AppDeps {
  clock: ClockPort;
}
