import { existsSync, lstatSync, readFileSync } from "node:fs";
import { join } from "node:path";
import { parseEnv } from "node:util";
import { formatSanitizedErrorLog, openLedger } from "./server";
import { verifyBackup } from "./verify";

function checkPrivate(path: string, directory = false) {
  const info = lstatSync(path);
  if (!(directory ? info.isDirectory() : info.isFile()) || (info.mode & 0o077)) {
    throw new Error("Unsafe file permissions");
  }
}

async function main() {
  process.umask(0o077);
  const directory = process.env.LEDGER_DATA ?? "/data";
  const configFile = process.env.LEDGER_CONFIG ?? "/run/ledger.env";
  const database = join(directory, "ledger.sqlite");
  const objectsDir = join(directory, "objects");

  checkPrivate(directory, true);
  if (process.argv[2] === "--verify") {
    checkPrivate(database);
    verifyBackup(database, objectsDir);
    console.log("Ledger integrity check passed");
    return;
  }
  if (process.argv.length > 2) throw new Error("Unknown command");
  checkPrivate(configFile);
  if (existsSync(database)) checkPrivate(database);
  const config = parseEnv(readFileSync(configFile, "utf8"));
  const ledger = await openLedger(database, config, { objectsDir });

  let stopping = false;
  async function stop() {
    if (stopping) return;
    stopping = true;
    await ledger.close();
  }
  process.once("SIGTERM", stop);
  process.once("SIGINT", stop);
  ledger.server.on("error", (error) => {
    console.error(formatSanitizedErrorLog("listener_failed", error));
    process.exitCode = 1;
    void stop();
  });
  ledger.server.listen(Number(process.env.LEDGER_LISTEN_PORT ?? 8080), process.env.LEDGER_HOST ?? "127.0.0.1", () => {
    const address = ledger.server.address();
    if (address && typeof address !== "string") {
      console.log(JSON.stringify({ level: "info", ts: new Date().toISOString(), event: "listening", port: address.port }));
    }
  });
}

main().catch((error) => {
  console.error(formatSanitizedErrorLog("startup_failed", error));
  process.exitCode = 1;
});
