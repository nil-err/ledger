import { dirname, join } from "node:path";
import { FileObjectStore, verifyActiveObjectReferences } from "../src/platform/object-store";
import { LedgerDb } from "../src/platform/sqlite";

// Offline only. Do not run migrations or start cleanup while inspecting a backup.
export function verifyBackup(filename: string, objectsDir = join(dirname(filename), "objects")) {
  const db = LedgerDb.open(filename, { readOnly: true });
  try {
    const integrity = db.get<{ integrity_check?: string }>("PRAGMA integrity_check");
    if (integrity?.integrity_check !== "ok" || db.get("PRAGMA foreign_key_check")) {
      throw new Error("Invalid SQLite backup");
    }
    const store = new FileObjectStore(objectsDir, { readOnly: true });
    verifyActiveObjectReferences(db, store, { verifyDigests: true });
  } finally {
    db.close();
  }
}
