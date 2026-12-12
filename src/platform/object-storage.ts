import type { LedgerEnv } from "../env";
import { normalizeUtcTimestamp, type ClockPort, type UtcTimestamp } from "./clock";

export type ObjectStorageErrorCode =
  | "not_found"
  | "precondition_failed"
  | "timeout"
  | "unexpected_redirect"
  | "storage_error"
  | "invalid_config";

export class ObjectStorageError extends Error {
  constructor(
    readonly code: ObjectStorageErrorCode,
    message: string,
    readonly status?: number,
    options?: ErrorOptions,
  ) {
    super(message, options);
    this.name = "ObjectStorageError";
  }
}

export interface PresignPutParams {
  readonly key: string;
  readonly contentLength: number;
  readonly contentType: string;
  readonly expiresInSeconds: number;
  readonly ifNoneMatch?: "*";
}

export interface PresignedPutResult {
  readonly url: string;
  readonly method: "PUT";
  readonly headers: Readonly<Record<string, string>>;
  readonly expiresAt: UtcTimestamp;
}

export interface PresignGetParams {
  readonly key: string;
  readonly expiresInSeconds: number;
  readonly filename?: string;
  readonly contentType?: string;
  readonly disposition?: "attachment" | "inline";
}

export interface PresignedGetResult {
  readonly url: string;
  readonly method: "GET";
  readonly expiresAt: UtcTimestamp;
}

export interface HeadObjectResult {
  readonly key: string;
  readonly sizeBytes: number;
  readonly etag: string;
  readonly contentType: string | null;
}

export interface CopyObjectIfMatchParams {
  readonly sourceKey: string;
  readonly destinationKey: string;
  readonly ifMatchEtag: string;
  readonly contentType?: string;
  readonly timeoutMs?: number;
}

export interface CopyObjectResult {
  readonly etag: string | null;
}

export interface ListKeysOptions {
  readonly continuationToken?: string;
  readonly maxKeys?: number;
}

export interface ListKeysResult {
  readonly keys: readonly string[];
  readonly isTruncated: boolean;
  readonly nextContinuationToken: string | null;
}

export interface ObjectStoragePort {
  /** An in-process transport for adapters that also serve their own signed requests. */
  fetch?(request: Request): Promise<Response>;
  presignPut(params: PresignPutParams): Promise<PresignedPutResult>;
  presignGet(params: PresignGetParams): Promise<PresignedGetResult>;
  headObject(key: string): Promise<HeadObjectResult | null>;
  getObjectRange(key: string, start: number, end: number): Promise<Uint8Array | null>;
  copyObjectIfMatch(params: CopyObjectIfMatchParams): Promise<CopyObjectResult>;
  deleteObject(key: string): Promise<void>;
  listKeysByPrefix(prefix: string, options?: ListKeysOptions): Promise<ListKeysResult>;
}

export interface R2Config {
  readonly endpoint: string;
  readonly bucketName: string;
  readonly accessKeyId: string;
  readonly secretAccessKey: string;
  readonly region?: string;
}

const encoder = new TextEncoder();
const EMPTY_PAYLOAD_SHA256 = "e3b0c44298fc1c149afbf4c8996fb92427ae41e4649b934ca495991b7852b855";
const UNSIGNED_PAYLOAD = "UNSIGNED-PAYLOAD";
const DEFAULT_REGION = "auto";
const S3_SERVICE = "s3";
const DEFAULT_TIMEOUT_MS = 15_000;
const MAX_PRESIGN_SECONDS = 7 * 24 * 60 * 60;

function toHex(bytes: Uint8Array): string {
  let out = "";
  for (let i = 0; i < bytes.length; i += 1) {
    out += bytes[i]!.toString(16).padStart(2, "0");
  }
  return out;
}

async function sha256Hex(data: string | Uint8Array): Promise<string> {
  const bytes = typeof data === "string" ? encoder.encode(data) : data;
  const copy = new Uint8Array(bytes.byteLength);
  copy.set(bytes);
  const digest = await crypto.subtle.digest("SHA-256", copy);
  return toHex(new Uint8Array(digest));
}

async function hmacSha256(key: string | Uint8Array, data: string): Promise<Uint8Array> {
  const rawKey = typeof key === "string" ? encoder.encode(key) : key;
  const keyCopy = new Uint8Array(rawKey.byteLength);
  keyCopy.set(rawKey);
  const cryptoKey = await crypto.subtle.importKey(
    "raw",
    keyCopy,
    { name: "HMAC", hash: "SHA-256" },
    false,
    ["sign"],
  );
  const signature = await crypto.subtle.sign("HMAC", cryptoKey, encoder.encode(data));
  return new Uint8Array(signature);
}

async function deriveSigningKey(
  secretAccessKey: string,
  dateStamp: string,
  region: string,
  service: string,
): Promise<Uint8Array> {
  const kDate = await hmacSha256(`AWS4${secretAccessKey}`, dateStamp);
  const kRegion = await hmacSha256(kDate, region);
  const kService = await hmacSha256(kRegion, service);
  return hmacSha256(kService, "aws4_request");
}

/**
 * RFC 3986 strict URI encoding as required by AWS Signature Version 4.
 */
export function awsUriEncode(value: string, encodeSlash = true): string {
  const bytes = encoder.encode(value);
  let out = "";
  for (let i = 0; i < bytes.length; i += 1) {
    const b = bytes[i]!;
    const isUnreserved =
      (b >= 0x41 && b <= 0x5a) || // A-Z
      (b >= 0x61 && b <= 0x7a) || // a-z
      (b >= 0x30 && b <= 0x39) || // 0-9
      b === 0x2d || // -
      b === 0x5f || // _
      b === 0x2e || // .
      b === 0x7e; // ~
    if (isUnreserved || (!encodeSlash && b === 0x2f)) {
      out += String.fromCharCode(b);
    } else {
      out += `%${b.toString(16).toUpperCase().padStart(2, "0")}`;
    }
  }
  return out;
}

function compareCodePoints(a: string, b: string): number {
  if (a < b) return -1;
  if (a > b) return 1;
  return 0;
}

function formatAmzDate(isoUtc: UtcTimestamp): { amzDate: string; dateStamp: string } {
  // isoUtc is guaranteed `YYYY-MM-DDTHH:MM:SS.sssZ`
  const compact = `${isoUtc.slice(0, 4)}${isoUtc.slice(5, 7)}${isoUtc.slice(8, 10)}T${isoUtc.slice(11, 13)}${isoUtc.slice(14, 16)}${isoUtc.slice(17, 19)}Z`;
  return { amzDate: compact, dateStamp: compact.slice(0, 8) };
}

function canonicalizeHeaders(headers: Readonly<Record<string, string>>): {
  canonicalHeaders: string;
  signedHeaders: string;
} {
  const entries = Object.entries(headers)
    .map(([key, value]) => [key.toLowerCase().trim(), value.trim().replace(/\s+/g, " ")] as const)
    .sort((a, b) => compareCodePoints(a[0], b[0]));

  let canonicalHeaders = "";
  const names: string[] = [];
  for (const [name, value] of entries) {
    canonicalHeaders += `${name}:${value}\n`;
    names.push(name);
  }
  return { canonicalHeaders, signedHeaders: names.join(";") };
}

function canonicalizeQuery(pairs: readonly (readonly [string, string])[]): string {
  const encoded = pairs
    .map(([k, v]) => [awsUriEncode(k, true), awsUriEncode(v, true)] as const)
    .sort((a, b) => {
      const keyCmp = compareCodePoints(a[0], b[0]);
      return keyCmp !== 0 ? keyCmp : compareCodePoints(a[1], b[1]);
    });
  return encoded.map(([k, v]) => `${k}=${v}`).join("&");
}

function sanitizeAsciiFilename(filename: string): string {
  const cleaned = filename
    .replace(/[\r\n\0"\\]/g, "_")
    .replace(/[^\x20-\x7e]/g, "_")
    .trim();
  return cleaned.length > 0 ? cleaned.slice(0, 180) : "attachment";
}

export function buildContentDisposition(
  disposition: "attachment" | "inline",
  filename?: string,
): string {
  if (!filename) return disposition;
  const safeName = filename.replace(/[\r\n\0]/g, "").trim() || "attachment";
  const asciiFallback = sanitizeAsciiFilename(safeName);
  const utf8Encoded = awsUriEncode(safeName, true);
  return `${disposition}; filename="${asciiFallback}"; filename*=UTF-8''${utf8Encoded}`;
}

function decodeXmlEntities(text: string): string {
  return text.replace(/&(#x[0-9a-fA-F]+|#\d+|amp|lt|gt|quot|apos);/g, (_match, entity: string) => {
    switch (entity) {
      case "amp":
        return "&";
      case "lt":
        return "<";
      case "gt":
        return ">";
      case "quot":
        return '"';
      case "apos":
        return "'";
      default: {
        if (entity.startsWith("#x")) {
          const code = Number.parseInt(entity.slice(2), 16);
          return Number.isFinite(code) ? String.fromCodePoint(code) : "";
        }
        if (entity.startsWith("#")) {
          const code = Number.parseInt(entity.slice(1), 10);
          return Number.isFinite(code) ? String.fromCodePoint(code) : "";
        }
        return "";
      }
    }
  });
}

function parseValidatedEndpoint(endpoint: string): { origin: string; basePath: string; host: string } {
  let parsed: URL;
  try {
    parsed = new URL(endpoint.trim());
  } catch (error) {
    throw new ObjectStorageError("invalid_config", "Invalid R2_S3_ENDPOINT URL", undefined, { cause: error });
  }
  if (parsed.protocol !== "https:" && parsed.protocol !== "http:") {
    throw new ObjectStorageError("invalid_config", "R2_S3_ENDPOINT must use http or https");
  }
  const basePath = parsed.pathname.replace(/\/+$/, "");
  return { origin: parsed.origin, basePath, host: parsed.host.toLowerCase() };
}

function validateObjectKey(key: string): string {
  if (!key || key.startsWith("/") || key.includes("\0")) {
    throw new ObjectStorageError("invalid_config", "Invalid object storage key");
  }
  return key;
}

function validateBucketName(bucketName: string): string {
  const trimmed = bucketName.trim();
  if (!trimmed || /[/\\\s]/.test(trimmed)) {
    throw new ObjectStorageError("invalid_config", "Invalid R2 bucket name");
  }
  return trimmed;
}

function isTimeoutError(error: unknown): boolean {
  if (error instanceof DOMException && (error.name === "TimeoutError" || error.name === "AbortError")) {
    return true;
  }
  if (error instanceof Error && (error.name === "TimeoutError" || error.name === "AbortError")) {
    return true;
  }
  return false;
}

/**
 * Pure Web Crypto AWS SigV4 Adapter for Cloudflare R2 S3-compatible API.
 * Strictly uses `redirect: "manual"` on every fetch call for `workerd` compatibility.
 */
export class R2ObjectStorageAdapter implements ObjectStoragePort {
  private readonly origin: string;
  private readonly basePath: string;
  private readonly host: string;
  private readonly bucketName: string;
  private readonly accessKeyId: string;
  private readonly secretAccessKey: string;
  private readonly region: string;
  private readonly fetchOverride: typeof fetch | undefined;

  constructor(
    config: R2Config,
    private readonly clock: ClockPort,
    fetchFn?: typeof fetch,
  ) {
    const parsed = parseValidatedEndpoint(config.endpoint);
    this.origin = parsed.origin;
    this.basePath = parsed.basePath;
    this.host = parsed.host;
    this.bucketName = validateBucketName(config.bucketName);
    if (!config.accessKeyId.trim() || !config.secretAccessKey.trim()) {
      throw new ObjectStorageError("invalid_config", "Missing R2 access credentials");
    }
    this.accessKeyId = config.accessKeyId.trim();
    this.secretAccessKey = config.secretAccessKey.trim();
    this.region = config.region?.trim() || DEFAULT_REGION;
    this.fetchOverride = fetchFn;
  }

  private canonicalObjectUri(key?: string): string {
    const bucketPart = awsUriEncode(this.bucketName, true);
    const prefix = this.basePath ? `${this.basePath}/` : "/";
    if (key === undefined) {
      return `${prefix}${bucketPart}`;
    }
    const cleanKey = validateObjectKey(key);
    return `${prefix}${bucketPart}/${awsUriEncode(cleanKey, false)}`;
  }

  private async signQueryUrl(params: {
    method: "PUT" | "GET";
    key: string;
    expiresInSeconds: number;
    signedHeaderMap: Readonly<Record<string, string>>;
    extraQuery?: readonly (readonly [string, string])[];
  }): Promise<{ url: string; expiresAt: UtcTimestamp }> {
    const expires = Math.trunc(params.expiresInSeconds);
    if (!Number.isSafeInteger(expires) || expires < 1 || expires > MAX_PRESIGN_SECONDS) {
      throw new ObjectStorageError("invalid_config", "Invalid presign expiration duration");
    }

    const nowMs = this.clock.nowMs();
    const nowIso = normalizeUtcTimestamp(nowMs);
    const expiresAt = normalizeUtcTimestamp(nowMs + expires * 1000);
    const { amzDate, dateStamp } = formatAmzDate(nowIso);
    const credentialScope = `${dateStamp}/${this.region}/${S3_SERVICE}/aws4_request`;
    const canonicalUri = this.canonicalObjectUri(params.key);
    const { canonicalHeaders, signedHeaders } = canonicalizeHeaders({
      host: this.host,
      ...params.signedHeaderMap,
    });

    const queryPairs: Array<readonly [string, string]> = [
      ...(params.extraQuery ?? []),
      ["X-Amz-Algorithm", "AWS4-HMAC-SHA256"],
      ["X-Amz-Credential", `${this.accessKeyId}/${credentialScope}`],
      ["X-Amz-Date", amzDate],
      ["X-Amz-Expires", String(expires)],
      ["X-Amz-SignedHeaders", signedHeaders],
    ];
    const canonicalQuery = canonicalizeQuery(queryPairs);
    const canonicalRequest = [
      params.method,
      canonicalUri,
      canonicalQuery,
      canonicalHeaders,
      signedHeaders,
      UNSIGNED_PAYLOAD,
    ].join("\n");

    const stringToSign = [
      "AWS4-HMAC-SHA256",
      amzDate,
      credentialScope,
      await sha256Hex(canonicalRequest),
    ].join("\n");

    const signingKey = await deriveSigningKey(
      this.secretAccessKey,
      dateStamp,
      this.region,
      S3_SERVICE,
    );
    const signature = toHex(await hmacSha256(signingKey, stringToSign));

    return {
      url: `${this.origin}${canonicalUri}?${canonicalQuery}&X-Amz-Signature=${signature}`,
      expiresAt,
    };
  }

  private async signedFetch(params: {
    method: "HEAD" | "GET" | "PUT" | "DELETE";
    key?: string;
    query?: readonly (readonly [string, string])[];
    headers?: Readonly<Record<string, string>>;
    timeoutMs?: number;
  }): Promise<Response> {
    const nowIso = this.clock.nowIso();
    const { amzDate, dateStamp } = formatAmzDate(nowIso);
    const credentialScope = `${dateStamp}/${this.region}/${S3_SERVICE}/aws4_request`;
    const canonicalUri = this.canonicalObjectUri(params.key);
    const canonicalQuery = params.query && params.query.length > 0 ? canonicalizeQuery(params.query) : "";

    const headersToSign: Record<string, string> = {
      host: this.host,
      "x-amz-content-sha256": EMPTY_PAYLOAD_SHA256,
      "x-amz-date": amzDate,
      ...(params.headers ?? {}),
    };

    const { canonicalHeaders, signedHeaders } = canonicalizeHeaders(headersToSign);
    const canonicalRequest = [
      params.method,
      canonicalUri,
      canonicalQuery,
      canonicalHeaders,
      signedHeaders,
      EMPTY_PAYLOAD_SHA256,
    ].join("\n");

    const stringToSign = [
      "AWS4-HMAC-SHA256",
      amzDate,
      credentialScope,
      await sha256Hex(canonicalRequest),
    ].join("\n");

    const signingKey = await deriveSigningKey(
      this.secretAccessKey,
      dateStamp,
      this.region,
      S3_SERVICE,
    );
    const signature = toHex(await hmacSha256(signingKey, stringToSign));

    const requestHeaders = new Headers();
    for (const [k, v] of Object.entries(headersToSign)) {
      if (k.toLowerCase() === "host") continue;
      requestHeaders.set(k, v);
    }
    requestHeaders.set(
      "Authorization",
      `AWS4-HMAC-SHA256 Credential=${this.accessKeyId}/${credentialScope}, SignedHeaders=${signedHeaders}, Signature=${signature}`,
    );

    const url = canonicalQuery
      ? `${this.origin}${canonicalUri}?${canonicalQuery}`
      : `${this.origin}${canonicalUri}`;

    const init: RequestInit = {
      method: params.method,
      headers: requestHeaders,
      redirect: "manual",
      signal: AbortSignal.timeout(params.timeoutMs ?? DEFAULT_TIMEOUT_MS),
    };

    let response: Response;
    try {
      response = this.fetchOverride ? await this.fetchOverride(url, init) : await fetch(url, init);
    } catch (error) {
      if (isTimeoutError(error)) {
        throw new ObjectStorageError("timeout", `R2 ${params.method} request timed out`, 504, {
          cause: error,
        });
      }
      throw new ObjectStorageError("storage_error", `R2 ${params.method} network error`, 502, {
        cause: error,
      });
    }

    if (response.status >= 300 && response.status < 400) {
      throw new ObjectStorageError(
        "unexpected_redirect",
        `R2 ${params.method} returned unexpected redirect (${response.status})`,
        response.status,
      );
    }

    return response;
  }

  async presignPut(params: PresignPutParams): Promise<PresignedPutResult> {
    if (!Number.isSafeInteger(params.contentLength) || params.contentLength <= 0) {
      throw new ObjectStorageError("invalid_config", "contentLength must be a positive safe integer");
    }
    if (!params.contentType.trim()) {
      throw new ObjectStorageError("invalid_config", "contentType is required");
    }

    const ifNoneMatch = params.ifNoneMatch ?? "*";
    const headers: Record<string, string> = {
      "Content-Length": String(params.contentLength),
      "Content-Type": params.contentType,
      "If-None-Match": ifNoneMatch,
    };

    const { url, expiresAt } = await this.signQueryUrl({
      method: "PUT",
      key: params.key,
      expiresInSeconds: params.expiresInSeconds,
      signedHeaderMap: {
        "content-length": String(params.contentLength),
        "content-type": params.contentType,
        "if-none-match": ifNoneMatch,
      },
    });

    return {
      url,
      method: "PUT",
      headers,
      expiresAt,
    };
  }

  async presignGet(params: PresignGetParams): Promise<PresignedGetResult> {
    const disposition = params.disposition ?? "attachment";
    const extraQuery: Array<readonly [string, string]> = [
      ["response-cache-control", "private, no-store"],
      ["response-content-disposition", buildContentDisposition(disposition, params.filename)],
    ];
    if (params.contentType) {
      extraQuery.push(["response-content-type", params.contentType]);
    }

    const { url, expiresAt } = await this.signQueryUrl({
      method: "GET",
      key: params.key,
      expiresInSeconds: params.expiresInSeconds,
      signedHeaderMap: {},
      extraQuery,
    });

    return {
      url,
      method: "GET",
      expiresAt,
    };
  }

  async headObject(key: string): Promise<HeadObjectResult | null> {
    const response = await this.signedFetch({
      method: "HEAD",
      key,
    });

    if (response.status === 404) {
      return null;
    }
    if (!response.ok) {
      throw new ObjectStorageError(
        "storage_error",
        `R2 HEAD failed with status ${response.status}`,
        response.status,
      );
    }

    const rawLength = response.headers.get("Content-Length");
    const sizeBytes = rawLength !== null && /^\d+$/.test(rawLength) ? Number(rawLength) : -1;
    if (!Number.isSafeInteger(sizeBytes) || sizeBytes < 0) {
      throw new ObjectStorageError("storage_error", "R2 HEAD missing valid Content-Length", 502);
    }

    const etag = response.headers.get("ETag")?.trim() ?? "";
    if (!etag) {
      throw new ObjectStorageError("storage_error", "R2 HEAD missing ETag", 502);
    }

    return {
      key,
      sizeBytes,
      etag,
      contentType: response.headers.get("Content-Type"),
    };
  }

  async getObjectRange(key: string, start: number, end: number): Promise<Uint8Array | null> {
    if (!Number.isSafeInteger(start) || !Number.isSafeInteger(end) || start < 0 || end < start) {
      throw new ObjectStorageError("invalid_config", "Invalid byte range");
    }

    const response = await this.signedFetch({
      method: "GET",
      key,
      headers: {
        range: `bytes=${start}-${end}`,
      },
    });

    if (response.status === 404) {
      return null;
    }
    if (response.status === 416) {
      return new Uint8Array(0);
    }
    if (response.status !== 206 && response.status !== 200) {
      throw new ObjectStorageError(
        "storage_error",
        `R2 range GET failed with status ${response.status}`,
        response.status,
      );
    }

    const data = new Uint8Array(await response.arrayBuffer());
    const expectedMax = end - start + 1;
    if (response.status === 200 && (start > 0 || data.byteLength > expectedMax)) {
      return data.slice(start, end + 1);
    }
    return data;
  }

  async copyObjectIfMatch(params: CopyObjectIfMatchParams): Promise<CopyObjectResult> {
    const sourceKey = validateObjectKey(params.sourceKey);
    const destinationKey = validateObjectKey(params.destinationKey);
    if (!params.ifMatchEtag.trim()) {
      throw new ObjectStorageError("invalid_config", "ifMatchEtag is required for conditional copy");
    }

    const copySource = `/${awsUriEncode(this.bucketName, true)}/${awsUriEncode(sourceKey, false)}`;
    const headers: Record<string, string> = {
      "x-amz-copy-source": copySource,
      "x-amz-copy-source-if-match": params.ifMatchEtag.trim(),
    };
    if (params.contentType) {
      headers["content-type"] = params.contentType;
      headers["x-amz-metadata-directive"] = "REPLACE";
    }

    const response = await this.signedFetch({
      method: "PUT",
      key: destinationKey,
      headers,
      timeoutMs: params.timeoutMs ?? DEFAULT_TIMEOUT_MS,
    });

    if (response.status === 412) {
      throw new ObjectStorageError(
        "precondition_failed",
        "Source object ETag changed before CopyObject completed",
        412,
      );
    }
    if (response.status === 404) {
      throw new ObjectStorageError("not_found", "Source object not found during CopyObject", 404);
    }
    if (!response.ok) {
      throw new ObjectStorageError(
        "storage_error",
        `R2 CopyObject failed with status ${response.status}`,
        response.status,
      );
    }

    const xml = await response.text();
    if (/<Error[\s>]/.test(xml) && !/<CopyObjectResult[\s>]/.test(xml)) {
      throw new ObjectStorageError("storage_error", "R2 CopyObject returned XML error payload", 502);
    }

    const etagMatch = /<ETag>([\s\S]*?)<\/ETag>/.exec(xml);
    return {
      etag: etagMatch?.[1] ? decodeXmlEntities(etagMatch[1].trim()) : null,
    };
  }

  async deleteObject(key: string): Promise<void> {
    const response = await this.signedFetch({
      method: "DELETE",
      key,
    });

    if (response.status === 204 || response.status === 200 || response.status === 404) {
      return;
    }
    throw new ObjectStorageError(
      "storage_error",
      `R2 DELETE failed with status ${response.status}`,
      response.status,
    );
  }

  async listKeysByPrefix(prefix: string, options: ListKeysOptions = {}): Promise<ListKeysResult> {
    const query: Array<readonly [string, string]> = [
      ["list-type", "2"],
      ["prefix", prefix],
    ];
    if (options.continuationToken) {
      query.push(["continuation-token", options.continuationToken]);
    }
    if (options.maxKeys !== undefined) {
      const maxKeys = Math.trunc(options.maxKeys);
      if (!Number.isSafeInteger(maxKeys) || maxKeys < 1 || maxKeys > 1000) {
        throw new ObjectStorageError("invalid_config", "maxKeys must be an integer between 1 and 1000");
      }
      query.push(["max-keys", String(maxKeys)]);
    }

    const response = await this.signedFetch({
      method: "GET",
      query,
    });

    if (!response.ok) {
      throw new ObjectStorageError(
        "storage_error",
        `R2 ListObjectsV2 failed with status ${response.status}`,
        response.status,
      );
    }

    const xml = await response.text();
    const keys: string[] = [];
    const contentsRe = /<Contents>([\s\S]*?)<\/Contents>/g;
    let match: RegExpExecArray | null;
    while ((match = contentsRe.exec(xml)) !== null) {
      const keyMatch = /<Key>([\s\S]*?)<\/Key>/.exec(match[1] ?? "");
      if (keyMatch?.[1] !== undefined) {
        keys.push(decodeXmlEntities(keyMatch[1]));
      }
    }

    const truncatedMatch = /<IsTruncated>(true|false)<\/IsTruncated>/i.exec(xml);
    const isTruncated = truncatedMatch?.[1]?.toLowerCase() === "true";
    const nextTokenMatch = /<NextContinuationToken>([\s\S]*?)<\/NextContinuationToken>/.exec(xml);
    const nextContinuationToken =
      isTruncated && nextTokenMatch?.[1] ? decodeXmlEntities(nextTokenMatch[1].trim()) : null;

    return {
      keys,
      isTruncated,
      nextContinuationToken,
    };
  }
}

export function resolveR2ConfigFromEnv(env: LedgerEnv): R2Config | null {
  const endpoint =
    env.R2_S3_ENDPOINT?.trim() ||
    (env.R2_ACCOUNT_ID?.trim()
      ? `https://${env.R2_ACCOUNT_ID.trim()}.r2.cloudflarestorage.com`
      : "");
  const bucketName = env.R2_BUCKET_NAME?.trim() ?? "";
  const accessKeyId = env.R2_ACCESS_KEY_ID?.trim() ?? "";
  const secretAccessKey = env.R2_SECRET_ACCESS_KEY?.trim() ?? "";

  if (!endpoint || !bucketName || !accessKeyId || !secretAccessKey) {
    return null;
  }

  return {
    endpoint,
    bucketName,
    accessKeyId,
    secretAccessKey,
    ...(env.R2_REGION?.trim() ? { region: env.R2_REGION.trim() } : {}),
  };
}

export function resolveR2OriginFromEnv(env: LedgerEnv): string | null {
  const endpoint =
    env.R2_S3_ENDPOINT?.trim() ||
    (env.R2_ACCOUNT_ID?.trim()
      ? `https://${env.R2_ACCOUNT_ID.trim()}.r2.cloudflarestorage.com`
      : "");
  if (!endpoint) return null;
  try {
    const parsed = new URL(endpoint);
    if (parsed.protocol !== "https:" && parsed.protocol !== "http:") return null;
    return parsed.origin;
  } catch {
    return null;
  }
}

export function tryCreateR2ObjectStorageFromEnv(
  env: LedgerEnv,
  clock: ClockPort,
): R2ObjectStorageAdapter | null {
  const config = resolveR2ConfigFromEnv(env);
  if (!config) return null;
  return new R2ObjectStorageAdapter(config, clock);
}
