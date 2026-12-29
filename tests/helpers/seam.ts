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
  /**
   * After a successful password login / bootstrap / password change, perform a real
   * `POST /api/auth/reauth` with the same password so legacy tests keep calling 10-minute
   * Reauth-protected routes the way the Web UI does after its re-auth prompt. Set `false`
   * to observe the raw `403 reauth_required` behaviour.
   */
  readonly autoReauth?: boolean;
}

const AUTO_REAUTH_FIELDS: Record<string, string> = {
  "/api/auth/login": "password",
  "/api/auth/bootstrap": "password",
  "/api/web/password": "new_password",
};

async function passwordFrom(request: Request, field: string): Promise<string | undefined> {
  try {
    const body = (await request.clone().json()) as Record<string, unknown>;
    return typeof body[field] === "string" ? (body[field] as string) : undefined;
  } catch {
    return undefined;
  }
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
      const url = new URL(request.url);
      const field = AUTO_REAUTH_FIELDS[url.pathname];
      const password =
        options.autoReauth !== false && request.method === "POST" && field
          ? await passwordFrom(request, field)
          : undefined;
      const response = (await app.fetch(request, testEnv)) as TestResponse;
      if (password && response.status === 200) {
        const cookie = response.headers
          .getSetCookie()
          .map((value) => value.split(";")[0]!)
          .find((value) => /ledger_session=[A-Za-z0-9_-]{43}$/.test(value));
        if (cookie) {
          const me = await app.fetch(new Request(new URL("/api/web/me", url), { headers: { Cookie: cookie } }), testEnv);
          const csrf = me.ok ? ((await me.json()) as { csrf_token?: string }).csrf_token : undefined;
          if (csrf) {
            await app.fetch(
              new Request(new URL("/api/auth/reauth", url), {
                method: "POST",
                headers: {
                  Cookie: cookie,
                  "X-CSRF-Token": csrf,
                  Origin: url.origin,
                  "Sec-Fetch-Site": "same-origin",
                  "Content-Type": "application/json",
                },
                body: JSON.stringify({ password }),
              }),
              testEnv,
            );
          }
        }
      }
      return response;
    },
  };
}
