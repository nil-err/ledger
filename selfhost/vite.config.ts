import { defineConfig } from "vite";

export default defineConfig({
  ssr: { noExternal: true },
  build: { ssr: "selfhost/main.ts", target: "node24", outDir: "dist/server", rollupOptions: { output: { entryFileNames: "main.mjs" } } },
});
