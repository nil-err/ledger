export type MigrationFile = {
  readonly name: string;
  readonly sql: string;
};

export interface ApplyMigrationsOptions {
  readonly upToPrefix?: string;
  readonly migrationsTableName?: string;
}

export interface ApplyMigrationsResult {
  readonly applied: readonly string[];
  readonly skipped: readonly string[];
}

export class OptimisticLockConflictError extends Error {
  readonly status = 409;
  readonly code = "CONFLICT";

  constructor(message = "Optimistic lock conflict after maximum retry attempts", options?: ErrorOptions) {
    super(message, options);
    this.name = "OptimisticLockConflictError";
  }
}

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

    // Single-line comment
    if (ch === "-" && next === "-") {
      i += 2;
      while (i < sql.length && sql[i] !== "\n") {
        i += 1;
      }
      if (i < sql.length) {
        current += "\n";
        i += 1;
      }
      continue;
    }

    // Block comment
    if (ch === "/" && next === "*") {
      i += 2;
      while (i < sql.length && !(sql[i] === "*" && sql[i + 1] === "/")) {
        i += 1;
      }
      i += 2;
      current += " ";
      continue;
    }

    // Single-quoted string literal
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

    // Double-quoted identifier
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
      if (trimmed.length > 0) {
        statements.push(trimmed);
      }
      current = "";
      i += 1;
      continue;
    }

    current += ch;
    i += 1;
  }

  const trailing = current.trim();
  if (trailing.length > 0) {
    statements.push(trailing);
  }

  return statements;
}

export function selectMigrationsUpToPrefix(
  migrations: readonly MigrationFile[],
  upToPrefix?: string,
): MigrationFile[] {
  const sorted = [...migrations].sort((a, b) => {
    const orderDiff = parseMigrationOrder(a.name) - parseMigrationOrder(b.name);
    return orderDiff !== 0 ? orderDiff : a.name.localeCompare(b.name);
  });

  if (upToPrefix === undefined) {
    return sorted;
  }

  const targetOrder = parseMigrationOrder(upToPrefix);
  const selected = sorted.filter((m) => parseMigrationOrder(m.name) <= targetOrder);
  if (selected.length === 0) {
    throw new RangeError(`No migrations matched prefix "${upToPrefix}"`);
  }
  return selected;
}

export async function isForeignKeysEnabled(db: D1Database): Promise<boolean> {
  const row = await db.prepare("PRAGMA foreign_keys").first<{ foreign_keys: number }>();
  return row?.foreign_keys === 1;
}

export async function ensureForeignKeysEnabled(db: D1Database): Promise<void> {
  await db.prepare("PRAGMA foreign_keys = ON").run();
  const enabled = await isForeignKeysEnabled(db);
  if (!enabled) {
    throw new Error("Failed to enable SQLite PRAGMA foreign_keys = ON on D1 binding");
  }
}

/**
 * Applies incremental SQL migrations in strict numeric prefix order.
 *
 * Uses Wrangler's standard `d1_migrations` tracking table so migrations are
 * idempotent and compatible with `wrangler d1 migrations apply`.
 */
export async function applyMigrations(
  db: D1Database,
  migrations: readonly MigrationFile[],
  options: ApplyMigrationsOptions = {},
): Promise<ApplyMigrationsResult> {
  const tableName = options.migrationsTableName ?? "d1_migrations";
  if (!TABLE_NAME_RE.test(tableName)) {
    throw new RangeError(`Invalid migrations table name: "${tableName}"`);
  }

  await ensureForeignKeysEnabled(db);

  await db
    .prepare(
      `CREATE TABLE IF NOT EXISTS ${tableName} (
        id INTEGER PRIMARY KEY AUTOINCREMENT,
        name TEXT UNIQUE,
        applied_at TIMESTAMP DEFAULT CURRENT_TIMESTAMP NOT NULL
      )`,
    )
    .run();

  const existing = await db
    .prepare(`SELECT name FROM ${tableName} ORDER BY id ASC`)
    .all<{ name: string }>();
  const appliedSet = new Set(existing.results.map((row) => row.name));

  const selected = selectMigrationsUpToPrefix(migrations, options.upToPrefix);
  const applied: string[] = [];
  const skipped: string[] = [];

  for (const migration of selected) {
    if (appliedSet.has(migration.name)) {
      skipped.push(migration.name);
      continue;
    }

    const rawStatements = splitSqlStatements(migration.sql);
    const statements = rawStatements.filter((stmt) => !PRAGMA_FOREIGN_KEYS_ON_RE.test(stmt));

    // Re-affirm foreign keys outside the batch transaction because SQLite ignores
    // PRAGMA foreign_keys changes inside an active transaction.
    await ensureForeignKeysEnabled(db);

    const batch: D1PreparedStatement[] = statements.map((stmt) => db.prepare(stmt));
    batch.push(db.prepare(`INSERT INTO ${tableName} (name) VALUES (?)`).bind(migration.name));

    await db.batch(batch);
    applied.push(migration.name);
    appliedSet.add(migration.name);
  }

  return { applied, skipped };
}

/**
 * Builds a `_batch_guard` assertion statement for use inside `db.batch([...])`.
 *
 * When `conditionSql` evaluates to false (0 or NULL), the `CHECK (ok = 1)`
 * constraint on `_batch_guard` fails and rolls back the entire D1 batch with
 * zero side effects.
 */
export function batchGuardStatement(
  db: D1Database,
  conditionSql: string,
  bindings: readonly unknown[] = [],
): D1PreparedStatement {
  const sql = `INSERT OR REPLACE INTO _batch_guard(id, ok) VALUES (1, CASE WHEN (${conditionSql}) THEN 1 ELSE 0 END)`;
  const stmt = db.prepare(sql);
  return bindings.length > 0 ? stmt.bind(...bindings) : stmt;
}

function collectErrorMessages(error: unknown): string {
  const messages: string[] = [];
  let current: unknown = error;
  let depth = 0;

  while (current !== null && current !== undefined && depth < 5) {
    if (current instanceof Error) {
      messages.push(current.message);
      current = current.cause;
    } else if (typeof current === "string") {
      messages.push(current);
      break;
    } else if (typeof current === "object" && "message" in current && typeof current.message === "string") {
      messages.push(current.message);
      current = "cause" in current ? (current as { cause?: unknown }).cause : undefined;
    } else {
      break;
    }
    depth += 1;
  }

  return messages.join(" | ");
}

/**
 * Returns true when an error comes from a `_batch_guard` `CHECK (ok = 1)` failure.
 */
export function isBatchGuardConflictError(error: unknown): boolean {
  const message = collectErrorMessages(error);
  return (
    message.includes("CHECK constraint failed") &&
    (message.includes("chk_batch_guard_ok") ||
      message.includes("_batch_guard") ||
      message.includes("ok = 1"))
  );
}

export interface OptimisticLockRetryOptions {
  readonly maxAttempts?: number;
  readonly generateAttemptToken?: () => string;
  readonly isConflictError?: (error: unknown) => boolean;
}

export interface OptimisticLockRetryResult<T> {
  readonly value: T;
  readonly attempts: number;
}

/**
 * Executes a D1 read-compute-batch command with bounded retries on `_batch_guard`
 * optimistic-lock conflicts (default max 3 attempts per architecture §4.1).
 */
export async function runWithOptimisticLockRetry<T>(
  operation: (context: { attempt: number; attemptToken: string }) => Promise<T>,
  options: OptimisticLockRetryOptions = {},
): Promise<OptimisticLockRetryResult<T>> {
  const maxAttempts = options.maxAttempts ?? 3;
  if (!Number.isInteger(maxAttempts) || maxAttempts < 1) {
    throw new RangeError(`maxAttempts must be a positive integer, got ${maxAttempts}`);
  }

  const generateAttemptToken = options.generateAttemptToken ?? (() => crypto.randomUUID());
  const isConflictError = options.isConflictError ?? isBatchGuardConflictError;

  let lastConflict: unknown;

  for (let attempt = 1; attempt <= maxAttempts; attempt += 1) {
    const attemptToken = generateAttemptToken();
    try {
      const value = await operation({ attempt, attemptToken });
      return { value, attempts: attempt };
    } catch (error) {
      if (!isConflictError(error)) {
        throw error;
      }
      lastConflict = error;
    }
  }

  throw new OptimisticLockConflictError(
    `Optimistic lock conflict persisted after ${maxAttempts} attempt(s)`,
    { cause: lastConflict },
  );
}
