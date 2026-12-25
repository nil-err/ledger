import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { copyFileSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { test } from "node:test";

function copyTemplate(cwd) {
  mkdirSync(join(cwd, "selfhost"), { recursive: true });
  copyFileSync("selfhost/.env.example", join(cwd, "selfhost/.env.example"));
  copyFileSync("Dockerfile", join(cwd, "Dockerfile"));
}

for (const [mode, name] of [
  ["Git", "demo\nprivate.csv"],
  ["archive", ".env.demo\nprivate"],
]) {
  test(
    mode + " rejects private filenames containing a newline without printing them",
    { skip: process.platform === "win32" },
    (t) => {
      const cwd = mkdtempSync(join(tmpdir(), "ledger-newline-"));
      t.after(() => rmSync(cwd, { recursive: true, force: true }));
      copyTemplate(cwd);
      writeFileSync(join(cwd, name), "fixture-content");
      if (mode === "Git") {
        assert.equal(spawnSync("git", ["init", "-q"], { cwd }).status, 0);
        assert.equal(spawnSync("git", ["add", "-f", "--", name], { cwd }).status, 0);
      }
      const blocked = spawnSync(process.execPath, [resolve("scripts/check-install.mjs")], { cwd, encoding: "utf8" });
      assert.equal(blocked.status, 1);
      assert.match(blocked.stderr, /私有配置/);
      assert.equal(blocked.stdout, "");
      assert.doesNotMatch(blocked.stderr, /demo|private|fixture-content/);
    },
  );
}

test("source archives check private filenames without falling back on Git errors", (t) => {
  const cwd = mkdtempSync(join(tmpdir(), "ledger-archive-"));
  t.after(() => rmSync(cwd, { recursive: true, force: true }));
  const run = (...args) =>
    spawnSync(process.execPath, [resolve("scripts/check-install.mjs"), ...args], {
      cwd,
      encoding: "utf8",
      env: { PATH: "" },
    });
  copyTemplate(cwd);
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

test("selfhost/.env.example must keep secrets empty", (t) => {
  const cwd = mkdtempSync(join(tmpdir(), "ledger-env-"));
  t.after(() => rmSync(cwd, { recursive: true, force: true }));
  copyTemplate(cwd);
  const template = readFileSync(join(cwd, "selfhost/.env.example"), "utf8");
  writeFileSync(
    join(cwd, "selfhost/.env.example"),
    template.replace("BOOTSTRAP_INVITE_CODE=", "BOOTSTRAP_INVITE_CODE=synthetic-test-placeholder"),
  );
  const blocked = spawnSync(process.execPath, [resolve("scripts/check-install.mjs")], { cwd, encoding: "utf8" });
  assert.equal(blocked.status, 1);
  assert.match(blocked.stderr, /敏感字段/);
  assert.doesNotMatch(blocked.stderr, /synthetic-test-placeholder/);
});
