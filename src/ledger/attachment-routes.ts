import type { Hono } from "hono";
import { randomToken } from "../auth/crypto";
import { AuthError, Identity, LIVE_WEB_SESSION, type WebSession } from "../auth/identity";
import { authenticateOAuthAccess, oauthServer } from "../auth/oauth-access";
import {
  authenticatePat,
  patWriteGuard,
  touchPatLastUsed,
  type LedgerScope,
} from "../auth/pat";
import {
  readWebSession,
  verifyRequestOrigin,
  type WebContext,
  type WebEnv,
} from "../auth/routes";
import type { AppDeps } from "../env";
import { batchGuardStatement } from "../platform/d1";
import {
  resolveR2OriginFromEnv,
  tryCreateR2ObjectStorageFromEnv,
  type ObjectStoragePort,
} from "../platform/object-storage";
import {
  ALLOWED_ATTACHMENT_MIMES,
  claimTicketAndPresign,
  confirmUpload,
  deleteAttachment,
  inspectUploadTicket,
  listAttachments,
  listDeadLetterGcJobs,
  MAX_ATTACHMENT_SIZE_BYTES,
  parseQuotaOverrideBytes,
  requestDirectPresignedUpload,
  requestPresignedDownload,
  retryDeadLetterGcJobs,
  runFileGc,
} from "./attachments";
import type { ActorContext } from "./dictionaries";

function escapeHtml(value: string): string {
  return value.replace(/[&<>"']/g, (char) => ({
    "&": "&amp;",
    "<": "&lt;",
    ">": "&gt;",
    '"': "&quot;",
    "'": "&#39;",
  })[char]!);
}

async function parseJsonObject(c: WebContext): Promise<Record<string, unknown>> {
  if (c.req.header("Content-Type")?.split(";")[0]?.trim().toLowerCase() !== "application/json") {
    throw new AuthError(400, "invalid_json");
  }
  const body: unknown = await c.req.json().catch(() => null);
  if (!body || typeof body !== "object" || Array.isArray(body)) {
    throw new AuthError(400, "invalid_json");
  }
  return body as Record<string, unknown>;
}

async function parseOptionalJsonObject(c: WebContext): Promise<Record<string, unknown>> {
  const raw = await c.req.text();
  if (!raw.trim()) return {};
  if (c.req.header("Content-Type")?.split(";")[0]?.trim().toLowerCase() !== "application/json") {
    throw new AuthError(400, "invalid_json");
  }
  let body: unknown;
  try {
    body = JSON.parse(raw);
  } catch {
    throw new AuthError(400, "invalid_json");
  }
  if (!body || typeof body !== "object" || Array.isArray(body)) {
    throw new AuthError(400, "invalid_json");
  }
  return body as Record<string, unknown>;
}

function parseBearerHeader(header: string | undefined): { present: boolean; token: string | null } {
  if (header === undefined) return { present: false, token: null };
  const match = /^Bearer\s+(\S+)$/i.exec(header.trim());
  return { present: true, token: match?.[1] ?? null };
}

function parseDispositionQuery(value: string | undefined): "attachment" | "inline" {
  if (value === undefined || value === "" || value === "attachment") return "attachment";
  if (value === "inline") return "inline";
  throw new AuthError(400, "invalid_arguments");
}

function parseOptionalPositiveInt(value: unknown, errorCode: string): number | undefined {
  if (value === undefined) return undefined;
  if (typeof value !== "number" || !Number.isSafeInteger(value) || value < 1) {
    throw new AuthError(400, errorCode);
  }
  return value;
}

function assertConfirmBodyHasNoTargetOverrides(body: Record<string, unknown>): void {
  const keys = Object.keys(body);
  if (keys.length > 0) {
    throw new AuthError(400, "invalid_arguments");
  }
}

async function recordPatLastUsed(
  c: WebContext,
  db: D1Database,
  patId: string,
  nowIso: string,
): Promise<void> {
  const update = touchPatLastUsed(db, patId, nowIso).catch(() => {});
  try {
    c.executionCtx.waitUntil(update);
  } catch {
    await update;
  }
}

function renderUploadPage(c: WebContext, session: WebSession | null): Response {
  const r2Origin = resolveR2OriginFromEnv(c.env);
  if (!session) {
    c.header(
      "Content-Security-Policy",
      "default-src 'none'; style-src 'unsafe-inline'; frame-ancestors 'none'; base-uri 'none'; form-action 'none'",
    );
    return c.html(
      `<!doctype html><html lang="zh-CN"><head><meta charset="utf-8">
        <meta name="viewport" content="width=device-width, initial-scale=1">
        <meta name="referrer" content="no-referrer">
        <title>Ledger 附件上传</title>
        <style>body{font:1rem/1.55 system-ui,sans-serif;max-width:34rem;margin:3rem auto;padding:0 1.2rem;color:#172637;background:#f4f6f8}main{background:#fff;border:1px solid #cdd6e0;border-top:3px solid #204d88;border-radius:6px;padding:1.5rem}a{color:#204d88;margin-right:1rem}</style>
        </head><body><main><h1>Ledger 附件上传</h1>
        <p>请先登录本人 Ledger 网页账号，再刷新此页继续上传附件。</p>
        <p><a href="/" target="_blank" rel="noopener noreferrer">打开登录页</a><a href="">刷新继续上传</a></p>
        </main></body></html>`,
      401,
    );
  }

  const nonce = randomToken();
  const connectSrc = r2Origin ? `'self' ${r2Origin}` : `'self'`;
  c.header(
    "Content-Security-Policy",
    `default-src 'none'; style-src 'unsafe-inline'; script-src 'nonce-${nonce}'; connect-src ${connectSrc}; frame-ancestors 'none'; base-uri 'none'; form-action 'none'`,
  );

  const acceptList = ALLOWED_ATTACHMENT_MIMES.join(",");
  return c.html(
    `<!doctype html><html lang="zh-CN"><head><meta charset="utf-8">
      <meta name="viewport" content="width=device-width, initial-scale=1">
      <meta name="referrer" content="no-referrer">
      <title>Ledger 附件上传</title>
      <style>
        body{font:1rem/1.55 system-ui,sans-serif;max-width:36rem;margin:2.5rem auto;padding:0 1.2rem;color:#172637;background:#f4f6f8}
        main{background:#fff;border:1px solid #cdd6e0;border-top:3px solid #204d88;border-radius:6px;padding:1.5rem;display:grid;gap:1rem}
        h1,p{margin:0}.muted{color:#526276;font-size:.9rem}.meta{background:#f4f6f8;border:1px solid #cdd6e0;border-radius:4px;padding:.75rem;display:grid;gap:.3rem}
        form{display:grid;gap:.75rem}button{cursor:pointer;padding:.55rem .9rem;background:#204d88;color:#fff;border:1px solid #204d88;border-radius:4px;font:inherit;font-weight:600}
        button:disabled{opacity:.6;cursor:wait}.err{color:#9a2428}.ok{color:#137333}
      </style>
    </head><body><main>
      <h1>Ledger 附件直传</h1>
      <p class="muted">当前账号：${escapeHtml(session.user.display_name)} · 支持 JPEG / PNG / WebP / HEIC / HEIF / PDF（单文件 ≤ 20 MiB）</p>
      <div id="target-meta" class="meta" hidden></div>
      <form id="upload-form" hidden>
        <input id="file-input" type="file" accept="${acceptList}" required>
        <button id="upload-btn" type="submit">开始直传并确认</button>
      </form>
      <p id="status" role="status"></p>
      <p><a href="/" rel="noopener noreferrer">返回 Ledger 看板</a></p>
    </main>
    <script nonce="${nonce}">
      (async () => {
        const params = new URLSearchParams(window.location.search);
        const ticket = params.get("ticket");
        if (window.location.search) {
          window.history.replaceState(null, "", "/upload");
        }
        const statusEl = document.getElementById("status");
        const metaEl = document.getElementById("target-meta");
        const formEl = document.getElementById("upload-form");
        const inputEl = document.getElementById("file-input");
        const btnEl = document.getElementById("upload-btn");
        const csrf = ${JSON.stringify(session.csrfToken)};
        const maxSize = ${MAX_ATTACHMENT_SIZE_BYTES};
        const allowed = new Set(${JSON.stringify(ALLOWED_ATTACHMENT_MIMES)});

        function setStatus(text, cls) {
          statusEl.textContent = text;
          statusEl.className = cls || "";
        }

        function inferMime(file) {
          if (file.type && allowed.has(file.type.toLowerCase())) return file.type.toLowerCase();
          const name = (file.name || "").toLowerCase();
          if (name.endsWith(".jpg") || name.endsWith(".jpeg")) return "image/jpeg";
          if (name.endsWith(".png")) return "image/png";
          if (name.endsWith(".webp")) return "image/webp";
          if (name.endsWith(".pdf")) return "application/pdf";
          if (name.endsWith(".heic")) return "image/heic";
          if (name.endsWith(".heif")) return "image/heif";
          return (file.type || "").toLowerCase();
        }

        if (!ticket) {
          setStatus("缺少上传票据，请重新通过 MCP 或看板发起上传。", "err");
          return;
        }

        setStatus("正在校验一次性上传票据…");
        try {
          const inspectRes = await fetch("/api/web/files/inspect-ticket", {
            method: "POST",
            headers: { "Content-Type": "application/json", "X-CSRF-Token": csrf, Accept: "application/json" },
            body: JSON.stringify({ ticket }),
          });
          if (!inspectRes.ok) {
            const err = await inspectRes.json().catch(() => ({}));
            throw new Error(err.error || "ticket_invalid");
          }
          const info = await inspectRes.json();
          const line1 = document.createElement("strong");
          line1.textContent = "空间：" + info.space_name + " · 目标：" + info.target_label;
          const line2 = document.createElement("span");
          line2.className = "muted";
          line2.textContent = "票据有效期至：" + new Date(info.expires_at).toLocaleString("zh-CN");
          metaEl.replaceChildren(line1, line2);
          metaEl.hidden = false;
          formEl.hidden = false;
          setStatus("请选择要上传的票据原图或 PDF 文件。");
        } catch {
          setStatus("上传票据无效、已过期或不属于当前登录账号。", "err");
          return;
        }

        formEl.addEventListener("submit", async (event) => {
          event.preventDefault();
          const file = inputEl.files && inputEl.files[0];
          if (!file) return;
          if (file.size <= 0 || file.size > maxSize) {
            setStatus("文件大小必须在 1 字节至 20 MiB 之间。", "err");
            return;
          }
          const mimeType = inferMime(file);
          if (!allowed.has(mimeType)) {
            setStatus("仅支持 JPEG、PNG、WebP、HEIC/HEIF 与 PDF 文件。", "err");
            return;
          }
          btnEl.disabled = true;
          try {
            setStatus("正在申请直传凭证…");
            const presignRes = await fetch("/api/web/files/presign-by-ticket", {
              method: "POST",
              headers: { "Content-Type": "application/json", "X-CSRF-Token": csrf, Accept: "application/json" },
              body: JSON.stringify({
                ticket,
                filename: file.name,
                mime_type: mimeType,
                size_bytes: file.size,
              }),
            });
            if (!presignRes.ok) {
              const err = await presignRes.json().catch(() => ({}));
              throw new Error(err.error || "presign_failed");
            }
            const presigned = await presignRes.json();
            setStatus("正在直传至对象存储…");
            const putRes = await fetch(presigned.upload.url, {
              method: "PUT",
              headers: {
                "Content-Type": presigned.upload.headers["Content-Type"],
                "If-None-Match": presigned.upload.headers["If-None-Match"] || "*",
              },
              body: file,
              referrerPolicy: "no-referrer",
            });
            if (!putRes.ok) {
              throw new Error("storage_put_failed");
            }
            setStatus("正在校验文件内容并定稿…");
            const confirmRes = await fetch("/api/web/files/" + encodeURIComponent(presigned.file.id) + "/confirm", {
              method: "POST",
              headers: { "Content-Type": "application/json", "X-CSRF-Token": csrf, Accept: "application/json" },
              body: "{}",
            });
            if (!confirmRes.ok) {
              const err = await confirmRes.json().catch(() => ({}));
              throw new Error(err.error || "confirm_failed");
            }
            formEl.hidden = true;
            setStatus("附件上传并定稿成功，已自动关联至目标记录。", "ok");
          } catch (error) {
            setStatus("上传失败（" + (error instanceof Error ? error.message : "unknown") + "），请重试。", "err");
            btnEl.disabled = false;
          }
        });
      })();
    </script></body></html>`,
    200,
  );
}

export function registerAttachmentRoutes(app: Hono<WebEnv>, deps: AppDeps): void {
  const { clock } = deps;

  const requireObjectStorage = (c: WebContext): ObjectStoragePort => {
    const storage = deps.objectStorage ?? tryCreateR2ObjectStorageFromEnv(c.env, clock);
    if (!storage) {
      throw new AuthError(503, "storage_not_configured");
    }
    return storage;
  };

  const quotaOptions = (c: WebContext) => ({
    quotaOverrideBytes: parseQuotaOverrideBytes(c.env.SPACE_STORAGE_QUOTA_BYTES),
  });

  const webActorOf = (c: WebContext): ActorContext => {
    const session = c.get("session");
    return {
      db: c.env.DB,
      clock,
      userId: session.user.id,
      credentialNamespace: "web",
      credentialGuard: () =>
        batchGuardStatement(
          c.env.DB,
          `EXISTS (SELECT 1 ${LIVE_WEB_SESSION} AND ws.id = ? AND u.id = ?)`,
          [clock.nowIso(), session.id, session.user.id],
        ),
    };
  };

  const adminSessionGuard = (c: WebContext): D1PreparedStatement => {
    const session = c.get("session");
    return batchGuardStatement(
      c.env.DB,
      `EXISTS (SELECT 1 ${LIVE_WEB_SESSION} AND ws.id = ? AND u.id = ? AND u.is_admin = 1)`,
      [clock.nowIso(), session.id, session.user.id],
    );
  };

  const patActorOf = (c: WebContext): ActorContext => {
    const principal = c.get("patPrincipal");
    if (!principal) throw new AuthError(401, "unauthorized");
    return {
      db: c.env.DB,
      clock,
      userId: principal.userId,
      credentialNamespace: "pat",
      credentialGuard: () =>
        patWriteGuard(c.env.DB, principal.credentialId, principal.userId, clock.nowIso()),
    };
  };

  // --- Path A Web Upload Ticket Page (/upload) ---
  app.use("/upload", async (c, next) => {
    c.header("Cache-Control", "no-store");
    c.header("Referrer-Policy", "no-referrer");
    await next();
  });

  app.get("/upload", async (c) => {
    verifyRequestOrigin(c);
    if (c.req.header("Authorization")) {
      throw new AuthError(403, "credential_not_allowed");
    }
    const session = await readWebSession(c, new Identity(c.env.DB, clock));
    return renderUploadPage(c, session);
  });

  app.all("/upload", (c) => {
    c.header("Allow", "GET");
    return c.json({ error: "method_not_allowed" }, 405);
  });

  // --- Web Attachment API (/api/web/files/*) ---
  // Auth + Origin + CSRF + Authorization-header rejection are already enforced by `/api/web/*` middleware.
  app.use("/api/web/files/*", async (c, next) => {
    c.header("Cache-Control", "no-store");
    c.header("Referrer-Policy", "no-referrer");
    await next();
  });
  app.use("/api/web/files", async (c, next) => {
    c.header("Cache-Control", "no-store");
    c.header("Referrer-Policy", "no-referrer");
    await next();
  });

  app.post("/api/web/files/inspect-ticket", async (c) => {
    const body = await parseJsonObject(c);
    return c.json(await inspectUploadTicket(webActorOf(c), body), 200);
  });

  app.post("/api/web/files/presign-by-ticket", async (c) => {
    const body = await parseJsonObject(c);
    const result = await claimTicketAndPresign(
      webActorOf(c),
      requireObjectStorage(c),
      body,
      quotaOptions(c),
    );
    return c.json(result, result.reused ? 200 : 201);
  });

  app.post("/api/web/files/presign", async (c) => {
    const body = await parseJsonObject(c);
    const result = await requestDirectPresignedUpload(
      webActorOf(c),
      requireObjectStorage(c),
      "web_ticket",
      body,
      quotaOptions(c),
    );
    return c.json(result, 201);
  });

  app.post("/api/web/files/:fileId/confirm", async (c) => {
    const body = await parseOptionalJsonObject(c);
    assertConfirmBodyHasNoTargetOverrides(body);
    const result = await confirmUpload(
      webActorOf(c),
      requireObjectStorage(c),
      c.req.param("fileId"),
      "web_ticket",
    );
    return c.json(result, 200);
  });

  app.get("/api/web/files/:fileId/download-url", async (c) => {
    const disposition = parseDispositionQuery(c.req.query("disposition"));
    const result = await requestPresignedDownload(
      webActorOf(c),
      requireObjectStorage(c),
      c.req.param("fileId"),
      { disposition },
    );
    return c.json(result, 200);
  });

  app.get("/api/web/files", async (c) => {
    const result = await listAttachments(webActorOf(c), {
      ...(c.req.query("space_id") !== undefined ? { space_id: c.req.query("space_id") } : {}),
      target_type: c.req.query("target_type"),
      target_id: c.req.query("target_id"),
    });
    return c.json(result, 200);
  });

  app.delete("/api/web/files/:fileId", async (c) => {
    const result = await deleteAttachment(webActorOf(c), c.req.param("fileId"));
    return c.json(result, 200);
  });

  // --- Path B PAT-Only Attachment API (/api/files/*) ---
  const patFileAuthMiddleware = async (c: WebContext, next: () => Promise<void>) => {
    c.header("Cache-Control", "no-store");
    c.header("Referrer-Policy", "no-referrer");

    const bearer = parseBearerHeader(c.req.header("Authorization"));
    if (!bearer.present) {
      const session = await readWebSession(c, new Identity(c.env.DB, clock));
      if (session) {
        throw new AuthError(403, "credential_not_allowed");
      }
      throw new AuthError(401, "unauthorized");
    }

    if (!bearer.token) {
      throw new AuthError(401, "invalid_token");
    }

    const pat = await authenticatePat(c.env.DB, clock, bearer.token);
    if (!pat) {
      const mcpResource = oauthServer(c.env)?.resource;
      const oauthAuth = mcpResource
        ? await authenticateOAuthAccess(c.env, clock, bearer.token, mcpResource)
        : null;
      if (oauthAuth) {
        throw new AuthError(403, "credential_not_allowed");
      }
      throw new AuthError(401, "invalid_token");
    }

    const requiredScope: LedgerScope =
      c.req.method === "GET" || c.req.method === "HEAD" ? "ledger:read" : "ledger:write";
    if (!pat.principal.scopes.includes(requiredScope)) {
      throw new AuthError(403, "insufficient_scope");
    }

    if (pat.shouldTouchLastUsed) {
      await recordPatLastUsed(c, c.env.DB, pat.principal.credentialId, clock.nowIso());
    }

    c.set("patPrincipal", pat.principal);
    await next();
  };

  app.use("/api/files", patFileAuthMiddleware);
  app.use("/api/files/*", patFileAuthMiddleware);

  app.post("/api/files/presign", async (c) => {
    const body = await parseJsonObject(c);
    const result = await requestDirectPresignedUpload(
      patActorOf(c),
      requireObjectStorage(c),
      "pat_direct",
      body,
      quotaOptions(c),
    );
    return c.json(result, 201);
  });

  app.post("/api/files/:fileId/confirm", async (c) => {
    const body = await parseOptionalJsonObject(c);
    assertConfirmBodyHasNoTargetOverrides(body);
    const result = await confirmUpload(
      patActorOf(c),
      requireObjectStorage(c),
      c.req.param("fileId"),
      "pat_direct",
    );
    return c.json(result, 200);
  });

  app.get("/api/files/:fileId/download-url", async (c) => {
    const disposition = parseDispositionQuery(c.req.query("disposition"));
    const result = await requestPresignedDownload(
      patActorOf(c),
      requireObjectStorage(c),
      c.req.param("fileId"),
      { disposition },
    );
    return c.json(result, 200);
  });

  app.get("/api/files", async (c) => {
    const result = await listAttachments(patActorOf(c), {
      ...(c.req.query("space_id") !== undefined ? { space_id: c.req.query("space_id") } : {}),
      target_type: c.req.query("target_type"),
      target_id: c.req.query("target_id"),
    });
    return c.json(result, 200);
  });

  app.delete("/api/files/:fileId", async (c) => {
    const result = await deleteAttachment(patActorOf(c), c.req.param("fileId"));
    return c.json(result, 200);
  });

  // --- Admin File GC Operations (/api/admin/file-gc/*) ---
  // Protected by `/api/admin/*` middleware (Web Session + is_admin = 1 + Same-Origin + CSRF).
  app.get("/api/admin/file-gc/dead-letter", async (c) => {
    const rawLimit = c.req.query("limit");
    const limit =
      rawLimit !== undefined && /^\d+$/.test(rawLimit) ? Number(rawLimit) : 100;
    return c.json(await listDeadLetterGcJobs(c.env.DB, limit), 200);
  });

  app.post("/api/admin/file-gc/retry", async (c) => {
    const body = await parseOptionalJsonObject(c);
    const result = await retryDeadLetterGcJobs(
      c.env.DB,
      clock,
      adminSessionGuard(c),
      body,
    );
    return c.json(result, 200);
  });

  app.post("/api/admin/file-gc/run", async (c) => {
    const body = await parseOptionalJsonObject(c);
    const batchLimit = parseOptionalPositiveInt(body.batch_limit, "invalid_limit");
    const result = await runFileGc(
      c.env.DB,
      clock,
      requireObjectStorage(c),
      batchLimit !== undefined ? { batchLimit } : {},
    );
    return c.json(result, 200);
  });
}
