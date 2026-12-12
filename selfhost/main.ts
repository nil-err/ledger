import { existsSync, lstatSync, readFileSync } from "node:fs";
import { parseEnv } from "node:util";
import { verifyBackup } from "./verify";
import { openLedger } from "./server";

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
  const database = directory + "/ledger.sqlite";
  checkPrivate(directory, true);
  if (process.argv[2] === "--verify") {
    checkPrivate(database);
    verifyBackup(database);
    console.log("Ledger integrity check passed");
    return;
  }
  if (process.argv.length > 2) throw new Error("Unknown command");
  checkPrivate(configFile);
  if (existsSync(database)) checkPrivate(database);
  const config = parseEnv(readFileSync(configFile, "utf8"));
  const ledger = await openLedger(database, config);
  let stopping = false;
  async function stop() {
    if (stopping) return;
    stopping = true;
    await ledger.close();
  }
  process.once("SIGTERM", stop);
  process.once("SIGINT", stop);
  ledger.server.on("error", () => {
    console.error("Ledger listener failed");
    process.exitCode = 1;
    void stop();
  });
  ledger.server.listen(Number(process.env.LEDGER_LISTEN_PORT ?? 8080), process.env.LEDGER_HOST ?? "127.0.0.1", () => {
    const address = ledger.server.address();
    if (address && typeof address !== "string") console.log("Ledger listening on port " + address.port);
  });
}

main().catch(() => {
  console.error("Ledger failed. Check private permissions, configuration, migrations and database integrity.");
  process.exitCode = 1;
});
