import { createHash, createHmac, randomBytes, timingSafeEqual } from "node:crypto";
import type { DatabaseSync } from "node:sqlite";
import { importOriginalKey } from "../src/ledger/import-storage";
import { buildContentDisposition, ObjectStorageError, type CopyObjectIfMatchParams, type ListKeysOptions,
  type ObjectStoragePort, type PresignGetParams, type PresignPutParams } from "../src/platform/object-storage";

export const objectPath = "/_private/object";
export const maxBytes = 32 * 1024 * 1024;

type Grant = { expires: number } & (
  { method: "GET"; params: PresignGetParams } | { method: "PUT"; params: PresignPutParams }
);

// Keep bytes and metadata in the same backup. Keys are opaque SQL values, never paths.
export function checkReferences(db: DatabaseSync) {
  // Pending uploads may have no object yet. Finalizing requires staging, but
  // its final key can be reserved before the copy. GC records may outlive bytes.
  const attachment = db.prepare(`SELECT f.id FROM files f LEFT JOIN local_objects o ON f.r2_key=o.key
    WHERE f.status IN ('active','finalizing') AND (o.key IS NULL OR length(o.bytes)<>f.size_bytes
      OR o.mime<>f.mime_type OR (f.sha256 IS NOT NULL AND o.etag<>f.sha256))`).get();
  if (attachment) throw new Error(`Missing or inconsistent private object for attachment ${attachment.id}`);

  const lookup = db.prepare("SELECT length(bytes) AS size, etag FROM local_objects WHERE key=?");
  const imports = db.prepare(`SELECT id, space_id, source_file_sha256,
      json_extract(summary_json,'$.original_size') AS original_size
    FROM import_batches
    WHERE json_type(summary_json,'$.original_size') IS NOT NULL
       OR (status IN ('committing','committed') AND json_extract(summary_json,'$.expected_chunks') > 0)`);
  for (const batch of imports.iterate()) {
    const size = batch.original_size;
    const digest = batch.source_file_sha256;
    if (typeof size !== "number" || !Number.isSafeInteger(size) || size < 1 || size > maxBytes ||
        typeof digest !== "string") {
      throw new Error(`Invalid import original metadata for batch ${batch.id}`);
    }
    const object = lookup.get(importOriginalKey(String(batch.space_id), String(batch.id), digest));
    if (!object) throw new Error(`Missing import original for batch ${batch.id}`);
    if (object.size !== size || object.etag !== digest) {
      throw new Error(`Import original size or digest mismatch for batch ${batch.id}`);
    }
  }
}

export class PrivateObjects implements ObjectStoragePort {
  private readonly key = randomBytes(32);

  constructor(private db: DatabaseSync, private origin: string) {
    db.exec(`CREATE TABLE IF NOT EXISTS local_objects (
      key TEXT PRIMARY KEY, mime TEXT NOT NULL, etag TEXT NOT NULL, bytes BLOB NOT NULL
    ) STRICT`);
    checkReferences(db);
  }

  private sign(payload: string) {
    return createHmac("sha256", this.key).update(payload).digest("base64url");
  }

  private issue(grant: Grant) {
    const payload = Buffer.from(JSON.stringify(grant)).toString("base64url");
    return { url: this.origin + objectPath + "?grant=" + payload + "." + this.sign(payload),
      expiresAt: new Date(grant.expires).toISOString() };
  }

  private expiry(seconds: number) {
    if (!Number.isSafeInteger(seconds) || seconds <= 0 || seconds > 3600) {
      throw new ObjectStorageError("invalid_config", "Invalid expiry");
    }
    return Date.now() + seconds * 1000;
  }

  async presignPut(params: PresignPutParams) {
    if (!Number.isSafeInteger(params.contentLength) || params.contentLength < 1 || params.contentLength > maxBytes) {
      throw new ObjectStorageError("invalid_config", "Invalid size");
    }
    const method = "PUT" as const;
    return { ...this.issue({ method, params, expires: this.expiry(params.expiresInSeconds) }), method,
      headers: { "Content-Length": String(params.contentLength), "Content-Type": params.contentType,
        "If-None-Match": "*" } };
  }

  async presignGet(params: PresignGetParams) {
    const method = "GET" as const;
    return { ...this.issue({ method, params, expires: this.expiry(params.expiresInSeconds) }), method };
  }

  async fetch(request: Request) {
    const headers = new Headers({ "Cache-Control": "private, no-store", "Referrer-Policy": "no-referrer",
      "Content-Security-Policy": "default-src 'none'; sandbox", "X-Content-Type-Options": "nosniff",
      "Cross-Origin-Resource-Policy": "same-origin" });
    const empty = (status: number) => new Response(null, { status, headers });
    const token = new URL(request.url).searchParams.get("grant") ?? "";
    const [payload, signature, extra] = token.split(".");
    if (!payload || !signature || extra !== undefined || Buffer.byteLength(signature) !== 43 ||
        !timingSafeEqual(Buffer.from(signature), Buffer.from(this.sign(payload)))) return empty(403);
    const grant: Grant = JSON.parse(Buffer.from(payload, "base64url").toString());
    if (request.method !== grant.method || Date.now() >= grant.expires) return empty(403);

    if (grant.method === "PUT") {
      const { key, contentType, contentLength } = grant.params;
      if (request.headers.get("if-none-match") !== "*" || request.headers.get("content-type") !== contentType ||
          request.headers.get("content-length") !== String(contentLength)) return empty(412);
      const bytes = Buffer.from(await request.arrayBuffer());
      if (bytes.length !== contentLength || Date.now() >= grant.expires) return empty(412);
      const etag = createHash("sha256").update(bytes).digest("hex");
      const result = this.db.prepare("INSERT INTO local_objects VALUES(?,?,?,?) ON CONFLICT(key) DO NOTHING")
        .run(key, contentType, etag, bytes);
      if (!result.changes) return empty(412);
      headers.set("ETag", '"' + etag + '"');
      return empty(200);
    }

    const { key, filename, disposition } = grant.params;
    const row = this.db.prepare("SELECT bytes, mime FROM local_objects WHERE key=?").get(key);
    if (!row) return empty(404);
    headers.set("Content-Type", String(row.mime));
    headers.set("Content-Disposition", buildContentDisposition(disposition ?? "attachment", filename));
    return new Response(row.bytes as Uint8Array<ArrayBuffer>, { headers });
  }

  async headObject(key: string) {
    const row = this.db.prepare("SELECT length(bytes) AS size, mime, etag FROM local_objects WHERE key=?").get(key);
    return row ? { key, sizeBytes: Number(row.size), contentType: String(row.mime), etag: String(row.etag) } : null;
  }

  async getObjectRange(key: string, start: number, end: number) {
    if (!Number.isSafeInteger(start) || !Number.isSafeInteger(end) || start < 0 || end < start) {
      throw new ObjectStorageError("invalid_config", "Invalid byte range");
    }
    const row = this.db.prepare("SELECT substr(bytes,?,?) AS part FROM local_objects WHERE key=?")
      .get(start + 1, end - start + 1, key);
    return row ? row.part as Uint8Array : null;
  }

  async copyObjectIfMatch(params: CopyObjectIfMatchParams) {
    const { sourceKey, destinationKey, ifMatchEtag, contentType } = params;
    const result = this.db.prepare(`INSERT INTO local_objects
      SELECT ?, coalesce(?, mime), etag, bytes FROM local_objects WHERE key=? AND etag=?
      ON CONFLICT(key) DO NOTHING`).run(destinationKey, contentType ?? null, sourceKey, ifMatchEtag);
    if (!result.changes) throw new ObjectStorageError("precondition_failed", "Object changed", 412);
    return { etag: ifMatchEtag };
  }

  async deleteObject(key: string) {
    this.db.prepare("DELETE FROM local_objects WHERE key=?").run(key);
  }

  async listKeysByPrefix(prefix: string, options: ListKeysOptions = {}) {
    const limit = Math.trunc(options.maxKeys ?? 1000);
    if (!Number.isSafeInteger(limit) || limit < 1 || limit > 1000) {
      throw new ObjectStorageError("invalid_config", "Invalid page size");
    }
    const keys = this.db.prepare(`SELECT key FROM local_objects WHERE key>? AND instr(key,?)=1
      ORDER BY key LIMIT ?`).all(options.continuationToken ?? "", prefix, limit + 1).map(row => String(row.key));
    const isTruncated = keys.length > limit;
    return { keys: keys.slice(0, limit), isTruncated, nextContinuationToken: isTruncated ? keys[limit - 1]! : null };
  }
}
