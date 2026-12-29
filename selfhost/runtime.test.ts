import { spawn, spawnSync } from "node:child_process";
import { once } from "node:events";
import { chmodSync, cpSync, mkdirSync, mkdtempSync, rmSync, statSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { expect, it } from "vitest";

it("runs the packaged server with only dist and migrations, enforcing private modes and structured logs", async ({ onTestFinished }) => {
  const cwd = mkdtempSync(join(tmpdir(), "ledger-runtime-"));
  onTestFinished(() => rmSync(cwd, { recursive: true, force: true }));
  for (const dir of ["dist/client", "dist/server", "migrations"]) {
    cpSync(dir, join(cwd, dir), { recursive: true });
  }
  const data = join(cwd, "data");
  const config = join(cwd, "config");
  mkdirSync(data, { mode: 0o700 });
  writeFileSync(
    config,
    [
      "PUBLIC_ORIGIN=https://ledger.example.com:8443",
      "TOTP_KEY=" + crypto.randomUUID(),
      "JWT_SIGNING_SECRET=" + crypto.randomUUID(),
      "BOOTSTRAP_INVITE_CODE=" + crypto.randomUUID(),
    ].join("\n"),
    { mode: 0o600 },
  );
  const options = { cwd, env: { LEDGER_DATA: data, LEDGER_CONFIG: config, LEDGER_LISTEN_PORT: "0" } };
  const args = ["dist/server/main.mjs"];

  chmodSync(data, 0o755);
  const badDir = spawnSync(process.execPath, args, { ...options, timeout: 3000, encoding: "utf8" });
  expect(badDir.status).toBe(1);
  expect(JSON.parse(badDir.stderr.trim())).toMatchObject({ level: "error", event: "startup_failed" });

  chmodSync(data, 0o750);
  chmodSync(config, 0o644);
  expect(spawnSync(process.execPath, args, { ...options, timeout: 3000 }).status).toBe(1);
  chmodSync(config, 0o640);
  symlinkSync(config, config + ".link");
  options.env.LEDGER_CONFIG = config + ".link";

  for (let i = 0; i < 2; i += 1) {
    const child = spawn(process.execPath, args, options);
    const exited = once(child, "exit");
    try {
      const line = await Promise.race([once(child.stdout, "data"), exited]);
      const parsed = JSON.parse(String(line[0]).trim()) as { event: string; port: number };
      expect(parsed.event).toBe("listening");
      expect(parsed.port).toBeGreaterThan(0);
      const origin = "http://127.0.0.1:" + parsed.port;
      expect((await fetch(origin + "/health")).status).toBe(200);
      expect((await fetch(origin + "/api/auth/options")).status).toBe(200);
      expect(statSync(join(data, "ledger.sqlite")).mode & 0o777).toBe(0o600);
    } finally {
      child.kill("SIGTERM");
      expect((await exited)[0]).toBe(0);
    }
  }
  expect(spawnSync(process.execPath, [...args, "--verify"], { ...options, timeout: 3000 }).status).toBe(0);
});
