import { hashTokenSync, randomToken, TOKEN_PATTERN } from "../auth/crypto";
import { AuthError } from "../auth/identity";
import { assertSpaceWrite } from "../auth/spaces";
import type { UtcTimestamp } from "../platform/clock";
import {
  deleteObjectIfUnreferenced,
  MAX_ATTACHMENT_BYTES,
  sha256Hex,
  type FileObjectStore,
} from "../platform/object-store";
import type { LedgerDb } from "../platform/sqlite";
import { resolveActiveSpace, type ActorContext } from "./dictionaries";

export const MAX_ATTACHMENT_SIZE_BYTES = MAX_ATTACHMENT_BYTES; // 20 MiB
export const UPLOAD_TICKET_TTL_SECONDS = 15 * 60;

export const ALLOWED_ATTACHMENT_MIMES = [
  "image/jpeg",
  "image/png",
  "image/webp",
  "image/heic",
  "image/heif",
  "application/pdf",
] as const;
export type AllowedAttachmentMime = (typeof ALLOWED_ATTACHMENT_MIMES)[number];

export const ATTACHMENT_TARGET_TYPES = [
  "payment",
  "order",
  "order_item",
  "reimbursement",
  "fixed_asset",
] as const;
export type AttachmentTargetType = (typeof ATTACHMENT_TARGET_TYPES)[number];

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
  readonly sha256: string;
  readonly uploaded_by_user_id: string;
  readonly created_at: UtcTimestamp;
}

export interface CreateUploadTicketResult {
  readonly ticket_id: string;
  readonly space_id: string;
  readonly target_type: AttachmentTargetType;
  readonly target_id: string;
  readonly target_label: string;
  readonly upload_url: string;
  readonly expires_at: UtcTimestamp;
}

export interface InspectUploadTicketResult {
  readonly ticket_id: string;
  readonly space_id: string;
  readonly space_name: string;
  readonly target_type: AttachmentTargetType;
  readonly target_id: string;
  readonly target_label: string;
  readonly expires_at: UtcTimestamp;
}

export interface ListAttachmentsResult {
  readonly space_id: string;
  readonly target_type: AttachmentTargetType;
  readonly target_id: string;
  readonly attachments: readonly AttachmentSummary[];
}

export interface DeleteAttachmentResult {
  readonly deleted_file_id: string;
  readonly space_id: string;
  readonly object_deleted: boolean;
}

export interface AttachmentWriteOptions {
  readonly quotaOverrideBytes?: number | null;
}

export const requestAttachmentUploadInputSchema = {
  type: "object",
  properties: {
    action: { type: "string", enum: ["create_ticket", "list"] },
    space_id: { type: "string" },
    target_type: { type: "string", enum: [...ATTACHMENT_TARGET_TYPES] },
    target_id: { type: "string" },
    fixed_asset_id: { type: "string" },
  },
  required: ["target_type"],
  anyOf: [{ required: ["target_id"] }, { required: ["fixed_asset_id"], properties: { target_type: { const: "fixed_asset" } } }],
  additionalProperties: false,
} as const;

export function parseQuotaOverrideBytes(raw: string | undefined): number | null {
  if (raw === undefined || !raw.trim()) return null;
  if (!/^\d+$/.test(raw.trim())) return null;
  const parsed = Number(raw.trim());
  if (!Number.isSafeInteger(parsed) || parsed < 1) return null;
  return parsed;
}

export function parseAttachmentTarget(input: Record<string, unknown>): AttachmentTarget {
  const targetType = input.target_type;
  const targetId = input.target_id ?? (targetType === "fixed_asset" ? input.fixed_asset_id : undefined);
  if (input.fixed_asset_id !== undefined && (targetType !== "fixed_asset" || targetId !== input.fixed_asset_id)) {
    throw new AuthError(400, "invalid_attachment_target");
  }
  if (
    typeof targetType !== "string" ||
    !(ATTACHMENT_TARGET_TYPES as readonly string[]).includes(targetType) ||
    typeof targetId !== "string" ||
    !targetId.trim() ||
    targetId.length > 128
  ) {
    throw new AuthError(400, "invalid_attachment_target");
  }
  return {
    targetType: targetType as AttachmentTargetType,
    targetId: targetId.trim(),
  };
}

function parseFilename(raw: unknown): string {
  if (typeof raw !== "string") throw new AuthError(400, "invalid_filename");
  const trimmed = raw.trim();
  if (!trimmed || trimmed.length > 255 || /[/\\\x00-\x1f\x7f]/.test(trimmed)) {
    throw new AuthError(400, "invalid_filename");
  }
  return trimmed;
}

function parseMimeType(raw: unknown): AllowedAttachmentMime {
  if (typeof raw !== "string") throw new AuthError(400, "unsupported_mime_type");
  const normalized = raw.split(";")[0]?.trim().toLowerCase() ?? "";
  if (!(ALLOWED_ATTACHMENT_MIMES as readonly string[]).includes(normalized)) {
    throw new AuthError(400, "unsupported_mime_type");
  }
  return normalized as AllowedAttachmentMime;
}

export type DetectedMagicKind =
  | "image/jpeg"
  | "image/png"
  | "image/webp"
  | "image/heic"
  | "image/heif"
  | "application/pdf";

const HEIC_BRANDS = new Set(["heic", "heix", "hevc", "hevx"]);
const HEIF_BRANDS = new Set(["mif1", "msf1", "heif", "heim", "heis", "hevm", "hevs"]);

function asciiAt(bytes: Uint8Array, start: number, length: number): string {
  let out = "";
  for (let i = start; i < start + length && i < bytes.length; i += 1) {
    out += String.fromCharCode(bytes[i]!);
  }
  return out;
}

export function detectAllowedMimeFromBytes(bytes: Uint8Array): DetectedMagicKind | null {
  if (bytes.length < 4) return null;

  // JPEG: FF D8 FF
  if (bytes[0] === 0xff && bytes[1] === 0xd8 && bytes[2] === 0xff) {
    return "image/jpeg";
  }

  // PNG: 89 50 4E 47 0D 0A 1A 0A
  if (
    bytes.length >= 8 &&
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

  // PDF: %PDF-
  if (
    bytes.length >= 5 &&
    bytes[0] === 0x25 &&
    bytes[1] === 0x50 &&
    bytes[2] === 0x44 &&
    bytes[3] === 0x46 &&
    bytes[4] === 0x2d
  ) {
    return "application/pdf";
  }

  // WebP: RIFF....WEBP
  if (bytes.length >= 12 && asciiAt(bytes, 0, 4) === "RIFF" && asciiAt(bytes, 8, 4) === "WEBP") {
    return "image/webp";
  }

  // HEIC / HEIF ISO BMFF ftyp box
  if (bytes.length >= 12 && asciiAt(bytes, 4, 4) === "ftyp") {
    const majorBrand = asciiAt(bytes, 8, 4);
    if (HEIC_BRANDS.has(majorBrand)) return "image/heic";
    if (HEIF_BRANDS.has(majorBrand)) return "image/heif";
    const boxSize = Math.min(bytes.length, (bytes[0]! << 24) | (bytes[1]! << 16) | (bytes[2]! << 8) | bytes[3]!);
    for (let pos = 16; pos + 4 <= boxSize; pos += 4) {
      const brand = asciiAt(bytes, pos, 4);
      if (HEIC_BRANDS.has(brand)) return "image/heic";
      if (HEIF_BRANDS.has(brand)) return "image/heif";
    }
  }

  return null;
}

export function isMimeCompatibleWithDetected(
  declared: AllowedAttachmentMime,
  detected: DetectedMagicKind,
): boolean {
  if (declared === detected) return true;
  if ((declared === "image/heic" || declared === "image/heif") &&
      (detected === "image/heic" || detected === "image/heif")) {
    return true;
  }
  return false;
}

function targetColumn(targetType: AttachmentTargetType): string {
  switch (targetType) {
    case "fixed_asset": return "fixed_asset_id";
    case "payment": return "payment_id";
    case "order": return "order_id";
    case "order_item": return "order_item_id";
    case "reimbursement": return "reimbursement_id";
  }
}

function resolveTargetLabel(db: LedgerDb, spaceId: string, target: AttachmentTarget): string | null {
  switch (target.targetType) {
    case "fixed_asset": {
      const asset = db.get<{ name: string }>("SELECT name FROM fixed_assets WHERE space_id = ? AND id = ?",
        spaceId, target.targetId);
      return asset ? "资产 · " + asset.name : null;
    }
    case "payment": {
      const row = db.get<{ paid_on: string; amount_cents: number; currency: string }>(
        `SELECT p.paid_on, p.amount_cents, p.currency FROM payments p
         WHERE p.space_id = ? AND p.id = ?
           AND (p.import_batch_id IS NULL OR NOT EXISTS (
             SELECT 1 FROM import_batches b WHERE b.space_id = p.space_id AND b.id = p.import_batch_id AND b.status = 'rolling_back'
           ))`,
        spaceId,
        target.targetId,
      );
      return row ? `支付 · ${row.paid_on} · ${(row.amount_cents / 100).toFixed(2)} ${row.currency}` : null;
    }
    case "order": {
      const row = db.get<{ merchant_name: string; ordered_on: string }>(
        `SELECT o.merchant_name, o.ordered_on FROM orders o
         WHERE o.space_id = ? AND o.id = ?
           AND (o.import_batch_id IS NULL OR NOT EXISTS (
             SELECT 1 FROM import_batches b WHERE b.space_id = o.space_id AND b.id = o.import_batch_id AND b.status = 'rolling_back'
           ))`,
        spaceId,
        target.targetId,
      );
      return row ? `订单 · ${row.merchant_name} (${row.ordered_on})` : null;
    }
    case "order_item": {
      const row = db.get<{ title: string; merchant_name: string }>(
        `SELECT oi.title, o.merchant_name FROM order_items oi
         JOIN orders o ON o.space_id = oi.space_id AND o.id = oi.order_id
         WHERE oi.space_id = ? AND oi.id = ?
           AND (oi.import_batch_id IS NULL OR NOT EXISTS (
             SELECT 1 FROM import_batches b WHERE b.space_id = oi.space_id AND b.id = oi.import_batch_id AND b.status = 'rolling_back'
           ))`,
        spaceId,
        target.targetId,
      );
      return row ? `明细 · ${row.merchant_name} / ${row.title}` : null;
    }
    case "reimbursement": {
      const row = db.get<{ title: string }>(
        "SELECT title FROM reimbursements WHERE space_id = ? AND id = ?",
        spaceId,
        target.targetId,
      );
      return row ? `报销单 · ${row.title}` : null;
    }
  }
}

function targetFromTicketRow(row: {
  fixed_asset_id: string | null;
  payment_id: string | null;
  order_id: string | null;
  order_item_id: string | null;
  reimbursement_id: string | null;
}): AttachmentTarget {
  if (row.fixed_asset_id) return { targetType: "fixed_asset", targetId: row.fixed_asset_id };
  if (row.payment_id) return { targetType: "payment", targetId: row.payment_id };
  if (row.order_id) return { targetType: "order", targetId: row.order_id };
  if (row.order_item_id) return { targetType: "order_item", targetId: row.order_item_id };
  if (row.reimbursement_id) return { targetType: "reimbursement", targetId: row.reimbursement_id };
  throw new AuthError(400, "invalid_attachment_target");
}

function toSummary(row: {
  id: string;
  space_id: string;
  filename: string;
  mime_type: string;
  size_bytes: number;
  sha256: string;
  uploaded_by_user_id: string;
  created_at: string;
}): AttachmentSummary {
  return {
    id: row.id,
    space_id: row.space_id,
    filename: row.filename,
    mime_type: row.mime_type as AllowedAttachmentMime,
    size_bytes: row.size_bytes,
    sha256: row.sha256,
    uploaded_by_user_id: row.uploaded_by_user_id,
    created_at: row.created_at,
  };
}

export function createUploadTicket(
  ctx: ActorContext,
  publicOrigin: string,
  input: Record<string, unknown>,
): CreateUploadTicketResult {
  const space = resolveActiveSpace(ctx.db, ctx.userId, input.space_id);
  const target = parseAttachmentTarget(input);
  const rawToken = randomToken();
  const tokenHash = hashTokenSync(rawToken);
  const ticketId = crypto.randomUUID();
  const nowIso = ctx.clock.nowIso();
  const expiresAt = new Date(ctx.clock.nowMs() + UPLOAD_TICKET_TTL_SECONDS * 1000).toISOString();

  const label = ctx.db.tx(() => {
    ctx.assertCredential();
    assertSpaceWrite(ctx.db, space.id, ctx.userId);
    const resolved = resolveTargetLabel(ctx.db, space.id, target);
    if (!resolved) throw new AuthError(404, "attachment_target_not_found");

    const tickets = target.targetType === "fixed_asset" ? "fixed_asset_upload_tickets" : "upload_tickets";
    // Prune a small batch of expired unused tickets opportunistically.
    ctx.db.run(
      `DELETE FROM ${tickets} WHERE id IN (
         SELECT id FROM ${tickets} WHERE used_at IS NULL AND expires_at <= ? LIMIT 32
       )`,
      nowIso,
    );

    const col = targetColumn(target.targetType);
    ctx.db.run(
      `INSERT INTO ${tickets} (id, token_hash, space_id, user_id, ${col}, expires_at, created_at)
       VALUES (?, ?, ?, ?, ?, ?, ?)`,
      ticketId,
      tokenHash,
      space.id,
      ctx.userId,
      target.targetId,
      expiresAt,
      nowIso,
    );
    return resolved;
  });

  return {
    ticket_id: ticketId,
    space_id: space.id,
    target_type: target.targetType,
    target_id: target.targetId,
    target_label: label,
    upload_url: `${publicOrigin}/upload?ticket=${rawToken}`,
    expires_at: expiresAt,
  };
}

interface TicketRow {
  id: string;
  space_id: string;
  user_id: string;
  fixed_asset_id: string | null;
  payment_id: string | null;
  order_id: string | null;
  order_item_id: string | null;
  reimbursement_id: string | null;
  expires_at: string;
  used_at: string | null;
}

function loadValidTicket(
  db: LedgerDb,
  userId: string,
  rawTicket: unknown,
  nowIso: string,
): { row: TicketRow; target: AttachmentTarget } {
  if (typeof rawTicket !== "string" || !TOKEN_PATTERN.test(rawTicket)) {
    throw new AuthError(400, "invalid_upload_ticket");
  }
  const row = db.get<TicketRow>(
    `SELECT id, space_id, user_id, payment_id, order_id, order_item_id, reimbursement_id, expires_at, used_at, NULL AS fixed_asset_id
     FROM upload_tickets WHERE token_hash = ?
     UNION ALL SELECT id, space_id, user_id, NULL, NULL, NULL, NULL, expires_at, used_at, fixed_asset_id
     FROM fixed_asset_upload_tickets WHERE token_hash = ?`,
    hashTokenSync(rawTicket),
    hashTokenSync(rawTicket),
  );
  if (!row) throw new AuthError(404, "upload_ticket_not_found");
  if (row.user_id !== userId) throw new AuthError(403, "upload_ticket_forbidden");
  if (row.used_at !== null) throw new AuthError(409, "upload_ticket_already_used");
  if (row.expires_at <= nowIso) throw new AuthError(410, "upload_ticket_expired");
  return { row, target: targetFromTicketRow(row) };
}

export function inspectUploadTicket(
  ctx: ActorContext,
  input: Record<string, unknown>,
): InspectUploadTicketResult {
  const nowIso = ctx.clock.nowIso();
  const { row, target } = loadValidTicket(ctx.db, ctx.userId, input.ticket, nowIso);
  const space = resolveActiveSpace(ctx.db, ctx.userId, row.space_id);
  const label = resolveTargetLabel(ctx.db, space.id, target);
  if (!label) throw new AuthError(404, "attachment_target_not_found");
  return {
    ticket_id: row.id,
    space_id: space.id,
    space_name: space.name,
    target_type: target.targetType,
    target_id: target.targetId,
    target_label: label,
    expires_at: row.expires_at,
  };
}

/**
 * Single-step atomic attachment upload:
 * validates filename/MIME/size/magic bytes -> writes content-addressed file (`tmp -> fsync -> rename`)
 * -> writes `files` + `file_links` (and consumes ticket if present) inside `BEGIN IMMEDIATE`.
 * If the DB transaction fails, deletes the object if no active row references its SHA-256.
 */
export function uploadAttachment(
  ctx: ActorContext,
  store: FileObjectStore,
  params: {
    spaceId?: string;
    target?: AttachmentTarget;
    ticket?: string;
    filename: string;
    mimeType: string;
    bytes: Uint8Array;
  },
  options: AttachmentWriteOptions = {},
): { file: AttachmentSummary } {
  const filename = parseFilename(params.filename);
  const mimeType = parseMimeType(params.mimeType);
  const sizeBytes = params.bytes.byteLength;
  if (sizeBytes < 1) throw new AuthError(400, "invalid_file_size");
  if (sizeBytes > MAX_ATTACHMENT_SIZE_BYTES) throw new AuthError(413, "file_too_large");

  const detected = detectAllowedMimeFromBytes(params.bytes);
  if (!detected) throw new AuthError(415, "invalid_file_content");
  if (!isMimeCompatibleWithDetected(mimeType, detected)) {
    throw new AuthError(415, "mime_magic_mismatch");
  }

  const nowIso = ctx.clock.nowIso();
  let spaceId: string;
  let target: AttachmentTarget;
  let ticketId: string | null = null;

  if (params.ticket !== undefined) {
    const valid = loadValidTicket(ctx.db, ctx.userId, params.ticket, nowIso);
    spaceId = valid.row.space_id;
    target = valid.target;
    ticketId = valid.row.id;
  } else {
    if (!params.target) throw new AuthError(400, "invalid_attachment_target");
    spaceId = resolveActiveSpace(ctx.db, ctx.userId, params.spaceId).id;
    target = params.target;
  }

  // Preflight check before touching disk.
  resolveActiveSpace(ctx.db, ctx.userId, spaceId);
  if (!resolveTargetLabel(ctx.db, spaceId, target)) {
    throw new AuthError(404, "attachment_target_not_found");
  }

  const { sha256 } = store.put(params.bytes);
  const fileId = crypto.randomUUID();
  const linkId = crypto.randomUUID();
  const col = targetColumn(target.targetType);

  try {
    const file = ctx.db.tx(() => {
      ctx.assertCredential();
      assertSpaceWrite(ctx.db, spaceId, ctx.userId);
      if (!resolveTargetLabel(ctx.db, spaceId, target)) {
        throw new AuthError(404, "attachment_target_not_found");
      }

      if (ticketId !== null) {
        const consumed = ctx.db.run(
          `UPDATE ${target.targetType === "fixed_asset" ? "fixed_asset_upload_tickets" : "upload_tickets"} SET used_at = ?
           WHERE id = ? AND user_id = ? AND space_id = ? AND used_at IS NULL AND expires_at > ?`,
          nowIso,
          ticketId,
          ctx.userId,
          spaceId,
          nowIso,
        );
        if (consumed.changes !== 1) throw new AuthError(409, "upload_ticket_unavailable");
      }

      const spaceQuota =
        options.quotaOverrideBytes ??
        ctx.db.value<number>("SELECT storage_quota_bytes FROM spaces WHERE id = ?", "storage_quota_bytes", spaceId) ??
        536_870_912;
      const usedBytes =
        ctx.db.value<number>("SELECT COALESCE(SUM(size_bytes), 0) AS used FROM files WHERE space_id = ?", "used", spaceId) ??
        0;
      if (usedBytes + sizeBytes > spaceQuota) {
        throw new AuthError(409, "space_storage_quota_exceeded");
      }

      ctx.db.run(
        `INSERT INTO files (id, space_id, uploaded_by_user_id, sha256, filename, mime_type, size_bytes, created_at)
         VALUES (?, ?, ?, ?, ?, ?, ?, ?)`,
        fileId,
        spaceId,
        ctx.userId,
        sha256,
        filename,
        mimeType,
        sizeBytes,
        nowIso,
      );
      ctx.db.run(
        `INSERT INTO ${target.targetType === "fixed_asset" ? "fixed_asset_file_links" : "file_links"} (id, space_id, file_id, ${col}, created_at)
         VALUES (?, ?, ?, ?, ?)`,
        linkId,
        spaceId,
        fileId,
        target.targetId,
        nowIso,
      );

      return toSummary({
        id: fileId,
        space_id: spaceId,
        filename,
        mime_type: mimeType,
        size_bytes: sizeBytes,
        sha256,
        uploaded_by_user_id: ctx.userId,
        created_at: nowIso,
      });
    });

    return { file };
  } catch (error) {
    try {
      deleteObjectIfUnreferenced(ctx.db, store, sha256);
    } catch {}
    throw error;
  }
}

export function readAttachmentContent(
  ctx: ActorContext,
  store: FileObjectStore,
  fileId: string,
): { file: AttachmentSummary; bytes: Uint8Array } {
  if (!fileId || !fileId.trim() || fileId.length > 128) {
    throw new AuthError(400, "invalid_file_id");
  }
  const row = ctx.db.get<{
    id: string;
    space_id: string;
    filename: string;
    mime_type: string;
    size_bytes: number;
    sha256: string;
    uploaded_by_user_id: string;
    created_at: string;
  }>(
    `SELECT f.id, f.space_id, f.filename, f.mime_type, f.size_bytes, f.sha256, f.uploaded_by_user_id, f.created_at
     FROM files f
     JOIN spaces s ON s.id = f.space_id AND s.status = 'active'
     JOIN space_members sm ON sm.space_id = f.space_id AND sm.user_id = ?
     WHERE f.id = ?`,
    ctx.userId,
    fileId.trim(),
  );
  if (!row) throw new AuthError(404, "file_not_found");

  const bytes = store.read(row.sha256);
  if (!bytes || bytes.byteLength !== row.size_bytes || sha256Hex(bytes) !== row.sha256) {
    throw new AuthError(503, "storage_unavailable");
  }
  return { file: toSummary(row), bytes };
}

export function listAttachments(
  ctx: ActorContext,
  input: Record<string, unknown>,
): ListAttachmentsResult {
  const space = resolveActiveSpace(ctx.db, ctx.userId, input.space_id);
  const target = parseAttachmentTarget(input);
  if (!resolveTargetLabel(ctx.db, space.id, target)) {
    throw new AuthError(404, "attachment_target_not_found");
  }
  const col = targetColumn(target.targetType);
  const rows = ctx.db.all<{
    id: string;
    space_id: string;
    filename: string;
    mime_type: string;
    size_bytes: number;
    sha256: string;
    uploaded_by_user_id: string;
    created_at: string;
  }>(
    `SELECT f.id, f.space_id, f.filename, f.mime_type, f.size_bytes, f.sha256, f.uploaded_by_user_id, f.created_at
     FROM files f
     JOIN ${target.targetType === "fixed_asset" ? "fixed_asset_file_links" : "file_links"} fl ON fl.space_id = f.space_id AND fl.file_id = f.id
     WHERE f.space_id = ? AND fl.${col} = ?
     ORDER BY f.created_at DESC, f.id DESC`,
    space.id,
    target.targetId,
  );
  return {
    space_id: space.id,
    target_type: target.targetType,
    target_id: target.targetId,
    attachments: rows.map(toSummary),
  };
}

export function deleteAttachment(
  ctx: ActorContext,
  store: FileObjectStore,
  fileId: string,
): DeleteAttachmentResult {
  if (!fileId || !fileId.trim() || fileId.length > 128) {
    throw new AuthError(400, "invalid_file_id");
  }
  const trimmedId = fileId.trim();

  const deleted = ctx.db.tx(() => {
    ctx.assertCredential();
    const row = ctx.db.get<{ id: string; space_id: string; sha256: string }>(
      `SELECT f.id, f.space_id, f.sha256
       FROM files f
       JOIN spaces s ON s.id = f.space_id AND s.status = 'active'
       JOIN space_members sm ON sm.space_id = f.space_id AND sm.user_id = ?
       WHERE f.id = ?`,
      ctx.userId,
      trimmedId,
    );
    if (!row) throw new AuthError(404, "file_not_found");
    assertSpaceWrite(ctx.db, row.space_id, ctx.userId);
    ctx.db.run("DELETE FROM files WHERE space_id = ? AND id = ?", row.space_id, row.id);
    return row;
  });

  const objectDeleted = deleteObjectIfUnreferenced(ctx.db, store, deleted.sha256);
  return {
    deleted_file_id: deleted.id,
    space_id: deleted.space_id,
    object_deleted: objectDeleted,
  };
}

export function assertNoActiveReimbursementAttachmentsInTx(
  db: LedgerDb,
  spaceId: string,
  reimbursementId: string,
): void {
  const linked = db.get(
    "SELECT 1 FROM file_links WHERE space_id = ? AND reimbursement_id = ? LIMIT 1",
    spaceId,
    reimbursementId,
  );
  if (linked) throw new AuthError(409, "reimbursement_has_attachments");
  db.run(
    "DELETE FROM upload_tickets WHERE space_id = ? AND reimbursement_id = ?",
    spaceId,
    reimbursementId,
  );
}
