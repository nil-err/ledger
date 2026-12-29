import { createHash, randomUUID } from "node:crypto";
import {
  closeSync,
  constants as fsConstants,
  existsSync,
  fsyncSync,
  mkdirSync,
  openSync,
  readdirSync,
  readFileSync,
  renameSync,
  statSync,
  unlinkSync,
  writeSync,
} from "node:fs";
import { dirname, join } from "node:path";
import type { LedgerDb } from "./sqlite";

const UNSUPPORTED_DIR_FSYNC_CODES = new Set(["EINVAL", "EBADF", "EPERM", "EISDIR", "ENOSYS", "ENOTSUP"]);

export function fsyncDirectory(dirPath: string): void {
  const openFlags =
    typeof fsConstants.O_DIRECTORY === "number"
      ? fsConstants.O_RDONLY | fsConstants.O_DIRECTORY
      : fsConstants.O_RDONLY;
  let dirFd: number;
  try {
    dirFd = openSync(dirPath, openFlags);
  } catch (error) {
    const code = (error as NodeJS.ErrnoException)?.code;
    if (code && UNSUPPORTED_DIR_FSYNC_CODES.has(code)) return;
    throw error;
  }
  try {
    fsyncSync(dirFd);
  } catch (error) {
    const code = (error as NodeJS.ErrnoException)?.code;
    if (code && UNSUPPORTED_DIR_FSYNC_CODES.has(code)) return;
    throw error;
  } finally {
    closeSync(dirFd);
  }
}

const SHA256_HEX_RE = /^[0-9a-f]{64}$/;
export const MAX_IMPORT_ORIGINAL_BYTES = 32 * 1024 * 1024;
export const MAX_ATTACHMENT_BYTES = 20 * 1024 * 1024;

export function isValidSha256Hex(value: string): boolean {
  return SHA256_HEX_RE.test(value);
}

export function sha256Hex(bytes: Uint8Array): string {
  return createHash("sha256").update(bytes).digest("hex");
}

function sanitizeFilename(filename: string): string {
  const cleaned = filename
    .replace(/[\r\n\0"\\]/g, "_")
    .replace(/[^\x20-\x7E]/g, "_")
    .trim();
  return cleaned.length > 0 ? cleaned.slice(0, 120) : "attachment";
}

function encodeRfc5987(value: string): string {
  return encodeURIComponent(value).replace(
    /[!'()*]/g,
    (ch) => `%${ch.charCodeAt(0).toString(16).toUpperCase()}`,
  );
}

export function buildContentDisposition(
  disposition: "attachment" | "inline",
  filename: string,
): string {
  const asciiFallback = sanitizeFilename(filename);
  const utf8Encoded = encodeRfc5987(filename.replace(/[\r\n\0]/g, ""));
  return `${disposition}; filename="${asciiFallback}"; filename*=UTF-8''${utf8Encoded}`;
}

/**
 * Content-addressed single-step filesystem object store rooted at `<dataDir>/objects/<sha256>`.
 *
 * Writes go through `<objectsDir>/.tmp/<uuid>` -> `fsync` -> atomic `rename` -> parent dir `fsync`.
 * All lookups strictly validate 64-character lowercase hex SHA-256 digests to prevent path traversal.
 */
export class FileObjectStore {
  damagedObjectCount = 0;
  readonly objectsDir: string;
  private readonly tmpDir: string;

  constructor(objectsDir: string, options: { readOnly?: boolean } = {}) {
    this.objectsDir = objectsDir;
    this.tmpDir = join(objectsDir, ".tmp");
    if (!options.readOnly) {
      mkdirSync(this.objectsDir, { recursive: true, mode: 0o700 });
      mkdirSync(this.tmpDir, { recursive: true, mode: 0o700 });
    }
  }

  pathFor(sha256: string): string {
    if (!isValidSha256Hex(sha256)) {
      throw new Error(`Invalid object sha256 digest: ${sha256}`);
    }
    return join(this.objectsDir, sha256);
  }

  /**
   * Atomically persists `bytes` under its SHA-256 digest via `tmp -> fsync -> rename`.
   * Content-addressed storage naturally deduplicates identical payloads.
   */
  put(bytes: Uint8Array, expectedSha256?: string): { sha256: string; sizeBytes: number } {
    const digest = sha256Hex(bytes);
    if (expectedSha256 !== undefined && digest !== expectedSha256) {
      throw new Error("Object digest mismatch");
    }
    const targetPath = this.pathFor(digest);
    if (existsSync(targetPath)) {
      const info = statSync(targetPath);
      if (info.isFile() && info.size === bytes.byteLength) {
        return { sha256: digest, sizeBytes: bytes.byteLength };
      }
    }

    mkdirSync(this.tmpDir, { recursive: true, mode: 0o700 });
    const tempPath = join(this.tmpDir, `${randomUUID()}.tmp`);
    const fd = openSync(tempPath, "wx", 0o600);
    try {
      let offset = 0;
      while (offset < bytes.byteLength) {
        offset += writeSync(fd, bytes, offset, bytes.byteLength - offset);
      }
      fsyncSync(fd);
    } catch (error) {
      closeSync(fd);
      try { unlinkSync(tempPath); } catch {}
      throw error;
    }
    closeSync(fd);

    try {
      renameSync(tempPath, targetPath);
    } catch (error) {
      try { unlinkSync(tempPath); } catch {}
      throw error;
    }

    fsyncDirectory(dirname(targetPath));

    return { sha256: digest, sizeBytes: bytes.byteLength };
  }

  stat(sha256: string): { sizeBytes: number } | null {
    const targetPath = this.pathFor(sha256);
    if (!existsSync(targetPath)) return null;
    const info = statSync(targetPath);
    if (!info.isFile()) return null;
    return { sizeBytes: info.size };
  }

  read(sha256: string): Uint8Array | null {
    const targetPath = this.pathFor(sha256);
    if (!existsSync(targetPath)) return null;
    return readFileSync(targetPath);
  }

  delete(sha256: string): boolean {
    const targetPath = this.pathFor(sha256);
    if (!existsSync(targetPath)) return false;
    try {
      unlinkSync(targetPath);
      return true;
    } catch (error) {
      if ((error as NodeJS.ErrnoException)?.code === "ENOENT") return false;
      throw error;
    }
  }

  listDigests(): string[] {
    if (!existsSync(this.objectsDir)) return [];
    return readdirSync(this.objectsDir, { withFileTypes: true })
      .filter((entry) => entry.isFile() && isValidSha256Hex(entry.name))
      .map((entry) => entry.name);
  }

  /**
   * Removes stale `.tmp` files left behind by interrupted writes.
   */
  sweepTempFiles(olderThanMs = 5 * 60_000, nowMs = Date.now()): number {
    if (!existsSync(this.tmpDir)) return 0;
    let removed = 0;
    for (const entry of readdirSync(this.tmpDir, { withFileTypes: true })) {
      if (!entry.isFile()) continue;
      const fullPath = join(this.tmpDir, entry.name);
      try {
        const info = statSync(fullPath);
        if (nowMs - info.mtimeMs >= olderThanMs) {
          unlinkSync(fullPath);
          removed += 1;
        }
      } catch {}
    }
    return removed;
  }
}

/**
 * Checks whether a SHA-256 object still has any active reference in `files` or active
 * `import_batches` (`draft` / `committing` / `committed` with stored `original_size`).
 */
export function hasActiveObjectReference(db: LedgerDb, sha256: string): boolean {
  const fileRef = db.get("SELECT 1 FROM files WHERE sha256 = ? LIMIT 1", sha256);
  if (fileRef) return true;
  const importRef = db.get(
    `SELECT 1 FROM import_batches
     WHERE source_file_sha256 = ?
       AND status IN ('draft', 'committing', 'committed')
       AND json_type(summary_json, '$.original_size') IS NOT NULL
     LIMIT 1`,
    sha256,
  );
  return Boolean(importRef);
}

/**
 * Deletes an object file from disk if and only if no active DB record references it.
 */
export function deleteObjectIfUnreferenced(
  db: LedgerDb,
  store: FileObjectStore,
  sha256: string,
): boolean {
  if (!isValidSha256Hex(sha256)) return false;
  if (hasActiveObjectReference(db, sha256)) return false;
  return store.delete(sha256);
}

/**
 * Sweeps unreferenced object files (older than `graceMs`, default 0 when called explicitly
 * or 5 minutes in background timer) and stale `.tmp` files.
 */
export function sweepOrphanObjects(
  db: LedgerDb,
  store: FileObjectStore,
  options: { graceMs?: number; nowMs?: number } = {},
): { deletedObjects: number; deletedTempFiles: number } {
  const graceMs = options.graceMs ?? 5 * 60_000;
  const nowMs = options.nowMs ?? Date.now();
  const activeSet = new Set<string>();
  for (const row of db.all<{ sha256: string }>("SELECT DISTINCT sha256 FROM files")) {
    activeSet.add(row.sha256);
  }
  for (const row of db.all<{ sha256: string }>(
    `SELECT DISTINCT source_file_sha256 AS sha256 FROM import_batches
     WHERE source_file_sha256 IS NOT NULL
       AND status IN ('draft', 'committing', 'committed')
       AND json_type(summary_json, '$.original_size') IS NOT NULL`,
  )) {
    activeSet.add(row.sha256);
  }

  let deletedObjects = 0;
  for (const digest of store.listDigests()) {
    if (activeSet.has(digest)) continue;
    const fullPath = store.pathFor(digest);
    try {
      const info = statSync(fullPath);
      if (graceMs <= 0 || nowMs - info.mtimeMs >= graceMs) {
        if (store.delete(digest)) deletedObjects += 1;
      }
    } catch {}
  }

  const deletedTempFiles = store.sweepTempFiles(graceMs, nowMs);
  return { deletedObjects, deletedTempFiles };
}

/**
 * Verifies every active `files` row and every active (`draft`/`committing`/`committed`)
 * import batch original has a matching object on disk with expected byte size (and optional
 * full SHA-256 recomputation for offline backup verification).
 *
 * Explicitly ignores `rolled_back` batches (fixes L-10).
 */
export function verifyActiveObjectReferences(
  db: LedgerDb,
  store: FileObjectStore,
  options: { verifyDigests?: boolean; reportDamage?: boolean } = {},
): void {
  const damaged = new Set<string>();
  const verifyDigests = options.verifyDigests ?? false;

  const files = db.all<{ id: string; sha256: string; size_bytes: number }>(
    "SELECT id, sha256, size_bytes FROM files",
  );
  for (const file of files) {
    if (!isValidSha256Hex(file.sha256)) {
      throw new Error(`Invalid sha256 digest for attachment ${file.id}`);
    }
    const meta = store.stat(file.sha256);
    if (!meta || meta.sizeBytes !== file.size_bytes) {
      if (options.reportDamage) {
        damaged.add(file.sha256);
        continue;
      }
      throw new Error(`Missing or inconsistent object for attachment ${file.id}`);
    }
    if (verifyDigests) {
      const bytes = store.read(file.sha256);
      if (!bytes || sha256Hex(bytes) !== file.sha256) {
        throw new Error(`Invalid object digest for attachment ${file.id}`);
      }
    }
  }

  const imports = db.all<{
    id: string;
    source_file_sha256: string | null;
    original_size: number | null;
  }>(
    `SELECT id, source_file_sha256,
       json_extract(summary_json, '$.original_size') AS original_size
     FROM import_batches
     WHERE status IN ('draft', 'committing', 'committed')
       AND (
         json_type(summary_json, '$.original_size') IS NOT NULL
         OR (status IN ('committing', 'committed') AND json_extract(summary_json, '$.expected_chunks') > 0)
       )`,
  );
  for (const batch of imports) {
    const size = batch.original_size;
    const digest = batch.source_file_sha256;
    if (
      typeof size !== "number" ||
      !Number.isSafeInteger(size) ||
      size < 1 ||
      size > MAX_IMPORT_ORIGINAL_BYTES ||
      typeof digest !== "string" ||
      !isValidSha256Hex(digest)
    ) {
      throw new Error(`Invalid import original metadata for batch ${batch.id}`);
    }
    const meta = store.stat(digest);
    if (options.reportDamage && meta?.sizeBytes !== size) {
      damaged.add(digest);
      continue;
    }
    if (!meta) {
      throw new Error(`Missing import original for batch ${batch.id}`);
    }
    if (meta.sizeBytes !== size) {
      throw new Error(`Import original size mismatch for batch ${batch.id}`);
    }
    if (verifyDigests) {
      const bytes = store.read(digest);
      if (!bytes || sha256Hex(bytes) !== digest) {
        throw new Error(`Import original digest mismatch for batch ${batch.id}`);
      }
    }
  }
  if (options.reportDamage) store.damagedObjectCount = damaged.size;
}
