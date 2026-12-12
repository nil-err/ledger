// Offline preflight for the root-level Workers configuration. Never print config values.
import { execFileSync } from "node:child_process";
import { readdirSync, readFileSync } from "node:fs";
import ts from "typescript";

const deployment = process.argv[2] === "--deployment";
if (process.argv.length !== (deployment ? 3 : 2)) throw Error("Usage: node scripts/check-install.mjs [--deployment]");
function check(condition, message) {
  if (!condition) {
    console.error(message);
    process.exitCode = 1;
  }
}

// Archives lack an index. Scan even ignored names, except installed dependencies.
function archiveFiles(prefix = "") {
  return readdirSync(prefix || ".", { withFileTypes: true }).flatMap(entry => {
    const path = prefix + entry.name;
    if (path === "node_modules" && entry.isDirectory()) return [];
    return entry.isDirectory() ? archiveFiles(path + "/") : [path];
  });
}
const checkout = readdirSync(".").includes(".git");
if (deployment && !checkout) throw Error("部署检查需要在 Git 工作区根目录运行。");
const files = checkout
  ? execFileSync("git", ["ls-files", "-z", "--cached", "--others", "--exclude-standard"],
    { encoding: "utf8" }).split("\0")
  : archiveFiles();
const privateFile = /^(?:\.env(?:\..*)?|\.dev\.vars(?:\..*)?|wrangler\.(?:local\..+|jsonc?|toml)|.*\.(?:(?:sqlite3?|db)(?:-wal|-shm)?|csv|xlsx?|zip|pem|key|sql\.gz))$/is;
check(!files.some(path => {
  const name = path.split("/").at(-1);
  return (/\.sql$/i.test(name) && !path.startsWith("migrations/")) ||
    privateFile.test(name) && ![".dev.vars.example", ".env.example"].includes(name);
}), "发现可能公开的私有配置、数据库、凭据或账单文件，请检查工作目录与 Git 索引（如有）。");

const file = deployment ? "wrangler.jsonc" : "wrangler.example.jsonc";
const parsed = ts.parseConfigFileTextToJson(file, readFileSync(file, "utf8"));
if (parsed.error || !parsed.config) throw Error("请检查 Wrangler JSONC 语法。");
const { assets, d1_databases, vars = {}, main, name } = parsed.config;
const db = Array.isArray(d1_databases) && d1_databases.find(binding => binding.binding === "DB");
check(parsed.config.compatibility_flags?.includes("nodejs_compat"), "请启用 nodejs_compat。");
check(main === "src/index.ts" && assets?.binding === "ASSETS" && assets.directory === "./dist/client",
  "检查 Worker 入口、ASSETS 与 Web 构建目录。");
check(["/healthz", "/api/*", "/mcp", "/oauth/*", "/.well-known/*", "/upload"]
  .every(path => assets?.run_worker_first?.includes(path)), "检查 assets.run_worker_first 路由。");
check(db && db.migrations_dir === "migrations" && db.database_name, "检查 DB 绑定与迁移目录。");
check(!Object.keys(vars).some(key => /SECRET|PASSWORD|TOKEN|ACCESS_KEY|PRIVATE_KEY|TOTP_KEY|BOOTSTRAP_INVITE_CODE/i.test(key)),
  "vars 中有敏感字段，请使用 Worker secrets。");
const originals = parsed.config.r2_buckets?.find(item => item.binding === "IMPORT_ORIGINALS");
check(originals?.bucket_name && (deployment ? originals.bucket_name !== "ledger-imports-example" :
  originals.bucket_name === "ledger-imports-example"), "检查私有账单桶 IMPORT_ORIGINALS 与示例名称。");
const placeholder = "00000000-0000-0000-0000-000000000000";
if (deployment) {
  const url = URL.parse(vars.PUBLIC_ORIGIN);
  check(url?.protocol === "https:" && url.origin === vars.PUBLIC_ORIGIN && !/(^|\.)example\.com$/.test(url.hostname),
    "PUBLIC_ORIGIN 必须为实际 HTTPS origin，不能有路径或尾斜杠。");
  check(name && name !== "ledger-example" && db?.database_name !== "ledger-db-example" &&
    db?.database_id !== placeholder && /^[\da-f]{8}(?:-[\da-f]{4}){3}-[\da-f]{12}$/i.test(db?.database_id),
    "替换 Worker 名称、D1 名称与数据库 ID。");
  check(!vars.R2_S3_ENDPOINT?.includes("0".repeat(32)) && vars.R2_BUCKET_NAME !== "ledger-attachments-example",
    "替换 R2 示例配置，或在不用附件时移除这两项。");
} else {
  check(db?.database_id === placeholder && vars.PUBLIC_ORIGIN === "https://ledger.example.com",
    "公开模板应仅保留示例 D1 ID 与站点。");
}
if (!process.exitCode) console.log(deployment ? "部署配置静态检查通过，仍需核对远端资源与密钥。" :
  checkout ? "公开模板与 Git 文件名检查通过。" : "公开模板与源码包文件名检查通过。");
