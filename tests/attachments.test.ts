import { reset } from "cloudflare:test";
import { afterEach, describe, expect, it } from "vitest";
import { hashToken, randomToken } from "../src/auth/crypto";
import { createWorkerHandler } from "../src/index";
import {
  MAX_ATTACHMENT_SIZE_BYTES,
  runFileGc,
  type ConfirmUploadResult,
  type CreateUploadTicketResult,
  type ListAttachmentsResult,
  type PresignedDownloadResponse,
  type PresignedUploadResponse,
  type RunFileGcResult,
} from "../src/ledger/attachments";
import type { PurchaseResult } from "../src/ledger/purchases";
import type { ReimbursementRecord } from "../src/ledger/reimbursements";
import { FakeClock } from "../src/platform/clock";
import { applyMigrations, isForeignKeysEnabled } from "../src/platform/d1";
import { ObjectStorageError } from "../src/platform/object-storage";
import { FakeExternalOAuth } from "./helpers/fake-external-oauth";
import { FakeObjectStorage } from "./helpers/fake-object-storage";
import { createTestSeam } from "./helpers/seam";

const ORIGIN = "https://ledger.example.com";
const RESOURCE = `${ORIGIN}/mcp`;
const REDIRECT = "http://127.0.0.1:43210/callback";
const BOOTSTRAP = "demo-t10-bootstrap-secret";
const JWT_SECRET = "demo-t10-jwt-signing-secret-value";

const JPEG_BYTES = new Uint8Array([0xff, 0xd8, 0xff, 0xe0, 0x00, 0x10, 0x4a, 0x46, 0x49, 0x46, 0x00, 0x01]);
const PNG_BYTES = new Uint8Array([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a, 0x00, 0x00, 0x00, 0x0d]);
const WEBP_BYTES = new Uint8Array([
  0x52, 0x49, 0x46, 0x46, 0x24, 0x00, 0x00, 0x00, 0x57, 0x45, 0x42, 0x50, 0x56, 0x50, 0x38, 0x20,
]);
const PDF_BYTES = new TextEncoder().encode("%PDF-1.7\n% synthetic invoice\n");
const HEIC_BYTES = new Uint8Array([
  0x00, 0x00, 0x00, 0x18, // box size 24
  0x66, 0x74, 0x79, 0x70, // ftyp
  0x68, 0x65, 0x69, 0x63, // heic
  0x00, 0x00, 0x00, 0x00,
  0x6d, 0x69, 0x66, 0x31, // mif1
  0x68, 0x65, 0x69, 0x63, // heic
]);
const HEIF_BYTES = new Uint8Array([
  0x00, 0x00, 0x00, 0x14, // box size 20
  0x66, 0x74, 0x79, 0x70, // ftyp
  0x6d, 0x69, 0x66, 0x31, // mif1
  0x00, 0x00, 0x00, 0x00,
  0x6d, 0x69, 0x66, 0x31, // mif1
]);
const SVG_BYTES = new TextEncoder().encode('<svg xmlns="http://www.w3.org/2000/svg"><script>alert(1)</script></svg>');
const HTML_BYTES = new TextEncoder().encode("<!DOCTYPE html><html><body><script>alert(1)</script></body></html>");

type Session = {
  cookie: string;
  csrf: string;
  userId: string;
  spaceId: string;
};

async function setup(options: {
  initialTime?: string;
  quotaOverride?: string;
} = {}) {
  const idp = new FakeExternalOAuth();
  const initialTime = options.initialTime ?? "2026-06-15T16:30:00.000Z";
  // Create a temporary seam clock proxy? No — construct seam first, or pass FakeObjectStorage bound to seam.clock!
  // Let's initialize storage with a clock that we share with createTestSeam via a minimal helper:
  const sharedClock = new FakeClock(initialTime);
  const storage = new FakeObjectStorage(sharedClock);

  const seam = await createTestSeam({
    upToPrefix: "0009",
    initialTime,
    externalOAuth: idp,
    objectStorage: storage,
    envOverrides: {
      PUBLIC_ORIGIN: ORIGIN,
      BOOTSTRAP_SECRET: BOOTSTRAP,
      JWT_SIGNING_SECRET: JWT_SECRET,
      ...(options.quotaOverride !== undefined
        ? { SPACE_STORAGE_QUOTA_BYTES: options.quotaOverride }
        : {}),
    },
  });

  // Keep storage clock synchronized whenever test advances seam.clock
  const origAdvanceMs = seam.clock.advanceByMs.bind(seam.clock);
  seam.clock.advanceByMs = (deltaMs: number) => {
    origAdvanceMs(deltaMs);
    sharedClock.set(seam.clock.nowMs());
  };
  const origSet = seam.clock.set.bind(seam.clock);
  seam.clock.set = (instant: Date | number | string) => {
    origSet(instant);
    sharedClock.set(seam.clock.nowMs());
  };

  function send(
    method: string,
    path: string,
    data?: object,
    session?: Session,
    extraHeaders: Record<string, string | null> = {},
  ) {
    const headers = new Headers();
    if (method !== "GET" && method !== "HEAD") {
      headers.set("Origin", ORIGIN);
      headers.set("Sec-Fetch-Site", "same-origin");
    }
    if (data !== undefined) {
      headers.set("Content-Type", "application/json");
    }
    if (session) {
      headers.set("Cookie", session.cookie);
      if (method !== "GET" && method !== "HEAD") {
        headers.set("X-CSRF-Token", session.csrf);
      }
    }
    for (const [k, v] of Object.entries(extraHeaders)) {
      if (v === null) headers.delete(k);
      else headers.set(k, v);
    }
    return seam.fetch(path, {
      method,
      headers,
      ...(data !== undefined ? { body: JSON.stringify(data) } : {}),
    });
  }

  const get = (path: string, session?: Session, extra: Record<string, string | null> = {}) =>
    send("GET", path, undefined, session, extra);
  const post = (path: string, data?: object, session?: Session, extra: Record<string, string | null> = {}) =>
    send("POST", path, data, session, extra);
  const del = (path: string, session?: Session, extra: Record<string, string | null> = {}) =>
    send("DELETE", path, undefined, session, extra);

  async function login(subject: string, invite?: string, forceLogin = false): Promise<Session> {
    const start = await post(invite || forceLogin ? "/api/auth/login" : "/api/auth/bootstrap", {
      provider: "github",
      ...(invite ? { invite_code: invite } : forceLogin ? {} : { secret: BOOTSTRAP }),
    });
    expect(start.status, await start.clone().text()).toBe(200);
    const { authorization_url } = await start.json<{ authorization_url: string }>();
    const callback = await seam.fetch(idp.authorize(authorization_url, subject).toString(), {
      headers: { Cookie: start.headers.get("Set-Cookie")!.split(";")[0]! },
    });
    expect(callback.status, await callback.clone().text()).toBe(303);
    const cookie = callback.headers
      .getSetCookie()
      .find((value) => value.includes("ledger_session="))!
      .split(";")[0]!;
    const me = await get("/api/web/me", { cookie, csrf: "", userId: "", spaceId: "" });
    const info = await me.json<{
      user: { id: string };
      csrf_token: string;
      spaces: Array<{ id: string; kind: string }>;
    }>();
    return {
      cookie,
      csrf: info.csrf_token,
      userId: info.user.id,
      spaceId: info.spaces.find((space) => space.kind === "personal")!.id,
    };
  }

  async function createPat(session: Session, scopes: string[] = ["ledger:read", "ledger:write"]): Promise<string> {
    const res = await post("/api/tokens", { name: "demo-t10-pat", scopes }, session);
    expect(res.status, await res.clone().text()).toBe(201);
    return (await res.json<{ token: string }>()).token;
  }

  async function issueOAuthJwt(session: Session, scope: string): Promise<string> {
    const regRes = await seam.fetch("/oauth/register", {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({
        client_name: "demo-t10-mcp-client",
        redirect_uris: [REDIRECT],
      }),
    });
    expect(regRes.status, await regRes.clone().text()).toBe(201);
    const { client_id } = await regRes.json<{ client_id: string }>();

    const verifier = randomToken();
    const params = new URLSearchParams({
      client_id,
      redirect_uri: REDIRECT,
      resource: RESOURCE,
      response_type: "code",
      code_challenge: await hashToken(verifier),
      code_challenge_method: "S256",
      scope,
    });
    const approveRes = await seam.fetch(`/oauth/authorize?${params.toString()}`, {
      method: "POST",
      headers: {
        Origin: ORIGIN,
        "Sec-Fetch-Site": "same-origin",
        Cookie: session.cookie,
        "X-CSRF-Token": session.csrf,
        "Content-Type": "application/x-www-form-urlencoded",
        Accept: "application/json",
      },
      body: new URLSearchParams({ decision: "approve" }).toString(),
    });
    expect(approveRes.status, await approveRes.clone().text()).toBe(200);
    const { redirect_uri } = await approveRes.json<{ redirect_uri: string }>();
    const code = new URL(redirect_uri).searchParams.get("code")!;

    const tokenRes = await seam.fetch("/oauth/token", {
      method: "POST",
      headers: { "Content-Type": "application/x-www-form-urlencoded" },
      body: new URLSearchParams({
        grant_type: "authorization_code",
        client_id,
        redirect_uri: REDIRECT,
        resource: RESOURCE,
        code,
        code_verifier: verifier,
      }).toString(),
    });
    expect(tokenRes.status, await tokenRes.clone().text()).toBe(200);
    return (await tokenRes.json<{ access_token: string }>()).access_token;
  }

  async function mcpCall(
    bearer: string,
    method: string,
    params?: Record<string, unknown>,
  ): Promise<Response> {
    return seam.fetch("/mcp", {
      method: "POST",
      headers: {
        Authorization: `Bearer ${bearer}`,
        "Content-Type": "application/json",
        Accept: "application/json",
      },
      body: JSON.stringify({ jsonrpc: "2.0", id: "req_1", method, ...(params ? { params } : {}) }),
    });
  }

  async function seedLedgerEntities(session: Session, spaceId = session.spaceId) {
    const base = `/api/spaces/${spaceId}`;
    const accRes = await post(
      `${base}/accounts`,
      {
        name: "招商储蓄卡",
        account_kind: "funding_account",
        funding_subtype: "debit_card",
        currency: "CNY",
      },
      session,
    );
    expect(accRes.status, await accRes.clone().text()).toBe(201);
    const fundingAccountId = (await accRes.json<{ account: { id: string } }>()).account.id;

    const catsRes = await get(`${base}/categories`, session);
    expect(catsRes.status).toBe(200);
    const cats = (await catsRes.json<{ categories: Array<{ id: string; level: number }> }>()).categories;
    const categoryId = cats.find((c) => c.level === 2)?.id ?? cats[0]!.id;

    const purchaseRes = await post(
      `${base}/purchases`,
      {
        idempotency_key: `seed-purchase-${crypto.randomUUID()}`,
        funding_account_id: fundingAccountId,
        payment_currency: "CNY",
        amount_cents: 12_800,
        merchant_name: "示例差旅商户",
        items: [
          {
            title: "高铁二等座",
            category_id: categoryId,
            accounting_type: "reimbursable_advance",
            gross_order_cents: 12_800,
          },
        ],
      },
      session,
    );
    expect(purchaseRes.status, await purchaseRes.clone().text()).toBe(201);
    const purchase = await purchaseRes.json<PurchaseResult>();

    const reimbRes = await post(
      `${base}/reimbursements`,
      {
        title: "6 月差旅报销",
        items: [
          {
            order_item_id: purchase.items[0]!.id,
            claimed_base_cents: 12_800,
          },
        ],
      },
      session,
    );
    expect(reimbRes.status, await reimbRes.clone().text()).toBe(201);
    const reimbursement = (await reimbRes.json<{ reimbursement: ReimbursementRecord }>()).reimbursement;

    return {
      fundingAccountId,
      categoryId,
      paymentId: purchase.payment.id,
      orderId: purchase.order.id,
      orderItemId: purchase.items[0]!.id,
      reimbursementId: reimbursement.id,
    };
  }

  return {
    seam,
    storage,
    get,
    post,
    del,
    send,
    login,
    createPat,
    issueOAuthJwt,
    mcpCall,
    seedLedgerEntities,
  };
}

describe("T10 R2 presigned attachments, write-before-claim, two-stage finalization, and lease GC", () => {
  afterEach(async () => {
    await reset();
  });

  it("applies cumulative 0001..0009 migration prefix cleanly without assets table and enforces T10 STRICT schema invariants", async () => {
    const seam = await createTestSeam({ applyMigrations: false });
    const applied = await applyMigrations(seam.db, seam.migrations, { upToPrefix: "0009" });
    expect(applied.applied.map((n) => n.slice(0, 4))).toEqual([
      "0001",
      "0002",
      "0003",
      "0004",
      "0005",
      "0006",
      "0007",
      "0008",
      "0009",
    ]);
    expect(await isForeignKeysEnabled(seam.db)).toBe(true);

    const tables = await seam.db
      .prepare(
        `SELECT name FROM sqlite_master
         WHERE type = 'table' AND name IN ('files', 'file_gc_jobs', 'file_links', 'upload_tickets', 'assets')
         ORDER BY name ASC`,
      )
      .all<{ name: string }>();
    expect(tables.results.map((r) => r.name)).toEqual([
      "file_gc_jobs",
      "file_links",
      "files",
      "upload_tickets",
    ]);

    const indexes = await seam.db
      .prepare(
        `SELECT name FROM sqlite_master
         WHERE type = 'index' AND (name LIKE 'uq_file_%' OR name LIKE 'idx_file%' OR name LIKE 'idx_upload_tickets_%')
         ORDER BY name ASC`,
      )
      .all<{ name: string }>();
    expect(indexes.results.map((r) => r.name)).toEqual([
      "idx_file_gc_due",
      "idx_file_gc_space",
      "idx_file_links_file",
      "idx_file_links_order",
      "idx_file_links_order_item",
      "idx_file_links_payment",
      "idx_file_links_reimb",
      "idx_files_finalizing",
      "idx_files_space_status_exp",
      "idx_upload_tickets_expiry",
      "idx_upload_tickets_order",
      "idx_upload_tickets_order_item",
      "idx_upload_tickets_payment",
      "idx_upload_tickets_reimb",
      "uq_file_gc_active_key",
      "uq_file_links_order",
      "uq_file_links_order_item",
      "uq_file_links_payment",
      "uq_file_links_reimb",
    ]);

    // Verify full end-to-end order & reimbursement attachment write works on 0001..0009 prefix
    await reset();
    const ctx = await setup();
    const admin = await ctx.login("github-admin-t10");
    const entities = await ctx.seedLedgerEntities(admin);

    // Reject file > 20 MiB at DB STRICT CHECK level too
    await expect(
      ctx.seam.db
        .prepare(
          `INSERT INTO files (
             id, space_id, uploaded_by_user_id, staging_r2_key, r2_key,
             filename, mime_type, size_bytes, status, put_url_expires_at, created_at
           ) VALUES ('f_big', ?, ?, 'spaces/s/staging/f_big', 'spaces/s/staging/f_big',
             'big.jpg', 'image/jpeg', ?, 'pending', '2026-06-15T16:35:00.000Z', '2026-06-15T16:30:00.000Z')`,
        )
        .bind(admin.spaceId, admin.userId, MAX_ATTACHMENT_SIZE_BYTES + 1)
        .run(),
    ).rejects.toThrow(/CHECK constraint failed/);

    // Verify Order and Reimbursement attachments succeed via Web direct presign + confirm
    for (const target of [
      { target_type: "order", target_id: entities.orderId },
      { target_type: "reimbursement", target_id: entities.reimbursementId },
      { target_type: "payment", target_id: entities.paymentId },
      { target_type: "order_item", target_id: entities.orderItemId },
    ] as const) {
      const presignRes = await ctx.post(
        "/api/web/files/presign",
        {
          space_id: admin.spaceId,
          ...target,
          filename: `${target.target_type}.pdf`,
          mime_type: "application/pdf",
          size_bytes: PDF_BYTES.byteLength,
        },
        admin,
      );
      expect(presignRes.status, await presignRes.clone().text()).toBe(201);
      const presigned = await presignRes.json<PresignedUploadResponse>();
      const putOutcome = await ctx.storage.executePresignedPut(
        presigned.upload.url,
        presigned.upload.headers,
        PDF_BYTES,
      );
      expect(putOutcome.status).toBe(200);
      const confirmRes = await ctx.post(`/api/web/files/${presigned.file.id}/confirm`, {}, admin);
      expect(confirmRes.status, await confirmRes.clone().text()).toBe(200);
      const confirmed = await confirmRes.json<ConfirmUploadResult>();
      expect(confirmed.attachment.status).toBe("active");
      expect(confirmed.target_type).toBe(target.target_type);
      expect(confirmed.target_id).toBe(target.target_id);
    }
  });

  it("executes Path A (MCP request_attachment_upload -> /upload -> atomic ticket claim with retry/race/quota/expiry guards -> confirm)", async () => {
    const ctx = await setup({ quotaOverride: "40" });
    const admin = await ctx.login("github-owner");
    const entities = await ctx.seedLedgerEntities(admin);

    // Register a second user for cross-user ticket denial tests
    const inviteRes = await ctx.post(
      "/api/admin/invites",
      { max_uses: 1, expires_at: "2026-06-20T00:00:00.000Z" },
      admin,
    );
    expect(inviteRes.status).toBe(201);
    const { code: signupInvite } = await inviteRes.json<{ code: string }>();
    const otherUser = await ctx.login("github-other-user", signupInvite);

    const oauthWrite = await ctx.issueOAuthJwt(admin, "ledger:read ledger:write");
    const oauthReadOnly = await ctx.issueOAuthJwt(admin, "ledger:read");

    // 1. tools/list exposes request_attachment_upload
    const listToolsRes = await ctx.mcpCall(oauthReadOnly, "tools/list");
    expect(listToolsRes.status).toBe(200);
    const listToolsJson = await listToolsRes.json<{ result: { tools: Array<{ name: string }> } }>();
    expect(listToolsJson.result.tools.map((t) => t.name)).toContain("request_attachment_upload");

    // Read-only OAuth JWT cannot create_ticket (403 insufficient_scope), but CAN list
    const forbiddenTicket = await ctx.mcpCall(oauthReadOnly, "tools/call", {
      name: "request_attachment_upload",
      arguments: {
        action: "create_ticket",
        target_type: "order",
        target_id: entities.orderId,
      },
    });
    expect(forbiddenTicket.status).toBe(403);

    const emptyList = await ctx.mcpCall(oauthReadOnly, "tools/call", {
      name: "request_attachment_upload",
      arguments: {
        action: "list",
        target_type: "order",
        target_id: entities.orderId,
      },
    });
    expect(emptyList.status).toBe(200);
    const emptyListBody = await emptyList.json<{ result: { structuredContent: ListAttachmentsResult } }>();
    expect(emptyListBody.result.structuredContent.attachments).toEqual([]);

    // 2. Issue Web upload ticket via MCP (must NEVER write to idempotency_records)
    const ticketRes = await ctx.mcpCall(oauthWrite, "tools/call", {
      name: "request_attachment_upload",
      arguments: {
        action: "create_ticket",
        target_type: "order",
        target_id: entities.orderId,
      },
    });
    expect(ticketRes.status).toBe(200);
    const ticketBody = await ticketRes.json<{
      result: { isError: boolean; structuredContent: CreateUploadTicketResult };
    }>();
    expect(ticketBody.result.isError).toBe(false);
    const ticketData = ticketBody.result.structuredContent;
    expect(ticketData.upload_url).toMatch(/^https:\/\/ledger\.example\.com\/upload\?ticket=/);
    expect(ticketData.expires_at).toBe("2026-06-15T16:45:00.000Z");

    const rawTicket = new URL(ticketData.upload_url).searchParams.get("ticket")!;
    expect(rawTicket.length).toBeGreaterThan(20);

    // Zero idempotency_records created for upload tickets (check no ticket token leaked there either)
    const idemRows = await ctx.seam.db
      .prepare("SELECT response_json FROM idempotency_records")
      .all<{ response_json: string }>();
    for (const row of idemRows.results) {
      expect(row.response_json).not.toContain(rawTicket);
      expect(row.response_json).not.toContain("/upload?ticket=");
    }

    // 3. Verify GET /upload security headers, unauth prompt, auth replaceState, and zero ticket echo
    const unauthUploadPage = await ctx.get(`/upload?ticket=${rawTicket}`);
    expect(unauthUploadPage.status).toBe(401);
    expect(unauthUploadPage.headers.get("Cache-Control")).toBe("no-store");
    expect(unauthUploadPage.headers.get("Referrer-Policy")).toBe("no-referrer");
    const unauthHtml = await unauthUploadPage.text();
    expect(unauthHtml).not.toContain(rawTicket);

    const authUploadPage = await ctx.get(`/upload?ticket=${rawTicket}`, admin);
    expect(authUploadPage.status).toBe(200);
    expect(authUploadPage.headers.get("Cache-Control")).toBe("no-store");
    expect(authUploadPage.headers.get("Referrer-Policy")).toBe("no-referrer");
    const authHtml = await authUploadPage.text();
    expect(authHtml).toContain('window.history.replaceState(null, "", "/upload")');
    expect(authHtml).not.toContain(rawTicket);

    // Authorization header forbidden on /upload
    const pat = await ctx.createPat(admin);
    const patOnUpload = await ctx.get(`/upload?ticket=${rawTicket}`, undefined, {
      Authorization: `Bearer ${pat}`,
    });
    expect(patOnUpload.status).toBe(403);

    // 4. Cross-user inspect & claim rejected with 403 upload_ticket_forbidden
    const crossInspect = await ctx.post("/api/web/files/inspect-ticket", { ticket: rawTicket }, otherUser);
    expect(crossInspect.status).toBe(403);
    expect((await crossInspect.json<{ error: string }>()).error).toBe("upload_ticket_forbidden");

    const crossClaim = await ctx.post(
      "/api/web/files/presign-by-ticket",
      {
        ticket: rawTicket,
        filename: "receipt.jpg",
        mime_type: "image/jpeg",
        size_bytes: JPEG_BYTES.byteLength,
      },
      otherUser,
    );
    expect(crossClaim.status).toBe(403);
    expect((await crossClaim.json<{ error: string }>()).error).toBe("upload_ticket_forbidden");

    // 5. Quota exceeded (> 40 bytes) atomically rolls back with zero leaked files and unclaimed ticket
    const overQuotaRes = await ctx.post(
      "/api/web/files/presign-by-ticket",
      {
        ticket: rawTicket,
        filename: "too-big-for-quota.jpg",
        mime_type: "image/jpeg",
        size_bytes: 41,
      },
      admin,
    );
    expect(overQuotaRes.status).toBe(413);
    expect((await overQuotaRes.json<{ error: string }>()).error).toBe("space_storage_quota_exceeded");

    const leakedAfterQuota = await ctx.seam.db
      .prepare("SELECT COUNT(*) AS cnt FROM files")
      .first<{ cnt: number }>();
    expect(leakedAfterQuota?.cnt).toBe(0);
    const ticketAfterQuota = await ctx.seam.db
      .prepare("SELECT claimed_file_id FROM upload_tickets WHERE id = ?")
      .bind(ticketData.ticket_id)
      .first<{ claimed_file_id: string | null }>();
    expect(ticketAfterQuota?.claimed_file_id).toBeNull();

    // 6. Concurrent first-claim race on the same ticket converges to ONE pending file_id
    const claimPayload = {
      ticket: rawTicket,
      filename: "receipt.jpg",
      mime_type: "image/jpeg",
      size_bytes: JPEG_BYTES.byteLength,
    };
    const [race1, race2] = await Promise.all([
      ctx.post("/api/web/files/presign-by-ticket", claimPayload, admin),
      ctx.post("/api/web/files/presign-by-ticket", claimPayload, admin),
    ]);
    expect([200, 201]).toContain(race1.status);
    expect([200, 201]).toContain(race2.status);
    const body1 = await race1.json<PresignedUploadResponse>();
    const body2 = await race2.json<PresignedUploadResponse>();
    expect(body1.file.id).toBe(body2.file.id);

    const fileRowsAfterRace = await ctx.seam.db
      .prepare("SELECT COUNT(*) AS cnt FROM files")
      .first<{ cnt: number }>();
    expect(fileRowsAfterRace?.cnt).toBe(1);

    // 7. Sequential retry reuses the exact same pending file_id; mismatched metadata is rejected
    const retryRes = await ctx.post("/api/web/files/presign-by-ticket", claimPayload, admin);
    expect(retryRes.status).toBe(200);
    const retryBody = await retryRes.json<PresignedUploadResponse>();
    expect(retryBody.reused).toBe(true);
    expect(retryBody.file.id).toBe(body1.file.id);

    const mismatchRetry = await ctx.post(
      "/api/web/files/presign-by-ticket",
      { ...claimPayload, filename: "tampered.jpg" },
      admin,
    );
    expect(mismatchRetry.status).toBe(409);
    expect((await mismatchRetry.json<{ error: string }>()).error).toBe("upload_ticket_metadata_mismatch");

    // 8. Upload to Fake R2 (If-None-Match: * prevents overwrite)
    expect(body1.upload.headers["If-None-Match"]).toBe("*");
    const put1 = await ctx.storage.executePresignedPut(
      body1.upload.url,
      body1.upload.headers,
      JPEG_BYTES,
    );
    expect(put1.status).toBe(200);
    const putOverwrite = await ctx.storage.executePresignedPut(
      body1.upload.url,
      body1.upload.headers,
      JPEG_BYTES,
    );
    expect(putOverwrite.status).toBe(412);

    // Cannot pass forged target fields on confirm
    const forgedConfirm = await ctx.post(
      `/api/web/files/${body1.file.id}/confirm`,
      { target_type: "reimbursement", target_id: entities.reimbursementId },
      admin,
    );
    expect(forgedConfirm.status).toBe(400);

    // 9. Confirm finalizes staging -> final, creates file_links, marks ticket used, enqueues staging_sealed GC
    const confirmRes = await ctx.post(`/api/web/files/${body1.file.id}/confirm`, {}, admin);
    expect(confirmRes.status, await confirmRes.clone().text()).toBe(200);
    const confirmed = await confirmRes.json<ConfirmUploadResult>();
    expect(confirmed.attachment.status).toBe("active");
    expect(confirmed.target_type).toBe("order");
    expect(confirmed.target_id).toBe(entities.orderId);

    const stagingKey = `spaces/${admin.spaceId}/staging/${body1.file.id}`;
    const finalKey = `spaces/${admin.spaceId}/final/${body1.file.id}`;
    expect(ctx.storage.has(finalKey)).toBe(true);

    const gcJob = await ctx.seam.db
      .prepare("SELECT reason, status, r2_key FROM file_gc_jobs WHERE file_id = ?")
      .bind(body1.file.id)
      .first<{ reason: string; status: string; r2_key: string }>();
    expect(gcJob).toEqual({
      reason: "staging_sealed",
      status: "queued",
      r2_key: stagingKey,
    });

    // Running GC removes staging key while preserving active final key
    const gcAfterConfirm = await runFileGc(ctx.seam.db, ctx.seam.clock, ctx.storage);
    expect(gcAfterConfirm.succeeded).toBe(1);
    expect(ctx.storage.has(stagingKey)).toBe(false);
    expect(ctx.storage.has(finalKey)).toBe(true);

    // MCP action='list' now sees the active attachment
    const mcpListAfter = await ctx.mcpCall(oauthReadOnly, "tools/call", {
      name: "request_attachment_upload",
      arguments: { action: "list", target_type: "order", target_id: entities.orderId },
    });
    expect(mcpListAfter.status).toBe(200);
    const mcpListData = (
      await mcpListAfter.json<{ result: { structuredContent: ListAttachmentsResult } }>()
    ).result.structuredContent;
    expect(mcpListData.attachments).toHaveLength(1);
    expect(mcpListData.attachments[0]!.id).toBe(body1.file.id);

    // Reusing an already-used ticket fails with 409 upload_ticket_already_used
    const usedTicketRetry = await ctx.post("/api/web/files/presign-by-ticket", claimPayload, admin);
    expect(usedTicketRetry.status).toBe(409);
    expect((await usedTicketRetry.json<{ error: string }>()).error).toBe("upload_ticket_already_used");

    // 10. Expired ticket is rejected after 15m TTL
    const expTicketCall = await ctx.mcpCall(oauthWrite, "tools/call", {
      name: "request_attachment_upload",
      arguments: { action: "create_ticket", target_type: "order", target_id: entities.orderId },
    });
    const expUrl = (
      await expTicketCall.json<{ result: { structuredContent: CreateUploadTicketResult } }>()
    ).result.structuredContent.upload_url;
    const expRawTicket = new URL(expUrl).searchParams.get("ticket")!;

    ctx.seam.clock.advanceByMinutes(15);
    const expiredClaim = await ctx.post(
      "/api/web/files/presign-by-ticket",
      {
        ticket: expRawTicket,
        filename: "late.jpg",
        mime_type: "image/jpeg",
        size_bytes: JPEG_BYTES.byteLength,
      },
      admin,
    );
    expect(expiredClaim.status).toBe(410);
    expect((await expiredClaim.json<{ error: string }>()).error).toBe("upload_ticket_expired");
  });

  it("enforces Path B (PAT direct upload) and strict credential path / CSRF / scope isolation", async () => {
    const ctx = await setup();
    const admin = await ctx.login("github-pat-owner");
    const entities = await ctx.seedLedgerEntities(admin);

    const patRW = await ctx.createPat(admin, ["ledger:read", "ledger:write"]);
    const patRO = await ctx.createPat(admin, ["ledger:read"]);
    const oauthJwt = await ctx.issueOAuthJwt(admin, "ledger:read ledger:write");

    const presignBody = {
      space_id: admin.spaceId,
      target_type: "reimbursement",
      target_id: entities.reimbursementId,
      filename: "invoice.png",
      mime_type: "image/png",
      size_bytes: PNG_BYTES.byteLength,
    };

    // --- Credential Path Matrix Isolation ---
    // 1. Web Session rejected on /api/files/* (403 credential_not_allowed)
    const sessionOnPat = await ctx.post("/api/files/presign", presignBody, admin);
    expect(sessionOnPat.status).toBe(403);
    expect((await sessionOnPat.json<{ error: string }>()).error).toBe("credential_not_allowed");

    // 2. OAuth 2.1 JWT rejected on /api/files/* and /api/web/files/* (403 credential_not_allowed)
    const jwtOnPat = await ctx.seam.fetch("/api/files/presign", {
      method: "POST",
      headers: { Authorization: `Bearer ${oauthJwt}`, "Content-Type": "application/json" },
      body: JSON.stringify(presignBody),
    });
    expect(jwtOnPat.status).toBe(403);
    expect((await jwtOnPat.json<{ error: string }>()).error).toBe("credential_not_allowed");

    const jwtOnWeb = await ctx.seam.fetch("/api/web/files/presign", {
      method: "POST",
      headers: {
        Origin: ORIGIN,
        "Sec-Fetch-Site": "same-origin",
        Authorization: `Bearer ${oauthJwt}`,
        "Content-Type": "application/json",
      },
      body: JSON.stringify(presignBody),
    });
    expect(jwtOnWeb.status).toBe(403);

    // 3. PAT rejected on /api/web/files/* and /api/admin/file-gc/* (403 credential_not_allowed)
    const patOnWeb = await ctx.seam.fetch("/api/web/files/presign", {
      method: "POST",
      headers: {
        Origin: ORIGIN,
        "Sec-Fetch-Site": "same-origin",
        Authorization: `Bearer ${patRW}`,
        "Content-Type": "application/json",
      },
      body: JSON.stringify(presignBody),
    });
    expect(patOnWeb.status).toBe(403);
    expect((await patOnWeb.json<{ error: string }>()).error).toBe("credential_not_allowed");

    const patOnAdminGc = await ctx.seam.fetch("/api/admin/file-gc/dead-letter", {
      method: "GET",
      headers: { Authorization: `Bearer ${patRW}` },
    });
    expect(patOnAdminGc.status).toBe(403);

    // 4. Web CSRF & cross-origin checks on /api/web/files/* and /api/admin/file-gc/*
    const missingCsrfWeb = await ctx.post("/api/web/files/presign", presignBody, admin, {
      "X-CSRF-Token": null,
    });
    expect(missingCsrfWeb.status).toBe(403);
    const badOriginAdmin = await ctx.post("/api/admin/file-gc/run", {}, admin, {
      Origin: "https://evil.example.com",
    });
    expect(badOriginAdmin.status).toBe(403);

    // 5. Read-only PAT cannot presign or delete (403 insufficient_scope)
    const roPresign = await ctx.seam.fetch("/api/files/presign", {
      method: "POST",
      headers: { Authorization: `Bearer ${patRO}`, "Content-Type": "application/json" },
      body: JSON.stringify(presignBody),
    });
    expect(roPresign.status).toBe(403);
    expect((await roPresign.json<{ error: string }>()).error).toBe("insufficient_scope");

    // 6. Full Path B happy path with RW PAT
    const patPresign = await ctx.seam.fetch("/api/files/presign", {
      method: "POST",
      headers: { Authorization: `Bearer ${patRW}`, "Content-Type": "application/json" },
      body: JSON.stringify(presignBody),
    });
    expect(patPresign.status, await patPresign.clone().text()).toBe(201);
    const presigned = await patPresign.json<PresignedUploadResponse>();

    // Persisted upload_tickets row has channel='pat_direct' bound to reimbursement
    const ticketRow = await ctx.seam.db
      .prepare("SELECT channel, reimbursement_id, claimed_file_id FROM upload_tickets WHERE claimed_file_id = ?")
      .bind(presigned.file.id)
      .first<{ channel: string; reimbursement_id: string; claimed_file_id: string }>();
    expect(ticketRow).toEqual({
      channel: "pat_direct",
      reimbursement_id: entities.reimbursementId,
      claimed_file_id: presigned.file.id,
    });

    const putRes = await ctx.storage.executePresignedPut(
      presigned.upload.url,
      presigned.upload.headers,
      PNG_BYTES,
    );
    expect(putRes.status).toBe(200);

    // Cross-channel confirm isolation: Web Session cannot confirm a pat_direct file!
    const webConfirmPatFile = await ctx.post(`/api/web/files/${presigned.file.id}/confirm`, {}, admin);
    expect(webConfirmPatFile.status).toBe(403);
    expect((await webConfirmPatFile.json<{ error: string }>()).error).toBe("credential_not_allowed");

    // PAT confirms cleanly
    const confirmRes = await ctx.seam.fetch(`/api/files/${presigned.file.id}/confirm`, {
      method: "POST",
      headers: { Authorization: `Bearer ${patRW}`, "Content-Type": "application/json" },
      body: "{}",
    });
    expect(confirmRes.status, await confirmRes.clone().text()).toBe(200);
    const confirmed = await confirmRes.json<ConfirmUploadResult>();
    expect(confirmed.attachment.status).toBe("active");

    // Read-only PAT can list and request download-url with no-store & no-referrer headers
    const roDownload = await ctx.seam.fetch(`/api/files/${presigned.file.id}/download-url`, {
      method: "GET",
      headers: { Authorization: `Bearer ${patRO}` },
    });
    expect(roDownload.status).toBe(200);
    expect(roDownload.headers.get("Cache-Control")).toBe("no-store");
    expect(roDownload.headers.get("Referrer-Policy")).toBe("no-referrer");
    const dlBody = await roDownload.json<PresignedDownloadResponse>();
    expect(dlBody.expires_at).toBe("2026-06-15T16:32:00.000Z");

    const fetchedObj = await ctx.storage.executePresignedGet(dlBody.download_url);
    expect(fetchedObj.status).toBe(200);
    expect(fetchedObj.bytes).toEqual(PNG_BYTES);

    // Read-only PAT cannot delete, RW PAT deletes and GC transitions deleting -> deleted
    const roDelete = await ctx.seam.fetch(`/api/files/${presigned.file.id}`, {
      method: "DELETE",
      headers: { Authorization: `Bearer ${patRO}` },
    });
    expect(roDelete.status).toBe(403);

    const rwDelete = await ctx.seam.fetch(`/api/files/${presigned.file.id}`, {
      method: "DELETE",
      headers: { Authorization: `Bearer ${patRW}` },
    });
    expect(rwDelete.status).toBe(200);

    // Download rejected once deleting
    const dlAfterDelete = await ctx.get(`/api/web/files/${presigned.file.id}/download-url`, admin);
    expect(dlAfterDelete.status).toBe(409);
    expect((await dlAfterDelete.json<{ error: string }>()).error).toBe("file_not_active");

    await runFileGc(ctx.seam.db, ctx.seam.clock, ctx.storage);
    const deletedRow = await ctx.seam.db
      .prepare("SELECT status FROM files WHERE id = ?")
      .bind(presigned.file.id)
      .first<{ status: string }>();
    expect(deletedRow?.status).toBe("deleted");
    expect(ctx.storage.has(`spaces/${admin.spaceId}/final/${presigned.file.id}`)).toBe(false);
  });

  it("validates allowed magic bytes (JPEG/PNG/WebP/PDF/HEIC/HEIF) and rejects SVG/HTML, forged MIME, size mismatch, and modified ETag", async () => {
    const ctx = await setup();
    const admin = await ctx.login("github-magic-admin");
    const entities = await ctx.seedLedgerEntities(admin);

    // 1. Disallowed MIME rejected at presign (SVG, HTML, JS)
    for (const badMime of ["image/svg+xml", "text/html", "application/javascript"]) {
      const res = await ctx.post(
        "/api/web/files/presign",
        {
          space_id: admin.spaceId,
          target_type: "order",
          target_id: entities.orderId,
          filename: "bad.file",
          mime_type: badMime,
          size_bytes: 100,
        },
        admin,
      );
      expect(res.status).toBe(415);
      expect((await res.json<{ error: string }>()).error).toBe("unsupported_mime_type");
    }

    // 2. All 6 allowed formats pass end-to-end magic verification
    const validCases = [
      { filename: "a.jpg", mime: "image/jpeg", bytes: JPEG_BYTES },
      { filename: "b.png", mime: "image/png", bytes: PNG_BYTES },
      { filename: "c.webp", mime: "image/webp", bytes: WEBP_BYTES },
      { filename: "d.pdf", mime: "application/pdf", bytes: PDF_BYTES },
      { filename: "e.heic", mime: "image/heic", bytes: HEIC_BYTES },
      { filename: "f.heif", mime: "image/heif", bytes: HEIF_BYTES },
    ] as const;

    for (const tc of validCases) {
      const presign = await ctx.post(
        "/api/web/files/presign",
        {
          space_id: admin.spaceId,
          target_type: "order",
          target_id: entities.orderId,
          filename: tc.filename,
          mime_type: tc.mime,
          size_bytes: tc.bytes.byteLength,
        },
        admin,
      );
      expect(presign.status).toBe(201);
      const { file, upload } = await presign.json<PresignedUploadResponse>();
      expect((await ctx.storage.executePresignedPut(upload.url, upload.headers, tc.bytes)).status).toBe(200);
      const confirm = await ctx.post(`/api/web/files/${file.id}/confirm`, {}, admin);
      expect(confirm.status, `${tc.filename}: ${await confirm.clone().text()}`).toBe(200);
    }

    // 3. SVG disguised as image/jpeg -> rejected (422 invalid_file_content)
    const svgPresign = await ctx.post(
      "/api/web/files/presign",
      {
        space_id: admin.spaceId,
        target_type: "order",
        target_id: entities.orderId,
        filename: "fake.jpg",
        mime_type: "image/jpeg",
        size_bytes: SVG_BYTES.byteLength,
      },
      admin,
    );
    const svgFile = (await svgPresign.json<PresignedUploadResponse>()).file;
    await ctx.storage.putRawObject(`spaces/${admin.spaceId}/staging/${svgFile.id}`, SVG_BYTES, "image/jpeg");
    const svgConfirm = await ctx.post(`/api/web/files/${svgFile.id}/confirm`, {}, admin);
    expect(svgConfirm.status).toBe(422);
    expect((await svgConfirm.json<{ error: string }>()).error).toBe("invalid_file_content");

    // 4. HTML disguised as image/png -> rejected (422 invalid_file_content)
    const htmlPresign = await ctx.post(
      "/api/web/files/presign",
      {
        space_id: admin.spaceId,
        target_type: "order",
        target_id: entities.orderId,
        filename: "xss.png",
        mime_type: "image/png",
        size_bytes: HTML_BYTES.byteLength,
      },
      admin,
    );
    const htmlFile = (await htmlPresign.json<PresignedUploadResponse>()).file;
    await ctx.storage.putRawObject(`spaces/${admin.spaceId}/staging/${htmlFile.id}`, HTML_BYTES, "image/png");
    const htmlConfirm = await ctx.post(`/api/web/files/${htmlFile.id}/confirm`, {}, admin);
    expect(htmlConfirm.status).toBe(422);
    expect((await htmlConfirm.json<{ error: string }>()).error).toBe("invalid_file_content");

    // 5. Real PNG bytes declared as image/jpeg -> rejected (422 mime_magic_mismatch)
    const mismatchPresign = await ctx.post(
      "/api/web/files/presign",
      {
        space_id: admin.spaceId,
        target_type: "order",
        target_id: entities.orderId,
        filename: "wrong.jpg",
        mime_type: "image/jpeg",
        size_bytes: PNG_BYTES.byteLength,
      },
      admin,
    );
    const mismatchFile = (await mismatchPresign.json<PresignedUploadResponse>()).file;
    await ctx.storage.putRawObject(`spaces/${admin.spaceId}/staging/${mismatchFile.id}`, PNG_BYTES, "image/jpeg");
    const mismatchConfirm = await ctx.post(`/api/web/files/${mismatchFile.id}/confirm`, {}, admin);
    expect(mismatchConfirm.status).toBe(422);
    expect((await mismatchConfirm.json<{ error: string }>()).error).toBe("mime_magic_mismatch");

    // 6. Byte size mismatch -> rejected (422 file_size_mismatch)
    const sizePresign = await ctx.post(
      "/api/web/files/presign",
      {
        space_id: admin.spaceId,
        target_type: "order",
        target_id: entities.orderId,
        filename: "size.jpg",
        mime_type: "image/jpeg",
        size_bytes: JPEG_BYTES.byteLength + 10,
      },
      admin,
    );
    const sizeFile = (await sizePresign.json<PresignedUploadResponse>()).file;
    await ctx.storage.putRawObject(`spaces/${admin.spaceId}/staging/${sizeFile.id}`, JPEG_BYTES, "image/jpeg");
    const sizeConfirm = await ctx.post(`/api/web/files/${sizeFile.id}/confirm`, {}, admin);
    expect(sizeConfirm.status).toBe(422);
    expect((await sizeConfirm.json<{ error: string }>()).error).toBe("file_size_mismatch");

    // 7. Staging ETag modified between HEAD and Stage 2 CopyObject -> 409 staging_object_modified
    const etagPresign = await ctx.post(
      "/api/web/files/presign",
      {
        space_id: admin.spaceId,
        target_type: "order",
        target_id: entities.orderId,
        filename: "race.jpg",
        mime_type: "image/jpeg",
        size_bytes: JPEG_BYTES.byteLength,
      },
      admin,
    );
    const etagFile = (await etagPresign.json<PresignedUploadResponse>()).file;
    const etagStagingKey = `spaces/${admin.spaceId}/staging/${etagFile.id}`;
    await ctx.storage.putRawObject(etagStagingKey, JPEG_BYTES, "image/jpeg", '"etag-v1"');
    ctx.storage.onCopyObject = async (params, defaultCopy) => {
      // Simulate staging object mutated to a different ETag right before CopyObject executes
      await ctx.storage.putRawObject(etagStagingKey, JPEG_BYTES, "image/jpeg", '"etag-v2"');
      return defaultCopy();
    };
    const etagConfirm = await ctx.post(`/api/web/files/${etagFile.id}/confirm`, {}, admin);
    ctx.storage.onCopyObject = undefined;
    expect(etagConfirm.status).toBe(409);
    expect((await etagConfirm.json<{ error: string }>()).error).toBe("staging_object_modified");
  });

  it("recovers from all two-stage crashes, late CopyObject after first GC (+15m verify_delete), and space=deleting during Stage 3", async () => {
    const ctx = await setup();
    const admin = await ctx.login("github-gc-admin");
    const entities = await ctx.seedLedgerEntities(admin);

    // Helper to create & stage a valid JPEG file
    async function stageJpeg(name: string) {
      const presignRes = await ctx.post(
        "/api/web/files/presign",
        {
          space_id: admin.spaceId,
          target_type: "order",
          target_id: entities.orderId,
          filename: name,
          mime_type: "image/jpeg",
          size_bytes: JPEG_BYTES.byteLength,
        },
        admin,
      );
      expect(presignRes.status).toBe(201);
      const { file, upload } = await presignRes.json<PresignedUploadResponse>();
      expect((await ctx.storage.executePresignedPut(upload.url, upload.headers, JPEG_BYTES)).status).toBe(200);
      return {
        fileId: file.id,
        stagingKey: `spaces/${admin.spaceId}/staging/${file.id}`,
        finalKey: `spaces/${admin.spaceId}/final/${file.id}`,
      };
    }

    // --- Case 1: Expired pending upload ---
    const pendingAbandoned = await stageJpeg("abandoned.jpg");
    // Download must be rejected while pending
    const pendingDl = await ctx.get(`/api/web/files/${pendingAbandoned.fileId}/download-url`, admin);
    expect(pendingDl.status).toBe(409);

    // --- Case 2: Stage 2 crash BEFORE copy writes finalKey ---
    const crashBeforeCopy = await stageJpeg("crash-before.jpg");
    ctx.storage.onCopyObject = async () => {
      throw new ObjectStorageError("storage_error", "Simulated crash before copy", 502);
    };
    const resBefore = await ctx.post(`/api/web/files/${crashBeforeCopy.fileId}/confirm`, {}, admin);
    ctx.storage.onCopyObject = undefined;
    expect(resBefore.status).toBe(502);

    // --- Case 3: Stage 2 crash AFTER copy writes finalKey (timeout before response returns) ---
    const crashAfterCopy = await stageJpeg("crash-after.jpg");
    ctx.storage.onCopyObject = async (_params, defaultCopy) => {
      await defaultCopy();
      throw new ObjectStorageError("timeout", "Simulated timeout after write", 504);
    };
    const resAfter = await ctx.post(`/api/web/files/${crashAfterCopy.fileId}/confirm`, {}, admin);
    ctx.storage.onCopyObject = undefined;
    expect(resAfter.status).toBe(504);
    expect(ctx.storage.has(crashAfterCopy.finalKey)).toBe(true);

    // Download MUST be rejected while finalizing
    const finalizingDl = await ctx.get(`/api/web/files/${crashAfterCopy.fileId}/download-url`, admin);
    expect(finalizingDl.status).toBe(409);
    expect((await finalizingDl.json<{ error: string }>()).error).toBe("file_not_active");

    // --- Case 4: CopyObject arrives LATE (AFTER first GC runs!) ---
    const lateCopy = await stageJpeg("late-copy.jpg");
    ctx.storage.onCopyObject = async () => {
      throw new ObjectStorageError("timeout", "CopyObject timed out client-side", 504);
    };
    const resLate = await ctx.post(`/api/web/files/${lateCopy.fileId}/confirm`, {}, admin);
    ctx.storage.onCopyObject = undefined;
    expect(resLate.status).toBe(504);
    expect(ctx.storage.has(lateCopy.finalKey)).toBe(false);

    // Before +5m grace, GC does NOT expire finalizing files (and pending takes 5m PUT + 5m grace = 10m)
    ctx.seam.clock.advanceByMinutes(4);
    const earlyGc = await runFileGc(ctx.seam.db, ctx.seam.clock, ctx.storage);
    expect(earlyGc.swept_pending).toBe(0);
    expect(earlyGc.swept_finalizing).toBe(0);

    // At +5m (since confirm_started_at), GC sweeps all 3 finalizing files, cleans both keys, and schedules +15m verify_delete!
    ctx.seam.clock.advanceByMinutes(1);
    const firstGc = await runFileGc(ctx.seam.db, ctx.seam.clock, ctx.storage);
    expect(firstGc.swept_finalizing).toBe(3);
    expect(firstGc.verify_delete_scheduled).toBe(3);
    expect(ctx.storage.has(crashBeforeCopy.stagingKey)).toBe(false);
    expect(ctx.storage.has(crashAfterCopy.stagingKey)).toBe(false);
    expect(ctx.storage.has(crashAfterCopy.finalKey)).toBe(false);
    expect(ctx.storage.has(lateCopy.stagingKey)).toBe(false);

    // Now simulate the LATE CopyObject finally materializing `lateCopy.finalKey` in R2 3 minutes AFTER first GC!
    ctx.seam.clock.advanceByMinutes(3);
    await ctx.storage.putRawObject(lateCopy.finalKey, JPEG_BYTES, "image/jpeg");
    expect(ctx.storage.has(lateCopy.finalKey)).toBe(true);

    // At T+10m from creation (2m later), abandoned pending file expires & its staging object is cleaned;
    // verify_delete is NOT due yet (scheduled for +15m after firstGc)
    ctx.seam.clock.advanceByMinutes(2);
    const midGc = await runFileGc(ctx.seam.db, ctx.seam.clock, ctx.storage);
    expect(midGc.swept_pending).toBe(1);
    expect(ctx.storage.has(pendingAbandoned.stagingKey)).toBe(false);
    expect(ctx.storage.has(lateCopy.finalKey)).toBe(true);

    // At +15m after firstGc (advance remaining 10m), verify_delete fires and wipes the late-arriving finalKey!
    ctx.seam.clock.advanceByMinutes(10);
    const verifyGc = await runFileGc(ctx.seam.db, ctx.seam.clock, ctx.storage);
    expect(verifyGc.succeeded).toBe(3);
    expect(ctx.storage.has(lateCopy.finalKey)).toBe(false);
    expect(ctx.storage.keys()).toEqual([]);

    // Confirm zero file_links leaked for any failed file
    const linkCount = await ctx.seam.db
      .prepare("SELECT COUNT(*) AS cnt FROM file_links")
      .first<{ cnt: number }>();
    expect(linkCount?.cnt).toBe(0);

    // --- Case 5: Space transitions to `deleting` during Stage 2 -> Stage 3 fails & GC cleans unpublished finalKey ---
    const spaceRace = await stageJpeg("space-deleting-race.jpg");
    ctx.storage.onCopyObject = async (_params, defaultCopy) => {
      const copied = await defaultCopy();
      // Concurrently mark Space as `deleting` before Stage 3 runs!
      await ctx.seam.db
        .prepare("UPDATE spaces SET status = 'deleting', deleting_requested_at = ? WHERE id = ?")
        .bind(ctx.seam.clock.nowIso(), admin.spaceId)
        .run();
      return copied;
    };
    const raceConfirm = await ctx.post(`/api/web/files/${spaceRace.fileId}/confirm`, {}, admin);
    ctx.storage.onCopyObject = undefined;
    expect(raceConfirm.status).toBe(409);
    expect((await raceConfirm.json<{ error: string }>()).error).toBe("file_confirm_conflict");
    // Final key exists in R2, but D1 Stage 3 rolled back completely
    expect(ctx.storage.has(spaceRace.finalKey)).toBe(true);
    const raceFileRow = await ctx.seam.db
      .prepare("SELECT status FROM files WHERE id = ?")
      .bind(spaceRace.fileId)
      .first<{ status: string }>();
    expect(raceFileRow?.status).toBe("finalizing");
    const linksAfterSpaceRace = await ctx.seam.db
      .prepare("SELECT COUNT(*) AS cnt FROM file_links WHERE file_id = ?")
      .bind(spaceRace.fileId)
      .first<{ cnt: number }>();
    expect(linksAfterSpaceRace?.cnt).toBe(0);

    // Advance +5m -> GC sweeps finalizing -> expired and deletes both staging and unpublished final keys
    ctx.seam.clock.advanceByMinutes(5);
    const spaceRaceGc = await runFileGc(ctx.seam.db, ctx.seam.clock, ctx.storage);
    expect(spaceRaceGc.swept_finalizing).toBe(1);
    expect(spaceRaceGc.verify_delete_scheduled).toBe(1);
    expect(ctx.storage.has(spaceRace.stagingKey)).toBe(false);
    expect(ctx.storage.has(spaceRace.finalKey)).toBe(false);
  });

  it("handles lease expiry reclaim, dead_letter admin retry, Worker scheduled GC, and NEVER deletes an active file's final key", async () => {
    const ctx = await setup();
    const admin = await ctx.login("github-ops-admin");
    const entities = await ctx.seedLedgerEntities(admin);

    // Non-admin user must be denied /api/admin/file-gc/*
    const inviteRes = await ctx.post(
      "/api/admin/invites",
      { max_uses: 1, expires_at: "2026-06-20T00:00:00.000Z" },
      admin,
    );
    const { code } = await inviteRes.json<{ code: string }>();
    const normalUser = await ctx.login("github-normal-member", code);
    const nonAdminDead = await ctx.get("/api/admin/file-gc/dead-letter", normalUser);
    expect(nonAdminDead.status).toBe(403);
    expect((await nonAdminDead.json<{ error: string }>()).error).toBe("admin_required");

    // 1. Create an active confirmed file to verify active-key protection
    const presignRes = await ctx.post(
      "/api/web/files/presign",
      {
        space_id: admin.spaceId,
        target_type: "order",
        target_id: entities.orderId,
        filename: "protected.png",
        mime_type: "image/png",
        size_bytes: PNG_BYTES.byteLength,
      },
      admin,
    );
    const { file: activeFile, upload } = await presignRes.json<PresignedUploadResponse>();
    await ctx.storage.executePresignedPut(upload.url, upload.headers, PNG_BYTES);
    expect((await ctx.post(`/api/web/files/${activeFile.id}/confirm`, {}, admin)).status).toBe(200);
    const activeFinalKey = `spaces/${admin.spaceId}/final/${activeFile.id}`;
    expect(ctx.storage.has(activeFinalKey)).toBe(true);

    // Clean up its staging_sealed job first
    await runFileGc(ctx.seam.db, ctx.seam.clock, ctx.storage);
    ctx.storage.deletedKeys.length = 0;

    // Inject a rogue GC job pointing directly at the active file's final_r2_key!
    const nowIso = ctx.seam.clock.nowIso();
    await ctx.seam.db
      .prepare(
        `INSERT INTO file_gc_jobs (
           id, space_id, file_id, r2_key, reason, not_before_at, status,
           attempt_count, max_attempts, created_at, updated_at
         ) VALUES ('rogue_active_job', ?, ?, ?, 'verify_delete', ?, 'queued', 0, 5, ?, ?)`,
      )
      .bind(admin.spaceId, activeFile.id, activeFinalKey, nowIso, nowIso, nowIso)
      .run();

    const activeGuardGc = await runFileGc(ctx.seam.db, ctx.seam.clock, ctx.storage);
    expect(activeGuardGc.skipped_active).toBe(1);
    expect(ctx.storage.deletedKeys).not.toContain(activeFinalKey);
    expect(ctx.storage.has(activeFinalKey)).toBe(true);
    // Download URL still works cleanly
    const activeDl = await ctx.get(`/api/web/files/${activeFile.id}/download-url`, admin);
    expect(activeDl.status).toBe(200);
    expect(activeDl.headers.get("Cache-Control")).toBe("no-store");
    expect(activeDl.headers.get("Referrer-Policy")).toBe("no-referrer");

    // 2. Crashed worker lease expiry -> re-claimed and completed after leased_until
    const orphanKey = `spaces/${admin.spaceId}/staging/orphan-lease-key`;
    await ctx.storage.putRawObject(orphanKey, JPEG_BYTES, "image/jpeg");
    const leasedUntil = new Date(ctx.seam.clock.nowMs() + 120_000).toISOString();
    await ctx.seam.db
      .prepare(
        `INSERT INTO file_gc_jobs (
           id, space_id, file_id, r2_key, reason, not_before_at, status,
           claim_token, leased_until, attempt_count, max_attempts, created_at, updated_at
         ) VALUES ('leased_job_1', ?, NULL, ?, 'pending_expired', ?, 'processing',
           'crashed-worker-token', ?, 1, 5, ?, ?)`,
      )
      .bind(admin.spaceId, orphanKey, nowIso, leasedUntil, nowIso, nowIso)
      .run();

    // Still leased -> must NOT be claimed yet
    const whileLeased = await runFileGc(ctx.seam.db, ctx.seam.clock, ctx.storage);
    expect(whileLeased.claimed).toBe(0);
    expect(ctx.storage.has(orphanKey)).toBe(true);

    // Advance past lease expiry -> re-claimed and deleted
    ctx.seam.clock.advanceBySeconds(120);
    const afterLease = await runFileGc(ctx.seam.db, ctx.seam.clock, ctx.storage);
    expect(afterLease.claimed).toBe(1);
    expect(afterLease.succeeded).toBe(1);
    expect(ctx.storage.has(orphanKey)).toBe(false);

    // 3. Repeated failures move job to dead_letter -> Admin dead-letter query -> retry -> Worker scheduled executes it
    const deadKey = `spaces/${admin.spaceId}/staging/dead-letter-key`;
    await ctx.storage.putRawObject(deadKey, JPEG_BYTES, "image/jpeg");
    const deadNow = ctx.seam.clock.nowIso();
    await ctx.seam.db
      .prepare(
        `INSERT INTO file_gc_jobs (
           id, space_id, file_id, r2_key, reason, not_before_at, status,
           attempt_count, max_attempts, created_at, updated_at
         ) VALUES ('dead_job_1', ?, NULL, ?, 'pending_expired', ?, 'queued', 0, 2, ?, ?)`,
      )
      .bind(admin.spaceId, deadKey, deadNow, deadNow, deadNow)
      .run();

    ctx.storage.onDeleteObject = async () => {
      throw new ObjectStorageError("storage_error", "Transient R2 outage", 503);
    };

    // Attempt 1 fails -> requeued with backoff
    const fail1 = await runFileGc(ctx.seam.db, ctx.seam.clock, ctx.storage);
    expect(fail1.failed).toBe(1);
    expect(fail1.dead_lettered).toBe(0);

    // Advance past backoff -> Attempt 2 hits max_attempts=2 -> transitions to dead_letter
    ctx.seam.clock.advanceBySeconds(60);
    const fail2 = await runFileGc(ctx.seam.db, ctx.seam.clock, ctx.storage);
    expect(fail2.failed).toBe(1);
    expect(fail2.dead_lettered).toBe(1);
    ctx.storage.onDeleteObject = undefined;

    // Admin inspects dead-letter queue
    const deadListRes = await ctx.get("/api/admin/file-gc/dead-letter", admin);
    expect(deadListRes.status).toBe(200);
    const deadList = await deadListRes.json<{
      jobs: Array<{ id: string; r2_key: string; status: string; attempt_count: number; last_error: string }>;
      counts: Record<string, number>;
    }>();
    expect(deadList.counts.dead_letter).toBe(1);
    expect(deadList.jobs[0]).toMatchObject({
      id: "dead_job_1",
      r2_key: deadKey,
      status: "dead_letter",
      attempt_count: 2,
    });

    // Admin retries dead-letter job
    const retryRes = await ctx.post("/api/admin/file-gc/retry", { job_id: "dead_job_1" }, admin);
    expect(retryRes.status, await retryRes.clone().text()).toBe(200);
    expect(await retryRes.json()).toEqual({
      retried_job_ids: ["dead_job_1"],
      skipped_active_key_ids: [],
    });

    // Verify Cloudflare Worker `scheduled` handler runs GC cleanly and deletes the retried object!
    const worker = createWorkerHandler({
      clock: ctx.seam.clock,
      objectStorage: ctx.storage,
    });
    await worker.scheduled!(
      { cron: "*/15 * * * *", scheduledTime: ctx.seam.clock.nowMs(), noRetry() {} } as ScheduledController,
      ctx.seam.env,
      { waitUntil() {}, passThroughOnException() {} } as unknown as ExecutionContext,
    );
    expect(ctx.storage.has(deadKey)).toBe(false);

    // Also verify POST /api/admin/file-gc/run works directly
    const adminRunRes = await ctx.post("/api/admin/file-gc/run", {}, admin);
    expect(adminRunRes.status).toBe(200);
    const adminRun = await adminRunRes.json<RunFileGcResult>();
    expect(adminRun.claimed).toBe(0);
  });

  it("enforces Space quota across active + unexpired pending/finalizing, releases expired pending quota, and gates Household membership & PAT revocation", async () => {
    // Set quota to 36 bytes = 3 * JPEG_BYTES (12 bytes each)
    const ctx = await setup({ quotaOverride: "36" });
    const owner = await ctx.login("github-hh-owner");

    // Create a Household Space and invite a second member
    const createSpaceRes = await ctx.post(
      "/api/spaces",
      { name: "家庭共享空间", timezone: "Asia/Shanghai", base_currency: "CNY" },
      owner,
    );
    expect(createSpaceRes.status).toBe(201);
    const { id: hhSpaceId } = await createSpaceRes.json<{ id: string }>();

    const hhInviteRes = await ctx.post(
      `/api/spaces/${hhSpaceId}/invites`,
      { role: "member", max_uses: 1, expires_at: "2026-06-20T00:00:00.000Z" },
      owner,
    );
    expect(hhInviteRes.status).toBe(201);
    const { code: hhInvite } = await hhInviteRes.json<{ code: string }>();
    const member = await ctx.login("github-hh-member", hhInvite);

    const entities = await ctx.seedLedgerEntities(owner, hhSpaceId);

    // 1. Active file occupies 12 bytes
    const p1 = await ctx.post(
      "/api/web/files/presign",
      {
        space_id: hhSpaceId,
        target_type: "order",
        target_id: entities.orderId,
        filename: "slot1.jpg",
        mime_type: "image/jpeg",
        size_bytes: JPEG_BYTES.byteLength,
      },
      owner,
    );
    expect(p1.status).toBe(201);
    const f1 = await p1.json<PresignedUploadResponse>();
    await ctx.storage.executePresignedPut(f1.upload.url, f1.upload.headers, JPEG_BYTES);
    expect((await ctx.post(`/api/web/files/${f1.file.id}/confirm`, {}, owner)).status).toBe(200);

    // 2. Unexpired finalizing file occupies 12 bytes (total = 24)
    const p2 = await ctx.post(
      "/api/web/files/presign",
      {
        space_id: hhSpaceId,
        target_type: "order",
        target_id: entities.orderId,
        filename: "slot2.jpg",
        mime_type: "image/jpeg",
        size_bytes: JPEG_BYTES.byteLength,
      },
      owner,
    );
    expect(p2.status).toBe(201);
    const f2 = await p2.json<PresignedUploadResponse>();
    await ctx.storage.executePresignedPut(f2.upload.url, f2.upload.headers, JPEG_BYTES);
    ctx.storage.onCopyObject = async () => {
      throw new ObjectStorageError("timeout", "stuck in finalizing", 504);
    };
    expect((await ctx.post(`/api/web/files/${f2.file.id}/confirm`, {}, owner)).status).toBe(504);
    ctx.storage.onCopyObject = undefined;

    // 3. Unexpired pending file occupies 12 bytes (total = 36 / 36)
    const p3 = await ctx.post(
      "/api/web/files/presign",
      {
        space_id: hhSpaceId,
        target_type: "order",
        target_id: entities.orderId,
        filename: "slot3.jpg",
        mime_type: "image/jpeg",
        size_bytes: JPEG_BYTES.byteLength,
      },
      owner,
    );
    expect(p3.status).toBe(201);

    // 4. 4th file (even 1 byte) exceeds 36-byte quota -> 413
    const p4Blocked = await ctx.post(
      "/api/web/files/presign",
      {
        space_id: hhSpaceId,
        target_type: "order",
        target_id: entities.orderId,
        filename: "slot4.jpg",
        mime_type: "image/jpeg",
        size_bytes: 1,
      },
      owner,
    );
    expect(p4Blocked.status).toBe(413);
    expect((await p4Blocked.json<{ error: string }>()).error).toBe("space_storage_quota_exceeded");

    // Advance 5m01s -> pending slot3 & finalizing slot2 are both past expiry -> quota drops to 12 bytes -> new 12-byte upload succeeds!
    ctx.seam.clock.advanceBySeconds(301);
    const p4Allowed = await ctx.post(
      "/api/web/files/presign",
      {
        space_id: hhSpaceId,
        target_type: "order",
        target_id: entities.orderId,
        filename: "slot4.jpg",
        mime_type: "image/jpeg",
        size_bytes: JPEG_BYTES.byteLength,
      },
      owner,
    );
    expect(p4Allowed.status).toBe(201);

    // Sweep expired finalizing f2 -> download on expired file returns 409 file_not_active
    await runFileGc(ctx.seam.db, ctx.seam.clock, ctx.storage);
    const expiredDl = await ctx.get(`/api/web/files/${f2.file.id}/download-url`, owner);
    expect(expiredDl.status).toBe(409);
    expect((await expiredDl.json<{ error: string }>()).error).toBe("file_not_active");

    // Active Household member can list & download owner's active attachment
    const memberList = await ctx.get(
      `/api/web/files?space_id=${hhSpaceId}&target_type=order&target_id=${entities.orderId}`,
      member,
    );
    expect(memberList.status).toBe(200);
    expect((await memberList.json<ListAttachmentsResult>()).attachments.map((a) => a.id)).toEqual([
      f1.file.id,
    ]);

    const memberDl = await ctx.get(`/api/web/files/${f1.file.id}/download-url`, member);
    expect(memberDl.status).toBe(200);
    expect(memberDl.headers.get("Cache-Control")).toBe("no-store");
    expect(memberDl.headers.get("Referrer-Policy")).toBe("no-referrer");

    // Once member leaves Household Space, download-url is immediately denied (403 space_access_required)
    expect((await ctx.post(`/api/spaces/${hhSpaceId}/leave`, {}, member)).status).toBe(204);
    const formerMemberDl = await ctx.get(`/api/web/files/${f1.file.id}/download-url`, member);
    expect(formerMemberDl.status).toBe(403);
    expect((await formerMemberDl.json<{ error: string }>()).error).toBe("space_access_required");

    // Revoking a PAT immediately blocks download-url on /api/files/*
    const patRes = await ctx.post("/api/tokens", { name: "revoke-test-pat", scopes: ["ledger:read", "ledger:write"] }, owner);
    const createdPat = await patRes.json<{ id: string; token: string }>();
    const patDlOk = await ctx.seam.fetch(`/api/files/${f1.file.id}/download-url`, {
      method: "GET",
      headers: { Authorization: `Bearer ${createdPat.token}` },
    });
    expect(patDlOk.status).toBe(200);

    expect((await ctx.del(`/api/tokens/${createdPat.id}`, owner)).status).toBe(204);
    const patDlRevoked = await ctx.seam.fetch(`/api/files/${f1.file.id}/download-url`, {
      method: "GET",
      headers: { Authorization: `Bearer ${createdPat.token}` },
    });
    expect(patDlRevoked.status).toBe(401);
  });

  it("P1-1 regression: draft Reimbursement deletion cleanly handles unused/expired tickets, pending uploads, deleted attachments, and blocks active/finalizing attachments with 409", async () => {
    const ctx = await setup();
    const admin = await ctx.login("github-p1-draft-admin");
    const entities = await ctx.seedLedgerEntities(admin);
    const mcpPat = await ctx.createPat(admin);
    const base = `/api/spaces/${admin.spaceId}/reimbursements`;

    async function createDraft(title: string): Promise<string> {
      const res = await ctx.post(
        base,
        {
          title,
          items: [{ order_item_id: entities.orderItemId, claimed_base_cents: 1_000 }],
        },
        admin,
      );
      expect(res.status, await res.clone().text()).toBe(201);
      return (await res.json<{ reimbursement: ReimbursementRecord }>()).reimbursement.id;
    }

    // 1a. Draft with an UNUSED (still unexpired) MCP upload_ticket -> DELETE succeeds (204), ticket removed
    const draftUnused = await createDraft("草稿-未使用票据");
    const unusedTicketRes = await ctx.mcpCall(mcpPat, "tools/call", {
      name: "request_attachment_upload",
      arguments: { action: "create_ticket", target_type: "reimbursement", target_id: draftUnused },
    });
    expect(unusedTicketRes.status).toBe(200);
    const unusedUrl = (
      await unusedTicketRes.json<{ result: { structuredContent: CreateUploadTicketResult } }>()
    ).result.structuredContent.upload_url;
    const unusedRawTicket = new URL(unusedUrl).searchParams.get("ticket")!;

    const delUnused = await ctx.del(`${base}/${draftUnused}`, admin);
    expect(delUnused.status, await delUnused.clone().text()).toBe(204);
    // Deleted ticket can no longer be inspected/claimed
    const inspectAfterDel = await ctx.post(
      "/api/web/files/inspect-ticket",
      { ticket: unusedRawTicket },
      admin,
    );
    expect(inspectAfterDel.status).toBe(404);

    // 1b. Draft with an EXPIRED unused upload_ticket -> MCP manage_reimbursement delete succeeds
    const draftExpired = await createDraft("草稿-已过期票据");
    const expTicketRes = await ctx.mcpCall(mcpPat, "tools/call", {
      name: "request_attachment_upload",
      arguments: { action: "create_ticket", target_type: "reimbursement", target_id: draftExpired },
    });
    expect(expTicketRes.status).toBe(200);
    ctx.seam.clock.advanceByMinutes(20);

    const mcpDelExpired = await ctx.mcpCall(mcpPat, "tools/call", {
      name: "manage_reimbursement",
      arguments: { action: "delete", reimbursement_id: draftExpired },
    });
    expect(mcpDelExpired.status).toBe(200);
    const mcpDelExpiredBody = await mcpDelExpired.json<{
      result: { isError: boolean; structuredContent: { deleted_reimbursement_id: string } };
    }>();
    expect(mcpDelExpiredBody.result.isError).toBe(false);
    expect(mcpDelExpiredBody.result.structuredContent.deleted_reimbursement_id).toBe(draftExpired);

    // 1c. Draft with an abandoned pending upload -> DELETE succeeds (204), expires pending file & schedules GC
    const draftPending = await createDraft("草稿-待确认预占");
    const pendingPresign = await ctx.post(
      "/api/web/files/presign",
      {
        space_id: admin.spaceId,
        target_type: "reimbursement",
        target_id: draftPending,
        filename: "abandoned-invoice.pdf",
        mime_type: "application/pdf",
        size_bytes: PDF_BYTES.byteLength,
      },
      admin,
    );
    expect(pendingPresign.status).toBe(201);
    const pendingData = await pendingPresign.json<PresignedUploadResponse>();
    await ctx.storage.executePresignedPut(pendingData.upload.url, pendingData.upload.headers, PDF_BYTES);
    const pendingStagingKey = `spaces/${admin.spaceId}/staging/${pendingData.file.id}`;
    expect(ctx.storage.has(pendingStagingKey)).toBe(true);

    const delPending = await ctx.del(`${base}/${draftPending}`, admin);
    expect(delPending.status, await delPending.clone().text()).toBe(204);
    const expiredPendingFile = await ctx.seam.db
      .prepare("SELECT status FROM files WHERE id = ?")
      .bind(pendingData.file.id)
      .first<{ status: string }>();
    expect(expiredPendingFile?.status).toBe("expired");
    // Advance past PUT TTL + 5m grace -> GC cleans the staging object cleanly
    ctx.seam.clock.advanceByMinutes(10);
    const pendingGc = await runFileGc(ctx.seam.db, ctx.seam.clock, ctx.storage);
    expect(pendingGc.succeeded).toBeGreaterThanOrEqual(1);
    expect(ctx.storage.has(pendingStagingKey)).toBe(false);

    // 2 & 3a. Draft with an ACTIVE attachment -> DELETE returns 409 reimbursement_has_attachments (Web + MCP);
    // after deleting the active attachment (even before GC runs), DELETE succeeds (204) and GC still cleans R2!
    const draftActive = await createDraft("草稿-已挂载发票");
    const activePresign = await ctx.post(
      "/api/web/files/presign",
      {
        space_id: admin.spaceId,
        target_type: "reimbursement",
        target_id: draftActive,
        filename: "invoice.pdf",
        mime_type: "application/pdf",
        size_bytes: PDF_BYTES.byteLength,
      },
      admin,
    );
    expect(activePresign.status).toBe(201);
    const activeData = await activePresign.json<PresignedUploadResponse>();
    await ctx.storage.executePresignedPut(activeData.upload.url, activeData.upload.headers, PDF_BYTES);
    expect((await ctx.post(`/api/web/files/${activeData.file.id}/confirm`, {}, admin)).status).toBe(200);
    const activeFinalKey = `spaces/${admin.spaceId}/final/${activeData.file.id}`;
    expect(ctx.storage.has(activeFinalKey)).toBe(true);

    // Blocked via Web REST with explicit 409 reimbursement_has_attachments (NOT 500)
    const blockedWeb = await ctx.del(`${base}/${draftActive}`, admin);
    expect(blockedWeb.status).toBe(409);
    expect((await blockedWeb.json<{ error: string }>()).error).toBe("reimbursement_has_attachments");

    // Blocked via MCP with structured error reimbursement_has_attachments
    const blockedMcp = await ctx.mcpCall(mcpPat, "tools/call", {
      name: "manage_reimbursement",
      arguments: { action: "delete", reimbursement_id: draftActive },
    });
    expect(blockedMcp.status).toBe(200);
    const blockedMcpBody = await blockedMcp.json<{
      result: { isError: boolean; structuredContent: { error: string } };
    }>();
    expect(blockedMcpBody.result.isError).toBe(true);
    expect(blockedMcpBody.result.structuredContent.error).toBe("reimbursement_has_attachments");

    // Delete the attachment -> historical upload_ticket(used_at IS NOT NULL) still references draftActive
    expect((await ctx.del(`/api/web/files/${activeData.file.id}`, admin)).status).toBe(200);

    // Now deleting the draft succeeds (204) even while file is still `deleting`, and GC finishes deleting R2!
    const delAfterFileDelete = await ctx.del(`${base}/${draftActive}`, admin);
    expect(delAfterFileDelete.status, await delAfterFileDelete.clone().text()).toBe(204);

    await runFileGc(ctx.seam.db, ctx.seam.clock, ctx.storage);
    expect(ctx.storage.has(activeFinalKey)).toBe(false);
    const deletedFileRow = await ctx.seam.db
      .prepare("SELECT status FROM files WHERE id = ?")
      .bind(activeData.file.id)
      .first<{ status: string }>();
    expect(deletedFileRow?.status).toBe("deleted");

    // 3b. Draft with an in-flight FINALIZING attachment -> blocked with 409 reimbursement_has_attachments
    const draftFinalizing = await createDraft("草稿-定稿中附件");
    const finPresign = await ctx.post(
      "/api/web/files/presign",
      {
        space_id: admin.spaceId,
        target_type: "reimbursement",
        target_id: draftFinalizing,
        filename: "inflight.jpg",
        mime_type: "image/jpeg",
        size_bytes: JPEG_BYTES.byteLength,
      },
      admin,
    );
    const finData = await finPresign.json<PresignedUploadResponse>();
    await ctx.storage.executePresignedPut(finData.upload.url, finData.upload.headers, JPEG_BYTES);
    ctx.storage.onCopyObject = async () => {
      throw new ObjectStorageError("timeout", "in-flight copy stalled", 504);
    };
    expect((await ctx.post(`/api/web/files/${finData.file.id}/confirm`, {}, admin)).status).toBe(504);
    ctx.storage.onCopyObject = undefined;

    const blockedFin = await ctx.del(`${base}/${draftFinalizing}`, admin);
    expect(blockedFin.status).toBe(409);
    expect((await blockedFin.json<{ error: string }>()).error).toBe("reimbursement_has_attachments");

    // After finalizing expires & GC marks it expired, deleting draft succeeds cleanly (204)
    ctx.seam.clock.advanceByMinutes(5);
    await runFileGc(ctx.seam.db, ctx.seam.clock, ctx.storage);
    const delAfterFinExpired = await ctx.del(`${base}/${draftFinalizing}`, admin);
    expect(delAfterFinExpired.status, await delAfterFinExpired.clone().text()).toBe(204);
  });
});
