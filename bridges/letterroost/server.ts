import { createHmac, timingSafeEqual } from "node:crypto";
import { createServer, type IncomingMessage } from "node:http";
import { identifier, type Config, type Rule } from "./config";
import { ledgerClient } from "./ledger-client";
import { letterroostClient, UpstreamError, maxAttachment, type Attachment, type Envelope } from "./letterroost-client";
import { createMonitor, type Monitor } from "./monitor";
import { parsers } from "./parsers";

const maxTotal = 64 * 1024 * 1024;

function diagnose(err: unknown, event_id: string | undefined, stage: string, monitor: Monitor) {
  const status = err instanceof UpstreamError ? err.status : undefined;
  const client = status !== undefined && status >= 400 && status < 500 && ![408, 425, 429].includes(status);
  const category = status ? "upstream_http" : stage === "parse" ? "statement_invalid" :
    err instanceof TypeError ? "network" : err instanceof DOMException ? "timeout" :
    stage === "attachment" ? "attachment_invalid" : "ingest_failed";
  console.error(JSON.stringify({ event_id, stage, category, upstream_status: status }));
  monitor.unitFailed(stage, status);
  return client || category === "statement_invalid" || category === "attachment_invalid" ? 422 : 502;
}

const maxBody = 2 * 1024 * 1024;

export function verifySignature(secret: string, timestamp: string, signature: string, bytes: Buffer) {
  if (!/^[1-9]\d{9}$/.test(timestamp) || Math.abs(Date.now() / 1000 - Number(timestamp)) > 300 ||
      !/^sha256=[a-f0-9]{64}$/.test(signature)) return false;
  const expected = createHmac("sha256", secret).update(timestamp + ".").update(bytes).digest();
  return timingSafeEqual(expected, Buffer.from(signature.slice(7), "hex"));
}

async function readBody(req: IncomingMessage) {
  if (Number(req.headers["content-length"]) > maxBody) return null;
  const parts: Buffer[] = [];
  let length = 0;
  for await (const chunk of req.iterator({ destroyOnReturn: false })) {
    length += chunk.length;
    if (length > maxBody) return null;
    parts.push(chunk);
  }
  return Buffer.concat(parts);
}

// Ordered rule checks. The reason a mail was filtered is the check that failed furthest along any rule.
const checks = ["event_type_mismatch", "account_mismatch", "folder_not_allowed", "sender_not_allowed", "subject_not_matched"] as const;

function mismatch(rule: Rule, { event_type, account, message }: Envelope) {
  return [
    rule.event_type !== event_type,
    !!rule.account_id && rule.account_id !== account.id,
    !!rule.folder && !(message.folders ?? [message.folder]).some(f => f === rule.folder || (typeof f === "string" && f.startsWith(rule.folder + "/"))),
    !!rule.from_contains && !message.from.toLowerCase().includes(rule.from_contains.toLowerCase()),
    !!rule.subject_regex && !new RegExp(rule.subject_regex, "iu").test(message.subject),
  ].findIndex(Boolean);
}

function filterReason(rules: Rule[], event: Envelope) {
  const depth = Math.max(...rules.map(rule => { const i = mismatch(rule, event); return i < 0 ? checks.length : i; }));
  return checks[depth] ?? "attachment_extension_not_matched";
}

function route(rule: Rule, event: Envelope) {
  const { message } = event;
  if (mismatch(rule, event) >= 0) return [];
  if (!rule.attachment_extensions) return [{ rule }];
  if (!message.attachments && (message.has_attachments === true || (message.attachment_count ?? 0) > 0))
    return [{ rule, missingDirectory: true }];
  const matches = (message.attachments ?? []).filter(a => {
    const extension = /\.([a-z]+)$/i.exec(a.filename)?.[1]?.toLowerCase();
    return extension && rule.attachment_extensions!.includes(extension);
  });
  if (rule.parser === "credit-card-summary") return matches.length ? [{ rule }] : [];
  return matches.map(attachment => ({ rule, attachment }));
}

export function bridgeServer(config: Config, monitor: Monitor = createMonitor()) {
  return createServer({ requestTimeout: 15_000 }, async (req, res) => {
    function reply(status: number, data: object) {
      res.writeHead(status, { "Content-Type": "application/json", "Cache-Control": "no-store",
        ...(status === 413 ? { Connection: "close" } : {}) }).end(JSON.stringify(data));
    }
    if (req.method === "GET" && req.url === "/health") return reply(200, { ok: true });
    // Counters, timestamps and alert codes only. Safe to scrape, but never expose the bridge beyond loopback.
    if (req.method === "GET" && req.url === "/status") return reply(200, monitor.snapshot());
    if (req.method !== "POST" || req.url !== "/webhook/letterroost") return reply(404, { error: "not_found" });
    const deadline = performance.now() + config.timeoutMs;
    const signal = () => {
      const remaining = Math.ceil(deadline - performance.now());
      if (remaining <= 0) throw new DOMException("Delivery expired", "TimeoutError");
      return AbortSignal.timeout(remaining);
    };
    const mail = letterroostClient(config, signal);
    const ledger = ledgerClient(config, signal);
    let eventId: string | undefined;
    let stage = "envelope";
    let tracked = false;
    try {
      const bytes = await readBody(req);
      if (!bytes) return reply(413, { error: "payload_too_large" });
      if (!verifySignature(config.secret, String(req.headers["x-mailhub-timestamp"] ?? ""),
          String(req.headers["x-mailhub-signature-256"] ?? ""), bytes)) {
        monitor.signatureFailed();
        return reply(401, { error: "invalid_signature" });
      }
      monitor.received();
      let raw;
      try {
        raw = JSON.parse(new TextDecoder("utf-8", { fatal: true }).decode(bytes));
      } catch {
        monitor.filtered("invalid_json");
        return reply(400, { error: "invalid_json" });
      }
      if (raw?.event_type === "webhook.test") {
        monitor.filtered("webhook_test");
        return reply(200, { skipped: "webhook_test" });
      }
      if (raw?.account?.sensitivity === "work") {
        monitor.filtered("non_personal_blocked");
        return reply(200, { skipped: "work_account_excluded" });
      }
      const account_id = raw?.account?.id;
      if (!identifier(account_id) || raw.account.sensitivity !== "personal" ||
          Object.hasOwn(raw, "account_id") || Object.hasOwn(raw, "sensitivity")) {
        monitor.filtered("invalid_envelope");
        return reply(400, { error: "invalid_envelope" });
      }
      if (!config.allowed_account_ids.includes(account_id)) {
        monitor.filtered("account_not_allowlisted");
        return reply(200, { skipped: "account_not_allowlisted" });
      }
      const event: Envelope = raw;
      const m = event.message;
      if (event.schema_version !== 2 || !identifier(event.event_id) || !identifier(m?.id) ||
          typeof m.from !== "string" || typeof m.subject !== "string" ||
          (m.folders !== undefined && !Array.isArray(m.folders)) ||
          (m.attachments !== undefined && (!Array.isArray(m.attachments) ||
            m.attachments.some(a => !identifier(a?.id) || typeof a.filename !== "string") ||
            new Set(m.attachments.map(a => a.id)).size !== m.attachments.length))) {
        monitor.filtered("invalid_envelope");
        return reply(400, { error: "invalid_envelope" });
      }
      eventId = event.event_id;
      const jobs: { rule: Rule; attachment?: Attachment; missingDirectory?: boolean }[] = config.rules.flatMap(r => route(r, event));
      if (jobs.some(job => job.missingDirectory)) {
        const skipped = "metadata_only_attachments_unavailable";
        console.warn(JSON.stringify({ event_id: eventId, stage: "route", category: skipped }));
        monitor.filtered(skipped);
        return reply(200, { skipped });
      }
      if (!jobs.length) {
        monitor.filtered(filterReason(config.rules, event));
        return reply(200, { skipped: "no_rule_match" });
      }
      // From here on this is a real delivery: its outcome feeds backlog, failure and auth-streak tracking.
      tracked = true;
      if ((m.message_id != null && typeof m.message_id !== "string") || !Number.isFinite(Date.parse(m.date))) {
        monitor.finished(eventId, false);
        return reply(400, { error: "missing_message_identity" });
      }
      const header = m.message_id?.trim() ? m.message_id : undefined;
      m.message_id = header ?? `letterroost:${account_id}:${m.id}`;

      // Bound the delivery before writes, then verify and stage each original independently.
      const files = new Set<string>();
      let total = 0;
      for (const { attachment } of jobs) {
        if (!attachment || files.has(attachment.id)) continue;
        files.add(attachment.id);
        if (Number.isSafeInteger(attachment.size) && attachment.size > 0 && attachment.size <= maxAttachment)
          total += attachment.size;
        if (total > maxTotal || files.size > 32) {
          monitor.finished(eventId, false);
          return reply(413, { error: "attachments_too_large" });
        }
      }
      const needText = jobs.some(j => j.rule.parser === "credit-card-summary" ||
        (j.rule.bank_kind && j.attachment?.filename.toLowerCase().endsWith(".csv")));
      stage = "message";
      const message = needText && (!m.text_body || m.text_body_truncated) ? await mail.fetchMessage(m.id) : undefined;
      if (message && (message.account_id !== account_id || (header && message.message_id_header !== header))) {
        monitor.finished(eventId, false);
        return reply(422, { error: "message_mismatch" });
      }

      const seen = new Set<string>();
      const staged = new Set<string>();
      let failed = 0, status = 200, auth = false;
      for (const { rule, attachment } of jobs) {
        const key = attachment ? "file:" + attachment.id : "body";
        if (seen.has(key)) continue;
        seen.add(key);
        try {
          if (attachment && attachment.size > maxAttachment) {
            failed++;
            status = Math.max(status, 413);
            monitor.unitFailed("attachment");
            continue;
          }
          stage = "attachment";
          const original = attachment && { ...attachment, bytes: await mail.fetchAttachment(m.id, attachment) };
          const digest = original?.sha256 ?? "body";
          if (staged.has(digest)) {
            monitor.staged("duplicate");
            continue;
          }
          stage = "mapping";
          const profile = await ledger.mapping(rule);
          stage = "parse";
          const parsed = await parsers[rule.parser].parse({ envelope: event, rule, profile, message,
            ...(original ? { attachment: original } : {}) });
          stage = "stage";
          monitor.staged(await ledger.stage(event, rule, parsed));
          staged.add(digest);
        } catch (err) {
          failed++;
          auth ||= err instanceof UpstreamError && (err.status === 401 || err.status === 403);
          status = Math.max(status, diagnose(err, eventId, stage, monitor));
        }
      }
      monitor.finished(eventId, !failed, auth);
      reply(status, { ok: !failed, succeeded: staged.size, failed, ...(failed ? { error: "ingest_failed" } : {}) });
    } catch (err) {
      const auth = err instanceof UpstreamError && (err.status === 401 || err.status === 403);
      const http = diagnose(err, eventId, stage, monitor);
      if (tracked && eventId) monitor.finished(eventId, false, auth);
      reply(http, { error: "ingest_failed" });
    }
  });
}
