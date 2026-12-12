import { reset } from "cloudflare:test";
import { afterEach, describe, expect, it } from "vitest";
import { hashToken, randomToken } from "../src/auth/crypto";
import type { PurchaseResult } from "../src/ledger/purchases";
import type { SpendingSummaryResult } from "../src/ledger/queries";
import type { RefundResult } from "../src/ledger/refunds";
import type { ReimbursementRecord } from "../src/ledger/reimbursements";
import type {
  AdjustFrozenAllocationReviewResult,
  ConfirmPaymentReconciledResult,
  ResolveItemResult,
  ResolveReimbursementExcessHintResult,
  ReviewQueueResult,
} from "../src/ledger/review-queue";
import { FakeExternalOAuth } from "./helpers/fake-external-oauth";
import { createTestSeam } from "./helpers/seam";

const ORIGIN = "https://ledger.example.com";
const RESOURCE = `${ORIGIN}/mcp`;
const REDIRECT = "http://127.0.0.1:43211/callback";
const BOOTSTRAP = "demo-t11-bootstrap-secret";
const JWT_SECRET = "demo-t11-jwt-signing-secret-value";

type Session = {
  cookie: string;
  csrf: string;
  userId: string;
  spaceId: string;
};

type PurchaseResponse = PurchaseResult & { idempotent_replay: boolean };
type RefundResponse = RefundResult & { idempotent_replay: boolean };

async function setup(options: { initialTime?: string; upToPrefix?: string } = {}) {
  const idp = new FakeExternalOAuth();
  const seam = await createTestSeam({
    ...(options.upToPrefix ? { upToPrefix: options.upToPrefix } : {}),
    initialTime: options.initialTime ?? "2026-06-15T17:00:00.000Z",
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
    for (const [key, value] of Object.entries(extraHeaders)) {
      if (value === null) headers.delete(key);
      else headers.set(key, value);
    }
    return seam.fetch(path, {
      method,
      headers,
      ...(data !== undefined ? { body: JSON.stringify(data) } : {}),
    });
  }

  const get = (path: string, session?: Session, extra: Record<string, string | null> = {}) =>
    send("GET", path, undefined, session, extra);
  const post = (
    path: string,
    data?: object,
    session?: Session,
    extra: Record<string, string | null> = {},
  ) => send("POST", path, data, session, extra);
  const patch = (
    path: string,
    data: object,
    session?: Session,
    extra: Record<string, string | null> = {},
  ) => send("PATCH", path, data, session, extra);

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
    const res = await post("/api/tokens", { name: "demo-t11-pat", scopes }, session);
    expect(res.status, await res.clone().text()).toBe(201);
    return (await res.json<{ token: string }>()).token;
  }

  async function issueOAuthJwt(session: Session, scope: string): Promise<string> {
    const regRes = await seam.fetch("/oauth/register", {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({
        client_name: "demo-t11-mcp-client",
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
      state: "t11-state",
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
      headers: { "Content-Type": "application/x-www-form-urlencoded" },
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

  async function mcpRpc(token: string, body: Record<string, unknown>) {
    return seam.fetch("/mcp", {
      method: "POST",
      headers: {
        Authorization: `Bearer ${token}`,
        "Content-Type": "application/json",
        Accept: "application/json",
      },
      body: JSON.stringify(body),
    });
  }

  async function callMcpTool<T>(
    token: string,
    name: string,
    args: Record<string, unknown>,
    id = "t11-rpc",
  ): Promise<{ httpStatus: number; isError: boolean; data: T }> {
    const res = await mcpRpc(token, {
      jsonrpc: "2.0",
      id,
      method: "tools/call",
      params: { name, arguments: args },
    });
    const json = await res.json<{
      result?: { isError: boolean; structuredContent: T };
      error?: { code: number; message: string };
    }>();
    return {
      httpStatus: res.status,
      isError: json.result?.isError ?? true,
      data: (json.result?.structuredContent ?? json.error) as T,
    };
  }

  const admin = await login("admin-t11");
  const personal = `/api/spaces/${admin.spaceId}`;
  const fundingAccountId = await createAccount(
    personal,
    { name: "Demo Debit Card", account_kind: "funding_account", funding_subtype: "debit_card" },
    admin,
  );
  const channelAccountId = await createAccount(
    personal,
    { name: "Demo Pay Channel", account_kind: "payment_channel" },
    admin,
  );
  const foodCatId = await createCategory(personal, { name: "Demo Dining", level: 1 }, admin);
  const officeCatId = await createCategory(personal, { name: "Demo Office", level: 1 }, admin);
  const travelCatId = await createCategory(personal, { name: "Demo Travel", level: 1 }, admin);
  const patRw = await createPat(admin, ["ledger:read", "ledger:write"]);
  const patRo = await createPat(admin, ["ledger:read"]);

  return {
    seam,
    db: seam.db,
    clock: seam.clock,
    admin,
    personal,
    fundingAccountId,
    channelAccountId,
    foodCatId,
    officeCatId,
    travelCatId,
    patRw,
    patRo,
    get,
    post,
    patch,
    login,
    createAccount,
    createCategory,
    createPat,
    issueOAuthJwt,
    mcpRpc,
    callMcpTool,
  };
}

async function expectJson<T>(res: Response, expectedStatus: number): Promise<T> {
  const text = await res.text();
  expect(res.status, text).toBe(expectedStatus);
  return JSON.parse(text) as T;
}

async function expectError(res: Response, expectedStatus: number, expectedCode: string) {
  const body = await expectJson<{ error: string }>(res, expectedStatus);
  expect(body.error).toBe(expectedCode);
}

describe("T11 review queue closure (MCP resolve_review_item + Web review queue API)", () => {
  afterEach(async () => {
    await reset();
  });

  it("aggregates estimated items, combined payment discrepancies, frozen items, and reimbursement excess alerts while strictly excluding draft_import", async () => {
    const app = await setup();

    // 1. Estimated order item (balanced single payment)
    const estimatedBuy = await expectJson<PurchaseResponse>(
      await app.post(
        `${app.personal}/purchases`,
        {
          idempotency_key: "t11-est-1",
          funding_account_id: app.fundingAccountId,
          merchant_name: "Demo Cafe",
          title: "Estimated Lunch",
          category_id: app.foodCatId,
          subtotal_cents: 4500,
          amount_cents: 4500,
          is_estimated: true,
        },
        app.admin,
      ),
      201,
    );
    const estimatedItemId = estimatedBuy.items[0]!.id;

    // 2. Combined payment with allocation discrepancy + frozen item (crowded-out sibling)
    const combBuy1 = await expectJson<PurchaseResponse>(
      await app.post(
        `${app.personal}/purchases`,
        {
          idempotency_key: "t11-comb-1",
          funding_account_id: app.fundingAccountId,
          channel_account_id: app.channelAccountId,
          external_payment_no: "DEMO-COMB-001",
          external_order_no: "DEMO-ORD-A",
          merchant_name: "Demo Mall A",
          title: "Desk Lamp",
          category_id: app.officeCatId,
          subtotal_cents: 6000,
          amount_cents: 10000,
        },
        app.admin,
      ),
      201,
    );
    const frozenItemId = combBuy1.items[0]!.id;
    // Partial refund freezes frozenItemId at allocated=10000, refunded=1000
    await expectJson<RefundResponse>(
      await app.post(
        `${app.personal}/refunds`,
        {
          idempotency_key: "t11-comb-ref-1",
          order_item_id: frozenItemId,
          amount_cents: 1000,
        },
        app.admin,
      ),
      201,
    );
    // Sibling order on same combined payment gets crowded out to 0
    const combBuy2 = await expectJson<PurchaseResponse>(
      await app.post(
        `${app.personal}/purchases`,
        {
          idempotency_key: "t11-comb-2",
          funding_account_id: app.fundingAccountId,
          channel_account_id: app.channelAccountId,
          external_payment_no: "DEMO-COMB-001",
          external_order_no: "DEMO-ORD-B",
          merchant_name: "Demo Mall B",
          title: "Cable Pack",
          category_id: app.officeCatId,
          subtotal_cents: 4000,
          amount_cents: 10000,
        },
        app.admin,
      ),
      201,
    );
    expect(combBuy2.payment.id).toBe(combBuy1.payment.id);
    expect(combBuy2.payment.reconcile_status).toBe("needs_review");

    // 3. Reimbursements: draft claim_excess_flagged + over_reimbursed paid claim
    const reimbPurchase = await expectJson<PurchaseResponse>(
      await app.post(
        `${app.personal}/purchases`,
        {
          idempotency_key: "t11-reimb-buy",
          funding_account_id: app.fundingAccountId,
          merchant_name: "Demo Airline",
          title: "Business Ticket",
          category_id: app.travelCatId,
          accounting_type: "reimbursable_advance",
          subtotal_cents: 10000,
          amount_cents: 10000,
        },
        app.admin,
      ),
      201,
    );
    const reimbOrderItemId = reimbPurchase.items[0]!.id;

    // Paid reimbursement for 7000
    const paidReimb = await expectJson<{ reimbursement: ReimbursementRecord }>(
      await app.post(
        `${app.personal}/reimbursements`,
        {
          title: "Demo Paid Travel Claim",
          items: [{ order_item_id: reimbOrderItemId, claimed_base_cents: 7000 }],
        },
        app.admin,
      ),
      201,
    );
    await expectJson(
      await app.post(`${app.personal}/reimbursements/${paidReimb.reimbursement.id}/submit`, {}, app.admin),
      200,
    );
    await expectJson(
      await app.post(
        `${app.personal}/reimbursements/${paidReimb.reimbursement.id}/payouts`,
        {
          idempotency_key: "t11-payout-1",
          order_item_id: reimbOrderItemId,
          cash_payout_base_cents: 7000,
          reimbursed_account_id: app.fundingAccountId,
        },
        app.admin,
      ),
      201,
    );

    // Draft reimbursement for remaining 3000 (initially not flagged)
    const draftReimb = await expectJson<{ reimbursement: ReimbursementRecord }>(
      await app.post(
        `${app.personal}/reimbursements`,
        {
          title: "Demo Draft Excess Claim",
          items: [{ order_item_id: reimbOrderItemId, claimed_base_cents: 3000 }],
        },
        app.admin,
      ),
      201,
    );
    expect(draftReimb.reimbursement.claim_excess_flagged).toBe(false);

    // Refund 5000 on reimbOrderItemId -> post_refund_base drops 10000 -> 5000:
    // - paidReimb becomes over_reimbursed (7000 - 5000 = 2000)
    // - draftReimb becomes claim_excess_flagged = 1
    await expectJson<RefundResponse>(
      await app.post(
        `${app.personal}/refunds`,
        {
          idempotency_key: "t11-reimb-ref",
          order_item_id: reimbOrderItemId,
          amount_cents: 5000,
        },
        app.admin,
      ),
      201,
    );

    // 4. Staged draft_import payment/order/order_item (even with is_estimated = 1) must be excluded!
    const nowIso = app.clock.nowIso();
    const draftBatchId = "batch-demo-t11";
    const draftPaymentId = "pay-draft-demo-t11";
    const draftOrderId = "ord-draft-demo-t11";
    const draftItemId = "oi-draft-demo-t11";
    await app.db.batch([
      app.db
        .prepare(
          `INSERT INTO import_batches (id, space_id, created_by_user_id, source_platform, filename, status, created_at)
           VALUES (?, ?, ?, 'demo_csv', 'demo.csv', 'draft', ?)`,
        )
        .bind(draftBatchId, app.admin.spaceId, app.admin.userId, nowIso),
      app.db
        .prepare(
          `INSERT INTO payments (
             id, space_id, funding_account_id, payer_user_id, idempotency_key, currency,
             amount_cents, base_amount_cents, fx_source, paid_at, paid_on, reconcile_status,
             import_batch_id, created_by_user_id, created_at, updated_at
           ) VALUES (?, ?, ?, ?, 'draft-idem-1', 'CNY', 2500, 2500, 'same_currency', ?, '2026-06-15', 'draft_import', ?, ?, ?, ?)`,
        )
        .bind(
          draftPaymentId, app.admin.spaceId, app.fundingAccountId, app.admin.userId,
          nowIso, draftBatchId, app.admin.userId, nowIso, nowIso,
        ),
      app.db
        .prepare(
          `INSERT INTO orders (
             id, space_id, payment_id, merchant_name, currency, subtotal_cents,
             allocated_payment_cents, allocated_base_cents, ordered_on, reconcile_status,
             import_batch_id, created_at, updated_at
           ) VALUES (?, ?, ?, 'Draft Merchant', 'CNY', 2500, 2500, 2500, '2026-06-15', 'draft_import', ?, ?, ?)`,
        )
        .bind(draftOrderId, app.admin.spaceId, draftPaymentId, draftBatchId, nowIso, nowIso),
      app.db
        .prepare(
          `INSERT INTO order_items (
             id, space_id, order_id, title, category_id, accounting_type, gross_order_cents,
             allocated_order_cents, allocated_payment_cents, allocated_base_cents,
             is_estimated, reconcile_status, import_batch_id, created_at, updated_at
           ) VALUES (?, ?, ?, 'Draft Imported Row', ?, 'daily_expense', 2500, 2500, 2500, 2500, 1, 'draft_import', ?, ?, ?)`,
        )
        .bind(draftItemId, app.admin.spaceId, draftOrderId, app.foodCatId, draftBatchId, nowIso, nowIso),
    ]);

    // Verify via Web API GET /review-queue
    const webQueue = await expectJson<ReviewQueueResult>(
      await app.get(`${app.personal}/review-queue`, app.admin),
      200,
    );

    expect(webQueue.order_items.map((item) => item.order_item_id).sort()).toEqual(
      [estimatedItemId, frozenItemId, combBuy2.items[0]!.id].sort(),
    );
    expect(webQueue.order_items.some((item) => item.order_item_id === draftItemId)).toBe(false);

    const estEntry = webQueue.order_items.find((item) => item.order_item_id === estimatedItemId)!;
    expect(estEntry).toMatchObject({
      is_estimated: true,
      allocation_frozen: false,
      merchant_name: "Demo Cafe",
      title: "Estimated Lunch",
      category_id: app.foodCatId,
      allocated_base_cents: 4500,
      refunded_order_cents: 0,
      refunded_principal_base_cents: 0,
    });
    expect(estEntry.reasons).toContain("estimated_item");

    const frozenEntry = webQueue.order_items.find((item) => item.order_item_id === frozenItemId)!;
    expect(frozenEntry).toMatchObject({
      allocation_frozen: true,
      allocated_order_cents: 10000,
      refunded_order_cents: 1000,
      refunded_principal_base_cents: 1000,
    });
    expect(frozenEntry.reasons).toContain("frozen_allocation_review");
    expect(frozenEntry.recommended_actions).toContain("adjust_frozen_allocation");

    // Payments bucket includes estimatedBuy.payment and combBuy1.payment, excludes draftPaymentId
    expect(webQueue.payments.map((p) => p.payment_id).sort()).toEqual(
      [estimatedBuy.payment.id, combBuy1.payment.id].sort(),
    );
    expect(webQueue.payments.some((p) => p.payment_id === draftPaymentId)).toBe(false);

    const combPayEntry = webQueue.payments.find((p) => p.payment_id === combBuy1.payment.id)!;
    expect(combPayEntry).toMatchObject({
      amount_cents: 10000,
      items_allocated_payment_cents: 10000,
      payment_diff_cents: 0,
      order_count: 2,
      estimated_item_count: 0,
      frozen_item_count: 1,
      can_confirm_reconciled: true,
    });
    expect(combPayEntry.items).toHaveLength(2);

    const estPayEntry = webQueue.payments.find((p) => p.payment_id === estimatedBuy.payment.id)!;
    expect(estPayEntry.estimated_item_count).toBe(1);
    expect(estPayEntry.can_confirm_reconciled).toBe(false);

    // Reimbursements bucket includes both draft claim_excess_flagged and paid over_reimbursed
    expect(webQueue.reimbursements.map((r) => r.reimbursement_id).sort()).toEqual(
      [draftReimb.reimbursement.id, paidReimb.reimbursement.id].sort(),
    );
    const draftAlert = webQueue.reimbursements.find((r) => r.reimbursement_id === draftReimb.reimbursement.id)!;
    expect(draftAlert).toMatchObject({
      status: "draft",
      claim_excess_flagged: true,
      alert_kind: "draft_claim_excess",
      recommended_action: "resolve_reimbursement_excess_hint",
    });
    const overAlert = webQueue.reimbursements.find((r) => r.reimbursement_id === paidReimb.reimbursement.id)!;
    expect(overAlert).toMatchObject({
      status: "over_reimbursed",
      over_reimbursed_base_cents: 2000,
      available_over_reimbursed_base_cents: 2000,
      alert_kind: "over_reimbursed",
      recommended_action: "record_adjustment",
    });

    expect(webQueue.counts).toEqual({
      order_items: 3,
      estimated_items: 1,
      frozen_items: 1,
      payments: 2,
      reimbursements: 2,
      claim_excess_reimbursements: 1,
      over_reimbursed_reimbursements: 1,
    });
    expect(webQueue.total_count).toBe(7);

    // Type filter via MCP (action="list", type="reimbursements") matches identically
    const mcpReimbOnly = await app.callMcpTool<ReviewQueueResult>(app.patRo, "resolve_review_item", {
      action: "list",
      type: "reimbursements",
    });
    expect(mcpReimbOnly.httpStatus).toBe(200);
    expect(mcpReimbOnly.isError).toBe(false);
    expect(mcpReimbOnly.data.order_items).toHaveLength(0);
    expect(mcpReimbOnly.data.payments).toHaveLength(0);
    expect(mcpReimbOnly.data.reimbursements).toHaveLength(2);
    expect(mcpReimbOnly.data.total_count).toBe(2);

    // Invalid filter type -> 400; action='list' on POST /resolve -> 400
    await expectError(
      await app.get(`${app.personal}/review-queue?type=unknown_bucket`, app.admin),
      400,
      "invalid_review_type",
    );
    await expectError(
      await app.post(`${app.personal}/review-queue/resolve`, { action: "list" }, app.admin),
      400,
      "invalid_action",
    );

    // Over-reimbursed reimbursement hint returns exact manage_reimbursement(record_adjustment) guidance
    // and never allows mutating items directly
    await expectError(
      await app.post(
        `${app.personal}/review-queue/resolve`,
        {
          action: "resolve_reimbursement_excess_hint",
          reimbursement_id: paidReimb.reimbursement.id,
          items: [{ order_item_id: reimbOrderItemId, claimed_base_cents: 5000 }],
        },
        app.admin,
      ),
      409,
      "reimbursement_not_draft",
    );
    const overHint = await expectJson<ResolveReimbursementExcessHintResult>(
      await app.post(
        `${app.personal}/review-queue/resolve`,
        {
          action: "resolve_reimbursement_excess_hint",
          reimbursement_id: paidReimb.reimbursement.id,
        },
        app.admin,
      ),
      200,
    );
    expect(overHint.updated).toBe(false);
    expect(overHint.resolved).toBe(false);
    expect(overHint.next_step).toMatchObject({
      tool: "manage_reimbursement",
      action: "record_adjustment",
      params: {
        reimbursement_id: paidReimb.reimbursement.id,
        allowed_adjustment_types: ["cash_return", "next_claim_offset"],
      },
    });

    // draft_import targets cannot be resolved directly
    await expectError(
      await app.post(
        `${app.personal}/review-queue/resolve`,
        { action: "resolve_item", order_item_id: draftItemId },
        app.admin,
      ),
      409,
      "order_item_not_resolvable",
    );
    await expectError(
      await app.post(
        `${app.personal}/review-queue/resolve`,
        { action: "confirm_payment_reconciled", payment_id: draftPaymentId, reason: "attempt draft" },
        app.admin,
      ),
      409,
      "payment_not_reconcilable",
    );
  });

  it("resolves estimated items with inline metadata edits, clears parent order/payment atomically, and drops get_spending_summary needs_review_count to 0", async () => {
    const app = await setup();

    // Archived category to verify rejection
    const archivedCatId = await app.createCategory(
      app.personal,
      { name: "Archived Demo Cat", level: 1 },
      app.admin,
    );
    await expectJson(
      await app.patch(`${app.personal}/categories/${archivedCatId}`, { is_archived: true }, app.admin),
      200,
    );

    const estBuy = await expectJson<PurchaseResponse>(
      await app.post(
        `${app.personal}/purchases`,
        {
          idempotency_key: "t11-res-item-1",
          funding_account_id: app.fundingAccountId,
          merchant_name: "Demo Bistro",
          title: "Rough Estimate Meal",
          category_id: app.foodCatId,
          subtotal_cents: 8800,
          amount_cents: 8800,
          is_estimated: true,
        },
        app.admin,
      ),
      201,
    );
    const itemId = estBuy.items[0]!.id;

    // Pre-check: get_spending_summary shows needs_review_count = 1
    const summaryBefore = await expectJson<SpendingSummaryResult>(
      await app.get(`${app.personal}/summary`, app.admin),
      200,
    );
    expect(summaryBefore.needs_review_count).toBe(1);
    expect(summaryBefore.needs_review_net_base_cents).toBe(8800);

    // Reject assigning an archived category
    await expectError(
      await app.post(
        `${app.personal}/review-queue/resolve`,
        { action: "resolve_item", order_item_id: itemId, category_id: archivedCatId },
        app.admin,
      ),
      409,
      "category_archived",
    );

    // Resolve estimated item via MCP with updated title, category, accounting_type, and note
    const resolvedMcp = await app.callMcpTool<ResolveItemResult>(app.patRw, "resolve_review_item", {
      action: "resolve_item",
      order_item_id: itemId,
      title: "Team Working Lunch",
      category_id: app.officeCatId,
      accounting_type: "reimbursable_advance",
      note: "已按发票核对明细",
    });
    expect(resolvedMcp.httpStatus).toBe(200);
    expect(resolvedMcp.isError).toBe(false);
    expect(resolvedMcp.data).toMatchObject({
      action: "resolve_item",
      payment: {
        id: estBuy.payment.id,
        reconcile_status: "reconciled",
      },
      order: {
        id: estBuy.order.id,
        reconcile_status: "reconciled",
      },
      order_item: {
        id: itemId,
        title: "Team Working Lunch",
        category_id: app.officeCatId,
        accounting_type: "reimbursable_advance",
        note: "已按发票核对明细",
        is_estimated: false,
        reconcile_status: "reconciled",
      },
      payment_cleared: true,
    });
    expect(resolvedMcp.data.cleared_order_ids).toEqual([estBuy.order.id]);
    expect(resolvedMcp.data.order_item.manually_edited_at).toMatch(/Z$/);

    // Post-check: get_spending_summary reports needs_review_count = 0 and queue is empty!
    const summaryAfter = await expectJson<SpendingSummaryResult>(
      await app.get(`${app.personal}/summary`, app.admin),
      200,
    );
    expect(summaryAfter.needs_review_count).toBe(0);
    expect(summaryAfter.needs_review_net_base_cents).toBe(0);

    const queueAfter = await expectJson<ReviewQueueResult>(
      await app.get(`${app.personal}/review-queue`, app.admin),
      200,
    );
    expect(queueAfter.total_count).toBe(0);

    // Multi-item order: resolving item 1 leaves parent order/payment in needs_review until item 2 is also resolved;
    // and passing allocation changes on a frozen item in resolve_item returns 409 guiding to adjust_frozen_allocation.
    const multiBuy = await expectJson<PurchaseResponse>(
      await app.post(
        `${app.personal}/purchases`,
        {
          idempotency_key: "t11-res-multi",
          funding_account_id: app.fundingAccountId,
          merchant_name: "Demo Store",
          category_id: app.foodCatId,
          items: [
            { title: "Est Snack", gross_order_cents: 3000, is_estimated: true },
            { title: "Exact Drink", gross_order_cents: 2000, is_estimated: false },
          ],
        },
        app.admin,
      ),
      201,
    );
    const [multiItem1, multiItem2] = multiBuy.items;
    // Refund item 2 so item 2 becomes frozen
    await expectJson<RefundResponse>(
      await app.post(
        `${app.personal}/refunds`,
        { idempotency_key: "t11-multi-ref", order_item_id: multiItem2!.id, amount_cents: 500 },
        app.admin,
      ),
      201,
    );

    // Trying to change allocation of frozen multiItem2 via resolve_item -> 409
    await expectError(
      await app.post(
        `${app.personal}/review-queue/resolve`,
        {
          action: "resolve_item",
          order_item_id: multiItem2!.id,
          allocated_base_cents: 1800,
        },
        app.admin,
      ),
      409,
      "frozen_allocation_requires_explicit_adjustment",
    );

    // Resolving multiItem1 clears item 1 only because multiItem2 is still needs_review
    const res1 = await expectJson<ResolveItemResult>(
      await app.post(
        `${app.personal}/review-queue/resolve`,
        { action: "resolve_item", order_item_id: multiItem1!.id, title: "Verified Snack" },
        app.admin,
      ),
      200,
    );
    expect(res1.order_item.is_estimated).toBe(false);
    expect(res1.order_item.reconcile_status).toBe("reconciled");
    expect(res1.payment.reconcile_status).toBe("needs_review");
    expect(res1.payment_cleared).toBe(false);

    // Metadata-only resolve_item on frozen multiItem2 succeeds without touching allocation and clears parent order/payment!
    const res2 = await expectJson<ResolveItemResult>(
      await app.post(
        `${app.personal}/review-queue/resolve`,
        { action: "resolve_item", order_item_id: multiItem2!.id, title: "Verified Frozen Drink" },
        app.admin,
      ),
      200,
    );
    expect(res2.order_item).toMatchObject({
      title: "Verified Frozen Drink",
      allocated_base_cents: 2000,
      allocation_frozen: true,
      reconcile_status: "reconciled",
    });
    expect(res2.order.reconcile_status).toBe("reconciled");
    expect(res2.payment.reconcile_status).toBe("reconciled");
    expect(res2.payment_cleared).toBe(true);
  });

  it("executes audited adjust_frozen_allocation via MCP and Web API, recalculates downstream reimbursement excess, clears needs_review, and rolls back on lower-bound violations", async () => {
    const app = await setup();

    // Combined payment (amount = 10000): Order A (6000) recorded first -> I1 gets 10000 & needs_review
    const buyA = await expectJson<PurchaseResponse>(
      await app.post(
        `${app.personal}/purchases`,
        {
          idempotency_key: "t11-adj-a",
          funding_account_id: app.fundingAccountId,
          channel_account_id: app.channelAccountId,
          external_payment_no: "DEMO-ADJ-PAY",
          external_order_no: "DEMO-ADJ-ORD-A",
          merchant_name: "Demo Shop A",
          title: "Monitor Stand",
          category_id: app.officeCatId,
          accounting_type: "reimbursable_advance",
          subtotal_cents: 6000,
          amount_cents: 10000,
        },
        app.admin,
      ),
      201,
    );
    const itemA = buyA.items[0]!.id;

    // Refund 1000 on itemA -> freezes itemA (allocated 10000, refunded 1000, post_refund 9000)
    await expectJson<RefundResponse>(
      await app.post(
        `${app.personal}/refunds`,
        { idempotency_key: "t11-adj-ref-a", order_item_id: itemA, amount_cents: 1000 },
        app.admin,
      ),
      201,
    );

    // Reimburse 8000 on itemA (within 9000 post-refund net)
    const reimb = await expectJson<{ reimbursement: ReimbursementRecord }>(
      await app.post(
        `${app.personal}/reimbursements`,
        {
          title: "Office Stand Claim",
          items: [{ order_item_id: itemA, claimed_base_cents: 8000 }],
        },
        app.admin,
      ),
      201,
    );
    await expectJson(
      await app.post(`${app.personal}/reimbursements/${reimb.reimbursement.id}/submit`, {}, app.admin),
      200,
    );
    await expectJson(
      await app.post(
        `${app.personal}/reimbursements/${reimb.reimbursement.id}/payouts`,
        {
          idempotency_key: "t11-adj-pay-r1",
          order_item_id: itemA,
          cash_payout_base_cents: 8000,
          reimbursed_account_id: app.fundingAccountId,
        },
        app.admin,
      ),
      201,
    );

    // Order B (4000) arrives on same combined payment -> crowded out to 0 because itemA is frozen at 10000
    const buyB = await expectJson<PurchaseResponse>(
      await app.post(
        `${app.personal}/purchases`,
        {
          idempotency_key: "t11-adj-b",
          funding_account_id: app.fundingAccountId,
          channel_account_id: app.channelAccountId,
          external_payment_no: "DEMO-ADJ-PAY",
          external_order_no: "DEMO-ADJ-ORD-B",
          merchant_name: "Demo Shop B",
          title: "USB Hub",
          category_id: app.officeCatId,
          subtotal_cents: 4000,
          amount_cents: 10000,
        },
        app.admin,
      ),
      201,
    );
    const itemB = buyB.items[0]!.id;

    // 1. Violation: below refunded lower bound -> rejected with full rollback (Web API + MCP)
    const versionBefore = (
      await app.db
        .prepare("SELECT version FROM payments WHERE id = ?")
        .bind(buyA.payment.id)
        .first<{ version: number }>()
    )!.version;

    await expectError(
      await app.post(
        `${app.personal}/review-queue/resolve`,
        {
          action: "adjust_frozen_allocation",
          order_item_id: itemA,
          allocated_order_cents: 900,
          allocated_payment_cents: 900,
          allocated_base_cents: 900,
          reason: "尝试低于原币退款下限",
        },
        app.admin,
      ),
      409,
      "allocation_below_refunded_minimum",
    );

    const mcpBelowBound = await app.callMcpTool<{ error: string }>(app.patRw, "resolve_review_item", {
      action: "adjust_frozen_allocation",
      order_item_id: itemA,
      allocated_base_cents: 500,
      reason: "MCP 尝试低于本位币退款本金下限",
    });
    expect(mcpBelowBound.httpStatus).toBe(200);
    expect(mcpBelowBound.isError).toBe(true);
    expect(mcpBelowBound.data.error).toBe("allocation_below_refunded_minimum");

    // Zero remaining order balance with non-zero remaining base principal -> 400
    await expectError(
      await app.post(
        `${app.personal}/review-queue/resolve`,
        {
          action: "adjust_frozen_allocation",
          order_item_id: itemA,
          allocated_order_cents: 1000,
          allocated_payment_cents: 1000,
          allocated_base_cents: 1500,
          reason: "尝试零剩余原币保留正本位币残值",
        },
        app.admin,
      ),
      400,
      "invalid_allocation_adjustment",
    );

    // Missing reason -> 400
    await expectError(
      await app.post(
        `${app.personal}/review-queue/resolve`,
        {
          action: "adjust_frozen_allocation",
          order_item_id: itemA,
          allocated_order_cents: 6000,
          allocated_payment_cents: 6000,
          allocated_base_cents: 6000,
          reason: "   ",
        },
        app.admin,
      ),
      400,
      "invalid_reason",
    );

    // Verify full rollback: 0 allocation_adjustments rows & unchanged payment version
    const adjCountAfterFails = await app.db
      .prepare("SELECT COUNT(*) AS count FROM allocation_adjustments WHERE order_item_id = ?")
      .bind(itemA)
      .first<number>("count");
    expect(adjCountAfterFails).toBe(0);
    const versionAfterFails = (
      await app.db
        .prepare("SELECT version FROM payments WHERE id = ?")
        .bind(buyA.payment.id)
        .first<{ version: number }>()
    )!.version;
    expect(versionAfterFails).toBe(versionBefore);

    // 2. Valid adjust_frozen_allocation via MCP: lower itemA from 10000 -> 6000
    //    -> writes allocation_adjustments, sets anchors (1000, 1000), clears itemA reconcile_status,
    //    -> recalculates reimbursement (post_refund 5000 vs paid 8000 -> over_reimbursed = 3000!)
    const adjMcp = await app.callMcpTool<AdjustFrozenAllocationReviewResult>(
      app.patRw,
      "resolve_review_item",
      {
        action: "adjust_frozen_allocation",
        order_item_id: itemA,
        allocated_order_cents: 6000,
        allocated_payment_cents: 6000,
        allocated_base_cents: 6000,
        reason: "合并支付拆单核对，归位订单A分摊至 60.00",
      },
    );
    expect(adjMcp.httpStatus).toBe(200);
    expect(adjMcp.isError).toBe(false);
    expect(adjMcp.data).toMatchObject({
      action: "adjust_frozen_allocation",
      order_item: {
        id: itemA,
        allocated_order_cents: 6000,
        allocated_payment_cents: 6000,
        allocated_base_cents: 6000,
        refund_basis_anchor_order_cents: 1000,
        refund_basis_anchor_base_cents: 1000,
        allocation_frozen: true,
        reconcile_status: "reconciled",
      },
      adjustment: {
        old_allocated_order_cents: 10000,
        new_allocated_order_cents: 6000,
        old_allocated_base_cents: 10000,
        new_allocated_base_cents: 6000,
        reason: "合并支付拆单核对，归位订单A分摊至 60.00",
      },
    });
    expect(adjMcp.data.affected_reimbursements).toEqual([
      expect.objectContaining({
        id: reimb.reimbursement.id,
        status: "over_reimbursed",
        over_reimbursed_base_cents: 3000,
      }),
    ]);

    // Verify allocation_adjustments row persisted
    const adjRow = await app.db
      .prepare("SELECT reason, new_allocated_base_cents FROM allocation_adjustments WHERE order_item_id = ?")
      .bind(itemA)
      .first<{ reason: string; new_allocated_base_cents: number }>();
    expect(adjRow).toEqual({
      reason: "合并支付拆单核对，归位订单A分摊至 60.00",
      new_allocated_base_cents: 6000,
    });

    // Now resolve unfrozen sibling itemB to 4000 -> payment balances 6000 + 4000 = 10000 -> clears entire payment!
    const resolveB = await expectJson<ResolveItemResult>(
      await app.post(
        `${app.personal}/review-queue/resolve`,
        {
          action: "resolve_item",
          order_item_id: itemB,
          allocated_order_cents: 4000,
          allocated_payment_cents: 4000,
          allocated_base_cents: 4000,
        },
        app.admin,
      ),
      200,
    );
    expect(resolveB.payment.reconcile_status).toBe("reconciled");
    expect(resolveB.payment_cleared).toBe(true);

    const summary = await expectJson<SpendingSummaryResult>(
      await app.get(`${app.personal}/summary`, app.admin),
      200,
    );
    expect(summary.needs_review_count).toBe(0);

    // Also test direct Web API adjust_frozen_allocation on a single-item needs_review frozen item clearing payment directly
    const singleEst = await expectJson<PurchaseResponse>(
      await app.post(
        `${app.personal}/purchases`,
        {
          idempotency_key: "t11-adj-web-single",
          funding_account_id: app.fundingAccountId,
          merchant_name: "Demo Vendor",
          title: "Estimated Frozen Item",
          category_id: app.officeCatId,
          subtotal_cents: 5000,
          amount_cents: 5000,
          is_estimated: true,
        },
        app.admin,
      ),
      201,
    );
    const singleFrozenId = singleEst.items[0]!.id;
    await expectJson<RefundResponse>(
      await app.post(
        `${app.personal}/refunds`,
        { idempotency_key: "t11-adj-web-ref", order_item_id: singleFrozenId, amount_cents: 500 },
        app.admin,
      ),
      201,
    );
    const webAdj = await expectJson<AdjustFrozenAllocationReviewResult>(
      await app.post(
        `${app.personal}/review-queue/resolve`,
        {
          action: "adjust_frozen_allocation",
          order_item_id: singleFrozenId,
          allocated_order_cents: 5000,
          allocated_payment_cents: 5000,
          allocated_base_cents: 5000,
          reason: "Web 审核页确认冻结估算项金额无误",
        },
        app.admin,
      ),
      200,
    );
    expect(webAdj.order_item.reconcile_status).toBe("reconciled");
    expect(webAdj.order.reconcile_status).toBe("reconciled");
    expect(webAdj.payment.reconcile_status).toBe("reconciled");
  });

  it("confirms combined payment discrepancies only after estimated items are resolved, and handles draft/submitted/over_reimbursed reimbursement excess hints", async () => {
    const app = await setup();

    // Combined payment with discrepancy (amount=9500 vs order1=5000 + order2=4000 => expected 9000 != 9500)
    // AND order2 has an estimated item.
    const buy1 = await expectJson<PurchaseResponse>(
      await app.post(
        `${app.personal}/purchases`,
        {
          idempotency_key: "t11-pay-c1",
          funding_account_id: app.fundingAccountId,
          channel_account_id: app.channelAccountId,
          external_payment_no: "DEMO-DIFF-PAY",
          external_order_no: "DEMO-DIFF-O1",
          merchant_name: "Demo Grocer 1",
          title: "Apples",
          category_id: app.foodCatId,
          subtotal_cents: 5000,
          amount_cents: 9500,
        },
        app.admin,
      ),
      201,
    );
    const buy2 = await expectJson<PurchaseResponse>(
      await app.post(
        `${app.personal}/purchases`,
        {
          idempotency_key: "t11-pay-c2",
          funding_account_id: app.fundingAccountId,
          channel_account_id: app.channelAccountId,
          external_payment_no: "DEMO-DIFF-PAY",
          external_order_no: "DEMO-DIFF-O2",
          merchant_name: "Demo Grocer 2",
          title: "Estimated Packaging",
          category_id: app.foodCatId,
          subtotal_cents: 4000,
          amount_cents: 9500,
          is_estimated: true,
        },
        app.admin,
      ),
      201,
    );
    const estItemId = buy2.items[0]!.id;

    // 1. Missing note/reason -> 400
    await expectError(
      await app.post(
        `${app.personal}/review-queue/resolve`,
        { action: "confirm_payment_reconciled", payment_id: buy1.payment.id, reason: "  " },
        app.admin,
      ),
      400,
      "reconcile_note_required",
    );

    // 2. Reject confirming payment while an estimated item remains -> 409
    await expectError(
      await app.post(
        `${app.personal}/review-queue/resolve`,
        {
          action: "confirm_payment_reconciled",
          payment_id: buy1.payment.id,
          note: "尝试跳过估算项确认",
        },
        app.admin,
      ),
      409,
      "estimated_items_must_be_resolved_first",
    );

    // 3. Resolve the estimated item first (payment stays needs_review because expected 9000 != paid 9500)
    const resEst = await expectJson<ResolveItemResult>(
      await app.post(
        `${app.personal}/review-queue/resolve`,
        { action: "resolve_item", order_item_id: estItemId, title: "Verified Packaging Fee" },
        app.admin,
      ),
      200,
    );
    expect(resEst.order_item.is_estimated).toBe(false);
    expect(resEst.payment.reconcile_status).toBe("needs_review");

    // 4. Confirm payment reconciled via MCP -> atomically clears payment, orders, and non-draft items
    const confirmed = await app.callMcpTool<ConfirmPaymentReconciledResult>(
      app.patRw,
      "resolve_review_item",
      {
        action: "confirm_payment_reconciled",
        payment_id: buy1.payment.id,
        reason: "已核对 5.00 跨境通道附加费尾差",
      },
    );
    expect(confirmed.httpStatus).toBe(200);
    expect(confirmed.isError).toBe(false);
    expect(confirmed.data).toMatchObject({
      action: "confirm_payment_reconciled",
      payment: {
        id: buy1.payment.id,
        reconcile_status: "reconciled",
        reconcile_note: "已核对 5.00 跨境通道附加费尾差",
      },
      cleared_order_count: 2,
      cleared_item_count: 1,
    });

    const summary = await expectJson<SpendingSummaryResult>(
      await app.get(`${app.personal}/summary`, app.admin),
      200,
    );
    expect(summary.needs_review_count).toBe(0);

    // 5. Reimbursement excess hint workflow: draft update clears flag; submitted/over_reimbursed never bypass state machine
    const advBuy = await expectJson<PurchaseResponse>(
      await app.post(
        `${app.personal}/purchases`,
        {
          idempotency_key: "t11-hint-buy",
          funding_account_id: app.fundingAccountId,
          merchant_name: "Demo Hotel",
          title: "Hotel Stay",
          category_id: app.travelCatId,
          accounting_type: "reimbursable_advance",
          subtotal_cents: 10000,
          amount_cents: 10000,
        },
        app.admin,
      ),
      201,
    );
    const hotelItemId = advBuy.items[0]!.id;

    const draftClaim = await expectJson<{ reimbursement: ReimbursementRecord }>(
      await app.post(
        `${app.personal}/reimbursements`,
        {
          title: "Draft Hotel Claim",
          items: [{ order_item_id: hotelItemId, claimed_base_cents: 6000 }],
        },
        app.admin,
      ),
      201,
    );
    const submittedClaim = await expectJson<{ reimbursement: ReimbursementRecord }>(
      await app.post(
        `${app.personal}/reimbursements`,
        {
          title: "Submitted Hotel Claim",
          items: [{ order_item_id: hotelItemId, claimed_base_cents: 4000 }],
        },
        app.admin,
      ),
      201,
    );
    await expectJson(
      await app.post(`${app.personal}/reimbursements/${submittedClaim.reimbursement.id}/submit`, {}, app.admin),
      200,
    );

    // Refund 7000 -> post_refund_base = 3000 -> both submittedClaim (4000 > 3000) and draftClaim become flagged!
    await expectJson<RefundResponse>(
      await app.post(
        `${app.personal}/refunds`,
        { idempotency_key: "t11-hint-ref", order_item_id: hotelItemId, amount_cents: 7000 },
        app.admin,
      ),
      201,
    );

    // Submitted claim cannot be mutated with items via resolve_reimbursement_excess_hint (preserves state machine)
    await expectError(
      await app.post(
        `${app.personal}/review-queue/resolve`,
        {
          action: "resolve_reimbursement_excess_hint",
          reimbursement_id: submittedClaim.reimbursement.id,
          items: [{ order_item_id: hotelItemId, claimed_base_cents: 3000 }],
        },
        app.admin,
      ),
      409,
      "reimbursement_not_draft",
    );

    // Without items, submitted claim returns return_to_draft guidance
    const subHint = await expectJson<ResolveReimbursementExcessHintResult>(
      await app.post(
        `${app.personal}/review-queue/resolve`,
        {
          action: "resolve_reimbursement_excess_hint",
          reimbursement_id: submittedClaim.reimbursement.id,
        },
        app.admin,
      ),
      200,
    );
    expect(subHint.updated).toBe(false);
    expect(subHint.resolved).toBe(false);
    expect(subHint.next_step).toMatchObject({
      tool: "manage_reimbursement",
      action: "return_to_draft",
    });

    // Return submitted claim to draft and lower it, then update draftClaim directly via resolve_reimbursement_excess_hint
    await expectJson(
      await app.post(
        `${app.personal}/reimbursements/${submittedClaim.reimbursement.id}/return-to-draft`,
        {},
        app.admin,
      ),
      200,
    );
    const draftHintUpdated = await app.callMcpTool<ResolveReimbursementExcessHintResult>(
      app.patRw,
      "resolve_review_item",
      {
        action: "resolve_reimbursement_excess_hint",
        reimbursement_id: draftClaim.reimbursement.id,
        items: [{ order_item_id: hotelItemId, claimed_base_cents: 2000 }],
      },
    );
    expect(draftHintUpdated.httpStatus).toBe(200);
    expect(draftHintUpdated.isError).toBe(false);
    expect(draftHintUpdated.data.updated).toBe(true);
    expect(draftHintUpdated.data.resolved).toBe(true);
    expect(draftHintUpdated.data.reimbursement.claim_excess_flagged).toBe(false);
  });

  it("enforces membership isolation, deleting-space write barrier, Web CSRF, MCP scope boundaries, optimistic locks, and pre-T9 prefix compatibility", async () => {
    const app = await setup();

    // Register an outsider user who is NOT a member of admin's personal space
    const inviteRes = await expectJson<{ code: string }>(
      await app.post(
        "/api/admin/invites",
        { max_uses: 1, expires_at: "2026-07-01T00:00:00.000Z" },
        app.admin,
      ),
      201,
    );
    const outsider = await app.login("outsider-t11", inviteRes.code);
    const outsiderPat = await app.createPat(outsider, ["ledger:read", "ledger:write"]);

    // Seed an estimated purchase in admin's space
    const buy = await expectJson<PurchaseResponse>(
      await app.post(
        `${app.personal}/purchases`,
        {
          idempotency_key: "t11-sec-buy",
          funding_account_id: app.fundingAccountId,
          merchant_name: "Demo Security Shop",
          title: "Est Item",
          category_id: app.foodCatId,
          subtotal_cents: 3200,
          amount_cents: 3200,
          is_estimated: true,
        },
        app.admin,
      ),
      201,
    );
    const itemId = buy.items[0]!.id;

    // 1. Non-member 403 on Web API & MCP
    await expectError(await app.get(`${app.personal}/review-queue`, outsider), 403, "space_access_required");
    await expectError(
      await app.post(
        `${app.personal}/review-queue/resolve`,
        { action: "resolve_item", order_item_id: itemId },
        outsider,
      ),
      403,
      "space_access_required",
    );
    const outsiderMcp = await app.callMcpTool<{ error: string }>(outsiderPat, "resolve_review_item", {
      action: "list",
      space_id: app.admin.spaceId,
    });
    expect(outsiderMcp.isError).toBe(true);
    expect(outsiderMcp.data.error).toBe("space_access_required");

    // 2. Web CSRF, Origin, Sec-Fetch-Site, and Bearer isolation
    await expectError(
      await app.post(
        `${app.personal}/review-queue/resolve`,
        { action: "resolve_item", order_item_id: itemId },
        app.admin,
        { "X-CSRF-Token": null },
      ),
      403,
      "invalid_csrf_token",
    );
    await expectError(
      await app.post(
        `${app.personal}/review-queue/resolve`,
        { action: "resolve_item", order_item_id: itemId },
        app.admin,
        { Origin: "https://evil.example.net" },
      ),
      403,
      "invalid_origin",
    );
    await expectError(
      await app.post(
        `${app.personal}/review-queue/resolve`,
        { action: "resolve_item", order_item_id: itemId },
        app.admin,
        { "Sec-Fetch-Site": "cross-site" },
      ),
      403,
      "invalid_fetch_site",
    );
    await expectError(
      await app.get(`${app.personal}/review-queue`, app.admin, {
        Authorization: `Bearer ${app.patRw}`,
      }),
      403,
      "credential_not_allowed",
    );

    // 3. MCP tools/list advertises resolve_review_item & ledger:read allows ONLY action='list'
    const toolsRes = await app.mcpRpc(app.patRo, { jsonrpc: "2.0", id: "tl", method: "tools/list" });
    const toolsJson = await expectJson<{ result: { tools: Array<{ name: string }> } }>(toolsRes, 200);
    expect(toolsJson.result.tools.some((t) => t.name === "resolve_review_item")).toBe(true);

    const oauthReadJwt = await app.issueOAuthJwt(app.admin, "ledger:read");
    for (const roToken of [app.patRo, oauthReadJwt]) {
      const listOk = await app.callMcpTool<ReviewQueueResult>(roToken, "resolve_review_item", {
        action: "list",
      });
      expect(listOk.httpStatus).toBe(200);
      expect(listOk.isError).toBe(false);
      expect(listOk.data.counts.order_items).toBe(1);

      for (const writeArgs of [
        { action: "resolve_item", order_item_id: itemId },
        {
          action: "adjust_frozen_allocation",
          order_item_id: itemId,
          allocated_base_cents: 3200,
          reason: "ro attempt",
        },
        {
          action: "confirm_payment_reconciled",
          payment_id: buy.payment.id,
          reason: "ro attempt",
        },
        {
          action: "resolve_reimbursement_excess_hint",
          reimbursement_id: "reimb-any",
        },
      ]) {
        const deniedRes = await app.mcpRpc(roToken, {
          jsonrpc: "2.0",
          id: `ro-${writeArgs.action}`,
          method: "tools/call",
          params: { name: "resolve_review_item", arguments: writeArgs },
        });
        expect(deniedRes.status).toBe(403);
        expect(deniedRes.headers.get("WWW-Authenticate")).toContain('error="insufficient_scope"');
        expect(deniedRes.headers.get("WWW-Authenticate")).toContain('scope="ledger:write"');
      }
    }

    // 4. Stale expected_payment_version -> 409 review_write_conflict with zero writes
    await expectError(
      await app.post(
        `${app.personal}/review-queue/resolve`,
        { action: "resolve_item", order_item_id: itemId, expected_payment_version: 99 },
        app.admin,
      ),
      409,
      "review_write_conflict",
    );

    // 5. Space status='deleting' barrier rejects both read & write
    await app.db
      .prepare("UPDATE spaces SET status = 'deleting', deleting_requested_at = ? WHERE id = ?")
      .bind(app.clock.nowIso(), app.admin.spaceId)
      .run();

    await expectError(await app.get(`${app.personal}/review-queue`, app.admin), 403, "space_access_required");
    await expectError(
      await app.post(
        `${app.personal}/review-queue/resolve`,
        { action: "resolve_item", order_item_id: itemId },
        app.admin,
      ),
      403,
      "space_access_required",
    );
    const deletingMcp = await app.callMcpTool<{ error: string }>(app.patRw, "resolve_review_item", {
      action: "resolve_item",
      order_item_id: itemId,
    });
    expect(deletingMcp.isError).toBe(true);
    expect(deletingMcp.data.error).toBe("space_access_required");
  });

  it("stays compatible with pre-T9 migration prefixes (upToPrefix='0007') without reimbursements table", async () => {
    const app = await setup({ upToPrefix: "0007" });

    const estBuy = await expectJson<PurchaseResponse>(
      await app.post(
        `${app.personal}/purchases`,
        {
          idempotency_key: "t11-prefix-0007",
          funding_account_id: app.fundingAccountId,
          merchant_name: "Demo Prefix Store",
          title: "Legacy Prefix Item",
          category_id: app.foodCatId,
          subtotal_cents: 1500,
          amount_cents: 1500,
          is_estimated: true,
        },
        app.admin,
      ),
      201,
    );

    const queue = await expectJson<ReviewQueueResult>(
      await app.get(`${app.personal}/review-queue`, app.admin),
      200,
    );
    expect(queue.reimbursements).toEqual([]);
    expect(queue.order_items).toHaveLength(1);
    expect(queue.payments).toHaveLength(1);

    const resolved = await expectJson<ResolveItemResult>(
      await app.post(
        `${app.personal}/review-queue/resolve`,
        { action: "resolve_item", order_item_id: estBuy.items[0]!.id },
        app.admin,
      ),
      200,
    );
    expect(resolved.payment_cleared).toBe(true);

    const after = await expectJson<ReviewQueueResult>(
      await app.get(`${app.personal}/review-queue`, app.admin),
      200,
    );
    expect(after.total_count).toBe(0);
  });
});

describe("Web pending transaction center", () => {
  afterEach(async () => {
    await reset();
  });

  async function fixture() {
    const app = await setup();
    const { personal, admin, post, get, fundingAccountId, channelAccountId, foodCatId } = app;
    const base = personal + "/review-queue";
    async function purchase(key: string, extra: object = {}) {
      return expectJson<PurchaseResponse>(
        await post(
          personal + "/purchases",
          {
            idempotency_key: key,
            merchant_name: "Demo Cafe",
            category_id: foodCatId,
            channel_account_id: channelAccountId,
            amount_cents: 100,
            ...extra,
          },
          admin,
        ),
        201,
      );
    }
    const confirm = (body: object) => post(base + "/confirm", body, admin);
    const history = async () =>
      expectJson<{ rules: { id: string }[]; events: { id: number; action: string }[] }>(
        await get(base + "/history", admin),
        200,
      );
    const fund = (...targets: PurchaseResponse[]) => ({
      action: "fund",
      account_id: fundingAccountId,
      remember: true,
      rows: targets.map((t) => ({ id: t.payment.id, version: t.payment.version })),
    });
    return { ...app, base, purchase, confirm, history, fund };
  }

  it("preserves confirmed months across funding and a cross-month refund correction", async () => {
    const a = await fixture();
    const order = await a.purchase("monthly-review", { paid_on: "2026-05-08" });
    const base = a.personal + "/monthly/2026-";
    type Preview = { preview_hash: string; expense_delta_base_cents: number; after: unknown };
    const preview = async (month: string) =>
      expectJson<Preview>(await a.post(base + month + "/preview", {}, a.admin), 200);
    const save = (month: string, p: Preview) =>
      a.post(base + month + "/confirm", { preview_hash: p.preview_hash }, a.admin);
    const first = await preview("05");
    expect(first.after).toMatchObject({ pending: true, unassigned: [{ debit_cents: 100 }] });
    await expectJson(await save("05", first), 200);
    const stale = await preview("05");
    await expectJson(await a.confirm(a.fund(order)), 200);
    await expectJson(await save("05", stale), 409);
    const funded = await preview("05");
    expect(funded).toMatchObject({ expense_delta_base_cents: 0, after: {
      pending: false, bank_balanced: false, unassigned: [], balances: [{ id: a.fundingAccountId, debit_cents: 100 }],
    } });
    await expectJson(await save("05", funded), 200);
    const { refund } = await expectJson<RefundResponse>(await a.post(a.personal + "/refunds", {
      idempotency_key: "next-month", amount_cents: 40, refunded_on: "2026-06-02",
      destination_account_id: a.fundingAccountId,
    }, a.admin), 201);
    const june = await preview("06");
    await expectJson(await save("06", june), 200);
    await expectJson(await a.confirm({ action: "link_orphan_refund", refund_id: refund.id,
      expected_version: 1, expected_payment_version: 2, order_item_id: order.items[0]!.id }), 200);
    const linked = await preview("05");
    expect(linked.expense_delta_base_cents).toBe(-40);
    expect(await preview("06")).toMatchObject({ expense_delta_base_cents: 40,
      after: { balances: [{ credit_cents: 40 }], refunds: [{ match_status: "matched" }] } });
    await expectJson(await save("05", linked), 200);
    const event = (await a.history()).events.find(e => e.action === "link")!;
    await expectJson(await a.confirm({ action: "unlink", event_id: event.id }), 200);
    const corrected = await preview("05");
    expect(corrected.expense_delta_base_cents).toBe(40);
    const versions = async () => (await expectJson<{ versions: unknown[] }>(await a.get(base + "05", a.admin), 200)).versions;
    expect(await versions()).toHaveLength(3);
    await expectJson(await save("05", corrected), 200);
    expect(await versions()).toHaveLength(4);
    for (const [index, snapshot] of [first, funded, linked, corrected].entries()) {
      const old = await expectJson<{ report: unknown }>(await a.get(base + "05?version=" + (index + 1), a.admin), 200);
      expect(old.report).toEqual(snapshot.after);
    }
  });

  it("binds suggestions to explicit confirmation and corrects a single payment without rewriting the rule", async () => {
    const a = await fixture();
    const first = await a.purchase("demo-a", { platform_discount_cents: 10, subtotal_cents: 110 });
    const second = await a.purchase("demo-b");
    const body = a.fund(first, second);
    expect(await a.history()).toMatchObject({ rules: [], events: [] });
    await expectJson(await a.confirm(body), 200);
    await expectJson(await a.confirm(body), 409);
    const history = await a.history();
    expect(history.rules).toMatchObject([
      { channel_id: a.channelAccountId, account_id: a.fundingAccountId, currency: "CNY" },
    ]);
    expect(history.events).toHaveLength(3);
    const next = await a.purchase("demo-c");
    expect(next.payment.funding_account_id).toBeNull();
    await expectJson(await a.confirm(a.fund(next)), 409);
    const other = await a.createAccount(
      a.personal,
      { name: "Demo cash", account_kind: "funding_account", funding_subtype: "cash" },
      a.admin,
    );
    const change = {
      action: "correct",
      event_id: history.events.find((e) => e.action === "fund")!.id,
      account_id: other,
    };
    await expectJson(await a.confirm(change), 200);
    await expectJson(await a.confirm(change), 409);
    expect(
      await a.db
        .prepare("SELECT SUM(amount_cents) AS n FROM payment_legs WHERE funding_account_id=?")
        .bind(other)
        .first("n"),
    ).toBe(100);
    expect(
      await a.db
        .prepare("SELECT SUM(amount_cents) AS n FROM payment_legs WHERE leg_type!='funding_account'")
        .first("n"),
    ).toBe(10);
    expect((await a.history()).rules).toEqual(history.rules);
    await expectJson(await a.confirm({ action: "forget", rule_id: history.rules[0]!.id }), 200);
    expect((await a.history()).rules).toEqual([]);
    expect((await a.db.prepare("PRAGMA foreign_key_check").all()).results).toEqual([]);
  });

  it("rolls back every row and its history on protected, stale or draft payment", async () => {
    const a = await fixture();
    const first = await a.purchase("demo-first");
    const second = await a.purchase("demo-second");
    const body = a.fund(first, second);
    await expectJson(await a.confirm(a.fund(first, first)), 400);
    await expectJson(await a.confirm({ ...body, space_id: "other" }), 400);
    await expectJson(await a.confirm({ ...body, account_id: a.channelAccountId }), 409);
    await expectJson(await a.confirm({ ...body, rows: [body.rows[0], { id: second.payment.id, version: 2 }] }), 409);
    for (const set of [
      "allocation_frozen=1",
      "allocation_frozen=0,manually_edited_at='2026-01-01T00:00:00Z'",
      "manually_edited_at=NULL,reconcile_status='draft_import'",
    ]) {
      await a.db
        .prepare("UPDATE order_items SET " + set + " WHERE id=?")
        .bind(second.items[0]!.id)
        .run();
      await expectJson(await a.confirm(body), 409);
    }
    expect(await a.history()).toMatchObject({ rules: [], events: [] });
    expect(await a.db.prepare("SELECT COUNT(*) AS n FROM payment_legs").first("n")).toBe(0);
    expect(await a.db.prepare("SELECT SUM(version) AS n FROM payments").first("n")).toBe(2);
  });

  it("rejects bearer credentials, missing CSRF and cross-space reads and writes", async () => {
    const a = await fixture();
    const body = a.fund(await a.purchase("demo-denied"));
    await expectJson(await a.post(a.base + "/confirm", body, a.admin, { "X-CSRF-Token": null }), 403);
    await expectJson(await a.post(a.base + "/confirm", body, undefined, { Authorization: "Bearer " + a.patRw }), 403);
    const invite = await expectJson<{ code: string }>(
      await a.post("/api/admin/invites", { max_uses: 1, expires_at: "2026-07-01T00:00:00.000Z" }, a.admin),
      201,
    );
    const outsider = await a.login("demo-outsider", invite.code);
    for (const suffix of ["?sources=1", "/history", "/target?order_item_id=demo"]) {
      expect([403, 404]).toContain((await a.get(a.base + suffix, outsider)).status);
    }
    expect([403, 404]).toContain((await a.post(a.base + "/confirm", body, outsider)).status);
    const other = await a.createAccount(
      "/api/spaces/" + outsider.spaceId,
      { name: "Other cash", account_kind: "funding_account", funding_subtype: "cash" },
      outsider,
    );
    await expectJson(await a.confirm({ ...body, account_id: other }), 409);
    expect((await a.history()).events).toEqual([]);
  });

  it("does not treat partly committed imports as ready or clear another review reason", async () => {
    const a = await fixture();
    const order = await a.purchase("demo-import");
    const item = order.items[0]!.id;
    const body = a.fund(order);
    await a.db.batch([
      a.db
        .prepare(
          `INSERT INTO import_batches (id,space_id,created_by_user_id,source_platform,filename,status,created_at)
        VALUES ('pending',?,?,'demo','demo.csv','committing',?)`,
        )
        .bind(a.admin.spaceId, a.admin.userId, a.clock.nowIso()),
      a.db.prepare("UPDATE payments SET import_batch_id='pending' WHERE id=?").bind(order.payment.id),
    ]);
    await expectJson(await a.confirm(body), 409);
    await expectJson(await a.get(a.base + "/target?order_item_id=" + item, a.admin), 404);
    await a.db.batch([
      a.db.prepare("UPDATE import_batches SET status='committed' WHERE id='pending'"),
      a.db.prepare("UPDATE order_items SET reconcile_status='needs_review' WHERE id=?").bind(item),
    ]);
    await expectJson(await a.confirm(body), 409);
    expect((await a.history()).events).toEqual([]);
    await a.db.prepare("UPDATE order_items SET reconcile_status='reconciled' WHERE id=?").bind(item).run();
    await expectJson(await a.confirm(body), 200);
  });

  it("rejects a candidate without freezing it and blocks unlink after a later refund", async () => {
    const a = await fixture();
    const order = await a.purchase("demo-original", { funding_account_id: a.fundingAccountId });
    const item = order.items[0]!.id;
    const { refund } = await expectJson<RefundResponse>(
      await a.post(
        a.personal + "/refunds",
        {
          idempotency_key: "demo-orphan",
          candidate_order_item_id: item,
          amount_cents: 40,
        },
        a.admin,
      ),
      201,
    );
    await expectJson(
      await a.confirm({ action: "reject_refund_candidate", refund_id: refund.id, expected_version: 1 }),
      200,
    );
    expect(
      await a.db.prepare("SELECT allocation_frozen FROM order_items WHERE id=?").bind(item).first("allocation_frozen"),
    ).toBe(0);
    await expectJson(
      await a.confirm({
        action: "link_orphan_refund",
        refund_id: refund.id,
        expected_version: 2,
        order_item_id: item,
        expected_payment_version: 1,
      }),
      200,
    );
    const { events } = await a.history();
    expect(events.map((e) => e.action)).toEqual(["link", "reject"]);
    await expectJson(
      await a.post(
        a.personal + "/refunds",
        {
          idempotency_key: "demo-later",
          order_item_id: item,
          amount_cents: 20,
        },
        a.admin,
      ),
      201,
    );
    await expectJson(await a.confirm({ action: "unlink", event_id: events[0]!.id }), 409);
    expect(
      await a.db.prepare("SELECT SUM(amount_cents) AS n FROM refunds WHERE order_item_id=?").bind(item).first("n"),
    ).toBe(60);
    expect((await a.history()).events).toEqual(events);
  });

  it("previews the target, checks both versions, links once and reopens without unfreezing", async () => {
    const a = await fixture();
    const order = await a.purchase("demo-linked", { funding_account_id: a.fundingAccountId });
    const item = order.items[0]!.id;
    const { refund } = await expectJson<RefundResponse>(
      await a.post(
        a.personal + "/refunds",
        {
          idempotency_key: "demo-candidate",
          candidate_order_item_id: item,
          amount_cents: 40,
        },
        a.admin,
      ),
      201,
    );
    expect(await expectJson(await a.get(a.base + "/target?order_item_id=" + item, a.admin), 200)).toMatchObject({
      id: item,
      remaining_cents: 100,
      payment_version: 1,
    });
    const body = {
      action: "link_orphan_refund",
      refund_id: refund.id,
      order_item_id: item,
      expected_version: 1,
      expected_payment_version: 1,
      idempotency_key: "demo-link",
    };
    await expectJson(await a.confirm({ ...body, expected_payment_version: 2 }), 409);
    await expectJson(await a.confirm({ ...body, expected_version: 2 }), 409);
    expect((await a.history()).events).toEqual([]);
    await expectJson(await a.confirm(body), 200);
    expect(await expectJson(await a.confirm(body), 200)).toMatchObject({ idempotent_replay: true });
    const { events } = await a.history();
    expect(events).toHaveLength(1);
    expect(events[0]).toMatchObject({ action: "link", details: { item, candidate: item } });
    const undo = { action: "unlink", event_id: events[0]!.id };
    await expectJson(await a.confirm(undo), 200);
    await expectJson(await a.confirm(undo), 409);
    expect(
      await a.db.prepare("SELECT allocation_frozen FROM order_items WHERE id=?").bind(item).first("allocation_frozen"),
    ).toBe(1);
    expect(await expectJson(await a.get(a.base, a.admin), 200)).toMatchObject({
      refunds: [{ id: refund.id, match_status: "unmatched", version: 3 }],
    });
    await expectJson(
      await a.confirm({ action: "confirm_orphan_refund", refund_id: refund.id, expected_version: 3 }),
      200,
    );
    await expectJson(await a.confirm({ action: "reopen", event_id: (await a.history()).events[0]!.id }), 200);
    expect(await expectJson(await a.get(a.base, a.admin), 200)).toMatchObject({
      refunds: [{ id: refund.id, version: 5 }],
    });
  });
});
