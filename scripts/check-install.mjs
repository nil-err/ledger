// Offline preflight for the self-hosted Node 24 + SQLite configuration. Never print config values or private filenames.
import { execFileSync } from "node:child_process";
import { existsSync, readdirSync, readFileSync } from "node:fs";
import { parseEnv } from "node:util";

const deployment = process.argv[2] === "--deployment";
if (process.argv.length !== (deployment ? 3 : 2)) {
  throw Error("Usage: node scripts/check-install.mjs [--deployment]");
}

function check(condition, message) {
  if (!condition) {
    console.error(message);
    process.exitCode = 1;
  }
}

// Archives lack a git index. Scan even ignored names, except installed dependencies and build output.
function archiveFiles(prefix = "") {
  return readdirSync(prefix || ".", { withFileTypes: true }).flatMap((entry) => {
    const path = prefix + entry.name;
    if ((path === "node_modules" || path === "dist") && entry.isDirectory()) return [];
    return entry.isDirectory() ? archiveFiles(path + "/") : [path];
  });
}

const checkout = readdirSync(".").includes(".git");
if (deployment && !checkout) throw Error("部署检查需要在 Git 工作区根目录运行。");
const files = checkout
  ? execFileSync("git", ["ls-files", "-z", "--cached", "--others", "--exclude-standard"], {
      encoding: "utf8",
    }).split("\0")
  : archiveFiles();

const privateFile =
  /^(?:\.env(?:\..*)?|\.dev\.vars(?:\..*)?|wrangler\.(?:local\..+|jsonc?|toml)|.*\.(?:(?:sqlite3?|db)(?:-wal|-shm)?|csv|xlsx?|zip|pem|key|sql\.gz))$/is;
check(
  !files.some((path) => {
    const name = path.split("/").at(-1);
    return (
      (/\.sql$/i.test(name) && !path.startsWith("migrations/")) ||
      (privateFile.test(name) && ![".dev.vars.example", ".env.example"].includes(name))
    );
  }),
  "发现可能公开的私有配置、数据库、凭据或账单文件，请检查工作目录与 Git 索引（如有）。",
);

const envTemplatePath = "selfhost/.env.example";
check(existsSync(envTemplatePath), "缺少自托管环境变量示例模板 selfhost/.env.example。");
if (existsSync(envTemplatePath)) {
  const parsed = parseEnv(readFileSync(envTemplatePath, "utf8"));
  const origin = parsed.PUBLIC_ORIGIN ?? "";
  const url = URL.parse(origin);
  check(
    Boolean(url && url.protocol === "https:" && /(^|\.)example\.com$/.test(url.hostname)),
    "公开模板 PUBLIC_ORIGIN 应仅保留 example.com 示例站点。",
  );
  const secretKeys = ["JWT_SIGNING_SECRET", "BOOTSTRAP_INVITE_CODE", "BOOTSTRAP_SECRET", "TOTP_KEY"];
  check(
    secretKeys.every((key) => !parsed[key] || parsed[key].trim() === ""),
    "公开模板中包含非空敏感字段，请清空密钥与引导码占位值。",
  );
}

if (existsSync("Dockerfile")) {
  const dockerfile = readFileSync("Dockerfile", "utf8");
  check(/\bHEALTHCHECK\b/.test(dockerfile), "Dockerfile 缺少 HEALTHCHECK 指令。");
}

if (deployment) {
  const envFile = process.env.LEDGER_CONFIG;
  check(Boolean(envFile && existsSync(envFile)), "部署检查需通过 LEDGER_CONFIG 指定本地环境配置文件。");
  if (envFile && existsSync(envFile)) {
    const parsed = parseEnv(readFileSync(envFile, "utf8"));
    const origin = parsed.PUBLIC_ORIGIN ?? "";
    const url = URL.parse(origin);
    check(
      Boolean(url && url.protocol === "https:" && url.origin === origin && !/(^|\.)example\.com$/.test(url.hostname)),
      "PUBLIC_ORIGIN 必须为实际 HTTPS origin，不能有路径、尾斜杠或 example.com。",
    );
    const jwt = parsed.JWT_SIGNING_SECRET?.trim() ?? "";
    const totp = parsed.TOTP_KEY?.trim() ?? "";
    check(jwt.length >= 32 && totp.length >= 32 && jwt !== totp, "JWT_SIGNING_SECRET 与 TOTP_KEY 必须独立且至少 32 字符。");
  }
}

if (!process.exitCode) {
  console.log(
    deployment
      ? "自托管部署配置静态检查通过，仍需核对挂载目录权限与备份策略。"
      : checkout
        ? "公开模板与 Git 文件名检查通过。"
        : "公开模板与源码包文件名检查通过。",
  );
}
