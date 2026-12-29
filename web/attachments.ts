import { formatBytes, node } from "./ui";

export type WebAttachmentTargetType = "payment" | "order" | "order_item" | "reimbursement" | "fixed_asset";

export interface WebAttachmentSummary {
  id: string;
  space_id: string;
  filename: string;
  mime_type: string;
  size_bytes: number;
  sha256: string;
  uploaded_by_user_id: string;
  created_at: string;
}

interface ListAttachmentsResponse {
  space_id: string;
  target_type: WebAttachmentTargetType;
  target_id: string;
  attachments: WebAttachmentSummary[];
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
  invalid_attachment_target: "附件关联目标无效。",
  attachment_target_not_found: "未找到要关联的订单、资产或报销单。",
  invalid_upload_ticket: "上传凭证无效，请重试。",
  upload_ticket_not_found: "未找到该上传凭证，请重新上传。",
  upload_ticket_forbidden: "该上传凭证不属于当前账号。",
  upload_ticket_already_used: "该上传凭证已被使用，请重新上传。",
  upload_ticket_expired: "上传凭证已过期，请重新上传。",
  upload_ticket_unavailable: "当前暂无法上传，请稍后重试。",
  invalid_filename: "文件名无效或包含不支持的字符。",
  unsupported_mime_type: "仅支持 JPEG、PNG、WebP、HEIC/HEIF 与 PDF 格式。",
  invalid_file_size: "文件大小无效。",
  file_too_large: "单个附件不能超过 20 MiB。",
  space_storage_quota_exceeded: "当前空间附件容量已满。",
  file_not_found: "未找到该附件。",
  invalid_file_content: "文件实际格式与扩展名不符，请上传真实图片或 PDF。",
  mime_magic_mismatch: "文件实际类型与扩展名不符，请检查后重试。",
  storage_not_configured: "服务端尚未开启附件存储，请联系管理员。",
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
  const box = node("div", undefined, "detail-section attachment-box");
  const head = node("div", undefined, "bar-header");
  head.append(node("h3", title));

  let activeTarget = targets[0]!;
  if (targets.length > 1) {
    const select = node("select");
    select.setAttribute("aria-label", "附件关联位置");
    for (let i = 0; i < targets.length; i += 1) {
      select.add(new Option(targets[i]!.label, String(i)));
    }
    select.addEventListener("change", () => {
      const next = targets[Number(select.value)];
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
  const uploadBtn = node("button", "上传附件", "primary");
  uploadBtn.type = "submit";
  uploadForm.append(fileInput, uploadBtn);
  uploadForm.addEventListener("dragover", event => event.preventDefault());
  uploadForm.addEventListener("drop", event => {
    event.preventDefault();
    if (event.dataTransfer?.files.length === 1) fileInput.files = event.dataTransfer.files;
    else deps.inform("请每次拖入一个附件。", true);
  });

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
        node("p", error instanceof Error ? error.message : "读取附件失败。", "muted detail"),
      );
    }
  }

  function renderRows(attachments: readonly WebAttachmentSummary[]): void {
    if (attachments.length === 0) {
      listRegion.replaceChildren(node("p", "暂无附件。", "muted detail"));
      return;
    }

    const ul = node("ul", undefined, "refund-list attachment-list");
    for (const att of attachments) {
      const li = node("li");
      const info = node("span", `${att.filename} · ${formatBytes(att.size_bytes)}`);
      const controls = node("div", undefined, "actions");

      const contentUrl = (disposition: "inline" | "attachment") =>
        `/api/web/files/${encodeURIComponent(att.id)}/content?disposition=${disposition}`;

      const previewBtn = node("button", "预览");
      previewBtn.type = "button";
      previewBtn.addEventListener("click", () => {
        const url = contentUrl("inline");
        if (INLINE_IMG_MIMES.has(att.mime_type)) {
          const img = node("img");
          img.src = url;
          img.alt = att.filename;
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
          window.open(url, "_blank", "noopener,noreferrer");
        }
      });

      const downloadBtn = node("button", "下载");
      downloadBtn.type = "button";
      downloadBtn.addEventListener("click", () => {
        window.open(contentUrl("attachment"), "_blank", "noopener,noreferrer");
      });

      const deleteBtn = node("button", "删除", "danger");
      deleteBtn.type = "button";
      deleteBtn.addEventListener("click", async () => {
        if (!window.confirm(`删除附件「${att.filename}」？删除后不可恢复。`)) return;
        deleteBtn.disabled = true;
        try {
          await deps.api(`/api/web/files/${encodeURIComponent(att.id)}`, "DELETE");
          previewRegion.replaceChildren();
          previewRegion.hidden = true;
          deps.inform("附件已删除。");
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
      deps.inform("附件大小需在 1 字节至 20 MiB 之间。", true);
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
      const formData = new FormData();
      formData.set("space_id", spaceId);
      formData.set("target_type", activeTarget.targetType);
      formData.set("target_id", activeTarget.targetId);
      formData.set("file", file, file.name);
      await deps.api("/api/web/files", "POST", formData);
      fileInput.value = "";
      deps.inform(`附件「${file.name}」已上传保存。`);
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
