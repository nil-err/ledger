import { createApp } from "./app";
import type { AppDeps, LedgerEnv } from "./env";
import { runFileGc } from "./ledger/attachments";
import { SystemClock } from "./platform/clock";
import { tryCreateR2ObjectStorageFromEnv } from "./platform/object-storage";

export function createWorkerHandler(
  partialDeps: Partial<AppDeps> = {},
): ExportedHandler<LedgerEnv> {
  const clock = partialDeps.clock ?? new SystemClock();
  const app = createApp({ ...partialDeps, clock });

  return {
    fetch(request: Request, env: LedgerEnv, ctx: ExecutionContext): Response | Promise<Response> {
      return app.fetch(request, env, ctx);
    },
    async scheduled(
      _controller: ScheduledController,
      env: LedgerEnv,
      _ctx: ExecutionContext,
    ): Promise<void> {
      const storage = partialDeps.objectStorage ?? tryCreateR2ObjectStorageFromEnv(env, clock);
      if (!storage) return;
      await runFileGc(env.DB, clock, storage);
    },
  };
}

const handler = createWorkerHandler();

export default handler;
export { createApp };
export type { AppDeps, LedgerEnv } from "./env";
