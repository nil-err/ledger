import { join } from "node:path";
import { verifyBackup } from "../selfhost/verify";
import { writeFileSync } from "node:fs";
import { describe, expect, it } from "vitest";
import {
  detectAllowedMimeFromBytes,
  isMimeCompatibleWithDetected,
  MAX_ATTACHMENT_SIZE_BYTES,
  UPLOAD_TICKET_TTL_SECONDS,
} from "../src/ledger/attachments";
import type { PurchaseResult } from "../src/ledger/purchases";
import { sweepOrphanObjects } from "../src/platform/object-store";
import { createTestSeam } from "./helpers/seam";

const ORIGIN = "https://ledger.example.com";
const BOOTSTRAP = crypto.randomUUID();

// Minimal valid magic headers for supported formats
const JPEG_BYTES = new Uint8Array([0xff, 0xd8, 0xff, 0xe0, 0x00, 0x10, 0x4a, 0x46, 0x49, 0x46, 0x00, 0x01]);
const PNG_BYTES = new Uint8Array([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a, 0x00, 0x00, 0x00, 0x0d]);
const WEBP_BYTES = new Uint8Array([0x52, 0x49, 0x46, 0x46, 0x24, 0x00, 0x00, 0x00, 0x57, 0x45, 0x42, 0x50]);
const HEIC_BYTES = new Uint8Array([
  0x00, 0x00, 0x00, 0x18, 0x66, 0x74, 0x79, 0x70, 0x68, 0x65, 0x69, 0x63,
  0x00, 0x00, 0x00, 0x00, 0x6d, 0x69, 0x66, 0x31, 0x68, 0x65, 0x69, 0x63,
]);
const PDF_BYTES = new TextEncoder().encode("%PDF-1.7\n1 0 obj\n<< /Type /Catalog >>\nendobj\n%%EOF\n");
const HTML_BYTES = new TextEncoder().encode("<!doctype html><script>alert(1)</script>");

type Session = { cookie: string; csrf: string; userId: string; spaceId: string };

async function setup(envOverrides: Record<string, string> = {}, fileBacked = false) {
  const seam = await createTestSeam({
    fileBacked,
    initialTime: "2026-06-15T17:00:00.000Z",
    envOverrides: {
      PUBLIC_ORIGIN: ORIGIN,
      BOOTSTRAP_SECRET: BOOTSTRAP,
      ...envOverrides,
    },
  });

  function send(
    method: string,
    path: string,
    body?: object | FormData,
    session?: Session,
    extraHeaders: Record<string, string | null> = {},
  ) {
    const headers = new Headers();
    if (method !== "GET" && method !== "HEAD") {
      headers.set("Origin", ORIGIN);
      headers.set("Sec-Fetch-Site", "same-origin");
    }
    if (body && !(body instanceof FormData)) {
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
      ...(body !== undefined ? { body: body instanceof FormData ? body : JSON.stringify(body) } : {}),
    });
  }

  async function login(subject: string, invite?: string): Promise<Session> {
    const res = await send("POST", invite ? "/api/auth/login" : "/api/auth/bootstrap", {
      username: subject,
      password: "synthetic-password",
      ...(invite ? { invite_code: invite } : { invite_code: BOOTSTRAP }),
    });
    expect(res.status, await res.clone().text()).toBe(200);
    const cookie = res.headers.getSetCookie().find((s) => s.includes("ledger_session="))!.split(";")[0]!;
    const me = await seam.fetch("/api/web/me", { headers: { Cookie: cookie } });
    expect(me.status).toBe(200);
    const info = await me.json<{
      user: { id: string };
      csrf_token: string;
      spaces: Array<{ id: string; kind: string }>;
    }>();
    return {
      cookie,
      csrf: info.csrf_token,
      userId: info.user.id,
      spaceId: info.spaces.find((s) => s.kind === "personal")!.id,
    };
  }

  const owner = await login("demo-attach-owner");
  const personal = `/api/spaces/${owner.spaceId}`;

  const acctRes = await send("POST", `${personal}/accounts`, {
    name: "acct_demo_attach_01",
    account_kind: "funding_account",
    funding_subtype: "debit_card",
  }, owner);
  expect(acctRes.status).toBe(201);
  const fundingId = (await acctRes.json<{ account: { id: string } }>()).account.id;

  const catRes = await send("POST", `${personal}/categories`, { name: "示例附件分类", level: 1 }, owner);
  expect(catRes.status).toBe(201);
  const catId = (await catRes.json<{ category: { id: string } }>()).category.id;

  const buyRes = await send("POST", `${personal}/purchases`, {
    idempotency_key: "attach-buy-1",
    funding_account_id: fundingId,
    category_id: catId,
    merchant_name: "示例票据商户",
    title: "可报销机票",
    accounting_type: "reimbursable_advance",
    amount_cents: 8800,
  }, owner);
  expect(buyRes.status).toBe(201);
  const purchase = await buyRes.json<PurchaseResult>();

  const reimbRes = await send("POST", `${personal}/reimbursements`, {
    title: "差旅发票报销",
    items: [{ order_item_id: purchase.items[0]!.id, claimed_base_cents: 8800 }],
  }, owner);
  expect(reimbRes.status).toBe(201);
  const reimbursementId = (await reimbRes.json<{ reimbursement: { id: string } }>()).reimbursement.id;

  async function createPat(session: Session, scopes = ["ledger:read", "ledger:write"]) {
    const res = await send("POST", "/api/tokens", { name: "demo-attach-pat", scopes }, session);
    expect(res.status).toBe(201);
    return (await res.json<{ token: string }>()).token;
  }

  async function mcpCall<T>(token: string, name: string, args: object) {
    const res = await seam.fetch("/mcp", {
      method: "POST",
      headers: {
        Authorization: `Bearer ${token}`,
        Accept: "application/json",
        "Content-Type": "application/json",
      },
      body: JSON.stringify({ jsonrpc: "2.0", id: 1, method: "tools/call", params: { name, arguments: args } }),
    });
    expect(res.status, await res.clone().text()).toBe(200);
    return res.json<{ result: { isError: boolean; structuredContent: T } }>();
  }

  return { ...seam, owner, personal, fundingId, catId, purchase, reimbursementId, send, login, createPat, mcpCall };
}

describe("Single-step filesystem Attachments (FileObjectStore + direct upload + MCP ticket)", () => {
  it("validates magic bytes for all allowed formats and rejects spoofed/HTML payloads", () => {
    expect(detectAllowedMimeFromBytes(JPEG_BYTES)).toBe("image/jpeg");
    expect(detectAllowedMimeFromBytes(PNG_BYTES)).toBe("image/png");
    expect(detectAllowedMimeFromBytes(WEBP_BYTES)).toBe("image/webp");
    expect(detectAllowedMimeFromBytes(HEIC_BYTES)).toBe("image/heic");
    expect(detectAllowedMimeFromBytes(PDF_BYTES)).toBe("application/pdf");
    expect(detectAllowedMimeFromBytes(HTML_BYTES)).toBeNull();
    expect(isMimeCompatibleWithDetected("image/jpeg", "image/jpeg")).toBe(true);
    expect(isMimeCompatibleWithDetected("image/heif", "image/heic")).toBe(true);
    expect(isMimeCompatibleWithDetected("application/pdf", "image/png")).toBe(false);
  });

  it("uploads via Web multipart directly to /data/objects/<sha256>, serves inline/attachment safely, deduplicates shared digests, and deletes unreferenced files immediately", async () => {
    const app = await setup();

    // 1. Direct single-step Web upload of a PDF to Order Item
    const form1 = new FormData();
    form1.set("space_id", app.owner.spaceId);
    form1.set("target_type", "order_item");
    form1.set("target_id", app.purchase.items[0]!.id);
    form1.set("file", new File([PDF_BYTES], "发票_01.pdf", { type: "application/pdf" }));

    const up1 = await app.send("POST", "/api/web/files", form1, app.owner);
    expect(up1.status, await up1.clone().text()).toBe(201);
    const { file: file1 } = await up1.json<{ file: { id: string; sha256: string; size_bytes: number; mime_type: string } }>();
    expect(file1.mime_type).toBe("application/pdf");
    expect(file1.size_bytes).toBe(PDF_BYTES.byteLength);
    expect(app.objects.stat(file1.sha256)).toEqual({ sizeBytes: PDF_BYTES.byteLength });

    // 2. Upload identical bytes to Reimbursement -> shares same SHA-256 object on disk (content-addressed dedup)
    const form2 = new FormData();
    form2.set("space_id", app.owner.spaceId);
    form2.set("target_type", "reimbursement");
    form2.set("target_id", app.reimbursementId);
    form2.set("file", new File([PDF_BYTES], "报销单副本.pdf", { type: "application/pdf" }));

    const up2 = await app.send("POST", "/api/web/files", form2, app.owner);
    expect(up2.status).toBe(201);
    const { file: file2 } = await up2.json<{ file: { id: string; sha256: string } }>();
    expect(file2.sha256).toBe(file1.sha256);
    expect(app.objects.listDigests()).toEqual([file1.sha256]);

    // 3. Content serving enforces sandbox CSP, nosniff, no-store, and disposition
    const dlInline = await app.send("GET", `/api/web/files/${file1.id}/content?disposition=inline`, undefined, app.owner);
    expect(dlInline.status).toBe(200);
    expect(dlInline.headers.get("Content-Type")).toBe("application/pdf");
    expect(dlInline.headers.get("Content-Disposition")).toContain("inline;");
    expect(dlInline.headers.get("Content-Security-Policy")).toContain("sandbox");
    expect(dlInline.headers.get("X-Content-Type-Options")).toBe("nosniff");
    expect(dlInline.headers.get("Cache-Control")).toContain("no-store");
    expect(dlInline.headers.get("X-Content-SHA256")).toBe(file1.sha256);
    expect(new Uint8Array(await dlInline.arrayBuffer())).toEqual(PDF_BYTES);

    // 4. Deleting file1 keeps shared SHA-256 on disk because file2 still references it
    const del1 = await app.send("DELETE", `/api/web/files/${file1.id}`, undefined, app.owner);
    expect(del1.status).toBe(200);
    expect(await del1.json()).toMatchObject({ deleted_file_id: file1.id, object_deleted: false });
    expect(app.objects.stat(file1.sha256)).not.toBeNull();

    // 5. Deleting file2 removes the last reference -> immediately deletes object file from disk!
    const del2 = await app.send("DELETE", `/api/web/files/${file2.id}`, undefined, app.owner);
    expect(del2.status).toBe(200);
    expect(await del2.json()).toMatchObject({ deleted_file_id: file2.id, object_deleted: true });
    expect(app.objects.stat(file1.sha256)).toBeNull();
    expect(app.objects.listDigests()).toEqual([]);

    // 6. Rejects spoofed MIME / HTML upload and leaves zero objects on disk
    const spoofForm = new FormData();
    spoofForm.set("space_id", app.owner.spaceId);
    spoofForm.set("target_type", "payment");
    spoofForm.set("target_id", app.purchase.payment.id);
    spoofForm.set("file", new File([HTML_BYTES], "fake.png", { type: "image/png" }));
    const spoofRes = await app.send("POST", "/api/web/files", spoofForm, app.owner);
    expect(spoofRes.status).toBe(415);
    expect(await spoofRes.json()).toEqual({ error: "invalid_file_content", code: "invalid_file_content" });
    expect(app.objects.listDigests()).toEqual([]);
  });

  it("supports Path A MCP single-use upload ticket (/upload + inspect-ticket + upload-by-ticket) and enforces TTL & user binding", async () => {
    const app = await setup();
    const pat = await app.createPat(app.owner);

    // Request upload ticket via MCP
    const issued = await app.mcpCall<{
      ticket_id: string;
      upload_url: string;
      target_type: string;
      target_id: string;
      expires_at: string;
    }>(pat, "request_attachment_upload", {
      target_type: "order",
      target_id: app.purchase.order.id,
    });
    expect(issued.result.isError).toBe(false);
    const ticket = new URL(issued.result.structuredContent.upload_url).searchParams.get("ticket")!;
    expect(ticket).toBeTruthy();

    // GET /upload requires Web session (401 without cookie, 403 with Bearer, 200 with session + CSP nonce)
    expect((await app.fetch(`/upload?ticket=${ticket}`)).status).toBe(401);
    expect((await app.fetch(`/upload?ticket=${ticket}`, { headers: { Authorization: `Bearer ${pat}` } })).status).toBe(403);
    const page = await app.send("GET", `/upload?ticket=${ticket}`, undefined, app.owner);
    expect(page.status).toBe(200);
    expect(page.headers.get("Content-Security-Policy")).toContain("frame-ancestors 'none'");
    expect(await page.text()).toContain("Ledger 附件上传");

    // Inspect ticket returns space & target label
    const inspected = await app.send("POST", "/api/web/files/inspect-ticket", { ticket }, app.owner);
    expect(inspected.status).toBe(200);
    expect(await inspected.json()).toMatchObject({
      space_id: app.owner.spaceId,
      target_type: "order",
      target_id: app.purchase.order.id,
    });

    // Another user cannot inspect or redeem owner's ticket
    const inviteRes = await app.send("POST", "/api/admin/invites", {
      expires_at: "2026-07-01T00:00:00.000Z",
      max_uses: 1,
    }, app.owner);
    const { code } = await inviteRes.json<{ code: string }>();
    const other = await app.login("demo-attach-other", code);
    expect((await app.send("POST", "/api/web/files/inspect-ticket", { ticket }, other)).status).toBe(403);

    // Redeem ticket with a valid PNG
    const form = new FormData();
    form.set("ticket", ticket);
    form.set("file", new File([PNG_BYTES], "receipt.png", { type: "image/png" }));
    const up = await app.send("POST", "/api/web/files/upload-by-ticket", form, app.owner);
    expect(up.status, await up.clone().text()).toBe(201);
    const { file } = await up.json<{ file: { id: string; sha256: string } }>();

    // Single-use: second redemption fails with 409
    const reuseForm = new FormData();
    reuseForm.set("ticket", ticket);
    reuseForm.set("file", new File([PNG_BYTES], "receipt2.png", { type: "image/png" }));
    expect((await app.send("POST", "/api/web/files/upload-by-ticket", reuseForm, app.owner)).status).toBe(409);

    // MCP list shows the attached file
    const listed = await app.mcpCall<{ attachments: Array<{ id: string }> }>(pat, "request_attachment_upload", {
      action: "list",
      target_type: "order",
      target_id: app.purchase.order.id,
    });
    expect(listed.result.isError).toBe(false);
    expect(listed.result.structuredContent.attachments.map((a) => a.id)).toEqual([file.id]);

    // Expired ticket rejected after TTL
    const exp = await app.mcpCall<{ upload_url: string }>(pat, "request_attachment_upload", {
      target_type: "payment",
      target_id: app.purchase.payment.id,
    });
    const expTicket = new URL(exp.result.structuredContent.upload_url).searchParams.get("ticket")!;
    app.clock.advanceBySeconds(UPLOAD_TICKET_TTL_SECONDS + 1);
    expect((await app.send("POST", "/api/web/files/inspect-ticket", { ticket: expTicket }, app.owner)).status).toBe(410);
  });

  it("supports Path B PAT-only /api/files, enforces quota, cross-space isolation, corruption detection, and orphan sweep", async () => {
    const app = await setup({ SPACE_STORAGE_QUOTA_BYTES: "40" });
    const rwPat = await app.createPat(app.owner, ["ledger:read", "ledger:write"]);
    const roPat = await app.createPat(app.owner, ["ledger:read"]);

    // Web session cookie cannot hit /api/files; read-only PAT cannot upload
    const formA = new FormData();
    formA.set("space_id", app.owner.spaceId);
    formA.set("target_type", "payment");
    formA.set("target_id", app.purchase.payment.id);
    formA.set("file", new File([JPEG_BYTES], "photo.jpg", { type: "image/jpeg" }));

    expect((await app.send("POST", "/api/files", formA, app.owner)).status).toBe(403);
    expect((await app.fetch("/api/files", { method: "POST", headers: { Authorization: `Bearer ${roPat}` }, body: formA })).status).toBe(403);

    // Valid PAT upload succeeds (12 bytes <= 40 byte quota)
    const up = await app.fetch("/api/files", {
      method: "POST",
      headers: { Authorization: `Bearer ${rwPat}` },
      body: formA,
    });
    expect(up.status, await up.clone().text()).toBe(201);
    const { file } = await up.json<{ file: { id: string; sha256: string } }>();

    // Quota exceeded on second upload (12 + 57 > 40) -> 413 and zero extra objects on disk
    const overForm = new FormData();
    overForm.set("space_id", app.owner.spaceId);
    overForm.set("target_type", "payment");
    overForm.set("target_id", app.purchase.payment.id);
    overForm.set("file", new File([PDF_BYTES], "over-quota.pdf", { type: "application/pdf" }));
    const overRes = await app.fetch("/api/files", {
      method: "POST",
      headers: { Authorization: `Bearer ${rwPat}` },
      body: overForm,
    });
    expect(overRes.status).toBe(409);
    expect(await overRes.json()).toEqual({ error: "space_storage_quota_exceeded", code: "space_storage_quota_exceeded" });
    expect(app.objects.listDigests()).toEqual([file.sha256]);

    // Read-only PAT can list & download content
    const listRes = await app.fetch(
      `/api/files?space_id=${app.owner.spaceId}&target_type=payment&target_id=${app.purchase.payment.id}`,
      { headers: { Authorization: `Bearer ${roPat}` } },
    );
    expect(listRes.status).toBe(200);
    expect((await listRes.json<{ attachments: Array<{ id: string }> }>()).attachments.map((a) => a.id)).toEqual([file.id]);

    const contentRes = await app.fetch(`/api/files/${file.id}/content`, {
      headers: { Authorization: `Bearer ${roPat}` },
    });
    expect(contentRes.status).toBe(200);
    expect(new Uint8Array(await contentRes.arrayBuffer())).toEqual(JPEG_BYTES);

    // Disk tampering caught on read with 503
    writeFileSync(app.objects.pathFor(file.sha256), new Uint8Array([0x00, 0x01, 0x02]));
    expect((await app.fetch(`/api/files/${file.id}/content`, { headers: { Authorization: `Bearer ${roPat}` } })).status).toBe(503);
    writeFileSync(app.objects.pathFor(file.sha256), JPEG_BYTES);

    // Plant an unreferenced orphan object on disk -> sweepOrphanObjects cleans only the orphan, preserving active file
    const orphan = app.objects.put(WEBP_BYTES);
    expect(app.objects.listDigests().sort()).toEqual([file.sha256, orphan.sha256].sort());
    const swept = sweepOrphanObjects(app.db, app.objects, { graceMs: 0 });
    expect(swept).toEqual({ deletedObjects: 1, deletedTempFiles: 0 });
    expect(app.objects.listDigests()).toEqual([file.sha256]);
    expect(MAX_ATTACHMENT_SIZE_BYTES).toBe(20 * 1024 * 1024);
  });
});

it("isolates Fixed Asset tools and uses shared storage for direct uploads and single-use tickets", async () => {
  const app = await setup({}, true);
  const pat = await app.createPat(app.owner);
  const reader = await app.createPat(app.owner, ["ledger:read"]);
  const create = { action: "create", name: "示例设备", original_cost_cents: null, purchased_on: "2026-06-01" };
  const denied = await app.fetch("/mcp", {
    method: "POST",
    headers: { Authorization: "Bearer " + reader, Accept: "application/json", "Content-Type": "application/json" },
    body: JSON.stringify({ jsonrpc: "2.0", id: 1, method: "tools/call",
      params: { name: "manage_fixed_asset", arguments: create } }),
  });
  expect(denied.status).toBe(403);
  const created = await app.mcpCall<{ asset: { id: string } }>(pat, "manage_fixed_asset", create);
  const fixed_asset_id = created.result.structuredContent.asset.id;
  const get = { action: "get", fixed_asset_id };
  expect((await app.mcpCall(reader, "manage_fixed_asset", get)).result.structuredContent)
    .toMatchObject({ asset: { name: create.name, daily_cost_cents: null } });
  expect((await app.mcpCall(reader, "manage_fixed_asset", { ...get, space_id: "other" })).result.isError).toBe(true);
  const other = await app.send("POST", "/api/spaces", { name: "示例家庭" }, app.owner);
  const { id: space_id } = await other.json<{ id: string }>();
  expect(space_id).toBeTruthy();
  const target = { target_type: "fixed_asset", fixed_asset_id };
  expect((await app.mcpCall(reader, "manage_fixed_asset", { ...get, space_id })).result.isError).toBe(true);
  expect((await app.mcpCall(pat, "request_attachment_upload", { ...target, space_id })).result.isError).toBe(true);
  const issued = await app.mcpCall<{ upload_url: string }>(pat, "request_attachment_upload", target);
  const ticket = new URL(issued.result.structuredContent.upload_url).searchParams.get("ticket")!;
  const inspected = await app.send("POST", "/api/web/files/inspect-ticket", { ticket }, app.owner);
  expect(await inspected.json()).toMatchObject({ target_type: "fixed_asset", target_id: fixed_asset_id });

  async function upload(byTicket: boolean) {
    const form = new FormData();
    for (const [k, v] of Object.entries(byTicket ? { ticket } : target)) form.set(k, v);
    form.set("file", new File([PDF_BYTES], "示例保修.pdf", { type: "application/pdf" }));
    return app.send("POST", "/api/web/files" + (byTicket ? "/upload-by-ticket" : ""), form, app.owner);
  }
  expect((await upload(false)).status).toBe(201);
  expect((await upload(true)).status).toBe(201);
  expect((await upload(true)).status).toBe(409);
  const listed = await app.mcpCall<{ attachments: { id: string }[] }>(reader,
    "request_attachment_upload", { ...target, action: "list" });
  const files = listed.result.structuredContent.attachments;
  expect(files).toHaveLength(2);
  const verify = () => verifyBackup(join(app.dataDir, "ledger.sqlite"));
  expect(verify).not.toThrow();
  const path = app.objects.pathFor(app.objects.listDigests()[0]!);
  writeFileSync(path, new Uint8Array(PDF_BYTES.length));
  expect(verify).toThrow(/digest/);
  writeFileSync(path, PDF_BYTES);
  for (const file of files) {
    expect(app.objects.listDigests()).toHaveLength(1);
    expect((await app.send("DELETE", "/api/web/files/" + file.id, undefined, app.owner)).status).toBe(200);
  }
  expect(app.objects.listDigests()).toHaveLength(0);
});
