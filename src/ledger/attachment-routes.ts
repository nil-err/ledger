import type { Hono } from "hono";
import { randomToken } from "../auth/crypto";
import { assertLiveWebSession, AuthError, Identity, type WebSession } from "../auth/identity";
import { assertPatActive } from "../auth/pat";
import { patOnlyMiddleware } from "../auth/pat-middleware";
import {
  readWebSession,
  verifyRequestOrigin,
  type WebContext,
  type WebEnv,
} from "../auth/routes";
import type { AppDeps } from "../env";
import { buildContentDisposition, type FileObjectStore } from "../platform/object-store";
import {
  ALLOWED_ATTACHMENT_MIMES,
  deleteAttachment,
  inspectUploadTicket,
  listAttachments,
  MAX_ATTACHMENT_SIZE_BYTES,
  parseAttachmentTarget,
  parseQuotaOverrideBytes,
  readAttachmentContent,
  uploadAttachment,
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

function parseDispositionQuery(value: string | undefined): "attachment" | "inline" {
  if (value === undefined || value === "" || value === "attachment") return "attachment";
  if (value === "inline") return "inline";
  throw new AuthError(400, "invalid_arguments");
}

function inferMimeFromFilename(filename: string, rawType: string): string {
  const clean = rawType.split(";")[0]?.trim().toLowerCase() ?? "";
  if ((ALLOWED_ATTACHMENT_MIMES as readonly string[]).includes(clean)) return clean;
  const lower = filename.toLowerCase();
  if (lower.endsWith(".jpg") || lower.endsWith(".jpeg")) return "image/jpeg";
  if (lower.endsWith(".png")) return "image/png";
  if (lower.endsWith(".webp")) return "image/webp";
  if (lower.endsWith(".pdf")) return "application/pdf";
  if (lower.endsWith(".heic")) return "image/heic";
  if (lower.endsWith(".heif")) return "image/heif";
  return clean;
}

async function readMultipartUpload(c: WebContext): Promise<{
  file: File;
  bytes: Uint8Array;
  filename: string;
  mimeType: string;
  fields: Record<string, string>;
}> {
  const ct = c.req.header("Content-Type") ?? "";
  if (!ct.toLowerCase().startsWith("multipart/form-data")) {
    throw new AuthError(415, "unsupported_media_type");
  }
  const form = await c.req.formData().catch(() => null);
  if (!form) throw new AuthError(400, "invalid_arguments");

  const fileEntry = form.get("file");
  if (!(fileEntry instanceof File)) {
    throw new AuthError(400, "invalid_file_size");
  }
  const fields: Record<string, string> = {};
  for (const [key, value] of form.entries()) {
    if (typeof value === "string") fields[key] = value;
  }

  const filename = (fields.filename || fileEntry.name || "").trim();
  const mimeType = inferMimeFromFilename(filename, fields.mime_type || fileEntry.type);
  const bytes = new Uint8Array(await fileEntry.arrayBuffer());
  return { file: fileEntry, bytes, filename, mimeType, fields };
}

function renderUploadPage(c: WebContext, session: WebSession | null): Response {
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
  c.header(
    "Content-Security-Policy",
    `default-src 'none'; style-src 'unsafe-inline'; script-src 'nonce-${nonce}'; connect-src 'self'; frame-ancestors 'none'; base-uri 'none'; form-action 'none'`,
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
      <h1>Ledger 附件上传</h1>
      <p class="muted">当前账号：${escapeHtml(session.user.display_name)} · 支持 JPEG / PNG / WebP / HEIC / HEIF / PDF（单文件 ≤ 20 MiB）</p>
      <div id="target-meta" class="meta" hidden></div>
      <form id="upload-form" hidden>
        <input id="file-input" type="file" accept="${acceptList}" required>
        <button id="upload-btn" type="submit">上传附件</button>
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

        function setStatus(text, cls) {
          statusEl.textContent = text;
          statusEl.className = cls || "";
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
          setStatus("请选择要上传的小票或发票文件。");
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
          btnEl.disabled = true;
          try {
            setStatus("正在上传并校验文件…");
            const data = new FormData();
            data.append("ticket", ticket);
            data.append("file", file, file.name);
            const res = await fetch("/api/web/files/upload-by-ticket", {
              method: "POST",
              headers: { "X-CSRF-Token": csrf, Accept: "application/json" },
              body: data,
            });
            if (!res.ok) {
              const err = await res.json().catch(() => ({}));
              throw new Error(err.error || "upload_failed");
            }
            formEl.hidden = true;
            setStatus("附件上传成功，已自动关联至目标记录。", "ok");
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

function sendAttachmentResponse(
  bytes: Uint8Array,
  mimeType: string,
  filename: string,
  disposition: "attachment" | "inline",
  sha256: string,
): Response {
  return new Response(Uint8Array.from(bytes), {
    status: 200,
    headers: {
      "Content-Type": mimeType,
      "Content-Disposition": buildContentDisposition(disposition, filename),
      "Content-Security-Policy": "default-src 'none'; sandbox",
      "X-Content-Type-Options": "nosniff",
      "Cross-Origin-Resource-Policy": "same-origin",
      "Cache-Control": "private, no-store",
      "Referrer-Policy": "no-referrer",
      "X-Content-SHA256": sha256,
    },
  });
}

export function registerAttachmentRoutes(app: Hono<WebEnv>, deps: AppDeps): void {
  const { clock } = deps;

  const requireObjectStore = (c: WebContext): FileObjectStore => {
    const store = deps.objects ?? c.env.OBJECTS;
    if (!store) throw new AuthError(503, "storage_not_configured");
    return store;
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
      assertCredential: () => assertLiveWebSession(c.env.DB, clock, session.id, session.user.id),
    };
  };

  const patActorOf = (c: WebContext): ActorContext => {
    const principal = c.get("patPrincipal");
    if (!principal) throw new AuthError(401, "unauthorized");
    return {
      db: c.env.DB,
      clock,
      userId: principal.userId,
      credentialNamespace: "pat",
      assertCredential: () => assertPatActive(c.env.DB, principal.credentialId, principal.userId, clock.nowIso()),
    };
  };

  // --- Path A Web Upload Ticket Page (/upload) ---
  app.use("/upload", async (c, next) => {
    c.header("Cache-Control", "no-store");
    c.header("Referrer-Policy", "no-referrer");
    await next();
  });

  app.get("/upload", (c) => {
    verifyRequestOrigin(c);
    if (c.req.header("Authorization")) {
      throw new AuthError(403, "credential_not_allowed");
    }
    const session = readWebSession(c, new Identity(c.env.DB, clock));
    return renderUploadPage(c, session);
  });

  app.all("/upload", (c) => {
    c.header("Allow", "GET");
    return c.json({ error: "method_not_allowed" }, 405);
  });

  // --- Web Attachment API (/api/web/files*) ---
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
    return c.json(inspectUploadTicket(webActorOf(c), body), 200);
  });

  app.post("/api/web/files/upload-by-ticket", async (c) => {
    const { bytes, filename, mimeType, fields } = await readMultipartUpload(c);
    const result = uploadAttachment(
      webActorOf(c),
      requireObjectStore(c),
      { ticket: fields.ticket ?? "", filename, mimeType, bytes },
      quotaOptions(c),
    );
    return c.json(result, 201);
  });

  app.post("/api/web/files", async (c) => {
    const { bytes, filename, mimeType, fields } = await readMultipartUpload(c);
    const target = parseAttachmentTarget(fields);
    const result = uploadAttachment(
      webActorOf(c),
      requireObjectStore(c),
      {
        ...(fields.space_id !== undefined ? { spaceId: fields.space_id } : {}),
        target,
        filename,
        mimeType,
        bytes,
      },
      quotaOptions(c),
    );
    return c.json(result, 201);
  });

  app.get("/api/web/files", (c) => {
    const result = listAttachments(webActorOf(c), {
      ...(c.req.query("space_id") !== undefined ? { space_id: c.req.query("space_id") } : {}),
      target_type: c.req.query("target_type"),
      target_id: c.req.query("target_id"),
      fixed_asset_id: c.req.query("fixed_asset_id"),
    });
    return c.json(result, 200);
  });

  app.get("/api/web/files/:fileId/content", (c) => {
    const disposition = parseDispositionQuery(c.req.query("disposition"));
    const { file, bytes } = readAttachmentContent(webActorOf(c), requireObjectStore(c), c.req.param("fileId"));
    return sendAttachmentResponse(bytes, file.mime_type, file.filename, disposition, file.sha256);
  });

  app.delete("/api/web/files/:fileId", (c) => {
    const result = deleteAttachment(webActorOf(c), requireObjectStore(c), c.req.param("fileId"));
    return c.json(result, 200);
  });

  // --- Path B PAT-Only Attachment API (/api/files*) ---
  const patFileAuthMiddleware = patOnlyMiddleware(clock);
  app.use("/api/files", patFileAuthMiddleware);
  app.use("/api/files/*", patFileAuthMiddleware);

  app.post("/api/files", async (c) => {
    const { bytes, filename, mimeType, fields } = await readMultipartUpload(c);
    const target = parseAttachmentTarget(fields);
    const result = uploadAttachment(
      patActorOf(c),
      requireObjectStore(c),
      {
        ...(fields.space_id !== undefined ? { spaceId: fields.space_id } : {}),
        target,
        filename,
        mimeType,
        bytes,
      },
      quotaOptions(c),
    );
    return c.json(result, 201);
  });

  app.get("/api/files", (c) => {
    const result = listAttachments(patActorOf(c), {
      ...(c.req.query("space_id") !== undefined ? { space_id: c.req.query("space_id") } : {}),
      target_type: c.req.query("target_type"),
      target_id: c.req.query("target_id"),
      fixed_asset_id: c.req.query("fixed_asset_id"),
    });
    return c.json(result, 200);
  });

  app.get("/api/files/:fileId/content", (c) => {
    const disposition = parseDispositionQuery(c.req.query("disposition"));
    const { file, bytes } = readAttachmentContent(patActorOf(c), requireObjectStore(c), c.req.param("fileId"));
    return sendAttachmentResponse(bytes, file.mime_type, file.filename, disposition, file.sha256);
  });

  app.delete("/api/files/:fileId", (c) => {
    const result = deleteAttachment(patActorOf(c), requireObjectStore(c), c.req.param("fileId"));
    return c.json(result, 200);
  });
}
