import { createHmac, randomBytes } from "node:crypto";
import { once } from "node:events";
import { mkdtempSync, readFileSync, rmSync } from "node:fs";
import { createServer, type Server } from "node:http";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { expect, it, onTestFinished, vi } from "vitest";
import { openLedger } from "../../selfhost/server";
import { ali, csv } from "../../statements/fixtures";
import { validateRules, type Config, type Rules } from "./config";
import { sha256 } from "./letterroost-client";
import { alertThresholds, createMonitor, evaluateAlerts } from "./monitor";
import { bridgeServer } from "./server";

const rules = (): Rules => validateRules(JSON.parse(readFileSync(new URL("./rules.example.json", import.meta.url), "utf8")));
const secret = randomBytes(32).toString("hex");
const pat = "mh_pat_" + randomBytes(32).toString("hex");
const ledgerToken = "ldg_pat_" + randomBytes(32).toString("base64url");
const row = [...ali];
row[7] = "卡甲";
const original = csv(row);
const file = { id: "att_demo", filename: "statement.csv", size: original.length, sha256: sha256(original) };
const text = "Period: 2026-05\nOpening: 1,000.01\nClosing: 901.21\nPurchases: 1.20\nRepayments: 100";
const event = {
  schema_version: 2, account: { id: "acc_demo", sensitivity: "personal" },
  event_type: "mail.collected", event_id: "evt_demo",
  message: { id: "msg_demo", message_id: "<demo@example.com>", date: "2026-06-01T01:00:00Z",
    from: "Demo <billing@example.com>", subject: "Statement 示例", folders: ["Statements"],
    has_attachments: true, attachments: [file] },
};

// Body-only summary mail whose text must be refetched from LetterRoost (stage "message").
const summaryEvent = { ...event, message: { ...event.message, attachments: undefined, has_attachments: false,
  text_body: "truncated", text_body_truncated: true } };
const messageJson = JSON.stringify({ message: { id: "msg_demo", account_id: "acc_demo", account_sensitivity: "personal",
  message_id_header: event.message.message_id, text_body: text } });
const mappings = (req: { method?: string | undefined }) => JSON.stringify(req.method === "GET" ? { space_id: "space_demo", profiles: [] } : {});

async function listen(server: Server, close = true) {
  server.listen(0, "127.0.0.1");
  await once(server, "listening");
  if (close) onTestFinished(() => new Promise<void>(resolve => { server.close(() => resolve()); server.closeAllConnections(); }));
  const address = server.address();
  if (!address || typeof address === "string") throw Error();
  return "http://127.0.0.1:" + address.port;
}

function post(site: string, value: unknown, mode: "signed" | "tamper" | "unsigned" | "expired" = "signed") {
  const body = JSON.stringify(value, null, 2) + "\n";
  const timestamp = String(Math.floor(Date.now() / 1000) - (mode === "expired" ? 600 : 0));
  const signature = createHmac("sha256", secret).update(Buffer.from(timestamp + "." + body)).digest("hex");
  return fetch(site + "/webhook/letterroost", {
    method: "POST", body: mode === "tamper" ? body + " " : body,
    headers: { "X-MailHub-Timestamp": timestamp,
      ...(mode === "unsigned" ? {} : { "X-MailHub-Signature-256": "sha256=" + signature }) },
  });
}

const statusOf = async (site: string) => (await fetch(site + "/status")).json() as Promise<ReturnType<ReturnType<typeof createMonitor>["snapshot"]>>;

function clock(start = Date.parse("2026-06-01T00:00:00Z")) {
  const state = { ms: start };
  return { now: () => state.ms, advance: (seconds: number) => { state.ms += seconds * 1000; } };
}

async function startBridge(config: Partial<Config>, monitor = createMonitor()) {
  const dead = await listen(createServer((_req, res) => res.writeHead(500).end()));
  const server = bridgeServer({ ...rules(), port: 0, timeoutMs: 5_000, secret, pat, token: ledgerToken, ledger: dead,
    letterroost: dead, ...config }, monitor);
  const site = await listen(server);
  return { site, server, monitor };
}

const quiet = () => { for (const method of ["error", "warn", "log"] as const) {
  const spy = vi.spyOn(console, method).mockImplementation(() => {});
  onTestFinished(() => spy.mockRestore());
} };

it("evaluates the three alert thresholds exactly at their boundaries", () => {
  const base = { oldest_pending_age_seconds: null, consecutive_auth_failures: 0, consecutive_delivery_failures: 0 };
  expect(evaluateAlerts(base)).toEqual([]);
  expect(evaluateAlerts({ ...base, oldest_pending_age_seconds: alertThresholds.backlogSeconds })).toEqual([]);
  expect(evaluateAlerts({ ...base, oldest_pending_age_seconds: alertThresholds.backlogSeconds + 1 })).toEqual(["backlog_stale"]);
  expect(evaluateAlerts({ ...base, consecutive_auth_failures: 2 })).toEqual([]);
  expect(evaluateAlerts({ ...base, consecutive_auth_failures: 3 })).toEqual(["auth_failures"]);
  expect(evaluateAlerts({ ...base, consecutive_delivery_failures: 3 })).toEqual([]);
  expect(evaluateAlerts({ ...base, consecutive_delivery_failures: 4 })).toEqual(["delivery_failures"]);
});

it("never alerts on a quiet mailbox, however long no webhook arrives", async () => {
  quiet();
  const time = clock();
  const { site } = await startBridge({}, createMonitor({ now: time.now }));
  time.advance(7 * 24 * 3600);
  const status = await statusOf(site);
  expect(status).toMatchObject({ status: "ok", alerts: [], last_success_at: null, last_webhook_at: null,
    oldest_pending_age_seconds: null, pending_count: 0, signature_failures: 0, consecutive_auth_failures: 0,
    consecutive_delivery_failures: 0, drafts_created: 0, duplicate_skips: 0, downstream_errors: 0, filtered_counts: {} });
  // The old /health contract is unchanged.
  expect(await (await fetch(site + "/health")).json()).toEqual({ ok: true });
  // Skipped mail is observed traffic, not a failure.
  expect((await post(site, { ...event, account: { ...event.account, sensitivity: "work" } })).status).toBe(200);
  time.advance(3600);
  expect(await statusOf(site)).toMatchObject({ status: "ok", alerts: [], last_webhook_at: "2026-06-08T00:00:00.000Z" });
});

it("counts signature failures without treating them as delivery failures or webhook arrivals", async () => {
  quiet();
  const { site } = await startBridge({});
  for (const mode of ["tamper", "unsigned", "expired"] as const) expect((await post(site, event, mode)).status).toBe(401);
  expect(await statusOf(site)).toMatchObject({ signature_failures: 3, last_webhook_at: null, consecutive_delivery_failures: 0,
    alerts: [], deliveries: { succeeded: 0, failed: 0 } });
  expect((await post(site, { ...event, event_type: "webhook.test", account: undefined })).status).toBe(200);
  const status = await statusOf(site);
  expect(status.last_webhook_at).not.toBeNull();
  expect(status.signature_failures).toBe(3);
});

it("breaks filtered mail down by reason", async () => {
  quiet();
  const { site } = await startBridge({ rules: [rules().rules[0]!] });
  const send = (change: object, message: object = {}) => post(site, { ...event, ...change, message: { ...event.message, ...message } });
  await send({ account: { ...event.account, sensitivity: "work" } });
  await send({ account: { ...event.account, id: "other" } });
  await send({}, { folders: ["Other"] });
  await send({}, { from: "someone@example.org" });
  await send({}, { subject: "Unrelated" });
  await send({ event_type: "mail.received" });
  await send({}, { attachments: [{ ...file, filename: "notes.txt" }] });
  await send({ event_type: "webhook.test", account: undefined });
  await send({ account: { id: "acc_demo" } });
  expect((await statusOf(site)).filtered_counts).toEqual({
    non_personal_blocked: 1, account_not_allowlisted: 1, folder_not_allowed: 1, sender_not_allowed: 1,
    subject_not_matched: 1, event_type_mismatch: 1, attachment_extension_not_matched: 1, webhook_test: 1, invalid_envelope: 1,
  });
});

it("alerts after three consecutive 401/403 results and clears once the PAT works again", async () => {
  quiet();
  const time = clock();
  let mode: "revoked" | "ok" = "revoked", code = 401;
  const letterroost = await listen(createServer((_req, res) => {
    if (mode === "revoked") return res.writeHead(code).end();
    res.end(messageJson);
  }));
  const ledger = await listen(createServer((req, res) => res.end(mappings(req))));
  const { site } = await startBridge({ letterroost, ledger, rules: [rules().rules[2]!] }, createMonitor({ now: time.now }));
  for (const attempt of [1, 2, 3]) {
    code = attempt === 2 ? 403 : 401;
    expect((await post(site, summaryEvent)).status).toBe(422);
    const status = await statusOf(site);
    expect(status.consecutive_auth_failures).toBe(attempt);
    expect(status.alerts.includes("auth_failures")).toBe(attempt === 3);
    time.advance(60);
  }
  expect(await statusOf(site)).toMatchObject({ last_auth_failure_stage: "message", pending_count: 1, downstream_errors: 3,
    downstream_errors_by_stage: { message: 3 }, deliveries: { succeeded: 0, failed: 3 } });
  mode = "ok";
  expect((await post(site, summaryEvent)).status).toBe(200);
  expect(await statusOf(site)).toMatchObject({ consecutive_auth_failures: 0, alerts: [], pending_count: 0, drafts_created: 1 });
});

it("alerts when the oldest failed delivery stays pending past 30 minutes, then replay clears it", async () => {
  quiet();
  const time = clock();
  let healthy = false;
  const letterroost = await listen(createServer((_req, res) => {
    if (!healthy) return res.writeHead(500).end();
    res.end(messageJson);
  }));
  const ledger = await listen(createServer((req, res) => res.end(mappings(req))));
  const { site } = await startBridge({ letterroost, ledger, rules: [rules().rules[2]!] }, createMonitor({ now: time.now }));
  expect((await post(site, summaryEvent)).status).toBe(502);
  time.advance(29 * 60);
  expect(await statusOf(site)).toMatchObject({ oldest_pending_age_seconds: 29 * 60, alerts: [] });
  time.advance(2 * 60);
  expect(await statusOf(site)).toMatchObject({ oldest_pending_age_seconds: 31 * 60, alerts: ["backlog_stale"], status: "alert" });
  healthy = true;
  expect((await post(site, summaryEvent)).status).toBe(200);
  expect(await statusOf(site)).toMatchObject({ oldest_pending_age_seconds: null, pending_count: 0, alerts: [],
    last_success_at: "2026-06-01T00:31:00.000Z" });
});

it("alerts on the fourth consecutive failed delivery, not the third", async () => {
  quiet();
  const { site } = await startBridge({ rules: [rules().rules[0]!] });
  for (const attempt of [1, 2, 3, 4]) {
    expect((await post(site, { ...event, event_id: "evt_" + attempt })).status).toBe(502);
    expect((await statusOf(site)).alerts).toEqual(attempt === 4 ? ["delivery_failures"] : []);
  }
  expect(await statusOf(site)).toMatchObject({ consecutive_delivery_failures: 4, consecutive_auth_failures: 0, pending_count: 4 });
});

it("replays are idempotent across a bridge restart and out-of-order delivery against a real Ledger", async () => {
  quiet();
  const temp = mkdtempSync(join(tmpdir(), "letterroost-monitor-"));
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
  const ledger = await listen(runtime.server, false);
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
  headers.set("X-CSRF-Token", me.csrf_token);
  await web("auth/reauth", { password });
  const { token } = await (await web("tokens", { name: "demo", scopes: ["imports:ingest"], space_id: space }))
    .json() as { token: string };
  const { account } = await (await web("spaces/" + space + "/accounts", { name: "合成示例", account_kind: "funding_account",
    funding_subtype: "credit_card" })).json() as { account: { id: string } };
  await web("spaces/" + space + "/import-mappings", { source_platform: "alipay", source_account_id: "wallet_demo",
    mapping: { kind: "wallet", accounts: { 卡甲: account.id } } }, "PUT");

  const second = [...row];
  second[0] = "2026-05-02 00:12:00";
  second[6] = "2.40";
  second[9] = "000000000000000000002\t";
  second[10] = "order_demo_2\t";
  const originals: Record<string, Buffer> = { att_demo: original, att_two: csv(second) };
  const letterroost = await listen(createServer((req, res) => {
    const bytes = originals[req.url!.split("/").pop()!]!;
    res.setHeader("X-LetterRoost-SHA256", sha256(bytes)).end(bytes);
  }));
  const config = rules();
  for (const rule of config.rules) rule.target_space_id = space;
  const make = (id: string, attachment: string, date: string) => ({ ...event, event_id: "evt_" + id, message: { ...event.message,
    id: "msg_" + id, message_id: `<${id}@example.com>`, date,
    attachments: [{ ...file, id: attachment, size: originals[attachment]!.length, sha256: sha256(originals[attachment]!) }] } });
  const first = make("a", "att_demo", "2026-06-01T01:00:00Z");
  const later = make("b", "att_two", "2026-06-02T01:00:00Z");
  const batches = () => runtime.db.all<{ status: string }>("SELECT status FROM import_batches");
  const bridge = () => startBridge({ ...config, rules: [config.rules[0]!], ledger, letterroost, token });

  // Newest mail first: delivery order must not matter.
  let a = await bridge();
  expect((await post(a.site, later)).status).toBe(200);
  expect((await post(a.site, first)).status).toBe(200);
  expect(await statusOf(a.site)).toMatchObject({ drafts_created: 2, duplicate_skips: 0, deliveries: { succeeded: 2, failed: 0 } });
  expect(batches()).toHaveLength(2);

  // Stop the bridge, start a fresh process with empty counters, and replay everything.
  a.server.close();
  a = await bridge();
  for (const replay of [first, later, first]) expect((await post(a.site, replay)).status).toBe(200);
  expect(await statusOf(a.site)).toMatchObject({ drafts_created: 0, duplicate_skips: 3, downstream_errors: 0,
    oldest_pending_age_seconds: null, alerts: [] });
  expect(batches()).toHaveLength(2);
});

it("never puts mail content or credentials into logs, status JSON or responses", async () => {
  const logs: string[] = [];
  for (const method of ["error", "warn", "log"] as const) {
    const spy = vi.spyOn(console, method).mockImplementation((...args: unknown[]) => { logs.push(args.map(String).join(" ")); });
    onTestFinished(() => spy.mockRestore());
  }
  const sensitive = ["SECRET-SUBJECT-4821", "private.person@example.org", "7777.77", "PRIVATE-BODY-LINE", "<private-id@example.org>"];
  const body = "Period: 2026-05\nOpening: 1,000.01\nClosing: 7777.77\nPurchases: 1.20\nRepayments: 100\nPRIVATE-BODY-LINE";
  const letterroost = await listen(createServer((_req, res) => res.writeHead(401).end()));
  const ledger = await listen(createServer((_req, res) => res.writeHead(500).end(JSON.stringify({ error: "SECRET-SUBJECT-4821" }))));
  const { site } = await startBridge({ letterroost, ledger });
  const outputs: string[] = [];
  const private_ = { ...event, message: { ...event.message, subject: "Statement SECRET-SUBJECT-4821",
    from: "Private <private.person@example.org>", message_id: "<private-id@example.org>", text_body: body } };
  for (const request of [
    post(site, private_),                                              // fails at Ledger
    post(site, { ...private_, event_id: "evt_x", message: { ...private_.message, attachments: [file], text_body: body } }),
    post(site, { ...private_, message: { ...private_.message, folders: ["Other"] } }),   // filtered
    post(site, { ...private_ }, "tamper"),                             // bad signature
    post(site, { ...private_, account: { ...event.account, sensitivity: "work" } }),
  ]) outputs.push(await (await request).text());
  for (let i = 0; i < 4; i++) outputs.push(await (await post(site, private_)).text());
  outputs.push(JSON.stringify(await statusOf(site)));
  const everything = [...logs, ...outputs].join("\n");
  for (const value of [...sensitive, pat, secret, ledgerToken, "Bearer"]) expect(everything).not.toContain(value);
  const status = await statusOf(site);
  expect(Object.keys(status).sort()).toEqual([
    "alerts", "bridge", "consecutive_auth_failures", "consecutive_delivery_failures", "deliveries", "downstream_errors",
    "downstream_errors_by_stage", "drafts_created", "duplicate_skips", "filtered_counts", "generated_at", "kind",
    "last_auth_failure_stage", "last_signature_failure_at", "last_success_at", "last_webhook_at", "oldest_pending_age_seconds",
    "pending_abandoned", "pending_count", "pending_dropped", "schema", "signature_failures", "started_at", "status", "thresholds",
  ].sort());
  expect(JSON.stringify(status)).not.toContain("evt_");
});
