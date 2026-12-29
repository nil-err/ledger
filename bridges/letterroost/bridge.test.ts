import { spawnSync } from "node:child_process";
import { createHmac, randomBytes } from "node:crypto";
import { once } from "node:events";
import { chmodSync, symlinkSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { createServer, type Server } from "node:http";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { expect, it, onTestFinished, vi } from "vitest";
import { openLedger } from "../../selfhost/server";
import { mailSource } from "../../src/letterroost-url";
import { ali, csv, wx, xlsx } from "../../statements/fixtures";
import { loadConfig, validateRules, type Config, type Rules } from "./config";
import { sha256, type Envelope } from "./letterroost-client";
import { parsers } from "./parsers";
import { bridgeServer } from "./server";

const rules = (): Rules => validateRules(JSON.parse(readFileSync(new URL("./rules.example.json", import.meta.url), "utf8")));
const secret = randomBytes(32).toString("hex");
const pat = "mh_pat_" + randomBytes(32).toString("hex");
const row = [...ali];
row[7] = "卡甲";
const original = csv(row);
const text = "Period: 2026-05\nOpening: 1,000.01\nClosing: 901.21\nPurchases: 1.20\nRepayments: 100";
const file = { id: "att_demo", filename: "statement.csv", size: original.length, sha256: sha256(original) };
const event = {
  schema_version: 2, account: { id: "acc_demo", sensitivity: "personal" },
  event_type: "mail.collected", event_id: "evt_demo",
  message: { id: "msg_demo", message_id: "<demo@example.com>", date: "2026-06-01T01:00:00Z",
    from: "Demo <billing@example.com>", subject: "Statement <b>示例</b>", folders: ["Statements"],
    has_attachments: true, attachments: [file] },
};

async function listen(server: Server, close = true) {
  server.listen(0, "127.0.0.1");
  await once(server, "listening");
  if (close) onTestFinished(() => new Promise<void>(resolve => server.close(() => resolve())));
  const address = server.address();
  if (!address || typeof address === "string") throw Error();
  return "http://127.0.0.1:" + address.port;
}

function post(site: string, value: unknown, mode = "signed") {
  const body = JSON.stringify(value, null, 2) + "\n";
  const timestamp = String(Math.floor(Date.now() / 1000) - (mode === "expired" ? 600 : 0));
  const signature = createHmac("sha256", secret).update(Buffer.from(timestamp + "." + body)).digest("hex");
  return fetch(site + "/webhook/letterroost", {
    method: "POST", body: mode === "tamper" ? body + " " : body,
    headers: { "X-MailHub-Timestamp": timestamp,
      ...(mode === "unsigned" ? {} : { "X-MailHub-Signature-256": "sha256=" + signature }) },
  });
}

async function start(config: Partial<Config> = {}) {
  const calls: string[] = [];
  const endpoint = await listen(createServer((req, res) => {
    calls.push(req.url!);
    res.writeHead(500).end();
  }));
  const site = await listen(bridgeServer({ ...rules(), port: 0, timeoutMs: 25_000, secret, pat, token: "", ledger: endpoint,
    letterroost: endpoint, ...config }));
  return { calls, site };
}

it("reports startup failures without echoing credentials", () => {
  const proc = spawnSync(process.execPath, ["dist/letterroost/main.mjs"], {
    env: { LETTERROOST_PAT: pat, LETTERROOST_WEBHOOK_SECRET: secret }, encoding: "utf8",
  });
  expect(proc.status).toBe(1);
  expect(JSON.parse(proc.stderr)).toEqual({ stage: "startup", category: "invalid_configuration" });
});

it("rejects unsigned, stale, oversized and byte-modified requests before routing", async () => {
  const { site, calls } = await start();
  expect((await fetch(site + "/health")).status).toBe(200);
  for (const mode of ["tamper", "unsigned", "expired"]) expect((await post(site, event, mode)).status).toBe(401);
  expect((await post(site, "x".repeat(2 * 1024 * 1024))).status).toBe(413);
  const stream = new ReadableStream({
    start(controller) {
      for (let i = 0; i < 33; i++) controller.enqueue(Buffer.alloc(65536));
      controller.close();
    },
  });
  expect((await fetch(site + "/webhook/letterroost", { method: "POST", body: stream, duplex: "half" })).status).toBe(413);
  expect(calls).toEqual([]);
});

it("requires a private rules file, an explicit account list and a single target Space", () => {
  const temp = mkdtempSync(join(tmpdir(), "bridge-config-"));
  onTestFinished(() => rmSync(temp, { recursive: true, force: true }));
  const path = join(temp, "rules.json");
  const config = rules();
  writeFileSync(path, JSON.stringify(config), { mode: 0o600 });
  const env = { BRIDGE_RULES_PATH: path, LETTERROOST_WEBHOOK_SECRET: secret, LETTERROOST_PAT: pat,
    LEDGER_INGEST_TOKEN: "ldg_pat_" + randomBytes(32).toString("base64url"),
    LEDGER_BASE_URL: "https://ledger.example.com", LETTERROOST_BASE_URL: "https://mail.example.com" };
  expect(loadConfig(env)).toMatchObject({ port: 18424, timeoutMs: 25_000 });
  chmodSync(path, 0o640);
  symlinkSync(path, path + ".link");
  expect(loadConfig({ ...env, BRIDGE_RULES_PATH: path + ".link", LETTERROOST_PAT: "demo", LEDGER_INGEST_TOKEN: "other",
    BRIDGE_TIMEOUT_MS: "5000" }).timeoutMs).toBe(5000);
  expect(() => loadConfig({ ...env, LETTERROOST_PAT: "two parts" })).toThrow();
  expect(() => loadConfig({ ...env, BRIDGE_TIMEOUT_MS: "0" })).toThrow();
  chmodSync(path, 0o644);
  expect(() => loadConfig(env)).toThrow();
  expect(() => validateRules({ ...config, allowed_account_ids: [] })).toThrow();
  config.rules[0]!.target_space_id = "other";
  expect(() => validateRules(config)).toThrow();
});

it("drops work, ambiguous and non-allowlisted accounts without either service seeing a request", async () => {
  const { site, calls } = await start();
  for (const [changes, skipped] of [
    [{ account: { ...event.account, sensitivity: "work" } }, "work_account_excluded"],
    [{ account: { ...event.account, id: "other" } }, "account_not_allowlisted"],
    [{ event_type: "webhook.test", account: undefined }, "webhook_test"],
  ] as const) {
    const response = await post(site, { ...event, ...changes });
    expect(response.status).toBe(200);
    expect(await response.json()).toEqual({ skipped });
  }
  for (const changes of [
    { account: { id: "acc_demo" } }, { sensitivity: "work", account_id: "acc_demo" },
    { account: undefined, account_id: "acc_demo", sensitivity: "personal" }, { account: undefined },
  ]) expect((await post(site, { ...event, ...changes })).status).toBe(400);
  for (const change of [{ folders: [] }, { from: "other@example.com" }, { subject: "Other" }]) {
    const response = await post(site, { ...event, message: { ...event.message, ...change } });
    expect(await response.json()).toEqual({ skipped: "no_rule_match" });
  }
  expect(calls).toEqual([]);
});

it("warns only on otherwise matching attachment rules with a redacted directory", async () => {
  const warn = vi.spyOn(console, "warn").mockImplementation(() => {});
  onTestFinished(() => warn.mockRestore());
  const { site, calls } = await start();
  const message = { ...event.message, attachments: undefined };
  for (const flags of [{}, { has_attachments: false, attachment_count: 1 }]) {
    expect(await (await post(site, { ...event, message: { ...message, ...flags } })).json())
      .toEqual({ skipped: "metadata_only_attachments_unavailable" });
  }
  expect(await (await post(site, { ...event, message: { ...message, subject: "Other" } })).json())
    .toEqual({ skipped: "no_rule_match" });
  expect(warn).toHaveBeenCalledTimes(2);
  expect(calls).toEqual([]);
});

it("shares one deadline across message retrieval and Ledger mapping", async () => {
  const log = vi.spyOn(console, "error").mockImplementation(() => {});
  onTestFinished(() => log.mockRestore());
  const methods: string[] = [];
  const endpoint = await listen(createServer((req, res) => {
    methods.push(req.method!);
    const body = req.url!.includes("messages") ? { message: { id: event.message.id, account_id: event.account.id,
      message_id_header: event.message.message_id, account_sensitivity: "personal", text_body: text } }
      : { space_id: "space_demo", profiles: [] };
    setTimeout(() => res.end(JSON.stringify(body)), 200);
  }));
  const { site } = await start({ letterroost: endpoint, ledger: endpoint, timeoutMs: 320, rules: [rules().rules[2]!] });
  expect((await post(site, event)).status).toBe(502);
  expect(methods).toEqual(["GET", "GET"]);
  expect(JSON.parse(String(log.mock.lastCall?.[0]))).toMatchObject({ stage: "mapping", category: "timeout" });
});

it("rejects each invalid original before its Ledger request", async () => {
  const letterroost = await listen(createServer((req, res) => {
    if (!req.url?.endsWith("/missing")) res.setHeader("X-LetterRoost-SHA256", req.url?.endsWith("/bad") ? "0".repeat(64) : file.sha256);
    res.end(req.url?.endsWith("/corrupt") ? Buffer.alloc(original.length) : original);
  }));
  const { site, calls } = await start({ letterroost, rules: [rules().rules[0]!] });
  for (const change of [{ id: "missing" }, { id: "bad" }, { id: "corrupt" }, { id: "other", sha256: "1".repeat(64) },
    { id: "other", size: file.size - 1 }, { id: "other", size: 33 * 1024 * 1024 }]) {
    const response = await post(site, { ...event, message: { ...event.message, attachments: [{ ...file, ...change }] } });
    expect(response.status).toBe(change.size && change.size > 32 * 1024 * 1024 ? 413 : 422);
  }
  expect(calls).toEqual([]);
});

it("refetches truncated text without RFC headers, routes descendants only and sanitizes failures", async () => {
  const log = vi.spyOn(console, "error").mockImplementation(() => {});
  onTestFinished(() => log.mockRestore());
  let status = 200, reads = 0;
  const letterroost = await listen(createServer((_req, res) => {
    reads++;
    res.writeHead(status).end(JSON.stringify({ message: { id: event.message.id, account_id: event.account.id,
      account_sensitivity: "personal", text_body: text } }));
  }));
  const ledger = await listen(createServer((req, res) =>
    res.end(JSON.stringify(req.method === "GET" ? { space_id: "space_demo", profiles: [] } : {}))));
  const { site } = await start({ letterroost, ledger, rules: [rules().rules[2]!] });
  const message = { ...event.message, folders: ["Statements/demo"], message_id: undefined,
    text_body: "truncated-private", text_body_truncated: true };
  expect(await (await post(site, { ...event, message: { ...message, folders: ["StatementsOther"] } })).json())
    .toEqual({ skipped: "no_rule_match" });
  expect((await post(site, { ...event, message })).status).toBe(200);
  expect(reads).toBe(1);
  for (status of [401, 429, 500]) {
    expect((await post(site, { ...event, message })).status).toBe(status === 401 ? 422 : 502);
    expect(JSON.parse(String(log.mock.lastCall?.[0]))).toMatchObject({ stage: "message", event_id: event.event_id, upstream_status: status });
  }
  for (const value of [pat, secret, message.text_body, text]) expect(JSON.stringify(log.mock.calls)).not.toContain(value);
});

it("distinguishes per-file and delivery limits", async () => {
  const { site, calls } = await start({ rules: [rules().rules[0]!] });
  const send = (count: number) => post(site, { ...event, message: { ...event.message,
    attachments: Array.from({ length: count }, (_, i) => ({ ...file, id: "demo_" + i, size: 32 * 1024 * 1024 })) } });
  expect((await send(3)).status).toBe(413);
  expect(calls).toHaveLength(0);
  expect((await send(2)).status).toBe(502);
  expect(calls).toHaveLength(2);
});

it("rejects undocumented 409 receipts and conflicting content", async () => {
  let error = "";
  const ledger = await listen(createServer((req, res) => {
    if (req.method === "GET") return res.end(JSON.stringify({ space_id: "space_demo", profiles: [] }));
    res.writeHead(409).end(JSON.stringify({ error }));
  }));
  const { site } = await start({ ledger });
  const summary = { ...event, message: { ...event.message, attachments: [], text_body: text } };
  for (error of ["already_exists", "idempotent_replay", "idempotency_conflict"]) {
    expect((await post(site, summary)).status).toBe(422);
  }
});

it("uses an operator-supplied HTTP(S) site only and keeps untrusted mail subjects as text", () => {
  const raw = JSON.stringify({ _letterroost_message_id: "msg_demo", _mail_subject: "<img onerror=alert(1)>" });
  expect(mailSource(raw, "https://mail.example.com/app/")).toEqual({
    title: "<img onerror=alert(1)> · msg_demo", href: "https://mail.example.com/app/api/messages/msg_demo/raw",
  });
  for (const url of [undefined, "javascript:alert(1)", "//example.com", "https://name@example.com"])
    expect(mailSource(raw, url)?.href).toBeUndefined();
  expect(mailSource(raw.replace("msg_demo", "../admin"), "https://example.com")).toBeUndefined();
});

it("supports wallet XLSX and reconciled single-account bank CSV and rejects ambiguous amounts", async () => {
  const { rules: [first, wallet, summary] } = rules();
  const envelope: Envelope = { ...event, schema_version: 2, account: { ...event.account, sensitivity: "personal" } };
  const parsed = await parsers["generic-original"].parse({ envelope, rule: wallet!,
    profile: { kind: "wallet", account_map: { 零钱: "cash", 卡甲: "card" } },
    attachment: { ...file, filename: "demo.xlsx", bytes: xlsx(wx) } });
  expect(parsed.rows[0]).toMatchObject({ source_account_id: "wallet_demo", amount_cents: 325,
    payment_legs: [{ funding_account_id: "cash" }, { funding_account_id: "card" }] });
  const bankInput = {
    envelope: { ...envelope, message: { ...event.message, text_body: text.replace("901.21", "1,001.21") } },
    rule: { ...first!, source_platform: "bank_demo", bank_kind: "credit_card", patterns: summary!.patterns! },
    profile: { kind: "bank", currency: "CNY", events: { purchase: "expense" },
      columns: { date: "day", account: "name", debit: "out", credit: "in", event: "type", reference: "ref" },
      accounts: { example: { source_account_id: "wallet_demo", funding_account_id: "acct_demo_01", debit: "out" } } },
    attachment: { ...file, bytes: Buffer.from("day,name,out,in,type,ref\n2026-05-10,example,1.20,,purchase,ref_demo") },
  } as const;
  const bank = await parsers["generic-original"].parse(bankInput);
  const review = await parsers["generic-original"].parse({ ...bankInput,
    attachment: { ...bankInput.attachment, bytes: Buffer.from("day,name,out,in,type,ref\n2026-05-10,example,1.20,,unknown,ref_demo") } });
  expect(review).toMatchObject({ rows: [], original: { filename: "statement.csv" } });
  expect(bank.rows[0]).toMatchObject({ bank_kind: "credit_card", amount_cents: 120, funding_account_id: "acct_demo_01" });
  await expect(parsers["credit-card-summary"].parse({ rule: summary!,
    envelope: { ...envelope, message: { ...event.message, text_body: text + "\nOpening: 4" } } })).rejects.toThrow();
});

it("stages immutable originals, mapped rows and evidence over HTTP with a space-bound PAT and survives replays", async () => {
  const temp = mkdtempSync(join(tmpdir(), "letterroost-test-"));
  const origin = "https://ledger.example.com";
  const invite = crypto.randomUUID();
  const runtime = await openLedger(join(temp, "ledger.sqlite"), {
    PUBLIC_ORIGIN: origin, BOOTSTRAP_INVITE_CODE: invite, JWT_SIGNING_SECRET: crypto.randomUUID(),
    TOTP_KEY: crypto.randomUUID(), LETTERROOST_BASE_URL: "https://mail.example.com",
  });
  onTestFinished(async () => {
    await runtime.close();
    rmSync(temp, { recursive: true, force: true });
  });
  const { db, server, objects } = runtime;
  const ledger = await listen(server, false);
  const headers = new Headers({ "Content-Type": "application/json", Origin: origin, "Sec-Fetch-Site": "same-origin" });
  async function web(path: string, data?: object, method = "POST") {
    const res = await fetch(ledger + "/api/" + path, { headers, ...(data ? { method, body: JSON.stringify(data) } : {}) });
    expect(res.ok, path + " returned " + res.status).toBe(true);
    return res;
  }
  const password = crypto.randomUUID();
  const bootstrap = await web("auth/bootstrap", { username: "demo-owner", password, invite_code: invite });
  headers.set("Cookie", bootstrap.headers.getSetCookie().find(v => v.includes("ledger_session="))!.split(";")[0]!);
  const me = await (await web("web/me")).json() as { csrf_token: string; spaces: { id: string }[] };
  const space = me.spaces[0]!.id;
  const base = "spaces/" + space;
  headers.set("X-CSRF-Token", me.csrf_token);
  await web("auth/reauth", { password });
  const { token } = await (await web("tokens", { name: "demo", scopes: ["imports:ingest"], space_id: space }))
    .json() as { token: string };
  const { account } = await (await web(base + "/accounts", { name: "合成示例", account_kind: "funding_account",
    funding_subtype: "credit_card" })).json() as { account: { id: string } };
  await web(base + "/import-mappings", { source_platform: "alipay", source_account_id: "wallet_demo",
    mapping: { kind: "wallet", accounts: { 卡甲: account.id } } }, "PUT");

  const pdf = Buffer.from("%PDF-1.7\nsynthetic\n%%EOF");
  const letterroost = await listen(createServer((req, res) => {
    if (req.headers.authorization !== "Bearer " + pat) return res.writeHead(401).end();
    if (req.url === "/api/integration/messages/msg_demo")
      return res.end(JSON.stringify({ message: { id: "msg_demo", account_id: "acc_demo", account_sensitivity: "personal",
        message_id_header: event.message.message_id, text_body: text } }));
    const bytes = req.url?.endsWith("/att_pdf") ? pdf : original;
    res.setHeader("X-LetterRoost-SHA256", sha256(bytes));
    res.end(bytes);
  }));
  const config = rules();
  for (const rule of config.rules) rule.target_space_id = space;
  config.rules[2]!.funding_account_id = account.id;
  const requests: string[] = [];
  server.on("request", req => {
    if (req.headers.authorization) requests.push(req.method + " " + req.url!.split("?")[0]);
  });
  const ordinary = await (await web("tokens", { name: "ordinary" })).json() as { token: string };
  const invalid = await start({ ledger, letterroost, token: ordinary.token, ...config, rules: [config.rules[0]!] });
  expect((await post(invalid.site, event)).ok).toBe(false);
  expect(requests).toEqual(["GET /api/" + base + "/import-mappings"]);
  const { site } = await start({ ledger, letterroost, token, ...config });
  const payload = { ...event, message: { ...event.message, attachments: [file,
    { id: "att_pdf", filename: "statement.pdf", size: pdf.length, sha256: sha256(pdf) }] } };
  // Interrupt the first chunk after the original was durably stored.
  const interrupt = (req: import("node:http").IncomingMessage) => {
    if (req.url?.includes("/chunks?")) {
      server.off("request", interrupt);
      req.destroy();
    }
  };
  server.prependListener("request", interrupt);
  expect((await post(site, payload)).ok).toBe(false);
  expect(db.all("SELECT status, chunk_count FROM import_batches")).toEqual(Array(2).fill({ status: "draft", chunk_count: 0 }));
  expect(Buffer.from(objects.read(file.sha256)!)).toEqual(original);
  expect((await post(site, payload)).status).toBe(200);
  const batches = () => db.all<{ id: string; filename: string; status: string; row_count: number; chunk_count: number }>(
    "SELECT * FROM import_batches ORDER BY filename");
  const before = batches();
  expect(before).toMatchObject([
    { filename: "statement.csv", status: "draft", row_count: 1, chunk_count: 1 },
    { filename: "statement.pdf", status: "draft", row_count: 0, chunk_count: 0 },
  ]);
  expect(Buffer.from(objects.read(file.sha256)!)).toEqual(original);
  expect(Buffer.from(objects.read(sha256(pdf))!)).toEqual(pdf);
  const records = await (await web(base + "/import-batches/" + before[0]!.id + "/records")).json() as {
    letterroost_base_url: string; source_records: { raw_payload_json: string }[];
  };
  expect(records.letterroost_base_url).toBe("https://mail.example.com");
  expect(JSON.parse(records.source_records[0]!.raw_payload_json)).toMatchObject({
    _letterroost_message_id: "msg_demo", _rfc_message_id: event.message.message_id,
    _mail_subject: event.message.subject, _mail_received_at: event.message.date,
  });
  expect(db.all("SELECT funding_account_id FROM payment_legs")).toEqual([{ funding_account_id: account.id }]);
  expect(db.all("SELECT reconcile_status FROM payments")).toEqual([{ reconcile_status: "draft_import" }]);
  const key = "lr:v1:acc_demo:" + sha256(event.message.message_id) + ":";
  expect(db.get("SELECT idempotency_key FROM idempotency_records WHERE resource_id=?", before[0]!.id))
    .toEqual({ idempotency_key: key + file.sha256 });
  const statement = { account_id: account.id, currency: "CNY", opening_cents: 100001, closing_cents: 90121,
    debit_cents: 120, credit_cents: 10000, reference: key + "body" };
  const evidence = () => JSON.parse(db.value<string>("SELECT statements_json FROM monthly_evidence_drafts WHERE month='2026-05'",
    "statements_json")!);
  expect(evidence()).toEqual([statement]);
  expect((await post(site, payload)).status).toBe(200);
  expect(batches()).toEqual(before);
  expect(evidence()).toEqual([statement]);
  const corrected = { ...statement, reference: "manual" };
  await web(base + "/monthly/2026-05/evidence-draft", { statements: [corrected] });
  expect((await post(site, { ...event,
    message: { ...event.message, has_attachments: false, attachments: undefined, text_body: text } })).status).toBe(200);
  expect(evidence()).toEqual([corrected]);
  expect(requests.filter(r => r.endsWith("/chunks"))).toHaveLength(2);
  expect(requests.filter(r => r.endsWith("/original"))).toHaveLength(2);
  expect(requests.every(r => /\/(import-mappings|batches|original|chunks|evidence-draft)$/.test(r))).toBe(true);
  const inject = await fetch(ledger + "/api/imports/batches/" + before[1]!.id + "/chunks?space_id=" + space, {
    method: "POST", headers: { Authorization: "Bearer " + token, "Content-Type": "application/json" },
    body: JSON.stringify({ chunk_index: 0, rows: [{ direction: "neutral", source_row_key: "unexpected" }] }),
  });
  expect(inject.status).toBe(409);
  expect(batches()).toEqual(before);

  const received = validateRules({ ...config, rules: [{ ...config.rules[0]!, event_type: "mail.received", attachment_extensions: ["zip"] }] });
  const zipSite = await start({ ledger, letterroost, token, ...received });
  const mixed = { ...event, event_type: "mail.received", message: { ...event.message, message_id: undefined,
    folders: ["Statements/demo"], attachments: [
      { ...file, id: "empty", filename: "empty.zip", size: 0 },
      { ...file, filename: "demo.zip" },
    ] } };
  for (const event_id of ["first", "replay"]) {
    const response = await post(zipSite.site, { ...mixed, event_id });
    expect(response.status).toBe(422);
    expect(await response.json()).toMatchObject({ succeeded: 1, failed: 1 });
  }
  expect(batches().filter(b => b.filename === "demo.zip")).toMatchObject([{ row_count: 0, status: "draft" }]);
});
