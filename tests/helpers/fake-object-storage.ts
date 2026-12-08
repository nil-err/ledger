import { normalizeUtcTimestamp, type ClockPort } from "../../src/platform/clock";
import {
  ObjectStorageError,
  type CopyObjectIfMatchParams,
  type CopyObjectResult,
  type HeadObjectResult,
  type ListKeysOptions,
  type ListKeysResult,
  type ObjectStoragePort,
  type PresignedGetResult,
  type PresignedPutResult,
  type PresignGetParams,
  type PresignPutParams,
} from "../../src/platform/object-storage";

export interface StoredObject {
  readonly bytes: Uint8Array;
  readonly contentType: string;
  readonly etag: string;
}

interface PresignedPutRecord {
  readonly key: string;
  readonly contentLength: number;
  readonly contentType: string;
  readonly ifNoneMatch: string;
  readonly expiresAtMs: number;
}

interface PresignedGetRecord {
  readonly key: string;
  readonly expiresAtMs: number;
  readonly disposition: "attachment" | "inline";
  readonly filename?: string;
  readonly contentType?: string;
}

const FAKE_R2_ORIGIN = "https://r2-fake.example.com";

async function computeEtag(bytes: Uint8Array): Promise<string> {
  const copy = new Uint8Array(bytes.byteLength);
  copy.set(bytes);
  const digest = await crypto.subtle.digest("SHA-256", copy);
  const arr = new Uint8Array(digest);
  let hex = "";
  for (let i = 0; i < 16; i += 1) {
    hex += arr[i]!.toString(16).padStart(2, "0");
  }
  return `"${hex}"`;
}

export class FakeObjectStorage implements ObjectStoragePort {
  private readonly objects = new Map<string, StoredObject>();
  private readonly putGrants = new Map<string, PresignedPutRecord>();
  private readonly getGrants = new Map<string, PresignedGetRecord>();
  readonly deletedKeys: string[] = [];

  onCopyObject?:
    | ((
        params: CopyObjectIfMatchParams,
        defaultCopy: () => Promise<CopyObjectResult>,
      ) => Promise<CopyObjectResult>)
    | undefined;

  onDeleteObject?:
    | ((key: string, defaultDelete: () => Promise<void>) => Promise<void>)
    | undefined;

  constructor(private readonly clock: ClockPort) {}

  has(key: string): boolean {
    return this.objects.has(key);
  }

  get(key: string): StoredObject | undefined {
    return this.objects.get(key);
  }

  keys(): string[] {
    return Array.from(this.objects.keys()).sort();
  }

  async putRawObject(
    key: string,
    bytes: Uint8Array,
    contentType = "application/octet-stream",
    explicitEtag?: string,
  ): Promise<StoredObject> {
    const copy = new Uint8Array(bytes.byteLength);
    copy.set(bytes);
    const etag = explicitEtag ?? (await computeEtag(copy));
    const stored: StoredObject = { bytes: copy, contentType, etag };
    this.objects.set(key, stored);
    return stored;
  }

  async executePresignedPut(
    url: string,
    headers: Readonly<Record<string, string>>,
    bytes: Uint8Array,
  ): Promise<{ status: number; etag?: string }> {
    const parsed = new URL(url);
    const grantId = parsed.searchParams.get("grant");
    const grant = grantId ? this.putGrants.get(grantId) : undefined;
    if (!grant || this.clock.nowMs() > grant.expiresAtMs) {
      return { status: 403 };
    }

    const normalizedHeaders = new Map<string, string>();
    for (const [k, v] of Object.entries(headers)) {
      normalizedHeaders.set(k.toLowerCase(), v);
    }

    if (normalizedHeaders.get("content-type") !== grant.contentType) {
      return { status: 403 };
    }
    const contentLengthHeader = normalizedHeaders.get("content-length");
    if (
      (contentLengthHeader !== undefined && Number(contentLengthHeader) !== grant.contentLength) ||
      bytes.byteLength !== grant.contentLength
    ) {
      return { status: 403 };
    }
    if (normalizedHeaders.get("if-none-match") !== grant.ifNoneMatch) {
      return { status: 403 };
    }
    if (grant.ifNoneMatch === "*" && this.objects.has(grant.key)) {
      return { status: 412 };
    }

    const stored = await this.putRawObject(grant.key, bytes, grant.contentType);
    return { status: 200, etag: stored.etag };
  }

  async executePresignedGet(url: string): Promise<{
    status: number;
    bytes?: Uint8Array;
    contentType?: string;
    cacheControl?: string;
  }> {
    const parsed = new URL(url);
    const grantId = parsed.searchParams.get("grant");
    const grant = grantId ? this.getGrants.get(grantId) : undefined;
    if (!grant || this.clock.nowMs() > grant.expiresAtMs) {
      return { status: 403 };
    }
    const obj = this.objects.get(grant.key);
    if (!obj) return { status: 404 };
    return {
      status: 200,
      bytes: obj.bytes,
      contentType: grant.contentType ?? obj.contentType,
      cacheControl: "private, no-store",
    };
  }

  async presignPut(params: PresignPutParams): Promise<PresignedPutResult> {
    const grantId = crypto.randomUUID();
    const expiresAtMs = this.clock.nowMs() + params.expiresInSeconds * 1000;
    const ifNoneMatch = params.ifNoneMatch ?? "*";
    this.putGrants.set(grantId, {
      key: params.key,
      contentLength: params.contentLength,
      contentType: params.contentType,
      ifNoneMatch,
      expiresAtMs,
    });
    return {
      url: `${FAKE_R2_ORIGIN}/ledger-attachments-example/${params.key}?grant=${grantId}&X-Amz-Expires=${params.expiresInSeconds}`,
      method: "PUT",
      headers: {
        "Content-Length": String(params.contentLength),
        "Content-Type": params.contentType,
        "If-None-Match": ifNoneMatch,
      },
      expiresAt: normalizeUtcTimestamp(expiresAtMs),
    };
  }

  async presignGet(params: PresignGetParams): Promise<PresignedGetResult> {
    const grantId = crypto.randomUUID();
    const expiresAtMs = this.clock.nowMs() + params.expiresInSeconds * 1000;
    this.getGrants.set(grantId, {
      key: params.key,
      expiresAtMs,
      disposition: params.disposition ?? "attachment",
      ...(params.filename !== undefined ? { filename: params.filename } : {}),
      ...(params.contentType !== undefined ? { contentType: params.contentType } : {}),
    });
    return {
      url: `${FAKE_R2_ORIGIN}/ledger-attachments-example/${params.key}?grant=${grantId}&X-Amz-Expires=${params.expiresInSeconds}`,
      method: "GET",
      expiresAt: normalizeUtcTimestamp(expiresAtMs),
    };
  }

  async headObject(key: string): Promise<HeadObjectResult | null> {
    const obj = this.objects.get(key);
    if (!obj) return null;
    return {
      key,
      sizeBytes: obj.bytes.byteLength,
      etag: obj.etag,
      contentType: obj.contentType,
    };
  }

  async getObjectRange(key: string, start: number, end: number): Promise<Uint8Array | null> {
    const obj = this.objects.get(key);
    if (!obj) return null;
    return obj.bytes.slice(start, end + 1);
  }

  async copyObjectIfMatch(params: CopyObjectIfMatchParams): Promise<CopyObjectResult> {
    const defaultCopy = async (): Promise<CopyObjectResult> => {
      const src = this.objects.get(params.sourceKey);
      if (!src) {
        throw new ObjectStorageError("not_found", "Source object not found", 404);
      }
      if (src.etag !== params.ifMatchEtag) {
        throw new ObjectStorageError("precondition_failed", "ETag mismatch", 412);
      }
      const copy = new Uint8Array(src.bytes.byteLength);
      copy.set(src.bytes);
      const stored: StoredObject = {
        bytes: copy,
        contentType: params.contentType ?? src.contentType,
        etag: src.etag,
      };
      this.objects.set(params.destinationKey, stored);
      return { etag: stored.etag };
    };

    if (this.onCopyObject) {
      return this.onCopyObject(params, defaultCopy);
    }
    return defaultCopy();
  }

  async deleteObject(key: string): Promise<void> {
    const defaultDelete = async (): Promise<void> => {
      this.deletedKeys.push(key);
      this.objects.delete(key);
    };
    if (this.onDeleteObject) {
      return this.onDeleteObject(key, defaultDelete);
    }
    return defaultDelete();
  }

  async listKeysByPrefix(prefix: string, options: ListKeysOptions = {}): Promise<ListKeysResult> {
    const matching = this.keys().filter((k) => k.startsWith(prefix));
    const maxKeys = options.maxKeys ?? 1000;
    const startIdx = options.continuationToken ? Number(options.continuationToken) : 0;
    const page = matching.slice(startIdx, startIdx + maxKeys);
    const nextIdx = startIdx + page.length;
    const isTruncated = nextIdx < matching.length;
    return {
      keys: page,
      isTruncated,
      nextContinuationToken: isTruncated ? String(nextIdx) : null,
    };
  }
}
