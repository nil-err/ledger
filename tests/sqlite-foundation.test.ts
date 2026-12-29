import { existsSync, mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { describe, expect, it } from "vitest";
import {
  deleteObjectIfUnreferenced,
  FileObjectStore,
  fsyncDirectory,
  sha256Hex,
  sweepOrphanObjects,
  verifyActiveObjectReferences,
} from "../src/platform/object-store";
import { applyMigrations, LedgerDb, loadMigrationsFromDir } from "../src/platform/sqlite";

const MIGRATIONS_DIR = resolve(import.meta.dirname, "../migrations");

describe("SQLite foundation (WAL, PRAGMAs, transactions, clean migrations, FileObjectStore)", () => {
  it("enforces WAL, NORMAL synchronous, busy_timeout=5000, foreign_keys=ON and temp_store=MEMORY on real file DB (L-01)", ({ onTestFinished }) => {
    const dir = mkdtempSync(join(tmpdir(), "ledger-sqlite-"));
    onTestFinished(() => rmSync(dir, { recursive: true, force: true }));

    const db = LedgerDb.open(join(dir, "ledger.sqlite"));
    onTestFinished(() => db.close());

    expect(db.value<string>("PRAGMA journal_mode", "journal_mode")?.toLowerCase()).toBe("wal");
    expect(db.value<number>("PRAGMA synchronous", "synchronous")).toBe(1); // NORMAL
    expect(db.value<number>("PRAGMA busy_timeout", "timeout")).toBe(5000);
    expect(db.value<number>("PRAGMA foreign_keys", "foreign_keys")).toBe(1);
    expect(db.value<number>("PRAGMA temp_store", "temp_store")).toBe(2);
    const reader = LedgerDb.open(join(dir, "ledger.sqlite"), { readOnly: true });
    onTestFinished(() => reader.close());
    expect(reader.value<number>("PRAGMA temp_store", "temp_store")).toBe(2);
  });

  it("applies consolidated clean baseline migration idempotently with zero legacy D1/R2 tables", () => {
    const db = LedgerDb.open(":memory:");
    try {
      const files = loadMigrationsFromDir(MIGRATIONS_DIR);
      expect(files.length).toBeGreaterThanOrEqual(1);
      expect(files[0]!.name).toBe("0001_init.sql");

      const first = applyMigrations(db, files);
      expect(first.applied).toEqual(files.map((f) => f.name));
      expect(first.skipped).toEqual([]);

      const second = applyMigrations(db, files);
      expect(second.applied).toEqual([]);
      expect(second.skipped).toEqual(files.map((f) => f.name));

      const tables = new Set(
        db
          .all<{ name: string }>("SELECT name FROM sqlite_master WHERE type = 'table'")
          .map((r) => r.name),
      );

      // Required core tables present
      for (const expected of [
        "schema_migrations",
        "system_state",
        "users",
        "web_sessions",
        "local_credentials",
        "personal_access_tokens",
        "spaces",
        "space_members",
        "accounts",
        "categories",
        "payments",
        "orders",
        "order_items",
        "refunds",
        "reimbursements",
        "reimbursement_items",
        "reimbursement_payouts",
        "reimbursement_cash_returns",
        "files",
        "file_links",
        "upload_tickets",
        "import_batches",
        "source_records",
        "import_mapping_profiles",
        "monthly_reports",
        "monthly_evidence_drafts",
      ]) {
        expect(tables.has(expected), `missing table ${expected}`).toBe(true);
      }

      // Obsolete Workers/D1/R2/complex-reimbursement tables removed
      for (const removed of [
        "d1_migrations",
        "_batch_guard",
        "user_identities",
        "oauth_login_states",
        "local_objects",
        "file_gc_jobs",
        "reimbursement_adjustments",
        "reimbursement_offset_applications",
      ]) {
        expect(tables.has(removed), `legacy table ${removed} must not exist`).toBe(false);
      }

      expect(db.get("PRAGMA foreign_key_check")).toBeUndefined();
    } finally {
      db.close();
    }
  });

  it("rolls back BEGIN IMMEDIATE transactions and nested SAVEPOINTs cleanly on failure", () => {
    const db = LedgerDb.open(":memory:");
    try {
      applyMigrations(db, loadMigrationsFromDir(MIGRATIONS_DIR));
      expect(() =>
        db.tx(() => {
          db.run("INSERT INTO system_state (singleton, initialized_at) VALUES (1, '2026-06-01T00:00:00.000Z')");
          throw new Error("boom");
        }),
      ).toThrow("boom");
      expect(db.get("SELECT 1 FROM system_state")).toBeUndefined();

      db.tx(() => {
        db.run("INSERT INTO system_state (singleton, initialized_at) VALUES (1, '2026-06-01T00:00:00.000Z')");
        expect(() =>
          db.tx(() => {
            db.run(
              "INSERT INTO users (id, display_name, created_at, updated_at) VALUES ('u1', 'Demo', '2026-06-01T00:00:00.000Z', '2026-06-01T00:00:00.000Z')",
            );
            throw new Error("inner");
          }),
        ).toThrow("inner");
      });
      expect(db.get("SELECT 1 FROM system_state")).toBeDefined();
      expect(db.get("SELECT 1 FROM users WHERE id = 'u1'")).toBeUndefined();
    } finally {
      db.close();
    }
  });

  it("stores objects atomically by SHA-256, rejects path traversal, cleans orphans and ignores rolled_back batches (L-10)", ({ onTestFinished }) => {
    const dir = mkdtempSync(join(tmpdir(), "ledger-obj-"));
    onTestFinished(() => rmSync(dir, { recursive: true, force: true }));

    const db = LedgerDb.open(join(dir, "ledger.sqlite"));
    onTestFinished(() => db.close());
    applyMigrations(db, loadMigrationsFromDir(MIGRATIONS_DIR));

    const store = new FileObjectStore(join(dir, "objects"));
    const payload = new TextEncoder().encode("synthetic-receipt-bytes");
    const digest = sha256Hex(payload);

    const saved = store.put(payload, digest);
    expect(saved).toEqual({ sha256: digest, sizeBytes: payload.byteLength });
    expect(new Uint8Array(store.read(digest)!)).toEqual(payload);

    // Content-addressed dedup is idempotent
    expect(store.put(payload, digest)).toEqual(saved);

    // Strict SHA-256 validation prevents path traversal
    expect(() => store.pathFor("../etc/passwd")).toThrow();
    expect(() => store.pathFor("A".repeat(64))).toThrow();

    // Unreferenced file can be deleted cleanly
    expect(deleteObjectIfUnreferenced(db, store, digest)).toBe(true);
    expect(store.stat(digest)).toBeNull();

    // Verify rolled_back import batch with missing object does NOT fail startup integrity check (L-10)
    db.run(
      "INSERT INTO users (id, display_name, created_at, updated_at) VALUES ('u1', 'Demo', '2026-06-01T00:00:00.000Z', '2026-06-01T00:00:00.000Z')",
    );
    db.run(
      "INSERT INTO spaces (id, kind, name, created_by_user_id, created_at, updated_at) VALUES ('s1', 'personal', 'Demo', 'u1', '2026-06-01T00:00:00.000Z', '2026-06-01T00:00:00.000Z')",
    );
    db.run(
      `INSERT INTO import_batches (id, space_id, created_by_user_id, source_platform, filename, source_file_sha256, status, summary_json, created_at, rolled_back_at)
       VALUES ('b_rb', 's1', 'u1', 'alipay', 'demo.csv', ?, 'rolled_back', ?, '2026-06-01T00:00:00.000Z', '2026-06-01T00:01:00.000Z')`,
      digest,
      JSON.stringify({ expected_chunks: 1, original_size: payload.byteLength }),
    );
    expect(() => verifyActiveObjectReferences(db, store, { verifyDigests: true })).not.toThrow();

    // P1-4: Parent directory fsync works cleanly on real directory and propagates ENOENT on missing path
    expect(() => fsyncDirectory(store.objectsDir)).not.toThrow();
    expect(() => fsyncDirectory(join(dir, "does-not-exist"))).toThrow();

    // Orphan sweep cleans unreferenced objects when grace period elapsed
    store.put(payload);
    expect(existsSync(store.pathFor(digest))).toBe(true);
    const swept = sweepOrphanObjects(db, store, { graceMs: 0 });
    expect(swept.deletedObjects).toBe(1);
    expect(store.stat(digest)).toBeNull();
  });
});
