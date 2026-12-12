import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { copyFileSync, mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { test } from "node:test";

test("source archives check private filenames without falling back on Git errors", t => {
  const cwd = mkdtempSync(join(tmpdir(), "ledger-archive-"));
  t.after(() => rmSync(cwd, { recursive: true, force: true }));
  const run = (...args) => spawnSync(process.execPath, [resolve("scripts/check-install.mjs"), ...args],
    { cwd, encoding: "utf8", env: { PATH: "" } });
  copyFileSync("wrangler.example.jsonc", join(cwd, "wrangler.example.jsonc"));
  assert.equal(run().status, 0);
  assert.match(run("--deployment").stderr, /部署检查需要/);
  mkdirSync(join(cwd, "nested"));
  writeFileSync(join(cwd, "nested/demo.csv"), "");
  const blocked = run();
  assert.equal(blocked.status, 1);
  assert.match(blocked.stderr, /私有配置/);
  assert.doesNotMatch(blocked.stderr, /demo\.csv/);
  writeFileSync(join(cwd, ".git"), "");
  assert.match(run().stderr, /git ENOENT/);
});
