import { timingSafeEqual } from "node:crypto";
import { readFileSync, readdirSync } from "node:fs";
import { createServer } from "node:http";
import { extname, join } from "node:path";
import { DatabaseSync } from "node:sqlite";
import { Readable } from "node:stream";
import { createApp } from "../src/app";
import { Identity } from "../src/auth/identity";
import { bootstrapInviteCode } from "../src/auth/local";
import type { LedgerEnv } from "../src/env";
import { runFileGc } from "../src/ledger/attachments";
import { SystemClock } from "../src/platform/clock";
import { binding, migrate } from "./database";
import { objectPath, PrivateObjects } from "./objects";

// Workers extends Web Crypto with this primitive.
if (!crypto.subtle.timingSafeEqual) {
  Object.defineProperty(crypto.subtle, "timingSafeEqual", { value: timingSafeEqual });
}

function assets(root: string) {
  const types: Record<string, string> = { ".html": "text/html; charset=utf-8", ".js": "text/javascript",
    ".css": "text/css", ".svg": "image/svg+xml", ".png": "image/png", ".woff2": "font/woff2" };
  const files = new Map<string, Buffer>();
  for (const name of readdirSync(root, { recursive: true, encoding: "utf8" })) {
    if (types[extname(name)]) files.set("/" + name, readFileSync(join(root, name)));
  }
  if (!files.has("/index.html")) throw new Error("Missing client");
  return { async fetch(request: Request) {
    if (!["GET", "HEAD"].includes(request.method)) return new Response(null, { status: 404 });
    const path = new URL(request.url).pathname;
    const name = !extname(path) && !path.startsWith("/assets/") ? "/index.html" : path;
    const bytes = files.get(name);
    if (!bytes) return new Response(null, { status: 404 });
    return new Response(bytes as Uint8Array<ArrayBuffer>, { headers: {
      "Content-Security-Policy": "frame-ancestors 'none'; base-uri 'none'; form-action 'self'",
      "Content-Type": types[extname(name)]!, "X-Content-Type-Options": "nosniff", "Referrer-Policy": "no-referrer",
    } });
  } } as unknown as Fetcher;
}

export async function openLedger(filename: string, config: Record<string, string | undefined>) {
  const origin = config.PUBLIC_ORIGIN;
  const secret = config.JWT_SIGNING_SECRET;
  const inviteCode = bootstrapInviteCode(config);
  if (!origin || URL.parse(origin)?.origin !== origin || !origin.startsWith("https://") ||
      !secret || secret.trim().length < 32) {
    throw new Error("Invalid public origin or secrets");
  }
  const clock = new SystemClock();
  const client = assets("dist/client");
  const db = new DatabaseSync(filename);
  try {
    const env: LedgerEnv = { ...config, DB: binding(db), ASSETS: client, PUBLIC_ORIGIN: origin,
      OAUTH_DCR_ENABLED: config.OAUTH_DCR_ENABLED === "true" ? "true" : "false" };
    if (!config.TOTP_KEY || config.TOTP_KEY.trim().length < 32 || config.TOTP_KEY === secret) throw new Error("Invalid TOTP key");
    if (db.prepare("SELECT 1 FROM sqlite_schema WHERE type='table' AND name='users'").get() &&
        db.prepare("SELECT 1 FROM users LIMIT 1").get() &&
        !db.prepare("SELECT 1 FROM sqlite_schema WHERE type='table' AND name='local_credentials'").get()) {
      throw new Error("Local login requires a fresh database");
    }
    await migrate(db);
    if (await new Identity(env.DB, clock).initialized()) {
      delete env.BOOTSTRAP_INVITE_CODE;
      delete env.BOOTSTRAP_SECRET;
    } else if (!inviteCode || inviteCode.trim().length < 32 || [secret, config.TOTP_KEY].includes(inviteCode)) {
      throw new Error("Missing or invalid bootstrap invite code");
    }

    const objects = new PrivateObjects(db, origin);
    const app = createApp({ clock, objectStorage: objects });
    const server = createServer({ requestTimeout: 60_000 }, async (req, res) => {
      try {
        if (!req.url?.startsWith("/") || req.url.startsWith("//") || req.url.includes("\\")) {
          res.writeHead(400).end();
          return;
        }
        const url = new URL(origin + req.url);
        const headers = new Headers();
        for (const [name, value] of Object.entries(req.headers)) {
          if (typeof value === "string" && !/^(host|forwarded|x-forwarded-.*|cf-.*)$/i.test(name)) {
            headers.set(name, value);
          }
        }
        const method = req.method ?? "GET";
        const request = new Request(url.href, { method, headers,
          ...(["HEAD", "GET"].includes(method) ? {} : { body: Readable.toWeb(req), duplex: "half" }),
        } as RequestInit);
        let response: Response;
        if (url.pathname === "/health") {
          const ready = db.prepare("SELECT count(*) FROM system_state").get();
          response = Response.json({ status: ready ? "ok" : "error" },
            { status: ready ? 200 : 503, headers: { "Cache-Control": "no-store" } });
        } else {
          response = url.pathname === objectPath ? await objects.fetch(request) : await app.fetch(request, env);
        }
        response.headers.forEach((value, name) => {
          if (name !== "set-cookie") res.setHeader(name, value);
        });
        const cookies = response.headers.getSetCookie();
        if (cookies.length) res.setHeader("Set-Cookie", cookies);
        res.statusCode = response.status;
        res.end(method === "HEAD" ? undefined : Buffer.from(await response.arrayBuffer()));
      } catch {
        res.writeHead(500).end();
      }
    });
    let collecting: Promise<unknown> | undefined;
    const timer = setInterval(() => {
      collecting ??= runFileGc(env.DB, clock, objects)
        .catch(() => console.error("File GC failed")).finally(() => { collecting = undefined; });
    }, 60_000);
    timer.unref();
    return { server, objects, async close() {
      clearInterval(timer);
      await new Promise<void>(resolve => server.close(() => resolve()));
      await collecting;
      db.close();
    } };
  } catch (error) {
    db.close();
    throw error;
  }
}
