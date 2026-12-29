// Entry point for Ledger's offline Apple JavaScriptCore (`JSContext`) statement engine.
// Bundled to `apple/Resources/StatementEngine/statement-engine.bundle.js` via `apple/Tools/build-statement-bundle.mjs`.
// Zero Node.js APIs, zero network calls, zero password persistence.

import { ImportError, maxInput } from "../../statements/archive.ts";
import { bankTable, uploadPlan, type Mapping as BankMapping } from "../../statements/bank/statement.ts";
import { draft, type FilePlan } from "../../statements/batches.ts";
import { sha } from "../../statements/hash.ts";
import { mapRecords, mapping as validateWalletMapping, prepareFile, type Mapping as WalletMapping } from "../../statements/statement.ts";
import { hasCredentialKey } from "../../src/mapping-keys.ts";

// MARK: - Minimal Polyfills for Bare JavaScriptCore (`JSContext`)

const g = globalThis as Record<string, unknown>;

const BASE64_CHARS = "ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz0123456789+/";
const BASE64_LOOKUP = new Uint8Array(128).fill(255);
for (let i = 0; i < BASE64_CHARS.length; i += 1) {
  BASE64_LOOKUP[BASE64_CHARS.charCodeAt(i)] = i;
}

function bytesToBase64(bytes: Uint8Array): string {
  const nativeEncode = g.__ledgerBase64Encode as ((arr: number[]) => string) | undefined;
  if (typeof nativeEncode === "function" && bytes.length < 4096) {
    // Pure JS below is faster for large buffers without JS<->ObjC array marshaling overhead.
  }
  const chunks: string[] = [];
  const len = bytes.length;
  for (let i = 0; i < len; i += 3) {
    const b0 = bytes[i]!;
    const has1 = i + 1 < len;
    const has2 = i + 2 < len;
    const b1 = has1 ? bytes[i + 1]! : 0;
    const b2 = has2 ? bytes[i + 2]! : 0;
    const triplet = (b0 << 16) | (b1 << 8) | b2;
    chunks.push(
      BASE64_CHARS[(triplet >> 18) & 63]! +
        BASE64_CHARS[(triplet >> 12) & 63]! +
        (has1 ? BASE64_CHARS[(triplet >> 6) & 63]! : "=") +
        (has2 ? BASE64_CHARS[triplet & 63]! : "="),
    );
  }
  return chunks.join("");
}

function base64ToBytes(input: string): Uint8Array {
  const clean = input.replace(/[\r\n\t ]+/g, "");
  if (clean.length === 0) return new Uint8Array(0);
  if (clean.length % 4 !== 0) {
    throw new Error("Invalid base64 string");
  }
  let padding = 0;
  if (clean.endsWith("==")) padding = 2;
  else if (clean.endsWith("=")) padding = 1;
  const outLen = (clean.length / 4) * 3 - padding;
  const out = new Uint8Array(outLen);
  let outPos = 0;
  for (let i = 0; i < clean.length; i += 4) {
    const c0 = clean.charCodeAt(i);
    const c1 = clean.charCodeAt(i + 1);
    const c2 = clean.charCodeAt(i + 2);
    const c3 = clean.charCodeAt(i + 3);
    const v0 = c0 < 128 ? BASE64_LOOKUP[c0]! : 255;
    const v1 = c1 < 128 ? BASE64_LOOKUP[c1]! : 255;
    const v2 = c2 === 61 ? 0 : c2 < 128 ? BASE64_LOOKUP[c2]! : 255;
    const v3 = c3 === 61 ? 0 : c3 < 128 ? BASE64_LOOKUP[c3]! : 255;
    if (v0 === 255 || v1 === 255 || v2 === 255 || v3 === 255) {
      throw new Error("Invalid base64 character");
    }
    const triplet = (v0 << 18) | (v1 << 12) | (v2 << 6) | v3;
    if (outPos < outLen) out[outPos++] = (triplet >> 16) & 0xff;
    if (outPos < outLen) out[outPos++] = (triplet >> 8) & 0xff;
    if (outPos < outLen) out[outPos++] = triplet & 0xff;
  }
  return out;
}

if (typeof g.btoa !== "function") {
  g.btoa = (binary: string): string => {
    const bytes = new Uint8Array(binary.length);
    for (let i = 0; i < binary.length; i += 1) {
      const code = binary.charCodeAt(i);
      if (code > 255) throw new Error("Character out of Latin1 range");
      bytes[i] = code;
    }
    return bytesToBase64(bytes);
  };
}

if (typeof g.atob !== "function") {
  g.atob = (encoded: string): string => {
    const bytes = base64ToBytes(encoded);
    const parts: string[] = [];
    const chunkSize = 8192;
    for (let i = 0; i < bytes.length; i += chunkSize) {
      const slice = bytes.subarray(i, Math.min(i + chunkSize, bytes.length));
      parts.push(String.fromCharCode(...slice));
    }
    return parts.join("");
  };
}

function utf8EncodeJS(text: string): Uint8Array {
  const out: number[] = [];
  for (let i = 0; i < text.length; i += 1) {
    let cp = text.charCodeAt(i);
    if (cp >= 0xd800 && cp <= 0xdbff && i + 1 < text.length) {
      const low = text.charCodeAt(i + 1);
      if (low >= 0xdc00 && low <= 0xdfff) {
        cp = 0x10000 + ((cp - 0xd800) << 10) + (low - 0xdc00);
        i += 1;
      }
    }
    if (cp < 0x80) {
      out.push(cp);
    } else if (cp < 0x800) {
      out.push(0xc0 | (cp >> 6), 0x80 | (cp & 0x3f));
    } else if (cp < 0x10000) {
      out.push(0xe0 | (cp >> 12), 0x80 | ((cp >> 6) & 0x3f), 0x80 | (cp & 0x3f));
    } else {
      out.push(
        0xf0 | (cp >> 18),
        0x80 | ((cp >> 12) & 0x3f),
        0x80 | ((cp >> 6) & 0x3f),
        0x80 | (cp & 0x3f),
      );
    }
  }
  return new Uint8Array(out);
}

function utf8DecodeJS(bytes: Uint8Array, fatal: boolean, ignoreBOM: boolean): string {
  let start = 0;
  if (!ignoreBOM && bytes.length >= 3 && bytes[0] === 0xef && bytes[1] === 0xbb && bytes[2] === 0xbf) {
    start = 3;
  }
  const parts: string[] = [];
  let i = start;
  while (i < bytes.length) {
    const b0 = bytes[i]!;
    if (b0 < 0x80) {
      parts.push(String.fromCharCode(b0));
      i += 1;
    } else if ((b0 & 0xe0) === 0xc0) {
      if (i + 1 >= bytes.length) {
        if (fatal) throw new TypeError("Invalid UTF-8 sequence");
        parts.push("\ufffd");
        break;
      }
      const b1 = bytes[i + 1]!;
      if ((b1 & 0xc0) !== 0x80) {
        if (fatal) throw new TypeError("Invalid UTF-8 continuation");
        parts.push("\ufffd");
        i += 1;
        continue;
      }
      const cp = ((b0 & 0x1f) << 6) | (b1 & 0x3f);
      if (cp < 0x80) {
        if (fatal) throw new TypeError("Overlong UTF-8");
        parts.push("\ufffd");
      } else {
        parts.push(String.fromCharCode(cp));
      }
      i += 2;
    } else if ((b0 & 0xf0) === 0xe0) {
      if (i + 2 >= bytes.length) {
        if (fatal) throw new TypeError("Invalid UTF-8 sequence");
        parts.push("\ufffd");
        break;
      }
      const b1 = bytes[i + 1]!;
      const b2 = bytes[i + 2]!;
      if ((b1 & 0xc0) !== 0x80 || (b2 & 0xc0) !== 0x80) {
        if (fatal) throw new TypeError("Invalid UTF-8 continuation");
        parts.push("\ufffd");
        i += 1;
        continue;
      }
      const cp = ((b0 & 0x0f) << 12) | ((b1 & 0x3f) << 6) | (b2 & 0x3f);
      if (cp < 0x800 || (cp >= 0xd800 && cp <= 0xdfff)) {
        if (fatal) throw new TypeError("Invalid UTF-8 code point");
        parts.push("\ufffd");
      } else {
        parts.push(String.fromCharCode(cp));
      }
      i += 3;
    } else if ((b0 & 0xf8) === 0xf0) {
      if (i + 3 >= bytes.length) {
        if (fatal) throw new TypeError("Invalid UTF-8 sequence");
        parts.push("\ufffd");
        break;
      }
      const b1 = bytes[i + 1]!;
      const b2 = bytes[i + 2]!;
      const b3 = bytes[i + 3]!;
      if ((b1 & 0xc0) !== 0x80 || (b2 & 0xc0) !== 0x80 || (b3 & 0xc0) !== 0x80) {
        if (fatal) throw new TypeError("Invalid UTF-8 continuation");
        parts.push("\ufffd");
        i += 1;
        continue;
      }
      const cp = ((b0 & 0x07) << 18) | ((b1 & 0x3f) << 12) | ((b2 & 0x3f) << 6) | (b3 & 0x3f);
      if (cp < 0x10000 || cp > 0x10ffff) {
        if (fatal) throw new TypeError("Invalid UTF-8 code point");
        parts.push("\ufffd");
      } else {
        const offset = cp - 0x10000;
        parts.push(String.fromCharCode(0xd800 + (offset >> 10), 0xdc00 + (offset & 0x3ff)));
      }
      i += 4;
    } else {
      if (fatal) throw new TypeError("Invalid UTF-8 leading byte");
      parts.push("\ufffd");
      i += 1;
    }
  }
  return parts.join("");
}

if (typeof g.TextEncoder !== "function") {
  g.TextEncoder = class PolyfillTextEncoder {
    encode(text = ""): Uint8Array {
      return utf8EncodeJS(String(text));
    }
  };
}

// Always install a TextDecoder that routes GB18030 (and optionally UTF-8) through Swift's native decoder when present.
const OriginalTextDecoder = typeof g.TextDecoder === "function" ? (g.TextDecoder as typeof TextDecoder) : null;
g.TextDecoder = class BridgeTextDecoder {
  readonly encoding: string;
  readonly fatal: boolean;
  readonly ignoreBOM: boolean;

  constructor(label = "utf-8", options?: { fatal?: boolean; ignoreBOM?: boolean }) {
    this.encoding = String(label || "utf-8").trim().toLowerCase();
    this.fatal = Boolean(options?.fatal);
    this.ignoreBOM = Boolean(options?.ignoreBOM);
  }

  decode(input?: ArrayBufferView | ArrayBuffer): string {
    if (!input) return "";
    const bytes =
      input instanceof Uint8Array
        ? input
        : ArrayBuffer.isView(input)
          ? new Uint8Array(input.buffer, input.byteOffset, input.byteLength)
          : new Uint8Array(input);

    const nativeDecode = g.__ledgerDecodeText as
      | ((base64: string, encoding: string, fatal: boolean, ignoreBOM: boolean) => string | null)
      | undefined;

    if (typeof nativeDecode === "function") {
      const decoded = nativeDecode(bytesToBase64(bytes), this.encoding, this.fatal, this.ignoreBOM);
      if (typeof decoded === "string") return decoded;
      throw new TypeError(`Failed to decode text as ${this.encoding}`);
    }

    if (OriginalTextDecoder) {
      return new OriginalTextDecoder(this.encoding, { fatal: this.fatal, ignoreBOM: this.ignoreBOM }).decode(bytes);
    }

    if (this.encoding === "utf-8" || this.encoding === "utf8") {
      return utf8DecodeJS(bytes, this.fatal, this.ignoreBOM);
    }
    throw new TypeError(`Unsupported encoding without native bridge: ${this.encoding}`);
  }
};

function parseBasicURL(raw: string): { protocol: string; origin: string; host: string; hostname: string; port: string; href: string } | null {
  if (typeof raw !== "string") return null;
  const trimmed = raw.trim();
  const m = /^(https?):\/\/(\[[0-9a-fA-F:]+\]|[^/:?#\s]+)(?::(\d{1,5}))?(\/[^?#]*)?(\?[^#]*)?(#.*)?$/.exec(trimmed);
  if (!m) return null;
  const protocol = m[1]!.toLowerCase() + ":";
  const hostname = m[2]!.toLowerCase();
  const portRaw = m[3] ?? "";
  if (portRaw) {
    const portNum = Number(portRaw);
    if (!Number.isInteger(portNum) || portNum < 1 || portNum > 65535) return null;
  }
  const isDefaultPort = (protocol === "https:" && portRaw === "443") || (protocol === "http:" && portRaw === "80");
  const port = isDefaultPort ? "" : portRaw;
  const host = port ? `${hostname}:${port}` : hostname;
  const origin = `${protocol}//${host}`;
  const path = m[4] ?? "/";
  const query = m[5] ?? "";
  const hash = m[6] ?? "";
  return { protocol, origin, host, hostname, port, href: `${origin}${path}${query}${hash}` };
}

if (typeof g.URL !== "function") {
  class PolyfillURL {
    readonly protocol: string;
    readonly origin: string;
    readonly host: string;
    readonly hostname: string;
    readonly port: string;
    readonly href: string;
    constructor(raw: string) {
      const parsed = parseBasicURL(raw);
      if (!parsed) throw new TypeError("Invalid URL");
      this.protocol = parsed.protocol;
      this.origin = parsed.origin;
      this.host = parsed.host;
      this.hostname = parsed.hostname;
      this.port = parsed.port;
      this.href = parsed.href;
    }
    static parse(raw: string): PolyfillURL | null {
      try {
        return new PolyfillURL(raw);
      } catch {
        return null;
      }
    }
  }
  g.URL = PolyfillURL;
} else if (typeof (g.URL as unknown as { parse?: unknown }).parse !== "function") {
  (g.URL as unknown as { parse: (raw: string) => unknown }).parse = (raw: string) => {
    try {
      const NativeURL = g.URL as new (value: string) => unknown;
      return new NativeURL(raw);
    } catch {
      return null;
    }
  };
}

if (typeof (Object as unknown as { groupBy?: unknown }).groupBy !== "function") {
  (Object as unknown as { groupBy: <T>(items: Iterable<T>, keyFn: (item: T, index: number) => PropertyKey) => Record<PropertyKey, T[]> }).groupBy =
    function groupBy<T>(items: Iterable<T>, keyFn: (item: T, index: number) => PropertyKey) {
      const out: Record<PropertyKey, T[]> = Object.create(null);
      let idx = 0;
      for (const item of items) {
        const key = keyFn(item, idx++);
        if (!out[key]) out[key] = [];
        out[key]!.push(item);
      }
      return out;
    };
}

// MARK: - Error Classification

function classifyError(error: unknown): { errorCode: string; message: string } {
  const message = error instanceof Error ? error.message : "账单解析失败，请核对文件格式。";
  if (/请提供压缩包密码/.test(message)) {
    return { errorCode: "zip_password_required", message };
  }
  if (/请提供工作簿解密密码/.test(message)) {
    return { errorCode: "xlsx_password_required", message };
  }
  if (/ZIP.*密码|ZIP 格式或密码错误/.test(message)) {
    return { errorCode: "zip_password_invalid", message };
  }
  if (/工作簿加密格式或密码错误/.test(message)) {
    return { errorCode: "xlsx_password_invalid", message };
  }
  if (error instanceof ImportError) {
    return { errorCode: "import_parse_error", message };
  }
  return { errorCode: "unexpected_error", message };
}

// MARK: - Helper Extraction Matching Web (`web/statement-upload.ts`)

interface SampleRowOut {
  line: number;
  occurred_on: string;
  direction: string;
  subject: string;
  amount_cents: number | null;
  currency: string;
  held: boolean;
  issues: string[];
}

interface HeldRowOut {
  line: number;
  row_key: string;
  reason: string;
  time: string;
  subject: string;
  amount_cents: number;
  method: string;
}

function extractWalletMeta(bill: Awaited<ReturnType<typeof prepareFile>>) {
  const wx = bill.platform === "wechat";
  const methodKeys: string[] = [];
  const methodSet = new Set<string>();
  const beneficiaryKeys: string[] = [];
  const beneficiarySet = new Set<string>();
  const heldRows: HeldRowOut[] = [];

  for (const { line, row, reason } of bill.details) {
    const raw = row.raw_payload;
    const method = (raw[wx ? "支付方式" : "收/付款方式"] ?? "").trim().replace(/^\/$/, "");
    for (const part of [method, ...method.split(/[&＆+＋\n]/)]) {
      const key = part.trim().replace(/\s*[¥￥](?:\d+|\d{1,3}(?:,\d{3})+)(?:\.\d+)?$/, "");
      if (!key || methodSet.has(key) || (part === method && /[&＆+＋\n]/.test(part)) || /立减|红包|优惠|券/.test(key)) {
        continue;
      }
      methodSet.add(key);
      methodKeys.push(key);
    }
    const person = (raw["交易对方"] ?? "").trim();
    if ("settlement_role" in row && person && !beneficiarySet.has(person)) {
      beneficiarySet.add(person);
      beneficiaryKeys.push(person);
    }
    if (reason === "transfer_mapping" || reason === "unknown_direction") {
      const trade = (raw[wx ? "交易单号" : "交易订单号"] ?? "").trim();
      const rowKey = trade || row.source_row_key;
      const subject =
        [raw[wx ? "商品" : "商品说明"], raw["交易对方"]].filter(Boolean).join(" · ") || "边界流水";
      heldRows.push({
        line,
        row_key: rowKey,
        reason,
        time: raw["交易时间"] ?? row.occurred_at.slice(0, 10),
        subject,
        amount_cents: row.amount_cents,
        method,
      });
    }
  }

  return { methodKeys, beneficiaryKeys, heldRows };
}

function buildWalletSampleRows(bill: Awaited<ReturnType<typeof prepareFile>>, limit = 50): SampleRowOut[] {
  const out: SampleRowOut[] = [];
  for (const item of bill.details.slice(0, limit)) {
    const raw = item.row.raw_payload;
    const occurredOn = item.row.occurred_at?.slice(0, 10) ?? raw["交易时间"]?.slice(0, 10) ?? "";
    const subject =
      [item.row.counterparty_name ?? raw["交易对方"], item.row.title ?? raw["商品"] ?? raw["商品说明"]]
        .filter(Boolean)
        .join(" · ") || "—";
    out.push({
      line: item.line,
      occurred_on: occurredOn,
      direction: item.held ? "held" : String(item.row.direction ?? "unknown"),
      subject,
      amount_cents: typeof item.row.amount_cents === "number" ? item.row.amount_cents : null,
      currency: "CNY",
      held: Boolean(item.held),
      issues: item.reason ? [item.reason] : [],
    });
  }
  return out;
}

// MARK: - Public JSC Bridge API

export function inspectStatementFile(inputJson: string, onDone: (resultJson: string) => void): void {
  const run = async (): Promise<Record<string, unknown>> => {
    const args = JSON.parse(inputJson) as {
      filename: string;
      base64_bytes: string;
      kind: "wallet" | "bank";
      zip_password?: string;
      xlsx_password?: string;
    };
    const bytes = base64ToBytes(args.base64_bytes);
    if (!bytes.length || bytes.length > maxInput) {
      throw new ImportError("账单文件为空或超出 32 MiB 限制");
    }

    if (args.kind === "bank") {
      if (!/\.csv$/i.test(args.filename)) {
        throw new ImportError("银行账单仅支持 CSV 文件");
      }
      const { header, records } = bankTable(bytes);
      const sampleRows: SampleRowOut[] = records.slice(0, 20).map((fields, idx) => ({
        line: idx + 2,
        occurred_on: fields[0] ?? "",
        direction: "bank",
        subject: fields.slice(0, 4).filter(Boolean).join(" · "),
        amount_cents: null,
        currency: "",
        held: false,
        issues: [],
      }));
      return {
        ok: true,
        kind: "bank",
        platform: "bank_csv",
        file_extension: ".csv",
        file_sha256: sha(bytes),
        total_count: records.length,
        ready_count: 0,
        missing_account_count: 0,
        held_count: 0,
        truncated_footer_lines: 0,
        period_first: "",
        period_last: "",
        method_keys: [],
        beneficiary_keys: [],
        held_rows: [],
        bank_headers: header,
        errors: [],
        sample_rows: sampleRows,
      };
    }

    const bill = await prepareFile(args.filename, bytes, {}, {
      zip: args.zip_password || undefined,
      xlsx: args.xlsx_password || undefined,
    });
    const meta = extractWalletMeta(bill);
    const heldCount = bill.review.filter((r) => r.held).length;
    const missingAccountCount = bill.review.length - heldCount;
    const readyCount = Math.max(0, bill.details.length - bill.review.length);

    return {
      ok: true,
      kind: "wallet",
      platform: bill.platform,
      file_extension: bill.extension,
      file_sha256: bill.hash,
      total_count: bill.records.length,
      ready_count: readyCount,
      missing_account_count: missingAccountCount,
      held_count: heldCount,
      truncated_footer_lines: bill.truncated_footer_lines,
      period_first: bill.period.first,
      period_last: bill.period.last,
      method_keys: meta.methodKeys,
      beneficiary_keys: meta.beneficiaryKeys,
      held_rows: meta.heldRows,
      bank_headers: [],
      errors: bill.errors,
      sample_rows: buildWalletSampleRows(bill, 50),
      // Passwordless intermediate representation bound to `source_file_sha256` so subsequent draft generation
      // never needs passwords again AND rejects reuse against any different file (P1-1 + R2 P0).
      prepared_wallet: {
        platform: bill.platform,
        extension: bill.extension,
        source_file_sha256: bill.hash,
        truncated_footer_lines: bill.truncated_footer_lines,
        records: bill.records,
      },
    };
  };

  run()
    .then((result) => onDone(JSON.stringify(result)))
    .catch((error) => {
      const classified = classifyError(error);
      onDone(JSON.stringify({ ok: false, error_code: classified.errorCode, message: classified.message }));
    });
}

export function buildWalletDraftPlan(inputJson: string, onDone: (resultJson: string) => void): void {
  const run = async (): Promise<Record<string, unknown>> => {
    const args = JSON.parse(inputJson) as {
      filename: string;
      base64_bytes: string;
      origin: string;
      space_id: string;
      zip_password?: string;
      xlsx_password?: string;
      prepared_wallet?: {
        platform: "wechat" | "alipay";
        extension: string;
        source_file_sha256: string;
        truncated_footer_lines: number;
        records: { line: number; fields: Record<string, string> }[];
      };
      mapping: WalletMapping;
    };
    if (hasCredentialKey(args.mapping)) {
      throw new ImportError("映射配置不能包含密码或凭据字段");
    }
    const bytes = base64ToBytes(args.base64_bytes);
    if (!bytes.length || bytes.length > maxInput) {
      throw new ImportError("账单文件为空或超出 32 MiB 限制");
    }

    const validated = validateWalletMapping(args.mapping);
    let billWithExt: ReturnType<typeof mapRecords>;
    if (args.prepared_wallet) {
      const actualSha = sha(bytes);
      if (
        typeof args.prepared_wallet.source_file_sha256 !== "string" ||
        !args.prepared_wallet.source_file_sha256 ||
        args.prepared_wallet.source_file_sha256 !== actualSha
      ) {
        throw new ImportError("账单文件已变更，缓存的解析结果与当前文件哈希不一致，请重新解析");
      }
      const mapped = mapRecords(
        args.prepared_wallet.platform,
        bytes,
        args.prepared_wallet.records,
        validated,
        args.prepared_wallet.truncated_footer_lines,
      );
      billWithExt = { ...mapped, extension: args.prepared_wallet.extension };
    } else {
      const rawBill = await prepareFile(args.filename, bytes, {}, {
        zip: args.zip_password || undefined,
        xlsx: args.xlsx_password || undefined,
      });
      const mapped = mapRecords(
        rawBill.platform,
        rawBill.original,
        rawBill.records,
        validated,
        rawBill.truncated_footer_lines,
      );
      billWithExt = { ...mapped, extension: rawBill.extension };
    }

    const heldCount = billWithExt.review.filter((r) => r.held).length;
    const missingAccountCount = billWithExt.review.length - heldCount;
    const readyCount = Math.max(0, billWithExt.details.length - billWithExt.review.length);

    let planOut: {
      idempotency_key: string;
      metadata_json: string;
      bodies: string[];
      request_hash: string;
      confirmation: string;
      chunk_count: number;
      row_count: number;
    } | null = null;

    if (billWithExt.rows.length > 0 && billWithExt.error_count === 0) {
      const plan: FilePlan & { request_hash: string; confirmation: string } = draft(
        billWithExt,
        args.origin,
        args.space_id,
      );
      planOut = {
        idempotency_key: plan.key,
        metadata_json: JSON.stringify(plan.metadata),
        bodies: plan.bodies,
        request_hash: plan.request_hash,
        confirmation: plan.confirmation,
        chunk_count: plan.bodies.length,
        row_count: billWithExt.rows.length,
      };
    }

    return {
      ok: true,
      platform: billWithExt.platform,
      file_extension: billWithExt.extension,
      file_sha256: billWithExt.hash,
      period_first: billWithExt.period.first,
      period_last: billWithExt.period.last,
      total_count: billWithExt.records.length,
      ready_count: readyCount,
      missing_account_count: missingAccountCount,
      held_count: heldCount,
      truncated_footer_lines: billWithExt.truncated_footer_lines,
      errors: billWithExt.errors,
      sample_rows: buildWalletSampleRows(billWithExt, 50),
      plan: planOut,
    };
  };

  run()
    .then((result) => onDone(JSON.stringify(result)))
    .catch((error) => {
      const classified = classifyError(error);
      onDone(JSON.stringify({ ok: false, error_code: classified.errorCode, message: classified.message }));
    });
}

export function buildBankDraftPlan(inputJson: string, onDone: (resultJson: string) => void): void {
  try {
    const args = JSON.parse(inputJson) as {
      base64_bytes: string;
      origin: string;
      mapping: BankMapping;
    };
    const bytes = base64ToBytes(args.base64_bytes);
    if (!bytes.length || bytes.length > maxInput) {
      throw new ImportError("账单文件为空或超出 32 MiB 限制");
    }
    const { upload, summary, entries } = uploadPlan(bytes, args.mapping, args.origin);
    const sampleRows: SampleRowOut[] = entries.slice(0, 50).map((e) => ({
      line: e.line,
      occurred_on: e.row.occurred_on ?? "",
      direction: String(e.row.direction ?? "bank"),
      subject: e.row.bank_ref_no ?? "",
      amount_cents: typeof e.row.amount_cents === "number" ? e.row.amount_cents : null,
      currency: args.mapping.currency,
      held: e.review.length > 0,
      issues: e.review,
    }));
    const issueCount = summary.review.length;
    const readyCount = Math.max(0, summary.total - summary.error_count - issueCount - summary.duplicates);

    onDone(
      JSON.stringify({
        ok: true,
        platform: args.mapping.source_platform,
        file_extension: ".csv",
        file_sha256: summary.source_file_sha256,
        period_first: args.mapping.month + "-01",
        period_last: args.mapping.month + "-31",
        total_count: summary.total,
        ready_count: readyCount,
        missing_account_count: 0,
        held_count: issueCount,
        truncated_footer_lines: 0,
        errors: summary.errors,
        sample_rows: sampleRows,
        plan: upload
          ? {
              idempotency_key: upload.key,
              metadata_json: JSON.stringify(upload.metadata),
              bodies: upload.bodies,
              request_hash: upload.request_hash,
              confirmation: upload.confirmation,
              chunk_count: upload.bodies.length,
              row_count: entries.filter((e) => e.disposition !== "duplicate").length,
            }
          : null,
      }),
    );
  } catch (error) {
    const classified = classifyError(error);
    onDone(JSON.stringify({ ok: false, error_code: classified.errorCode, message: classified.message }));
  }
}

export const ENGINE_VERSION = "1.0.0";
