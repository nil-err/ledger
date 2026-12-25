import { applyMigrations, loadMigrationsFromDir, type LedgerDb } from "../src/platform/sqlite";

export function migrate(db: LedgerDb, directory = "migrations") {
  const files = loadMigrationsFromDir(directory);
  if (files.length === 0) throw new Error("Missing migrations");

  if (db.get("SELECT 1 FROM sqlite_schema WHERE type = 'table' AND name = 'schema_migrations'")) {
    const history = db.all<{ name: string }>("SELECT name FROM schema_migrations ORDER BY id");
    if (history.some((row, i) => row.name !== files[i]?.name)) {
      throw new Error("Incompatible migration history");
    }
  }

  const result = applyMigrations(db, files);
  if (db.get("PRAGMA foreign_key_check")) {
    throw new Error("Invalid foreign keys");
  }
  return result;
}
