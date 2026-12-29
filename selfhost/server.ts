import { readFileSync, readdirSync } from "node:fs";
import { createServer } from "node:http";
import { dirname, extname, join } from "node:path";
import { Readable } from "node:stream";
import { createApp } from "../src/app";
import { Identity } from "../src/auth/identity";
import { bootstrapInviteCode } from "../src/auth/local";
import { cleanupOAuthCredentials } from "../src/auth/oauth-clients";
import type { LedgerEnv, StaticAssetHandler } from "../src/env";
import { SystemClock, type ClockPort } from "../src/platform/clock";
import {
  FileObjectStore,
  sweepOrphanObjects,
  verifyActiveObjectReferences,
} from "../src/platform/object-store";
import { LedgerDb } from "../src/platform/sqlite";
import { migrate } from "./database";

const MAINTENANCE_INTERVAL_MS = 60 * 60 * 1000;

export function formatSanitizedErrorLog(
  event: string,
  error: unknown,
  context: { method?: string; path?: string } = {},
): string {
  const err = error instanceof Error ? error : new Error(String(error));
  const code =
    typeof (error as { code?: unknown })?.code === "string"
      ? (error as { code: string }).code
      : err.name || "Error";
  const rawMessage = err.message.replace(/[\r\n]+/g, " ").slice(0, 300);
  const redactedMessage = rawMessage.replace(
    /\b(?:Bearer\s+\S+|ldg_pat_\S+|eyJ[A-Za-z0-9_-]+\.[A-Za-z0-9_-]+\.[A-Za-z0-9_-]+)\b/gi,
    "[REDACTED]",
  );
  const stackSummary = err.stack
    ? err.stack
        .split("\n")
        .slice(1, 4)
        .map((line) => line.trim())
        .join(" | ")
    : undefined;

  return JSON.stringify({
    level: "error",
    ts: new Date().toISOString(),
    event,
    ...(context.method ? { method: context.method } : {}),
    ...(context.path ? { path: context.path } : {}),
    code,
    message: redactedMessage,
    ...(stackSummary ? { stack: stackSummary } : {}),
  });
}

function loadStaticAssets(root: string): StaticAssetHandler {
  const types: Record<string, string> = {
    ".html": "text/html; charset=utf-8",
    ".js": "text/javascript",
    ".css": "text/css",
    ".svg": "image/svg+xml",
    ".png": "image/png",
    ".woff2": "font/woff2",
  };
  const files = new Map<string, Buffer>();
  for (const name of readdirSync(root, { recursive: true, encoding: "utf8" })) {
    if (types[extname(name)]) files.set("/" + name, readFileSync(join(root, name)));
  }
  if (!files.has("/index.html")) throw new Error("Missing client");
  return {
    async fetch(request: Request) {
      if (!["GET", "HEAD"].includes(request.method)) return new Response(null, { status: 404 });
      const path = new URL(request.url).pathname;
      const name = !extname(path) && !path.startsWith("/assets/") ? "/index.html" : path;
      const bytes = files.get(name);
      if (!bytes) return new Response(null, { status: 404 });
      return new Response(bytes as Uint8Array<ArrayBuffer>, {
        headers: {
          "Content-Security-Policy": "frame-ancestors 'none'; base-uri 'none'; form-action 'self'",
          "Content-Type": types[extname(name)]!,
          "X-Content-Type-Options": "nosniff",
          "Referrer-Policy": "no-referrer",
        },
      });
    },
  };
}

export function runMaintenance(db: LedgerDb, objects: FileObjectStore, clock: ClockPort) {
  const oauthCleaned = cleanupOAuthCredentials(db, clock);
  const objectsCleaned = sweepOrphanObjects(db, objects);
  verifyActiveObjectReferences(db, objects, { reportDamage: true });
  return { oauthCleaned, objectsCleaned };
}

export interface OpenLedgerOptions {
  readonly objectsDir?: string;
  readonly migrationsDir?: string;
  readonly clientDir?: string;
  readonly clock?: ClockPort;
}

export async function openLedger(
  filename: string,
  config: Record<string, string | undefined>,
  options: OpenLedgerOptions = {},
) {
  const origin = config.PUBLIC_ORIGIN;
  const secret = config.JWT_SIGNING_SECRET;
  const inviteCode = bootstrapInviteCode(config);
  if (
    !origin ||
    URL.parse(origin)?.origin !== origin ||
    !origin.startsWith("https://") ||
    !secret ||
    secret.trim().length < 32
  ) {
    throw new Error("Invalid public origin or secrets");
  }
  if (!config.TOTP_KEY || config.TOTP_KEY.trim().length < 32 || config.TOTP_KEY === secret) {
    throw new Error("Invalid TOTP key");
  }

  const clock = options.clock ?? new SystemClock();
  const client = loadStaticAssets(options.clientDir ?? "dist/client");
  const objectsDir = options.objectsDir ?? join(dirname(filename), "objects");
  const db = LedgerDb.open(filename);

  try {
    if (
      db.get("SELECT 1 FROM sqlite_schema WHERE type = 'table' AND name = 'd1_migrations'") &&
      !db.get("SELECT 1 FROM sqlite_schema WHERE type = 'table' AND name = 'schema_migrations'")
    ) {
      throw new Error("Legacy D1 schema detected; initialize a clean SQLite database");
    }

    migrate(db, options.migrationsDir ?? "migrations");
    const objects = new FileObjectStore(objectsDir);
    verifyActiveObjectReferences(db, objects, { reportDamage: true });
    if (objects.damagedObjectCount) {
      console.warn(JSON.stringify({ event: "object_damage", damaged_objects: objects.damagedObjectCount }));
    }

    const env: LedgerEnv = {
      ...config,
      DB: db,
      OBJECTS: objects,
      ASSETS: client,
      PUBLIC_ORIGIN: origin,
      OAUTH_DCR_ENABLED: config.OAUTH_DCR_ENABLED === "true" ? "true" : "false",
    };

    if (new Identity(db, clock).initialized()) {
      delete env.BOOTSTRAP_INVITE_CODE;
      delete env.BOOTSTRAP_SECRET;
    } else if (!inviteCode || inviteCode.trim().length < 32 || [secret, config.TOTP_KEY].includes(inviteCode)) {
      throw new Error("Missing or invalid bootstrap invite code");
    }

    const app = createApp({ clock });
    const server = createServer({ requestTimeout: 60_000 }, async (req, res) => {
      const method = req.method ?? "GET";
      let pathname = "/";
      try {
        if (!req.url?.startsWith("/") || req.url.startsWith("//") || req.url.includes("\\")) {
          res.writeHead(400).end();
          return;
        }
        const url = new URL(origin + req.url);
        pathname = url.pathname;
        const headers = new Headers();
        for (const [name, value] of Object.entries(req.headers)) {
          if (typeof value === "string" && !/^(host|forwarded|x-forwarded-.*|cf-.*)$/i.test(name)) {
            headers.set(name, value);
          }
        }
        const request = new Request(url.href, {
          method,
          headers,
          ...(["HEAD", "GET"].includes(method) ? {} : { body: Readable.toWeb(req), duplex: "half" }),
        } as RequestInit);

        let response: Response;
        if (url.pathname === "/health") {
          try {
            const alive = db.get<{ alive: number }>("SELECT 1 AS alive");
            const ok = alive?.alive === 1;
            response = Response.json(
              { status: ok ? "ok" : "error", damaged_objects: objects.damagedObjectCount },
              { status: ok ? 200 : 503, headers: { "Cache-Control": "no-store" } },
            );
          } catch (healthErr) {
            console.error(formatSanitizedErrorLog("health_check_failed", healthErr, { method, path: pathname }));
            response = Response.json(
              { status: "error" },
              { status: 503, headers: { "Cache-Control": "no-store" } },
            );
          }
        } else {
          response = await app.fetch(request, env);
        }

        response.headers.forEach((value, name) => {
          if (name !== "set-cookie") res.setHeader(name, value);
        });
        const cookies = response.headers.getSetCookie();
        if (cookies.length) res.setHeader("Set-Cookie", cookies);
        res.statusCode = response.status;
        res.end(method === "HEAD" ? undefined : Buffer.from(await response.arrayBuffer()));
      } catch (error) {
        console.error(formatSanitizedErrorLog("http_request_error", error, { method, path: pathname }));
        if (!res.headersSent) {
          res.writeHead(500, { "Content-Type": "application/json", "Cache-Control": "no-store" });
          res.end(JSON.stringify({ error: "internal_error" }));
        } else if (!res.writableEnded) {
          res.end();
        }
      }
    });

    let maintaining = false;
    const timer = setInterval(() => {
      if (maintaining) return;
      maintaining = true;
      try {
        runMaintenance(db, objects, clock);
      } catch (error) {
        console.error(formatSanitizedErrorLog("maintenance_failed", error));
      } finally {
        maintaining = false;
      }
    }, MAINTENANCE_INTERVAL_MS);
    timer.unref();

    return {
      server,
      db,
      objects,
      runMaintenance: () => runMaintenance(db, objects, clock),
      async close() {
        clearInterval(timer);
        await new Promise<void>((resolve) => server.close(() => resolve()));
        db.close();
      },
    };
  } catch (error) {
    db.close();
    throw error;
  }
}
