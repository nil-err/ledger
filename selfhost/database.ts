import { readdirSync, readFileSync } from "node:fs";
import { join } from "node:path";
import { DatabaseSync, type SQLInputValue } from "node:sqlite";
import { applyMigrations, selectMigrationsUpToPrefix } from "../src/platform/d1";

// Prepare lazily: a migration can create a table earlier in the same batch.
class Statement {
  constructor(readonly db: DatabaseSync, readonly sql: string, readonly values: SQLInputValue[] = []) {}

  bind(...values: SQLInputValue[]) {
    return new Statement(this.db, this.sql, values);
  }

  execute() {
    const stmt = this.db.prepare(this.sql);
    if (!stmt.columns().length) {
      const { changes } = stmt.run(...this.values);
      return { success: true, results: [], meta: { changes: Number(changes) } };
    }
    const results = stmt.all(...this.values);
    // SQLite changes() retains the previous write count across reads.
    const changes = /\bRETURNING\b/i.test(this.sql)
      ? Number(this.db.prepare("SELECT changes() AS n").get()!.n) : 0;
    return { success: true, results, meta: { changes } };
  }

  async first(column?: string) {
    const row = this.db.prepare(this.sql).get(...this.values);
    return column ? row?.[column] ?? null : row ?? null;
  }

  async run() { return this.execute(); }
  async all() { return this.execute(); }
}

// Only the D1 surface consumed by Ledger. Never yield inside a transaction.
export function binding(db: DatabaseSync): D1Database {
  return {
    prepare: (sql: string) => new Statement(db, sql),
    async batch(statements: Statement[]) {
      db.exec("BEGIN IMMEDIATE");
      try {
        const results = statements.map((statement) => {
          if (statement.db !== db) throw new Error("Foreign statement");
          return statement.execute();
        });
        db.exec("COMMIT");
        return results;
      } catch (error) {
        if (db.isTransaction) db.exec("ROLLBACK");
        throw error;
      }
    },
  } as unknown as D1Database;
}

export async function migrate(db: DatabaseSync, directory = "migrations") {
  db.exec("PRAGMA busy_timeout=3000; PRAGMA foreign_keys=ON; PRAGMA synchronous=FULL");
  const files = selectMigrationsUpToPrefix(readdirSync(directory)
    .filter(name => name.endsWith(".sql"))
    .map(name => ({ name, sql: readFileSync(join(directory, name), "utf8") })));
  if (!files.length) throw new Error("Missing migrations");
  if (db.prepare("SELECT 1 FROM sqlite_schema WHERE name='d1_migrations'").get()) {
    const history = db.prepare("SELECT name FROM d1_migrations ORDER BY id").all();
    if (history.some((row, i) => row.name !== files[i]?.name)) {
      throw new Error("Incompatible migration history");
    }
  }
  const result = await applyMigrations(binding(db), files);
  if (db.prepare("PRAGMA foreign_key_check").get()) throw new Error("Invalid foreign keys");
  return result;
}
