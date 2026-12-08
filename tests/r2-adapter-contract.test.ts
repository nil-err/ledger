import { describe, expect, it } from "vitest";
import { FakeClock, SystemClock } from "../src/platform/clock";
import {
  awsUriEncode,
  buildContentDisposition,
  ObjectStorageError,
  R2ObjectStorageAdapter,
  resolveR2ConfigFromEnv,
  type R2Config,
} from "../src/platform/object-storage";

const DEMO_CONFIG: R2Config = {
  endpoint: "https://00000000000000000000000000000000.r2.cloudflarestorage.com",
  bucketName: "ledger-attachments-example",
  accessKeyId: "AKIAEXAMPLE000000000",
  secretAccessKey: "example-secret-access-key-not-real-00000000",
  region: "auto",
};

const EMPTY_SHA256 = "e3b0c44298fc1c149afbf4c8996fb92427ae41e4649b934ca495991b7852b855";

const encoder = new TextEncoder();

function toHex(bytes: Uint8Array): string {
  return Array.from(bytes, (b) => b.toString(16).padStart(2, "0")).join("");
}

async function independentSha256Hex(text: string): Promise<string> {
  const digest = await crypto.subtle.digest("SHA-256", encoder.encode(text));
  return toHex(new Uint8Array(digest));
}

async function independentHmac(key: string | Uint8Array, text: string): Promise<Uint8Array> {
  const raw = typeof key === "string" ? encoder.encode(key) : key;
  const copy = new Uint8Array(raw.byteLength);
  copy.set(raw);
  const cryptoKey = await crypto.subtle.importKey(
    "raw",
    copy,
    { name: "HMAC", hash: "SHA-256" },
    false,
    ["sign"],
  );
  return new Uint8Array(await crypto.subtle.sign("HMAC", cryptoKey, encoder.encode(text)));
}

async function independentSigV4(params: {
  secretAccessKey: string;
  amzDate: string;
  region: string;
  service: string;
  method: string;
  canonicalUri: string;
  canonicalQuery: string;
  canonicalHeaders: string;
  signedHeaders: string;
  payloadHash: string;
}): Promise<string> {
  const dateStamp = params.amzDate.slice(0, 8);
  const scope = `${dateStamp}/${params.region}/${params.service}/aws4_request`;
  const canonicalRequest = [
    params.method,
    params.canonicalUri,
    params.canonicalQuery,
    params.canonicalHeaders,
    params.signedHeaders,
    params.payloadHash,
  ].join("\n");
  const stringToSign = [
    "AWS4-HMAC-SHA256",
    params.amzDate,
    scope,
    await independentSha256Hex(canonicalRequest),
  ].join("\n");
  const kDate = await independentHmac(`AWS4${params.secretAccessKey}`, dateStamp);
  const kRegion = await independentHmac(kDate, params.region);
  const kService = await independentHmac(kRegion, params.service);
  const kSigning = await independentHmac(kService, "aws4_request");
  return toHex(await independentHmac(kSigning, stringToSign));
}

describe("R2 SigV4 ObjectStorageAdapter contract (offline deterministic + workerd Request compatibility)", () => {
  it("generates RFC-compliant SigV4 presigned PUT binding key, Content-Length, Content-Type, and If-None-Match: *", async () => {
    const clock = new FakeClock("2026-06-15T16:30:00.000Z");
    const adapter = new R2ObjectStorageAdapter(DEMO_CONFIG, clock);
    const key = "spaces/sp_demo_01/staging/file_demo_01";

    const result = await adapter.presignPut({
      key,
      contentLength: 12_345,
      contentType: "image/jpeg",
      expiresInSeconds: 300,
      ifNoneMatch: "*",
    });

    expect(result.method).toBe("PUT");
    expect(result.expiresAt).toBe("2026-06-15T16:35:00.000Z");
    expect(result.headers).toEqual({
      "Content-Length": "12345",
      "Content-Type": "image/jpeg",
      "If-None-Match": "*",
    });

    const parsed = new URL(result.url);
    expect(parsed.origin).toBe(DEMO_CONFIG.endpoint);
    expect(parsed.pathname).toBe(`/${DEMO_CONFIG.bucketName}/${key}`);
    expect(parsed.searchParams.get("X-Amz-Algorithm")).toBe("AWS4-HMAC-SHA256");
    expect(parsed.searchParams.get("X-Amz-Credential")).toBe(
      `${DEMO_CONFIG.accessKeyId}/20260615/auto/s3/aws4_request`,
    );
    expect(parsed.searchParams.get("X-Amz-Date")).toBe("20260615T163000Z");
    expect(parsed.searchParams.get("X-Amz-Expires")).toBe("300");
    expect(parsed.searchParams.get("X-Amz-SignedHeaders")).toBe(
      "content-length;content-type;host;if-none-match",
    );

    const signature = parsed.searchParams.get("X-Amz-Signature");
    expect(signature).toMatch(/^[0-9a-f]{64}$/);

    // Independently recompute the SigV4 query signature to prove cryptographic exactness
    const queryWithoutSig = parsed.search.slice(1).replace(/&X-Amz-Signature=[0-9a-f]+$/, "");
    const expectedSig = await independentSigV4({
      secretAccessKey: DEMO_CONFIG.secretAccessKey,
      amzDate: "20260615T163000Z",
      region: "auto",
      service: "s3",
      method: "PUT",
      canonicalUri: parsed.pathname,
      canonicalQuery: queryWithoutSig,
      canonicalHeaders:
        "content-length:12345\n" +
        "content-type:image/jpeg\n" +
        `host:${parsed.host}\n` +
        "if-none-match:*\n",
      signedHeaders: "content-length;content-type;host;if-none-match",
      payloadHash: "UNSIGNED-PAYLOAD",
    });
    expect(signature).toBe(expectedSig);

    // Prove workerd Request compatibility with manual redirect mode
    const req = new Request(result.url, {
      method: result.method,
      headers: result.headers,
      redirect: "manual",
    });
    expect(req.method).toBe("PUT");
    expect(req.headers.get("If-None-Match")).toBe("*");
    expect(req.headers.get("Content-Length")).toBe("12345");
  });

  it("generates SigV4 presigned GET signing private no-store cache control and safe Content-Disposition", async () => {
    const clock = new FakeClock("2026-06-15T16:30:00.000Z");
    const adapter = new R2ObjectStorageAdapter(DEMO_CONFIG, clock);
    const key = "spaces/sp_demo_01/final/file_demo_01";

    const result = await adapter.presignGet({
      key,
      expiresInSeconds: 120,
      filename: '发票"2026"\r\n.pdf',
      contentType: "application/pdf",
      disposition: "attachment",
    });

    expect(result.method).toBe("GET");
    expect(result.expiresAt).toBe("2026-06-15T16:32:00.000Z");

    const parsed = new URL(result.url);
    expect(parsed.pathname).toBe(`/${DEMO_CONFIG.bucketName}/${key}`);
    expect(parsed.searchParams.get("X-Amz-Expires")).toBe("120");
    expect(parsed.searchParams.get("X-Amz-SignedHeaders")).toBe("host");
    expect(parsed.searchParams.get("response-cache-control")).toBe("private, no-store");
    expect(parsed.searchParams.get("response-content-type")).toBe("application/pdf");

    const disposition = parsed.searchParams.get("response-content-disposition")!;
    expect(disposition).toBe(buildContentDisposition("attachment", '发票"2026"\r\n.pdf'));
    expect(disposition).not.toContain("\r");
    expect(disposition).not.toContain("\n");
    expect(disposition).toContain("attachment;");
    expect(disposition).toContain("filename*=UTF-8''");

    const queryWithoutSig = parsed.search.slice(1).replace(/&X-Amz-Signature=[0-9a-f]+$/, "");
    const expectedSig = await independentSigV4({
      secretAccessKey: DEMO_CONFIG.secretAccessKey,
      amzDate: "20260615T163000Z",
      region: "auto",
      service: "s3",
      method: "GET",
      canonicalUri: parsed.pathname,
      canonicalQuery: queryWithoutSig,
      canonicalHeaders: `host:${parsed.host}\n`,
      signedHeaders: "host",
      payloadHash: "UNSIGNED-PAYLOAD",
    });
    expect(parsed.searchParams.get("X-Amz-Signature")).toBe(expectedSig);
  });

  it("constructs workerd-compatible signed HEAD, Range GET, CopyObjectIfMatch, DELETE, and ListObjectsV2 requests with redirect: manual", async () => {
    const clock = new FakeClock("2026-06-15T16:30:00.000Z");
    const captured: Array<{ url: string; init: RequestInit; headers: Headers }> = [];

    const mockFetch: typeof fetch = async (input, init) => {
      const url = typeof input === "string" ? input : input instanceof URL ? input.toString() : input.url;
      // Verify workerd accepts the exact RequestInit (in particular redirect: "manual" never throws!)
      const built = new Request(url, init);
      captured.push({ url, init: init ?? {}, headers: new Headers(built.headers) });

      if (built.method === "HEAD") {
        return new Response(null, {
          status: 200,
          headers: {
            "Content-Length": "4096",
            ETag: '"etag-abc123"',
            "Content-Type": "image/png",
          },
        });
      }
      if (built.method === "GET" && built.headers.get("Range") === "bytes=0-4095") {
        return new Response(new Uint8Array([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]), {
          status: 206,
        });
      }
      if (built.method === "PUT" && built.headers.get("x-amz-copy-source")) {
        return new Response(
          '<?xml version="1.0" encoding="UTF-8"?><CopyObjectResult><ETag>&quot;etag-abc123&quot;</ETag></CopyObjectResult>',
          { status: 200, headers: { "Content-Type": "application/xml" } },
        );
      }
      if (built.method === "DELETE") {
        return new Response(null, { status: 404 });
      }
      if (built.method === "GET" && new URL(url).searchParams.get("list-type") === "2") {
        return new Response(
          `<?xml version="1.0" encoding="UTF-8"?>
          <ListBucketResult>
            <IsTruncated>true</IsTruncated>
            <NextContinuationToken>tok&amp;next=2</NextContinuationToken>
            <Contents><Key>spaces/sp_1/final/a.jpg</Key></Contents>
            <Contents><Key>spaces/sp_1/staging/b&amp;c.png</Key></Contents>
          </ListBucketResult>`,
          { status: 200, headers: { "Content-Type": "application/xml" } },
        );
      }
      return new Response(null, { status: 500 });
    };

    const adapter = new R2ObjectStorageAdapter(DEMO_CONFIG, clock, mockFetch);

    // 1. HEAD
    const head = await adapter.headObject("spaces/sp_1/staging/f_1");
    expect(head).toEqual({
      key: "spaces/sp_1/staging/f_1",
      sizeBytes: 4096,
      etag: '"etag-abc123"',
      contentType: "image/png",
    });

    // 2. Range GET
    const range = await adapter.getObjectRange("spaces/sp_1/staging/f_1", 0, 4095);
    expect(Array.from(range!)).toEqual([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]);

    // 3. CopyObject with x-amz-copy-source-if-match
    const copy = await adapter.copyObjectIfMatch({
      sourceKey: "spaces/sp_1/staging/f_1",
      destinationKey: "spaces/sp_1/final/f_1",
      ifMatchEtag: '"etag-abc123"',
      contentType: "image/png",
      timeoutMs: 15_000,
    });
    expect(copy).toEqual({ etag: '"etag-abc123"' });

    const copyCall = captured[2]!;
    expect(copyCall.init.redirect).toBe("manual");
    expect(copyCall.headers.get("x-amz-copy-source")).toBe(
      "/ledger-attachments-example/spaces/sp_1/staging/f_1",
    );
    expect(copyCall.headers.get("x-amz-copy-source-if-match")).toBe('"etag-abc123"');
    expect(copyCall.headers.get("x-amz-metadata-directive")).toBe("REPLACE");
    expect(copyCall.headers.get("content-type")).toBe("image/png");
    expect(copyCall.headers.get("x-amz-content-sha256")).toBe(EMPTY_SHA256);

    // Verify CopyObject Authorization signature independently
    const copyUrl = new URL(copyCall.url);
    const expectedCopySig = await independentSigV4({
      secretAccessKey: DEMO_CONFIG.secretAccessKey,
      amzDate: "20260615T163000Z",
      region: "auto",
      service: "s3",
      method: "PUT",
      canonicalUri: copyUrl.pathname,
      canonicalQuery: "",
      canonicalHeaders:
        "content-type:image/png\n" +
        `host:${copyUrl.host}\n` +
        `x-amz-content-sha256:${EMPTY_SHA256}\n` +
        "x-amz-copy-source:/ledger-attachments-example/spaces/sp_1/staging/f_1\n" +
        'x-amz-copy-source-if-match:"etag-abc123"\n' +
        "x-amz-date:20260615T163000Z\n" +
        "x-amz-metadata-directive:REPLACE\n",
      signedHeaders:
        "content-type;host;x-amz-content-sha256;x-amz-copy-source;x-amz-copy-source-if-match;x-amz-date;x-amz-metadata-directive",
      payloadHash: EMPTY_SHA256,
    });
    expect(copyCall.headers.get("Authorization")).toBe(
      `AWS4-HMAC-SHA256 Credential=${DEMO_CONFIG.accessKeyId}/20260615/auto/s3/aws4_request, SignedHeaders=content-type;host;x-amz-content-sha256;x-amz-copy-source;x-amz-copy-source-if-match;x-amz-date;x-amz-metadata-directive, Signature=${expectedCopySig}`,
    );

    // 4. DELETE (404 treated as idempotent success)
    await expect(adapter.deleteObject("spaces/sp_1/staging/f_1")).resolves.toBeUndefined();

    // 5. ListObjectsV2 XML parsing + entity unescaping
    const listed = await adapter.listKeysByPrefix("spaces/sp_1/", { maxKeys: 2 });
    expect(listed).toEqual({
      keys: ["spaces/sp_1/final/a.jpg", "spaces/sp_1/staging/b&c.png"],
      isTruncated: true,
      nextContinuationToken: "tok&next=2",
    });

    // Every single request MUST use redirect: "manual" (never redirect: "error" in workerd)
    for (const call of captured) {
      expect(call.init.redirect).toBe("manual");
      expect(call.headers.get("Authorization")).toMatch(/^AWS4-HMAC-SHA256 Credential=/);
      expect(call.headers.get("x-amz-date")).toBe("20260615T163000Z");
    }
  });

  it("maps 412 precondition failure, 3xx redirects, XML 200 errors, and timeouts into typed ObjectStorageError", async () => {
    const clock = new FakeClock("2026-06-15T16:30:00.000Z");

    const preconditionAdapter = new R2ObjectStorageAdapter(
      DEMO_CONFIG,
      clock,
      async () => new Response(null, { status: 412 }),
    );
    await expect(
      preconditionAdapter.copyObjectIfMatch({
        sourceKey: "spaces/s/staging/f",
        destinationKey: "spaces/s/final/f",
        ifMatchEtag: '"stale"',
      }),
    ).rejects.toMatchObject({ code: "precondition_failed", status: 412 });

    const redirectAdapter = new R2ObjectStorageAdapter(
      DEMO_CONFIG,
      clock,
      async () => new Response(null, { status: 302, headers: { Location: "https://evil.example.com" } }),
    );
    await expect(redirectAdapter.headObject("spaces/s/staging/f")).rejects.toMatchObject({
      code: "unexpected_redirect",
      status: 302,
    });

    const xmlErrorAdapter = new R2ObjectStorageAdapter(
      DEMO_CONFIG,
      clock,
      async () => new Response("<Error><Code>InternalError</Code></Error>", { status: 200 }),
    );
    await expect(
      xmlErrorAdapter.copyObjectIfMatch({
        sourceKey: "spaces/s/staging/f",
        destinationKey: "spaces/s/final/f",
        ifMatchEtag: '"etag"',
      }),
    ).rejects.toBeInstanceOf(ObjectStorageError);

    const timeoutAdapter = new R2ObjectStorageAdapter(DEMO_CONFIG, clock, async () => {
      throw new DOMException("Timed out", "TimeoutError");
    });
    await expect(
      timeoutAdapter.copyObjectIfMatch({
        sourceKey: "spaces/s/staging/f",
        destinationKey: "spaces/s/final/f",
        ifMatchEtag: '"etag"',
      }),
    ).rejects.toMatchObject({ code: "timeout", status: 504 });

    expect(awsUriEncode("a/b c!()*", true)).toBe("a%2Fb%20c%21%28%29%2A");
    expect(awsUriEncode("a/b c", false)).toBe("a/b%20c");

    // Env config derivation supports explicit endpoint or R2_ACCOUNT_ID fallback
    expect(
      resolveR2ConfigFromEnv({
        DB: {} as D1Database,
        R2_ACCOUNT_ID: "00000000000000000000000000000000",
        R2_BUCKET_NAME: "ledger-attachments-example",
        R2_ACCESS_KEY_ID: "demo-key",
        R2_SECRET_ACCESS_KEY: "demo-secret",
      }),
    ).toEqual({
      endpoint: "https://00000000000000000000000000000000.r2.cloudflarestorage.com",
      bucketName: "ledger-attachments-example",
      accessKeyId: "demo-key",
      secretAccessKey: "demo-secret",
    });
  });
});

// Optional live Cloudflare R2 contract verification: runs ONLY when test credentials are supplied
// via process environment at runtime (never committed to this public repository).
const runtimeEnv =
  typeof globalThis.process !== "undefined" && globalThis.process?.env
    ? globalThis.process.env
    : {};
const liveEndpoint = runtimeEnv.R2_CONTRACT_TEST_ENDPOINT?.trim();
const liveBucket = runtimeEnv.R2_CONTRACT_TEST_BUCKET?.trim();
const liveAccessKey = runtimeEnv.R2_CONTRACT_TEST_ACCESS_KEY_ID?.trim();
const liveSecretKey = runtimeEnv.R2_CONTRACT_TEST_SECRET_ACCESS_KEY?.trim();
const liveCorsOrigin = runtimeEnv.R2_CONTRACT_TEST_CORS_ORIGIN?.trim();
const hasLiveR2 = Boolean(liveEndpoint && liveBucket && liveAccessKey && liveSecretKey);

describe.runIf(hasLiveR2)("Live Cloudflare R2 adapter contract (env-provided credentials)", () => {
  it("verifies real R2 SigV4 PUT Content-Length, If-None-Match: *, CopySourceIfMatch, GET, and optional CORS", async () => {
    const adapter = new R2ObjectStorageAdapter(
      {
        endpoint: liveEndpoint!,
        bucketName: liveBucket!,
        accessKeyId: liveAccessKey!,
        secretAccessKey: liveSecretKey!,
      },
      new SystemClock(),
    );

    const runId = crypto.randomUUID();
    const stagingKey = `contract-test/${runId}/staging.png`;
    const finalKey = `contract-test/${runId}/final.png`;
    const payload = new Uint8Array([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a, 1, 2, 3, 4]);

    try {
      const presignedPut = await adapter.presignPut({
        key: stagingKey,
        contentLength: payload.byteLength,
        contentType: "image/png",
        expiresInSeconds: 300,
        ifNoneMatch: "*",
      });

      // 1. First PUT with exact Content-Length & If-None-Match: * succeeds
      const firstPut = await fetch(presignedPut.url, {
        method: "PUT",
        headers: presignedPut.headers,
        body: payload,
        redirect: "manual",
      });
      expect(firstPut.status).toBe(200);

      // 2. Second PUT to same key with If-None-Match: * must fail with 412 Precondition Failed
      const overwritePut = await fetch(presignedPut.url, {
        method: "PUT",
        headers: presignedPut.headers,
        body: payload,
        redirect: "manual",
      });
      expect(overwritePut.status).toBe(412);

      // 3. HEAD & Range GET
      const head = await adapter.headObject(stagingKey);
      expect(head).not.toBeNull();
      expect(head!.sizeBytes).toBe(payload.byteLength);
      const headerSlice = await adapter.getObjectRange(stagingKey, 0, 7);
      expect(Array.from(headerSlice!)).toEqual([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]);

      // 4. CopySourceIfMatch rejects stale ETag with 412 and succeeds with real ETag
      await expect(
        adapter.copyObjectIfMatch({
          sourceKey: stagingKey,
          destinationKey: finalKey,
          ifMatchEtag: '"00000000000000000000000000000000"',
        }),
      ).rejects.toMatchObject({ code: "precondition_failed", status: 412 });

      await adapter.copyObjectIfMatch({
        sourceKey: stagingKey,
        destinationKey: finalKey,
        ifMatchEtag: head!.etag,
        contentType: "image/png",
      });

      // 5. Presigned GET downloads exact bytes
      const presignedGet = await adapter.presignGet({
        key: finalKey,
        expiresInSeconds: 120,
        filename: "contract.png",
        contentType: "image/png",
      });
      const dl = await fetch(presignedGet.url, { method: "GET", redirect: "manual" });
      expect(dl.status).toBe(200);
      expect(dl.headers.get("Cache-Control")).toContain("no-store");
      expect(new Uint8Array(await dl.arrayBuffer())).toEqual(payload);

      // 6. Optional CORS preflight check when origin is supplied
      if (liveCorsOrigin) {
        const cors = await fetch(presignedPut.url, {
          method: "OPTIONS",
          headers: {
            Origin: liveCorsOrigin,
            "Access-Control-Request-Method": "PUT",
            "Access-Control-Request-Headers": "content-type,if-none-match",
          },
          redirect: "manual",
        });
        expect(cors.headers.get("Access-Control-Allow-Origin")).toBe(liveCorsOrigin);
      }

      // 7. List prefix sees both keys
      const listed = await adapter.listKeysByPrefix(`contract-test/${runId}/`);
      expect(listed.keys).toContain(stagingKey);
      expect(listed.keys).toContain(finalKey);
    } finally {
      await adapter.deleteObject(stagingKey).catch(() => {});
      await adapter.deleteObject(finalKey).catch(() => {});
    }
  });
});
