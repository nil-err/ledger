import { reset } from "cloudflare:test";
import { afterEach, describe, expect, it } from "vitest";
import type { PurchaseResult } from "../src/ledger/purchases";
import type { AdjustAllocationResult, RefundResult } from "../src/ledger/refunds";
import { isForeignKeysEnabled } from "../src/platform/d1";
import { FakeExternalOAuth } from "./helpers/fake-external-oauth";
import { createTestSeam } from "./helpers/seam";

const ORIGIN = "https://ledger.example.com";
const BOOTSTRAP = "demo-bootstrap-secret";
type Session = { cookie: string; csrf: string; userId: string; spaceId: string };
type PurchaseResponse = PurchaseResult & { idempotent_replay: boolean };
type RefundResponse = RefundResult & { idempotent_replay: boolean };

async function setup() {
  const idp = new FakeExternalOAuth();
  const seam = await createTestSeam({
    upToPrefix: "0007",
    initialTime: "2026-06-15T17:00:00+00:00",
    externalOAuth: idp,
    envOverrides: { PUBLIC_ORIGIN: ORIGIN, BOOTSTRAP_SECRET: BOOTSTRAP },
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
    const cookie = callback.headers.getSetCookie()
      .find((value) => value.includes("ledger_session="))!.split(";")[0]!;
    const me = await seam.fetch("/api/web/me", { headers: { Cookie: cookie } });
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

  const owner = await login("demo-t7-owner");
  const personal = `/api/spaces/${owner.spaceId}`;

  async function createAccount(spacePath: string, kind: "funding_account" | "payment_channel", name: string) {
    const response = await post(`${spacePath}/accounts`, {
      name,
      account_kind: kind,
      ...(kind === "funding_account" ? { funding_subtype: "debit_card" } : {}),
    }, owner);
    expect(response.status, await response.clone().text()).toBe(201);
    return (await response.json<{ account: { id: string } }>()).account.id;
  }

  async function createCategory(spacePath: string, name = "示例日用") {
    const response = await post(`${spacePath}/categories`, { name, level: 1 }, owner);
    expect(response.status, await response.clone().text()).toBe(201);
    return (await response.json<{ category: { id: string } }>()).category.id;
  }

  async function createPat(session: Session, scopes: string[] = ["ledger:read", "ledger:write"]) {
    const response = await post("/api/tokens", { name: "demo-t7-pat", scopes }, session);
    expect(response.status, await response.clone().text()).toBe(201);
    return (await response.json<{ token: string }>()).token;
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

  async function mcpCall<T>(token: string, name: string, args: object) {
    const response = await mcpRpc(token, {
      jsonrpc: "2.0",
      id: 1,
      method: "tools/call",
      params: { name, arguments: args },
    });
    expect(response.status, await response.clone().text()).toBe(200);
    return response.json<{ result: { isError: boolean; structuredContent: T } }>();
  }

  const funding = await createAccount(personal, "funding_account", "acct_demo_debit_01");
  const channel = await createAccount(personal, "payment_channel", "acct_demo_channel_01");
  const category = await createCategory(personal);
  const pat = await createPat(owner);

  return {
    ...seam,
    owner,
    personal,
    funding,
    channel,
    category,
    pat,
    login,
    post,
    createAccount,
    createCategory,
    createPat,
    mcpRpc,
    mcpCall,
    recordPurchase: (fields: Record<string, unknown>, session = owner) =>
      post(`${personal}/purchases`, {
        funding_account_id: funding,
        category_id: category,
        merchant_name: "示例商户",
        ...fields,
      }, session),
    recordRefund: (fields: Record<string, unknown>, session = owner) =>
      post(`${personal}/refunds`, fields, session),
    adjustAllocation: (orderItemId: string, fields: Record<string, unknown>, session = owner) =>
      post(`${personal}/order-items/${orderItemId}/allocation-adjustments`, fields, session),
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

describe("T7 combined payments, frozen allocation adjustments, and item-level refunds on real D1", () => {
  it("applies 0001..0007 cleanly with foreign keys ON, no redundant refunds.payment_id, and exposes record_refund on MCP", async () => {
    const app = await setup();
    expect(app.migrationResult?.applied).toEqual([
      "0001_t1_foundation.sql",
      "0002_t2_identity_spaces.sql",
      "0003_t3_pat.sql",
      "0004_t4_oauth21.sql",
      "0005_t5_dictionaries_transfers.sql",
      "0006_t6_purchases.sql",
      "0007_t7_combined_refunds.sql",
    ]);
    expect(await isForeignKeysEnabled(app.db)).toBe(true);

    const refundColumns = await app.db.prepare("PRAGMA table_info(refunds)").all<{ name: string }>();
    const refundColumnNames = refundColumns.results.map((column) => column.name);
    expect(refundColumnNames).not.toContain("payment_id");
    expect(refundColumnNames).toEqual(expect.arrayContaining([
      "order_item_id",
      "currency",
      "amount_cents",
      "principal_base_cents",
      "base_amount_cents",
      "fx_gain_loss_base_cents",
      "refunded_on",
      "external_refund_no",
      "import_batch_id",
    ]));

    const toolsRes = await app.mcpRpc(app.pat, { jsonrpc: "2.0", id: "tl", method: "tools/list" });
    expect(toolsRes.status).toBe(200);
    const toolsPayload = await toolsRes.json<{ result: { tools: Array<{ name: string }> } }>();
    expect(toolsPayload.result.tools.map((tool) => tool.name)).toEqual(
      expect.arrayContaining(["record_purchase", "record_refund"]),
    );

    // Smoke-write a purchase + refund + explicit adjustment via 0001..0007 prefix.
    const purchase = await expectJson<PurchaseResponse>(
      await app.recordPurchase({ idempotency_key: "smoke-buy", amount_cents: 500 }),
      201,
    );
    const refund = await app.mcpCall<RefundResponse>(app.pat, "record_refund", {
      idempotency_key: "smoke-refund",
      order_item_id: purchase.items[0]!.id,
      amount_cents: 200,
    });
    expect(refund.result.isError, JSON.stringify(refund.result.structuredContent)).toBe(false);
    expect(refund.result.structuredContent.payment_id).toBe(purchase.payment.id);
    expect(refund.result.structuredContent.refund).toMatchObject({
      amount_cents: 200,
      principal_base_cents: 200,
      base_amount_cents: 200,
      fx_gain_loss_base_cents: 0,
      refunded_on: "2026-06-16",
    });
    expect(await app.db.prepare("PRAGMA foreign_key_check").all()).toMatchObject({ results: [] });
  });

  it("reuses Payment in-place across sibling orders, reallocates platform discount & shipping, clears needs_review, and flags estimates", async () => {
    const app = await setup();

    // Order A alone: subtotal 1000 + shipping 100 - platform discount 100 = 1000 != 1500 => needs_review
    const firstCall = await app.mcpCall<PurchaseResponse>(app.pat, "record_purchase", {
      idempotency_key: "combined-order-a",
      funding_account_id: app.funding,
      channel_account_id: app.channel,
      category_id: app.category,
      merchant_name: "示例店铺甲",
      external_payment_no: "demo_combined_pay_01",
      external_order_no: "demo_order_a",
      amount_cents: 1500,
      platform_discount_cents: 100,
      shipping_cents: 100,
      items: [
        { title: "示例货品1", gross_order_cents: 600 },
        { title: "示例货品2", gross_order_cents: 400 },
      ],
    });
    expect(firstCall.result.isError, JSON.stringify(firstCall.result.structuredContent)).toBe(false);
    const first = firstCall.result.structuredContent;
    expect(first.combined_payment).toBe(false);
    expect(first.payment.reconcile_status).toBe("needs_review");
    expect(first.payment.version).toBe(1);
    expect(first.items.map((item) => item.allocated_payment_cents)).toEqual([900, 600]);

    // Order B completes the combined checkout: subtotal 500 - order discount 50 + shipping 50 = 500.
    // Total expected = 1100 + 500 - 100 = 1500 == payment.amount_cents => auto-clears to reconciled!
    const secondCall = await app.mcpCall<PurchaseResponse>(app.pat, "record_purchase", {
      idempotency_key: "combined-order-b",
      funding_account_id: app.funding,
      channel_account_id: app.channel,
      category_id: app.category,
      merchant_name: "示例店铺乙",
      external_payment_no: "demo_combined_pay_01",
      external_order_no: "demo_order_b",
      order_discount_cents: 50,
      shipping_cents: 50,
      items: [{ title: "示例货品3", gross_order_cents: 500 }],
    });
    expect(secondCall.result.isError, JSON.stringify(secondCall.result.structuredContent)).toBe(false);
    const second = secondCall.result.structuredContent;
    expect(second.combined_payment).toBe(true);
    expect(second.reallocated_order_count).toBe(2);
    expect(second.payment.id).toBe(first.payment.id);
    expect(second.payment.version).toBe(2);
    expect(second.payment.reconcile_status).toBe("reconciled");
    expect(second.order.reconcile_status).toBe("reconciled");

    // Verify only 1 payment row exists, old order still points to same payment.id, and system reallocation did not set manually_edited_at.
    expect(await app.db.prepare("SELECT COUNT(*) AS count FROM payments").first<number>("count")).toBe(1);
    const allItems = await app.db.prepare(
      `SELECT id, order_id, allocated_order_cents, allocated_payment_cents, allocated_base_cents,
              reconcile_status, manually_edited_at
       FROM order_items WHERE space_id = ? ORDER BY id ASC`,
    ).bind(app.owner.spaceId).all<{
      id: string;
      order_id: string;
      allocated_order_cents: number;
      allocated_payment_cents: number;
      allocated_base_cents: number;
      reconcile_status: string;
      manually_edited_at: string | null;
    }>();
    expect(allItems.results).toHaveLength(3);
    expect(allItems.results.every((row) => row.reconcile_status === "reconciled")).toBe(true);
    expect(allItems.results.every((row) => row.manually_edited_at === null)).toBe(true);
    expect(allItems.results.reduce((sum, row) => sum + row.allocated_payment_cents, 0)).toBe(1500);
    expect(allItems.results.reduce((sum, row) => sum + row.allocated_base_cents, 0)).toBe(1500);

    // Exact platform-discount allocation by payment-currency gross weights [600, 400, 500] on 100:
    // cuts = [40, 27, 33] subtracted from order nets [660, 440, 500] => [620, 413, 467].
    const itemById = new Map(allItems.results.map((row) => [row.id, row]));
    expect(itemById.get(first.items[0]!.id)!.allocated_payment_cents).toBe(620);
    expect(itemById.get(first.items[1]!.id)!.allocated_payment_cents).toBe(413);
    expect(itemById.get(second.items[0]!.id)!.allocated_payment_cents).toBe(467);

    const allOrders = await app.db.prepare(
      `SELECT id, payment_id, allocated_payment_cents, allocated_base_cents, reconcile_status
       FROM orders WHERE space_id = ?`,
    ).bind(app.owner.spaceId).all<{
      id: string;
      payment_id: string;
      allocated_payment_cents: number;
      allocated_base_cents: number;
      reconcile_status: string;
    }>();
    expect(allOrders.results.every((row) => row.payment_id === first.payment.id)).toBe(true);
    expect(allOrders.results.every((row) => row.reconcile_status === "reconciled")).toBe(true);
    expect(allOrders.results.find((row) => row.id === first.order.id)!.allocated_payment_cents).toBe(1033);
    expect(allOrders.results.find((row) => row.id === second.order.id)!.allocated_payment_cents).toBe(467);

    // Mismatched payment metadata on combined checkout is rejected cleanly.
    await expectError(
      await app.recordPurchase({
        idempotency_key: "combined-mismatch-amount",
        channel_account_id: app.channel,
        external_payment_no: "demo_combined_pay_01",
        amount_cents: 9999,
        items: [{ gross_order_cents: 100 }],
      }),
      409,
      "combined_payment_mismatch",
    );

    // Cross-store full reduction (platform_discount_cents > first order net) succeeds as needs_review, then reconciles.
    const couponFirst = await expectJson<PurchaseResponse>(
      await app.recordPurchase({
        idempotency_key: "coupon-order-1",
        external_payment_no: "demo_coupon_pay",
        external_order_no: "demo_coupon_o1",
        amount_cents: 150,
        platform_discount_cents: 100,
        items: [{ gross_order_cents: 50 }],
      }),
      201,
    );
    expect(couponFirst.payment.reconcile_status).toBe("needs_review");
    const couponSecond = await expectJson<PurchaseResponse>(
      await app.recordPurchase({
        idempotency_key: "coupon-order-2",
        external_payment_no: "demo_coupon_pay",
        external_order_no: "demo_coupon_o2",
        items: [{ gross_order_cents: 200 }],
      }),
      201,
    );
    expect(couponSecond.payment.id).toBe(couponFirst.payment.id);
    expect(couponSecond.payment.reconcile_status).toBe("reconciled");
    expect(couponSecond.items[0]!.allocated_payment_cents).toBe(120);

    // Estimated purchase (is_estimated = true) is allowed without blocking and flagged needs_review.
    const estimated = await expectJson<PurchaseResponse>(
      await app.recordPurchase({
        idempotency_key: "estimated-purchase",
        amount_cents: 800,
        is_estimated: true,
      }),
      201,
    );
    expect(estimated.payment.reconcile_status).toBe("needs_review");
    expect(estimated.order.reconcile_status).toBe("needs_review");
    expect(estimated.items[0]!.is_estimated).toBe(true);
    expect(estimated.items[0]!.reconcile_status).toBe("needs_review");

    // Cross-currency combined payment (USD payment settled in CNY base) preserves two-way conservation.
    const fxComb1 = await expectJson<PurchaseResponse>(
      await app.recordPurchase({
        idempotency_key: "fx-comb-1",
        external_payment_no: "demo_fx_combined_pay",
        external_order_no: "demo_fx_o1",
        payment_currency: "USD",
        amount_cents: 300,
        base_amount_cents: 2101,
        items: [{ gross_order_cents: 100 }],
      }),
      201,
    );
    expect(fxComb1.payment.reconcile_status).toBe("needs_review");
    const fxComb2 = await expectJson<PurchaseResponse>(
      await app.recordPurchase({
        idempotency_key: "fx-comb-2",
        external_payment_no: "demo_fx_combined_pay",
        external_order_no: "demo_fx_o2",
        items: [{ gross_order_cents: 200 }],
      }),
      201,
    );
    expect(fxComb2.payment.id).toBe(fxComb1.payment.id);
    expect(fxComb2.payment.reconcile_status).toBe("reconciled");
    const fxTotals = await app.db.prepare(
      `SELECT SUM(oi.allocated_payment_cents) AS pay_sum, SUM(oi.allocated_base_cents) AS base_sum
       FROM order_items oi JOIN orders o ON o.space_id = oi.space_id AND o.id = oi.order_id
       WHERE oi.space_id = ? AND o.payment_id = ?`,
    ).bind(app.owner.spaceId, fxComb1.payment.id).first();
    expect(fxTotals).toEqual({ pay_sum: 300, base_sum: 2101 });
    expect(await app.db.prepare("PRAGMA foreign_key_check").all()).toMatchObject({ results: [] });
  });

  it("computes [1, 0, 1, 0] cumulative-difference principal for 4 order / 2 base refunded 4x1 and rejects over-refund", async () => {
    const app = await setup();
    const purchase = await expectJson<PurchaseResponse>(
      await app.recordPurchase({
        idempotency_key: "buy-4-for-2",
        order_currency: "USD",
        payment_currency: "USD",
        amount_cents: 4,
        base_amount_cents: 2,
      }),
      201,
    );
    const itemId = purchase.items[0]!.id;

    const principals: number[] = [];
    for (let step = 1; step <= 4; step += 1) {
      const call = await app.mcpCall<RefundResponse>(app.pat, "record_refund", {
        idempotency_key: `refund-4x1-${step}`,
        order_item_id: itemId,
        amount_cents: 1,
        base_amount_cents: 1,
      });
      expect(call.result.isError, JSON.stringify(call.result.structuredContent)).toBe(false);
      const refund = call.result.structuredContent.refund;
      principals.push(refund.principal_base_cents);
      expect(refund.fx_gain_loss_base_cents).toBe(refund.base_amount_cents - refund.principal_base_cents);
    }

    expect(principals).toEqual([1, 0, 1, 0]);
    expect(principals.reduce((sum, value) => sum + value, 0)).toBe(2);

    // 5th refund exceeds allocated_order_cents (4) and is rejected.
    const over = await app.mcpCall<{ error: string }>(app.pat, "record_refund", {
      idempotency_key: "refund-4x1-over",
      order_item_id: itemId,
      amount_cents: 1,
      base_amount_cents: 1,
    });
    expect(over.result.isError).toBe(true);
    expect(over.result.structuredContent.error).toBe("refund_exceeds_allocated_order");
  });

  it("executes the golden path: 4 order / 8 base -> refund 1 (principal 2) -> adjust base to 2 (anchor 1,2) -> refund 1 (0) -> full refund 2 (0)", async () => {
    const app = await setup();
    const purchase = await expectJson<PurchaseResponse>(
      await app.recordPurchase({
        idempotency_key: "golden-buy",
        order_currency: "USD",
        payment_currency: "USD",
        amount_cents: 4,
        base_amount_cents: 8,
      }),
      201,
    );
    const itemId = purchase.items[0]!.id;

    // Step 1: Refund 1 USD -> principal = 2 CNY
    const refund1 = await expectJson<RefundResponse>(
      await app.recordRefund({
        idempotency_key: "golden-refund-1",
        order_item_id: itemId,
        amount_cents: 1,
        base_amount_cents: 2,
      }),
      201,
    );
    expect(refund1.refund.principal_base_cents).toBe(2);
    expect(refund1.refund.fx_gain_loss_base_cents).toBe(0);
    expect(refund1.order_item.allocation_frozen).toBe(true);

    // Step 2a: Violating dual lower bounds (order < 1 or base < 2) must be rejected.
    await expectError(
      await app.adjustAllocation(itemId, {
        allocated_base_cents: 1,
        reason: "尝试低于已退本金下限",
      }),
      409,
      "allocation_below_refunded_minimum",
    );
    await expectError(
      await app.adjustAllocation(itemId, {
        allocated_order_cents: 0,
        reason: "尝试低于已退原币下限",
      }),
      409,
      "allocation_below_refunded_minimum",
    );

    // Step 2b: Valid explicit audited adjustment setting allocated_base_cents = 2 solidifies anchors (1, 2).
    const adjusted = await expectJson<AdjustAllocationResult>(
      await app.adjustAllocation(itemId, {
        allocated_base_cents: 2,
        reason: "人工核对调整本位币分摊至 2 分",
      }),
      201,
    );
    expect(adjusted.order_item).toMatchObject({
      allocated_order_cents: 4,
      allocated_payment_cents: 4,
      allocated_base_cents: 2,
      refund_basis_anchor_order_cents: 1,
      refund_basis_anchor_base_cents: 2,
      allocation_frozen: true,
      reconcile_status: "needs_review",
    });
    expect(adjusted.adjustment).toMatchObject({
      old_allocated_order_cents: 4,
      new_allocated_order_cents: 4,
      old_allocated_base_cents: 8,
      new_allocated_base_cents: 2,
      refund_basis_anchor_order_cents: 1,
      refund_basis_anchor_base_cents: 2,
      reason: "人工核对调整本位币分摊至 2 分",
      adjusted_by_user_id: app.owner.userId,
    });

    // Step 3: Refund 1 USD -> rem_order = 3, rem_base = 0 => principal = 0
    const refund2 = await expectJson<RefundResponse>(
      await app.recordRefund({
        idempotency_key: "golden-refund-2",
        order_item_id: itemId,
        amount_cents: 1,
        base_amount_cents: 2,
      }),
      201,
    );
    expect(refund2.refund.principal_base_cents).toBe(0);
    expect(refund2.refund.fx_gain_loss_base_cents).toBe(2);
    expect(refund2.order_item).toMatchObject({
      cumulative_refunded_order_cents: 2,
      cumulative_refunded_principal_base_cents: 2,
      remaining_refundable_order_cents: 2,
    });

    // Step 4: Full refund remaining 2 USD -> principal = 0, remaining = 0
    const refund3 = await expectJson<RefundResponse>(
      await app.recordRefund({
        idempotency_key: "golden-refund-3",
        order_item_id: itemId,
        amount_cents: 2,
        base_amount_cents: 0,
      }),
      201,
    );
    expect(refund3.refund.principal_base_cents).toBe(0);
    expect(refund3.refund.fx_gain_loss_base_cents).toBe(0);
    expect(refund3.order_item).toMatchObject({
      cumulative_refunded_order_cents: 4,
      cumulative_refunded_principal_base_cents: 2,
      remaining_refundable_order_cents: 0,
    });

    const sums = await app.db.prepare(
      `SELECT SUM(amount_cents) AS total_order, SUM(principal_base_cents) AS total_principal,
              MIN(principal_base_cents) AS min_principal
       FROM refunds WHERE space_id = ? AND order_item_id = ?`,
    ).bind(app.owner.spaceId, itemId).first();
    expect(sums).toEqual({ total_order: 4, total_principal: 2, min_principal: 0 });
    expect(await app.db.prepare("PRAGMA foreign_key_check").all()).toMatchObject({ results: [] });
  });

  it("preserves frozen item allocations untouched when adding sibling orders and handles negative remaining pool", async () => {
    const app = await setup();

    // Combined payment of 1000: Order A (400) + Order B (600) -> reconciled [400, 600]
    const orderA = await expectJson<PurchaseResponse>(
      await app.recordPurchase({
        idempotency_key: "freeze-order-a",
        external_payment_no: "demo_freeze_pay",
        external_order_no: "demo_freeze_a",
        amount_cents: 1000,
        items: [{ gross_order_cents: 400 }],
      }),
      201,
    );
    const orderB = await expectJson<PurchaseResponse>(
      await app.recordPurchase({
        idempotency_key: "freeze-order-b",
        external_payment_no: "demo_freeze_pay",
        external_order_no: "demo_freeze_b",
        items: [{ gross_order_cents: 600 }],
      }),
      201,
    );
    expect(orderB.payment.reconcile_status).toBe("reconciled");

    // Refund item A1 -> freezes item A1 at 400
    await expectJson<RefundResponse>(
      await app.recordRefund({
        idempotency_key: "freeze-refund-a1",
        order_item_id: orderA.items[0]!.id,
        amount_cents: 100,
      }),
      201,
    );

    // Append sibling Order C (gross 200) -> A1 MUST stay frozen at 400; B1 & C1 split remaining 600 -> 450 & 150
    const orderC = await expectJson<PurchaseResponse>(
      await app.recordPurchase({
        idempotency_key: "freeze-order-c",
        external_payment_no: "demo_freeze_pay",
        external_order_no: "demo_freeze_c",
        items: [{ gross_order_cents: 200 }],
      }),
      201,
    );
    expect(orderC.payment.id).toBe(orderA.payment.id);
    expect(orderC.payment.reconcile_status).toBe("needs_review");

    const rows = await app.db.prepare(
      `SELECT id, allocated_order_cents, allocated_payment_cents, allocated_base_cents, allocation_frozen
       FROM order_items WHERE space_id = ?`,
    ).bind(app.owner.spaceId).all<{
      id: string;
      allocated_order_cents: number;
      allocated_payment_cents: number;
      allocated_base_cents: number;
      allocation_frozen: number;
    }>();
    const byId = new Map(rows.results.map((row) => [row.id, row]));
    expect(byId.get(orderA.items[0]!.id)).toEqual({
      id: orderA.items[0]!.id,
      allocated_order_cents: 400,
      allocated_payment_cents: 400,
      allocated_base_cents: 400,
      allocation_frozen: 1,
    });
    expect(byId.get(orderB.items[0]!.id)).toMatchObject({
      allocated_order_cents: 450,
      allocated_payment_cents: 450,
      allocated_base_cents: 450,
      allocation_frozen: 0,
    });
    expect(byId.get(orderC.items[0]!.id)).toMatchObject({
      allocated_order_cents: 150,
      allocated_payment_cents: 150,
      allocated_base_cents: 150,
      allocation_frozen: 0,
    });

    // Negative remaining pool case: frozen item adjusted above Payment total, then another sibling order is appended.
    const negOrder1 = await expectJson<PurchaseResponse>(
      await app.recordPurchase({
        idempotency_key: "neg-pool-1",
        external_payment_no: "demo_neg_pool",
        external_order_no: "demo_neg_1",
        amount_cents: 400,
        items: [{ gross_order_cents: 400 }],
      }),
      201,
    );
    await expectJson<RefundResponse>(
      await app.recordRefund({
        idempotency_key: "neg-pool-refund",
        order_item_id: negOrder1.items[0]!.id,
        amount_cents: 50,
      }),
      201,
    );
    await expectJson<AdjustAllocationResult>(
      await app.adjustAllocation(negOrder1.items[0]!.id, {
        allocated_order_cents: 500,
        allocated_payment_cents: 500,
        allocated_base_cents: 500,
        reason: "人工上调导致冻结总额高于支付额",
      }),
      201,
    );
    const negOrder2 = await expectJson<PurchaseResponse>(
      await app.recordPurchase({
        idempotency_key: "neg-pool-2",
        external_payment_no: "demo_neg_pool",
        external_order_no: "demo_neg_2",
        items: [{ gross_order_cents: 200 }],
      }),
      201,
    );
    expect(negOrder2.payment.reconcile_status).toBe("needs_review");
    expect(negOrder2.items[0]).toMatchObject({
      allocated_order_cents: 0,
      allocated_payment_cents: 0,
      allocated_base_cents: 0,
      reconcile_status: "needs_review",
    });
    const frozenAfter = await app.db.prepare(
      "SELECT allocated_order_cents, allocated_payment_cents, allocated_base_cents FROM order_items WHERE id = ?",
    ).bind(negOrder1.items[0]!.id).first();
    expect(frozenAfter).toEqual({
      allocated_order_cents: 500,
      allocated_payment_cents: 500,
      allocated_base_cents: 500,
    });
  });

  it("records positive and negative foreign-currency FX gain/loss and validates currency, dates, and credential isolation", async () => {
    const app = await setup();
    const purchase = await expectJson<PurchaseResponse>(
      await app.recordPurchase({
        idempotency_key: "fx-buy",
        order_currency: "USD",
        payment_currency: "USD",
        amount_cents: 200,
        base_amount_cents: 1400,
      }),
      201,
    );
    const itemId = purchase.items[0]!.id;

    // Positive FX gain: principal 700, actual settlement 730 => +30
    const gain = await expectJson<RefundResponse>(
      await app.recordRefund({
        idempotency_key: "fx-refund-gain",
        order_item_id: itemId,
        currency: "USD",
        amount_cents: 100,
        base_amount_cents: 730,
        refunded_on: "2026-06-18",
      }),
      201,
    );
    expect(gain.refund).toMatchObject({
      currency: "USD",
      amount_cents: 100,
      principal_base_cents: 700,
      base_amount_cents: 730,
      fx_gain_loss_base_cents: 30,
      fx_source: "actual_settlement",
      refunded_on: "2026-06-18",
    });

    // Negative FX loss via manual_ratio: principal 700, 100 * (68/10) = 680 => -20
    const loss = await expectJson<RefundResponse>(
      await app.recordRefund({
        idempotency_key: "fx-refund-loss",
        order_item_id: itemId,
        amount_cents: 100,
        fx_rate_num: 68,
        fx_rate_den: 10,
      }),
      201,
    );
    expect(loss.refund).toMatchObject({
      principal_base_cents: 700,
      base_amount_cents: 680,
      fx_gain_loss_base_cents: -20,
      fx_rate_num: 68,
      fx_rate_den: 10,
      fx_source: "manual_ratio",
      refunded_on: "2026-06-16", // Space Asia/Shanghai timezone from 2026-06-15T17:00:00Z
    });

    // Validation rejections
    await expectError(
      await app.recordRefund({
        idempotency_key: "fx-bad-currency",
        order_item_id: itemId,
        currency: "CNY",
        amount_cents: 1,
      }),
      400,
      "refund_currency_mismatch",
    );
    await expectError(
      await app.recordRefund({
        idempotency_key: "fx-bad-date",
        order_item_id: itemId,
        amount_cents: 1,
        base_amount_cents: 7,
        refunded_on: "2026-02-30",
      }),
      400,
      "invalid_calendar_date",
    );

    // Web routes reject Bearer PAT and missing CSRF
    const patOnWeb = await app.fetch(`${app.personal}/refunds`, {
      method: "POST",
      headers: {
        Authorization: `Bearer ${app.pat}`,
        "Content-Type": "application/json",
        Origin: ORIGIN,
        "Sec-Fetch-Site": "same-origin",
      },
      body: JSON.stringify({ idempotency_key: "pat-blocked", order_item_id: itemId, amount_cents: 1 }),
    });
    await expectError(patOnWeb, 403, "credential_not_allowed");

    const missingCsrf = await app.fetch(`${app.personal}/order-items/${itemId}/allocation-adjustments`, {
      method: "POST",
      headers: {
        Cookie: app.owner.cookie,
        "Content-Type": "application/json",
        Origin: ORIGIN,
        "Sec-Fetch-Site": "same-origin",
      },
      body: JSON.stringify({ allocated_base_cents: 1400, reason: "no csrf" }),
    });
    await expectError(missingCsrf, 403, "invalid_csrf_token");

    // Cross-Space order_item_id isolation
    const householdRes = await app.post("/api/spaces", { name: "示例隔离家庭空间" }, app.owner);
    expect(householdRes.status).toBe(201);
    const { id: otherSpaceId } = await householdRes.json<{ id: string }>();
    await expectError(
      await app.post(`/api/spaces/${otherSpaceId}/refunds`, {
        idempotency_key: "cross-space-refund",
        order_item_id: itemId,
        amount_cents: 1,
        base_amount_cents: 7,
      }, app.owner),
      404,
      "order_item_not_found",
    );
  });

  it("enforces shared Payment version optimistic locks, bounded retries, rollback on persistent conflict, and sanitized idempotent replay", async () => {
    const app = await setup();
    const purchase = await expectJson<PurchaseResponse>(
      await app.recordPurchase({
        idempotency_key: "lock-buy",
        order_currency: "USD",
        payment_currency: "USD",
        amount_cents: 4,
        base_amount_cents: 2,
      }),
      201,
    );
    const itemId = purchase.items[0]!.id;

    // 1. Concurrent partial refunds on the same item converge cleanly via payments.version optimistic retry.
    const [r1, r2] = await Promise.all([
      app.recordRefund({
        idempotency_key: "lock-refund-a",
        order_item_id: itemId,
        amount_cents: 1,
        base_amount_cents: 1,
        external_refund_no: "demo_ext_refund_a",
        note: "示例敏感退款备注",
      }),
      app.recordRefund({
        idempotency_key: "lock-refund-b",
        order_item_id: itemId,
        amount_cents: 1,
        base_amount_cents: 1,
        external_refund_no: "demo_ext_refund_b",
      }),
    ]);
    const res1 = await expectJson<RefundResponse>(r1, 201);
    const res2 = await expectJson<RefundResponse>(r2, 201);
    expect([res1.refund.principal_base_cents, res2.refund.principal_base_cents].sort()).toEqual([0, 1]);
    expect([res1.payment_version, res2.payment_version].sort()).toEqual([2, 3]);

    // 2. Sanitized idempotent replay + conflict + namespace isolation + external_refund_no dedup.
    const replayed = await expectJson<RefundResponse>(
      await app.recordRefund({
        idempotency_key: "lock-refund-a",
        order_item_id: itemId,
        amount_cents: 1,
        base_amount_cents: 1,
        external_refund_no: "demo_ext_refund_a",
        note: "示例敏感退款备注",
      }),
      200,
    );
    expect(replayed).toEqual({ ...res1, idempotent_replay: true });

    const storedJson = await app.db.prepare(
      "SELECT response_json FROM idempotency_records WHERE scope = 'record_refund' AND idempotency_key = ?",
    ).bind("lock-refund-a").first<string>("response_json");
    expect(storedJson).toBeTruthy();
    expect(storedJson).not.toContain("note");
    expect(storedJson).not.toContain("敏感");
    expect(storedJson).not.toContain("demo_ext_refund_a");

    await expectError(
      await app.recordRefund({
        idempotency_key: "lock-refund-a",
        order_item_id: itemId,
        amount_cents: 2,
        base_amount_cents: 1,
      }),
      409,
      "idempotency_conflict",
    );

    // Cross-namespace replay (PAT reusing Web idempotency key) is forbidden.
    const crossNs = await app.mcpCall<{ error: string }>(app.pat, "record_refund", {
      idempotency_key: "lock-refund-a",
      order_item_id: itemId,
      amount_cents: 1,
      base_amount_cents: 1,
      external_refund_no: "demo_ext_refund_a",
      note: "示例敏感退款备注",
    });
    expect(crossNs.result.isError).toBe(true);
    expect(crossNs.result.structuredContent.error).toBe("idempotency_forbidden");

    // Duplicate external_refund_no with a fresh idempotency_key is rejected.
    await expectError(
      await app.recordRefund({
        idempotency_key: "lock-refund-dup-ext",
        order_item_id: itemId,
        amount_cents: 1,
        base_amount_cents: 1,
        external_refund_no: "demo_ext_refund_a",
      }),
      409,
      "external_refund_already_recorded",
    );

    // 3. Stale expected_payment_version on adjustFrozenAllocation is rejected with zero writes.
    await expectError(
      await app.adjustAllocation(itemId, {
        allocated_base_cents: 2,
        reason: "使用陈旧版本尝试调整",
        expected_payment_version: 1,
      }),
      409,
      "allocation_adjustment_conflict",
    );
    expect(
      await app.db.prepare("SELECT COUNT(*) AS count FROM allocation_adjustments").first<number>("count"),
    ).toBe(0);

    // 4. Persistent concurrent modification on Payment rolls back the entire refund batch cleanly.
    const freshBuy = await expectJson<PurchaseResponse>(
      await app.recordPurchase({ idempotency_key: "lock-rollback-buy", amount_cents: 300 }),
      201,
    );
    await app.db.prepare(
      `CREATE TRIGGER demo_refund_version_race AFTER INSERT ON _batch_guard
       BEGIN UPDATE payments SET version = version + 10 WHERE id = '${freshBuy.payment.id}'; END`,
    ).run();
    await expectError(
      await app.recordRefund({
        idempotency_key: "lock-rollback-refund",
        order_item_id: freshBuy.items[0]!.id,
        amount_cents: 100,
      }),
      409,
      "refund_write_conflict",
    );
    await app.db.prepare("DROP TRIGGER demo_refund_version_race").run();

    // Verify complete rollback: zero refund rows, zero idempotency rows, allocation_frozen still 0.
    expect(
      await app.db.prepare("SELECT COUNT(*) AS count FROM refunds WHERE order_item_id = ?")
        .bind(freshBuy.items[0]!.id).first<number>("count"),
    ).toBe(0);
    expect(
      await app.db.prepare("SELECT COUNT(*) AS count FROM idempotency_records WHERE idempotency_key = ?")
        .bind("lock-rollback-refund").first<number>("count"),
    ).toBe(0);
    expect(
      await app.db.prepare("SELECT allocation_frozen FROM order_items WHERE id = ?")
        .bind(freshBuy.items[0]!.id).first<number>("allocation_frozen"),
    ).toBe(0);
  });

  it("allocates combined platform discounts by payment-currency gross weight (35/85) with iterative zero-floor overflow", async () => {
    const app = await setup();

    // P1-1 regression: two orders with gross 100 each; order 1 has order discount 50;
    // combined platform discount 30, settled amount 120 => each takes 15 platform discount => 35 / 85 reconciled.
    const order1 = await expectJson<PurchaseResponse>(
      await app.recordPurchase({
        idempotency_key: "gross-weight-o1",
        external_payment_no: "demo_gross_weight_pay",
        external_order_no: "demo_gw_o1",
        amount_cents: 120,
        platform_discount_cents: 30,
        order_discount_cents: 50,
        items: [{ gross_order_cents: 100 }],
      }),
      201,
    );
    expect(order1.payment.reconcile_status).toBe("needs_review");

    const order2 = await expectJson<PurchaseResponse>(
      await app.recordPurchase({
        idempotency_key: "gross-weight-o2",
        external_payment_no: "demo_gross_weight_pay",
        external_order_no: "demo_gw_o2",
        items: [{ gross_order_cents: 100 }],
      }),
      201,
    );
    expect(order2.payment.id).toBe(order1.payment.id);
    expect(order2.payment.reconcile_status).toBe("reconciled");

    const orders = await app.db.prepare(
      `SELECT id, allocated_payment_cents, allocated_base_cents, reconcile_status
       FROM orders WHERE space_id = ? AND payment_id = ?`,
    ).bind(app.owner.spaceId, order1.payment.id).all<{
      id: string;
      allocated_payment_cents: number;
      allocated_base_cents: number;
      reconcile_status: string;
    }>();
    const byOrderId = new Map(orders.results.map((row) => [row.id, row]));
    expect(byOrderId.get(order1.order.id)).toMatchObject({
      allocated_payment_cents: 35,
      allocated_base_cents: 35,
      reconcile_status: "reconciled",
    });
    expect(byOrderId.get(order2.order.id)).toMatchObject({
      allocated_payment_cents: 85,
      allocated_base_cents: 85,
      reconcile_status: "reconciled",
    });

    // Excess platform discount hits floor 0 on order 1 (pre-platform net 10 < 15) and overflows 5 to order 2 => 0 / 80.
    const floor1 = await expectJson<PurchaseResponse>(
      await app.recordPurchase({
        idempotency_key: "floor-overflow-o1",
        external_payment_no: "demo_floor_overflow_pay",
        external_order_no: "demo_fo_o1",
        amount_cents: 80,
        platform_discount_cents: 30,
        order_discount_cents: 90,
        items: [{ gross_order_cents: 100 }],
      }),
      201,
    );
    const floor2 = await expectJson<PurchaseResponse>(
      await app.recordPurchase({
        idempotency_key: "floor-overflow-o2",
        external_payment_no: "demo_floor_overflow_pay",
        external_order_no: "demo_fo_o2",
        items: [{ gross_order_cents: 100 }],
      }),
      201,
    );
    expect(floor2.payment.reconcile_status).toBe("reconciled");
    const floorItems = await app.db.prepare(
      `SELECT oi.id, oi.allocated_order_cents, oi.allocated_payment_cents, oi.allocated_base_cents
       FROM order_items oi JOIN orders o ON o.space_id = oi.space_id AND o.id = oi.order_id
       WHERE oi.space_id = ? AND o.payment_id = ?`,
    ).bind(app.owner.spaceId, floor1.payment.id).all<{
      id: string;
      allocated_order_cents: number;
      allocated_payment_cents: number;
      allocated_base_cents: number;
    }>();
    const floorById = new Map(floorItems.results.map((row) => [row.id, row]));
    expect(floorById.get(floor1.items[0]!.id)).toMatchObject({
      allocated_order_cents: 0,
      allocated_payment_cents: 0,
      allocated_base_cents: 0,
    });
    expect(floorById.get(floor2.items[0]!.id)).toMatchObject({
      allocated_order_cents: 80,
      allocated_payment_cents: 80,
      allocated_base_cents: 80,
    });
  });

  it("derives cross-currency allocated_order_cents per item via inverse-ratio roundHalfUp so every item can fully refund", async () => {
    const app = await setup();

    // P1-2 regression: order->payment ratio 2/3, two items with gross 2 order cents each split 2 payment cents => [1, 1].
    // Per-item inverse roundHalfUp(1 * 3, 2) = 2 for BOTH items, while payment & base totals stay conserved.
    const purchase = await expectJson<PurchaseResponse>(
      await app.recordPurchase({
        idempotency_key: "per-item-inverse-buy",
        order_currency: "JPY",
        payment_currency: "USD",
        order_to_payment_rate_num: 2,
        order_to_payment_rate_den: 3,
        amount_cents: 2,
        base_amount_cents: 14,
        items: [
          { title: "示例跨境商品甲", gross_order_cents: 2 },
          { title: "示例跨境商品乙", gross_order_cents: 2 },
        ],
      }),
      201,
    );

    expect(purchase.items.map((item) => [
      item.allocated_order_cents,
      item.allocated_payment_cents,
      item.allocated_base_cents,
    ])).toEqual([
      [2, 1, 7],
      [2, 1, 7],
    ]);

    // Second item can be refunded in full (2 JPY minor units) without hitting refund_exceeds_allocated_order.
    const refund = await expectJson<RefundResponse>(
      await app.recordRefund({
        idempotency_key: "per-item-inverse-refund-2",
        order_item_id: purchase.items[1]!.id,
        amount_cents: 2,
        base_amount_cents: 7,
      }),
      201,
    );
    expect(refund.refund).toMatchObject({
      currency: "JPY",
      amount_cents: 2,
      principal_base_cents: 7,
      base_amount_cents: 7,
      fx_gain_loss_base_cents: 0,
    });
    expect(refund.order_item.remaining_refundable_order_cents).toBe(0);
  });

  it("rejects frozen allocation adjustments that zero remaining refundable order balance while leaving unrefunded base principal", async () => {
    const app = await setup();

    // P1-3 regression: 4 order / 8 base -> refund 1 order (principal 2 base).
    const purchase = await expectJson<PurchaseResponse>(
      await app.recordPurchase({
        idempotency_key: "stranded-principal-buy",
        order_currency: "USD",
        payment_currency: "USD",
        amount_cents: 4,
        base_amount_cents: 8,
      }),
      201,
    );
    const itemId = purchase.items[0]!.id;

    await expectJson<RefundResponse>(
      await app.recordRefund({
        idempotency_key: "stranded-principal-refund-1",
        order_item_id: itemId,
        amount_cents: 1,
        base_amount_cents: 2,
      }),
      201,
    );

    // Setting only allocated_order_cents = 1 while leaving allocated_base_cents = 8 strands 6 base cents -> 400 rejected.
    await expectError(
      await app.adjustAllocation(itemId, {
        allocated_order_cents: 1,
        reason: "尝试仅将原币分摊归零而保留未退本金",
      }),
      400,
      "invalid_allocation_adjustment",
    );

    // Verify DB is completely unchanged after rejection.
    expect(
      await app.db.prepare(
        `SELECT allocated_order_cents, allocated_base_cents,
                refund_basis_anchor_order_cents, refund_basis_anchor_base_cents
         FROM order_items WHERE id = ?`,
      ).bind(itemId).first(),
    ).toEqual({
      allocated_order_cents: 4,
      allocated_base_cents: 8,
      refund_basis_anchor_order_cents: 0,
      refund_basis_anchor_base_cents: 0,
    });
    expect(
      await app.db.prepare("SELECT COUNT(*) AS count FROM allocation_adjustments WHERE order_item_id = ?")
        .bind(itemId).first<number>("count"),
    ).toBe(0);

    // Simultaneously adjusting to (order=1, base=2) zeros both remaining pools and succeeds cleanly.
    const adjusted = await expectJson<AdjustAllocationResult>(
      await app.adjustAllocation(itemId, {
        allocated_order_cents: 1,
        allocated_base_cents: 2,
        reason: "同步结清原币与本位币可退余额",
      }),
      201,
    );
    expect(adjusted.order_item).toMatchObject({
      allocated_order_cents: 1,
      allocated_base_cents: 2,
      refund_basis_anchor_order_cents: 1,
      refund_basis_anchor_base_cents: 2,
      allocation_frozen: true,
    });
    expect(
      await app.db.prepare("SELECT COUNT(*) AS count FROM allocation_adjustments WHERE order_item_id = ?")
        .bind(itemId).first<number>("count"),
    ).toBe(1);
    expect(await app.db.prepare("PRAGMA foreign_key_check").all()).toMatchObject({ results: [] });
  });
});
