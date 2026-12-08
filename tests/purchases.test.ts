import { reset } from "cloudflare:test";
import { afterEach, describe, expect, it } from "vitest";
import { isForeignKeysEnabled } from "../src/platform/d1";
import { FakeExternalOAuth } from "./helpers/fake-external-oauth";
import { createTestSeam } from "./helpers/seam";

const ORIGIN = "https://ledger.example.com";
const BOOTSTRAP = "demo-bootstrap-secret";
type Session = { cookie: string; csrf: string; userId: string; spaceId: string };

async function setup() {
  const idp = new FakeExternalOAuth();
  const seam = await createTestSeam({
    upToPrefix: "0006",
    initialTime: "2026-06-15T17:00:00+00:00",
    externalOAuth: idp,
    envOverrides: { PUBLIC_ORIGIN: ORIGIN, BOOTSTRAP_SECRET: BOOTSTRAP },
  });

  function post(path: string, data: object, session?: Session) {
    return seam.fetch(path, {
      method: "POST",
      headers: {
        "Content-Type": "application/json",
        Origin: ORIGIN,
        "Sec-Fetch-Site": "same-origin",
        ...(session ? { Cookie: session.cookie, "X-CSRF-Token": session.csrf } : {}),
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
      cookie, csrf: info.csrf_token, userId: info.user.id,
      spaceId: info.spaces.find((space) => space.kind === "personal")!.id,
    };
  }

  const owner = await login("demo-purchase-owner");
  const personal = `/api/spaces/${owner.spaceId}`;

  async function createAccount(spacePath: string, kind: "funding_account" | "payment_channel") {
    const response = await post(`${spacePath}/accounts`, {
      name: `acct_demo_${kind}`,
      account_kind: kind,
      ...(kind === "funding_account" ? { funding_subtype: "cash" } : {}),
    }, owner);
    expect(response.status, await response.clone().text()).toBe(201);
    return (await response.json<{ account: { id: string } }>()).account.id;
  }

  async function createCategory(spacePath: string) {
    const response = await post(`${spacePath}/categories`, { name: "示例消费分类", level: 1 }, owner);
    expect(response.status, await response.clone().text()).toBe(201);
    return (await response.json<{ category: { id: string } }>()).category.id;
  }

  async function household() {
    const response = await post("/api/spaces", { name: "示例家庭空间" }, owner);
    expect(response.status, await response.clone().text()).toBe(201);
    const { id } = await response.json<{ id: string }>();
    return { id, path: `/api/spaces/${id}` };
  }

  async function mcpCall(args: object) {
    const tokenResponse = await post("/api/tokens", { name: "示例凭证", scopes: ["ledger:write"] }, owner);
    expect(tokenResponse.status).toBe(201);
    const { token } = await tokenResponse.json<{ token: string }>();
    return seam.fetch("/mcp", {
      method: "POST",
      headers: {
        Authorization: `Bearer ${token}`,
        Accept: "application/json",
        "Content-Type": "application/json",
      },
      body: JSON.stringify({
        jsonrpc: "2.0",
        id: 1,
        method: "tools/call",
        params: { name: "record_purchase", arguments: args },
      }),
    });
  }

  const funding = await createAccount(personal, "funding_account");
  const category = await createCategory(personal);
  const input = {
    idempotency_key: "purchase-demo",
    merchant_name: "示例商户",
    funding_account_id: funding,
    category_id: category,
    amount_cents: 302,
  };
  return {
    ...seam, owner, personal, input, createAccount, createCategory, household, login, post, mcpCall,
    record: (fields: Record<string, unknown> = {}) => post(`${personal}/purchases`, { ...input, ...fields }, owner),
  };
}

type PurchaseResult = Awaited<ReturnType<typeof import("../src/ledger/purchases").recordPurchase>>;

async function readPurchase(response: Response, status = 201) {
  expect(response.status, await response.clone().text()).toBe(status);
  return response.json<PurchaseResult>();
}

async function expectError(response: Response, status: number, error: string) {
  expect(response.status, await response.clone().text()).toBe(status);
  expect(await response.json()).toEqual({ error });
}

async function expectPurchaseCounts(db: D1Database, count: number) {
  const counts = await db.batch<{ count: number }>([
    db.prepare("SELECT COUNT(*) AS count FROM payments"),
    db.prepare("SELECT COUNT(*) AS count FROM orders"),
    db.prepare("SELECT COUNT(*) AS count FROM order_items"),
    db.prepare("SELECT COUNT(*) AS count FROM idempotency_records WHERE scope = 'record_purchase'"),
  ]);
  expect(counts.map((response) => response.results[0]!.count)).toEqual([count, count, count, count]);
}

afterEach(async () => {
  await reset();
});

describe("T6 single purchase on real D1", () => {
  it("writes the first purchase through MCP after migrations 0001–0006 and locks the Base Currency", async () => {
    const app = await setup();
    expect(app.migrationResult?.applied).toEqual([
      "0001_t1_foundation.sql",
      "0002_t2_identity_spaces.sql",
      "0003_t3_pat.sql",
      "0004_t4_oauth21.sql",
      "0005_t5_dictionaries_transfers.sql",
      "0006_t6_purchases.sql",
    ]);
    expect(await isForeignKeysEnabled(app.db)).toBe(true);
    const response = await app.mcpCall(app.input);
    expect(response.status).toBe(200);
    const { result } = await response.json<{ result: { isError: boolean; structuredContent: PurchaseResult } }>();
    expect(result.isError, JSON.stringify(result.structuredContent)).toBe(false);
    const { space_id, payment, order, items } = result.structuredContent;
    expect(space_id).toBe(app.owner.spaceId);
    expect(payment).toMatchObject({
      payer_user_id: app.owner.userId, channel_account_id: null,
      amount_cents: 302, base_amount_cents: 302, fx_source: "same_currency",
      paid_on: "2026-06-16", paid_at: "2026-06-15T17:00:00.000Z",
    });
    expect(order).toMatchObject({ payment_id: payment.id, ordered_on: "2026-06-16" });
    expect(items).toHaveLength(1);
    expect(items[0]).toMatchObject({
      order_id: order.id, category_id: app.input.category_id, accounting_type: "daily_expense",
      quantity: 1, gross_order_cents: 302, allocated_order_cents: 302, allocated_base_cents: 302,
    });
    expect(await app.db.prepare("SELECT title, created_at, updated_at FROM order_items").first()).toEqual({
      title: app.input.merchant_name, created_at: payment.paid_at, updated_at: payment.paid_at,
    });
    expect(await app.db.prepare("PRAGMA foreign_key_check").all()).toMatchObject({ results: [] });
    const space = await app.db.prepare("SELECT base_currency, base_currency_locked FROM spaces WHERE id = ?")
      .bind(space_id).first();
    expect(space).toEqual({ base_currency: "CNY", base_currency_locked: 1 });
    await expectPurchaseCounts(app.db, 1);
  });

  it("allocates discounts and shipping by gross weight and Base Currency by paid amounts with stable ties", async () => {
    const app = await setup();
    const result = await readPurchase(await app.record({
      payment_currency: "USD", base_amount_cents: 1000, fx_rate_num: 2, fx_rate_den: 1,
      subtotal_cents: 303, order_discount_cents: 2, shipping_cents: 1,
      paid_on: "2024-02-29", ordered_on: "2024-02-28",
      items: [
        { title: "示例商品甲", gross_order_cents: 101 },
        { title: "示例商品乙", gross_order_cents: 101 },
        { title: "示例商品丙", gross_order_cents: 101 },
      ],
    }));
    expect(result.payment).toMatchObject({
      base_amount_cents: 1000, fx_source: "actual_settlement", fx_rate_num: null, paid_on: "2024-02-29",
    });
    expect(result.order).toMatchObject({
      ordered_on: "2024-02-28", allocated_payment_cents: 302, allocated_base_cents: 1000,
    });
    expect(result.items.map((item) => [
      item.allocated_discount_cents, item.allocated_shipping_cents, item.allocated_order_cents,
      item.allocated_payment_cents, item.allocated_base_cents,
    ])).toEqual([[1, 1, 101, 101, 335], [1, 0, 100, 100, 331], [0, 0, 101, 101, 334]]);
    const { results } = await app.db.prepare(
      `SELECT SUM(gross_order_cents) AS gross, SUM(allocated_discount_cents) AS discount,
              SUM(allocated_shipping_cents) AS shipping, SUM(allocated_order_cents) AS order_net,
              SUM(allocated_payment_cents) AS payment, SUM(allocated_base_cents) AS base
       FROM order_items WHERE space_id = ? AND order_id = ?`,
    ).bind(result.space_id, result.order.id).all();
    expect(results).toEqual([{ gross: 303, discount: 2, shipping: 1, order_net: 302, payment: 302, base: 1000 }]);
  });

  it("uses each Order Item's paid amount to allocate Base Currency and leaves fully discounted items at zero", async () => {
    const app = await setup();
    const input = {
      amount_cents: undefined,
      order_discount_cents: 101,
      shipping_cents: 1,
      items: [
        { gross_order_cents: 100 },
        { gross_order_cents: 100 },
        { title: "示例赠品", gross_order_cents: 1 },
      ],
    };
    const allocation = (result: PurchaseResult) => result.items.map((item) => [
      item.allocated_payment_cents, item.allocated_base_cents,
    ]);
    const sameCurrency = await readPurchase(await app.record(input));
    expect(allocation(sameCurrency)).toEqual([[51, 51], [50, 50], [0, 0]]);

    const crossCurrency = await readPurchase(await app.record({
      ...input,
      idempotency_key: "purchase-demo-cross-currency",
      payment_currency: "USD",
      base_amount_cents: 700,
    }));
    expect(allocation(crossCurrency)).toEqual([[51, 353], [50, 347], [0, 0]]);
    expect(crossCurrency.items.reduce((sum, item) => sum + item.allocated_base_cents, 0))
      .toBe(crossCurrency.payment.base_amount_cents);

    await expectError(await app.record({
      ...input,
      idempotency_key: "purchase-demo-inconsistent-settlement",
      amount_cents: 0,
      payment_currency: "USD",
      base_amount_cents: 1,
    }), 400, "invalid_fx_conversion");
  });

  it("converts JPY to USD to CNY by minor-unit ratios and rounds huge products exactly", async () => {
    const app = await setup();
    const result = await readPurchase(await app.record({
      order_currency: "JPY", payment_currency: "USD", order_to_payment_rate_num: 29,
      order_to_payment_rate_den: 40, subtotal_cents: 1000, amount_cents: undefined,
      fx_rate_num: 698, fx_rate_den: 100,
    }));
    expect(result.payment).toMatchObject({
      currency: "USD", base_currency: "CNY", amount_cents: 725, base_amount_cents: 5061, fx_source: "explicit_rate",
    });
    expect(result.order).toMatchObject({ currency: "JPY", subtotal_cents: 1000 });
    expect(result.items[0]).toMatchObject({
      allocated_order_cents: 1000, allocated_payment_cents: 725, allocated_base_cents: 5061,
    });
    expect(await app.db.prepare("SELECT fx_rate_num, fx_rate_den, fx_source FROM payments WHERE id = ?")
      .bind(result.payment.id).first()).toEqual({ fx_rate_num: 698, fx_rate_den: 100, fx_source: "manual_ratio" });

    const huge = await readPurchase(await app.record({
      idempotency_key: "purchase-bigint", amount_cents: Number.MAX_SAFE_INTEGER,
      payment_currency: "JPY", fx_rate_num: 2, fx_rate_den: 5,
    }));
    expect(huge.payment.base_amount_cents).toBe(3_602_879_701_896_396);
    await expectError(await app.record({
      idempotency_key: "purchase-overflow", amount_cents: Number.MAX_SAFE_INTEGER,
      payment_currency: "JPY", fx_rate_num: 2, fx_rate_den: 1,
    }), 400, "invalid_amount");
  });

  it("uses zero-weight fallback and marks a settlement discrepancy for review", async () => {
    const app = await setup();
    const result = await readPurchase(await app.record({
      amount_cents: 3,
      items: [{ gross_order_cents: 0 }, { gross_order_cents: 0 }],
    }));
    expect(result.payment.reconcile_status).toBe("needs_review");
    expect(result.order.reconcile_status).toBe("needs_review");
    expect(result.items.map((item) => [
      item.allocated_order_cents, item.allocated_payment_cents, item.allocated_base_cents, item.reconcile_status,
    ])).toEqual([[2, 2, 2, "needs_review"], [1, 1, 1, "needs_review"]]);
  });

  it("rejects invalid dates, non-integer amounts, wrong Account kinds, and cross-Space references", async () => {
    const app = await setup();
    const home = await app.household();
    const outsideFunding = await app.createAccount(home.path, "funding_account");
    const outsideChannel = await app.createAccount(home.path, "payment_channel");
    const outsideCategory = await app.createCategory(home.path);
    const channel = await app.createAccount(app.personal, "payment_channel");
    for (const [input, status, error] of [
      [{ paid_on: "2026-02-30" }, 400, "invalid_calendar_date"],
      [{ ordered_on: "2026-02-29" }, 400, "invalid_calendar_date"],
      [{ amount_cents: 12.5 }, 400, "invalid_amount"],
      [{ base_amount_cents: 12.5 }, 400, "invalid_amount"],
      [{ items: [{ gross_order_cents: 12.5 }] }, 400, "invalid_amount"],
      [{ funding_account_id: channel }, 400, "funding_account_required"],
      [{ channel_account_id: app.input.funding_account_id }, 400, "payment_channel_required"],
      [{ funding_account_id: outsideFunding }, 404, "account_not_found"],
      [{ channel_account_id: outsideChannel }, 404, "account_not_found"],
      [{ category_id: outsideCategory }, 404, "category_not_found"],
      [{ items: [{ gross_order_cents: 302, category_id: outsideCategory }] }, 404, "category_not_found"],
      [{ payer_user_id: "user_demo_non_member" }, 403, "payer_membership_required"],
    ] as const) {
      await expectError(await app.record(input), status, error);
    }
    await expectPurchaseCounts(app.db, 0);
  });

  it("replays simultaneous offline commands once and caches only stable business fields", async () => {
    const app = await setup();
    const input = { note: "示例私人备注", title: "示例私人商品" };
    const responses = await Promise.all([app.record(input), app.record(input)]);
    expect(responses.map((response) => response.status).sort()).toEqual([200, 201]);
    const created = await readPurchase(responses.find((response) => response.status === 201)!);
    const replayed = await readPurchase(responses.find((response) => response.status === 200)!, 200);
    expect(replayed).toEqual({ ...created, idempotent_replay: true });
    app.clock.advanceByDays(1);
    expect(await readPurchase(await app.record(input), 200)).toEqual(replayed);

    const stored = await app.db.prepare("SELECT response_json FROM idempotency_records WHERE scope = 'record_purchase'")
      .first<string>("response_json");
    expect(stored).not.toContain("note");
    expect(stored).not.toContain("私人");
    expect(stored).not.toContain(app.input.merchant_name);
    expect(await app.db.prepare("SELECT note FROM orders WHERE id = ?").bind(created.order.id).first())
      .toEqual({ note: input.note });
    await expectError(await app.record({ ...input, amount_cents: 500 }), 409, "idempotency_conflict");
    app.clock.advanceByDays(-1);
    const second = await readPurchase(await app.record({ ...input, idempotency_key: "purchase-demo-second" }));
    expect(second.payment).toMatchObject({ paid_on: created.payment.paid_on, amount_cents: created.payment.amount_cents });
    expect(second.payment.id).not.toBe(created.payment.id);
    await expectPurchaseCounts(app.db, 2);
  });

  it("reuses existing Payments in-place by external number scoped by Payment Channel and deduplicates external order numbers", async () => {
    const app = await setup();
    const input = { external_payment_no: "demo_external_01", external_order_no: "demo_order_01" };
    const first = await readPurchase(await app.record(input));
    expect((await readPurchase(await app.record(input), 200)).payment.id).toBe(first.payment.id);
    await expectError(
      await app.record({ ...input, idempotency_key: "purchase-duplicate-order" }),
      409,
      "external_order_already_recorded",
    );
    await expectPurchaseCounts(app.db, 1);

    const channel = await app.createAccount(app.personal, "payment_channel");
    const channeled = await readPurchase(await app.record({
      ...input,
      idempotency_key: "purchase-channeled",
      channel_account_id: channel,
    }));
    expect(channeled.payment.id).not.toBe(first.payment.id);

    const concurrent = await Promise.all([
      app.record({
        external_payment_no: "demo_external_02",
        external_order_no: "demo_order_a",
        idempotency_key: "external-a",
        amount_cents: 604,
        items: [{ gross_order_cents: 302 }],
      }),
      app.record({
        external_payment_no: "demo_external_02",
        external_order_no: "demo_order_b",
        idempotency_key: "external-b",
        amount_cents: 604,
        items: [{ gross_order_cents: 302 }],
      }),
    ]);
    expect(concurrent.map((response) => response.status)).toEqual([201, 201]);
    const [a, b] = await Promise.all([
      readPurchase(concurrent[0]!, 201),
      readPurchase(concurrent[1]!, 201),
    ]);
    expect(a.payment.id).toBe(b.payment.id);
    expect(a.order.id).not.toBe(b.order.id);
    expect(
      await app.db.prepare("SELECT COUNT(*) AS count FROM payments").first<number>("count"),
    ).toBe(3);
    expect(
      await app.db.prepare("SELECT COUNT(*) AS count FROM orders WHERE payment_id = ?")
        .bind(a.payment.id)
        .first<number>("count"),
    ).toBe(2);
  });

  it.each([
    ["the Space starts deleting", "UPDATE spaces SET status = 'deleting'"],
    ["the Base Currency changes", "UPDATE spaces SET base_currency = 'USD'"],
  ])("rolls back when %s after request access checks", async (_scenario, update) => {
    const app = await setup();
    await app.db.prepare(
      `CREATE TRIGGER demo_purchase_space_race AFTER INSERT ON _batch_guard
       BEGIN ${update} WHERE id = '${app.owner.spaceId}'; END`,
    ).run();
    await expectError(await app.record(), 409, "purchase_write_conflict");
    await expectPurchaseCounts(app.db, 0);
    expect(await app.db.prepare("SELECT base_currency, base_currency_locked, status FROM spaces WHERE id = ?")
      .bind(app.owner.spaceId).first())
      .toEqual({ base_currency: "CNY", base_currency_locked: 0, status: "active" });
  });

  it.each(["payer", "caller"])("rolls back when the %s loses Membership before the batch writes", async (removed) => {
    const app = await setup();
    const home = await app.household();
    const inviteResponse = await app.post(`${home.path}/invites`, {
      expires_at: new Date(app.clock.nowMs() + 3600_000).toISOString(),
      max_uses: 1,
      role: "member",
    }, app.owner);
    expect(inviteResponse.status, await inviteResponse.clone().text()).toBe(201);
    const { code } = await inviteResponse.json<{ code: string }>();
    const member = await app.login("demo-purchase-member", code);
    const funding = await app.createAccount(home.path, "funding_account");
    const category = await app.createCategory(home.path);
    const record = (key: string) => app.post(`${home.path}/purchases`, {
      ...app.input,
      idempotency_key: key,
      funding_account_id: funding,
      category_id: category,
      payer_user_id: removed === "payer" ? member.userId : app.owner.userId,
    }, removed === "caller" ? member : app.owner);

    const historical = await readPurchase(await record("purchase-before-removal"));
    await app.db.prepare(
      `CREATE TRIGGER demo_purchase_membership_race AFTER INSERT ON _batch_guard
       BEGIN DELETE FROM space_members WHERE space_id = '${home.id}' AND user_id = '${member.userId}'; END`,
    ).run();
    await expectError(await record("purchase-during-removal"), 409, "purchase_write_conflict");
    await expectPurchaseCounts(app.db, 1);
    await app.db.prepare("DROP TRIGGER demo_purchase_membership_race").run();
    await app.db.prepare("DELETE FROM space_members WHERE space_id = ? AND user_id = ?")
      .bind(home.id, member.userId).run();
    await expectError(await record("purchase-after-removal"), 403,
      removed === "payer" ? "payer_membership_required" : "space_access_required");
    if (removed === "caller") {
      await expectError(await record("purchase-before-removal"), 403, "space_access_required");
    }
    expect(await app.db.prepare("SELECT payer_user_id FROM payments WHERE id = ?")
      .bind(historical.payment.id).first()).toEqual({ payer_user_id: historical.payment.payer_user_id });
  });
});
