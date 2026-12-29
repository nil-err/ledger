#!/usr/bin/env node
import { spawnSync } from "node:child_process";
import { createHash } from "node:crypto";
import {
  copyFileSync, createReadStream, mkdirSync, mkdtempSync, readFileSync,
  readdirSync, rmSync, writeFileSync,
} from "node:fs";
import { join, resolve } from "node:path";
import { backup, DatabaseSync } from "node:sqlite";
import { fileURLToPath } from "node:url";

process.umask(0o077);
if (process.argv.length !== 4) throw new Error("Usage: backup-restore-drill.mjs DATA_DIR NEW_BACKUP_DIR");
const source = resolve(process.argv[2]);
const output = resolve(process.argv[3]);
const server = fileURLToPath(new URL("../dist/server/main.mjs", import.meta.url));
const database = "ledger.sqlite";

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

// Never reuse an existing backup. Publish the manifest only after both checks succeed.
mkdirSync(output);
mkdirSync(join(output, "objects"));
const db = new DatabaseSync(join(source, database), { readOnly: true });
try {
  await backup(db, join(output, database));
} finally {
  db.close();
}
const paths = [database];
for (const entry of readdirSync(join(source, "objects"), { withFileTypes: true })) {
  if (entry.name === ".tmp") continue;
  if (!entry.isFile() || !/^[a-f0-9]{64}$/.test(entry.name)) throw new Error("Unexpected object entry");
  const path = "objects/" + entry.name;
  copyFileSync(join(source, path), join(output, path));
  paths.push(path);
}

const restored = mkdtempSync(join(output, ".restore-"));
try {
  mkdirSync(join(restored, "objects"));
  const manifest = [];
  for (const path of paths) {
    const hash = await digest(join(output, path));
    if (path !== database && path !== "objects/" + hash) throw new Error("Invalid object digest");
    copyFileSync(join(output, path), join(restored, path));
    if (await digest(join(restored, path)) !== hash) throw new Error("Restore checksum mismatch");
    manifest.push(hash + "  " + path);
  }
  verify(restored);
  const snapshot = new DatabaseSync(join(restored, database), { readOnly: true });
  let object;
  try {
    snapshot.prepare("SELECT count(*) FROM spaces").get();
    object = snapshot.prepare(`SELECT sha256 FROM files UNION ALL
      SELECT source_file_sha256 FROM import_batches
      WHERE status IN ('draft','committing','committed')
        AND json_type(summary_json,'$.original_size') IS NOT NULL LIMIT 1`).get();
  } finally {
    snapshot.close();
  }
  // Flip one byte without changing the size. Empty installations still exercise SQLite corruption.
  if (object) {
    const path = join(restored, "objects", object.sha256);
    const bytes = readFileSync(path);
    bytes[0] ^= 1;
    writeFileSync(path, bytes);
  } else {
    writeFileSync(join(restored, database), "damaged");
  }
  verify(restored, object
    ? /Invalid object digest|Import original digest mismatch/
    : /file is not a database|Invalid SQLite backup/);
  writeFileSync(join(output, "SHA256SUMS"), manifest.join("\n") + "\n", { flag: "wx" });
  console.log("Backup and read-only restore verified. Corruption detected:", object ? "object" : "SQLite");
} finally {
  rmSync(restored, { recursive: true, force: true });
}
