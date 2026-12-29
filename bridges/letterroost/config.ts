import { readFileSync, lstatSync } from "node:fs";

export type Patterns = { month: string; opening: string; closing: string; debit?: string; credit?: string };
export type Rule = {
  event_type: "mail.archived" | "mail.collected" | "mail.received";
  account_id?: string;
  folder?: string;
  from_contains?: string;
  subject_regex?: string;
  attachment_extensions?: string[];
  target_space_id: string;
  source_platform: string;
  source_account_id: string;
  parser: "generic-original" | "credit-card-summary";
  funding_account_id?: string;
  currency?: string;
  patterns?: Patterns;
  bank_kind?: "credit_card" | "deposit";
};
export type Rules = { allowed_account_ids: string[]; rules: Rule[] };

export function identifier(value: unknown): value is string {
  return typeof value === "string" && /^[\w-]{1,128}$/.test(value);
}
function text(value: unknown): value is string {
  return typeof value === "string" && !!value.trim() && value === value.trim();
}

export function validateRules(config: Rules) {
  const { allowed_account_ids: ids, rules } = config;
  if (!Array.isArray(ids) || !ids.length || !ids.every(identifier) || !Array.isArray(rules) || !rules.length)
    throw Error("Invalid account allowlist or rules");
  const fields = ["event_type", "account_id", "folder", "from_contains", "subject_regex", "attachment_extensions",
    "target_space_id", "source_platform", "source_account_id", "parser", "funding_account_id", "currency", "patterns", "bank_kind"];
  for (const rule of rules) {
    const summary = rule.parser === "credit-card-summary";
    const extensions = rule.attachment_extensions;
    if (Object.keys(rule).some(k => !fields.includes(k)) ||
        !["mail.archived", "mail.collected", "mail.received"].includes(rule.event_type) ||
        (rule.account_id !== undefined && !ids.includes(rule.account_id)) ||
        !identifier(rule.target_space_id) || rule.target_space_id !== rules[0]!.target_space_id ||
        !text(rule.source_platform) || rule.source_platform.length > 64 ||
        !text(rule.source_account_id) || rule.source_account_id.length > 128 ||
        [rule.folder, rule.from_contains, rule.subject_regex].some(v => v !== undefined && !text(v)) ||
        (!summary && rule.parser !== "generic-original") ||
        (!summary && !extensions) || (extensions !== undefined && (!Array.isArray(extensions) ||
          !extensions.length || extensions.some(e => !["csv", "xlsx", "pdf", "zip"].includes(e)))) ||
        (summary && (!identifier(rule.funding_account_id) || !/^[A-Z]{3}$/.test(rule.currency ?? ""))) ||
        (rule.bank_kind !== undefined && !["credit_card", "deposit"].includes(rule.bank_kind)))
      throw Error("Invalid bridge rule");
    if (rule.subject_regex) new RegExp(rule.subject_regex, "iu");
    if (summary || rule.bank_kind) {
      for (const field of ["month", "opening", "closing", ...(summary ? ["debit", "credit"] : [])]) {
        const pattern = rule.patterns?.[field as keyof Patterns];
        if (!text(pattern)) throw Error("Missing extraction pattern");
        new RegExp(pattern, "u");
      }
    }
  }
  return config;
}

function base(value: string | undefined) {
  const url = value && URL.parse(value);
  if (!url || !["https:", "http:"].includes(url.protocol) || url.username || url.password || url.search || url.hash)
    throw Error("Invalid service URL");
  return url.href.replace(/\/+$/, "");
}

export function loadConfig(env: NodeJS.ProcessEnv) {
  const { BRIDGE_RULES_PATH: path, LETTERROOST_PAT: pat, LETTERROOST_WEBHOOK_SECRET: secret,
    LEDGER_INGEST_TOKEN: token } = env;
  const port = Number(env.BRIDGE_PORT ?? 18424);
  if (!path || !text(secret) || !pat || !/^mh_pat_[a-f0-9]{64}$/.test(pat) ||
      !token || !/^ldg_pat_[\w-]{43}$/.test(token) || !Number.isInteger(port) || port < 1 || port > 65535)
    throw Error("Invalid bridge configuration");
  const stat = lstatSync(path);
  if (!stat.isFile() || (stat.mode & 0o077)) throw Error("Unsafe rules file");
  return { port, pat, secret, token, letterroost: base(env.LETTERROOST_BASE_URL), ledger: base(env.LEDGER_BASE_URL),
    ...validateRules(JSON.parse(readFileSync(path, "utf8"))) };
}
export type Config = ReturnType<typeof loadConfig>;
