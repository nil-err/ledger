import { readdir, readFile } from "node:fs/promises";
import { join } from "node:path";
import type { MigrationFile } from "../../src/platform/d1";

const MIGRATION_FILE_RE = /^(\d+)_.+\.sql$/;

export async function loadMigrationFilesFromDir(dirPath: string): Promise<MigrationFile[]> {
  const entries = await readdir(dirPath, { withFileTypes: true });
  const sqlFiles = entries
    .filter((entry) => entry.isFile() && MIGRATION_FILE_RE.test(entry.name))
    .map((entry) => entry.name)
    .sort((a, b) => {
      const aNum = Number.parseInt(MIGRATION_FILE_RE.exec(a)![1]!, 10);
      const bNum = Number.parseInt(MIGRATION_FILE_RE.exec(b)![1]!, 10);
      return aNum !== bNum ? aNum - bNum : a.localeCompare(b);
    });

  const migrations: MigrationFile[] = [];
  for (const name of sqlFiles) {
    const sql = await readFile(join(dirPath, name), "utf8");
    migrations.push({ name, sql });
  }
  return migrations;
}
