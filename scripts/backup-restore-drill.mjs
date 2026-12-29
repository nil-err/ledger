#!/usr/bin/env node
// Online backup + restore drill, and an offline checker for any restored Ledger data directory.
//
//   backup-restore-drill.mjs DATA_DIR NEW_BACKUP_DIR [--report FILE]
//       Online SQLite backup + object copy, isolated restore, full verification, deliberate-damage detection.
//   backup-restore-drill.mjs --verify-restored RESTORED_DIR [--report FILE] [--apply-revoke]
//       Verify a directory that already holds ledger.sqlite and objects/ (for example an unpacked backup archive).
//       Without --apply-revoke the session revocation is rehearsed on a throw-away copy of the database.
//
// Exit code 0 means: zero missing, wrong-size or corrupt referenced objects; integrity_check and foreign_key_check
// are clean; and, after the offline revocation, no interactive session or OAuth token can authenticate.
// Orphan objects are reported and never deleted.
import { spawnSync } from "node:child_process";
import { createHash } from "node:crypto";
import {
  copyFileSync, createReadStream, existsSync, mkdirSync, mkdtempSync, readFileSync,
  readdirSync, rmSync, statSync, writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { backup, DatabaseSync } from "node:sqlite";
import { fileURLToPath } from "node:url";

process.umask(0o077);
const usage = "Usage: backup-restore-drill.mjs DATA_DIR NEW_BACKUP_DIR [--report FILE]\n" +
  "       backup-restore-drill.mjs --verify-restored RESTORED_DIR [--report FILE] [--apply-revoke]";
const args = process.argv.slice(2);
const flag = (name) => {
  const i = args.indexOf(name);
  if (i < 0) return false;
  args.splice(i, 1);
  return true;
};
const option = (name) => {
  const i = args.indexOf(name);
  if (i < 0) return undefined;
  const value = args[i + 1];
  if (!value || value.startsWith("--")) throw new Error(usage);
  args.splice(i, 2);
  return resolve(value);
};
const reportPath = option("--report");
const restoredOnly = option("--verify-restored");
const applyRevoke = flag("--apply-revoke");
if (applyRevoke && !restoredOnly) throw new Error(usage);
if (restoredOnly ? args.length : args.length !== 2) throw new Error(usage);

const server = fileURLToPath(new URL("../dist/server/main.mjs", import.meta.url));
const database = "ledger.sqlite";
const hex64 = /^[a-f0-9]{64}$/;
const nowIso = () => new Date().toISOString();
const quote = (name) => '"' + name.replaceAll('"', '""') + '"';
const timer = () => { const start = performance.now(); return () => Math.round(performance.now() - start); };

async function digest(path) {
  const hash = createHash("sha256");
  for await (const bytes of createReadStream(path)) hash.update(bytes);
  return hash.digest("hex");
}

function verify(directory, expectedError) {
  const result = spawnSync(process.execPath, [server, "--verify"], {
    env: { LEDGER_DATA: directory }, encoding: "utf8",
  });
  if (expectedError) {
    if (result.status !== 1 || !expectedError.test(result.stderr)) throw new Error("Damage detection failed");
  } else if (result.status !== 0) {
    throw new Error("Restore verification failed");
  }
}

// Tables whose digest column only counts as a reference under a condition. Every other table that has a column
// named sha256 or *_sha256 is treated as "every non-null value must exist", so a future migration is covered
// without editing this script (and may fail loudly until it is classified here).
const knownSources = {
  files: { size: "size_bytes" },
  import_batches: {
    where: "status IN ('draft','committing','committed') AND json_type(summary_json,'$.original_size') IS NOT NULL",
    size: "json_extract(summary_json,'$.original_size')",
  },
};

function referenceSources(db) {
  const sources = [];
  const tables = db.prepare("SELECT name FROM sqlite_schema WHERE type = 'table' AND name NOT LIKE 'sqlite_%' ORDER BY name").all();
  for (const { name: table } of tables) {
    for (const { name: column } of db.prepare(`PRAGMA table_info(${quote(table)})`).all()) {
      if (column === "sha256" || column.endsWith("_sha256")) sources.push({ table, column, ...(knownSources[table] ?? {}) });
    }
  }
  return sources;
}

async function checkObjects(db, objects) {
  const wanted = new Map(); // digest -> declared sizes
  let invalid = 0;
  const perSource = [];
  for (const source of referenceSources(db)) {
    const sql = `SELECT ${quote(source.column)} AS sha256, ${source.size ?? "NULL"} AS size FROM ${quote(source.table)} ` +
      `WHERE ${quote(source.column)} IS NOT NULL${source.where ? " AND (" + source.where + ")" : ""}`;
    let rows = 0;
    for (const row of db.prepare(sql).all()) {
      rows++;
      if (typeof row.sha256 !== "string" || !hex64.test(row.sha256)) {
        invalid++;
        continue;
      }
      const sizes = wanted.get(row.sha256) ?? new Set();
      if (row.size !== null) sizes.add(Number(row.size));
      wanted.set(row.sha256, sizes);
    }
    perSource.push({ table: source.table, column: source.column, references: rows, classified: Boolean(knownSources[source.table]) });
  }

  const missing = [], wrongSize = [], corrupt = [];
  let bytes = 0;
  for (const [sha256, sizes] of wanted) {
    const path = join(objects, sha256);
    let info;
    try { info = statSync(path); } catch { info = undefined; }
    if (!info?.isFile()) { missing.push(sha256); continue; }
    if ([...sizes].some(size => size !== info.size)) { wrongSize.push(sha256); continue; }
    bytes += info.size;
    if (await digest(path) !== sha256) corrupt.push(sha256);
  }

  const orphans = [], unexpected = [];
  let orphanBytes = 0;
  if (existsSync(objects)) {
    for (const entry of readdirSync(objects, { withFileTypes: true })) {
      if (entry.name === ".tmp") continue;
      if (!entry.isFile() || !hex64.test(entry.name)) { unexpected.push(entry.name); continue; }
      if (!wanted.has(entry.name)) {
        orphans.push(entry.name);
        orphanBytes += statSync(join(objects, entry.name)).size;
      }
    }
  }
  return {
    sources: perSource, referenced_objects: wanted.size, referenced_bytes: bytes, sample_reference: wanted.keys().next().value ?? null,
    invalid_references: invalid, missing, wrong_size: wrongSize, corrupt,
    orphans: { count: orphans.length, bytes: orphanBytes, digests: orphans.sort().slice(0, 100) },
    unexpected_entries: unexpected.sort().slice(0, 100),
  };
}

function sessionState(db, now) {
  const count = (sql, ...params) => Number(db.prepare(sql).get(...params).n);
  return {
    live_web_sessions: count(`SELECT count(*) AS n FROM web_sessions ws JOIN users u ON u.id = ws.user_id
      WHERE ws.revoked_at IS NULL AND ws.expires_at > ? AND ws.token_version = u.token_version`, now),
    live_refresh_tokens: count(`SELECT count(*) AS n FROM oauth_refresh_tokens t JOIN oauth_refresh_families f ON f.family_id = t.family_id
      WHERE t.revoked_at IS NULL AND t.consumed_at IS NULL AND t.expires_at > ? AND f.revoked_at IS NULL`, now),
    unused_auth_codes: count("SELECT count(*) AS n FROM oauth_auth_codes WHERE used_at IS NULL"),
    token_version_sum: count("SELECT coalesce(sum(token_version), 0) AS n FROM users"),
    users: count("SELECT count(*) AS n FROM users"),
  };
}

// Mirrors the server's "revoke all tokens" transaction for every user. A restored snapshot can be older than a
// logout, password change or revocation, so it must never be trusted to keep earlier revocations.
function revokeSessions(file) {
  const db = new DatabaseSync(file);
  try {
    const before = sessionState(db, nowIso());
    const now = nowIso();
    db.exec("BEGIN IMMEDIATE");
    for (const { id } of db.prepare("SELECT id FROM users").all()) {
      db.prepare("UPDATE users SET token_version = token_version + 1, updated_at = ? WHERE id = ?").run(now, id);
      db.prepare("UPDATE web_sessions SET revoked_at = ? WHERE user_id = ? AND revoked_at IS NULL").run(now, id);
      db.prepare("DELETE FROM oauth_auth_codes WHERE user_id = ? AND used_at IS NULL").run(id);
      db.prepare("UPDATE oauth_refresh_families SET revoked_at = ?, revoke_reason = 'restore_drill' WHERE user_id = ? AND revoked_at IS NULL").run(now, id);
      db.prepare("UPDATE oauth_refresh_tokens SET revoked_at = ? WHERE user_id = ? AND revoked_at IS NULL").run(now, id);
    }
    db.exec("COMMIT");
    const after = sessionState(db, nowIso());
    // PATs are automation credentials and are deliberately left alone: they are listed for a human decision.
    const activePats = Number(db.prepare(`SELECT count(*) AS n FROM personal_access_tokens
      WHERE revoked_at IS NULL AND (expires_at IS NULL OR expires_at > ?)`).get(nowIso()).n);
    return {
      live_web_sessions_before: before.live_web_sessions, live_refresh_tokens_before: before.live_refresh_tokens,
      unused_auth_codes_before: before.unused_auth_codes,
      live_web_sessions_after: after.live_web_sessions, live_refresh_tokens_after: after.live_refresh_tokens,
      unused_auth_codes_after: after.unused_auth_codes,
      token_versions_advanced: after.token_version_sum - before.token_version_sum === before.users,
      active_pats_needing_review: activePats,
    };
  } finally {
    db.close();
  }
}

// Inspection of one data directory. Damage is reported in `failures`, not thrown.
async function inspect(directory, { applyRevoke: apply = false } = {}) {
  const elapsed = timer();
  const file = join(directory, database);
  const report = { checked_at: nowIso(), sqlite: {}, schema: {}, failures: [] };
  const fail = (reason) => report.failures.push(reason);

  const ro = new DatabaseSync(file, { readOnly: true });
  try {
    const integrity = ro.prepare("PRAGMA integrity_check").all().map(row => Object.values(row)[0]);
    report.sqlite.integrity_check = integrity.length === 1 ? integrity[0] : integrity.slice(0, 5);
    const violations = ro.prepare("PRAGMA foreign_key_check").all();
    report.sqlite.foreign_key_violations = violations.length;
    if (integrity.length !== 1 || integrity[0] !== "ok") fail("integrity_check");
    if (violations.length) fail("foreign_key_check");
    const migrations = ro.prepare("SELECT name FROM schema_migrations ORDER BY id").all();
    report.schema = { migrations: migrations.length, latest: migrations.at(-1)?.name ?? null };
    report.counts = {
      users: Number(ro.prepare("SELECT count(*) AS n FROM users").get().n),
      spaces: Number(ro.prepare("SELECT count(*) AS n FROM spaces").get().n),
      payments: Number(ro.prepare("SELECT count(*) AS n FROM payments").get().n),
    };
    report.objects = await checkObjects(ro, join(directory, "objects"));
  } finally {
    ro.close();
  }
  const o = report.objects;
  if (o.missing.length) fail("missing_objects");
  if (o.wrong_size.length) fail("wrong_size_objects");
  if (o.corrupt.length) fail("corrupt_objects");
  if (o.invalid_references) fail("invalid_object_references");

  // Rehearse the revocation on a copy unless the caller asked to apply it to the real files.
  let target = file, scratch;
  if (!apply) {
    scratch = mkdtempSync(join(tmpdir(), "ledger-revoke-"));
    target = join(scratch, database);
    const src = new DatabaseSync(file, { readOnly: true });
    try { await backup(src, target); } finally { src.close(); }
  }
  try {
    report.sessions = { applied_in_place: apply, ...revokeSessions(target) };
  } finally {
    if (scratch) rmSync(scratch, { recursive: true, force: true });
  }
  const s = report.sessions;
  if (s.live_web_sessions_after || s.live_refresh_tokens_after || s.unused_auth_codes_after || !s.token_versions_advanced)
    fail("sessions_not_revoked");
  report.elapsed_ms = elapsed();
  report.ok = report.failures.length === 0;
  return report;
}

function writeReport(report) {
  if (reportPath) writeFileSync(reportPath, JSON.stringify(report, null, 2) + "\n", { mode: 0o600 });
}

function summary(report) {
  const o = report.objects;
  return {
    ok: report.ok, failures: report.failures, integrity_check: report.sqlite.integrity_check,
    foreign_key_violations: report.sqlite.foreign_key_violations, schema_latest: report.schema.latest,
    referenced_objects: o.referenced_objects, missing: o.missing.length, wrong_size: o.wrong_size.length,
    corrupt: o.corrupt.length, orphans: o.orphans.count, unexpected_entries: o.unexpected_entries.length,
    live_sessions_before_revoke: report.sessions.live_web_sessions_before + report.sessions.live_refresh_tokens_before,
    live_sessions_after_revoke: report.sessions.live_web_sessions_after + report.sessions.live_refresh_tokens_after,
    active_pats_needing_review: report.sessions.active_pats_needing_review, elapsed_ms: report.elapsed_ms,
  };
}

if (restoredOnly) {
  const report = await inspect(restoredOnly, { applyRevoke });
  if (existsSync(server)) {
    const check = spawnSync(process.execPath, [server, "--verify"], { env: { LEDGER_DATA: restoredOnly }, encoding: "utf8" });
    report.server_verify = check.status === 0 ? "passed" : "failed";
    if (check.status !== 0) {
      report.failures.push("server_verify");
      report.ok = false;
    }
  } else {
    report.server_verify = "skipped_no_build";
  }
  writeReport(report);
  console.log(JSON.stringify(summary(report)));
  if (!report.ok) {
    console.error("Restored data failed verification: " + report.failures.join(", "));
    process.exitCode = 1;
  }
} else {
  const source = resolve(args[0]);
  const output = resolve(args[1]);
  const phases = {};
  // Never reuse an existing backup. Publish the manifest only after every check succeeds.
  mkdirSync(output);
  mkdirSync(join(output, "objects"));
  let elapsed = timer();
  const db = new DatabaseSync(join(source, database), { readOnly: true });
  try {
    await backup(db, join(output, database));
  } finally {
    db.close();
  }
  phases.snapshot_ms = elapsed();
  elapsed = timer();
  const paths = [database];
  for (const entry of readdirSync(join(source, "objects"), { withFileTypes: true })) {
    if (entry.name === ".tmp") continue;
    if (!entry.isFile() || !hex64.test(entry.name)) throw new Error("Unexpected object entry");
    const path = "objects/" + entry.name;
    copyFileSync(join(source, path), join(output, path));
    paths.push(path);
  }
  phases.copy_ms = elapsed();

  const restored = mkdtempSync(join(output, ".restore-"));
  try {
    elapsed = timer();
    mkdirSync(join(restored, "objects"));
    const manifest = [];
    for (const path of paths) {
      const hash = await digest(join(output, path));
      if (path !== database && path !== "objects/" + hash) throw new Error("Invalid object digest");
      copyFileSync(join(output, path), join(restored, path));
      if (await digest(join(restored, path)) !== hash) throw new Error("Restore checksum mismatch");
      manifest.push(hash + "  " + path);
    }
    phases.restore_ms = elapsed();
    elapsed = timer();
    verify(restored);
    const report = await inspect(restored);
    phases.verify_ms = elapsed();
    report.phases = phases;
    if (!report.ok) {
      writeReport(report);
      throw new Error("Restored copy failed full verification: " + report.failures.join(", "));
    }

    // Flip one byte of a referenced object without changing its size. Empty installations still exercise SQLite corruption.
    const sample = report.objects.sample_reference;
    if (sample) {
      const path = join(restored, "objects", sample);
      const bytes = readFileSync(path);
      bytes[0] ^= 1;
      writeFileSync(path, bytes);
      verify(restored, /Invalid object digest|Import original digest mismatch/);
      if ((await inspect(restored)).objects.corrupt.length !== 1) throw new Error("Full reference check missed the damage");
    } else {
      writeFileSync(join(restored, database), "damaged");
      verify(restored, /file is not a database|Invalid SQLite backup/);
    }
    writeFileSync(join(output, "SHA256SUMS"), manifest.join("\n") + "\n", { flag: "wx" });
    writeReport(report);
    console.log("Backup and read-only restore verified. Corruption detected:", sample ? "object" : "SQLite");
    console.log(JSON.stringify({ ...summary(report), phases }));
  } finally {
    rmSync(restored, { recursive: true, force: true });
  }
}
