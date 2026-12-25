import { createHmac, timingSafeEqual } from "node:crypto";
import { createServer, type IncomingMessage } from "node:http";
import { identifier, type Config, type Rule } from "./config";
import { ledgerClient } from "./ledger-client";
import { letterroostClient, maxAttachment, type Attachment, type Envelope } from "./letterroost-client";
import { parsers } from "./parsers";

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

// v2 uses account.{id,sensitivity}. Accept flattened deliveries too, but
// neither representation may override a missing or conflicting clearance.
type Account = { id?: unknown; sensitivity?: unknown };
function allowed(event: { account?: Account; account_id?: unknown; sensitivity?: unknown }, ids: string[]) {
  const nested = Object.hasOwn(event, "account");
  const flat = Object.hasOwn(event, "account_id") || Object.hasOwn(event, "sensitivity");
  const id = nested ? event.account?.id : event.account_id;
  return identifier(id) && ids.includes(id) && (!nested || event.account?.sensitivity === "personal") &&
    (!flat || (event.account_id === id && event.sensitivity === "personal")) ? id : undefined;
}

function route(rule: Rule, { event_type, account_id, message }: Envelope) {
  if (rule.event_type !== event_type || (rule.account_id && rule.account_id !== account_id) ||
      (rule.folder && !(message.folders ?? [message.folder]).includes(rule.folder)) ||
      (rule.from_contains && !message.from.toLowerCase().includes(rule.from_contains.toLowerCase())) ||
      (rule.subject_regex && !new RegExp(rule.subject_regex, "iu").test(message.subject))) return [];
  if (!rule.attachment_extensions) return [{ rule }];
  const matches = (message.attachments ?? []).filter(a => {
    const extension = /\.([a-z]+)$/i.exec(a.filename)?.[1]?.toLowerCase();
    return extension && rule.attachment_extensions!.includes(extension);
  });
  if (rule.parser === "credit-card-summary") return matches.length ? [{ rule }] : [];
  return matches.map(attachment => ({ rule, attachment }));
}

export function bridgeServer(config: Config) {
  const mail = letterroostClient(config);
  const ledger = ledgerClient(config);
  return createServer({ requestTimeout: 15_000 }, async (req, res) => {
    function reply(status: number, data: object) {
      res.writeHead(status, { "Content-Type": "application/json", "Cache-Control": "no-store",
        ...(status === 413 ? { Connection: "close" } : {}) }).end(JSON.stringify(data));
    }
    if (req.method === "GET" && req.url === "/health") return reply(200, { ok: true });
    if (req.method !== "POST" || req.url !== "/webhook/letterroost") return reply(404, { error: "not_found" });
    try {
      const bytes = await readBody(req);
      if (!bytes) return reply(413, { error: "payload_too_large" });
      if (!verifySignature(config.secret, String(req.headers["x-mailhub-timestamp"] ?? ""),
          String(req.headers["x-mailhub-signature-256"] ?? ""), bytes))
        return reply(401, { error: "invalid_signature" });
      let raw;
      try {
        raw = JSON.parse(new TextDecoder("utf-8", { fatal: true }).decode(bytes));
      } catch {
        return reply(400, { error: "invalid_json" });
      }
      const account_id = allowed(raw ?? {}, config.allowed_account_ids);
      if (!account_id) return reply(200, { skipped: "work_account_excluded" });
      const event: Envelope = { ...raw, account_id, sensitivity: "personal" };
      const m = event.message;
      if (event.schema_version !== 2 || !identifier(event.event_id) || !identifier(m?.id) ||
          typeof m.from !== "string" || typeof m.subject !== "string" ||
          (m.folders !== undefined && !Array.isArray(m.folders)) ||
          (m.attachments !== undefined && (!Array.isArray(m.attachments) ||
            m.attachments.some(a => !identifier(a?.id) || typeof a.filename !== "string") ||
            new Set(m.attachments.map(a => a.id)).size !== m.attachments.length)))
        return reply(400, { error: "invalid_envelope" });
      const jobs: { rule: Rule; attachment?: Attachment }[] = config.rules.flatMap(r => route(r, event));
      if (!jobs.length) return reply(200, { skipped: "no_rule_match" });
      if (typeof m.message_id !== "string" || !m.message_id.trim() || !Number.isFinite(Date.parse(m.date)))
        return reply(400, { error: "missing_message_identity" });

      // First matching rule per original/body. Verify every selected file
      // before creating even the first batch from a multi-file delivery.
      const files = new Map<string, Attachment & { bytes: Buffer }>();
      let total = 0;
      for (const { attachment } of jobs) {
        if (!attachment || files.has(attachment.id)) continue;
        total += attachment.size;
        if (total > maxAttachment || files.size >= 32) return reply(413, { error: "attachments_too_large" });
        const bytes = await mail.fetchAttachment(m.id, attachment);
        files.set(attachment.id, { ...attachment, bytes });
      }
      const needText = jobs.some(j => j.rule.parser === "credit-card-summary" ||
        (j.rule.bank_kind && j.attachment?.filename.toLowerCase().endsWith(".csv")));
      const message = needText && !m.text_body ? await mail.fetchMessage(m.id) : undefined;
      if (message && (message.account_id !== account_id || message.message_id_header !== m.message_id))
        return reply(422, { error: "message_mismatch" });

      const seen = new Set<string>();
      for (const { rule, attachment } of jobs) {
        const key = attachment?.sha256 ?? "body";
        if (seen.has(key)) continue;
        seen.add(key);
        const profile = await ledger.mapping(rule);
        const parsed = await parsers[rule.parser].parse({ envelope: event, rule, profile, message,
          ...(attachment ? { attachment: files.get(attachment.id)! } : {}) });
        await ledger.stage(event, rule, parsed);
      }
      reply(200, { ok: true });
    } catch {
      reply(502, { error: "ingest_failed" });
    }
  });
}
