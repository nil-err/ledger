import { createHash } from "node:crypto";
import { DatabaseSync } from "node:sqlite";
import { checkReferences } from "./objects";

// Offline only. Do not run migrations or start GC while inspecting a backup.
export function verifyBackup(filename: string) {
  using db = new DatabaseSync(filename, { readOnly: true });
  if (db.prepare("PRAGMA integrity_check").get()?.integrity_check !== "ok" ||
      db.prepare("PRAGMA foreign_key_check").get()) throw new Error("Invalid SQLite backup");
  checkReferences(db);
  // References bind stored digests to batch/file metadata. Recompute the
  // digest from the bytes as well, including objects staged outside a reference.
  for (const row of db.prepare("SELECT bytes, etag FROM local_objects").iterate()) {
    if (createHash("sha256").update(row.bytes as Uint8Array).digest("hex") !== row.etag) {
      throw new Error("Invalid object digest");
    }
  }
}
