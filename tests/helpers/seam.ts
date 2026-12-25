import { existsSync, mkdtempSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { afterEach } from "vitest";
import { createApp } from "../../src/app";
import type { LedgerEnv, StaticAssetHandler } from "../../src/env";
import { FakeClock } from "../../src/platform/clock";
import { FileObjectStore } from "../../src/platform/object-store";
import {
  applyMigrations,
  LedgerDb,
  loadMigrationsFromDir,
  type ApplyMigrationsResult,
  type MigrationFile,
} from "../../src/platform/sqlite";

export interface TestResponse extends Response {
  json<T = unknown>(): Promise<T>;
  clone(): TestResponse;
}

export interface TestSeam {
  readonly db: LedgerDb;
  readonly objects: FileObjectStore;
  readonly dataDir: string;
  readonly env: LedgerEnv;
  readonly clock: FakeClock;
  readonly migrations: readonly MigrationFile[];
  readonly migrationResult: ApplyMigrationsResult | null;
  fetch(input: string | Request, init?: RequestInit): Promise<TestResponse>;
  cleanup(): void;
}

export interface CreateTestSeamOptions {
  readonly initialTime?: Date | number | string;
  readonly applyMigrations?: boolean;
  readonly fileBacked?: boolean;
  readonly envOverrides?: Partial<LedgerEnv>;
}

const DEFAULT_TEST_ORIGIN = "https://ledger.example.com";
const MIGRATIONS_DIR = resolve(import.meta.dirname, "../../migrations");
const DIST_CLIENT_INDEX = resolve(import.meta.dirname, "../../dist/client/index.html");

const activeCleanups = new Set<() => void>();

export function cleanupTestSeams(): void {
  for (const fn of [...activeCleanups]) {
    activeCleanups.delete(fn);
    try {
      fn();
    } catch {
      // Best-effort temp cleanup.
    }
  }
}

afterEach(() => {
  cleanupTestSeams();
});

function defaultTestAssets(): StaticAssetHandler | undefined {
  if (!existsSync(DIST_CLIENT_INDEX)) return undefined;
  const html = readFileSync(DIST_CLIENT_INDEX);
  return {
    async fetch(request: Request): Promise<Response> {
      const path = new URL(request.url).pathname;
      if (path === "/" || path === "/index.html") {
        return new Response(html, {
          status: 200,
          headers: { "Content-Type": "text/html; charset=utf-8" },
        });
      }
      return new Response(null, { status: 404 });
    },
  };
}

/**
 * Primary external test seam running `createApp(deps).fetch(request, env)`
 * against real `node:sqlite` (`LedgerDb`), real filesystem `FileObjectStore`, and deterministic `FakeClock`.
 */
export async function createTestSeam(options: CreateTestSeamOptions = {}): Promise<TestSeam> {
  const clock = new FakeClock(options.initialTime ?? "2026-06-15T16:30:00.000Z");
  const dataDir = mkdtempSync(join(tmpdir(), "ledger-seam-"));
  const objectsDir = join(dataDir, "objects");
  const dbPath = options.fileBacked ? join(dataDir, "ledger.sqlite") : ":memory:";
  const db = LedgerDb.open(dbPath);
  const objects = new FileObjectStore(objectsDir);

  let cleaned = false;
  const cleanup = () => {
    if (cleaned) return;
    cleaned = true;
    activeCleanups.delete(cleanup);
    try {
      db.close();
    } catch {}
    try {
      rmSync(dataDir, { recursive: true, force: true });
    } catch {}
  };
  activeCleanups.add(cleanup);

  const migrations = loadMigrationsFromDir(MIGRATIONS_DIR);
  let migrationResult: ApplyMigrationsResult | null = null;
  if (options.applyMigrations !== false) {
    migrationResult = applyMigrations(db, migrations);
  }

  const assets = defaultTestAssets();
  const testEnv: LedgerEnv = {
    DB: db,
    OBJECTS: objects,
    PUBLIC_ORIGIN: DEFAULT_TEST_ORIGIN,
    ...(assets ? { ASSETS: assets } : {}),
    ...options.envOverrides,
  };

  const app = createApp({ clock });

  return {
    db,
    objects,
    dataDir,
    env: testEnv,
    clock,
    migrations,
    migrationResult,
    cleanup,
    async fetch(input: string | Request, init?: RequestInit): Promise<TestResponse> {
      const request =
        typeof input === "string"
          ? new Request(new URL(input, DEFAULT_TEST_ORIGIN).toString(), init)
          : input;
      return (await app.fetch(request, testEnv)) as TestResponse;
    },
  };
}
