import { chunks, requestHash } from "../../statements/batches";
import { identifier, type Config, type Rule } from "./config";
import { UpstreamError, sha256, type Envelope } from "./letterroost-client";
import type { Parsed } from "./parsers";

export function idempotencyKey(event: Envelope, digest = "body") {
  return ["lr", "v1", event.account.id, sha256(event.message.message_id), digest].join(":");
}

type Profile = Pick<Rule, "source_account_id" | "source_platform"> & {
  space_id: string; mapping: Record<string, unknown>;
};
type Batch = {
  id: string; space_id: string; filename: string; source_file_sha256: string; status: string;
  source_layer: string; source_platform: string; summary_json: string; chunk_count: number;
};

export function ledgerClient({ ledger, token }: Config, signal: () => AbortSignal) {
  async function request<T>(path: string, body?: string | Uint8Array, key?: string): Promise<T | null> {
    const upload = body instanceof Uint8Array;
    const response = await fetch(ledger + "/api/" + path, {
      method: upload ? "PUT" : body ? "POST" : "GET", redirect: "error", signal: signal(),
      headers: {
        Authorization: "Bearer " + token,
        "Content-Type": upload ? "application/octet-stream" : "application/json",
        ...(key ? { "Idempotency-Key": key } : {}),
      },
      ...(body ? { body: upload ? Buffer.from(body) : body } : {}),
    });
    if (!response.ok) {
      const error = await response.json().catch(() => null) as { error: string } | null;
      // Ledger replays identical requests with 2xx. Never swallow a digest,
      // source-event or changed-manifest conflict as a successful upload.
      if (response.status === 409 && error?.error === "import_batch_not_draft")
        return null;
      throw new UpstreamError(response.status);
    }
    if (upload && response.status === 204) return null;
    const receipt = await response.json();
    if (!receipt || typeof receipt !== "object") throw Error("Missing Ledger receipt");
    return receipt as T;
  }

  return {
    // This GET requires imports:ingest exclusively. Perform it before ANY
    // writes, including originals without rows and body-only statements.
    async mapping(rule: Rule) {
      const { target_space_id: space, source_platform, source_account_id } = rule;
      const query = new URLSearchParams({ source_platform, source_account_id });
      const result = await request<{ space_id: string; profiles: Profile[] }>("spaces/" + space + "/import-mappings?" + query);
      if (result?.space_id !== space || !Array.isArray(result.profiles)) throw Error("Invalid mapping response");
      return result.profiles.find(p => p.space_id === space &&
        p.source_platform === source_platform && p.source_account_id === source_account_id)?.mapping;
    },

    // Resolves to "created" when this call wrote something and "duplicate" when a replay found everything in place.
    // Evidence-only deliveries are idempotent upserts and always count as created.
    async stage(event: Envelope, rule: Rule, { original, layer, rows, evidence }: Parsed): Promise<"created" | "duplicate"> {
      const space = rule.target_space_id;
      let wrote = !original;
      const key = idempotencyKey(event, original?.sha256);
      if (original) {
        const { id, message_id, subject, date } = event.message;
        const bodies = chunks(rows.map(row => ({ ...row, raw_payload: { ...row.raw_payload,
          _letterroost_message_id: id, _rfc_message_id: message_id, _mail_subject: subject, _mail_received_at: date,
        } })));
        const metadata = {
          space_id: space, source_platform: rule.source_platform, source_layer: layer,
          filename: original.filename, source_file_sha256: original.sha256,
          chunk_hashes: bodies.map(body => requestHash(JSON.parse(body).rows)),
        };
        const batch = await request<Batch>("imports/batches", JSON.stringify(metadata), key);
        if (batch) {
          if (!identifier(batch.id) || batch.space_id !== space || batch.source_file_sha256 !== original.sha256 ||
              batch.filename !== original.filename || batch.source_layer !== layer || batch.source_platform !== rule.source_platform)
            throw Error("Batch receipt mismatch");
          if (batch.status !== "draft") return "duplicate";
          const path = "imports/batches/" + batch.id;
          const query = "?space_id=" + encodeURIComponent(space);
          const manifest = JSON.parse(batch.summary_json);
          if (manifest.expected_chunks !== bodies.length) throw Error("Manifest mismatch");
          if (!manifest.original_size) {
            await request(path + "/original" + query, original.bytes);
            wrote = true;
          } else if (manifest.original_size !== original.bytes.length) throw Error("Original size mismatch");
          if (batch.chunk_count !== bodies.length) {
            wrote = true;
            for (const [index, body] of bodies.entries()) {
              const ack = await request<{ batch_id: string; chunk_index: number }>(path + "/chunks" + query, body);
              if (ack && (ack.batch_id !== batch.id || ack.chunk_index !== index)) throw Error("Chunk receipt mismatch");
            }
          }
        }
      }
      if (evidence) {
        const { month, ...statement } = evidence;
        await request("spaces/" + space + "/monthly/" + month + "/evidence-draft",
          JSON.stringify({ statements: [{ ...statement, reference: key }] }), key);
      }
      return wrote ? "created" : "duplicate";
    },
  };
}
