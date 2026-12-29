import { readdirSync, readFileSync } from "node:fs";
import { join } from "node:path";
import { DatabaseSync, type SQLInputValue } from "node:sqlite";

export type SqlParam = SQLInputValue;

export type MigrationFile = {
  readonly name: string;
  readonly sql: string;
};

export interface ApplyMigrationsResult {
  readonly applied: readonly string[];
  readonly skipped: readonly string[];
}

export interface RunResult {
  readonly changes: number;
  readonly lastInsertRowid: number | bigint;
}

const MIGRATION_FILE_RE = /^(\d+)_.+\.sql$/;
const MIGRATION_PREFIX_RE = /^(\d+)/;
const TABLE_NAME_RE = /^[A-Za-z_][A-Za-z0-9_]*$/;
const PRAGMA_FOREIGN_KEYS_ON_RE = /^PRAGMA\s+foreign_keys\s*=\s*(?:ON|1|TRUE)\s*$/i;

function parseMigrationOrder(name: string): number {
  const match = MIGRATION_PREFIX_RE.exec(name);
  if (!match) {
    throw new RangeError(`Migration name must start with a numeric prefix: "${name}"`);
  }
  return Number.parseInt(match[1] ?? "", 10);
}

/**
 * Splits a SQL script into individual statements while respecting SQL comments,
 * single-quoted string literals, and double-quoted identifiers.
 */
export function splitSqlStatements(sql: string): string[] {
  const statements: string[] = [];
  let current = "";
  let i = 0;

  while (i < sql.length) {
    const ch = sql[i]!;
    const next = sql[i + 1];

    if (ch === "-" && next === "-") {
      i += 2;
      while (i < sql.length && sql[i] !== "\n") i += 1;
      if (i < sql.length) {
        current += "\n";
        i += 1;
      }
      continue;
    }

    if (ch === "/" && next === "*") {
      i += 2;
      while (i < sql.length && !(sql[i] === "*" && sql[i + 1] === "/")) i += 1;
      i += 2;
      current += " ";
      continue;
    }

    if (ch === "'") {
      current += ch;
      i += 1;
      while (i < sql.length) {
        const inner = sql[i]!;
        current += inner;
        i += 1;
        if (inner === "'") {
          if (sql[i] === "'") {
            current += "'";
            i += 1;
          } else {
            break;
          }
        }
      }
      continue;
    }

    if (ch === '"') {
      current += ch;
      i += 1;
      while (i < sql.length) {
        const inner = sql[i]!;
        current += inner;
        i += 1;
        if (inner === '"') {
          if (sql[i] === '"') {
            current += '"';
            i += 1;
          } else {
            break;
          }
        }
      }
      continue;
    }

    if (ch === ";") {
      const trimmed = current.trim();
      if (trimmed.length > 0) statements.push(trimmed);
      current = "";
      i += 1;
      continue;
    }

    current += ch;
    i += 1;
  }

  const trailing = current.trim();
  if (trailing.length > 0) statements.push(trailing);
  return statements;
}

export function loadMigrationsFromDir(directory = "migrations"): MigrationFile[] {
  const names = readdirSync(directory, { withFileTypes: true })
    .filter((entry) => entry.isFile() && MIGRATION_FILE_RE.test(entry.name))
    .map((entry) => entry.name)
    .sort((a, b) => {
      const diff = parseMigrationOrder(a) - parseMigrationOrder(b);
      return diff !== 0 ? diff : a.localeCompare(b);
    });
  return names.map((name) => ({
    name,
    sql: readFileSync(join(directory, name), "utf8"),
  }));
}

export function sqliteErrorMessage(error: unknown): string {
  const parts: string[] = [];
  let current: unknown = error;
  let depth = 0;
  while (current !== null && current !== undefined && depth < 5) {
    if (current instanceof Error) {
      parts.push(current.message);
      current = current.cause;
    } else if (typeof current === "string") {
      parts.push(current);
      break;
    } else if (typeof current === "object" && "message" in current && typeof current.message === "string") {
      parts.push(current.message);
      current = "cause" in current ? (current as { cause?: unknown }).cause : undefined;
    } else {
      break;
    }
    depth += 1;
  }
  return parts.join(" | ");
}

/**
 * Thin, type-safe synchronous SQLite wrapper over Node 24's built-in `node:sqlite`.
 *
 * Enforces WAL journal mode, NORMAL synchronous durability, 5s busy_timeout,
 * foreign_keys = ON, and atomic `BEGIN IMMEDIATE` write transactions.
 */
export class LedgerDb {
  private savepointSeq = 0;

  constructor(readonly raw: DatabaseSync, options: { readOnly?: boolean } = {}) {
    // Both normal queries and read-only verification can need temporary tables.
    this.raw.exec("PRAGMA temp_store = MEMORY;");
    if (!options.readOnly) {
      this.configurePragmas();
    } else {
      this.raw.exec("PRAGMA foreign_keys = ON");
    }
  }

  static open(filename: string, options: { readOnly?: boolean } = {}): LedgerDb {
    const raw = new DatabaseSync(filename, options.readOnly ? { readOnly: true } : {});
    return new LedgerDb(raw, options);
  }

  private configurePragmas(): void {
    this.raw.exec(
      "PRAGMA journal_mode = WAL; PRAGMA synchronous = NORMAL; PRAGMA busy_timeout = 5000; PRAGMA foreign_keys = ON;",
    );
    const fk = this.raw.prepare("PRAGMA foreign_keys").get() as { foreign_keys?: number } | undefined;
    if (fk?.foreign_keys !== 1) {
      throw new Error("Failed to enable SQLite PRAGMA foreign_keys = ON");
    }
  }

  get inTransaction(): boolean {
    return this.raw.isTransaction;
  }

  get<T = Record<string, unknown>>(sql: string, ...params: SqlParam[]): T | undefined {
    return this.raw.prepare(sql).get(...params) as T | undefined;
  }

  value<T = unknown>(sql: string, column: string, ...params: SqlParam[]): T | undefined {
    const row = this.raw.prepare(sql).get(...params) as Record<string, unknown> | undefined;
    return row ? (row[column] as T) : undefined;
  }

  all<T = Record<string, unknown>>(sql: string, ...params: SqlParam[]): T[] {
    return this.raw.prepare(sql).all(...params) as T[];
  }

  run(sql: string, ...params: SqlParam[]): RunResult {
    const result = this.raw.prepare(sql).run(...params);
    return {
      changes: Number(result.changes),
      lastInsertRowid: result.lastInsertRowid,
    };
  }

  exec(sql: string): void {
    this.raw.exec(sql);
  }

  /**
   * Executes `fn` inside a synchronous `BEGIN IMMEDIATE` transaction (or a nested
   * `SAVEPOINT` when already inside a transaction), rolling back automatically on throw.
   */
  tx<T>(fn: () => T): T {
    if (this.raw.isTransaction) {
      const name = `sp_${++this.savepointSeq}`;
      this.raw.exec(`SAVEPOINT ${name}`);
      try {
        const result = fn();
        this.raw.exec(`RELEASE SAVEPOINT ${name}`);
        return result;
      } catch (error) {
        if (this.raw.isTransaction) {
          this.raw.exec(`ROLLBACK TO SAVEPOINT ${name}; RELEASE SAVEPOINT ${name}`);
        }
        throw error;
      }
    }

    this.raw.exec("BEGIN IMMEDIATE");
    try {
      const result = fn();
      this.raw.exec("COMMIT");
      return result;
    } catch (error) {
      if (this.raw.isTransaction) {
        this.raw.exec("ROLLBACK");
      }
      throw error;
    }
  }

  close(): void {
    if (this.raw.isOpen) {
      this.raw.close();
    }
  }

  [Symbol.dispose](): void {
    this.close();
  }
}

export function applyMigrations(
  db: LedgerDb,
  migrations: readonly MigrationFile[],
  options: { readonly migrationsTableName?: string } = {},
): ApplyMigrationsResult {
  const tableName = options.migrationsTableName ?? "schema_migrations";
  if (!TABLE_NAME_RE.test(tableName)) {
    throw new RangeError(`Invalid migrations table name: "${tableName}"`);
  }

  const sorted = [...migrations].sort((a, b) => {
    const diff = parseMigrationOrder(a.name) - parseMigrationOrder(b.name);
    return diff !== 0 ? diff : a.name.localeCompare(b.name);
  });
  if (sorted.length === 0) {
    throw new Error("Missing migrations");
  }

  db.exec("PRAGMA foreign_keys = ON");
  db.exec(`CREATE TABLE IF NOT EXISTS ${tableName} (
    id INTEGER PRIMARY KEY AUTOINCREMENT,
    name TEXT NOT NULL UNIQUE,
    applied_at TEXT NOT NULL DEFAULT (strftime('%Y-%m-%dT%H:%M:%fZ', 'now'))
  ) STRICT`);

  const history = db.all<{ name: string }>(`SELECT name FROM ${tableName} ORDER BY id ASC`);
  if (history.some((row, index) => row.name !== sorted[index]?.name)) {
    throw new Error("Incompatible migration history");
  }

  const appliedSet = new Set(history.map((row) => row.name));
  const applied: string[] = [];
  const skipped: string[] = [];

  for (const migration of sorted) {
    if (appliedSet.has(migration.name)) {
      skipped.push(migration.name);
      continue;
    }

    const statements = splitSqlStatements(migration.sql).filter(
      (stmt) => !PRAGMA_FOREIGN_KEYS_ON_RE.test(stmt),
    );
    db.exec("PRAGMA foreign_keys = ON");
    db.tx(() => {
      for (const stmt of statements) {
        db.exec(stmt);
      }
      db.run(`INSERT INTO ${tableName} (name) VALUES (?)`, migration.name);
    });
    applied.push(migration.name);
    appliedSet.add(migration.name);
  }

  if (db.get("PRAGMA foreign_key_check")) {
    throw new Error("Invalid foreign keys after migrations");
  }

  return { applied, skipped };
}
