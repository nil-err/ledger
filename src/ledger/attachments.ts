import { hashToken, randomToken, TOKEN_PATTERN } from "../auth/crypto";
import { AuthError, guardedBatch } from "../auth/identity";
import { spaceWriteGuard } from "../auth/spaces";
import { normalizeUtcTimestamp, type ClockPort, type UtcTimestamp } from "../platform/clock";
import { batchGuardStatement, isBatchGuardConflictError } from "../platform/d1";
import { ObjectStorageError, type ObjectStoragePort, type PresignedPutResult } from "../platform/object-storage";
import { resolveActiveSpace, type ActorContext } from "./dictionaries";

export const MAX_ATTACHMENT_SIZE_BYTES = 20 * 1024 * 1024; // 20 MiB
export const UPLOAD_TICKET_TTL_SECONDS = 15 * 60;
export const PRESIGN_PUT_TTL_SECONDS = 5 * 60;
export const PRESIGN_GET_TTL_SECONDS = 2 * 60;
export const PENDING_GC_GRACE_SECONDS = 5 * 60;
export const FINALIZING_GC_GRACE_SECONDS = 5 * 60;
export const COPY_OBJECT_TIMEOUT_MS = 15_000;
export const GC_LEASE_SECONDS = 2 * 60;
export const VERIFY_DELETE_DELAY_SECONDS = 15 * 60;
export const GC_MAX_ATTEMPTS = 10;

export const ALLOWED_ATTACHMENT_MIMES = [
  "image/jpeg",
  "image/png",
  "image/webp",
  "application/pdf",
  "image/heic",
  "image/heif",
] as const;
export type AllowedAttachmentMime = (typeof ALLOWED_ATTACHMENT_MIMES)[number];

export const ATTACHMENT_TARGET_TYPES = [
  "payment",
  "order",
  "order_item",
  "reimbursement",
] as const;
export type AttachmentTargetType = (typeof ATTACHMENT_TARGET_TYPES)[number];

export type UploadTicketChannel = "web_ticket" | "pat_direct";
export type FileStatus = "pending" | "finalizing" | "active" | "expired" | "deleting" | "deleted";
export type FileGcReason =
  | "pending_expired"
  | "file_deleted"
  | "space_dissolved"
  | "staging_sealed"
  | "confirm_failed_final"
  | "verify_delete";
export type FileGcStatus = "queued" | "processing" | "done" | "dead_letter";

export interface AttachmentTarget {
  readonly targetType: AttachmentTargetType;
  readonly targetId: string;
}

export interface AttachmentSummary {
  readonly id: string;
  readonly space_id: string;
  readonly filename: string;
  readonly mime_type: AllowedAttachmentMime;
  readonly size_bytes: number;
  readonly status: FileStatus;
  readonly uploaded_by_user_id: string;
  readonly created_at: UtcTimestamp;
  readonly confirmed_at: UtcTimestamp | null;
}

export interface CreateUploadTicketResult {
  readonly space_id: string;
  readonly target_type: AttachmentTargetType;
  readonly target_id: string;
  readonly ticket_id: string;
  readonly upload_url: string;
  readonly expires_at: UtcTimestamp;
  readonly max_size_bytes: number;
  readonly allowed_mime_types: readonly AllowedAttachmentMime[];
}

export interface InspectUploadTicketResult {
  readonly ticket_id: string;
  readonly space_id: string;
  readonly space_name: string;
  readonly target_type: AttachmentTargetType;
  readonly target_id: string;
  readonly target_label: string;
  readonly expires_at: UtcTimestamp;
  readonly claimed_file_id: string | null;
  readonly max_size_bytes: number;
  readonly allowed_mime_types: readonly AllowedAttachmentMime[];
}

export interface PresignedUploadResponse {
  readonly file: AttachmentSummary;
  readonly upload: {
    readonly url: string;
    readonly method: "PUT";
    readonly headers: Readonly<Record<string, string>>;
    readonly expires_at: UtcTimestamp;
  };
  readonly reused: boolean;
}

export interface ConfirmUploadResult {
  readonly attachment: AttachmentSummary;
  readonly target_type: AttachmentTargetType;
  readonly target_id: string;
  readonly already_confirmed: boolean;
}

export interface PresignedDownloadResponse {
  readonly file_id: string;
  readonly space_id: string;
  readonly filename: string;
  readonly mime_type: AllowedAttachmentMime;
  readonly size_bytes: number;
  readonly download_url: string;
  readonly expires_at: UtcTimestamp;
}

export interface ListAttachmentsResult {
  readonly space_id: string;
  readonly target_type: AttachmentTargetType;
  readonly target_id: string;
  readonly attachments: readonly AttachmentSummary[];
}

export interface DeleteAttachmentResult {
  readonly file_id: string;
  readonly space_id: string;
  readonly status: "deleting" | "deleted";
  readonly already_deleted: boolean;
}

export interface FileGcJobSummary {
  readonly id: string;
  readonly space_id: string;
  readonly file_id: string | null;
  readonly r2_key: string;
  readonly reason: FileGcReason;
  readonly status: FileGcStatus;
  readonly not_before_at: UtcTimestamp;
  readonly leased_until: UtcTimestamp | null;
  readonly attempt_count: number;
  readonly max_attempts: number;
  readonly last_error: string | null;
  readonly created_at: UtcTimestamp;
  readonly updated_at: UtcTimestamp;
}

export interface RunFileGcOptions {
  readonly batchLimit?: number;
}

export interface RunFileGcResult {
  readonly swept_pending: number;
  readonly swept_finalizing: number;
  readonly claimed: number;
  readonly succeeded: number;
  readonly failed: number;
  readonly dead_lettered: number;
  readonly skipped_active: number;
  readonly verify_delete_scheduled: number;
}

export interface AttachmentWriteOptions {
  readonly quotaOverrideBytes?: number | null;
}

interface FileRow {
  id: string;
  space_id: string;
  uploaded_by_user_id: string;
  staging_r2_key: string;
  final_r2_key: string | null;
  r2_key: string;
  filename: string;
  mime_type: string;
  size_bytes: number;
  sha256: string | null;
  status: FileStatus;
  put_url_expires_at: string;
  confirm_started_at: string | null;
  version: number;
  last_write_token: string;
  created_at: string;
  confirmed_at: string | null;
  deleted_at: string | null;
}

interface UploadTicketRow {
  id: string;
  channel: UploadTicketChannel;
  space_id: string;
  user_id: string;
  payment_id: string | null;
  order_id: string | null;
  order_item_id: string | null;
  reimbursement_id: string | null;
  claimed_file_id: string | null;
  claimed_at: string | null;
  expires_at: string;
  used_at: string | null;
  created_at: string;
}

interface ConfirmLookupRow extends FileRow {
  ticket_id: string;
  ticket_channel: UploadTicketChannel;
  ticket_user_id: string;
  payment_id: string | null;
  order_id: string | null;
  order_item_id: string | null;
  reimbursement_id: string | null;
  ticket_expires_at: string;
  ticket_used_at: string | null;
}

interface FileGcJobRow {
  id: string;
  space_id: string;
  file_id: string | null;
  r2_key: string;
  reason: FileGcReason;
  not_before_at: string;
  status: FileGcStatus;
  claim_token: string | null;
  leased_until: string | null;
  attempt_count: number;
  max_attempts: number;
  last_error: string | null;
  created_at: string;
  updated_at: string;
}

export const requestAttachmentUploadInputSchema = {
  type: "object",
  properties: {
    action: { type: "string", enum: ["create_ticket", "list"] },
    space_id: { type: "string" },
    target_type: { type: "string", enum: [...ATTACHMENT_TARGET_TYPES] },
    target_id: { type: "string" },
  },
  required: ["target_type", "target_id"],
  additionalProperties: false,
} as const;

const CONTROL_OR_SEP_RE = /[\x00-\x1f\x7f/\\]/;
const ALLOWED_MIME_SET = new Set<string>(ALLOWED_ATTACHMENT_MIMES);
const ALLOWED_TARGET_SET = new Set<string>(ATTACHMENT_TARGET_TYPES);

export function parseQuotaOverrideBytes(raw: string | undefined): number | null {
  if (raw === undefined || raw.trim() === "") return null;
  if (!/^\d+$/.test(raw.trim())) return null;
  const parsed = Number(raw.trim());
  if (!Number.isSafeInteger(parsed) || parsed <= 0) return null;
  return parsed;
}

function errorMessageOf(error: unknown): string {
  if (error instanceof Error) {
    return error.cause instanceof Error ? `${error.message} | ${error.cause.message}` : error.message;
  }
  return String(error);
}

function stagingKeyFor(spaceId: string, fileId: string): string {
  return `spaces/${spaceId}/staging/${fileId}`;
}

function finalKeyFor(spaceId: string, fileId: string): string {
  return `spaces/${spaceId}/final/${fileId}`;
}

export function parseAttachmentTarget(input: Record<string, unknown>): AttachmentTarget {
  const rawType = input.target_type;
  const rawId = input.target_id;
  if (typeof rawType !== "string" || !ALLOWED_TARGET_SET.has(rawType)) {
    throw new AuthError(400, "invalid_attachment_target");
  }
  if (typeof rawId !== "string" || !rawId.trim() || rawId.trim().length > 128) {
    throw new AuthError(400, "invalid_attachment_target");
  }
  return {
    targetType: rawType as AttachmentTargetType,
    targetId: rawId.trim(),
  };
}

function targetToColumns(target: AttachmentTarget): {
  paymentId: string | null;
  orderId: string | null;
  orderItemId: string | null;
  reimbursementId: string | null;
} {
  return {
    paymentId: target.targetType === "payment" ? target.targetId : null,
    orderId: target.targetType === "order" ? target.targetId : null,
    orderItemId: target.targetType === "order_item" ? target.targetId : null,
    reimbursementId: target.targetType === "reimbursement" ? target.targetId : null,
  };
}

function targetFromColumns(row: {
  payment_id: string | null;
  order_id: string | null;
  order_item_id: string | null;
  reimbursement_id: string | null;
}): AttachmentTarget {
  if (row.payment_id) return { targetType: "payment", targetId: row.payment_id };
  if (row.order_id) return { targetType: "order", targetId: row.order_id };
  if (row.order_item_id) return { targetType: "order_item", targetId: row.order_item_id };
  if (row.reimbursement_id) return { targetType: "reimbursement", targetId: row.reimbursement_id };
  throw new Error("Upload ticket or file link missing target column");
}

function parseFilename(value: unknown): string {
  if (typeof value !== "string") throw new AuthError(400, "invalid_filename");
  const trimmed = value.trim();
  if (!trimmed || trimmed.length > 255 || CONTROL_OR_SEP_RE.test(trimmed)) {
    throw new AuthError(400, "invalid_filename");
  }
  return trimmed;
}

function parseMimeType(value: unknown): AllowedAttachmentMime {
  if (typeof value !== "string") throw new AuthError(415, "unsupported_mime_type");
  const normalized = value.split(";")[0]?.trim().toLowerCase() ?? "";
  if (!ALLOWED_MIME_SET.has(normalized)) {
    throw new AuthError(415, "unsupported_mime_type");
  }
  return normalized as AllowedAttachmentMime;
}

function parseSizeBytes(value: unknown): number {
  if (typeof value !== "number" || !Number.isSafeInteger(value) || value <= 0) {
    throw new AuthError(400, "invalid_file_size");
  }
  if (value > MAX_ATTACHMENT_SIZE_BYTES) {
    throw new AuthError(413, "file_too_large");
  }
  return value;
}

function parseFileId(value: string): string {
  const trimmed = value.trim();
  if (!trimmed || trimmed.length > 128) {
    throw new AuthError(400, "invalid_file_id");
  }
  return trimmed;
}

function parseRawTicket(value: unknown): string {
  if (typeof value !== "string" || !TOKEN_PATTERN.test(value.trim())) {
    throw new AuthError(400, "invalid_upload_ticket");
  }
  return value.trim();
}

function toFileSummary(row: FileRow): AttachmentSummary {
  return {
    id: row.id,
    space_id: row.space_id,
    filename: row.filename,
    mime_type: row.mime_type as AllowedAttachmentMime,
    size_bytes: row.size_bytes,
    status: row.status,
    uploaded_by_user_id: row.uploaded_by_user_id,
    created_at: row.created_at,
    confirmed_at: row.confirmed_at,
  };
}

function toGcJobSummary(row: FileGcJobRow): FileGcJobSummary {
  return {
    id: row.id,
    space_id: row.space_id,
    file_id: row.file_id,
    r2_key: row.r2_key,
    reason: row.reason,
    status: row.status,
    not_before_at: row.not_before_at,
    leased_until: row.leased_until,
    attempt_count: row.attempt_count,
    max_attempts: row.max_attempts,
    last_error: row.last_error,
    created_at: row.created_at,
    updated_at: row.updated_at,
  };
}

function readAscii(bytes: Uint8Array, start: number, length: number): string {
  let out = "";
  for (let i = start; i < start + length && i < bytes.length; i += 1) {
    out += String.fromCharCode(bytes[i]!);
  }
  return out;
}

function readUint32BE(bytes: Uint8Array, offset: number): number {
  return (
    ((bytes[offset]! << 24) >>> 0) +
    (bytes[offset + 1]! << 16) +
    (bytes[offset + 2]! << 8) +
    bytes[offset + 3]!
  );
}

const HEIC_BRANDS = new Set(["heic", "heix", "hevc", "hevx"]);
const HEIF_BRANDS = new Set(["mif1", "msf1", "heif"]);

export type DetectedMagicKind =
  | "image/jpeg"
  | "image/png"
  | "image/webp"
  | "application/pdf"
  | "image/heic"
  | "image/heif";

/**
 * Inspects file header magic bytes strictly against the allowed receipt/invoice whitelist
 * (JPEG, PNG, WebP, PDF, HEIC/HEIF). Rejects SVG, HTML, scripts, XML, and unknown formats.
 */
export function detectAllowedMimeFromBytes(bytes: Uint8Array): DetectedMagicKind | null {
  if (bytes.byteLength < 3) return null;

  // JPEG: FF D8 FF
  if (bytes[0] === 0xff && bytes[1] === 0xd8 && bytes[2] === 0xff) {
    return "image/jpeg";
  }

  // PNG: 89 50 4E 47 0D 0A 1A 0A
  if (
    bytes.byteLength >= 8 &&
    bytes[0] === 0x89 &&
    bytes[1] === 0x50 &&
    bytes[2] === 0x4e &&
    bytes[3] === 0x47 &&
    bytes[4] === 0x0d &&
    bytes[5] === 0x0a &&
    bytes[6] === 0x1a &&
    bytes[7] === 0x0a
  ) {
    return "image/png";
  }

  // WebP: RIFF <4 bytes> WEBP
  if (
    bytes.byteLength >= 12 &&
    readAscii(bytes, 0, 4) === "RIFF" &&
    readAscii(bytes, 8, 4) === "WEBP"
  ) {
    return "image/webp";
  }

  // PDF: %PDF-
  if (bytes.byteLength >= 5 && readAscii(bytes, 0, 5) === "%PDF-") {
    return "application/pdf";
  }

  // HEIC / HEIF: ISO BMFF `ftyp` box
  if (bytes.byteLength >= 12 && readAscii(bytes, 4, 4) === "ftyp") {
    const rawBoxSize = readUint32BE(bytes, 0);
    const boxEnd =
      rawBoxSize >= 12 && rawBoxSize <= bytes.byteLength
        ? rawBoxSize
        : Math.min(bytes.byteLength, 64);
    const majorBrand = readAscii(bytes, 8, 4);
    const brands = new Set<string>([majorBrand]);
    for (let offset = 16; offset + 4 <= boxEnd; offset += 4) {
      brands.add(readAscii(bytes, offset, 4));
    }

    let hasHeic = false;
    let hasHeif = false;
    for (const brand of brands) {
      if (HEIC_BRANDS.has(brand)) hasHeic = true;
      if (HEIF_BRANDS.has(brand)) hasHeif = true;
    }

    if (hasHeic) return "image/heic";
    if (hasHeif) return "image/heif";
  }

  return null;
}

export function isMimeCompatibleWithDetected(
  declared: AllowedAttachmentMime,
  detected: DetectedMagicKind,
): boolean {
  if (declared === detected) return true;
  if (detected === "image/heic" && declared === "image/heif") return true;
  return false;
}

function attachmentTargetWriteGuard(db: D1Database, space: string, target: AttachmentTarget) {
  const table = { payment: "payments", order: "orders", order_item: "order_items", reimbursement: "reimbursements" }[target.targetType];
  const notRollingBack = target.targetType === "reimbursement" ? "" : `AND NOT EXISTS (
    SELECT 1 FROM import_batches b WHERE b.space_id = t.space_id AND b.id = t.import_batch_id AND b.status = 'rolling_back'
  )`;
  return batchGuardStatement(db, `EXISTS (SELECT 1 FROM ${table} t WHERE t.space_id = ? AND t.id = ? ${notRollingBack})`,
    [space, target.targetId]);
}

async function assertTargetExistsInSpace(
  db: D1Database,
  spaceId: string,
  target: AttachmentTarget,
): Promise<string> {
  switch (target.targetType) {
    case "payment": {
      const row = await db
        .prepare("SELECT id, paid_on, currency, amount_cents FROM payments WHERE space_id = ? AND id = ?")
        .bind(spaceId, target.targetId)
        .first<{ id: string; paid_on: string; currency: string; amount_cents: number }>();
      if (!row) throw new AuthError(404, "attachment_target_not_found");
      return `支付记录 (${row.paid_on} · ${row.currency})`;
    }
    case "order": {
      const row = await db
        .prepare("SELECT id, merchant_name, ordered_on FROM orders WHERE space_id = ? AND id = ?")
        .bind(spaceId, target.targetId)
        .first<{ id: string; merchant_name: string; ordered_on: string }>();
      if (!row) throw new AuthError(404, "attachment_target_not_found");
      return `订单：${row.merchant_name} (${row.ordered_on})`;
    }
    case "order_item": {
      const row = await db
        .prepare("SELECT id, title FROM order_items WHERE space_id = ? AND id = ?")
        .bind(spaceId, target.targetId)
        .first<{ id: string; title: string }>();
      if (!row) throw new AuthError(404, "attachment_target_not_found");
      return `消费明细：${row.title}`;
    }
    case "reimbursement": {
      const row = await db
        .prepare("SELECT id, title, status FROM reimbursements WHERE space_id = ? AND id = ?")
        .bind(spaceId, target.targetId)
        .first<{ id: string; title: string; status: string }>();
      if (!row) throw new AuthError(404, "attachment_target_not_found");
      return `报销单：${row.title}`;
    }
  }
}

async function checkSpaceQuotaUsage(
  db: D1Database,
  spaceId: string,
  nowMs: number,
  quotaOverrideBytes: number | null,
): Promise<{ usedBytes: number; quotaBytes: number }> {
  const nowIso = normalizeUtcTimestamp(nowMs);
  const finalizingCutoff = normalizeUtcTimestamp(nowMs - FINALIZING_GC_GRACE_SECONDS * 1000);
  const row = await db
    .prepare(
      `SELECT
         COALESCE((
           SELECT SUM(f.size_bytes)
           FROM files f
           WHERE f.space_id = s.id
             AND (
               f.status = 'active'
               OR (f.status = 'pending' AND f.put_url_expires_at > ?)
               OR (f.status = 'finalizing' AND f.confirm_started_at > ?)
             )
         ), 0) AS used_bytes,
         COALESCE(?, s.storage_quota_bytes) AS quota_bytes
       FROM spaces s
       WHERE s.id = ?`,
    )
    .bind(nowIso, finalizingCutoff, quotaOverrideBytes, spaceId)
    .first<{ used_bytes: number; quota_bytes: number }>();

  if (!row) throw new AuthError(403, "space_access_required");
  return { usedBytes: row.used_bytes, quotaBytes: row.quota_bytes };
}

function quotaConditionSql(): string {
  return `(
    SELECT COALESCE(SUM(f.size_bytes), 0)
    FROM files f
    WHERE f.space_id = ?
      AND (
        f.status = 'active'
        OR (f.status = 'pending' AND f.put_url_expires_at > ?)
        OR (f.status = 'finalizing' AND f.confirm_started_at > ?)
      )
  ) <= COALESCE(?, (SELECT storage_quota_bytes FROM spaces WHERE id = ?))`;
}

function formatPresignedUpload(
  file: AttachmentSummary,
  presigned: PresignedPutResult,
  expiresAt: UtcTimestamp,
  reused: boolean,
): PresignedUploadResponse {
  return {
    file,
    upload: {
      url: presigned.url,
      method: presigned.method,
      headers: presigned.headers,
      expires_at: expiresAt,
    },
    reused,
  };
}

/**
 * Path A (MCP): issues a short-lived single-use Web upload ticket (`/upload?ticket=...`).
 * Never writes to `idempotency_records` and never logs the raw ticket.
 */
export async function createUploadTicket(
  actor: ActorContext,
  publicOrigin: string,
  input: Record<string, unknown>,
): Promise<CreateUploadTicketResult> {
  const space = await resolveActiveSpace(actor.db, actor.userId, input.space_id);
  const target = parseAttachmentTarget(input);
  await assertTargetExistsInSpace(actor.db, space.id, target);

  const ticketId = crypto.randomUUID();
  const rawTicket = randomToken();
  const tokenHash = await hashToken(rawTicket);
  const nowMs = actor.clock.nowMs();
  const nowIso = normalizeUtcTimestamp(nowMs);
  const expiresAt = normalizeUtcTimestamp(nowMs + UPLOAD_TICKET_TTL_SECONDS * 1000);
  const cols = targetToColumns(target);

  try {
    await guardedBatch(
      actor.db,
      [
        actor.credentialGuard(),
        spaceWriteGuard(actor.db, space.id, actor.userId),
        attachmentTargetWriteGuard(actor.db, space.id, target),
        actor.db
          .prepare(
            `INSERT INTO upload_tickets (
               id, channel, token_hash, space_id, user_id,
               payment_id, order_id, order_item_id, reimbursement_id,
               expires_at, created_at
             ) VALUES (?, 'web_ticket', ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
          )
          .bind(
            ticketId,
            tokenHash,
            space.id,
            actor.userId,
            cols.paymentId,
            cols.orderId,
            cols.orderItemId,
            cols.reimbursementId,
            expiresAt,
            nowIso,
          ),
      ],
      new AuthError(409, "space_access_changed"),
    );
  } catch (error) {
    if (error instanceof AuthError) throw error;
    if (errorMessageOf(error).includes("FOREIGN KEY constraint failed")) {
      throw new AuthError(404, "attachment_target_not_found");
    }
    throw error;
  }

  return {
    space_id: space.id,
    target_type: target.targetType,
    target_id: target.targetId,
    ticket_id: ticketId,
    upload_url: `${publicOrigin}/upload?ticket=${rawTicket}`,
    expires_at: expiresAt,
    max_size_bytes: MAX_ATTACHMENT_SIZE_BYTES,
    allowed_mime_types: ALLOWED_ATTACHMENT_MIMES,
  };
}

/**
 * Path A (`/upload` page): validates a Web upload ticket and returns safe metadata about
 * its Space and bound target so the user sees what they are attaching to before uploading.
 */
export async function inspectUploadTicket(
  actor: ActorContext,
  input: Record<string, unknown>,
): Promise<InspectUploadTicketResult> {
  const rawTicket = parseRawTicket(input.ticket);
  const tokenHash = await hashToken(rawTicket);
  const ticket = await actor.db
    .prepare(
      `SELECT id, channel, space_id, user_id, payment_id, order_id, order_item_id, reimbursement_id,
              claimed_file_id, claimed_at, expires_at, used_at, created_at
       FROM upload_tickets
       WHERE token_hash = ? AND channel = 'web_ticket'`,
    )
    .bind(tokenHash)
    .first<UploadTicketRow>();

  if (!ticket) throw new AuthError(404, "upload_ticket_not_found");
  if (ticket.user_id !== actor.userId) throw new AuthError(403, "upload_ticket_forbidden");

  const space = await resolveActiveSpace(actor.db, actor.userId, ticket.space_id);
  const nowIso = actor.clock.nowIso();
  if (ticket.used_at !== null) throw new AuthError(409, "upload_ticket_already_used");
  if (ticket.expires_at <= nowIso) throw new AuthError(410, "upload_ticket_expired");

  const target = targetFromColumns(ticket);
  const targetLabel = await assertTargetExistsInSpace(actor.db, space.id, target);

  return {
    ticket_id: ticket.id,
    space_id: space.id,
    space_name: space.name,
    target_type: target.targetType,
    target_id: target.targetId,
    target_label: targetLabel,
    expires_at: ticket.expires_at,
    claimed_file_id: ticket.claimed_file_id,
    max_size_bytes: MAX_ATTACHMENT_SIZE_BYTES,
    allowed_mime_types: ALLOWED_ATTACHMENT_MIMES,
  };
}

/**
 * Path A (`POST /api/web/files/presign-by-ticket`):
 * Atomically writes a `pending` file row, checks Space active + Membership + quota,
 * and claims the single-use `web_ticket` in one `db.batch()`.
 * Re-calling with the same ticket safely reuses the already-claimed `pending` `file_id`.
 */
export async function claimTicketAndPresign(
  actor: ActorContext,
  objectStorage: ObjectStoragePort,
  input: Record<string, unknown>,
  options: AttachmentWriteOptions = {},
): Promise<PresignedUploadResponse> {
  const rawTicket = parseRawTicket(input.ticket);
  const filename = parseFilename(input.filename);
  const mimeType = parseMimeType(input.mime_type);
  const sizeBytes = parseSizeBytes(input.size_bytes);
  const quotaOverride = options.quotaOverrideBytes ?? null;

  const tokenHash = await hashToken(rawTicket);
  const ticket = await actor.db
    .prepare(
      `SELECT id, channel, space_id, user_id, payment_id, order_id, order_item_id, reimbursement_id,
              claimed_file_id, claimed_at, expires_at, used_at, created_at
       FROM upload_tickets
       WHERE token_hash = ? AND channel = 'web_ticket'`,
    )
    .bind(tokenHash)
    .first<UploadTicketRow>();

  if (!ticket) throw new AuthError(404, "upload_ticket_not_found");
  if (ticket.user_id !== actor.userId) throw new AuthError(403, "upload_ticket_forbidden");

  await resolveActiveSpace(actor.db, actor.userId, ticket.space_id);

  const nowMs = actor.clock.nowMs();
  const nowIso = normalizeUtcTimestamp(nowMs);
  if (ticket.used_at !== null) throw new AuthError(409, "upload_ticket_already_used");
  if (ticket.expires_at <= nowIso) throw new AuthError(410, "upload_ticket_expired");

  const reuseClaimed = async (claimedFileId: string): Promise<PresignedUploadResponse> => {
    const existing = await actor.db
      .prepare("SELECT * FROM files WHERE space_id = ? AND id = ?")
      .bind(ticket.space_id, claimedFileId)
      .first<FileRow>();
    if (!existing) throw new AuthError(409, "upload_ticket_unavailable");
    if (existing.status === "active") throw new AuthError(409, "upload_ticket_already_used");
    if (existing.status === "finalizing") throw new AuthError(409, "file_finalization_in_progress");
    if (existing.status !== "pending" || existing.put_url_expires_at <= nowIso) {
      throw new AuthError(409, "upload_expired");
    }
    if (
      existing.filename !== filename ||
      existing.mime_type !== mimeType ||
      existing.size_bytes !== sizeBytes
    ) {
      throw new AuthError(409, "upload_ticket_metadata_mismatch");
    }
    const remainingSeconds = Math.max(
      1,
      Math.min(
        PRESIGN_PUT_TTL_SECONDS,
        Math.floor((Date.parse(existing.put_url_expires_at) - nowMs) / 1000),
      ),
    );
    const presigned = await objectStorage.presignPut({
      key: existing.staging_r2_key,
      contentLength: existing.size_bytes,
      contentType: existing.mime_type,
      expiresInSeconds: remainingSeconds,
      ifNoneMatch: "*",
    });
    return formatPresignedUpload(toFileSummary(existing), presigned, presigned.expiresAt, true);
  };

  if (ticket.claimed_file_id !== null) {
    return reuseClaimed(ticket.claimed_file_id);
  }

  const preflightQuota = await checkSpaceQuotaUsage(actor.db, ticket.space_id, nowMs, quotaOverride);
  if (preflightQuota.usedBytes + sizeBytes > preflightQuota.quotaBytes) {
    throw new AuthError(413, "space_storage_quota_exceeded");
  }

  const fileId = crypto.randomUUID();
  const stagingKey = stagingKeyFor(ticket.space_id, fileId);
  const putUrlExpiresAt = normalizeUtcTimestamp(nowMs + PRESIGN_PUT_TTL_SECONDS * 1000);
  const finalizingCutoff = normalizeUtcTimestamp(nowMs - FINALIZING_GC_GRACE_SECONDS * 1000);

  try {
    await actor.db.batch([
      actor.credentialGuard(),
      spaceWriteGuard(actor.db, ticket.space_id, actor.userId),
      actor.db
        .prepare(
          `INSERT INTO files (
             id, space_id, uploaded_by_user_id, staging_r2_key, final_r2_key, r2_key,
             filename, mime_type, size_bytes, status, put_url_expires_at, created_at
           ) VALUES (?, ?, ?, ?, NULL, ?, ?, ?, ?, 'pending', ?, ?)`,
        )
        .bind(
          fileId,
          ticket.space_id,
          actor.userId,
          stagingKey,
          stagingKey,
          filename,
          mimeType,
          sizeBytes,
          putUrlExpiresAt,
          nowIso,
        ),
      actor.db
        .prepare(
          `UPDATE upload_tickets
           SET claimed_file_id = ?, claimed_at = ?
           WHERE id = ? AND space_id = ? AND user_id = ? AND channel = 'web_ticket'
             AND used_at IS NULL AND expires_at > ? AND claimed_file_id IS NULL`,
        )
        .bind(fileId, nowIso, ticket.id, ticket.space_id, actor.userId, nowIso),
      batchGuardStatement(
        actor.db,
        `EXISTS (
           SELECT 1 FROM upload_tickets
           WHERE id = ? AND space_id = ? AND user_id = ?
             AND claimed_file_id = ? AND used_at IS NULL AND expires_at > ?
         ) AND ${quotaConditionSql()}`,
        [
          ticket.id,
          ticket.space_id,
          actor.userId,
          fileId,
          nowIso,
          ticket.space_id,
          nowIso,
          finalizingCutoff,
          quotaOverride,
          ticket.space_id,
        ],
      ),
    ]);
  } catch (error) {
    if (isBatchGuardConflictError(error)) {
      const reloaded = await actor.db
        .prepare("SELECT claimed_file_id, used_at, expires_at FROM upload_tickets WHERE id = ?")
        .bind(ticket.id)
        .first<{ claimed_file_id: string | null; used_at: string | null; expires_at: string }>();
      if (reloaded?.claimed_file_id) {
        return reuseClaimed(reloaded.claimed_file_id);
      }
      if (reloaded?.used_at !== null) {
        throw new AuthError(409, "upload_ticket_already_used");
      }
      if (reloaded && reloaded.expires_at <= nowIso) {
        throw new AuthError(410, "upload_ticket_expired");
      }
      const postQuota = await checkSpaceQuotaUsage(actor.db, ticket.space_id, nowMs, quotaOverride);
      if (postQuota.usedBytes + sizeBytes > postQuota.quotaBytes) {
        throw new AuthError(413, "space_storage_quota_exceeded");
      }
      throw new AuthError(409, "space_access_changed");
    }
    throw error;
  }

  const presigned = await objectStorage.presignPut({
    key: stagingKey,
    contentLength: sizeBytes,
    contentType: mimeType,
    expiresInSeconds: PRESIGN_PUT_TTL_SECONDS,
    ifNoneMatch: "*",
  });

  return formatPresignedUpload(
    {
      id: fileId,
      space_id: ticket.space_id,
      filename,
      mime_type: mimeType,
      size_bytes: sizeBytes,
      status: "pending",
      uploaded_by_user_id: actor.userId,
      created_at: nowIso,
      confirmed_at: null,
    },
    presigned,
    putUrlExpiresAt,
    false,
  );
}

/**
 * Path B (PAT `POST /api/files/presign`) and in-app Web direct upload (`POST /api/web/files/presign`):
 * Atomically writes `files(pending)` + `upload_tickets(channel, claimed_file_id=:fid)` with
 * Space active + Membership + quota assertions in a single `db.batch()`.
 */
export async function requestDirectPresignedUpload(
  actor: ActorContext,
  objectStorage: ObjectStoragePort,
  channel: UploadTicketChannel,
  input: Record<string, unknown>,
  options: AttachmentWriteOptions = {},
): Promise<PresignedUploadResponse> {
  const space = await resolveActiveSpace(actor.db, actor.userId, input.space_id);
  const target = parseAttachmentTarget(input);
  await assertTargetExistsInSpace(actor.db, space.id, target);
  const filename = parseFilename(input.filename);
  const mimeType = parseMimeType(input.mime_type);
  const sizeBytes = parseSizeBytes(input.size_bytes);
  const quotaOverride = options.quotaOverrideBytes ?? null;

  const nowMs = actor.clock.nowMs();
  const nowIso = normalizeUtcTimestamp(nowMs);
  const preflightQuota = await checkSpaceQuotaUsage(actor.db, space.id, nowMs, quotaOverride);
  if (preflightQuota.usedBytes + sizeBytes > preflightQuota.quotaBytes) {
    throw new AuthError(413, "space_storage_quota_exceeded");
  }

  const fileId = crypto.randomUUID();
  const ticketId = crypto.randomUUID();
  const tokenHash = await hashToken(randomToken());
  const stagingKey = stagingKeyFor(space.id, fileId);
  const putUrlExpiresAt = normalizeUtcTimestamp(nowMs + PRESIGN_PUT_TTL_SECONDS * 1000);
  const ticketExpiresAt = normalizeUtcTimestamp(
    nowMs + (PRESIGN_PUT_TTL_SECONDS + PENDING_GC_GRACE_SECONDS) * 1000,
  );
  const finalizingCutoff = normalizeUtcTimestamp(nowMs - FINALIZING_GC_GRACE_SECONDS * 1000);
  const cols = targetToColumns(target);

  try {
    await actor.db.batch([
      actor.credentialGuard(),
      spaceWriteGuard(actor.db, space.id, actor.userId),
      attachmentTargetWriteGuard(actor.db, space.id, target),
      actor.db
        .prepare(
          `INSERT INTO files (
             id, space_id, uploaded_by_user_id, staging_r2_key, final_r2_key, r2_key,
             filename, mime_type, size_bytes, status, put_url_expires_at, created_at
           ) VALUES (?, ?, ?, ?, NULL, ?, ?, ?, ?, 'pending', ?, ?)`,
        )
        .bind(
          fileId,
          space.id,
          actor.userId,
          stagingKey,
          stagingKey,
          filename,
          mimeType,
          sizeBytes,
          putUrlExpiresAt,
          nowIso,
        ),
      actor.db
        .prepare(
          `INSERT INTO upload_tickets (
             id, channel, token_hash, space_id, user_id,
             payment_id, order_id, order_item_id, reimbursement_id,
             claimed_file_id, claimed_at, expires_at, created_at
           ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
        )
        .bind(
          ticketId,
          channel,
          tokenHash,
          space.id,
          actor.userId,
          cols.paymentId,
          cols.orderId,
          cols.orderItemId,
          cols.reimbursementId,
          fileId,
          nowIso,
          ticketExpiresAt,
          nowIso,
        ),
      batchGuardStatement(actor.db, quotaConditionSql(), [
        space.id,
        nowIso,
        finalizingCutoff,
        quotaOverride,
        space.id,
      ]),
    ]);
  } catch (error) {
    if (isBatchGuardConflictError(error)) {
      const postQuota = await checkSpaceQuotaUsage(actor.db, space.id, nowMs, quotaOverride);
      if (postQuota.usedBytes + sizeBytes > postQuota.quotaBytes) {
        throw new AuthError(413, "space_storage_quota_exceeded");
      }
      throw new AuthError(409, "space_access_changed");
    }
    if (errorMessageOf(error).includes("FOREIGN KEY constraint failed")) {
      throw new AuthError(404, "attachment_target_not_found");
    }
    throw error;
  }

  const presigned = await objectStorage.presignPut({
    key: stagingKey,
    contentLength: sizeBytes,
    contentType: mimeType,
    expiresInSeconds: PRESIGN_PUT_TTL_SECONDS,
    ifNoneMatch: "*",
  });

  return formatPresignedUpload(
    {
      id: fileId,
      space_id: space.id,
      filename,
      mime_type: mimeType,
      size_bytes: sizeBytes,
      status: "pending",
      uploaded_by_user_id: actor.userId,
      created_at: nowIso,
      confirmed_at: null,
    },
    presigned,
    putUrlExpiresAt,
    false,
  );
}

/**
 * Confirms an uploaded staging object with strict two-stage immutable finalization:
 * 0. Re-authenticate, enforce channel & uploader isolation, read persisted target from `upload_tickets`
 *    (never trusting client-supplied targets), HEAD verify exact size & ETag, Range(0..4095) verify magic bytes.
 * 1. Stage 1 (D1 single batch): space active + member guard + CAS `pending -> finalizing` persisting `final_r2_key` & `confirm_started_at`.
 * 2. Stage 2 (R2): `copyObjectIfMatch(staging -> final, head.etag, 15s)`.
 * 3. Stage 3 (D1 single batch): space active + member guard + CAS `finalizing -> active`, insert composite-FK `file_links`,
 *    mark `upload_tickets.used_at`, and enqueue `staging_r2_key` into `file_gc_jobs(reason='staging_sealed')`.
 */
export async function confirmUpload(
  actor: ActorContext,
  objectStorage: ObjectStoragePort,
  rawFileId: string,
  expectedChannel: UploadTicketChannel,
): Promise<ConfirmUploadResult> {
  const fileId = parseFileId(rawFileId);

  const row = await actor.db
    .prepare(
      `SELECT f.*,
              t.id AS ticket_id,
              t.channel AS ticket_channel,
              t.user_id AS ticket_user_id,
              t.payment_id,
              t.order_id,
              t.order_item_id,
              t.reimbursement_id,
              t.expires_at AS ticket_expires_at,
              t.used_at AS ticket_used_at
       FROM files f
       JOIN upload_tickets t ON t.space_id = f.space_id AND t.claimed_file_id = f.id
       WHERE f.id = ?`,
    )
    .bind(fileId)
    .first<ConfirmLookupRow>();

  if (!row) throw new AuthError(404, "file_not_found");

  await resolveActiveSpace(actor.db, actor.userId, row.space_id);

  if (row.ticket_channel !== expectedChannel) {
    throw new AuthError(403, "credential_not_allowed");
  }
  if (row.uploaded_by_user_id !== actor.userId || row.ticket_user_id !== actor.userId) {
    throw new AuthError(403, "upload_ticket_forbidden");
  }

  const target = targetFromColumns(row);

  if (row.status === "active" && row.ticket_used_at !== null) {
    return {
      attachment: toFileSummary(row),
      target_type: target.targetType,
      target_id: target.targetId,
      already_confirmed: true,
    };
  }
  if (row.status === "finalizing") {
    throw new AuthError(409, "file_finalization_in_progress");
  }
  if (row.status !== "pending") {
    throw new AuthError(409, "file_not_confirmable");
  }
  if (row.ticket_used_at !== null) {
    throw new AuthError(409, "upload_ticket_already_used");
  }

  const nowMs = actor.clock.nowMs();
  const confirmDeadlineMs = Date.parse(row.put_url_expires_at) + PENDING_GC_GRACE_SECONDS * 1000;
  if (nowMs >= confirmDeadlineMs) {
    throw new AuthError(410, "upload_expired");
  }

  // Preflight R2 HEAD & Range(0..4095) magic verification before entering Stage 1
  const head = await objectStorage.headObject(row.staging_r2_key).catch((error) => {
    if (error instanceof ObjectStorageError && error.code === "timeout") {
      throw new AuthError(504, "storage_timeout");
    }
    throw new AuthError(502, "storage_unavailable");
  });
  if (!head) {
    throw new AuthError(404, "staging_object_not_found");
  }
  if (head.sizeBytes !== row.size_bytes || head.sizeBytes <= 0 || head.sizeBytes > MAX_ATTACHMENT_SIZE_BYTES) {
    throw new AuthError(422, "file_size_mismatch");
  }

  const rangeEnd = Math.min(4095, head.sizeBytes - 1);
  const headerBytes = await objectStorage
    .getObjectRange(row.staging_r2_key, 0, rangeEnd)
    .catch((error) => {
      if (error instanceof ObjectStorageError && error.code === "timeout") {
        throw new AuthError(504, "storage_timeout");
      }
      throw new AuthError(502, "storage_unavailable");
    });
  if (!headerBytes || headerBytes.byteLength === 0) {
    throw new AuthError(404, "staging_object_not_found");
  }

  const detectedMime = detectAllowedMimeFromBytes(headerBytes);
  if (!detectedMime) {
    throw new AuthError(422, "invalid_file_content");
  }
  if (!isMimeCompatibleWithDetected(row.mime_type as AllowedAttachmentMime, detectedMime)) {
    throw new AuthError(422, "mime_magic_mismatch");
  }

  // Stage 1: Single D1 batch -> persist deterministic final_r2_key & CAS pending -> finalizing
  const finalKey = finalKeyFor(row.space_id, row.id);
  const stage1NowMs = actor.clock.nowMs();
  const confirmStartedAt = normalizeUtcTimestamp(stage1NowMs);
  const stage1PendingCutoff = normalizeUtcTimestamp(stage1NowMs - PENDING_GC_GRACE_SECONDS * 1000);
  const stage1Token = crypto.randomUUID();

  await guardedBatch(
    actor.db,
    [
      actor.credentialGuard(),
      spaceWriteGuard(actor.db, row.space_id, actor.userId),
      actor.db
        .prepare(
          `UPDATE files
           SET status = 'finalizing',
               final_r2_key = ?,
               confirm_started_at = ?,
               version = version + 1,
               last_write_token = ?
           WHERE id = ? AND space_id = ? AND status = 'pending'
             AND version = ? AND put_url_expires_at > ?`,
        )
        .bind(
          finalKey,
          confirmStartedAt,
          stage1Token,
          row.id,
          row.space_id,
          row.version,
          stage1PendingCutoff,
        ),
      batchGuardStatement(
        actor.db,
        `EXISTS (
           SELECT 1 FROM files f
           JOIN upload_tickets t ON t.space_id = f.space_id AND t.claimed_file_id = f.id
           WHERE f.id = ? AND f.space_id = ?
             AND f.status = 'finalizing'
             AND f.final_r2_key = ?
             AND f.last_write_token = ?
             AND t.id = ? AND t.used_at IS NULL
         )`,
        [row.id, row.space_id, finalKey, stage1Token, row.ticket_id],
      ),
    ],
    new AuthError(409, "file_confirm_conflict"),
  );

  // Stage 2: Conditional R2 CopyObject bound to source ETag with 15s short timeout
  try {
    await objectStorage.copyObjectIfMatch({
      sourceKey: row.staging_r2_key,
      destinationKey: finalKey,
      ifMatchEtag: head.etag,
      contentType: row.mime_type,
      timeoutMs: COPY_OBJECT_TIMEOUT_MS,
    });
  } catch (error) {
    if (error instanceof ObjectStorageError) {
      if (error.code === "precondition_failed") {
        throw new AuthError(409, "staging_object_modified");
      }
      if (error.code === "not_found") {
        throw new AuthError(404, "staging_object_not_found");
      }
      if (error.code === "timeout") {
        throw new AuthError(504, "storage_copy_timeout");
      }
    }
    throw new AuthError(502, "storage_copy_failed");
  }

  // Stage 3: Single D1 batch -> active space write barrier + CAS finalizing -> active +
  // composite-FK file_links + ticket.used_at + enqueue staging_r2_key GC
  const confirmedAt = actor.clock.nowIso();
  const stage3Token = crypto.randomUUID();
  const linkId = crypto.randomUUID();
  const gcJobId = crypto.randomUUID();
  const expectedStage1Version = row.version + 1;

  try {
    await guardedBatch(
      actor.db,
      [
        actor.credentialGuard(),
        spaceWriteGuard(actor.db, row.space_id, actor.userId),
        actor.db
          .prepare(
            `UPDATE files
             SET status = 'active',
                 r2_key = final_r2_key,
                 confirmed_at = ?,
                 version = version + 1,
                 last_write_token = ?
             WHERE id = ? AND space_id = ? AND status = 'finalizing'
               AND version = ? AND last_write_token = ?`,
          )
          .bind(confirmedAt, stage3Token, row.id, row.space_id, expectedStage1Version, stage1Token),
        batchGuardStatement(
          actor.db,
          `EXISTS (
             SELECT 1 FROM files
             WHERE id = ? AND space_id = ? AND status = 'active'
               AND r2_key = final_r2_key AND last_write_token = ?
           )`,
          [row.id, row.space_id, stage3Token],
        ),
        actor.db
          .prepare(
            `INSERT INTO file_links (
               id, space_id, file_id, payment_id, order_id, order_item_id, reimbursement_id, created_at
             ) VALUES (?, ?, ?, ?, ?, ?, ?, ?)`,
          )
          .bind(
            linkId,
            row.space_id,
            row.id,
            row.payment_id,
            row.order_id,
            row.order_item_id,
            row.reimbursement_id,
            confirmedAt,
          ),
        actor.db
          .prepare(
            `UPDATE upload_tickets
             SET used_at = ?
             WHERE id = ? AND space_id = ? AND claimed_file_id = ? AND used_at IS NULL`,
          )
          .bind(confirmedAt, row.ticket_id, row.space_id, row.id),
        batchGuardStatement(
          actor.db,
          "EXISTS (SELECT 1 FROM upload_tickets WHERE id = ? AND used_at = ?)",
          [row.ticket_id, confirmedAt],
        ),
        actor.db
          .prepare(
            `INSERT INTO file_gc_jobs (
               id, space_id, file_id, r2_key, reason, not_before_at, status,
               attempt_count, max_attempts, created_at, updated_at
             ) VALUES (?, ?, ?, ?, 'staging_sealed', ?, 'queued', 0, ?, ?, ?)
             ON CONFLICT(r2_key) WHERE status IN ('queued', 'processing') DO NOTHING`,
          )
          .bind(
            gcJobId,
            row.space_id,
            row.id,
            row.staging_r2_key,
            confirmedAt,
            GC_MAX_ATTEMPTS,
            confirmedAt,
            confirmedAt,
          ),
      ],
      new AuthError(409, "file_confirm_conflict"),
    );
  } catch (error) {
    if (error instanceof AuthError) throw error;
    if (errorMessageOf(error).includes("FOREIGN KEY constraint failed")) {
      throw new AuthError(409, "attachment_target_not_found");
    }
    throw error;
  }

  return {
    attachment: {
      id: row.id,
      space_id: row.space_id,
      filename: row.filename,
      mime_type: row.mime_type as AllowedAttachmentMime,
      size_bytes: row.size_bytes,
      status: "active",
      uploaded_by_user_id: row.uploaded_by_user_id,
      created_at: row.created_at,
      confirmed_at: confirmedAt,
    },
    target_type: target.targetType,
    target_id: target.targetId,
    already_confirmed: false,
  };
}

/**
 * Issues a 2-minute Presigned GET URL strictly for `active` Attachments to active Space Members.
 */
export async function requestPresignedDownload(
  actor: ActorContext,
  objectStorage: ObjectStoragePort,
  rawFileId: string,
  options: { disposition?: "attachment" | "inline" } = {},
): Promise<PresignedDownloadResponse> {
  const fileId = parseFileId(rawFileId);
  const row = await actor.db
    .prepare("SELECT * FROM files WHERE id = ?")
    .bind(fileId)
    .first<FileRow>();

  if (!row) throw new AuthError(404, "file_not_found");

  await resolveActiveSpace(actor.db, actor.userId, row.space_id);

  if (row.status !== "active" || !row.final_r2_key || row.r2_key !== row.final_r2_key) {
    throw new AuthError(409, "file_not_active");
  }

  const presigned = await objectStorage.presignGet({
    key: row.r2_key,
    expiresInSeconds: PRESIGN_GET_TTL_SECONDS,
    filename: row.filename,
    contentType: row.mime_type,
    disposition: options.disposition ?? "attachment",
  });

  return {
    file_id: row.id,
    space_id: row.space_id,
    filename: row.filename,
    mime_type: row.mime_type as AllowedAttachmentMime,
    size_bytes: row.size_bytes,
    download_url: presigned.url,
    expires_at: presigned.expiresAt,
  };
}

/**
 * Lists active Attachments linked to a target Payment, Order, Order Item, or Reimbursement.
 */
export async function listAttachments(
  actor: ActorContext,
  input: Record<string, unknown>,
): Promise<ListAttachmentsResult> {
  const space = await resolveActiveSpace(actor.db, actor.userId, input.space_id);
  const target = parseAttachmentTarget(input);
  await assertTargetExistsInSpace(actor.db, space.id, target);

  const targetColumn =
    target.targetType === "payment"
      ? "payment_id"
      : target.targetType === "order"
        ? "order_id"
        : target.targetType === "order_item"
          ? "order_item_id"
          : "reimbursement_id";

  const { results } = await actor.db
    .prepare(
      `SELECT f.*
       FROM file_links fl
       JOIN files f ON f.space_id = fl.space_id AND f.id = fl.file_id
       WHERE fl.space_id = ? AND fl.${targetColumn} = ? AND f.status = 'active'
       ORDER BY f.confirmed_at DESC, f.id DESC`,
    )
    .bind(space.id, target.targetId)
    .all<FileRow>();

  return {
    space_id: space.id,
    target_type: target.targetType,
    target_id: target.targetId,
    attachments: results.map(toFileSummary),
  };
}

/**
 * Marks an active Attachment as `deleting`, removes its `file_links`, and enqueues
 * `file_gc_jobs(reason='file_deleted')` in one atomic `db.batch()`.
 */
export async function deleteAttachment(
  actor: ActorContext,
  rawFileId: string,
): Promise<DeleteAttachmentResult> {
  const fileId = parseFileId(rawFileId);
  const row = await actor.db
    .prepare("SELECT * FROM files WHERE id = ?")
    .bind(fileId)
    .first<FileRow>();

  if (!row) throw new AuthError(404, "file_not_found");
  await resolveActiveSpace(actor.db, actor.userId, row.space_id);

  if (row.status === "deleted" || row.status === "deleting") {
    return {
      file_id: row.id,
      space_id: row.space_id,
      status: row.status,
      already_deleted: true,
    };
  }
  if (row.status !== "active") {
    throw new AuthError(409, "file_not_deletable");
  }

  const nowIso = actor.clock.nowIso();
  const writeToken = crypto.randomUUID();
  const gcJobId = crypto.randomUUID();

  await guardedBatch(
    actor.db,
    [
      actor.credentialGuard(),
      spaceWriteGuard(actor.db, row.space_id, actor.userId),
      actor.db
        .prepare(
          `UPDATE files
           SET status = 'deleting',
               deleted_at = ?,
               version = version + 1,
               last_write_token = ?
           WHERE id = ? AND space_id = ? AND status = 'active' AND version = ?`,
        )
        .bind(nowIso, writeToken, row.id, row.space_id, row.version),
      batchGuardStatement(
        actor.db,
        `EXISTS (
           SELECT 1 FROM files
           WHERE id = ? AND space_id = ? AND status = 'deleting' AND last_write_token = ?
         )`,
        [row.id, row.space_id, writeToken],
      ),
      actor.db
        .prepare("DELETE FROM file_links WHERE space_id = ? AND file_id = ?")
        .bind(row.space_id, row.id),
      actor.db
        .prepare(
          `INSERT INTO file_gc_jobs (
             id, space_id, file_id, r2_key, reason, not_before_at, status,
             attempt_count, max_attempts, created_at, updated_at
           ) VALUES (?, ?, ?, ?, 'file_deleted', ?, 'queued', 0, ?, ?, ?)
           ON CONFLICT(r2_key) WHERE status IN ('queued', 'processing') DO NOTHING`,
        )
        .bind(
          gcJobId,
          row.space_id,
          row.id,
          row.r2_key,
          nowIso,
          GC_MAX_ATTEMPTS,
          nowIso,
          nowIso,
        ),
    ],
    new AuthError(409, "file_delete_conflict"),
  );

  return {
    file_id: row.id,
    space_id: row.space_id,
    status: "deleting",
    already_deleted: false,
  };
}

function formatSafeGcError(error: unknown): string {
  if (error instanceof ObjectStorageError) {
    return `${error.code}${error.status ? `(${error.status})` : ""}`;
  }
  if (error instanceof Error) {
    return error.name || "storage_delete_failed";
  }
  return "storage_delete_failed";
}

function backoffSecondsForAttempt(attemptCount: number): number {
  return Math.min(300, 30 * 2 ** Math.max(0, Math.min(attemptCount - 1, 4)));
}

/**
 * Recoverable lease-based R2 garbage collector:
 * 1. Sweeps expired `pending` files (`put_url_expires_at + 5m <= now`) -> `expired` + enqueue `staging_r2_key`.
 * 2. Sweeps overdue `finalizing` files (`confirm_started_at + 5m <= now`) -> `expired` + enqueue both
 *    `staging_r2_key` and `final_r2_key` (`confirm_failed_final`).
 * 3. Lease-claims due jobs (`queued` or expired-lease `processing`), enforces strict active-file protection
 *    (NEVER deleting a `files.status = 'active'` finalized key), deletes from R2, marks `done` (and updates
 *    `deleting -> deleted` for `file_deleted`), and appends a `+15m` `verify_delete` follow-up job whenever
 *    `confirm_failed_final` deletes a finalized key.
 */
export async function runFileGc(
  db: D1Database,
  clock: ClockPort,
  objectStorage: ObjectStoragePort,
  options: RunFileGcOptions = {},
): Promise<RunFileGcResult> {
  const batchLimit = Math.max(1, Math.min(200, Math.trunc(options.batchLimit ?? 50)));
  const nowMs = clock.nowMs();
  const nowIso = normalizeUtcTimestamp(nowMs);
  const pendingCutoff = normalizeUtcTimestamp(nowMs - PENDING_GC_GRACE_SECONDS * 1000);
  const finalizingCutoff = normalizeUtcTimestamp(nowMs - FINALIZING_GC_GRACE_SECONDS * 1000);

  let sweptPending = 0;
  let sweptFinalizing = 0;
  let claimed = 0;
  let succeeded = 0;
  let failed = 0;
  let deadLettered = 0;
  let skippedActive = 0;
  let verifyDeleteScheduled = 0;

  // Phase 1: Sweep expired pending files
  const expiredPending = await db
    .prepare(
      `SELECT id, space_id, staging_r2_key, version
       FROM files
       WHERE status = 'pending' AND put_url_expires_at <= ?
       ORDER BY put_url_expires_at ASC, id ASC
       LIMIT ?`,
    )
    .bind(pendingCutoff, batchLimit)
    .all<{ id: string; space_id: string; staging_r2_key: string; version: number }>();

  for (const file of expiredPending.results) {
    const token = crypto.randomUUID();
    try {
      await db.batch([
        db
          .prepare(
            `UPDATE files
             SET status = 'expired', version = version + 1, last_write_token = ?
             WHERE id = ? AND space_id = ? AND status = 'pending' AND version = ? AND put_url_expires_at <= ?`,
          )
          .bind(token, file.id, file.space_id, file.version, pendingCutoff),
        batchGuardStatement(
          db,
          "EXISTS (SELECT 1 FROM files WHERE id = ? AND status = 'expired' AND last_write_token = ?)",
          [file.id, token],
        ),
        db
          .prepare(
            `INSERT INTO file_gc_jobs (
               id, space_id, file_id, r2_key, reason, not_before_at, status,
               attempt_count, max_attempts, created_at, updated_at
             ) VALUES (?, ?, ?, ?, 'pending_expired', ?, 'queued', 0, ?, ?, ?)
             ON CONFLICT(r2_key) WHERE status IN ('queued', 'processing') DO NOTHING`,
          )
          .bind(
            crypto.randomUUID(),
            file.space_id,
            file.id,
            file.staging_r2_key,
            nowIso,
            GC_MAX_ATTEMPTS,
            nowIso,
            nowIso,
          ),
      ]);
      sweptPending += 1;
    } catch (error) {
      if (!isBatchGuardConflictError(error)) throw error;
    }
  }

  // Phase 2: Sweep overdue finalizing files
  const overdueFinalizing = await db
    .prepare(
      `SELECT id, space_id, staging_r2_key, final_r2_key, version
       FROM files
       WHERE status = 'finalizing' AND confirm_started_at <= ?
       ORDER BY confirm_started_at ASC, id ASC
       LIMIT ?`,
    )
    .bind(finalizingCutoff, batchLimit)
    .all<{
      id: string;
      space_id: string;
      staging_r2_key: string;
      final_r2_key: string;
      version: number;
    }>();

  for (const file of overdueFinalizing.results) {
    const token = crypto.randomUUID();
    try {
      await db.batch([
        db
          .prepare(
            `UPDATE files
             SET status = 'expired', version = version + 1, last_write_token = ?
             WHERE id = ? AND space_id = ? AND status = 'finalizing' AND version = ? AND confirm_started_at <= ?`,
          )
          .bind(token, file.id, file.space_id, file.version, finalizingCutoff),
        batchGuardStatement(
          db,
          "EXISTS (SELECT 1 FROM files WHERE id = ? AND status = 'expired' AND last_write_token = ?)",
          [file.id, token],
        ),
        db
          .prepare(
            `INSERT INTO file_gc_jobs (
               id, space_id, file_id, r2_key, reason, not_before_at, status,
               attempt_count, max_attempts, created_at, updated_at
             ) VALUES (?, ?, ?, ?, 'confirm_failed_final', ?, 'queued', 0, ?, ?, ?)
             ON CONFLICT(r2_key) WHERE status IN ('queued', 'processing') DO NOTHING`,
          )
          .bind(
            crypto.randomUUID(),
            file.space_id,
            file.id,
            file.staging_r2_key,
            nowIso,
            GC_MAX_ATTEMPTS,
            nowIso,
            nowIso,
          ),
        db
          .prepare(
            `INSERT INTO file_gc_jobs (
               id, space_id, file_id, r2_key, reason, not_before_at, status,
               attempt_count, max_attempts, created_at, updated_at
             ) VALUES (?, ?, ?, ?, 'confirm_failed_final', ?, 'queued', 0, ?, ?, ?)
             ON CONFLICT(r2_key) WHERE status IN ('queued', 'processing') DO NOTHING`,
          )
          .bind(
            crypto.randomUUID(),
            file.space_id,
            file.id,
            file.final_r2_key,
            nowIso,
            GC_MAX_ATTEMPTS,
            nowIso,
            nowIso,
          ),
      ]);
      sweptFinalizing += 1;
    } catch (error) {
      if (!isBatchGuardConflictError(error)) throw error;
    }
  }

  // Phase 3a: Move lease-expired processing jobs that already exhausted max_attempts into dead_letter
  const exhaustedLeases = await db
    .prepare(
      `SELECT id
       FROM file_gc_jobs
       WHERE status = 'processing' AND leased_until <= ? AND attempt_count >= max_attempts
       ORDER BY leased_until ASC, id ASC
       LIMIT ?`,
    )
    .bind(nowIso, batchLimit)
    .all<{ id: string }>();

  for (const job of exhaustedLeases.results) {
    const res = await db
      .prepare(
        `UPDATE file_gc_jobs
         SET status = 'dead_letter',
             claim_token = NULL,
             leased_until = NULL,
             last_error = COALESCE(last_error, 'lease_expired_max_attempts'),
             updated_at = ?
         WHERE id = ? AND status = 'processing' AND leased_until <= ? AND attempt_count >= max_attempts`,
      )
      .bind(nowIso, job.id, nowIso)
      .run();
    if ((res.meta.changes ?? 0) > 0) {
      deadLettered += 1;
    }
  }

  // Phase 3b: Lease-claim and process due jobs
  const dueJobs = await db
    .prepare(
      `SELECT id, space_id, file_id, r2_key, reason, not_before_at, status,
              claim_token, leased_until, attempt_count, max_attempts, last_error, created_at, updated_at
       FROM file_gc_jobs
       WHERE ((status = 'queued' AND not_before_at <= ?)
          OR (status = 'processing' AND leased_until <= ?))
         AND attempt_count < max_attempts
       ORDER BY not_before_at ASC, id ASC
       LIMIT ?`,
    )
    .bind(nowIso, nowIso, batchLimit)
    .all<FileGcJobRow>();

  for (const job of dueJobs.results) {
    const claimToken = crypto.randomUUID();
    const claimNowMs = clock.nowMs();
    const claimNowIso = normalizeUtcTimestamp(claimNowMs);
    const leasedUntil = normalizeUtcTimestamp(claimNowMs + GC_LEASE_SECONDS * 1000);

    try {
      await db.batch([
        db
          .prepare(
            `UPDATE file_gc_jobs
             SET status = 'processing',
                 claim_token = ?,
                 leased_until = ?,
                 attempt_count = attempt_count + 1,
                 updated_at = ?
             WHERE id = ?
               AND ((status = 'queued' AND not_before_at <= ?)
                 OR (status = 'processing' AND leased_until <= ?))
               AND attempt_count < max_attempts`,
          )
          .bind(claimToken, leasedUntil, claimNowIso, job.id, claimNowIso, claimNowIso),
        batchGuardStatement(
          db,
          "EXISTS (SELECT 1 FROM file_gc_jobs WHERE id = ? AND status = 'processing' AND claim_token = ?)",
          [job.id, claimToken],
        ),
      ]);
    } catch (error) {
      if (isBatchGuardConflictError(error)) continue;
      throw error;
    }

    claimed += 1;
    const currentAttempt = job.attempt_count + 1;

    // Hard active-final-key safety gate: NEVER delete any key belonging to an active file's finalized object.
    const activeConflict = await db
      .prepare(
        `SELECT id
         FROM files
         WHERE status = 'active' AND (r2_key = ? OR final_r2_key = ?)
         LIMIT 1`,
      )
      .bind(job.r2_key, job.r2_key)
      .first<{ id: string }>();

    if (activeConflict) {
      const doneIso = clock.nowIso();
      try {
        await db.batch([
          batchGuardStatement(
            db,
            "EXISTS (SELECT 1 FROM file_gc_jobs WHERE id = ? AND status = 'processing' AND claim_token = ?)",
            [job.id, claimToken],
          ),
          db
            .prepare(
              `UPDATE file_gc_jobs
               SET status = 'done',
                   claim_token = NULL,
                   leased_until = NULL,
                   last_error = 'skipped_active_final_key',
                   updated_at = ?
               WHERE id = ? AND status = 'processing' AND claim_token = ?`,
            )
            .bind(doneIso, job.id, claimToken),
        ]);
        skippedActive += 1;
      } catch (error) {
        if (!isBatchGuardConflictError(error)) throw error;
      }
      continue;
    }

    const associatedFile = job.file_id
      ? await db
          .prepare("SELECT id, final_r2_key, staging_r2_key, status FROM files WHERE id = ?")
          .bind(job.file_id)
          .first<{ id: string; final_r2_key: string | null; staging_r2_key: string; status: FileStatus }>()
      : null;

    const isFinalObjectKey =
      associatedFile?.final_r2_key === job.r2_key ||
      (associatedFile === null && job.r2_key.includes("/final/"));

    try {
      await objectStorage.deleteObject(job.r2_key);
    } catch (error) {
      failed += 1;
      const failNowMs = clock.nowMs();
      const failNowIso = normalizeUtcTimestamp(failNowMs);
      const errText = formatSafeGcError(error).slice(0, 500);
      const exhausted = currentAttempt >= job.max_attempts;
      const nextNotBefore = normalizeUtcTimestamp(
        failNowMs + backoffSecondsForAttempt(currentAttempt) * 1000,
      );

      try {
        await db.batch([
          batchGuardStatement(
            db,
            "EXISTS (SELECT 1 FROM file_gc_jobs WHERE id = ? AND status = 'processing' AND claim_token = ?)",
            [job.id, claimToken],
          ),
          db
            .prepare(
              `UPDATE file_gc_jobs
               SET status = ?,
                   claim_token = NULL,
                   leased_until = NULL,
                   not_before_at = ?,
                   last_error = ?,
                   updated_at = ?
               WHERE id = ? AND status = 'processing' AND claim_token = ?`,
            )
            .bind(
              exhausted ? "dead_letter" : "queued",
              exhausted ? job.not_before_at : nextNotBefore,
              errText,
              failNowIso,
              job.id,
              claimToken,
            ),
        ]);
        if (exhausted) deadLettered += 1;
      } catch (guardError) {
        if (!isBatchGuardConflictError(guardError)) throw guardError;
      }
      continue;
    }

    const doneMs = clock.nowMs();
    const doneIso = normalizeUtcTimestamp(doneMs);
    const shouldScheduleVerifyDelete = job.reason === "confirm_failed_final" && isFinalObjectKey;
    const verifyNotBefore = normalizeUtcTimestamp(doneMs + VERIFY_DELETE_DELAY_SECONDS * 1000);

    const finishStatements: D1PreparedStatement[] = [
      batchGuardStatement(
        db,
        "EXISTS (SELECT 1 FROM file_gc_jobs WHERE id = ? AND status = 'processing' AND claim_token = ?)",
        [job.id, claimToken],
      ),
      db
        .prepare(
          `UPDATE file_gc_jobs
           SET status = 'done',
               claim_token = NULL,
               leased_until = NULL,
               last_error = NULL,
               updated_at = ?
           WHERE id = ? AND status = 'processing' AND claim_token = ?`,
        )
        .bind(doneIso, job.id, claimToken),
    ];

    if (job.reason === "file_deleted" && job.file_id) {
      finishStatements.push(
        db
          .prepare(
            `UPDATE files
             SET status = 'deleted', version = version + 1, last_write_token = ?
             WHERE id = ? AND space_id = ? AND status = 'deleting' AND r2_key = ?`,
          )
          .bind(crypto.randomUUID(), job.file_id, job.space_id, job.r2_key),
      );
    }

    if (shouldScheduleVerifyDelete) {
      finishStatements.push(
        db
          .prepare(
            `INSERT INTO file_gc_jobs (
               id, space_id, file_id, r2_key, reason, not_before_at, status,
               attempt_count, max_attempts, created_at, updated_at
             ) VALUES (?, ?, ?, ?, 'verify_delete', ?, 'queued', 0, ?, ?, ?)
             ON CONFLICT(r2_key) WHERE status IN ('queued', 'processing') DO NOTHING`,
          )
          .bind(
            crypto.randomUUID(),
            job.space_id,
            job.file_id,
            job.r2_key,
            verifyNotBefore,
            GC_MAX_ATTEMPTS,
            doneIso,
            doneIso,
          ),
      );
    }

    try {
      await db.batch(finishStatements);
      succeeded += 1;
      if (shouldScheduleVerifyDelete) verifyDeleteScheduled += 1;
    } catch (guardError) {
      if (!isBatchGuardConflictError(guardError)) throw guardError;
    }
  }

  return {
    swept_pending: sweptPending,
    swept_finalizing: sweptFinalizing,
    claimed,
    succeeded,
    failed,
    dead_lettered: deadLettered,
    skipped_active: skippedActive,
    verify_delete_scheduled: verifyDeleteScheduled,
  };
}

export async function hasAttachmentsTables(db: D1Database): Promise<boolean> {
  const row = await db
    .prepare("SELECT 1 AS present FROM sqlite_master WHERE type = 'table' AND name = 'upload_tickets'")
    .first<{ present: number }>();
  return row?.present === 1;
}

/**
 * Prepares atomic attachment cleanup statements and blocking guards when deleting a draft
 * Reimbursement. Backward-compatible with 0001..0008 cumulative migration prefixes.
 *
 * - Blocks with `409 reimbursement_has_attachments` when any `file_links` row exists or any
 *   ticket references an `active` or in-flight `finalizing` file.
 * - Atomically expires abandoned `pending` files bound to this draft (scheduling delayed
 *   `pending_expired` GC after `put_url_expires_at + grace`) and removes unclaimed or
 *   non-active (`expired`/`deleting`/`deleted`) `upload_tickets` so `DELETE FROM reimbursements`
 *   never hits `ON DELETE RESTRICT`.
 */
export async function prepareDraftReimbursementAttachmentDeletion(
  db: D1Database,
  clock: ClockPort,
  spaceId: string,
  reimbursementId: string,
  attemptToken: string,
): Promise<D1PreparedStatement[]> {
  if (!(await hasAttachmentsTables(db))) {
    return [];
  }

  const [blockingLink, blockingTicket, pendingFilesRes] = await Promise.all([
    db
      .prepare("SELECT id FROM file_links WHERE space_id = ? AND reimbursement_id = ? LIMIT 1")
      .bind(spaceId, reimbursementId)
      .first<{ id: string }>(),
    db
      .prepare(
        `SELECT t.id
         FROM upload_tickets t
         JOIN files f ON f.space_id = t.space_id AND f.id = t.claimed_file_id
         WHERE t.space_id = ? AND t.reimbursement_id = ? AND f.status IN ('active', 'finalizing')
         LIMIT 1`,
      )
      .bind(spaceId, reimbursementId)
      .first<{ id: string }>(),
    db
      .prepare(
        `SELECT f.id, f.staging_r2_key, f.put_url_expires_at, f.version
         FROM upload_tickets t
         JOIN files f ON f.space_id = t.space_id AND f.id = t.claimed_file_id
         WHERE t.space_id = ? AND t.reimbursement_id = ? AND f.status = 'pending'`,
      )
      .bind(spaceId, reimbursementId)
      .all<{ id: string; staging_r2_key: string; put_url_expires_at: string; version: number }>(),
  ]);

  if (blockingLink || blockingTicket) {
    throw new AuthError(409, "reimbursement_has_attachments");
  }

  const nowMs = clock.nowMs();
  const nowIso = normalizeUtcTimestamp(nowMs);
  const statements: D1PreparedStatement[] = [];

  for (const file of pendingFilesRes.results) {
    const gcAfterMs = Math.max(
      nowMs,
      Date.parse(file.put_url_expires_at) + PENDING_GC_GRACE_SECONDS * 1000,
    );
    const notBeforeAt = normalizeUtcTimestamp(gcAfterMs);
    statements.push(
      db
        .prepare(
          `INSERT INTO file_gc_jobs (
             id, space_id, file_id, r2_key, reason, not_before_at, status,
             attempt_count, max_attempts, created_at, updated_at
           ) VALUES (?, ?, ?, ?, 'pending_expired', ?, 'queued', 0, ?, ?, ?)
           ON CONFLICT(r2_key) WHERE status IN ('queued', 'processing') DO NOTHING`,
        )
        .bind(
          crypto.randomUUID(),
          spaceId,
          file.id,
          file.staging_r2_key,
          notBeforeAt,
          GC_MAX_ATTEMPTS,
          nowIso,
          nowIso,
        ),
      db
        .prepare(
          `UPDATE files
           SET status = 'expired', version = version + 1, last_write_token = ?
           WHERE id = ? AND space_id = ? AND status = 'pending' AND version = ?`,
        )
        .bind(attemptToken, file.id, spaceId, file.version),
    );
  }

  statements.push(
    db
      .prepare(
        `DELETE FROM upload_tickets
         WHERE space_id = ? AND reimbursement_id = ?
           AND (
             claimed_file_id IS NULL
             OR EXISTS (
               SELECT 1 FROM files f
               WHERE f.space_id = upload_tickets.space_id
                 AND f.id = upload_tickets.claimed_file_id
                 AND f.status IN ('expired', 'deleting', 'deleted')
             )
           )`,
      )
      .bind(spaceId, reimbursementId),
    batchGuardStatement(
      db,
      `NOT EXISTS (SELECT 1 FROM file_links WHERE space_id = ? AND reimbursement_id = ?)
       AND NOT EXISTS (SELECT 1 FROM upload_tickets WHERE space_id = ? AND reimbursement_id = ?)`,
      [spaceId, reimbursementId, spaceId, reimbursementId],
    ),
  );

  return statements;
}

export async function listDeadLetterGcJobs(
  db: D1Database,
  limit = 100,
): Promise<{ jobs: readonly FileGcJobSummary[]; counts: Readonly<Record<FileGcStatus, number>> }> {
  const safeLimit = Math.max(1, Math.min(200, Math.trunc(limit)));
  const [jobsRes, countsRes] = await Promise.all([
    db
      .prepare(
        `SELECT id, space_id, file_id, r2_key, reason, not_before_at, status,
                claim_token, leased_until, attempt_count, max_attempts, last_error, created_at, updated_at
         FROM file_gc_jobs
         WHERE status = 'dead_letter'
         ORDER BY updated_at DESC, id DESC
         LIMIT ?`,
      )
      .bind(safeLimit)
      .all<FileGcJobRow>(),
    db
      .prepare("SELECT status, COUNT(*) AS count FROM file_gc_jobs GROUP BY status")
      .all<{ status: FileGcStatus; count: number }>(),
  ]);

  const counts: Record<FileGcStatus, number> = {
    queued: 0,
    processing: 0,
    done: 0,
    dead_letter: 0,
  };
  for (const row of countsRes.results) {
    counts[row.status] = row.count;
  }

  return {
    jobs: jobsRes.results.map(toGcJobSummary),
    counts,
  };
}

export async function retryDeadLetterGcJobs(
  db: D1Database,
  clock: ClockPort,
  adminSessionGuard: D1PreparedStatement,
  input: Record<string, unknown>,
): Promise<{ retried_job_ids: readonly string[]; skipped_active_key_ids: readonly string[] }> {
  const explicitIds: string[] = [];
  if (input.job_id !== undefined) {
    if (typeof input.job_id !== "string" || !input.job_id.trim()) {
      throw new AuthError(400, "invalid_gc_job_id");
    }
    explicitIds.push(input.job_id.trim());
  }
  if (input.job_ids !== undefined) {
    if (!Array.isArray(input.job_ids) || input.job_ids.length === 0 || input.job_ids.length > 50) {
      throw new AuthError(400, "invalid_gc_job_id");
    }
    for (const id of input.job_ids) {
      if (typeof id !== "string" || !id.trim()) {
        throw new AuthError(400, "invalid_gc_job_id");
      }
      explicitIds.push(id.trim());
    }
  }

  let candidates: FileGcJobRow[];
  if (explicitIds.length > 0) {
    const unique = Array.from(new Set(explicitIds));
    const placeholders = unique.map(() => "?").join(", ");
    const res = await db
      .prepare(
        `SELECT id, space_id, file_id, r2_key, reason, not_before_at, status,
                claim_token, leased_until, attempt_count, max_attempts, last_error, created_at, updated_at
         FROM file_gc_jobs
         WHERE status = 'dead_letter' AND id IN (${placeholders})
         ORDER BY updated_at DESC, id DESC`,
      )
      .bind(...unique)
      .all<FileGcJobRow>();
    candidates = res.results;
    if (candidates.length === 0) {
      throw new AuthError(404, "gc_job_not_found");
    }
  } else {
    const res = await db
      .prepare(
        `SELECT id, space_id, file_id, r2_key, reason, not_before_at, status,
                claim_token, leased_until, attempt_count, max_attempts, last_error, created_at, updated_at
         FROM file_gc_jobs
         WHERE status = 'dead_letter'
         ORDER BY updated_at DESC, id DESC
         LIMIT 50`,
      )
      .all<FileGcJobRow>();
    candidates = res.results;
  }

  const nowIso = clock.nowIso();
  const retriedJobIds: string[] = [];
  const skippedActiveKeyIds: string[] = [];
  const seenKeys = new Set<string>();

  for (const job of candidates) {
    if (seenKeys.has(job.r2_key)) {
      skippedActiveKeyIds.push(job.id);
      continue;
    }
    seenKeys.add(job.r2_key);

    const activeSameKey = await db
      .prepare("SELECT id FROM file_gc_jobs WHERE r2_key = ? AND status IN ('queued', 'processing') LIMIT 1")
      .bind(job.r2_key)
      .first<{ id: string }>();
    if (activeSameKey) {
      skippedActiveKeyIds.push(job.id);
      continue;
    }

    try {
      await db.batch([
        adminSessionGuard,
        db
          .prepare(
            `UPDATE file_gc_jobs
             SET status = 'queued',
                 claim_token = NULL,
                 leased_until = NULL,
                 attempt_count = 0,
                 not_before_at = ?,
                 last_error = NULL,
                 updated_at = ?
             WHERE id = ? AND status = 'dead_letter'
               AND NOT EXISTS (
                 SELECT 1 FROM file_gc_jobs other
                 WHERE other.r2_key = file_gc_jobs.r2_key
                   AND other.status IN ('queued', 'processing')
               )`,
          )
          .bind(nowIso, nowIso, job.id),
        batchGuardStatement(
          db,
          "EXISTS (SELECT 1 FROM file_gc_jobs WHERE id = ? AND status = 'queued' AND updated_at = ?)",
          [job.id, nowIso],
        ),
      ]);
      retriedJobIds.push(job.id);
    } catch (error) {
      if (isBatchGuardConflictError(error)) {
        const stillConflict = await db
          .prepare(
            "SELECT id FROM file_gc_jobs WHERE r2_key = ? AND status IN ('queued', 'processing') LIMIT 1",
          )
          .bind(job.r2_key)
          .first<{ id: string }>();
        if (stillConflict) {
          skippedActiveKeyIds.push(job.id);
          continue;
        }
        throw new AuthError(401, "session_required");
      }
      throw error;
    }
  }

  return {
    retried_job_ids: retriedJobIds,
    skipped_active_key_ids: skippedActiveKeyIds,
  };
}
