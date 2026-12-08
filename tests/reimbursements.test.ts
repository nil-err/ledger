import { reset } from "cloudflare:test";
import { afterEach, describe, expect, it } from "vitest";
import { hashToken, randomToken } from "../src/auth/crypto";
import type { PurchaseResult } from "../src/ledger/purchases";
import type { QueryLedgerResult, SpendingSummaryResult } from "../src/ledger/queries";
import type { AdjustAllocationResult, RefundResult } from "../src/ledger/refunds";
import type {
  CancelAdjustmentResult,
  ListReimbursementsResult,
  RecordAdjustmentResult,
  RecordPayoutResult,
  ReimbursementRecord,
} from "../src/ledger/reimbursements";
import { applyMigrations, isForeignKeysEnabled } from "../src/platform/d1";
import { FakeExternalOAuth } from "./helpers/fake-external-oauth";
import { createTestSeam } from "./helpers/seam";

const ORIGIN = "https://ledger.example.com";
const RESOURCE = `${ORIGIN}/mcp`;
const REDIRECT = "http://127.0.0.1:43210/callback";
const BOOTSTRAP = "demo-t9-bootstrap-secret";
const JWT_SECRET = "demo-t9-jwt-signing-secret-value";

type Session = {
  cookie: string;
  csrf: string;
  userId: string;
  spaceId: string;
};

type PurchaseResponse = PurchaseResult & { idempotent_replay: boolean };
type RefundResponse = RefundResult & { idempotent_replay: boolean };
type PayoutResponse = RecordPayoutResult & { idempotent_replay: boolean };

async function setup(initialTime = "2026-06-15T17:00:00.000Z") {
  const idp = new FakeExternalOAuth();
  const seam = await createTestSeam({
    upToPrefix: "0008",
    initialTime,
    externalOAuth: idp,
    envOverrides: {
      PUBLIC_ORIGIN: ORIGIN,
      BOOTSTRAP_SECRET: BOOTSTRAP,
      JWT_SIGNING_SECRET: JWT_SECRET,
    },
  });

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
  const patch = (path: string, data: object, session?: Session, extra: Record<string, string | null> = {}) =>
    send("PATCH", path, data, session, extra);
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

  async function createAccount(
    spacePath: string,
    payload: Record<string, unknown>,
    session: Session,
  ): Promise<string> {
    const res = await post(`${spacePath}/accounts`, payload, session);
    expect(res.status, await res.clone().text()).toBe(201);
    return (await res.json<{ account: { id: string } }>()).account.id;
  }

  async function createCategory(
    spacePath: string,
    payload: Record<string, unknown>,
    session: Session,
  ): Promise<string> {
    const res = await post(`${spacePath}/categories`, payload, session);
    expect(res.status, await res.clone().text()).toBe(201);
    return (await res.json<{ category: { id: string } }>()).category.id;
  }

  async function createPat(session: Session, scopes: string[] = ["ledger:read", "ledger:write"]) {
    const res = await post("/api/tokens", { name: "demo-t9-pat", scopes }, session);
    expect(res.status, await res.clone().text()).toBe(201);
    return (await res.json<{ token: string }>()).token;
  }

  async function issueOAuthJwt(session: Session, scope: string): Promise<string> {
    const regRes = await seam.fetch("/oauth/register", {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({
        client_name: "demo-t9-mcp-client",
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
      scope,
      response_type: "code",
      code_challenge: await hashToken(verifier),
      code_challenge_method: "S256",
      state: "demo-t9-state",
    });
    const authRes = await seam.fetch(`/oauth/authorize?${params.toString()}`, {
      method: "POST",
      headers: {
        Origin: ORIGIN,
        "Sec-Fetch-Site": "same-origin",
        Cookie: session.cookie,
        "X-CSRF-Token": session.csrf,
      },
      body: new URLSearchParams({ decision: "approve" }),
    });
    expect(authRes.status, await authRes.clone().text()).toBe(303);
    const code = new URL(authRes.headers.get("Location")!).searchParams.get("code")!;

    const tokRes = await seam.fetch("/oauth/token", {
      method: "POST",
      body: new URLSearchParams({
        grant_type: "authorization_code",
        client_id,
        code,
        redirect_uri: REDIRECT,
        resource: RESOURCE,
        code_verifier: verifier,
      }),
    });
    expect(tokRes.status, await tokRes.clone().text()).toBe(200);
    return (await tokRes.json<{ access_token: string }>()).access_token;
  }

  async function mcpRpc(token: string, body: object) {
    return seam.fetch("/mcp", {
      method: "POST",
      headers: {
        Authorization: `Bearer ${token}`,
        Accept: "application/json",
        "Content-Type": "application/json",
      },
      body: JSON.stringify(body),
    });
  }

  async function mcpCall<T>(token: string, name: string, args: object = {}) {
    const res = await mcpRpc(token, {
      jsonrpc: "2.0",
      id: 1,
      method: "tools/call",
      params: { name, arguments: args },
    });
    expect(res.status, await res.clone().text()).toBe(200);
    return res.json<{ result: { isError: boolean; structuredContent: T } }>();
  }

  const owner = await login("demo-t9-owner");
  const personal = `/api/spaces/${owner.spaceId}`;
  const fundingId = await createAccount(
    personal,
    { name: "acct_demo_debit_01", account_kind: "funding_account", funding_subtype: "debit_card" },
    owner,
  );
  const channelId = await createAccount(
    personal,
    { name: "acct_demo_channel_01", account_kind: "payment_channel" },
    owner,
  );
  const categoryId = await createCategory(personal, { name: "示例差旅", level: 1 }, owner);
  const pat = await createPat(owner);

  async function recordPurchase(
    fields: Record<string, unknown>,
    spacePath = personal,
    session = owner,
    funding = fundingId,
    category = categoryId,
  ): Promise<PurchaseResponse> {
    const res = await post(
      `${spacePath}/purchases`,
      {
        funding_account_id: funding,
        category_id: category,
        merchant_name: "示例差旅商户",
        accounting_type: "reimbursable_advance",
        ...fields,
      },
      session,
    );
    expect(res.status, await res.clone().text()).toBe(201);
    return res.json<PurchaseResponse>();
  }

  return {
    ...seam,
    owner,
    personal,
    fundingId,
    channelId,
    categoryId,
    pat,
    get,
    post,
    patch,
    del,
    login,
    createAccount,
    createCategory,
    createPat,
    issueOAuthJwt,
    mcpRpc,
    mcpCall,
    recordPurchase,
  };
}

async function expectJson<T>(response: Response, status: number): Promise<T> {
  expect(response.status, await response.clone().text()).toBe(status);
  return response.json<T>();
}

async function expectError(response: Response, status: number, error: string) {
  expect(response.status, await response.clone().text()).toBe(status);
  expect(await response.json()).toEqual({ error });
}

afterEach(async () => {
  await reset();
});

describe("T9 reimbursements, partial payouts, LIFO over-reimbursement, next_claim_offset & two-basis summary", () => {
  it("applies 0001..0008 cleanly with exact 5 STRICT tables, 7 indexes, no T10+ tables, and preserves idempotency_records on upgrade", async () => {
    const idp = new FakeExternalOAuth();
    // First apply 0001..0007 and insert a historical idempotency_records row via record_purchase
    const seam = await createTestSeam({
      upToPrefix: "0007",
      initialTime: "2026-06-15T17:00:00.000Z",
      externalOAuth: idp,
      envOverrides: { PUBLIC_ORIGIN: ORIGIN, BOOTSTRAP_SECRET: BOOTSTRAP },
    });
    expect(seam.migrationResult?.applied).toHaveLength(7);

    // Bootstrap & seed one purchase before applying 0008 to prove idempotency_records data survives table rebuild
    const start = await seam.fetch("/api/auth/bootstrap", {
      method: "POST",
      headers: { "Content-Type": "application/json", Origin: ORIGIN, "Sec-Fetch-Site": "same-origin" },
      body: JSON.stringify({ provider: "github", secret: BOOTSTRAP }),
    });
    const { authorization_url } = await start.json<{ authorization_url: string }>();
    const cb = await seam.fetch(idp.authorize(authorization_url, "demo-upgrade-owner").toString(), {
      headers: { Cookie: start.headers.get("Set-Cookie")!.split(";")[0]! },
    });
    const cookie = cb.headers.getSetCookie().find((v) => v.includes("ledger_session="))!.split(";")[0]!;
    const me = await (await seam.fetch("/api/web/me", { headers: { Cookie: cookie } })).json<{
      csrf_token: string;
      spaces: Array<{ id: string; kind: string }>;
    }>();
    const spaceId = me.spaces.find((s) => s.kind === "personal")!.id;
    const h = {
      "Content-Type": "application/json",
      Origin: ORIGIN,
      "Sec-Fetch-Site": "same-origin",
      Cookie: cookie,
      "X-CSRF-Token": me.csrf_token,
    };
    const acctRes = await seam.fetch(`/api/spaces/${spaceId}/accounts`, {
      method: "POST",
      headers: h,
      body: JSON.stringify({ name: "acct_demo_upgrade", account_kind: "funding_account", funding_subtype: "debit_card" }),
    });
    const acctId = (await acctRes.json<{ account: { id: string } }>()).account.id;
    const catRes = await seam.fetch(`/api/spaces/${spaceId}/categories`, {
      method: "POST",
      headers: h,
      body: JSON.stringify({ name: "示例升级分类", level: 1 }),
    });
    const catId = (await catRes.json<{ category: { id: string } }>()).category.id;
    const buyRes = await seam.fetch(`/api/spaces/${spaceId}/purchases`, {
      method: "POST",
      headers: h,
      body: JSON.stringify({
        idempotency_key: "pre-t9-purchase",
        funding_account_id: acctId,
        category_id: catId,
        merchant_name: "示例商铺",
        amount_cents: 2500,
      }),
    });
    expect(buyRes.status).toBe(201);
    const preBuy = await buyRes.json<PurchaseResponse>();

    // Upgrade incrementally to 0008
    const upgradeRes = await applyMigrations(seam.db, seam.migrations, { upToPrefix: "0008" });
    expect(upgradeRes.applied).toEqual(["0008_t9_reimbursements.sql"]);
    expect(await isForeignKeysEnabled(seam.db)).toBe(true);

    // Pre-existing idempotency record is intact and replays cleanly
    const replayPre = await seam.fetch(`/api/spaces/${spaceId}/purchases`, {
      method: "POST",
      headers: h,
      body: JSON.stringify({
        idempotency_key: "pre-t9-purchase",
        funding_account_id: acctId,
        category_id: catId,
        merchant_name: "示例商铺",
        amount_cents: 2500,
      }),
    });
    expect(replayPre.status).toBe(200);
    expect((await replayPre.json<PurchaseResponse>()).idempotent_replay).toBe(true);

    // Exact 5 T9 tables present and zero T10/T12/T13 tables created
    const tables = await seam.db
      .prepare(`SELECT name, sql FROM sqlite_master WHERE type = 'table' ORDER BY name ASC`)
      .all<{ name: string; sql: string }>();
    const tableNames = tables.results.map((r) => r.name);
    for (const expected of [
      "reimbursements",
      "reimbursement_items",
      "reimbursement_payouts",
      "reimbursement_adjustments",
      "reimbursement_offset_applications",
    ]) {
      expect(tableNames).toContain(expected);
      const ddl = tables.results.find((r) => r.name === expected)!.sql;
      expect(ddl.toUpperCase()).toContain("STRICT");
    }
    for (const futureTable of [
      "files",
      "file_gc_jobs",
      "file_links",
      "upload_tickets",
      "assets",
      "asset_file_links",
      "asset_upload_tickets",
      "consumables",
      "consumable_logs",
    ]) {
      expect(tableNames).not.toContain(futureTable);
    }

    // Exact 7 T9 indexes present
    const indexes = await seam.db
      .prepare(`SELECT name FROM sqlite_master WHERE type = 'index' ORDER BY name ASC`)
      .all<{ name: string }>();
    const indexNames = indexes.results.map((r) => r.name);
    expect(indexNames).toEqual(
      expect.arrayContaining([
        "idx_reimbursements_space_status",
        "idx_reimb_items_order_item",
        "idx_reimb_payouts_item_paid",
        "idx_reimb_payouts_reimb",
        "idx_reimb_adj_reimb_item",
        "idx_reimb_adj_target",
        "idx_reimb_offset_app_payout",
      ]),
    );

    // Smoke-write a reimbursement + submit + payout on T1..T9 prefix
    const createRes = await seam.fetch(`/api/spaces/${spaceId}/reimbursements`, {
      method: "POST",
      headers: h,
      body: JSON.stringify({
        title: "冒烟测试报销单",
        items: [{ order_item_id: preBuy.items[0]!.id, claimed_base_cents: 2500 }],
      }),
    });
    expect(createRes.status, await createRes.clone().text()).toBe(201);
    const { reimbursement } = await createRes.json<{ reimbursement: ReimbursementRecord }>();
    const subRes = await seam.fetch(`/api/spaces/${spaceId}/reimbursements/${reimbursement.id}/submit`, {
      method: "POST",
      headers: h,
    });
    expect(subRes.status, await subRes.clone().text()).toBe(200);
    const payRes = await seam.fetch(`/api/spaces/${spaceId}/reimbursements/${reimbursement.id}/payouts`, {
      method: "POST",
      headers: h,
      body: JSON.stringify({
        idempotency_key: "smoke-payout-1",
        order_item_id: preBuy.items[0]!.id,
        cash_payout_base_cents: 2500,
        reimbursed_account_id: acctId,
      }),
    });
    expect(payRes.status, await payRes.clone().text()).toBe(201);
    expect(await seam.db.prepare("PRAGMA foreign_key_check").all()).toMatchObject({ results: [] });
  });

  it("supports multi-item split claims, draft editing, claimant membership guard with historical retention, partial payouts, and claim_excess_flagged blocking", async () => {
    const app = await setup("2026-06-15T17:00:00.000Z"); // 2026-06-16 in Asia/Shanghai

    // Create a household Space and invite a second member to verify claimant_user_id guard & historical retention
    const hhRes = await app.post(
      "/api/spaces",
      { name: "示例家庭报销空间", timezone: "Asia/Shanghai", base_currency: "CNY" },
      app.owner,
    );
    const householdId = (await expectJson<{ id: string }>(hhRes, 201)).id;
    const hhPath = `/api/spaces/${householdId}`;
    const inviteRes = await app.post(
      `${hhPath}/invites`,
      { max_uses: 1, expires_at: "2026-06-20T00:00:00.000Z", role: "member" },
      app.owner,
    );
    const inviteCode = (await expectJson<{ code: string }>(inviteRes, 201)).code;
    const member = await app.login("demo-t9-member", inviteCode);

    // Non-member outsider cannot be claimant
    const outsiderInviteRes = await app.post(
      "/api/admin/invites",
      { max_uses: 1, expires_at: "2026-06-20T00:00:00.000Z" },
      app.owner,
    );
    const outsiderCode = (await expectJson<{ code: string }>(outsiderInviteRes, 201)).code;
    const outsider = await app.login("demo-t9-outsider", outsiderCode);

    const hhFunding = await app.createAccount(
      hhPath,
      { name: "acct_hh_debit", account_kind: "funding_account", funding_subtype: "debit_card" },
      app.owner,
    );
    const hhArchived = await app.createAccount(
      hhPath,
      { name: "acct_hh_old", account_kind: "funding_account", funding_subtype: "debit_card" },
      app.owner,
    );
    await expectJson(await app.patch(`${hhPath}/accounts/${hhArchived}`, { is_archived: true }, app.owner), 200);
    const hhChannel = await app.createAccount(
      hhPath,
      { name: "acct_hh_channel", account_kind: "payment_channel" },
      app.owner,
    );
    const hhCat = await app.createCategory(hhPath, { name: "家庭差旅", level: 1 }, app.owner);

    // Purchase with 2 Order Items: Item 1 = 10000, Item 2 = 6000
    const purchase = await app.recordPurchase(
      {
        idempotency_key: "hh-trip-buy",
        subtotal_cents: 16000,
        amount_cents: 16000,
        items: [
          { title: "高铁票", gross_order_cents: 10000 },
          { title: "酒店房费", gross_order_cents: 6000 },
        ],
      },
      hhPath,
      app.owner,
      hhFunding,
      hhCat,
    );
    const item1Id = purchase.items[0]!.id;
    const item2Id = purchase.items[1]!.id;

    // Non-member cannot be assigned as claimant_user_id
    await expectError(
      await app.post(
        `${hhPath}/reimbursements`,
        {
          title: "非法报销人",
          claimant_user_id: outsider.userId,
          items: [{ order_item_id: item1Id, claimed_base_cents: 1000 }],
        },
        app.owner,
      ),
      403,
      "claimant_membership_required",
    );

    // Create R1 for member splitting across Item 1 (4000) and Item 2 (6000)
    const r1Created = await expectJson<{ reimbursement: ReimbursementRecord }>(
      await app.post(
        `${hhPath}/reimbursements`,
        {
          title: "差旅报销单 R1",
          claimant_user_id: member.userId,
          items: [
            { order_item_id: item1Id, claimed_base_cents: 4000 },
            { order_item_id: item2Id, claimed_base_cents: 6000 },
          ],
          note: "一期发票打包",
        },
        app.owner,
      ),
      201,
    );
    const r1Id = r1Created.reimbursement.id;
    expect(r1Created.reimbursement.status).toBe("draft");
    expect(r1Created.reimbursement.claim_excess_flagged).toBe(false);
    expect(r1Created.reimbursement.total_claimed_base_cents).toBe(10000);

    // Submit R1 -> freezes both order_items!
    const r1Submitted = await expectJson<{ reimbursement: ReimbursementRecord }>(
      await app.post(`${hhPath}/reimbursements/${r1Id}/submit`, {}, app.owner),
      200,
    );
    expect(r1Submitted.reimbursement.status).toBe("submitted");
    expect(r1Submitted.reimbursement.submitted_at).toBe("2026-06-15T17:00:00.000Z");

    const frozenRows = await app.db
      .prepare(`SELECT id, allocation_frozen FROM order_items WHERE id IN (?, ?) ORDER BY id ASC`)
      .bind(item1Id, item2Id)
      .all<{ id: string; allocation_frozen: number }>();
    expect(frozenRows.results.every((row) => row.allocation_frozen === 1)).toBe(true);

    // Create R2 claiming 7000 on Item 1 (only 6000 remaining after R1's 4000) -> claim_excess_flagged = true & blocked at submit
    const r2Created = await expectJson<{ reimbursement: ReimbursementRecord }>(
      await app.post(
        `${hhPath}/reimbursements`,
        {
          title: "差旅报销单 R2（超额草稿）",
          items: [{ order_item_id: item1Id, claimed_base_cents: 7000 }],
        },
        app.owner,
      ),
      201,
    );
    expect(r2Created.reimbursement.claim_excess_flagged).toBe(true);

    await expectError(
      await app.post(`${hhPath}/reimbursements/${r2Created.reimbursement.id}/submit`, {}, app.owner),
      409,
      "reimbursement_claim_exceeds_net",
    );

    // Edit R2 down to 6000 -> clears claim_excess_flagged -> submit succeeds!
    const r2Edited = await expectJson<{ reimbursement: ReimbursementRecord }>(
      await app.patch(
        `${hhPath}/reimbursements/${r2Created.reimbursement.id}`,
        {
          title: "差旅报销单 R2（已调减）",
          items: [{ order_item_id: item1Id, claimed_base_cents: 6000 }],
        },
        app.owner,
      ),
      200,
    );
    expect(r2Edited.reimbursement.claim_excess_flagged).toBe(false);

    const r2Submitted = await expectJson<{ reimbursement: ReimbursementRecord }>(
      await app.post(`${hhPath}/reimbursements/${r2Created.reimbursement.id}/submit`, {}, app.owner),
      200,
    );
    expect(r2Submitted.reimbursement.status).toBe("submitted");

    // Return R2 to draft (0 payouts) -> succeeds, then delete unused draft R2
    const r2Returned = await expectJson<{ reimbursement: ReimbursementRecord }>(
      await app.post(`${hhPath}/reimbursements/${r2Created.reimbursement.id}/return-to-draft`, {}, app.owner),
      200,
    );
    expect(r2Returned.reimbursement.status).toBe("draft");
    expect((await app.del(`${hhPath}/reimbursements/${r2Created.reimbursement.id}`, app.owner)).status).toBe(204);

    // Remove member from household Space -> historical R1 remains intact & payable by owner!
    expect((await app.del(`${hhPath}/members/${member.userId}`, app.owner)).status).toBe(204);

    // Reject invalid payout account (channel / archived) and invalid dates/timestamps
    await expectError(
      await app.post(
        `${hhPath}/reimbursements/${r1Id}/payouts`,
        {
          idempotency_key: "bad-acct-channel",
          order_item_id: item1Id,
          cash_payout_base_cents: 1000,
          reimbursed_account_id: hhChannel,
        },
        app.owner,
      ),
      400,
      "funding_account_required",
    );
    await expectError(
      await app.post(
        `${hhPath}/reimbursements/${r1Id}/payouts`,
        {
          idempotency_key: "bad-acct-archived",
          order_item_id: item1Id,
          cash_payout_base_cents: 1000,
          reimbursed_account_id: hhArchived,
        },
        app.owner,
      ),
      409,
      "account_archived",
    );
    await expectError(
      await app.post(
        `${hhPath}/reimbursements/${r1Id}/payouts`,
        {
          idempotency_key: "bad-paid-on",
          order_item_id: item1Id,
          cash_payout_base_cents: 1000,
          paid_on: "2026-02-30",
        },
        app.owner,
      ),
      400,
      "invalid_calendar_date",
    );
    await expectError(
      await app.post(
        `${hhPath}/reimbursements/${r1Id}/payouts`,
        {
          idempotency_key: "bad-paid-at",
          order_item_id: item1Id,
          cash_payout_base_cents: 1000,
          paid_at: "2026-02-30T10:00:00Z",
        },
        app.owner,
      ),
      400,
      "invalid_paid_at",
    );

    // Partial payout #1 on Item 1 (1500 of 4000) omitting paid_on -> backfills Asia/Shanghai today = 2026-06-16
    const p1 = await expectJson<PayoutResponse>(
      await app.post(
        `${hhPath}/reimbursements/${r1Id}/payouts`,
        {
          idempotency_key: "r1-part-1",
          order_item_id: item1Id,
          cash_payout_base_cents: 1500,
          reimbursed_account_id: hhFunding,
        },
        app.owner,
      ),
      201,
    );
    expect(p1.reimbursement.status).toBe("submitted");
    expect(p1.reimbursement.total_reimbursed_base_cents).toBe(1500);
    expect(p1.payouts[0]!.paid_at).toBe("2026-06-15T17:00:00.000Z");
    expect(p1.payouts[0]!.paid_on).toBe("2026-06-16");

    // Once a payout exists, submitted -> draft is rejected!
    await expectError(
      await app.post(`${hhPath}/reimbursements/${r1Id}/return-to-draft`, {}, app.owner),
      409,
      "reimbursement_has_payouts",
    );

    // Payout exceeding item claimed amount is rejected
    await expectError(
      await app.post(
        `${hhPath}/reimbursements/${r1Id}/payouts`,
        {
          idempotency_key: "r1-overpay",
          order_item_id: item1Id,
          cash_payout_base_cents: 2501,
        },
        app.owner,
      ),
      409,
      "payout_exceeds_claimed",
    );

    // Payout #2 finishes both Item 1 (remaining 2500) and Item 2 (6000) in one multi-item batch
    // Pass +08:00 timestamp to verify normalization to 24-char UTC ms Z
    const p2 = await expectJson<PayoutResponse>(
      await app.post(
        `${hhPath}/reimbursements/${r1Id}/payouts`,
        {
          idempotency_key: "r1-part-2",
          paid_at: "2026-06-17T08:30:00+08:00",
          reimbursed_account_id: hhFunding,
          payouts: [
            { order_item_id: item1Id, cash_payout_base_cents: 2500 },
            { order_item_id: item2Id, cash_payout_base_cents: 6000 },
          ],
        },
        app.owner,
      ),
      201,
    );
    expect(p2.reimbursement.status).toBe("reimbursed");
    expect(p2.reimbursement.reimbursed_at).toBe("2026-06-17T00:30:00.000Z");
    expect(p2.payouts).toHaveLength(2);
    expect(p2.payouts[0]!.paid_at).toBe("2026-06-17T00:30:00.000Z");
    expect(p2.payouts[0]!.paid_on).toBe("2026-06-17");

    // Historical claimant_user_id is still preserved on R1
    const r1Final = await expectJson<{ reimbursement: ReimbursementRecord }>(
      await app.get(`${hhPath}/reimbursements/${r1Id}`, app.owner),
      200,
    );
    expect(r1Final.reimbursement.claimant_user_id).toBe(member.userId);
    expect(r1Final.reimbursement.payouts).toHaveLength(3);
    expect(await app.db.prepare("PRAGMA foreign_key_check").all()).toMatchObject({ results: [] });
  });

  it("handles LIFO refund attribution, reopening settled -> over_reimbursed on 2nd refund, adjustFrozenAllocation linkage, submitted claim_excess_flagged, and cross-aggregate optimistic lock retry/409", async () => {
    const app = await setup("2026-03-01T10:00:00.000Z");

    const buy = await app.recordPurchase({
      idempotency_key: "lifo-buy",
      amount_cents: 10000,
      title: "联程机票",
    });
    const itemA = buy.items[0]!.id;

    // R1 claims 6000, R2 claims 4000; interleaved payouts:
    // T1: R1 = 4000, T2: R2 = 4000, T3: R1 = 2000
    const r1Id = (
      await expectJson<{ reimbursement: ReimbursementRecord }>(
        await app.post(
          `${app.personal}/reimbursements`,
          { title: "R1", items: [{ order_item_id: itemA, claimed_base_cents: 6000 }] },
          app.owner,
        ),
        201,
      )
    ).reimbursement.id;
    const r2Id = (
      await expectJson<{ reimbursement: ReimbursementRecord }>(
        await app.post(
          `${app.personal}/reimbursements`,
          { title: "R2", items: [{ order_item_id: itemA, claimed_base_cents: 4000 }] },
          app.owner,
        ),
        201,
      )
    ).reimbursement.id;

    await expectJson(await app.post(`${app.personal}/reimbursements/${r1Id}/submit`, {}, app.owner), 200);
    await expectJson(await app.post(`${app.personal}/reimbursements/${r2Id}/submit`, {}, app.owner), 200);

    await expectJson(
      await app.post(
        `${app.personal}/reimbursements/${r1Id}/payouts`,
        { idempotency_key: "p-t1", order_item_id: itemA, cash_payout_base_cents: 4000, paid_at: "2026-03-02T01:00:00.000Z" },
        app.owner,
      ),
      201,
    );
    await expectJson(
      await app.post(
        `${app.personal}/reimbursements/${r2Id}/payouts`,
        { idempotency_key: "p-t2", order_item_id: itemA, cash_payout_base_cents: 4000, paid_at: "2026-03-03T01:00:00.000Z" },
        app.owner,
      ),
      201,
    );
    await expectJson(
      await app.post(
        `${app.personal}/reimbursements/${r1Id}/payouts`,
        { idempotency_key: "p-t3", order_item_id: itemA, cash_payout_base_cents: 2000, paid_at: "2026-03-04T01:00:00.000Z" },
        app.owner,
      ),
      201,
    );

    // Refund #1 = 3000 -> post_refund = 7000, excess = 3000 -> LIFO: T3(R1=2000) + T2(R2=1000)
    const ref1 = await expectJson<RefundResponse>(
      await app.post(
        `${app.personal}/refunds`,
        { idempotency_key: "lifo-ref-1", order_item_id: itemA, amount_cents: 3000 },
        app.owner,
      ),
      201,
    );
    const byId1 = new Map(ref1.affected_reimbursements.map((r) => [r.id, r]));
    expect(byId1.get(r1Id)).toMatchObject({ status: "over_reimbursed", over_reimbursed_base_cents: 2000 });
    expect(byId1.get(r2Id)).toMatchObject({ status: "over_reimbursed", over_reimbursed_base_cents: 1000 });

    // R1 returns 2000 via cash_return -> R1 transitions to settled!
    const ret1 = await expectJson<RecordAdjustmentResult>(
      await app.post(
        `${app.personal}/reimbursements/${r1Id}/adjustments`,
        {
          order_item_id: itemA,
          adjustment_type: "cash_return",
          amount_base_cents: 2000,
          settled_on: "2026-03-05",
        },
        app.owner,
      ),
      201,
    );
    expect(ret1.adjustment.status).toBe("applied");
    expect(ret1.source_reimbursement).toMatchObject({
      status: "settled",
      over_reimbursed_base_cents: 0,
    });
    expect(ret1.source_reimbursement.settled_at).toBeTruthy();

    // Refund #2 = 3500 -> post_refund = 3500, total_net_retained = 4000(R1) + 4000(R2) = 8000 -> excess = 4500
    // LIFO: T3(R1=2000 already absorbed by cash_return) -> T2(R2=4000) -> T1(R1=500)!
    // Proves R1 is REOPENED from settled -> over_reimbursed with settled_at cleared!
    const ref2 = await expectJson<RefundResponse>(
      await app.post(
        `${app.personal}/refunds`,
        { idempotency_key: "lifo-ref-2", order_item_id: itemA, amount_cents: 3500 },
        app.owner,
      ),
      201,
    );
    const byId2 = new Map(ref2.affected_reimbursements.map((r) => [r.id, r]));
    expect(byId2.get(r1Id)).toMatchObject({ status: "over_reimbursed", over_reimbursed_base_cents: 500 });
    expect(byId2.get(r2Id)).toMatchObject({ status: "over_reimbursed", over_reimbursed_base_cents: 4000 });

    const r1Reopened = await expectJson<{ reimbursement: ReimbursementRecord }>(
      await app.get(`${app.personal}/reimbursements/${r1Id}`, app.owner),
      200,
    );
    expect(r1Reopened.reimbursement.status).toBe("over_reimbursed");
    expect(r1Reopened.reimbursement.settled_at).toBeNull();

    // Test adjustFrozenAllocation linkage: lower allocated_base_cents by 500 -> post_refund drops 3500 -> 3000 -> R1 excess increases 500 -> 1000!
    const adjDown = await expectJson<AdjustAllocationResult>(
      await app.post(
        `${app.personal}/order-items/${itemA}/allocation-adjustments`,
        {
          allocated_order_cents: 9500,
          allocated_payment_cents: 9500,
          allocated_base_cents: 9500,
          reason: "分摊更正核减",
        },
        app.owner,
      ),
      201,
    );
    const byIdAdj = new Map(adjDown.affected_reimbursements.map((r) => [r.id, r]));
    expect(byIdAdj.get(r1Id)).toMatchObject({ status: "over_reimbursed", over_reimbursed_base_cents: 1000 });
    expect(byIdAdj.get(r2Id)).toMatchObject({ status: "over_reimbursed", over_reimbursed_base_cents: 4000 });

    // Test refund flagging a submitted (unpaid) reimbursement with claim_excess_flagged = 1
    const buyB = await app.recordPurchase({
      idempotency_key: "sub-flag-buy",
      amount_cents: 5000,
      title: "会务费",
    });
    const itemB = buyB.items[0]!.id;
    const rSubId = (
      await expectJson<{ reimbursement: ReimbursementRecord }>(
        await app.post(
          `${app.personal}/reimbursements`,
          { title: "已提交待打款单", items: [{ order_item_id: itemB, claimed_base_cents: 5000 }] },
          app.owner,
        ),
        201,
      )
    ).reimbursement.id;
    await expectJson(await app.post(`${app.personal}/reimbursements/${rSubId}/submit`, {}, app.owner), 200);

    const refSub = await expectJson<RefundResponse>(
      await app.post(
        `${app.personal}/refunds`,
        { idempotency_key: "sub-flag-ref", order_item_id: itemB, amount_cents: 1000 },
        app.owner,
      ),
      201,
    );
    expect(refSub.affected_reimbursements[0]).toMatchObject({
      id: rSubId,
      status: "submitted",
      claim_excess_flagged: true,
      over_reimbursed_base_cents: 0,
    });

    // Return to draft keeps claim_excess_flagged = true and blocks re-submit until claimed_base_cents <= 4000
    const retSub = await expectJson<{ reimbursement: ReimbursementRecord }>(
      await app.post(`${app.personal}/reimbursements/${rSubId}/return-to-draft`, {}, app.owner),
      200,
    );
    expect(retSub.reimbursement.claim_excess_flagged).toBe(true);
    await expectError(
      await app.post(`${app.personal}/reimbursements/${rSubId}/submit`, {}, app.owner),
      409,
      "reimbursement_claim_exceeds_net",
    );

    // Cross-aggregate optimistic lock conflict test:
    // Inject a concurrent version bump on R1 right before recordRefund commits its batch:
    // 1) Transient 1-attempt conflict retries and succeeds on attempt 2 with zero leaked rows.
    // 2) Persistent 3-attempt conflict exhausts retries and returns 409 refund_write_conflict with zero partial writes.
    const realBatch = app.db.batch.bind(app.db);
    let injectedConflicts = 0;
    let remainingInjections = 1;
    const bumpReimb = async () => {
      await app.db
        .prepare(`UPDATE reimbursements SET version = version + 1, last_write_token = 'concurrent-bump' WHERE id = ?`)
        .bind(r1Id)
        .run();
    };

    const originalBatch = app.db.batch;
    (app.db as unknown as { batch: D1Database["batch"] }).batch = (async <T = unknown>(
      statements: D1PreparedStatement[],
    ) => {
      if (remainingInjections > 0) {
        remainingInjections -= 1;
        injectedConflicts += 1;
        await bumpReimb();
      }
      return realBatch<T>(statements);
    }) as D1Database["batch"];

    try {
      const retrySuccess = await expectJson<RefundResponse>(
        await app.post(
          `${app.personal}/refunds`,
          { idempotency_key: "conflict-retry-ok", order_item_id: itemA, amount_cents: 500 },
          app.owner,
        ),
        201,
      );
      expect(injectedConflicts).toBe(1);
      expect(
        retrySuccess.affected_reimbursements.find((r) => r.id === r1Id)?.over_reimbursed_base_cents,
      ).toBe(1500);

      // Now inject 3 consecutive conflicts -> exhausts 3 attempts -> 409 refund_write_conflict + zero leaked refund!
      remainingInjections = 3;
      const beforeRefundCount = (
        await app.db
          .prepare(`SELECT COUNT(*) AS count FROM refunds WHERE order_item_id = ?`)
          .bind(itemA)
          .first<{ count: number }>()
      )!.count;

      await expectError(
        await app.post(
          `${app.personal}/refunds`,
          { idempotency_key: "conflict-exhaust-409", order_item_id: itemA, amount_cents: 500 },
          app.owner,
        ),
        409,
        "refund_write_conflict",
      );

      const afterRefundCount = (
        await app.db
          .prepare(`SELECT COUNT(*) AS count FROM refunds WHERE order_item_id = ?`)
          .bind(itemA)
          .first<{ count: number }>()
      )!.count;
      expect(afterRefundCount).toBe(beforeRefundCount);
    } finally {
      (app.db as unknown as { batch: D1Database["batch"] }).batch = originalBatch;
    }

    expect(await app.db.prepare("PRAGMA foreign_key_check").all()).toMatchObject({ results: [] });
  });

  it("enforces full next_claim_offset lifecycle: reserved isolation, cancel, return-to-draft release, cross-item split posting, idempotent replay, anti-double-spend, anti-cycle, and wrong-target rollback", async () => {
    const app = await setup("2026-04-01T08:00:00.000Z");

    const buyA = await app.recordPurchase({ idempotency_key: "off-buy-a", amount_cents: 5000, title: "来源垫付" });
    const itemA = buyA.items[0]!.id;
    const rSrcId = (
      await expectJson<{ reimbursement: ReimbursementRecord }>(
        await app.post(
          `${app.personal}/reimbursements`,
          { title: "来源报销单", items: [{ order_item_id: itemA, claimed_base_cents: 5000 }] },
          app.owner,
        ),
        201,
      )
    ).reimbursement.id;
    await expectJson(await app.post(`${app.personal}/reimbursements/${rSrcId}/submit`, {}, app.owner), 200);
    await expectJson(
      await app.post(
        `${app.personal}/reimbursements/${rSrcId}/payouts`,
        { idempotency_key: "off-src-pay", order_item_id: itemA, cash_payout_base_cents: 5000 },
        app.owner,
      ),
      201,
    );
    // Refund 1900 on Item A -> rSrc enters over_reimbursed = 1900
    await expectJson(
      await app.post(
        `${app.personal}/refunds`,
        { idempotency_key: "off-src-ref", order_item_id: itemA, amount_cents: 1900 },
        app.owner,
      ),
      201,
    );

    // Target reimbursement R_target has TWO order items (B1 = 6000, B2 = 4000)
    const buyB = await app.recordPurchase({
      idempotency_key: "off-buy-b",
      subtotal_cents: 10000,
      amount_cents: 10000,
      items: [
        { title: "下期明细B1", gross_order_cents: 6000 },
        { title: "下期明细B2", gross_order_cents: 4000 },
      ],
    });
    const itemB1 = buyB.items[0]!.id;
    const itemB2 = buyB.items[1]!.id;
    const rTargetId = (
      await expectJson<{ reimbursement: ReimbursementRecord }>(
        await app.post(
          `${app.personal}/reimbursements`,
          {
            title: "目标报销单 R_target",
            items: [
              { order_item_id: itemB1, claimed_base_cents: 6000 },
              { order_item_id: itemB2, claimed_base_cents: 4000 },
            ],
          },
          app.owner,
        ),
        201,
      )
    ).reimbursement.id;
    await expectJson(await app.post(`${app.personal}/reimbursements/${rTargetId}/submit`, {}, app.owner), 200);

    // Separate valid submitted reimbursement R_wrong (Item C = 10000)
    const buyC = await app.recordPurchase({ idempotency_key: "off-buy-c", amount_cents: 10000, title: "无关报销明细C" });
    const itemC = buyC.items[0]!.id;
    const rWrongId = (
      await expectJson<{ reimbursement: ReimbursementRecord }>(
        await app.post(
          `${app.personal}/reimbursements`,
          { title: "错误目标报销单 R_wrong", items: [{ order_item_id: itemC, claimed_base_cents: 10000 }] },
          app.owner,
        ),
        201,
      )
    ).reimbursement.id;
    await expectJson(await app.post(`${app.personal}/reimbursements/${rWrongId}/submit`, {}, app.owner), 200);

    // Anti-self-offset
    await expectError(
      await app.post(
        `${app.personal}/reimbursements/${rSrcId}/adjustments`,
        {
          order_item_id: itemA,
          adjustment_type: "next_claim_offset",
          amount_base_cents: 1900,
          offset_target_reimbursement_id: rSrcId,
        },
        app.owner,
      ),
      400,
      "offset_self_reference",
    );

    // Reserve next_claim_offset = 1900 targeting R_target -> R_src stays over_reimbursed (NOT prematurely settled!)
    const adj1 = await expectJson<RecordAdjustmentResult>(
      await app.post(
        `${app.personal}/reimbursements/${rSrcId}/adjustments`,
        {
          order_item_id: itemA,
          adjustment_type: "next_claim_offset",
          amount_base_cents: 1900,
          offset_target_reimbursement_id: rTargetId,
        },
        app.owner,
      ),
      201,
    );
    expect(adj1.adjustment.status).toBe("reserved");
    expect(adj1.source_reimbursement.status).toBe("over_reimbursed");
    expect(adj1.source_reimbursement.over_reimbursed_base_cents).toBe(1900);
    expect(adj1.source_reimbursement.settled_at).toBeNull();

    // Second adjustment exceeding unreserved balance (0) is rejected
    await expectError(
      await app.post(
        `${app.personal}/reimbursements/${rSrcId}/adjustments`,
        { order_item_id: itemA, adjustment_type: "cash_return", amount_base_cents: 1 },
        app.owner,
      ),
      409,
      "adjustment_exceeds_over_reimbursed",
    );

    // Cancel reserved adjustment -> status = cancelled, releases source over_reimbursed capacity!
    const cancelled = await expectJson<CancelAdjustmentResult>(
      await app.post(`${app.personal}/reimbursements/${rSrcId}/adjustments/${adj1.adjustment.id}/cancel`, {}, app.owner),
      200,
    );
    expect(cancelled.adjustment.status).toBe("cancelled");

    // Re-reserve and test return-to-draft auto-cancels incoming reserved offset!
    const adj2 = await expectJson<RecordAdjustmentResult>(
      await app.post(
        `${app.personal}/reimbursements/${rSrcId}/adjustments`,
        {
          order_item_id: itemA,
          adjustment_type: "next_claim_offset",
          amount_base_cents: 1900,
          offset_target_reimbursement_id: rTargetId,
        },
        app.owner,
      ),
      201,
    );
    const returned = await expectJson<{ reimbursement: ReimbursementRecord; cancelled_adjustment_ids: string[] }>(
      await app.post(`${app.personal}/reimbursements/${rTargetId}/return-to-draft`, {}, app.owner),
      200,
    );
    expect(returned.cancelled_adjustment_ids).toEqual([adj2.adjustment.id]);
    const adj2Row = await app.db
      .prepare(`SELECT status FROM reimbursement_adjustments WHERE id = ?`)
      .bind(adj2.adjustment.id)
      .first<{ status: string }>();
    expect(adj2Row?.status).toBe("cancelled");

    // Re-submit R_target and reserve adj3 = 1900 targeting R_target
    await expectJson(await app.post(`${app.personal}/reimbursements/${rTargetId}/submit`, {}, app.owner), 200);
    const adj3 = await expectJson<RecordAdjustmentResult>(
      await app.post(
        `${app.personal}/reimbursements/${rSrcId}/adjustments`,
        {
          order_item_id: itemA,
          adjustment_type: "next_claim_offset",
          amount_base_cents: 1900,
          offset_target_reimbursement_id: rTargetId,
        },
        app.owner,
      ),
      201,
    );

    // CRITICAL ACCEPTANCE: "金额正确但目标报销单错误被拒绝并整批回滚"
    // (A) Via HTTP API: attempt applying adj3 (target=R_target, amount=1900) to R_wrong
    await expectError(
      await app.post(
        `${app.personal}/reimbursements/${rWrongId}/payouts`,
        {
          idempotency_key: "wrong-target-payout",
          order_item_id: itemC,
          cash_payout_base_cents: 8100,
          offset_applied_base_cents: 1900,
          offset_applications: [{ adjustment_id: adj3.adjustment.id, applied_base_cents: 1900 }],
        },
        app.owner,
      ),
      409,
      "offset_target_mismatch",
    );
    // Verify ZERO side effects on R_wrong, adj3, or R_src
    const wrongPayoutCount = (
      await app.db
        .prepare(`SELECT COUNT(*) AS count FROM reimbursement_payouts WHERE reimbursement_id = ?`)
        .bind(rWrongId)
        .first<{ count: number }>()
    )!.count;
    expect(wrongPayoutCount).toBe(0);

    // (B) Via raw D1 db.batch(): prove dual composite FK physically rejects and rolls back the entire batch!
    const roguePayoutId = crypto.randomUUID();
    await expect(
      app.db.batch([
        app.db
          .prepare(
            `INSERT INTO reimbursement_payouts (
               id, space_id, reimbursement_id, order_item_id,
               cash_payout_base_cents, offset_applied_base_cents, total_settled_base_cents,
               paid_at, paid_on, created_by_user_id, created_at
             ) VALUES (?, ?, ?, ?, 8100, 1900, 10000, '2026-04-02T00:00:00.000Z', '2026-04-02', ?, '2026-04-02T00:00:00.000Z')`,
          )
          .bind(roguePayoutId, app.owner.spaceId, rWrongId, itemC, app.owner.userId),
        app.db
          .prepare(
            `INSERT INTO reimbursement_offset_applications (
               id, space_id, adjustment_id, payout_id, target_reimbursement_id, applied_base_cents, created_at
             ) VALUES (?, ?, ?, ?, ?, 1900, '2026-04-02T00:00:00.000Z')`,
          )
          .bind(crypto.randomUUID(), app.owner.spaceId, adj3.adjustment.id, roguePayoutId, rWrongId),
      ]),
    ).rejects.toThrow(/FOREIGN KEY constraint failed/);

    const leakedRoguePayout = await app.db
      .prepare(`SELECT 1 FROM reimbursement_payouts WHERE id = ?`)
      .bind(roguePayoutId)
      .first();
    expect(leakedRoguePayout).toBeNull();

    // Cross-item & split-installment posting on R_target:
    // Payout #1 on Item B1: cash=5000, offset=1000 (partial consume of adj3=1900)
    const secretNote = "内部敏感备注-不得进入幂等缓存";
    const pay1Body = {
      idempotency_key: "r-target-split-1",
      order_item_id: itemB1,
      cash_payout_base_cents: 5000,
      offset_applied_base_cents: 1000,
      offset_applications: [{ adjustment_id: adj3.adjustment.id, applied_base_cents: 1000 }],
      reimbursed_account_id: app.fundingId,
      note: secretNote,
    };
    const pay1 = await expectJson<PayoutResponse>(
      await app.post(`${app.personal}/reimbursements/${rTargetId}/payouts`, pay1Body, app.owner),
      201,
    );
    expect(pay1.idempotent_replay).toBe(false);
    expect(pay1.reimbursement.status).toBe("submitted");
    expect(pay1.updated_adjustments[0]).toEqual({
      id: adj3.adjustment.id,
      status: "reserved",
      amount_base_cents: 1900,
      cumulative_applied_base_cents: 1000,
    });
    expect(pay1.updated_source_reimbursements[0]).toMatchObject({
      id: rSrcId,
      status: "over_reimbursed",
      over_reimbursed_base_cents: 900,
      settled_at: null,
    });

    // Idempotent replay with same key returns 200 + sanitized cached response (strictly excluding note)
    const pay1Replay = await expectJson<PayoutResponse>(
      await app.post(`${app.personal}/reimbursements/${rTargetId}/payouts`, pay1Body, app.owner),
      200,
    );
    expect(pay1Replay).toEqual({ ...pay1, idempotent_replay: true });

    const cachedIdem = await app.db
      .prepare(
        `SELECT response_json FROM idempotency_records
         WHERE space_id = ? AND scope = 'record_reimbursement_payout' AND idempotency_key = ?`,
      )
      .bind(app.owner.spaceId, "r-target-split-1")
      .first<{ response_json: string }>();
    expect(cachedIdem).not.toBeNull();
    expect(cachedIdem!.response_json).not.toContain(secretNote);
    expect(cachedIdem!.response_json).not.toContain('"note"');

    // Same idempotency key with modified payload -> 409 idempotency_conflict
    await expectError(
      await app.post(
        `${app.personal}/reimbursements/${rTargetId}/payouts`,
        { ...pay1Body, cash_payout_base_cents: 4900 },
        app.owner,
      ),
      409,
      "idempotency_conflict",
    );

    // Anti-double-spend: trying to apply 1000 more from adj3 (only 900 left!) is rejected
    await expectError(
      await app.post(
        `${app.personal}/reimbursements/${rTargetId}/payouts`,
        {
          idempotency_key: "r-target-double-spend",
          order_item_id: itemB2,
          cash_payout_base_cents: 3000,
          offset_applied_base_cents: 1000,
          offset_applications: [{ adjustment_id: adj3.adjustment.id, applied_base_cents: 1000 }],
        },
        app.owner,
      ),
      409,
      "offset_exceeds_adjustment_remaining",
    );

    // Payout #2 on Item B2: cash=3100, offset=900 -> finishes adj3 (status='applied'), R_src -> 'settled', R_target -> 'reimbursed'
    const pay2 = await expectJson<PayoutResponse>(
      await app.post(
        `${app.personal}/reimbursements/${rTargetId}/payouts`,
        {
          idempotency_key: "r-target-split-2",
          order_item_id: itemB2,
          cash_payout_base_cents: 3100,
          offset_applied_base_cents: 900,
          offset_applications: [{ adjustment_id: adj3.adjustment.id, applied_base_cents: 900 }],
        },
        app.owner,
      ),
      201,
    );
    expect(pay2.reimbursement.status).toBe("reimbursed");
    expect(pay2.reimbursement.total_reimbursed_base_cents).toBe(10000);
    expect(pay2.updated_adjustments[0]).toEqual({
      id: adj3.adjustment.id,
      status: "applied",
      amount_base_cents: 1900,
      cumulative_applied_base_cents: 1900,
    });
    expect(pay2.updated_source_reimbursements[0]).toMatchObject({
      id: rSrcId,
      status: "settled",
      over_reimbursed_base_cents: 0,
    });
    expect(pay2.updated_source_reimbursements[0]!.settled_at).toBeTruthy();

    // Fully applied adjustment cannot be cancelled
    await expectError(
      await app.post(`${app.personal}/reimbursements/${rSrcId}/adjustments/${adj3.adjustment.id}/cancel`, {}, app.owner),
      409,
      "adjustment_not_cancellable",
    );

    // Consumed adjustment cannot be applied again on R_wrong
    await expectError(
      await app.post(
        `${app.personal}/reimbursements/${rWrongId}/payouts`,
        {
          idempotency_key: "reuse-applied-adj",
          order_item_id: itemC,
          cash_payout_base_cents: 8100,
          offset_applied_base_cents: 1900,
          offset_applications: [{ adjustment_id: adj3.adjustment.id, applied_base_cents: 1900 }],
        },
        app.owner,
      ),
      409,
      "offset_adjustment_not_reserved",
    );

    // Anti-cycle check: R_src -> R_target is applied; refund Item B1 so R_target becomes over_reimbursed;
    // attempting next_claim_offset from R_target back to R_src must be rejected with 409 offset_cycle_detected!
    await expectJson(
      await app.post(
        `${app.personal}/refunds`,
        { idempotency_key: "cycle-ref-b1", order_item_id: itemB1, amount_cents: 1000 },
        app.owner,
      ),
      201,
    );
    await expectError(
      await app.post(
        `${app.personal}/reimbursements/${rTargetId}/adjustments`,
        {
          order_item_id: itemB1,
          adjustment_type: "next_claim_offset",
          amount_base_cents: 1000,
          offset_target_reimbursement_id: rSrcId,
        },
        app.owner,
      ),
      409,
      "offset_cycle_detected",
    );

    expect(await app.db.prepare("PRAGMA foreign_key_check").all()).toMatchObject({ results: [] });
  });

  it("satisfies the §4.4 cross-reimbursement cross-month conservation example (51 + 100 -> Net Expense 0) and switches both reimbursement_basis modes accurately", async () => {
    const app = await setup("2026-01-10T04:00:00.000Z");

    // January: Buy Item A = 51.00 (5100 cents)
    const buyA = await app.recordPurchase({
      idempotency_key: "sec44-item-a",
      amount_cents: 5100,
      paid_on: "2026-01-10",
      title: "1月垫付Item A",
    });
    const itemA = buyA.items[0]!.id;

    // R1 claims 3000, submitted (not yet paid)
    const r1Id = (
      await expectJson<{ reimbursement: ReimbursementRecord }>(
        await app.post(
          `${app.personal}/reimbursements`,
          { title: "1月报销 R1", items: [{ order_item_id: itemA, claimed_base_cents: 3000 }] },
          app.owner,
        ),
        201,
      )
    ).reimbursement.id;
    await expectJson(await app.post(`${app.personal}/reimbursements/${r1Id}/submit`, {}, app.owner), 200);

    // Check dual basis BEFORE R1 is paid
    const janSubBasis = await expectJson<SpendingSummaryResult>(
      await app.get(`${app.personal}/summary?date_from=2026-01-01&date_to=2026-01-31&reimbursement_basis=submitted_and_reimbursed`, app.owner),
      200,
    );
    const janPaidBasis = await expectJson<SpendingSummaryResult>(
      await app.get(`${app.personal}/summary?date_from=2026-01-01&date_to=2026-01-31&reimbursement_basis=reimbursed_only`, app.owner),
      200,
    );
    expect(janSubBasis.reimbursement_deduction_base_cents).toBe(3000);
    expect(janSubBasis.daily_expense_net_base_cents).toBe(2100);
    expect(janPaidBasis.reimbursement_deduction_base_cents).toBe(0);
    expect(janPaidBasis.daily_expense_net_base_cents).toBe(5100);

    // R1 cash payout 3000 at T1; R2 claims 2000 & cash payout 2000 at T2 > T1
    await expectJson(
      await app.post(
        `${app.personal}/reimbursements/${r1Id}/payouts`,
        { idempotency_key: "sec44-r1-pay", order_item_id: itemA, cash_payout_base_cents: 3000, paid_at: "2026-01-15T08:00:00.000Z" },
        app.owner,
      ),
      201,
    );
    const r2Id = (
      await expectJson<{ reimbursement: ReimbursementRecord }>(
        await app.post(
          `${app.personal}/reimbursements`,
          { title: "1月报销 R2", items: [{ order_item_id: itemA, claimed_base_cents: 2000 }] },
          app.owner,
        ),
        201,
      )
    ).reimbursement.id;
    await expectJson(await app.post(`${app.personal}/reimbursements/${r2Id}/submit`, {}, app.owner), 200);
    await expectJson(
      await app.post(
        `${app.personal}/reimbursements/${r2Id}/payouts`,
        { idempotency_key: "sec44-r2-pay", order_item_id: itemA, cash_payout_base_cents: 2000, paid_at: "2026-01-20T08:00:00.000Z" },
        app.owner,
      ),
      201,
    );

    // Late January: Refund 2000 on Item A -> post_refund_base = 3100, LIFO assigns 1900 to R2
    const refA = await expectJson<RefundResponse>(
      await app.post(
        `${app.personal}/refunds`,
        { idempotency_key: "sec44-ref-a", order_item_id: itemA, amount_cents: 2000, refunded_on: "2026-01-25" },
        app.owner,
      ),
      201,
    );
    expect(refA.affected_reimbursements.find((r) => r.id === r2Id)).toMatchObject({
      status: "over_reimbursed",
      over_reimbursed_base_cents: 1900,
    });
    expect(refA.affected_reimbursements.find((r) => r.id === r1Id)).toMatchObject({
      status: "reimbursed",
      over_reimbursed_base_cents: 0,
    });

    // February: advance clock to 2026-02-05 (re-authenticate since January session naturally expired)
    app.clock.set("2026-02-05T04:00:00.000Z");
    const febOwner = await app.login("demo-t9-owner", undefined, true);
    const buyB = await app.recordPurchase(
      {
        idempotency_key: "sec44-item-b",
        amount_cents: 10000,
        paid_on: "2026-02-05",
        title: "2月垫付Item B",
      },
      app.personal,
      febOwner,
    );
    const itemB = buyB.items[0]!.id;
    const r3Id = (
      await expectJson<{ reimbursement: ReimbursementRecord }>(
        await app.post(
          `${app.personal}/reimbursements`,
          { title: "2月报销 R3", items: [{ order_item_id: itemB, claimed_base_cents: 10000 }] },
          febOwner,
        ),
        201,
      )
    ).reimbursement.id;
    await expectJson(await app.post(`${app.personal}/reimbursements/${r3Id}/submit`, {}, febOwner), 200);

    // Reserve next_claim_offset 1900 from R2 -> R3
    const r2Adj = await expectJson<RecordAdjustmentResult>(
      await app.post(
        `${app.personal}/reimbursements/${r2Id}/adjustments`,
        {
          order_item_id: itemA,
          adjustment_type: "next_claim_offset",
          amount_base_cents: 1900,
          offset_target_reimbursement_id: r3Id,
          settled_on: "2026-02-06",
        },
        febOwner,
      ),
      201,
    );
    expect(r2Adj.adjustment.status).toBe("reserved");
    expect(r2Adj.source_reimbursement.status).toBe("over_reimbursed");

    // Verify BEFORE R3 payout: reserved offset does NOT affect total_settled_out; two bases differ by R3's unpaid 10000
    const prePayDefault = await expectJson<SpendingSummaryResult>(
      await app.get(`${app.personal}/summary?date_from=2026-01-01&date_to=2026-02-28`, febOwner),
      200,
    );
    const prePayReimbOnly = await expectJson<SpendingSummaryResult>(
      await app.get(`${app.personal}/summary?date_from=2026-01-01&date_to=2026-02-28&reimbursement_basis=reimbursed_only`, febOwner),
      200,
    );
    expect(prePayDefault.reimbursement_basis).toBe("submitted_and_reimbursed");
    expect(prePayDefault.reimbursement_deduction_base_cents).toBe(13100);
    expect(prePayDefault.daily_expense_net_base_cents).toBe(0);

    expect(prePayReimbOnly.reimbursement_basis).toBe("reimbursed_only");
    expect(prePayReimbOnly.reimbursement_deduction_base_cents).toBe(3100);
    expect(prePayReimbOnly.daily_expense_net_base_cents).toBe(10000);

    // Partial payout on R3 (cash 4000, offset 0) -> verify submitted_unpaid_claimed_base (6000) + total_reimbursed (4000)
    // does NOT double-count under submitted_and_reimbursed, while reimbursed_only reflects exactly 4000!
    await expectJson<PayoutResponse>(
      await app.post(
        `${app.personal}/reimbursements/${r3Id}/payouts`,
        {
          idempotency_key: "sec44-r3-pay-part1",
          order_item_id: itemB,
          cash_payout_base_cents: 4000,
          reimbursed_account_id: app.fundingId,
          paid_at: "2026-02-10T08:00:00.000Z",
        },
        febOwner,
      ),
      201,
    );
    const midDefault = await expectJson<SpendingSummaryResult>(
      await app.get(`${app.personal}/summary?date_from=2026-01-01&date_to=2026-02-28`, febOwner),
      200,
    );
    const midReimbOnly = await expectJson<SpendingSummaryResult>(
      await app.get(`${app.personal}/summary?date_from=2026-01-01&date_to=2026-02-28&reimbursement_basis=reimbursed_only`, febOwner),
      200,
    );
    expect(midDefault.reimbursement_deduction_base_cents).toBe(13100);
    expect(midDefault.daily_expense_net_base_cents).toBe(0);
    expect(midReimbOnly.reimbursement_deduction_base_cents).toBe(7100); // 3100 + 4000
    expect(midReimbOnly.daily_expense_net_base_cents).toBe(6000); // 10000 - 4000

    // Finish R3 payout: remaining bank cash = 4100 + offset = 1900 (total cash = 4000 + 4100 = 8100, total_settled = 10000)
    const r3Pay = await expectJson<PayoutResponse>(
      await app.post(
        `${app.personal}/reimbursements/${r3Id}/payouts`,
        {
          idempotency_key: "sec44-r3-pay-part2",
          order_item_id: itemB,
          cash_payout_base_cents: 4100,
          offset_applied_base_cents: 1900,
          offset_applications: [{ adjustment_id: r2Adj.adjustment.id, applied_base_cents: 1900 }],
          reimbursed_account_id: app.fundingId,
          paid_at: "2026-02-12T08:00:00.000Z",
        },
        febOwner,
      ),
      201,
    );
    expect(r3Pay.reimbursement.status).toBe("reimbursed");
    expect(r3Pay.reimbursement.total_reimbursed_base_cents).toBe(10000); // NOT 8100!
    expect(r3Pay.updated_source_reimbursements[0]).toMatchObject({
      id: r2Id,
      status: "settled",
      over_reimbursed_base_cents: 0,
    });

    // Dual conservation verification:
    // Cash: Spent 5100 + 10000 = 15100; Recovered 2000 (refund) + 3000 (R1) + 2000 (R2) + 8100 (R3 cash) = 15100 -> Net = 0!
    const totalCashOut = 5100 + 10000;
    const totalCashIn = 2000 + 3000 + 2000 + 4000 + 4100;
    expect(totalCashOut - totalCashIn).toBe(0);

    // Formula verification across BOTH bases and query_ledger:
    for (const basis of ["submitted_and_reimbursed", "reimbursed_only"] as const) {
      const summary = await expectJson<SpendingSummaryResult>(
        await app.get(`${app.personal}/summary?date_from=2026-01-01&date_to=2026-02-28&reimbursement_basis=${basis}`, febOwner),
        200,
      );
      expect(summary.daily_expense_gross_base_cents).toBe(15100);
      expect(summary.daily_expense_refunded_principal_base_cents).toBe(2000);
      expect(summary.reimbursement_deduction_base_cents).toBe(13100);
      expect(summary.daily_expense_net_base_cents).toBe(0);
      expect(summary.total_all_items_net_base_cents).toBe(0);
      expect(summary.by_accounting_type.find((t) => t.accounting_type === "reimbursable_advance")).toMatchObject({
        allocated_base_cents: 15100,
        refunded_principal_base_cents: 2000,
        reimbursement_deduction_base_cents: 13100,
        net_base_cents: 0,
      });

      const ledger = await expectJson<QueryLedgerResult>(
        await app.get(`${app.personal}/ledger?date_from=2026-01-01&date_to=2026-02-28&reimbursement_basis=${basis}`, febOwner),
        200,
      );
      const ledgerById = new Map(ledger.items.map((item) => [item.id, item]));
      expect(ledgerById.get(itemA)).toMatchObject({
        reimbursement_deduction_base_cents: 3100,
        net_base_cents: 0,
      });
      expect(ledgerById.get(itemB)).toMatchObject({
        reimbursement_deduction_base_cents: 10000,
        net_base_cents: 0,
      });
    }
  });

  it("enforces MCP manage_reimbursement scopes (PAT & OAuth JWT) and Web API session/Origin/Fetch-Site/CSRF/space isolation", async () => {
    const app = await setup();

    const buy = await app.recordPurchase({ idempotency_key: "auth-buy", amount_cents: 4200, title: "办公文具" });
    const itemId = buy.items[0]!.id;

    // 1. Verify MCP tools/list includes manage_reimbursement
    const listToolsRes = await app.mcpRpc(app.pat, { jsonrpc: "2.0", id: "t-list", method: "tools/list" });
    expect(listToolsRes.status).toBe(200);
    const tools = (await listToolsRes.json<{ result: { tools: Array<{ name: string }> } }>()).result.tools;
    expect(tools.map((t) => t.name)).toContain("manage_reimbursement");

    // 2. Read-only PAT & OAuth JWT can list/get, but receive 403 insufficient_scope on write actions
    const readPat = await app.createPat(app.owner, ["ledger:read"]);
    const readJwt = await app.issueOAuthJwt(app.owner, "ledger:read");
    const rwJwt = await app.issueOAuthJwt(app.owner, "ledger:read ledger:write");

    for (const roToken of [readPat, readJwt]) {
      const listCall = await app.mcpCall<ListReimbursementsResult>(roToken, "manage_reimbursement", {
        action: "list",
      });
      expect(listCall.result.isError).toBe(false);
      expect(listCall.result.structuredContent.reimbursements).toEqual([]);

      const writeDenied = await app.mcpRpc(roToken, {
        jsonrpc: "2.0",
        id: "ro-denied",
        method: "tools/call",
        params: {
          name: "manage_reimbursement",
          arguments: {
            action: "create",
            title: "只读令牌拒绝创建",
            items: [{ order_item_id: itemId, claimed_base_cents: 4200 }],
          },
        },
      });
      expect(writeDenied.status).toBe(403);
      expect(writeDenied.headers.get("WWW-Authenticate")).toContain('error="insufficient_scope"');
      expect(writeDenied.headers.get("WWW-Authenticate")).toContain('scope="ledger:write"');
    }

    // 3. Full MCP write lifecycle via OAuth JWT (create -> update -> submit -> record_payout -> get)
    const created = await app.mcpCall<{ reimbursement: ReimbursementRecord }>(rwJwt, "manage_reimbursement", {
      action: "create",
      title: "MCP OAuth 报销单",
      items: [{ order_item_id: itemId, claimed_base_cents: 4200 }],
    });
    expect(created.result.isError, JSON.stringify(created.result.structuredContent)).toBe(false);
    const reimbId = created.result.structuredContent.reimbursement.id;

    const submitted = await app.mcpCall<{ reimbursement: ReimbursementRecord }>(rwJwt, "manage_reimbursement", {
      action: "submit",
      reimbursement_id: reimbId,
    });
    expect(submitted.result.isError).toBe(false);
    expect(submitted.result.structuredContent.reimbursement.status).toBe("submitted");

    const paid = await app.mcpCall<PayoutResponse>(app.pat, "manage_reimbursement", {
      action: "record_payout",
      idempotency_key: "mcp-pay-1",
      reimbursement_id: reimbId,
      order_item_id: itemId,
      cash_payout_base_cents: 4200,
    });
    expect(paid.result.isError).toBe(false);
    expect(paid.result.structuredContent.reimbursement.status).toBe("reimbursed");

    const fetched = await app.mcpCall<{ reimbursement: ReimbursementRecord }>(readJwt, "manage_reimbursement", {
      action: "get",
      reimbursement_id: reimbId,
    });
    expect(fetched.result.isError).toBe(false);
    expect(fetched.result.structuredContent.reimbursement.id).toBe(reimbId);

    // 4. Web API security guards: unauthenticated, Bearer rejected, Origin, Sec-Fetch-Site, CSRF, cross-space isolation
    await expectError(await app.get(`${app.personal}/reimbursements`), 401, "session_required");
    await expectError(
      await app.get(`${app.personal}/reimbursements`, undefined, { Authorization: `Bearer ${app.pat}` }),
      403,
      "credential_not_allowed",
    );
    await expectError(
      await app.post(`${app.personal}/reimbursements`, { title: "跨源测试" }, app.owner, {
        Origin: "https://evil.example.com",
      }),
      403,
      "invalid_origin",
    );
    await expectError(
      await app.post(`${app.personal}/reimbursements`, { title: "跨站测试" }, app.owner, {
        "Sec-Fetch-Site": "cross-site",
      }),
      403,
      "invalid_fetch_site",
    );
    await expectError(
      await app.post(`${app.personal}/reimbursements`, { title: "无CSRF测试" }, app.owner, {
        "X-CSRF-Token": null,
      }),
      403,
      "invalid_csrf_token",
    );

    // Another user cannot access owner's Space reimbursements
    const inv = await expectJson<{ code: string }>(
      await app.post(
        "/api/admin/invites",
        { max_uses: 1, expires_at: "2026-06-20T00:00:00.000Z" },
        app.owner,
      ),
      201,
    );
    const otherUser = await app.login("demo-t9-other", inv.code);
    await expectError(
      await app.get(`${app.personal}/reimbursements`, otherUser),
      403,
      "space_access_required",
    );
    await expectError(
      await app.post(`${app.personal}/reimbursements`, { title: "越权创建" }, otherUser),
      403,
      "space_access_required",
    );
  });

  it("handles single-batch cross-item shared-offset posting, draft-edit reserved-offset floor, allocation-increase reserved guard, 3-hop cycle detection, and concurrent submit cap", async () => {
    const app = await setup("2026-05-01T08:00:00.000Z");

    // 1. Setup R1 over-reimbursed by 1500 on Item 1
    const buy1 = await app.recordPurchase({ idempotency_key: "edge-buy-1", amount_cents: 5000, title: "垫付1" });
    const item1 = buy1.items[0]!.id;
    const r1Id = (
      await expectJson<{ reimbursement: ReimbursementRecord }>(
        await app.post(`${app.personal}/reimbursements`, { title: "R1", items: [{ order_item_id: item1, claimed_base_cents: 5000 }] }, app.owner),
        201,
      )
    ).reimbursement.id;
    await expectJson(await app.post(`${app.personal}/reimbursements/${r1Id}/submit`, {}, app.owner), 200);
    await expectJson(
      await app.post(`${app.personal}/reimbursements/${r1Id}/payouts`, { idempotency_key: "edge-p1", order_item_id: item1, cash_payout_base_cents: 5000 }, app.owner),
      201,
    );
    await expectJson(
      await app.post(`${app.personal}/refunds`, { idempotency_key: "edge-ref1", order_item_id: item1, amount_cents: 1500 }, app.owner),
      201,
    );

    // 2. Draft R2 with 2 items (2000 + 2000); reserve 1500 offset from R1 -> Draft R2
    const buy2 = await app.recordPurchase({
      idempotency_key: "edge-buy-2",
      subtotal_cents: 4000,
      amount_cents: 4000,
      items: [
        { title: "垫付2A", gross_order_cents: 2000 },
        { title: "垫付2B", gross_order_cents: 2000 },
      ],
    });
    const item2a = buy2.items[0]!.id;
    const item2b = buy2.items[1]!.id;
    const r2Id = (
      await expectJson<{ reimbursement: ReimbursementRecord }>(
        await app.post(
          `${app.personal}/reimbursements`,
          {
            title: "R2",
            items: [
              { order_item_id: item2a, claimed_base_cents: 2000 },
              { order_item_id: item2b, claimed_base_cents: 2000 },
            ],
          },
          app.owner,
        ),
        201,
      )
    ).reimbursement.id;

    const adj12 = await expectJson<RecordAdjustmentResult>(
      await app.post(
        `${app.personal}/reimbursements/${r1Id}/adjustments`,
        {
          order_item_id: item1,
          adjustment_type: "next_claim_offset",
          amount_base_cents: 1500,
          offset_target_reimbursement_id: r2Id,
        },
        app.owner,
      ),
      201,
    );

    // Guard A: Draft R2 cannot edit claimed total below incoming reserved offset (1500)
    await expectError(
      await app.patch(
        `${app.personal}/reimbursements/${r2Id}`,
        { items: [{ order_item_id: item2a, claimed_base_cents: 1000 }] },
        app.owner,
      ),
      409,
      "reserved_offset_exceeds_target_balance",
    );

    // Guard B: adjustFrozenAllocation cannot raise Item 1 allocation while reserved offset (1500) would exceed new over_reimbursed
    await expectError(
      await app.post(
        `${app.personal}/order-items/${item1}/allocation-adjustments`,
        {
          allocated_order_cents: 6000,
          allocated_payment_cents: 6000,
          allocated_base_cents: 6000,
          reason: "测试预留超额护栏",
        },
        app.owner,
      ),
      409,
      "reserved_offset_exceeds_over_reimbursed",
    );

    // 3. Submit R2: cash-only full payout without applying reserved offset (1500) is rejected so reserved offset cannot be stranded!
    await expectJson(await app.post(`${app.personal}/reimbursements/${r2Id}/submit`, {}, app.owner), 200);
    await expectError(
      await app.post(
        `${app.personal}/reimbursements/${r2Id}/payouts`,
        {
          idempotency_key: "edge-r2-strand-attempt",
          payouts: [
            { order_item_id: item2a, cash_payout_base_cents: 2000 },
            { order_item_id: item2b, cash_payout_base_cents: 2000 },
          ],
        },
        app.owner,
      ),
      409,
      "reserved_offset_exceeds_target_balance",
    );

    // Apply adj12 (1500) across BOTH item2a (700) and item2b (800) in ONE single atomic record_payout command!
    const batchPay = await expectJson<PayoutResponse>(
      await app.post(
        `${app.personal}/reimbursements/${r2Id}/payouts`,
        {
          idempotency_key: "edge-r2-single-batch",
          payouts: [
            {
              order_item_id: item2a,
              cash_payout_base_cents: 1300,
              offset_applied_base_cents: 700,
              offset_applications: [{ adjustment_id: adj12.adjustment.id, applied_base_cents: 700 }],
            },
            {
              order_item_id: item2b,
              cash_payout_base_cents: 1200,
              offset_applied_base_cents: 800,
              offset_applications: [{ adjustment_id: adj12.adjustment.id, applied_base_cents: 800 }],
            },
          ],
        },
        app.owner,
      ),
      201,
    );
    expect(batchPay.reimbursement.status).toBe("reimbursed");
    expect(batchPay.updated_adjustments[0]).toEqual({
      id: adj12.adjustment.id,
      status: "applied",
      amount_base_cents: 1500,
      cumulative_applied_base_cents: 1500,
    });
    expect(batchPay.updated_source_reimbursements[0]).toMatchObject({
      id: r1Id,
      status: "settled",
      over_reimbursed_base_cents: 0,
    });

    // 4. 3-hop cycle test: R1 -> R2 (applied), refund item2a -> R2 -> R3 (applied), refund item3 -> R3 tries -> R1!
    await expectJson(
      await app.post(`${app.personal}/refunds`, { idempotency_key: "edge-ref2", order_item_id: item2a, amount_cents: 500 }, app.owner),
      201,
    );
    const buy3 = await app.recordPurchase({ idempotency_key: "edge-buy-3", amount_cents: 3000, title: "垫付3" });
    const item3 = buy3.items[0]!.id;
    const r3Id = (
      await expectJson<{ reimbursement: ReimbursementRecord }>(
        await app.post(`${app.personal}/reimbursements`, { title: "R3", items: [{ order_item_id: item3, claimed_base_cents: 3000 }] }, app.owner),
        201,
      )
    ).reimbursement.id;
    await expectJson(await app.post(`${app.personal}/reimbursements/${r3Id}/submit`, {}, app.owner), 200);
    const adj23 = await expectJson<RecordAdjustmentResult>(
      await app.post(
        `${app.personal}/reimbursements/${r2Id}/adjustments`,
        {
          order_item_id: item2a,
          adjustment_type: "next_claim_offset",
          amount_base_cents: 500,
          offset_target_reimbursement_id: r3Id,
        },
        app.owner,
      ),
      201,
    );
    await expectJson(
      await app.post(
        `${app.personal}/reimbursements/${r3Id}/payouts`,
        {
          idempotency_key: "edge-p3",
          order_item_id: item3,
          cash_payout_base_cents: 2500,
          offset_applied_base_cents: 500,
          offset_applications: [{ adjustment_id: adj23.adjustment.id, applied_base_cents: 500 }],
        },
        app.owner,
      ),
      201,
    );
    await expectJson(
      await app.post(`${app.personal}/refunds`, { idempotency_key: "edge-ref3", order_item_id: item3, amount_cents: 400 }, app.owner),
      201,
    );
    // Attempting R3 -> R1 closes 3-hop cycle R1 -> R2 -> R3 -> R1 -> rejected!
    await expectError(
      await app.post(
        `${app.personal}/reimbursements/${r3Id}/adjustments`,
        {
          order_item_id: item3,
          adjustment_type: "next_claim_offset",
          amount_base_cents: 400,
          offset_target_reimbursement_id: r1Id,
        },
        app.owner,
      ),
      409,
      "offset_cycle_detected",
    );

    // 5. Concurrent submit race on a single 1000-cent Order Item: two drafts each claiming 800 race to submit -> only ONE succeeds!
    const buyRace = await app.recordPurchase({ idempotency_key: "race-buy", amount_cents: 1000, title: "竞态明细" });
    const raceItem = buyRace.items[0]!.id;
    const d1Id = (
      await expectJson<{ reimbursement: ReimbursementRecord }>(
        await app.post(`${app.personal}/reimbursements`, { title: "竞态草稿1", items: [{ order_item_id: raceItem, claimed_base_cents: 800 }] }, app.owner),
        201,
      )
    ).reimbursement.id;
    const d2Id = (
      await expectJson<{ reimbursement: ReimbursementRecord }>(
        await app.post(`${app.personal}/reimbursements`, { title: "竞态草稿2", items: [{ order_item_id: raceItem, claimed_base_cents: 800 }] }, app.owner),
        201,
      )
    ).reimbursement.id;

    const [res1, res2] = await Promise.all([
      app.post(`${app.personal}/reimbursements/${d1Id}/submit`, {}, app.owner),
      app.post(`${app.personal}/reimbursements/${d2Id}/submit`, {}, app.owner),
    ]);
    expect([res1.status, res2.status].sort()).toEqual([200, 409]);

    const submittedSumRow = await app.db
      .prepare(
        `SELECT COALESCE(SUM(ri.claimed_base_cents), 0) AS total
         FROM reimbursement_items ri
         JOIN reimbursements r ON r.space_id = ri.space_id AND r.id = ri.reimbursement_id
         WHERE ri.order_item_id = ? AND r.status != 'draft'`,
      )
      .bind(raceItem)
      .first<{ total: number }>();
    expect(submittedSumRow?.total).toBe(800);
    expect(await app.db.prepare("PRAGMA foreign_key_check").all()).toMatchObject({ results: [] });
  });

  it("P1-1 regression: post-refund follow-up payout recomputes item LIFO across all reimbursements without double-counting excess", async () => {
    const app = await setup("2026-07-01T08:00:00.000Z");

    const buy = await app.recordPurchase({ idempotency_key: "p1-1-buy", amount_cents: 10000, title: "共享明细" });
    const itemId = buy.items[0]!.id;

    // R1 claims 6000, R2 claims 4000
    const r1Id = (
      await expectJson<{ reimbursement: ReimbursementRecord }>(
        await app.post(`${app.personal}/reimbursements`, { title: "P1-1 R1", items: [{ order_item_id: itemId, claimed_base_cents: 6000 }] }, app.owner),
        201,
      )
    ).reimbursement.id;
    const r2Id = (
      await expectJson<{ reimbursement: ReimbursementRecord }>(
        await app.post(`${app.personal}/reimbursements`, { title: "P1-1 R2", items: [{ order_item_id: itemId, claimed_base_cents: 4000 }] }, app.owner),
        201,
      )
    ).reimbursement.id;

    await expectJson(await app.post(`${app.personal}/reimbursements/${r1Id}/submit`, {}, app.owner), 200);
    await expectJson(await app.post(`${app.personal}/reimbursements/${r2Id}/submit`, {}, app.owner), 200);

    // T1: pay R2 1000; T2: pay R1 6000
    await expectJson(
      await app.post(
        `${app.personal}/reimbursements/${r2Id}/payouts`,
        { idempotency_key: "p1-1-t1", order_item_id: itemId, cash_payout_base_cents: 1000, paid_at: "2026-07-02T01:00:00.000Z" },
        app.owner,
      ),
      201,
    );
    await expectJson(
      await app.post(
        `${app.personal}/reimbursements/${r1Id}/payouts`,
        { idempotency_key: "p1-1-t2", order_item_id: itemId, cash_payout_base_cents: 6000, paid_at: "2026-07-03T01:00:00.000Z" },
        app.owner,
      ),
      201,
    );

    // Refund 4000 -> post_refund = 6000; R1 gets LIFO excess = 1000, R2 stays submitted with claim_excess_flagged = true
    const ref = await expectJson<RefundResponse>(
      await app.post(`${app.personal}/refunds`, { idempotency_key: "p1-1-ref", order_item_id: itemId, amount_cents: 4000 }, app.owner),
      201,
    );
    expect(ref.affected_reimbursements.find((r) => r.id === r1Id)).toMatchObject({
      status: "over_reimbursed",
      over_reimbursed_base_cents: 1000,
    });
    expect(ref.affected_reimbursements.find((r) => r.id === r2Id)).toMatchObject({
      status: "submitted",
      claim_excess_flagged: true,
      over_reimbursed_base_cents: 0,
    });

    // T3: pay R2 another 1000 -> total reimbursed = 8000, post_refund = 6000, total excess MUST be 2000 (LIFO: R2=1000, R1=1000)
    const p3 = await expectJson<PayoutResponse>(
      await app.post(
        `${app.personal}/reimbursements/${r2Id}/payouts`,
        { idempotency_key: "p1-1-t3", order_item_id: itemId, cash_payout_base_cents: 1000, paid_at: "2026-07-04T01:00:00.000Z" },
        app.owner,
      ),
      201,
    );
    expect(p3.reimbursement).toMatchObject({
      id: r2Id,
      status: "over_reimbursed",
      over_reimbursed_base_cents: 1000,
    });

    const [r1After, r2After] = await Promise.all([
      expectJson<{ reimbursement: ReimbursementRecord }>(await app.get(`${app.personal}/reimbursements/${r1Id}`, app.owner), 200),
      expectJson<{ reimbursement: ReimbursementRecord }>(await app.get(`${app.personal}/reimbursements/${r2Id}`, app.owner), 200),
    ]);
    expect(r1After.reimbursement.over_reimbursed_base_cents).toBe(1000);
    expect(r2After.reimbursement.over_reimbursed_base_cents).toBe(1000);
    expect(r1After.reimbursement.over_reimbursed_base_cents + r2After.reimbursement.over_reimbursed_base_cents).toBe(2000);

    // Also verify backdated follow-up payout shifts LIFO excess onto sibling R1 cleanly without double-counting
    const buy2 = await app.recordPurchase({ idempotency_key: "p1-1-buy-2", amount_cents: 10000, title: "回溯LIFO明细" });
    const item2 = buy2.items[0]!.id;
    const b1Id = (
      await expectJson<{ reimbursement: ReimbursementRecord }>(
        await app.post(`${app.personal}/reimbursements`, { title: "P1-1 回溯 R1", items: [{ order_item_id: item2, claimed_base_cents: 6000 }] }, app.owner),
        201,
      )
    ).reimbursement.id;
    const b2Id = (
      await expectJson<{ reimbursement: ReimbursementRecord }>(
        await app.post(`${app.personal}/reimbursements`, { title: "P1-1 回溯 R2", items: [{ order_item_id: item2, claimed_base_cents: 4000 }] }, app.owner),
        201,
      )
    ).reimbursement.id;
    await expectJson(await app.post(`${app.personal}/reimbursements/${b1Id}/submit`, {}, app.owner), 200);
    await expectJson(await app.post(`${app.personal}/reimbursements/${b2Id}/submit`, {}, app.owner), 200);
    await expectJson(
      await app.post(
        `${app.personal}/reimbursements/${b2Id}/payouts`,
        { idempotency_key: "p1-1-b-t1", order_item_id: item2, cash_payout_base_cents: 1000, paid_at: "2026-07-02T01:00:00.000Z" },
        app.owner,
      ),
      201,
    );
    await expectJson(
      await app.post(
        `${app.personal}/reimbursements/${b1Id}/payouts`,
        { idempotency_key: "p1-1-b-t2", order_item_id: item2, cash_payout_base_cents: 6000, paid_at: "2026-07-03T01:00:00.000Z" },
        app.owner,
      ),
      201,
    );
    await expectJson(
      await app.post(`${app.personal}/refunds`, { idempotency_key: "p1-1-b-ref", order_item_id: item2, amount_cents: 4000 }, app.owner),
      201,
    );
    // Backdated payout on B2 at T0 < T1 < T2: total reimbursed = 8000, excess = 2000 MUST all land on B1 (T2), B2 stays submitted with over=0
    const pb3 = await expectJson<PayoutResponse>(
      await app.post(
        `${app.personal}/reimbursements/${b2Id}/payouts`,
        { idempotency_key: "p1-1-b-t0", order_item_id: item2, cash_payout_base_cents: 1000, paid_at: "2026-07-01T12:00:00.000Z" },
        app.owner,
      ),
      201,
    );
    expect(pb3.reimbursement).toMatchObject({ id: b2Id, status: "submitted", over_reimbursed_base_cents: 0 });
    const b1After = await expectJson<{ reimbursement: ReimbursementRecord }>(
      await app.get(`${app.personal}/reimbursements/${b1Id}`, app.owner),
      200,
    );
    expect(b1After.reimbursement).toMatchObject({ status: "over_reimbursed", over_reimbursed_base_cents: 2000 });
    expect(await app.db.prepare("PRAGMA foreign_key_check").all()).toMatchObject({ results: [] });
  });

  it("P1-2 regression: refund during partial payout does not deadlock remaining reserved offset (both continuation payout and releasing unapplied remainder work)", async () => {
    const app = await setup("2026-07-10T08:00:00.000Z");

    // Source R_src has over_reimbursed = 2000
    const buySrc = await app.recordPurchase({ idempotency_key: "p1-2-src-buy", amount_cents: 5000, title: "来源明细" });
    const srcItem = buySrc.items[0]!.id;
    const rSrcId = (
      await expectJson<{ reimbursement: ReimbursementRecord }>(
        await app.post(`${app.personal}/reimbursements`, { title: "P1-2 来源单", items: [{ order_item_id: srcItem, claimed_base_cents: 5000 }] }, app.owner),
        201,
      )
    ).reimbursement.id;
    await expectJson(await app.post(`${app.personal}/reimbursements/${rSrcId}/submit`, {}, app.owner), 200);
    await expectJson(
      await app.post(`${app.personal}/reimbursements/${rSrcId}/payouts`, { idempotency_key: "p1-2-src-pay", order_item_id: srcItem, cash_payout_base_cents: 5000 }, app.owner),
      201,
    );
    await expectJson(
      await app.post(`${app.personal}/refunds`, { idempotency_key: "p1-2-src-ref", order_item_id: srcItem, amount_cents: 2000 }, app.owner),
      201,
    );

    // Target R_target claims 10000 on Item B; reserve 2000 offset from R_src -> R_target
    const buyTgt = await app.recordPurchase({ idempotency_key: "p1-2-tgt-buy", amount_cents: 10000, title: "目标明细" });
    const tgtItem = buyTgt.items[0]!.id;
    const rTargetId = (
      await expectJson<{ reimbursement: ReimbursementRecord }>(
        await app.post(`${app.personal}/reimbursements`, { title: "P1-2 目标单", items: [{ order_item_id: tgtItem, claimed_base_cents: 10000 }] }, app.owner),
        201,
      )
    ).reimbursement.id;
    await expectJson(await app.post(`${app.personal}/reimbursements/${rTargetId}/submit`, {}, app.owner), 200);

    const adj = await expectJson<RecordAdjustmentResult>(
      await app.post(
        `${app.personal}/reimbursements/${rSrcId}/adjustments`,
        {
          order_item_id: srcItem,
          adjustment_type: "next_claim_offset",
          amount_base_cents: 2000,
          offset_target_reimbursement_id: rTargetId,
        },
        app.owner,
      ),
      201,
    );

    // Payout #1 on R_target: cash 3000 + offset 1000 (adj now applied=1000, remaining=1000; R_target reimbursed=4000/10000)
    await expectJson<PayoutResponse>(
      await app.post(
        `${app.personal}/reimbursements/${rTargetId}/payouts`,
        {
          idempotency_key: "p1-2-tgt-p1",
          order_item_id: tgtItem,
          cash_payout_base_cents: 3000,
          offset_applied_base_cents: 1000,
          offset_applications: [{ adjustment_id: adj.adjustment.id, applied_base_cents: 1000 }],
        },
        app.owner,
      ),
      201,
    );

    // Refund 7000 on Item B -> post_refund = 3000 -> R_target over_reimbursed = 1000
    await expectJson<RefundResponse>(
      await app.post(`${app.personal}/refunds`, { idempotency_key: "p1-2-tgt-ref", order_item_id: tgtItem, amount_cents: 7000 }, app.owner),
      201,
    );

    // R_target resolves its 1000 excess via cash_return -> MUST NOT permanently lock into 'settled' while unpaid 6000 remains!
    const ret = await expectJson<RecordAdjustmentResult>(
      await app.post(
        `${app.personal}/reimbursements/${rTargetId}/adjustments`,
        { order_item_id: tgtItem, adjustment_type: "cash_return", amount_base_cents: 1000 },
        app.owner,
      ),
      201,
    );
    expect(ret.source_reimbursement.status).toBe("submitted");
    expect(ret.source_reimbursement.settled_at).toBeNull();

    // Path A: Release the unapplied 1000 remainder of adj from R_src while preserving the 1000 already-applied record!
    const released = await expectJson<CancelAdjustmentResult>(
      await app.post(`${app.personal}/reimbursements/${rSrcId}/adjustments/${adj.adjustment.id}/cancel`, {}, app.owner),
      200,
    );
    expect(released.adjustment.status).toBe("applied");
    expect(released.adjustment.amount_base_cents).toBe(1000);
    expect(released.adjustment.applied_base_cents).toBe(1000);
    expect(released.adjustment.released_base_cents).toBe(1000);

    // Repeating cancel after remainder is released rejects with 409 adjustment_not_cancellable
    await expectError(
      await app.post(`${app.personal}/reimbursements/${rSrcId}/adjustments/${adj.adjustment.id}/cancel`, {}, app.owner),
      409,
      "adjustment_not_cancellable",
    );

    // Existing offset application row (1000) is preserved, and R_src now has 1000 available_over_reimbursed to settle cleanly!
    const appRows = await app.db
      .prepare(`SELECT applied_base_cents FROM reimbursement_offset_applications WHERE adjustment_id = ?`)
      .bind(adj.adjustment.id)
      .all<{ applied_base_cents: number }>();
    expect(appRows.results).toEqual([{ applied_base_cents: 1000 }]);

    const srcAfterRelease = await expectJson<{ reimbursement: ReimbursementRecord }>(
      await app.get(`${app.personal}/reimbursements/${rSrcId}`, app.owner),
      200,
    );
    expect(srcAfterRelease.reimbursement.over_reimbursed_base_cents).toBe(1000);
    expect(srcAfterRelease.reimbursement.items[0]!.available_over_reimbursed_base_cents).toBe(1000);

    const srcFinish = await expectJson<RecordAdjustmentResult>(
      await app.post(
        `${app.personal}/reimbursements/${rSrcId}/adjustments`,
        { order_item_id: srcItem, adjustment_type: "cash_return", amount_base_cents: 1000 },
        app.owner,
      ),
      201,
    );
    expect(srcFinish.source_reimbursement).toMatchObject({ status: "settled", over_reimbursed_base_cents: 0 });

    // Path B: Also verify multi-item partially-paid target returning to 'submitted' can continue posting remaining reserved offset on Item 2!
    const buySrc2 = await app.recordPurchase({ idempotency_key: "p1-2b-src", amount_cents: 3000, title: "来源2" });
    const srcItem2 = buySrc2.items[0]!.id;
    const rSrc2Id = (
      await expectJson<{ reimbursement: ReimbursementRecord }>(
        await app.post(`${app.personal}/reimbursements`, { title: "来源单2", items: [{ order_item_id: srcItem2, claimed_base_cents: 3000 }] }, app.owner),
        201,
      )
    ).reimbursement.id;
    await expectJson(await app.post(`${app.personal}/reimbursements/${rSrc2Id}/submit`, {}, app.owner), 200);
    await expectJson(
      await app.post(`${app.personal}/reimbursements/${rSrc2Id}/payouts`, { idempotency_key: "p1-2b-src-p", order_item_id: srcItem2, cash_payout_base_cents: 3000 }, app.owner),
      201,
    );
    await expectJson(
      await app.post(`${app.personal}/refunds`, { idempotency_key: "p1-2b-src-ref", order_item_id: srcItem2, amount_cents: 2000 }, app.owner),
      201,
    );

    const buyTgt2 = await app.recordPurchase({
      idempotency_key: "p1-2b-tgt",
      subtotal_cents: 10000,
      amount_cents: 10000,
      items: [
        { title: "目标2-明细1", gross_order_cents: 4000 },
        { title: "目标2-明细2", gross_order_cents: 6000 },
      ],
    });
    const t2Item1 = buyTgt2.items[0]!.id;
    const t2Item2 = buyTgt2.items[1]!.id;
    const rTgt2Id = (
      await expectJson<{ reimbursement: ReimbursementRecord }>(
        await app.post(
          `${app.personal}/reimbursements`,
          {
            title: "目标单2",
            items: [
              { order_item_id: t2Item1, claimed_base_cents: 4000 },
              { order_item_id: t2Item2, claimed_base_cents: 6000 },
            ],
          },
          app.owner,
        ),
        201,
      )
    ).reimbursement.id;
    await expectJson(await app.post(`${app.personal}/reimbursements/${rTgt2Id}/submit`, {}, app.owner), 200);
    const adj2 = await expectJson<RecordAdjustmentResult>(
      await app.post(
        `${app.personal}/reimbursements/${rSrc2Id}/adjustments`,
        { order_item_id: srcItem2, adjustment_type: "next_claim_offset", amount_base_cents: 2000, offset_target_reimbursement_id: rTgt2Id },
        app.owner,
      ),
      201,
    );
    await expectJson(
      await app.post(
        `${app.personal}/reimbursements/${rTgt2Id}/payouts`,
        {
          idempotency_key: "p1-2b-p1",
          order_item_id: t2Item1,
          cash_payout_base_cents: 3000,
          offset_applied_base_cents: 1000,
          offset_applications: [{ adjustment_id: adj2.adjustment.id, applied_base_cents: 1000 }],
        },
        app.owner,
      ),
      201,
    );
    await expectJson(
      await app.post(`${app.personal}/refunds`, { idempotency_key: "p1-2b-ref1", order_item_id: t2Item1, amount_cents: 1000 }, app.owner),
      201,
    );
    await expectJson(
      await app.post(`${app.personal}/reimbursements/${rTgt2Id}/adjustments`, { order_item_id: t2Item1, adjustment_type: "cash_return", amount_base_cents: 1000 }, app.owner),
      201,
    );
    // Continue paying t2Item2 applying the remaining 1000 of adj2 -> succeeds cleanly!
    const p2 = await expectJson<PayoutResponse>(
      await app.post(
        `${app.personal}/reimbursements/${rTgt2Id}/payouts`,
        {
          idempotency_key: "p1-2b-p2",
          order_item_id: t2Item2,
          cash_payout_base_cents: 5000,
          offset_applied_base_cents: 1000,
          offset_applications: [{ adjustment_id: adj2.adjustment.id, applied_base_cents: 1000 }],
        },
        app.owner,
      ),
      201,
    );
    expect(p2.reimbursement.status).toBe("reimbursed");
    expect(p2.updated_source_reimbursements[0]).toMatchObject({ id: rSrc2Id, status: "settled", over_reimbursed_base_cents: 0 });
    expect(await app.db.prepare("PRAGMA foreign_key_check").all()).toMatchObject({ results: [] });
  });

  it("P1-3 regression: cancelling or deleting a target draft with reserved offsets atomically cancels reservations, releases source excess, and retains FK audit trail", async () => {
    const app = await setup("2026-07-20T08:00:00.000Z");

    // Source R_src has over_reimbursed = 2000
    const buySrc = await app.recordPurchase({ idempotency_key: "p1-3-src-buy", amount_cents: 5000, title: "P1-3来源" });
    const srcItem = buySrc.items[0]!.id;
    const rSrcId = (
      await expectJson<{ reimbursement: ReimbursementRecord }>(
        await app.post(`${app.personal}/reimbursements`, { title: "P1-3 来源单", items: [{ order_item_id: srcItem, claimed_base_cents: 5000 }] }, app.owner),
        201,
      )
    ).reimbursement.id;
    await expectJson(await app.post(`${app.personal}/reimbursements/${rSrcId}/submit`, {}, app.owner), 200);
    await expectJson(
      await app.post(`${app.personal}/reimbursements/${rSrcId}/payouts`, { idempotency_key: "p1-3-src-p", order_item_id: srcItem, cash_payout_base_cents: 5000 }, app.owner),
      201,
    );
    await expectJson(
      await app.post(`${app.personal}/refunds`, { idempotency_key: "p1-3-src-ref", order_item_id: srcItem, amount_cents: 2000 }, app.owner),
      201,
    );

    // Target Draft D1 claims 5000; reserve 2000 from R_src -> Draft D1
    const buyTgt = await app.recordPurchase({ idempotency_key: "p1-3-tgt-buy", amount_cents: 5000, title: "P1-3草稿明细" });
    const tgtItem = buyTgt.items[0]!.id;
    const d1Id = (
      await expectJson<{ reimbursement: ReimbursementRecord }>(
        await app.post(`${app.personal}/reimbursements`, { title: "P1-3 目标草稿1", items: [{ order_item_id: tgtItem, claimed_base_cents: 5000 }] }, app.owner),
        201,
      )
    ).reimbursement.id;
    const adj1 = await expectJson<RecordAdjustmentResult>(
      await app.post(
        `${app.personal}/reimbursements/${rSrcId}/adjustments`,
        { order_item_id: srcItem, adjustment_type: "next_claim_offset", amount_base_cents: 2000, offset_target_reimbursement_id: d1Id },
        app.owner,
      ),
      201,
    );

    // Verify source available over_reimbursed is currently 0
    const srcBefore = await expectJson<{ reimbursement: ReimbursementRecord }>(
      await app.get(`${app.personal}/reimbursements/${rSrcId}`, app.owner),
      200,
    );
    expect(srcBefore.reimbursement.items[0]!.available_over_reimbursed_base_cents).toBe(0);

    // Calling DELETE on draft D1 with reserved offset atomically cancels adj1, clears D1 items, retains FK audit row!
    const delRes = await expectJson<{
      audit_retained: boolean;
      cancelled_adjustment_ids: string[];
      reimbursement: ReimbursementRecord;
    }>(await app.del(`${app.personal}/reimbursements/${d1Id}`, app.owner), 200);
    expect(delRes.audit_retained).toBe(true);
    expect(delRes.cancelled_adjustment_ids).toEqual([adj1.adjustment.id]);
    expect(delRes.reimbursement.items).toEqual([]);
    expect(delRes.reimbursement.total_claimed_base_cents).toBe(0);

    // Source adj1 is now 'cancelled' and available_over_reimbursed is restored to 2000!
    const srcAfter = await expectJson<{ reimbursement: ReimbursementRecord }>(
      await app.get(`${app.personal}/reimbursements/${rSrcId}`, app.owner),
      200,
    );
    expect(srcAfter.reimbursement.items[0]!.available_over_reimbursed_base_cents).toBe(2000);
    expect(srcAfter.reimbursement.adjustments.find((a) => a.id === adj1.adjustment.id)?.status).toBe("cancelled");

    // Also verify POST .../cancel (and MCP action='cancel') on a second target draft D2
    const d2Id = (
      await expectJson<{ reimbursement: ReimbursementRecord }>(
        await app.post(`${app.personal}/reimbursements`, { title: "P1-3 目标草稿2", items: [{ order_item_id: tgtItem, claimed_base_cents: 5000 }] }, app.owner),
        201,
      )
    ).reimbursement.id;
    const adj2 = await expectJson<RecordAdjustmentResult>(
      await app.post(
        `${app.personal}/reimbursements/${rSrcId}/adjustments`,
        { order_item_id: srcItem, adjustment_type: "next_claim_offset", amount_base_cents: 2000, offset_target_reimbursement_id: d2Id },
        app.owner,
      ),
      201,
    );
    const cancelRes = await expectJson<{
      audit_retained: boolean;
      cancelled_adjustment_ids: string[];
      reimbursement: ReimbursementRecord;
    }>(await app.post(`${app.personal}/reimbursements/${d2Id}/cancel`, {}, app.owner), 200);
    expect(cancelRes.audit_retained).toBe(true);
    expect(cancelRes.cancelled_adjustment_ids).toEqual([adj2.adjustment.id]);
    expect(cancelRes.reimbursement.items).toEqual([]);

    // Also verify MCP manage_reimbursement(action='cancel') releases reserved offsets on a target draft
    const d3Id = (
      await expectJson<{ reimbursement: ReimbursementRecord }>(
        await app.post(`${app.personal}/reimbursements`, { title: "P1-3 MCP目标草稿3", items: [{ order_item_id: tgtItem, claimed_base_cents: 5000 }] }, app.owner),
        201,
      )
    ).reimbursement.id;
    const adj3 = await expectJson<RecordAdjustmentResult>(
      await app.post(
        `${app.personal}/reimbursements/${rSrcId}/adjustments`,
        { order_item_id: srcItem, adjustment_type: "next_claim_offset", amount_base_cents: 2000, offset_target_reimbursement_id: d3Id },
        app.owner,
      ),
      201,
    );
    const mcpCancel = await app.mcpCall<{
      audit_retained: boolean;
      cancelled_adjustment_ids: string[];
      reimbursement: ReimbursementRecord;
    }>(app.pat, "manage_reimbursement", {
      action: "cancel",
      reimbursement_id: d3Id,
    });
    expect(mcpCancel.result.isError).toBe(false);
    expect(mcpCancel.result.structuredContent.audit_retained).toBe(true);
    expect(mcpCancel.result.structuredContent.cancelled_adjustment_ids).toEqual([adj3.adjustment.id]);
    expect(mcpCancel.result.structuredContent.reimbursement.items).toEqual([]);

    // Source can immediately settle via cash_return now that all reservations are released
    const srcSettled = await expectJson<RecordAdjustmentResult>(
      await app.post(
        `${app.personal}/reimbursements/${rSrcId}/adjustments`,
        { order_item_id: srcItem, adjustment_type: "cash_return", amount_base_cents: 2000 },
        app.owner,
      ),
      201,
    );
    expect(srcSettled.source_reimbursement).toMatchObject({ status: "settled", over_reimbursed_base_cents: 0 });
    expect(await app.db.prepare("PRAGMA foreign_key_check").all()).toMatchObject({ results: [] });
  });
});
