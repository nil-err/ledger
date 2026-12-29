#!/usr/bin/env node
// Deterministic offline bundler for Ledger's Apple JavaScriptCore statement engine.
// Usage (from repo root): `node apple/Tools/build-statement-bundle.mjs`

import { readFile, stat } from "node:fs/promises";
import { resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { build } from "vite";

const here = fileURLToPath(new URL(".", import.meta.url));
const repoRoot = resolve(here, "..", "..");
const entryPath = resolve(here, "statement-engine-entry.ts");
const outDir = resolve(repoRoot, "apple", "Resources", "StatementEngine");
const outFile = resolve(outDir, "statement-engine.bundle.js");

await build({
  configFile: false,
  root: repoRoot,
  logLevel: "warn",
  define: {
    "process.env.NODE_ENV": '"production"',
  },
  build: {
    outDir,
    emptyOutDir: true,
    minify: "esbuild",
    sourcemap: false,
    target: "es2022",
    lib: {
      entry: entryPath,
      name: "LedgerStatementEngine",
      formats: ["iife"],
      fileName: () => "statement-engine.bundle.js",
    },
    rollupOptions: {
      external: [],
    },
  },
});

const content = await readFile(outFile, "utf8");
const info = await stat(outFile);

// Sanity guards: ensure pure JS with zero Node built-ins or private domain leakage.
if (/\brequire\s*\(\s*["']node:/.test(content) || /\bfrom\s*["']node:/.test(content)) {
  throw new Error("Generated JSC bundle unexpectedly references a Node built-in module.");
}
if (/BEGIN [A-Z ]*PRIVATE KEY|ldg_app_|ldg_pat_/.test(content)) {
  throw new Error("Generated JSC bundle unexpectedly contains a secret token or private key marker.");
}

console.log(`Built ${outFile} (${(info.size / 1024).toFixed(1)} KiB)`);
