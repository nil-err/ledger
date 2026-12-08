import { reset } from "cloudflare:test";
import { afterEach, describe, expect, it } from "vitest";
import { hashToken, randomToken } from "../src/auth/crypto";
import type { PurchaseResult } from "../src/ledger/purchases";
import {
  computeCreditCardBillingCycle,
  type QueryLedgerResult,
  type SpendingSummaryResult,
} from "../src/ledger/queries";
import type { RefundResult } from "../src/ledger/refunds";
import { isForeignKeysEnabled } from "../src/platform/d1";
import { FakeExternalOAuth } from "./helpers/fake-external-oauth";
import { createTestSeam } from "./helpers/seam";

const ORIGIN = "https://ledger.example.com";
const RESOURCE = `${ORIGIN}/mcp`;
const REDIRECT = "http://127.0.0.1:43210/callback";
const BOOTSTRAP = "demo-t8-bootstrap-secret";
const JWT_SECRET = "demo-t8-jwt-signing-secret-value";

type Session = {
  cookie: string;
  csrf: string;
  userId: string;
  spaceId: string;
};

async function setup(initialTime = "2026-06-15T17:00:00.000Z") {
  const idp = new FakeExternalOAuth();
  const seam = await createTestSeam({
    upToPrefix: "0007",
    initialTime,
    externalOAuth: idp,
    envOverrides: {
      PUBLIC_ORIGIN: ORIGIN,
      BOOTSTRAP_SECRET: BOOTSTRAP,
      JWT_SIGNING_SECRET: JWT_SECRET,
    },
  });

  function post(path: string, data: object, session?: Session, extraHeaders: Record<string, string> = {}) {
    return seam.fetch(path, {
      method: "POST",
      headers: {
        "Content-Type": "application/json",
        Origin: ORIGIN,
        "Sec-Fetch-Site": "same-origin",
        ...(session ? { Cookie: session.cookie, "X-CSRF-Token": session.csrf } : {}),
        ...extraHeaders,
      },
      body: JSON.stringify(data),
    });
  }

  function del(path: string, session: Session) {
    return seam.fetch(path, {
      method: "DELETE",
      headers: {
        Origin: ORIGIN,
        "Sec-Fetch-Site": "same-origin",
        Cookie: session.cookie,
        "X-CSRF-Token": session.csrf,
      },
    });
  }

  function get(path: string, session?: Session, extraHeaders: Record<string, string> = {}) {
    return seam.fetch(path, {
      method: "GET",
      headers: {
        ...(session ? { Cookie: session.cookie } : {}),
        ...extraHeaders,
      },
    });
  }

  async function login(subject: string, invite?: string): Promise<Session> {
    const start = await post(invite ? "/api/auth/login" : "/api/auth/bootstrap", {
      provider: "github",
      ...(invite ? { invite_code: invite } : { secret: BOOTSTRAP }),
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
    const response = await post(`${spacePath}/accounts`, payload, session);
    expect(response.status, await response.clone().text()).toBe(201);
    return (await response.json<{ account: { id: string } }>()).account.id;
  }

  async function createCategory(
    spacePath: string,
    payload: Record<string, unknown>,
    session: Session,
  ): Promise<string> {
    const response = await post(`${spacePath}/categories`, payload, session);
    expect(response.status, await response.clone().text()).toBe(201);
    return (await response.json<{ category: { id: string } }>()).category.id;
  }

  async function createPat(session: Session, scopes: string[] = ["ledger:read", "ledger:write"]) {
    const response = await post("/api/tokens", { name: "demo-t8-pat", scopes }, session);
    expect(response.status, await response.clone().text()).toBe(201);
    return (await response.json<{ token: string }>()).token;
  }

  async function issueOAuthJwt(session: Session, scope = "ledger:read"): Promise<string> {
    const regRes = await seam.fetch("/oauth/register", {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({
        client_name: "demo-t8-mcp-client",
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
      state: "demo-state",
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
    const response = await mcpRpc(token, {
      jsonrpc: "2.0",
      id: 1,
      method: "tools/call",
      params: { name, arguments: args },
    });
    expect(response.status, await response.clone().text()).toBe(200);
    return response.json<{ result: { isError: boolean; structuredContent: T } }>();
  }

  const owner = await login("demo-t8-owner");
  const personal = `/api/spaces/${owner.spaceId}`;
  const debitId = await createAccount(
    personal,
    { name: "acct_demo_debit_01", account_kind: "funding_account", funding_subtype: "debit_card" },
    owner,
  );
  const walletId = await createAccount(
    personal,
    { name: "acct_demo_cash_01", account_kind: "funding_account", funding_subtype: "cash" },
    owner,
  );
  const alipayId = await createAccount(
    personal,
    { name: "acct_demo_channel_01", account_kind: "payment_channel" },
    owner,
  );
  const foodRootId = await createCategory(personal, { name: "示例餐饮", level: 1 }, owner);
  const coffeeChildId = await createCategory(
    personal,
    { name: "示例咖啡", level: 2, parent_id: foodRootId },
    owner,
  );
  const groceryChildId = await createCategory(
    personal,
    { name: "示例买菜", level: 2, parent_id: foodRootId },
    owner,
  );
  const digitalRootId = await createCategory(personal, { name: "示例数码", level: 1 }, owner);
  const pat = await createPat(owner);

  return {
    ...seam,
    owner,
    personal,
    debitId,
    walletId,
    alipayId,
    foodRootId,
    coffeeChildId,
    groceryChildId,
    digitalRootId,
    pat,
    get,
    post,
    del,
    login,
    createAccount,
    createCategory,
    createPat,
    issueOAuthJwt,
    mcpRpc,
    mcpCall,
  };
}

async function expectJson<T>(response: Response, status: number): Promise<T> {
  expect(response.status, await response.clone().text()).toBe(status);
  return response.json<T>();
}

describe("T8 query_ledger, get_spending_summary, and Web REST routes", () => {
  afterEach(async () => {
    await reset();
  });

  it("summarizes mixed combined checkout strictly by Order Item, excludes Transfers and separates Fixed Asset purchases", async () => {
    const ctx = await setup();
    expect(await isForeignKeysEnabled(ctx.db)).toBe(true);

    // Order 1 in combined checkout: daily_expense (12000) + consumable_purchase (8000)
    const p1 = await expectJson<PurchaseResult>(
      await ctx.post(
        `${ctx.personal}/purchases`,
        {
          idempotency_key: "t8-mixed-1",
          funding_account_id: ctx.debitId,
          channel_account_id: ctx.alipayId,
          external_payment_no: "pay_demo_mixed_01",
          external_order_no: "ord_demo_mixed_01",
          merchant_name: "示例商超",
          paid_on: "2026-06-10",
          amount_cents: 325000,
          items: [
            {
              title: "精品咖啡豆",
              category_id: ctx.coffeeChildId,
              accounting_type: "daily_expense",
              gross_order_cents: 12000,
            },
            {
              title: "抽纸整箱",
              category_id: ctx.groceryChildId,
              accounting_type: "consumable_purchase",
              gross_order_cents: 8000,
            },
          ],
        },
        ctx.owner,
      ),
      201,
    );
    expect(p1.payment.reconcile_status).toBe("needs_review"); // 20000 < 325000 until sibling order joins

    // Order 2 joins same combined payment: reimbursable_advance (5000) + asset_purchase (300000)
    const p2 = await expectJson<PurchaseResult>(
      await ctx.post(
        `${ctx.personal}/purchases`,
        {
          idempotency_key: "t8-mixed-2",
          funding_account_id: ctx.debitId,
          channel_account_id: ctx.alipayId,
          external_payment_no: "pay_demo_mixed_01",
          external_order_no: "ord_demo_mixed_02",
          merchant_name: "示例数码旗舰店",
          paid_on: "2026-06-10",
          amount_cents: 325000,
          items: [
            {
              title: "差旅充电线",
              category_id: ctx.digitalRootId,
              accounting_type: "reimbursable_advance",
              gross_order_cents: 5000,
            },
            {
              title: "降噪耳机",
              category_id: ctx.digitalRootId,
              accounting_type: "asset_purchase",
              gross_order_cents: 300000,
            },
          ],
        },
        ctx.owner,
      ),
      201,
    );
    expect(p2.payment.reconcile_status).toBe("reconciled");

    // Internal Transfer must be completely excluded from spending summary and ledger query
    await expectJson(
      await ctx.post(
        `${ctx.personal}/transfers`,
        {
          idempotency_key: "t8-transfer-1",
          from_account_id: ctx.debitId,
          to_account_id: ctx.walletId,
          transfer_type: "bank_transfer",
          amount_cents: 200000,
          transferred_on: "2026-06-11",
          note: "内部转账测试",
        },
        ctx.owner,
      ),
      201,
    );

    const mcpSummary = await ctx.mcpCall<SpendingSummaryResult>(ctx.pat, "get_spending_summary", {
      date_from: "2026-06-01",
      date_to: "2026-06-30",
    });
    expect(mcpSummary.result.isError).toBe(false);
    const summary = mcpSummary.result.structuredContent;

    // Daily total = 12000 (daily) + 8000 (consumable) + 5000 (reimbursable) = 25000 (excludes 300000 asset & 200000 transfer)
    expect(summary.daily_expense_net_base_cents).toBe(25000);
    expect(summary.daily_item_count).toBe(3);
    expect(summary.asset_purchase_net_base_cents).toBe(300000);
    expect(summary.asset_purchase_count).toBe(1);
    expect(summary.total_all_items_net_base_cents).toBe(325000);
    expect(summary.reimbursement_basis).toBe("submitted_and_reimbursed");
    expect(summary.reimbursement_deduction_base_cents).toBe(0);
    expect(summary.fx_gain_loss_base_cents).toBe(0);
    expect(summary.needs_review_count).toBe(0);

    const byType = new Map(summary.by_accounting_type.map((r) => [r.accounting_type, r]));
    expect(byType.get("daily_expense")).toMatchObject({
      included_in_daily_total: true,
      item_count: 1,
      net_base_cents: 12000,
    });
    expect(byType.get("consumable_purchase")).toMatchObject({
      included_in_daily_total: true,
      item_count: 1,
      net_base_cents: 8000,
    });
    expect(byType.get("reimbursable_advance")).toMatchObject({
      included_in_daily_total: true,
      item_count: 1,
      net_base_cents: 5000,
    });
    expect(byType.get("asset_purchase")).toMatchObject({
      included_in_daily_total: false,
      item_count: 1,
      net_base_cents: 300000,
    });

    // Category breakdown excludes asset_purchase by default: Food = 20000 (80%), Digital = 5000 (20%)
    expect(summary.by_category).toHaveLength(2);
    expect(summary.by_category[0]).toMatchObject({
      category_id: ctx.foodRootId,
      net_base_cents: 20000,
      share_bps: 8000,
    });
    expect(summary.by_category[0]!.children).toEqual([
      expect.objectContaining({ category_id: ctx.coffeeChildId, net_base_cents: 12000, share_bps: 4800 }),
      expect.objectContaining({ category_id: ctx.groceryChildId, net_base_cents: 8000, share_bps: 3200 }),
    ]);
    expect(summary.by_category[1]).toMatchObject({
      category_id: ctx.digitalRootId,
      net_base_cents: 5000,
      share_bps: 2000,
    });

    // Web REST summary matches MCP summary identically, and echoes reimbursed_only basis
    const restSummary = await expectJson<SpendingSummaryResult>(
      await ctx.get(
        `${ctx.personal}/summary?date_from=2026-06-01&date_to=2026-06-30&reimbursement_basis=reimbursed_only`,
        ctx.owner,
      ),
      200,
    );
    expect(restSummary.reimbursement_basis).toBe("reimbursed_only");
    expect(restSummary.reimbursement_deduction_base_cents).toBe(0);
    expect(restSummary.daily_expense_net_base_cents).toBe(25000);
    expect(restSummary.asset_purchase_net_base_cents).toBe(300000);

    // Explicit accounting_type=asset_purchase breakdown
    const assetOnly = await expectJson<SpendingSummaryResult>(
      await ctx.get(`${ctx.personal}/summary?accounting_type=asset_purchase`, ctx.owner),
      200,
    );
    expect(assetOnly.daily_expense_net_base_cents).toBe(0);
    expect(assetOnly.asset_purchase_net_base_cents).toBe(300000);
    expect(assetOnly.by_category).toEqual([
      expect.objectContaining({ category_id: ctx.digitalRootId, net_base_cents: 300000, share_bps: 10000 }),
    ]);

    // Combined payment order_count is surfaced on every item in query_ledger
    const restLedger = await expectJson<QueryLedgerResult>(
      await ctx.get(`${ctx.personal}/ledger?date_from=2026-06-01&date_to=2026-06-30`, ctx.owner),
      200,
    );
    expect(restLedger.total_count).toBe(4);
    expect(restLedger.items.every((item) => item.payment.order_count === 2)).toBe(true);
  });

  it("deducts refund principal from Net Expense and isolates explicit FX gain/loss without polluting daily spend", async () => {
    const ctx = await setup();

    // Purchase 1: USD 100.00 settled at CNY 720.00 (72000 cents) on 2026-06-05
    const fxPurchase1 = await expectJson<PurchaseResult>(
      await ctx.post(
        `${ctx.personal}/purchases`,
        {
          idempotency_key: "t8-fx-buy-1",
          funding_account_id: ctx.debitId,
          merchant_name: "海外示例店 A",
          title: "外币商品 A",
          category_id: ctx.coffeeChildId,
          payment_currency: "USD",
          amount_cents: 10000,
          base_amount_cents: 72000,
          paid_on: "2026-06-05",
        },
        ctx.owner,
      ),
      201,
    );
    const itemA = fxPurchase1.items[0]!.id;

    // Partial refund: USD 40.00 settled at CNY 295.00 -> principal 28800, FX gain +700 on 2026-06-12
    const refund1 = await expectJson<RefundResult>(
      await ctx.post(
        `${ctx.personal}/refunds`,
        {
          idempotency_key: "t8-fx-ref-1",
          order_item_id: itemA,
          amount_cents: 4000,
          base_amount_cents: 29500,
          refunded_on: "2026-06-12",
          external_refund_no: "ref_demo_fx_01",
          note: "部分退款产生汇兑收益",
        },
        ctx.owner,
      ),
      201,
    );
    expect(refund1.refund.principal_base_cents).toBe(28800);
    expect(refund1.refund.fx_gain_loss_base_cents).toBe(700);

    // Purchase 2: USD 20.00 settled at CNY 140.00 on 2026-06-08, fully refunded on 2026-06-14 at CNY 135.00 -> FX loss -500
    const fxPurchase2 = await expectJson<PurchaseResult>(
      await ctx.post(
        `${ctx.personal}/purchases`,
        {
          idempotency_key: "t8-fx-buy-2",
          funding_account_id: ctx.debitId,
          merchant_name: "海外示例店 B",
          title: "外币商品 B",
          category_id: ctx.coffeeChildId,
          payment_currency: "USD",
          amount_cents: 2000,
          base_amount_cents: 14000,
          paid_on: "2026-06-08",
        },
        ctx.owner,
      ),
      201,
    );
    const itemB = fxPurchase2.items[0]!.id;

    const refund2 = await expectJson<RefundResult>(
      await ctx.post(
        `${ctx.personal}/refunds`,
        {
          idempotency_key: "t8-fx-ref-2",
          order_item_id: itemB,
          amount_cents: 2000,
          base_amount_cents: 13500,
          refunded_on: "2026-06-14",
        },
        ctx.owner,
      ),
      201,
    );
    expect(refund2.refund.principal_base_cents).toBe(14000);
    expect(refund2.refund.fx_gain_loss_base_cents).toBe(-500);

    // June summary: net expense = (72000 - 28800) + (14000 - 14000) = 43200; net FX = +700 - 500 = +200
    const juneSummary = await expectJson<SpendingSummaryResult>(
      await ctx.get(`${ctx.personal}/summary?date_from=2026-06-01&date_to=2026-06-30`, ctx.owner),
      200,
    );
    expect(juneSummary.daily_expense_gross_base_cents).toBe(86000);
    expect(juneSummary.daily_expense_refunded_principal_base_cents).toBe(42800);
    expect(juneSummary.daily_expense_net_base_cents).toBe(43200);
    expect(juneSummary.fx_gain_loss_base_cents).toBe(200);
    expect(juneSummary.refund_count).toBe(2);

    // Sub-window before refunds occurred (2026-06-01..2026-06-10): item net still reflects principal refund,
    // while refund FX gain/loss realized in the window is 0
    const earlyWindow = await expectJson<SpendingSummaryResult>(
      await ctx.get(`${ctx.personal}/summary?date_from=2026-06-01&date_to=2026-06-10`, ctx.owner),
      200,
    );
    expect(earlyWindow.daily_expense_net_base_cents).toBe(43200);
    expect(earlyWindow.fx_gain_loss_base_cents).toBe(0);
    expect(earlyWindow.refund_count).toBe(0);

    // query_ledger includes expandable refund details and frozen state
    const ledger = await ctx.mcpCall<QueryLedgerResult>(ctx.pat, "query_ledger", {
      search: "外币商品 A",
    });
    expect(ledger.result.isError).toBe(false);
    expect(ledger.result.structuredContent.items).toHaveLength(1);
    const row = ledger.result.structuredContent.items[0]!;
    expect(row.allocation_frozen).toBe(true);
    expect(row.allocated_base_cents).toBe(72000);
    expect(row.refunded_order_cents).toBe(4000);
    expect(row.refunded_principal_base_cents).toBe(28800);
    expect(row.refunded_base_cents).toBe(29500);
    expect(row.refund_fx_gain_loss_base_cents).toBe(700);
    expect(row.net_base_cents).toBe(43200);
    expect(row.refunds).toHaveLength(1);
    expect(row.refunds[0]).toMatchObject({
      amount_cents: 4000,
      principal_base_cents: 28800,
      base_amount_cents: 29500,
      fx_gain_loss_base_cents: 700,
      external_refund_no: "ref_demo_fx_01",
    });
  });

  it("includes needs_review by default with counts/amounts, excludes it on request, and always excludes draft_import", async () => {
    const ctx = await setup();

    // Reconciled purchase (10000)
    await expectJson<PurchaseResult>(
      await ctx.post(
        `${ctx.personal}/purchases`,
        {
          idempotency_key: "t8-rev-ok",
          funding_account_id: ctx.debitId,
          merchant_name: "已核对商户",
          category_id: ctx.coffeeChildId,
          amount_cents: 10000,
          paid_on: "2026-06-10",
        },
        ctx.owner,
      ),
      201,
    );

    // Estimated purchase -> needs_review (4500), foreign currency with refund FX gain +150
    const estPurchase = await expectJson<PurchaseResult>(
      await ctx.post(
        `${ctx.personal}/purchases`,
        {
          idempotency_key: "t8-rev-est",
          funding_account_id: ctx.debitId,
          merchant_name: "估算待核对商户",
          category_id: ctx.groceryChildId,
          payment_currency: "USD",
          amount_cents: 1000,
          base_amount_cents: 7000,
          is_estimated: true,
          paid_on: "2026-06-11",
        },
        ctx.owner,
      ),
      201,
    );
    expect(estPurchase.payment.reconcile_status).toBe("needs_review");

    await expectJson<RefundResult>(
      await ctx.post(
        `${ctx.personal}/refunds`,
        {
          idempotency_key: "t8-rev-est-ref",
          order_item_id: estPurchase.items[0]!.id,
          amount_cents: 500,
          base_amount_cents: 3650, // principal 3500, fx +150 -> net 3500
          refunded_on: "2026-06-12",
        },
        ctx.owner,
      ),
      201,
    );

    // Seed a draft_import row directly to verify permanent exclusion from formal queries & summaries
    const nowIso = ctx.clock.nowIso();
    await ctx.db.batch([
      ctx.db
        .prepare(
          `INSERT INTO payments (
             id, space_id, funding_account_id, payer_user_id, idempotency_key,
             currency, amount_cents, base_amount_cents, fx_source,
             paid_at, paid_on, reconcile_status, created_by_user_id, created_at, updated_at
           ) VALUES ('pay_draft_01', ?, ?, ?, 'draft-key-1', 'CNY', 99900, 99900, 'same_currency', ?, '2026-06-12', 'draft_import', ?, ?, ?)`,
        )
        .bind(ctx.owner.spaceId, ctx.debitId, ctx.owner.userId, nowIso, ctx.owner.userId, nowIso, nowIso),
      ctx.db
        .prepare(
          `INSERT INTO orders (
             id, space_id, payment_id, merchant_name, currency, subtotal_cents,
             allocated_payment_cents, allocated_base_cents, ordered_on, reconcile_status, created_at, updated_at
           ) VALUES ('ord_draft_01', ?, 'pay_draft_01', '草稿导入商户', 'CNY', 99900, 99900, 99900, '2026-06-12', 'draft_import', ?, ?)`,
        )
        .bind(ctx.owner.spaceId, nowIso, nowIso),
      ctx.db
        .prepare(
          `INSERT INTO order_items (
             id, space_id, order_id, title, category_id, accounting_type,
             gross_order_cents, allocated_order_cents, allocated_payment_cents, allocated_base_cents,
             reconcile_status, created_at, updated_at
           ) VALUES ('item_draft_01', ?, 'ord_draft_01', '草稿商品', ?, 'daily_expense', 99900, 99900, 99900, 99900, 'draft_import', ?, ?)`,
        )
        .bind(ctx.owner.spaceId, ctx.coffeeChildId, nowIso, nowIso),
    ]);

    // Default summary: includes reconciled (10000) + needs_review net (3500) = 13500, excludes draft_import (99900)
    const defaultSummary = await ctx.mcpCall<SpendingSummaryResult>(ctx.pat, "get_spending_summary", {});
    expect(defaultSummary.result.isError).toBe(false);
    expect(defaultSummary.result.structuredContent).toMatchObject({
      daily_expense_net_base_cents: 13500,
      item_count: 2,
      fx_gain_loss_base_cents: 150,
      exclude_needs_review: false,
      needs_review_included: true,
      needs_review_count: 1,
      needs_review_net_base_cents: 3500,
      needs_review_daily_net_base_cents: 3500,
    });

    // exclude_needs_review = true: drops the needs_review item and its FX gain while preserving warning metrics
    const cleanSummary = await ctx.mcpCall<SpendingSummaryResult>(ctx.pat, "get_spending_summary", {
      exclude_needs_review: true,
    });
    expect(cleanSummary.result.isError).toBe(false);
    expect(cleanSummary.result.structuredContent).toMatchObject({
      daily_expense_net_base_cents: 10000,
      item_count: 1,
      fx_gain_loss_base_cents: 0,
      exclude_needs_review: true,
      needs_review_included: false,
      needs_review_count: 1,
      needs_review_net_base_cents: 3500,
    });

    // query_ledger filters
    const allItems = await expectJson<QueryLedgerResult>(await ctx.get(`${ctx.personal}/ledger`, ctx.owner), 200);
    expect(allItems.total_count).toBe(2); // draft_import excluded

    const onlyReview = await expectJson<QueryLedgerResult>(
      await ctx.get(`${ctx.personal}/ledger?reconcile_status=needs_review`, ctx.owner),
      200,
    );
    expect(onlyReview.total_count).toBe(1);
    expect(onlyReview.items[0]!.is_estimated).toBe(true);
    expect(onlyReview.items[0]!.reconcile_status).toBe("needs_review");

    const excluded = await expectJson<QueryLedgerResult>(
      await ctx.get(`${ctx.personal}/ledger?exclude_needs_review=true`, ctx.owner),
      200,
    );
    expect(excluded.total_count).toBe(1);
    expect(excluded.items[0]!.reconcile_status).toBe("reconciled");
  });

  it("supports level-1 category expansion, multi-dimensional filters, escaped keyword search, pagination, and input validation", async () => {
    const ctx = await setup();

    // Create a Household Space with a second member to verify payer_user_id filtering
    const hhRes = await expectJson<{ id: string }>(
      await ctx.post("/api/spaces", { name: "示例家庭空间", timezone: "Asia/Shanghai", base_currency: "CNY" }, ctx.owner),
      201,
    );
    const hhPath = `/api/spaces/${hhRes.id}`;
    const invRes = await expectJson<{ code: string }>(
      await ctx.post(
        `${hhPath}/invites`,
        { max_uses: 1, expires_at: "2026-07-01T00:00:00.000Z", role: "member" },
        ctx.owner,
      ),
      201,
    );
    const member = await ctx.login("demo-t8-member", invRes.code);

    const hhDebit = await ctx.createAccount(
      hhPath,
      { name: "家庭借记卡", account_kind: "funding_account", funding_subtype: "debit_card" },
      ctx.owner,
    );
    const hhCash = await ctx.createAccount(
      hhPath,
      { name: "家庭现金", account_kind: "funding_account", funding_subtype: "cash" },
      ctx.owner,
    );
    const hhChannel = await ctx.createAccount(
      hhPath,
      { name: "家庭微信渠道", account_kind: "payment_channel" },
      ctx.owner,
    );
    const catFood = await ctx.createCategory(hhPath, { name: "家庭餐饮", level: 1 }, ctx.owner);
    const catSnack = await ctx.createCategory(hhPath, { name: "零食饮料", level: 2, parent_id: catFood }, ctx.owner);
    const catHome = await ctx.createCategory(hhPath, { name: "家居日用", level: 1 }, ctx.owner);

    // Item 1: owner, catFood (level 1), hhDebit + hhChannel, 2026-06-01
    await expectJson(
      await ctx.post(
        `${hhPath}/purchases`,
        {
          idempotency_key: "hh-1",
          funding_account_id: hhDebit,
          channel_account_id: hhChannel,
          merchant_name: "早茶楼",
          title: "周末早茶",
          category_id: catFood,
          amount_cents: 15000,
          paid_on: "2026-06-01",
          note: "100%好评_家庭聚餐",
        },
        ctx.owner,
      ),
      201,
    );

    // Item 2: member, catSnack (level 2 under catFood), hhCash (direct, no channel), 2026-06-05
    await expectJson(
      await ctx.post(
        `${hhPath}/purchases`,
        {
          idempotency_key: "hh-2",
          funding_account_id: hhCash,
          payer_user_id: member.userId,
          merchant_name: "街角便利店",
          title: "冰美式",
          category_id: catSnack,
          amount_cents: 2200,
          paid_on: "2026-06-05",
        },
        member,
      ),
      201,
    );

    // Item 3: owner, catHome (level 1), hhDebit, 2026-06-10
    await expectJson(
      await ctx.post(
        `${hhPath}/purchases`,
        {
          idempotency_key: "hh-3",
          funding_account_id: hhDebit,
          merchant_name: "居家杂货",
          title: "收纳盒",
          category_id: catHome,
          accounting_type: "consumable_purchase",
          amount_cents: 6000,
          paid_on: "2026-06-10",
        },
        ctx.owner,
      ),
      201,
    );

    // Level-1 category filter expands to include level-2 child
    const byFoodRoot = await ctx.mcpCall<QueryLedgerResult>(ctx.pat, "query_ledger", {
      space_id: hhRes.id,
      category_id: catFood,
    });
    expect(byFoodRoot.result.isError).toBe(false);
    expect(byFoodRoot.result.structuredContent.total_count).toBe(2);
    expect(byFoodRoot.result.structuredContent.items.map((i) => i.title)).toEqual(["冰美式", "周末早茶"]);

    // Level-2 category filter matches only child
    const bySnack = await ctx.mcpCall<QueryLedgerResult>(ctx.pat, "query_ledger", {
      space_id: hhRes.id,
      category_id: catSnack,
    });
    expect(bySnack.result.structuredContent.total_count).toBe(1);
    expect(bySnack.result.structuredContent.items[0]!.title).toBe("冰美式");

    // Payer filter
    const byMember = await ctx.mcpCall<QueryLedgerResult>(ctx.pat, "query_ledger", {
      space_id: hhRes.id,
      payer_user_id: member.userId,
    });
    expect(byMember.result.structuredContent.total_count).toBe(1);
    expect(byMember.result.structuredContent.items[0]!.payer_user_id).toBe(member.userId);

    // Channel + Funding filter
    const byChannel = await ctx.mcpCall<QueryLedgerResult>(ctx.pat, "query_ledger", {
      space_id: hhRes.id,
      channel_account_id: hhChannel,
    });
    expect(byChannel.result.structuredContent.total_count).toBe(1);
    expect(byChannel.result.structuredContent.items[0]!.title).toBe("周末早茶");

    // Date range filter
    const byDate = await ctx.mcpCall<QueryLedgerResult>(ctx.pat, "query_ledger", {
      space_id: hhRes.id,
      date_from: "2026-06-02",
      date_to: "2026-06-09",
    });
    expect(byDate.result.structuredContent.total_count).toBe(1);
    expect(byDate.result.structuredContent.items[0]!.title).toBe("冰美式");

    // Search with SQL LIKE special characters (`%` and `_`) escaped properly
    const byLiteralWildcard = await ctx.mcpCall<QueryLedgerResult>(ctx.pat, "query_ledger", {
      space_id: hhRes.id,
      search: "100%好评_",
    });
    expect(byLiteralWildcard.result.structuredContent.total_count).toBe(1);
    expect(byLiteralWildcard.result.structuredContent.items[0]!.title).toBe("周末早茶");

    const byPercentOnly = await ctx.mcpCall<QueryLedgerResult>(ctx.pat, "query_ledger", {
      space_id: hhRes.id,
      search: "%",
    });
    expect(byPercentOnly.result.structuredContent.total_count).toBe(1); // Only matches literal '%' in note, not all rows!

    // Pagination (limit=2, offset=0 then offset=2)
    const page1 = await expectJson<QueryLedgerResult>(
      await ctx.get(`${hhPath}/ledger?limit=2&offset=0`, ctx.owner),
      200,
    );
    expect(page1.total_count).toBe(3);
    expect(page1.has_more).toBe(true);
    expect(page1.items.map((i) => i.title)).toEqual(["收纳盒", "冰美式"]);

    const page2 = await expectJson<QueryLedgerResult>(
      await ctx.get(`${hhPath}/ledger?limit=2&offset=2`, ctx.owner),
      200,
    );
    expect(page2.total_count).toBe(3);
    expect(page2.has_more).toBe(false);
    expect(page2.items.map((i) => i.title)).toEqual(["周末早茶"]);

    // Strict validation checks
    expect((await ctx.get(`${hhPath}/ledger?date_from=2026-02-30`, ctx.owner)).status).toBe(400);
    expect((await ctx.get(`${hhPath}/summary?date_from=2026-06-15&date_to=2026-06-01`, ctx.owner)).status).toBe(400);
    expect((await ctx.get(`${hhPath}/ledger?limit=abc`, ctx.owner)).status).toBe(400);
    expect((await ctx.get(`${hhPath}/ledger?exclude_needs_review=maybe`, ctx.owner)).status).toBe(400);
  });

  it("computes credit card billing cycle spending deterministically across cross-month and month-end clamping with FakeClock", async () => {
    // 2026-02-20T17:00:00Z = 2026-02-21 in Asia/Shanghai (UTC+8)
    const ctx = await setup("2026-02-20T17:00:00.000Z");

    const card15 = await ctx.createAccount(
      ctx.personal,
      {
        name: "示例信用卡 15日账单",
        account_kind: "funding_account",
        funding_subtype: "credit_card",
        billing_day: 15,
        due_day: 5,
      },
      ctx.owner,
    );
    const card31 = await ctx.createAccount(
      ctx.personal,
      {
        name: "示例信用卡 月底账单",
        account_kind: "funding_account",
        funding_subtype: "credit_card",
        billing_day: 31,
        due_day: 25,
      },
      ctx.owner,
    );

    // Card 15 cycle on 2026-02-21 is [2026-02-16, 2026-03-15], due_on = 2026-04-05
    // Out-of-cycle (prev cycle): 2026-02-15 -> excluded
    await expectJson(
      await ctx.post(
        `${ctx.personal}/purchases`,
        {
          idempotency_key: "cc15-old",
          funding_account_id: card15,
          merchant_name: "上期消费",
          category_id: ctx.coffeeChildId,
          amount_cents: 5000,
          paid_on: "2026-02-15",
        },
        ctx.owner,
      ),
      201,
    );
    // In-cycle: 2026-02-16 (10000) with partial refund (3000) -> gross 10000, refunded 3000, net 7000
    const cc15Buy = await expectJson<PurchaseResult>(
      await ctx.post(
        `${ctx.personal}/purchases`,
        {
          idempotency_key: "cc15-cur",
          funding_account_id: card15,
          merchant_name: "当期消费",
          category_id: ctx.coffeeChildId,
          amount_cents: 10000,
          paid_on: "2026-02-16",
        },
        ctx.owner,
      ),
      201,
    );
    await expectJson(
      await ctx.post(
        `${ctx.personal}/refunds`,
        {
          idempotency_key: "cc15-ref",
          order_item_id: cc15Buy.items[0]!.id,
          amount_cents: 3000,
          refunded_on: "2026-02-20",
        },
        ctx.owner,
      ),
      201,
    );
    // Credit card repayment transfer must NOT affect card cycle spend
    await expectJson(
      await ctx.post(
        `${ctx.personal}/transfers`,
        {
          idempotency_key: "cc15-repay",
          from_account_id: ctx.debitId,
          to_account_id: card15,
          transfer_type: "credit_repayment",
          amount_cents: 5000,
          transferred_on: "2026-02-18",
        },
        ctx.owner,
      ),
      201,
    );

    // Card 31 cycle on 2026-02-21 is [2026-02-01, 2026-02-28] (clamped Feb 28!), due_on = 2026-03-25
    await expectJson(
      await ctx.post(
        `${ctx.personal}/purchases`,
        {
          idempotency_key: "cc31-jan",
          funding_account_id: card31,
          merchant_name: "一月末消费",
          category_id: ctx.coffeeChildId,
          amount_cents: 4000,
          paid_on: "2026-01-31",
        },
        ctx.owner,
      ),
      201,
    );
    await expectJson(
      await ctx.post(
        `${ctx.personal}/purchases`,
        {
          idempotency_key: "cc31-feb",
          funding_account_id: card31,
          merchant_name: "二月消费",
          category_id: ctx.digitalRootId,
          accounting_type: "asset_purchase",
          amount_cents: 25000,
          paid_on: "2026-02-21",
        },
        ctx.owner,
      ),
      201,
    );

    const febSummary = await ctx.mcpCall<SpendingSummaryResult>(ctx.pat, "get_spending_summary", {});
    expect(febSummary.result.isError).toBe(false);
    expect(febSummary.result.structuredContent.as_of_on).toBe("2026-02-21");

    const byCard = new Map(febSummary.result.structuredContent.credit_card_cycles.map((c) => [c.account_id, c]));
    expect(byCard.get(card15)).toMatchObject({
      billing_day: 15,
      due_day: 5,
      cycle_start_on: "2026-02-16",
      cycle_end_on: "2026-03-15",
      due_on: "2026-04-05",
      item_count: 1,
      gross_base_cents: 10000,
      refunded_principal_base_cents: 3000,
      net_base_cents: 7000,
      daily_expense_net_base_cents: 7000,
      asset_purchase_net_base_cents: 0,
    });
    expect(byCard.get(card31)).toMatchObject({
      billing_day: 31,
      due_day: 25,
      cycle_start_on: "2026-02-01",
      cycle_end_on: "2026-02-28",
      due_on: "2026-03-25",
      item_count: 1,
      gross_base_cents: 25000,
      refunded_principal_base_cents: 0,
      net_base_cents: 25000,
      daily_expense_net_base_cents: 0,
      asset_purchase_net_base_cents: 25000,
    });

    // Advance FakeClock to 2026-03-01 in Asia/Shanghai -> Card 31 rolls seamlessly to [2026-03-01, 2026-03-31]
    ctx.clock.set("2026-03-01T01:00:00.000Z");
    const marSummaryCall = await ctx.mcpCall<SpendingSummaryResult>(ctx.pat, "get_spending_summary", {});
    expect(marSummaryCall.result.isError).toBe(false);
    const marCard31 = marSummaryCall.result.structuredContent.credit_card_cycles.find(
      (c) => c.account_id === card31,
    )!;
    expect(marCard31).toMatchObject({
      cycle_start_on: "2026-03-01",
      cycle_end_on: "2026-03-31",
      due_on: "2026-04-25",
      item_count: 0,
      net_base_cents: 0,
    });

    // Pure boundary sanity check: leap year Feb 29 with billing_day = 30
    expect(computeCreditCardBillingCycle("2028-02-29", 30, 15)).toEqual({
      cycle_start_on: "2028-01-31",
      cycle_end_on: "2028-02-29",
      due_on: "2028-03-15",
    });
    expect(computeCreditCardBillingCycle("2028-03-01", 30, 15)).toEqual({
      cycle_start_on: "2028-03-01",
      cycle_end_on: "2028-03-30",
      due_on: "2028-04-15",
    });
  });

  it("enforces cross-space isolation, live membership revocation, credential boundaries, and PAT/JWT/REST parity", async () => {
    const ctx = await setup();

    // Create Household Space and invite Member
    const hhRes = await expectJson<{ id: string }>(
      await ctx.post("/api/spaces", { name: "隔离测试家庭", timezone: "Asia/Shanghai", base_currency: "CNY" }, ctx.owner),
      201,
    );
    const hhPath = `/api/spaces/${hhRes.id}`;
    const inv = await expectJson<{ code: string }>(
      await ctx.post(
        `${hhPath}/invites`,
        { max_uses: 1, expires_at: "2026-07-01T00:00:00.000Z", role: "member" },
        ctx.owner,
      ),
      201,
    );
    const member = await ctx.login("demo-t8-iso-member", inv.code);

    const hhDebit = await ctx.createAccount(
      hhPath,
      { name: "共享账户", account_kind: "funding_account", funding_subtype: "debit_card" },
      ctx.owner,
    );
    const hhCat = await ctx.createCategory(hhPath, { name: "共享餐饮", level: 1 }, ctx.owner);

    await expectJson(
      await ctx.post(
        `${hhPath}/purchases`,
        {
          idempotency_key: "iso-hh-1",
          funding_account_id: hhDebit,
          payer_user_id: member.userId,
          merchant_name: "家庭超市",
          category_id: hhCat,
          amount_cents: 8800,
          paid_on: "2026-06-15",
        },
        member,
      ),
      201,
    );

    const memberReadPat = await ctx.createPat(member, ["ledger:read"]);
    const memberJwt = await ctx.issueOAuthJwt(member, "ledger:read");

    // Verify tools/list advertises query_ledger & get_spending_summary as read-only tools
    const listRes = await expectJson<{
      result: { tools: Array<{ name: string; annotations?: { readOnlyHint?: boolean } }> };
    }>(
      await ctx.mcpRpc(memberJwt, { jsonrpc: "2.0", id: 2, method: "tools/list", params: {} }),
      200,
    );
    const toolMap = new Map(listRes.result.tools.map((t) => [t.name, t]));
    expect(toolMap.get("query_ledger")?.annotations?.readOnlyHint).toBe(true);
    expect(toolMap.get("get_spending_summary")?.annotations?.readOnlyHint).toBe(true);

    // PAT, OAuth 2.1 JWT, and Web Session REST return identical data for Household Space
    const [restSummary, patSummary, jwtSummary] = await Promise.all([
      expectJson<SpendingSummaryResult>(await ctx.get(`${hhPath}/summary`, member), 200),
      ctx.mcpCall<SpendingSummaryResult>(memberReadPat, "get_spending_summary", { space_id: hhRes.id }),
      ctx.mcpCall<SpendingSummaryResult>(memberJwt, "get_spending_summary", { space_id: hhRes.id }),
    ]);
    expect(patSummary.result.isError).toBe(false);
    expect(jwtSummary.result.isError).toBe(false);
    expect(patSummary.result.structuredContent).toEqual(restSummary);
    expect(jwtSummary.result.structuredContent).toEqual(restSummary);
    expect(restSummary.daily_expense_net_base_cents).toBe(8800);

    // §2.4 Credential isolation: PAT and OAuth JWT cannot call Web Session REST endpoints
    expect((await ctx.get(`${hhPath}/ledger`, undefined, { Authorization: `Bearer ${memberReadPat}` })).status).toBe(403);
    expect((await ctx.get(`${hhPath}/summary`, undefined, { Authorization: `Bearer ${memberJwt}` })).status).toBe(403);

    // Cross-space isolation: Member cannot query Owner's Personal Space
    expect((await ctx.get(`${ctx.personal}/ledger`, member)).status).toBe(403);
    const crossMcp = await ctx.mcpCall<{ error: string }>(memberJwt, "query_ledger", { space_id: ctx.owner.spaceId });
    expect(crossMcp.result.isError).toBe(true);
    expect(crossMcp.result.structuredContent.error).toBe("space_access_required");

    // Remove Member from Household Space -> immediate rejection across Web Session, PAT, and live OAuth JWT
    expect((await ctx.del(`${hhPath}/members/${member.userId}`, ctx.owner)).status).toBe(204);

    expect((await ctx.get(`${hhPath}/ledger`, member)).status).toBe(403);
    expect((await ctx.get(`${hhPath}/summary`, member)).status).toBe(403);

    const revokedPat = await ctx.mcpCall<{ error: string }>(memberReadPat, "query_ledger", { space_id: hhRes.id });
    expect(revokedPat.result.isError).toBe(true);
    expect(revokedPat.result.structuredContent.error).toBe("space_access_required");

    const revokedJwt = await ctx.mcpCall<{ error: string }>(memberJwt, "get_spending_summary", { space_id: hhRes.id });
    expect(revokedJwt.result.isError).toBe(true);
    expect(revokedJwt.result.structuredContent.error).toBe("space_access_required");

    // Historical record paid by removed Member remains intact and visible to Owner (§2.5)
    const ownerCheck = await expectJson<QueryLedgerResult>(await ctx.get(`${hhPath}/ledger`, ctx.owner), 200);
    expect(ownerCheck.total_count).toBe(1);
    expect(ownerCheck.items[0]!.payer_user_id).toBe(member.userId);
    expect(ownerCheck.items[0]!.net_base_cents).toBe(8800);
  });
});
