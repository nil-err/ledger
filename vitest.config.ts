import { resolve } from "node:path";
import { cloudflareTest } from "@cloudflare/vitest-plugin";
import { defineConfig } from "vitest/config";
import { loadMigrationFilesFromDir } from "./tests/helpers/migrations-loader";

export default defineConfig(async () => {
  const migrations = await loadMigrationFilesFromDir(resolve(import.meta.dirname, "migrations"));

  return {
    plugins: [
      cloudflareTest({
        wrangler: {
          configPath: "./wrangler.test.jsonc",
        },
        miniflare: {
          bindings: {
            TEST_MIGRATIONS: migrations,
          },
        },
      }),
    ],
    test: {
      include: ["tests/**/*.test.ts"],
    },
  };
});
