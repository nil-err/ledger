export type WebAttachmentTargetType = "payment" | "order" | "order_item" | "reimbursement";

export interface WebAttachmentSummary {
  id: string;
  space_id: string;
  filename: string;
  mime_type: string;
  size_bytes: number;
  status: string;
  uploaded_by_user_id: string;
  created_at: string;
  confirmed_at: string | null;
}

interface ListAttachmentsResponse {
  space_id: string;
  target_type: WebAttachmentTargetType;
  target_id: string;
  attachments: WebAttachmentSummary[];
}

interface PresignResponse {
  file: WebAttachmentSummary;
  upload: {
    url: string;
    method: "PUT";
    headers: Record<string, string>;
    expires_at: string;
  };
  reused: boolean;
}

interface DownloadUrlResponse {
  file_id: string;
  space_id: string;
  filename: string;
  mime_type: string;
  size_bytes: number;
  download_url: string;
  expires_at: string;
}

export interface AttachmentUiDeps {
  api<T>(path: string, method?: string, body?: object): Promise<T>;
  inform(text: string, isError?: boolean): void;
}

export interface AttachmentTargetOption {
  targetType: WebAttachmentTargetType;
  targetId: string;
  label: string;
}

export const ATTACHMENT_ERRORS: Readonly<Record<string, string>> = {
  invalid_attachment_target: "附件目标无效。",
  attachment_target_not_found: "未找到要关联的订单或报销单。",
  invalid_upload_ticket: "上传票据格式无效。",
  upload_ticket_not_found: "未找到该上传票据。",
  upload_ticket_forbidden: "该上传票据不属于当前账号。",
  upload_ticket_already_used: "该上传票据已被使用。",
  upload_ticket_expired: "上传票据已过期，请重新申请。",
  upload_ticket_unavailable: "上传票据当前不可用。",
  upload_ticket_metadata_mismatch: "重试上传的文件信息与先前认领记录不一致。",
  invalid_filename: "文件名无效或包含不允许的字符。",
  unsupported_mime_type: "仅支持 JPEG、PNG、WebP、HEIC/HEIF 与 PDF 格式。",
  invalid_file_size: "文件大小无效。",
  file_too_large: "单个附件不可超过 20 MiB。",
  space_storage_quota_exceeded: "空间附件存储配额不足。",
  file_not_found: "未找到该附件。",
  file_not_active: "仅已确认的活跃附件支持预览和下载。",
  file_not_confirmable: "该附件当前无法确认定稿。",
  file_finalization_in_progress: "附件正在定稿中，请稍候。",
  file_not_deletable: "仅活跃附件支持删除。",
  file_confirm_conflict: "附件或空间状态发生变化，确认失败，请重试。",
  file_delete_conflict: "附件或空间状态发生变化，删除失败，请刷新重试。",
  upload_expired: "直传窗口已过期，请重新上传。",
  staging_object_not_found: "对象存储中未找到已上传文件，请重试。",
  staging_object_modified: "暂存文件在定稿前发生变化，请重新上传。",
  file_size_mismatch: "实际上传字节数与声明不一致。",
  invalid_file_content: "文件内容魔数不符合允许的图片或 PDF 格式。",
  mime_magic_mismatch: "文件实际类型与声明格式不符。",
  storage_not_configured: "服务端尚未配置 R2 对象存储凭据。",
  storage_timeout: "对象存储请求超时，请稍后重试。",
  storage_copy_timeout: "附件定稿复制超时，系统将在后台清理未完成对象。",
  storage_copy_failed: "附件定稿复制失败，请稍后重试。",
  storage_unavailable: "对象存储服务暂时不可用。",
};

const MAX_BYTES = 20 * 1024 * 1024;
const ALLOWED_MIMES = new Set([
  "image/jpeg",
  "image/png",
  "image/webp",
  "application/pdf",
  "image/heic",
  "image/heif",
]);
const INLINE_IMG_MIMES = new Set(["image/jpeg", "image/png", "image/webp"]);
const ACCEPT_ATTR = Array.from(ALLOWED_MIMES).join(",");

function node<K extends keyof HTMLElementTagNameMap>(
  tag: K,
  text?: string,
  className?: string,
): HTMLElementTagNameMap[K] {
  const el = document.createElement(tag);
  if (text !== undefined) el.textContent = text;
  if (className) el.className = className;
  return el;
}

function formatBytes(bytes: number): string {
  if (bytes < 1024) return `${bytes} B`;
  if (bytes < 1024 * 1024) return `${(bytes / 1024).toFixed(1)} KB`;
  return `${(bytes / (1024 * 1024)).toFixed(2)} MB`;
}

function inferMimeType(file: File): string {
  const raw = file.type.split(";")[0]?.trim().toLowerCase() ?? "";
  if (ALLOWED_MIMES.has(raw)) return raw;
  const lower = file.name.toLowerCase();
  if (lower.endsWith(".jpg") || lower.endsWith(".jpeg")) return "image/jpeg";
  if (lower.endsWith(".png")) return "image/png";
  if (lower.endsWith(".webp")) return "image/webp";
  if (lower.endsWith(".pdf")) return "application/pdf";
  if (lower.endsWith(".heic")) return "image/heic";
  if (lower.endsWith(".heif")) return "image/heif";
  return raw;
}

export function createAttachmentSection(params: {
  spaceId: string;
  targets: readonly AttachmentTargetOption[];
  title: string;
  deps: AttachmentUiDeps;
}): { element: HTMLElement; ensureLoaded(): Promise<void> } {
  const { spaceId, targets, title, deps } = params;
  const box = node("div", undefined, "detail-box attachment-box");
  const head = node("div", undefined, "bar-header");
  head.append(node("h3", title));

  let activeTarget = targets[0]!;
  if (targets.length > 1) {
    const select = node("select");
    select.setAttribute("aria-label", "附件关联层级");
    for (let i = 0; i < targets.length; i += 1) {
      const opt = node("option", targets[i]!.label);
      opt.value = String(i);
      select.append(opt);
    }
    select.addEventListener("change", () => {
      const idx = Number(select.value);
      const next = targets[idx];
      if (!next) return;
      activeTarget = next;
      previewRegion.replaceChildren();
      previewRegion.hidden = true;
      loaded = false;
      void refresh();
    });
    head.append(select);
  }
  box.append(head);

  const listRegion = node("div", undefined, "attachment-list-region");
  const previewRegion = node("div", undefined, "attachment-preview");
  previewRegion.hidden = true;

  const uploadForm = node("form", undefined, "attachment-upload-form");
  const fileInput = node("input");
  fileInput.type = "file";
  fileInput.accept = ACCEPT_ATTR;
  const uploadBtn = node("button", "直传附件", "primary");
  uploadBtn.type = "submit";
  uploadForm.append(fileInput, uploadBtn);

  box.append(listRegion, previewRegion, uploadForm);

  let loaded = false;
  let seq = 0;

  async function refresh(): Promise<void> {
    const mySeq = ++seq;
    listRegion.replaceChildren(node("p", "正在读取附件…", "muted detail"));
    try {
      const query = new URLSearchParams({
        space_id: spaceId,
        target_type: activeTarget.targetType,
        target_id: activeTarget.targetId,
      });
      const res = await deps.api<ListAttachmentsResponse>(`/api/web/files?${query.toString()}`);
      if (mySeq !== seq) return;
      loaded = true;
      renderRows(res.attachments);
    } catch (error) {
      if (mySeq !== seq) return;
      listRegion.replaceChildren(
        node(
          "p",
          error instanceof Error ? error.message : "读取附件列表失败。",
          "muted detail",
        ),
      );
    }
  }

  function renderRows(attachments: readonly WebAttachmentSummary[]): void {
    if (attachments.length === 0) {
      listRegion.replaceChildren(node("p", "暂无已确认附件。", "muted detail"));
      return;
    }

    const ul = node("ul", undefined, "refund-list attachment-list");
    for (const att of attachments) {
      const li = node("li");
      const info = node(
        "span",
        `${att.filename} · ${att.mime_type} · ${formatBytes(att.size_bytes)}`,
      );
      const controls = node("div", undefined, "actions");

      const previewBtn = node("button", "预览");
      previewBtn.type = "button";
      previewBtn.addEventListener("click", async () => {
        previewBtn.disabled = true;
        try {
          const dl = await deps.api<DownloadUrlResponse>(
            `/api/web/files/${encodeURIComponent(att.id)}/download-url?disposition=inline`,
          );
          if (INLINE_IMG_MIMES.has(att.mime_type)) {
            const img = node("img");
            img.src = dl.download_url;
            img.alt = att.filename;
            img.referrerPolicy = "no-referrer";
            const closeBtn = node("button", "关闭预览");
            closeBtn.type = "button";
            closeBtn.addEventListener("click", () => {
              previewRegion.replaceChildren();
              previewRegion.hidden = true;
            });
            const bar = node("div", undefined, "bar-header");
            bar.append(node("span", `预览：${att.filename}`, "muted detail"), closeBtn);
            previewRegion.replaceChildren(bar, img);
            previewRegion.hidden = false;
          } else {
            window.open(dl.download_url, "_blank", "noopener,noreferrer");
          }
        } catch (error) {
          deps.inform(error instanceof Error ? error.message : "获取预览链接失败。", true);
        } finally {
          previewBtn.disabled = false;
        }
      });

      const downloadBtn = node("button", "下载");
      downloadBtn.type = "button";
      downloadBtn.addEventListener("click", async () => {
        downloadBtn.disabled = true;
        try {
          const dl = await deps.api<DownloadUrlResponse>(
            `/api/web/files/${encodeURIComponent(att.id)}/download-url?disposition=attachment`,
          );
          window.open(dl.download_url, "_blank", "noopener,noreferrer");
        } catch (error) {
          deps.inform(error instanceof Error ? error.message : "获取下载链接失败。", true);
        } finally {
          downloadBtn.disabled = false;
        }
      });

      const deleteBtn = node("button", "删除", "danger");
      deleteBtn.type = "button";
      deleteBtn.addEventListener("click", async () => {
        if (!window.confirm(`删除附件「${att.filename}」？删除后将进入后台回收队列。`)) return;
        deleteBtn.disabled = true;
        try {
          await deps.api(`/api/web/files/${encodeURIComponent(att.id)}`, "DELETE");
          previewRegion.replaceChildren();
          previewRegion.hidden = true;
          deps.inform("附件已删除并进入回收队列。");
          await refresh();
        } catch (error) {
          deps.inform(error instanceof Error ? error.message : "删除附件失败。", true);
          deleteBtn.disabled = false;
        }
      });

      controls.append(previewBtn, downloadBtn, deleteBtn);
      li.append(info, controls);
      ul.append(li);
    }
    listRegion.replaceChildren(ul);
  }

  uploadForm.addEventListener("submit", async (event) => {
    event.preventDefault();
    const file = fileInput.files?.[0];
    if (!file) {
      deps.inform("请先选择要上传的小票或发票文件。", true);
      return;
    }
    if (file.size <= 0 || file.size > MAX_BYTES) {
      deps.inform("文件大小必须在 1 字节至 20 MiB 之间。", true);
      return;
    }
    const mimeType = inferMimeType(file);
    if (!ALLOWED_MIMES.has(mimeType)) {
      deps.inform("仅支持 JPEG、PNG、WebP、HEIC/HEIF 与 PDF 格式。", true);
      return;
    }

    uploadBtn.disabled = true;
    deps.inform("");
    try {
      const presigned = await deps.api<PresignResponse>("/api/web/files/presign", "POST", {
        space_id: spaceId,
        target_type: activeTarget.targetType,
        target_id: activeTarget.targetId,
        filename: file.name,
        mime_type: mimeType,
        size_bytes: file.size,
      });

      const putResponse = await fetch(presigned.upload.url, {
        method: "PUT",
        headers: {
          "Content-Type": presigned.upload.headers["Content-Type"] ?? mimeType,
          "If-None-Match": presigned.upload.headers["If-None-Match"] ?? "*",
        },
        body: file,
        referrerPolicy: "no-referrer",
      });
      if (!putResponse.ok) {
        throw new Error(`直传对象存储失败（HTTP ${putResponse.status}）。`);
      }

      await deps.api(`/api/web/files/${encodeURIComponent(presigned.file.id)}/confirm`, "POST", {});
      fileInput.value = "";
      deps.inform(`附件「${file.name}」已直传并确认定稿。`);
      await refresh();
    } catch (error) {
      deps.inform(error instanceof Error ? error.message : "附件上传失败，请稍后重试。", true);
    } finally {
      uploadBtn.disabled = false;
    }
  });

  return {
    element: box,
    async ensureLoaded() {
      if (loaded) return;
      await refresh();
    },
  };
}
