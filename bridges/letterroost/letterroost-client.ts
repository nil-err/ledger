import { createHash } from "node:crypto";
import { identifier, type Config } from "./config";

export class UpstreamError extends Error {
  constructor(readonly status: number) { super("Upstream request failed"); }
}

export const maxAttachment = 32 * 1024 * 1024;
export type Attachment = { id: string; filename: string; size: number; sha256: string; content_type?: string };
export type Envelope = {
  schema_version: 2;
  event_id: string;
  event_type: string;
  account: { id: string; sensitivity: "personal" };
  message: {
    id: string; message_id: string; from: string; subject: string; date: string;
    has_attachments?: boolean; attachment_count?: number;
    folders?: string[]; folder?: string; text_body?: string; text_body_truncated?: boolean; attachments?: Attachment[];
  };
};
export type Message = {
  id: string; account_id: string; account_sensitivity: string; message_id_header?: string;
  body_redacted?: boolean; text_body?: string; received_at?: string;
};

export function sha256(value: string | Uint8Array) {
  return createHash("sha256").update(value).digest("hex");
}

export function letterroostClient({ letterroost, pat }: Config, signal: () => AbortSignal) {
  async function read(path: string, limit: number) {
    const response = await fetch(letterroost + "/api/integration/messages/" + path, {
      headers: { Authorization: "Bearer " + pat }, redirect: "error", signal: signal(),
    });
    if (response.status !== 200 || !response.body || Number(response.headers.get("content-length")) > limit) {
      await response.body?.cancel();
      if (response.status === 200) throw Error("Invalid integration response size");
      throw new UpstreamError(response.status);
    }
    const chunks: Uint8Array[] = [];
    let length = 0;
    for await (const bytes of response.body) {
      length += bytes.length;
      if (length > limit) throw Error("Integration response too large");
      chunks.push(bytes);
    }
    return { bytes: Buffer.concat(chunks), headers: response.headers };
  }

  return {
    async fetchMessage(id: string): Promise<Message> {
      if (!identifier(id)) throw Error("Invalid message ID");
      const { bytes } = await read(id, 8 * 1024 * 1024);
      const { message } = JSON.parse(bytes.toString("utf8"));
      if (message?.id !== id || message.account_sensitivity !== "personal" || message.body_redacted)
        throw Error("Invalid integration message");
      return message;
    },
    async fetchAttachment(msgId: string, attachment: Attachment) {
      const { id, size, sha256: expected } = attachment;
      if (!identifier(msgId) || !identifier(id) || !Number.isSafeInteger(size) || size <= 0 ||
          size > maxAttachment || !/^[0-9a-f]{64}$/.test(expected)) throw Error("Invalid attachment metadata");
      const { bytes, headers } = await read(msgId + "/attachments/" + id, size);
      if (bytes.length !== size || headers.get("X-LetterRoost-SHA256") !== expected || sha256(bytes) !== expected)
        throw Error("Attachment integrity failure");
      return bytes;
    },
  };
}
