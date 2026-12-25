import { loadConfig } from "./config";
import { bridgeServer } from "./server";

try {
  const config = loadConfig(process.env);
  const server = bridgeServer(config);
  server.listen(config.port, "127.0.0.1");
  process.once("SIGTERM", () => server.close());
  process.once("SIGINT", () => server.close());
} catch {
  console.error("Unable to start bridge. Check credentials, service URLs, private rules and permissions.");
  process.exitCode = 1;
}
