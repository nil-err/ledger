import { defineConfig } from "vite";

export default defineConfig({
  ssr: { noExternal: true },
  build: {
    ssr: "bridges/letterroost/main.ts", target: "node24", outDir: "dist/letterroost",
    rollupOptions: { output: { entryFileNames: "main.mjs" } },
  },
});
