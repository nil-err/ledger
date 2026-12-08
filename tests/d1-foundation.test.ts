import { reset } from "cloudflare:test";
import { afterEach, describe, expect, it } from "vitest";
import {
  applyMigrations,
  batchGuardStatement,
  isBatchGuardConflictError,
  isForeignKeysEnabled,
  OptimisticLockConflictError,
  runWithOptimisticLockRetry,
  selectMigrationsUpToPrefix,
} from "../src/platform/d1";
import { createTestSeam } from "./helpers/seam";

describe("D1 foundation: incremental migrations, FK/STRICT enforcement, and _batch_guard rollback", () => {
  afterEach(async () => {
    await reset();
  });

  it("applies T1 migration prefix idempotently and tracks metadata in d1_migrations", async () => {
    const seam = await createTestSeam({ applyMigrations: false });

    const firstRun = await applyMigrations(seam.db, seam.migrations, { upToPrefix: "0001" });
    expect(firstRun.applied).toEqual(["0001_t1_foundation.sql"]);
    expect(firstRun.skipped).toEqual([]);

    const secondRun = await applyMigrations(seam.db, seam.migrations, { upToPrefix: "0001" });
    expect(secondRun.applied).toEqual([]);
    expect(secondRun.skipped).toEqual(["0001_t1_foundation.sql"]);

    const tables = await seam.db
      .prepare(
        "SELECT name FROM sqlite_master WHERE type = 'table' AND name IN ('system_state', '_batch_guard', 'd1_migrations') ORDER BY name ASC",
      )
      .all<{ name: string }>();
    expect(tables.results.map((r) => r.name)).toEqual([
      "_batch_guard",
      "d1_migrations",
      "system_state",
    ]);

    // Prefix selector handles cumulative slices in numeric order
    const synthetic = [
      { name: "0003_t3_pat.sql", sql: "SELECT 3;" },
      { name: "0001_t1_foundation.sql", sql: "SELECT 1;" },
      { name: "0002_t2_auth.sql", sql: "SELECT 2;" },
    ];
    expect(selectMigrationsUpToPrefix(synthetic, "0002").map((m) => m.name)).toEqual([
      "0001_t1_foundation.sql",
      "0002_t2_auth.sql",
    ]);
    expect(() => selectMigrationsUpToPrefix(synthetic, "0000")).toThrow(RangeError);
  });

  it("enforces PRAGMA foreign_keys = ON and SQLite STRICT column constraints on real local D1", async () => {
    const seam = await createTestSeam({ upToPrefix: "0001" });

    expect(await isForeignKeysEnabled(seam.db)).toBe(true);

    // Create temporary STRICT tables to verify both FK enforcement and STRICT typing
    await seam.db.batch([
      seam.db.prepare(`
        CREATE TABLE test_parent (
          id TEXT PRIMARY KEY,
          amount_cents INTEGER NOT NULL
        ) STRICT
      `),
      seam.db.prepare(`
        CREATE TABLE test_child (
          id TEXT PRIMARY KEY,
          parent_id TEXT NOT NULL REFERENCES test_parent(id) ON DELETE RESTRICT
        ) STRICT
      `),
    ]);

    // STRICT rejects floating-point and non-integer text values in INTEGER columns
    await expect(
      seam.db
        .prepare("INSERT INTO test_parent (id, amount_cents) VALUES (?, ?)")
        .bind("p_float", 12.34)
        .run(),
    ).rejects.toThrow();

    await expect(
      seam.db
        .prepare("INSERT INTO test_parent (id, amount_cents) VALUES (?, ?)")
        .bind("p_text", "not-an-integer")
        .run(),
    ).rejects.toThrow();

    // Valid integer succeeds
    await seam.db
      .prepare("INSERT INTO test_parent (id, amount_cents) VALUES (?, ?)")
      .bind("p_1", 1000)
      .run();

    // Foreign key rejects orphan child
    await expect(
      seam.db
        .prepare("INSERT INTO test_child (id, parent_id) VALUES (?, ?)")
        .bind("c_orphan", "missing_parent")
        .run(),
    ).rejects.toThrow(/FOREIGN KEY constraint failed/);

    // Valid child succeeds, then ON DELETE RESTRICT blocks parent deletion
    await seam.db
      .prepare("INSERT INTO test_child (id, parent_id) VALUES (?, ?)")
      .bind("c_1", "p_1")
      .run();

    await expect(
      seam.db.prepare("DELETE FROM test_parent WHERE id = ?").bind("p_1").run(),
    ).rejects.toThrow(/FOREIGN KEY constraint failed/);

    // system_state CHECK constraints enforce singleton = 1 and trailing Z
    await expect(
      seam.db
        .prepare("INSERT INTO system_state (singleton, initialized_at) VALUES (?, ?)")
        .bind(2, "2026-06-15T00:00:00.000Z")
        .run(),
    ).rejects.toThrow(/CHECK constraint failed/);

    await expect(
      seam.db
        .prepare("INSERT INTO system_state (singleton, initialized_at) VALUES (?, ?)")
        .bind(1, "2026-06-15T00:00:00+08:00")
        .run(),
    ).rejects.toThrow(/CHECK constraint failed/);
  });

  it("rolls back the entire D1 db.batch() with zero side effects on stale-version _batch_guard conflict", async () => {
    const seam = await createTestSeam({ upToPrefix: "0001" });

    await seam.db.batch([
      seam.db.prepare(`
        CREATE TABLE test_aggregates (
          id TEXT PRIMARY KEY,
          balance_cents INTEGER NOT NULL,
          version INTEGER NOT NULL DEFAULT 1 CHECK (version >= 1),
          last_write_token TEXT NOT NULL DEFAULT ''
        ) STRICT
      `),
      seam.db.prepare(`
        CREATE TABLE test_audit_log (
          id TEXT PRIMARY KEY,
          aggregate_id TEXT NOT NULL REFERENCES test_aggregates(id) ON DELETE RESTRICT,
          delta_cents INTEGER NOT NULL,
          note TEXT NOT NULL
        ) STRICT
      `),
      seam.db
        .prepare("INSERT INTO test_aggregates (id, balance_cents, version) VALUES (?, ?, 1)")
        .bind("agg_1", 10_000),
    ]);

    // Both Writer 1 and Writer 2 read the exact same initial version = 1
    const snapshotForWriter1 = await seam.db
      .prepare("SELECT balance_cents, version FROM test_aggregates WHERE id = ?")
      .bind("agg_1")
      .first<{ balance_cents: number; version: number }>();
    const snapshotForWriter2 = await seam.db
      .prepare("SELECT balance_cents, version FROM test_aggregates WHERE id = ?")
      .bind("agg_1")
      .first<{ balance_cents: number; version: number }>();

    expect(snapshotForWriter1).toEqual({ balance_cents: 10_000, version: 1 });
    expect(snapshotForWriter2).toEqual({ balance_cents: 10_000, version: 1 });

    // Writer 1 commits first, advancing version 1 -> 2
    const token1 = "tok_writer_1";
    await seam.db.batch([
      seam.db
        .prepare("INSERT INTO test_audit_log (id, aggregate_id, delta_cents, note) VALUES (?, ?, ?, ?)")
        .bind("log_writer_1", "agg_1", -2_000, "writer 1 debit"),
      seam.db
        .prepare(
          "UPDATE test_aggregates SET balance_cents = ?, version = version + 1, last_write_token = ? WHERE id = ? AND version = ?",
        )
        .bind(snapshotForWriter1!.balance_cents - 2_000, token1, "agg_1", snapshotForWriter1!.version),
      batchGuardStatement(
        seam.db,
        "EXISTS(SELECT 1 FROM test_aggregates WHERE id = ? AND last_write_token = ?)",
        ["agg_1", token1],
      ),
    ]);

    // Writer 2 attempts a batch using stale version = 1, with an audit log INSERT placed BEFORE _batch_guard
    const token2 = "tok_writer_2";
    let writer2Error: unknown;
    try {
      await seam.db.batch([
        seam.db
          .prepare("INSERT INTO test_audit_log (id, aggregate_id, delta_cents, note) VALUES (?, ?, ?, ?)")
          .bind("log_writer_2_must_rollback", "agg_1", -3_000, "stale writer 2 debit"),
        seam.db
          .prepare(
            "UPDATE test_aggregates SET balance_cents = ?, version = version + 1, last_write_token = ? WHERE id = ? AND version = ?",
          )
          .bind(snapshotForWriter2!.balance_cents - 3_000, token2, "agg_1", snapshotForWriter2!.version),
        batchGuardStatement(
          seam.db,
          "EXISTS(SELECT 1 FROM test_aggregates WHERE id = ? AND last_write_token = ?)",
          ["agg_1", token2],
        ),
      ]);
    } catch (error) {
      writer2Error = error;
    }

    expect(writer2Error).toBeDefined();
    expect(isBatchGuardConflictError(writer2Error)).toBe(true);

    // Prove ZERO side effects from Writer 2: preceding INSERT was rolled back and aggregate state is untouched
    const finalAggregate = await seam.db
      .prepare("SELECT balance_cents, version, last_write_token FROM test_aggregates WHERE id = ?")
      .bind("agg_1")
      .first<{ balance_cents: number; version: number; last_write_token: string }>();
    expect(finalAggregate).toEqual({
      balance_cents: 8_000,
      version: 2,
      last_write_token: token1,
    });

    const auditRows = await seam.db
      .prepare("SELECT id, delta_cents FROM test_audit_log ORDER BY id ASC")
      .all<{ id: string; delta_cents: number }>();
    expect(auditRows.results).toEqual([{ id: "log_writer_1", delta_cents: -2_000 }]);
  });

  it("converges via bounded read-recompute retry on transient conflict and returns 409 on exhaustion", async () => {
    const seam = await createTestSeam({ upToPrefix: "0001" });

    await seam.db.batch([
      seam.db.prepare(`
        CREATE TABLE test_aggregates (
          id TEXT PRIMARY KEY,
          balance_cents INTEGER NOT NULL,
          version INTEGER NOT NULL DEFAULT 1 CHECK (version >= 1),
          last_write_token TEXT NOT NULL DEFAULT ''
        ) STRICT
      `),
      seam.db.prepare(`
        CREATE TABLE test_audit_log (
          id TEXT PRIMARY KEY,
          aggregate_id TEXT NOT NULL REFERENCES test_aggregates(id) ON DELETE RESTRICT,
          delta_cents INTEGER NOT NULL
        ) STRICT
      `),
      seam.db
        .prepare("INSERT INTO test_aggregates (id, balance_cents, version) VALUES (?, ?, 1)")
        .bind("agg_retry", 5_000),
    ]);

    // Attempt 1 sees a concurrent writer advance version 1 -> 2 before attempt 1 submits;
    // attempt 2 re-reads version = 2, recomputes, and commits cleanly.
    const outcome = await runWithOptimisticLockRetry(
      async ({ attempt, attemptToken }) => {
        const current = await seam.db
          .prepare("SELECT balance_cents, version FROM test_aggregates WHERE id = ?")
          .bind("agg_retry")
          .first<{ balance_cents: number; version: number }>();

        if (attempt === 1) {
          // Simulate a concurrent writer committing right after our read
          await seam.db.batch([
            seam.db
              .prepare("INSERT INTO test_audit_log (id, aggregate_id, delta_cents) VALUES (?, ?, ?)")
              .bind("log_concurrent", "agg_retry", -1_000),
            seam.db
              .prepare(
                "UPDATE test_aggregates SET balance_cents = balance_cents - 1000, version = version + 1, last_write_token = ? WHERE id = ? AND version = 1",
              )
              .bind("tok_concurrent", "agg_retry"),
            batchGuardStatement(
              seam.db,
              "EXISTS(SELECT 1 FROM test_aggregates WHERE id = ? AND last_write_token = ?)",
              ["agg_retry", "tok_concurrent"],
            ),
          ]);
        }

        const nextBalance = current!.balance_cents - 500;
        await seam.db.batch([
          seam.db
            .prepare("INSERT INTO test_audit_log (id, aggregate_id, delta_cents) VALUES (?, ?, ?)")
            .bind(`log_attempt_${attempt}`, "agg_retry", -500),
          seam.db
            .prepare(
              "UPDATE test_aggregates SET balance_cents = ?, version = version + 1, last_write_token = ? WHERE id = ? AND version = ?",
            )
            .bind(nextBalance, attemptToken, "agg_retry", current!.version),
          batchGuardStatement(
            seam.db,
            "EXISTS(SELECT 1 FROM test_aggregates WHERE id = ? AND last_write_token = ?)",
            ["agg_retry", attemptToken],
          ),
        ]);

        return nextBalance;
      },
      { maxAttempts: 3 },
    );

    expect(outcome).toEqual({ value: 3_500, attempts: 2 });

    const aggregateAfterRetry = await seam.db
      .prepare("SELECT balance_cents, version FROM test_aggregates WHERE id = ?")
      .bind("agg_retry")
      .first<{ balance_cents: number; version: number }>();
    expect(aggregateAfterRetry).toEqual({ balance_cents: 3_500, version: 3 });

    // Attempt 1's audit row was rolled back; only concurrent + attempt 2 exist
    const auditLogs = await seam.db
      .prepare("SELECT id, delta_cents FROM test_audit_log ORDER BY id ASC")
      .all<{ id: string; delta_cents: number }>();
    expect(auditLogs.results).toEqual([
      { id: "log_attempt_2", delta_cents: -500 },
      { id: "log_concurrent", delta_cents: -1_000 },
    ]);

    // Persistent conflict exhausts maxAttempts=3 and throws OptimisticLockConflictError (HTTP 409)
    let conflictAttempts = 0;
    let exhaustedError: unknown;
    try {
      await runWithOptimisticLockRetry(
        async ({ attemptToken }) => {
          conflictAttempts += 1;
          await seam.db.batch([
            seam.db
              .prepare("INSERT INTO test_audit_log (id, aggregate_id, delta_cents) VALUES (?, ?, ?)")
              .bind(`log_exhausted_${conflictAttempts}`, "agg_retry", -100),
            batchGuardStatement(
              seam.db,
              "EXISTS(SELECT 1 FROM test_aggregates WHERE id = ? AND last_write_token = ?)",
              ["agg_retry", attemptToken],
            ),
          ]);
        },
        { maxAttempts: 3 },
      );
    } catch (error) {
      exhaustedError = error;
    }

    expect(conflictAttempts).toBe(3);
    expect(exhaustedError).toBeInstanceOf(OptimisticLockConflictError);
    expect((exhaustedError as OptimisticLockConflictError).status).toBe(409);

    // Verify none of the 3 aborted attempts leaked rows
    const finalLogs = await seam.db
      .prepare("SELECT id FROM test_audit_log ORDER BY id ASC")
      .all<{ id: string }>();
    expect(finalLogs.results.map((r) => r.id)).toEqual(["log_attempt_2", "log_concurrent"]);

    // Non-conflict errors (FK or unrelated domain CHECK constraints) propagate immediately without retry
    let nonConflictAttempts = 0;
    await expect(
      runWithOptimisticLockRetry(async () => {
        nonConflictAttempts += 1;
        await seam.db
          .prepare("INSERT INTO test_audit_log (id, aggregate_id, delta_cents) VALUES (?, ?, ?)")
          .bind("bad_fk", "missing_aggregate", -10)
          .run();
      }),
    ).rejects.toThrow(/FOREIGN KEY constraint failed/);
    expect(nonConflictAttempts).toBe(1);

    let domainCheckAttempts = 0;
    await expect(
      runWithOptimisticLockRetry(async () => {
        domainCheckAttempts += 1;
        await seam.db
          .prepare("INSERT INTO test_aggregates (id, balance_cents, version) VALUES (?, ?, ?)")
          .bind("bad_version", 100, 0)
          .run();
      }),
    ).rejects.toThrow(/CHECK constraint failed/);
    expect(domainCheckAttempts).toBe(1);
  });

  it("rolls back a failing migration atomically without recording it in d1_migrations", async () => {
    const seam = await createTestSeam({ upToPrefix: "0001" });

    await expect(
      applyMigrations(seam.db, [
        ...seam.migrations,
        {
          name: "0002_broken_migration.sql",
          sql: `
            CREATE TABLE should_roll_back (id TEXT PRIMARY KEY) STRICT;
            INSERT INTO system_state (singleton, initialized_at) VALUES (999, 'bad-value');
          `,
        },
      ]),
    ).rejects.toThrow();

    const leakedTable = await seam.db
      .prepare("SELECT name FROM sqlite_master WHERE type = 'table' AND name = 'should_roll_back'")
      .first<{ name: string }>();
    expect(leakedTable).toBeNull();

    const appliedRows = await seam.db
      .prepare("SELECT name FROM d1_migrations ORDER BY id ASC")
      .all<{ name: string }>();
    expect(appliedRows.results.map((r) => r.name)).toEqual(["0001_t1_foundation.sql"]);
  });
});
