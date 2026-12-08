import type { LedgerEnv } from "../src/env";
import type { MigrationFile } from "../src/platform/d1";

declare global {
  namespace Cloudflare {
    interface Env extends LedgerEnv {
      TEST_MIGRATIONS: MigrationFile[];
    }

    interface GlobalProps {
      mainModule: typeof import("../src/index");
    }
  }
}

export {};
