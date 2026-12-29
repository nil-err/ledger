import { loadConfig } from "./config";
import { bridgeServer } from "./server";

function startupFailure(err: unknown) {
  const category = err instanceof SyntaxError ? "invalid_syntax" :
    err instanceof Error && "code" in err ? "system_error" : "invalid_configuration";
  const code = (err as NodeJS.ErrnoException)?.code;
  console.error(JSON.stringify({ stage: "startup", category,
    code: code && /^E[A-Z]+$/.test(code) ? code : undefined }));
  process.exitCode = 1;
}

try {
  const config = loadConfig(process.env);
  const server = bridgeServer(config);
  server.once("error", startupFailure);
  server.listen(config.port, "127.0.0.1");
  process.once("SIGTERM", () => server.close());
  process.once("SIGINT", () => server.close());
} catch (err) {
  startupFailure(err);
}
