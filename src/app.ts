import { Hono, type Context } from "hono";
import type { ContentfulStatusCode } from "hono/utils/http-status";
import type { AppDeps } from "./env";
import { ImportRollbackConflict } from "./ledger/import-batches";
import { AuthError } from "./auth/identity";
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

function isReservedApiPath(pathname: string): boolean {
  if (pathname === "/api" || pathname === "/oauth" || pathname === "/.well-known") {
    return true;
  }
  return RESERVED_NON_ASSET_PREFIXES.some((prefix) => pathname.startsWith(prefix));
}

function isProtocolPath(pathname: string): boolean {
  return (
    pathname === "/mcp" ||
    pathname.startsWith("/mcp/") ||
    pathname.startsWith("/oauth/") ||
    pathname.startsWith("/.well-known/")
  );
}

/** True only when `Accept` explicitly lists `application/problem+json` with a non-zero q-value. */
export function acceptsProblemJson(accept: string | undefined): boolean {
  if (!accept) return false;
  return accept.split(",").some((part) => {
    const [type, ...params] = part.split(";").map((piece) => piece.trim().toLowerCase());
    if (type !== "application/problem+json") return false;
    const q = params.find((param) => param.startsWith("q="));
    return q === undefined || Number(q.slice(2)) > 0;
  });
}

const PROBLEM_TITLES: Record<number, string> = {
  400: "Bad Request",
  401: "Unauthorized",
  403: "Forbidden",
  404: "Not Found",
  409: "Conflict",
  410: "Gone",
  412: "Precondition Failed",
  413: "Content Too Large",
  415: "Unsupported Media Type",
  422: "Unprocessable Content",
  429: "Too Many Requests",
  500: "Internal Server Error",
  502: "Bad Gateway",
  503: "Service Unavailable",
  504: "Gateway Timeout",
};

/**
 * RFC 9457 Problem Details. `type` is a stable URN per machine code; `detail` is a sanitized hint;
 * `code` / `error` keep the legacy machine-readable value for unified client parsers.
 */
function problemResponse(
  c: Context<WebEnv>,
  status: number,
  code: string,
  details?: Record<string, unknown>,
): Response {
  const body = {
    type: `urn:ledger:problem:${code}`,
    title: PROBLEM_TITLES[status] ?? "Error",
    status,
    detail: code.replace(/_/g, " "),
    code,
    error: code,
    request_id: crypto.randomUUID(),
    ...(details ? { details } : {}),
  };
  c.header("Content-Type", "application/problem+json");
  c.header("Cache-Control", "no-store");
  c.header("Vary", "Accept");
  return c.body(JSON.stringify(body), status as ContentfulStatusCode);
}

export function createApp(partialDeps: Partial<AppDeps> = {}): Hono<WebEnv> {
  const clock = partialDeps.clock ?? new SystemClock();
  const deps: AppDeps = {
    clock,
    ...(partialDeps.objects ? { objects: partialDeps.objects } : {}),
  };

  const app = new Hono<WebEnv>();

  app.get("/healthz", (c) => {
    const timestamp = deps.clock.nowIso();
    c.header("Cache-Control", "no-store");

    try {
      const ping = c.env.DB.get<{ alive: number }>("SELECT 1 AS alive");
      const stateRow = c.env.DB.get<{ singleton: number }>(
        "SELECT singleton FROM system_state WHERE singleton = 1",
      );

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
    const pathname = new URL(c.req.url).pathname;
    // OAuth 2.1 (RFC 6749 error JSON) and MCP keep their own wire protocols, never wrapped.
    const protocolPath = isProtocolPath(pathname);
    const problem = !protocolPath && acceptsProblemJson(c.req.header("Accept"));
    if (!protocolPath) c.header("Vary", "Accept", { append: true });
    if (error instanceof ImportRollbackConflict) {
      if (problem) return problemResponse(c, 409, error.code, { conflicts: error.conflicts });
      return c.json({ error: error.code, code: error.code, conflicts: error.conflicts }, 409);
    }
    if (error instanceof AuthError) {
      if (protocolPath) return c.json({ error: error.code }, error.status);
      if (problem) return problemResponse(c, error.status, error.code, error.details);
      return c.json(
        { error: error.code, code: error.code, ...(error.details ? { details: error.details } : {}) },
        error.status,
      );
    }
    const err = error instanceof Error ? error : new Error(String(error));
    const stackLine = err.stack?.split("\n").slice(0, 3).join(" | ") ?? err.message;
    console.error(
      JSON.stringify({
        level: "error",
        event: "unhandled_route_error",
        method: c.req.method,
        path: new URL(c.req.url).pathname,
        name: err.name,
        message: err.message,
        stack_summary: stackLine,
      }),
    );
    if (problem) return problemResponse(c, 500, "internal_error");
    return c.json({ error: "internal_error", ...(protocolPath ? {} : { code: "internal_error" }) }, 500);
  });

  registerIdentityRoutes(app, deps);
  registerOAuthRoutes(app, deps);
  registerLedgerRoutes(app, deps);
  registerImportRoutes(app, deps);
  registerAttachmentRoutes(app, deps);
  registerMcpRoutes(app, deps);

  app.all("*", async (c) => {
    const pathname = new URL(c.req.url).pathname;

    if (isReservedApiPath(pathname)) {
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
