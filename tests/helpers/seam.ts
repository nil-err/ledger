import { env } from "cloudflare:workers";
import { createApp } from "../../src/app";
import type { LedgerEnv } from "../../src/env";
import { FakeClock } from "../../src/platform/clock";
import { applyMigrations, type ApplyMigrationsResult, type MigrationFile } from "../../src/platform/d1";
import type { ObjectStoragePort } from "../../src/platform/object-storage";

export interface TestSeam {
  readonly db: D1Database;
  readonly env: LedgerEnv;
  readonly clock: FakeClock;
  readonly migrations: readonly MigrationFile[];
  readonly migrationResult: ApplyMigrationsResult | null;
  fetch(input: string | Request, init?: RequestInit): Promise<Response>;
}

export interface CreateTestSeamOptions {
  readonly initialTime?: Date | number | string;
  readonly applyMigrations?: boolean;
  readonly upToPrefix?: string;
  readonly objectStorage?: ObjectStoragePort;
  readonly envOverrides?: Partial<LedgerEnv>;
}

const DEFAULT_TEST_ORIGIN = "https://ledger.example.com";

/**
 * Primary external test seam running `createApp(deps).fetch(request, env)`
 * against the real local workerd/Miniflare D1 binding and deterministic FakeClock.
 */
export async function createTestSeam(options: CreateTestSeamOptions = {}): Promise<TestSeam> {
  const clock = new FakeClock(options.initialTime ?? "2026-06-15T16:30:00.000Z");
  const testEnv: LedgerEnv = {
    DB: env.DB,
    ...(env.IMPORT_ORIGINALS ? { IMPORT_ORIGINALS: env.IMPORT_ORIGINALS } : {}),
    ...(env.ASSETS ? { ASSETS: env.ASSETS } : {}),
    ...(env.PUBLIC_ORIGIN ? { PUBLIC_ORIGIN: env.PUBLIC_ORIGIN } : {}),
    ...options.envOverrides,
  };

  const migrations = env.TEST_MIGRATIONS;
  let migrationResult: ApplyMigrationsResult | null = null;

  if (options.applyMigrations !== false) {
    migrationResult = await applyMigrations(
      testEnv.DB,
      migrations,
      options.upToPrefix !== undefined ? { upToPrefix: options.upToPrefix } : {},
    );
  }

  // Historical ledger fixtures still need the independent login tables.
  if (options.upToPrefix && options.upToPrefix >= "0002" &&
      (options.envOverrides?.BOOTSTRAP_INVITE_CODE || options.envOverrides?.BOOTSTRAP_SECRET)) {
    await applyMigrations(testEnv.DB, migrations.filter(m => m.name.startsWith("0022_")));
  }

  const app = createApp({
    clock,
    ...(options.objectStorage ? { objectStorage: options.objectStorage } : {}),
  });

  return {
    db: testEnv.DB,
    env: testEnv,
    clock,
    migrations,
    migrationResult,
    async fetch(input: string | Request, init?: RequestInit): Promise<Response> {
      const request =
        typeof input === "string"
          ? new Request(new URL(input, DEFAULT_TEST_ORIGIN).toString(), init)
          : input;
      return app.fetch(request, testEnv);
    },
  };
}
