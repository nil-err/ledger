import { Hono } from "hono";
import type { AppDeps } from "./env";
import { ImportRollbackConflict } from "./ledger/import-batches";
import { AuthError } from "./auth/identity";
import { ProviderOAuth } from "./auth/external-oauth";
import { registerIdentityRoutes, type WebEnv } from "./auth/routes";
import { registerOAuthRoutes } from "./auth/oauth-routes";
import { registerAttachmentRoutes } from "./ledger/attachment-routes";
import { registerImportRoutes } from "./ledger/import-routes";
import { registerLedgerRoutes } from "./ledger/routes";
import { registerMcpRoutes } from "./mcp/gateway";
import { SystemClock } from "./platform/clock";

const FALLBACK_SHELL_HTML = `<!doctype html>
<html lang="zh-CN">
  <head>
    <meta charset="utf-8" />
    <meta name="viewport" content="width=device-width, initial-scale=1" />
    <title>Ledger</title>
  </head>
  <body>
    <main>
      <h1>Ledger</h1>
      <p>Personal &amp; Household Financial Console</p>
    </main>
  </body>
</html>`;

const RESERVED_NON_ASSET_PREFIXES = [
  "/api/",
  "/mcp",
  "/oauth/",
  "/.well-known/",
] as const;

function isReservedWorkerPath(pathname: string): boolean {
  if (pathname === "/api" || pathname === "/oauth" || pathname === "/.well-known") {
    return true;
  }
  return RESERVED_NON_ASSET_PREFIXES.some((prefix) => pathname.startsWith(prefix));
}

export function createApp(partialDeps: Partial<AppDeps> = {}): Hono<WebEnv> {
  const clock = partialDeps.clock ?? new SystemClock();
  const deps: AppDeps = {
    clock,
    externalOAuth: partialDeps.externalOAuth ?? new ProviderOAuth(clock),
    ...(partialDeps.objectStorage ? { objectStorage: partialDeps.objectStorage } : {}),
  };

  const app = new Hono<WebEnv>();

  app.get("/healthz", async (c) => {
    const timestamp = deps.clock.nowIso();
    c.header("Cache-Control", "no-store");

    try {
      const [ping, stateRow] = await Promise.all([
        c.env.DB.prepare("SELECT 1 AS alive").first<{ alive: number }>(),
        c.env.DB.prepare("SELECT singleton FROM system_state WHERE singleton = 1").first<{
          singleton: number;
        }>(),
      ]);

      if (ping?.alive !== 1) {
        return c.json(
          {
            status: "error",
            database: "unavailable",
            timestamp,
          },
          503,
        );
      }

      return c.json(
        {
          status: "ok",
          database: "ok",
          initialized: stateRow?.singleton === 1,
          timestamp,
        },
        200,
      );
    } catch {
      return c.json(
        {
          status: "error",
          database: "unavailable",
          timestamp,
        },
        503,
      );
    }
  });

  app.onError((error, c) => {
    if (error instanceof ImportRollbackConflict) return c.json({ error: error.code, conflicts: error.conflicts }, 409);
    if (error instanceof AuthError) return c.json({ error: error.code }, error.status);
    return c.json({ error: "internal_error" }, 500);
  });
  registerIdentityRoutes(app, deps);
  registerOAuthRoutes(app, deps);
  registerLedgerRoutes(app, deps);
  registerImportRoutes(app, deps);
  registerAttachmentRoutes(app, deps);
  registerMcpRoutes(app, deps);

  app.all("*", async (c) => {
    const pathname = new URL(c.req.url).pathname;

    if (isReservedWorkerPath(pathname)) {
      return c.json({ error: "not_found" }, 404);
    }

    if (c.env.ASSETS) {
      return c.env.ASSETS.fetch(c.req.raw);
    }

    if (pathname === "/" && (c.req.method === "GET" || c.req.method === "HEAD")) {
      return c.html(FALLBACK_SHELL_HTML, 200);
    }

    return c.json({ error: "not_found" }, 404);
  });

  return app;
}
