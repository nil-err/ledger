import { reset } from "cloudflare:test";
import { afterEach, expect, it } from "vitest";
import { completeIncomeAccount, recordIncome } from "../src/ledger/incomes";
import { recordRefund } from "../src/ledger/refunds";
import { resolveReviewItem } from "../src/ledger/review-queue";
import { batchGuardStatement } from "../src/platform/d1";
import { FakeExternalOAuth } from "./helpers/fake-external-oauth";
import { createTestSeam } from "./helpers/seam";

const ORIGIN = "https://ledger.example.com";
const SECRET = "demo-bootstrap-secret";

async function json<T>(response: Response, status: number): Promise<T> {
  const data = await response.json<T>();
  expect(response.status, JSON.stringify(data)).toBe(status);
  return data;
}

async function setup() {
  const idp = new FakeExternalOAuth();
  const seam = await createTestSeam({ externalOAuth: idp,
    envOverrides: { PUBLIC_ORIGIN: ORIGIN, BOOTSTRAP_SECRET: SECRET } });
  const writeHeaders = { "Content-Type": "application/json", Origin: ORIGIN, "Sec-Fetch-Site": "same-origin" };
  const start = await seam.fetch("/api/auth/bootstrap", {
    method: "POST", headers: writeHeaders, body: JSON.stringify({ provider: "github", secret: SECRET }),
  });
  const { authorization_url } = await json<{ authorization_url: string }>(start, 200);
  const callback = await seam.fetch(idp.authorize(authorization_url, "demo-m1-owner").toString(), {
    headers: { Cookie: start.headers.getSetCookie()[0]!.split(";")[0]! },
  });
  expect(callback.status).toBe(303);
  const cookie = callback.headers.getSetCookie().find((value) => value.includes("ledger_session="))!.split(";")[0]!;
  const me = await json<{ csrf_token: string }>(
    await seam.fetch("/api/web/me", { headers: { Cookie: cookie } }), 200,
  );
  const owner = (await seam.db.prepare("SELECT id, default_space_id FROM users").first<{ id: string; default_space_id: string }>())!;
  const spaceId = owner.default_space_id;
  const prefix = `/api/spaces/${spaceId}`;
  const headers = { ...writeHeaders, Cookie: cookie, "X-CSRF-Token": me.csrf_token };
  const req = (method: string, path: string, body?: unknown, extra: Record<string, string> = {}) =>
    seam.fetch(`${prefix}${path}`, { method, headers: { ...headers, ...extra },
      ...(body === undefined ? {} : { body: JSON.stringify(body) }) });
  async function pat(scopes: string[]) {
    return (await json<{ token: string }>(await seam.fetch("/api/tokens", { method: "POST", headers,
      body: JSON.stringify({ name: "示例 MCP 凭证", scopes }) }), 201)).token;
  }
  const token = await pat(["ledger:read", "ledger:write"]);
  async function call<T>(name: string, input: object, credential = token, expectedError?: string): Promise<T> {
    const response = await seam.fetch("/mcp", { method: "POST",
      headers: { ...writeHeaders, Accept: "application/json", Authorization: `Bearer ${credential}` },
      body: JSON.stringify({ jsonrpc: "2.0", id: 1, method: "tools/call", params: { name, arguments: input } }),
    });
    const { result } = await json<{ result: { structuredContent: T; isError: boolean } }>(response, 200);
    if (expectedError) {
      expect(result).toMatchObject({ isError: true, structuredContent: { error: expectedError } });
    } else {
      expect(result.isError, JSON.stringify(result.structuredContent)).toBe(false);
    }
    return result.structuredContent;
  }
  const categoryId = (await seam.db.prepare("SELECT id FROM categories WHERE direction = 'expense' AND level = 2 LIMIT 1").first<string>("id"))!;
  const incomeCategoryId = (await seam.db.prepare("SELECT id FROM categories WHERE direction = 'income' AND level = 2 LIMIT 1").first<string>("id"))!;
  async function account(name: string, subtype = "cash") {
    return (await json<{ account: { id: string } }>(await req("POST", "/accounts",
      { name, account_kind: "funding_account", funding_subtype: subtype }), 201)).account.id;
  }
  return { ...seam, owner, spaceId, categoryId, incomeCategoryId, req, pat, call, account };
}

type Identified = { id: string; version: number };
type Purchase = { payment: Identified; items: Identified[] };
type Refund = { refund: Identified };
type Income = { income: Identified };

afterEach(async () => { await reset(); });

it("upserts archived 0010 Categories in each direction without changing their IDs", async () => {
  const app = await setup();
  const name = "示例归档分类";
  for (const direction of ["expense", "income"]) {
    const { category } = await json<{ category: { id: string } }>(
      await app.req("POST", "/categories", { name, direction, sort_order: 1 }), 201,
    );
    expect(await json(await app.req("PATCH", `/categories/${category.id}`, { is_archived: true }), 200))
      .toMatchObject({ category: { is_archived: true } });
    app.clock.advanceByMinutes(1);
    expect(await app.call("manage_ledger_dictionaries", {
      action: "create_category", name, direction, upsert: true, sort_order: 42,
    })).toMatchObject({
      category: { id: category.id, direction, sort_order: 42, is_archived: false, updated_at: app.clock.nowIso() },
    });
  }
});

it("excludes draft refunds from the Payment and Reimbursement review queue amounts", async () => {
  const app = await setup();
  const funding = await app.account("示例资金账户");
  const purchase = await app.call<Purchase>("record_purchase", {
    idempotency_key: "review-purchase", merchant_name: "示例商户", category_id: app.categoryId,
    funding_account_id: funding, accounting_type: "reimbursable_advance", amount_cents: 100,
  });
  const itemId = purchase.items[0]!.id;
  const { reimbursement } = await app.call<{ reimbursement: Identified }>("manage_reimbursement", {
    action: "create", title: "示例报销", items: [{ order_item_id: itemId, claimed_base_cents: 80 }],
  });
  await app.call("manage_reimbursement", { action: "submit", reimbursement_id: reimbursement.id });
  await app.call("manage_reimbursement", {
    action: "record_payout", idempotency_key: "review-payout", reimbursement_id: reimbursement.id,
    order_item_id: itemId, cash_payout_base_cents: 80,
  });
  await app.call("record_refund", { idempotency_key: "review-live-refund", order_item_id: itemId, amount_cents: 40 });
  const now = app.clock.nowIso();
  await app.db.batch([
    app.db.prepare(`INSERT INTO import_batches (id, space_id, created_by_user_id, source_platform, filename, status, created_at)
      VALUES ('demo-review-batch', ?, ?, 'demo_csv', 'demo.csv', 'draft', ?)`).bind(app.spaceId, app.owner.id, now),
    app.db.prepare(`INSERT INTO refunds (id, space_id, order_item_id, currency, amount_cents, principal_base_cents,
      base_amount_cents, fx_source, refunded_on, reconcile_status, import_batch_id, idempotency_key,
      created_by_user_id, created_at, updated_at)
      VALUES ('demo-draft-refund', ?, ?, 'CNY', 30, 30, 30, 'same_currency', '2026-06-16', 'draft_import',
        'demo-review-batch', 'review-draft-refund', ?, ?, ?)`).bind(app.spaceId, itemId, app.owner.id, now, now),
    app.db.prepare("UPDATE payments SET reconcile_status = 'needs_review' WHERE id = ?").bind(purchase.payment.id),
  ]);
  const queue = await json(await app.req("GET", "/review-queue"), 200);
  expect(queue).toMatchObject({
    payments: [{ payment_id: purchase.payment.id, items: [{
      order_item_id: itemId, refunded_order_cents: 40, refunded_principal_base_cents: 40,
    }] }],
    reimbursements: [{ reimbursement_id: reimbursement.id, items: [{
      order_item_id: itemId, refunded_principal_base_cents: 40, post_refund_base_cents: 60, max_claimable_base_cents: 60,
    }] }],
  });
});

it("rejects draft references at every purchase layer and rejects archived receipt accounts and Categories", async () => {
  const app = await setup();
  const funding = await app.account("示例入账账户");
  const { account: channel } = await json<{ account: Identified }>(await app.req("POST", "/accounts", {
    name: "示例支付渠道", account_kind: "payment_channel",
  }), 201);
  const purchase = await app.call<Purchase & { order: Identified }>("record_purchase", {
    idempotency_key: "receipt-purchase", merchant_name: "示例商户", category_id: app.categoryId,
    funding_account_id: funding, amount_cents: 100,
  });
  const itemId = purchase.items[0]!.id;
  const receipt = { category_id: app.incomeCategoryId, counterparty_name: "示例对方", title: "示例收入", amount_cents: 25 };
  const pending = await json<Income>(await app.req("POST", "/incomes", {
    ...receipt, income_type: "real_income", idempotency_key: "review-pending-income",
  }), 201);
  const recovery = await json<Income>(await app.req("POST", "/incomes", {
    ...receipt, income_type: "shared_recovery", idempotency_key: "review-pending-recovery", linked_order_item_id: itemId,
  }), 201);
  for (const [table, id] of [["order_items", itemId], ["orders", purchase.order.id], ["payments", purchase.payment.id]] as const) {
    await app.db.prepare(`UPDATE ${table} SET reconcile_status = 'draft_import' WHERE id = ?`).bind(id).run();
    expect(await json(await app.req("POST", "/incomes", { ...receipt, income_type: "shared_recovery",
      idempotency_key: `draft-income-${table}`, linked_order_item_id: itemId, destination_account_id: funding,
    }), 400)).toMatchObject({ error: "invalid_order_item_id" });
    expect(await json(await app.req("POST", "/refunds", { idempotency_key: `draft-refund-${table}`,
      candidate_order_item_id: itemId, amount_cents: 25,
    }), 400)).toMatchObject({ error: "invalid_order_item_id" });
    expect(await json(await app.req("POST", "/review-queue/resolve", { action: "complete_income_account",
      income_id: recovery.income.id, destination_account_id: funding,
    }), 400)).toMatchObject({ error: "invalid_order_item_id" });
    await app.db.prepare(`UPDATE ${table} SET reconcile_status = 'reconciled' WHERE id = ?`).bind(id).run();
  }
  const complete = { action: "complete_income_account", income_id: pending.income.id, destination_account_id: funding };
  await json(await app.req("PATCH", `/accounts/${funding}`, { is_archived: true }), 200);
  for (const [path, input] of [
    ["/incomes", { ...receipt, income_type: "real_income", idempotency_key: "inactive-funding-income", destination_account_id: funding }],
    ["/refunds", { amount_cents: 25, idempotency_key: "inactive-funding-refund", destination_account_id: funding }],
    ["/review-queue/resolve", complete],
  ] as const) {
    expect(await json(await app.req("POST", path, input), 400)).toMatchObject({ error: "invalid_funding_account_id" });
  }
  await json(await app.req("PATCH", `/accounts/${funding}`, { is_archived: false }), 200);
  await json(await app.req("PATCH", `/accounts/${channel.id}`, { is_archived: true }), 200);
  expect(await json(await app.req("POST", "/refunds", { amount_cents: 25, idempotency_key: "inactive-channel-refund",
    channel_account_id: channel.id }), 400)).toMatchObject({ error: "invalid_channel_account_id" });
  await json(await app.req("PATCH", `/categories/${app.incomeCategoryId}`, { is_archived: true }), 200);
  expect(await json(await app.req("POST", "/incomes", { ...receipt, income_type: "real_income",
    idempotency_key: "inactive-category-income", destination_account_id: funding }), 400)).toMatchObject({ error: "invalid_category_id" });
  expect(await json(await app.req("POST", "/review-queue/resolve", complete), 400))
    .toMatchObject({ error: "invalid_category_id" });
  expect(await app.db.prepare("SELECT reconcile_status, version FROM incomes WHERE id = ?").bind(pending.income.id).first())
    .toEqual({ reconcile_status: "needs_review", version: 1 });
});

it("rolls back Income and candidate Refund writes when references change after validation", async () => {
  const app = await setup();
  const funding = await app.account("示例入账账户");
  const purchase = await app.call<Purchase & { order: Identified }>("record_purchase", {
    idempotency_key: "race-reference-purchase", merchant_name: "示例商户", category_id: app.categoryId,
    funding_account_id: funding, amount_cents: 100,
  });
  const receipt = { space_id: app.spaceId, category_id: app.incomeCategoryId, counterparty_name: "示例对方",
    title: "示例收入", amount_cents: 25, income_type: "real_income" };
  const pending = await json<Income>(await app.req("POST", "/incomes",
    { ...receipt, idempotency_key: "race-pending-income" }), 201);
  function actorWithConcurrentWrite(statement: D1PreparedStatement) {
    let intervened = false;
    const db = new Proxy(app.db, {
      get(target, key) {
        if (key === "batch") return async (statements: D1PreparedStatement[]) => {
          if (!intervened) {
            intervened = true;
            await statement.run();
          }
          return target.batch(statements);
        };
        const value = Reflect.get(target, key);
        return typeof value === "function" ? value.bind(target) : value;
      },
    });
    return { db, clock: app.clock, userId: app.owner.id, credentialNamespace: "web" as const,
      credentialGuard: () => batchGuardStatement(db, "1") };
  }

  const categoryActor = actorWithConcurrentWrite(
    app.db.prepare("UPDATE categories SET is_archived = 1 WHERE id = ?").bind(app.incomeCategoryId),
  );
  await expect(recordIncome(categoryActor, { ...receipt, idempotency_key: "race-write-income", destination_account_id: funding }))
    .rejects.toMatchObject({ status: 409 });
  await app.db.prepare("UPDATE categories SET is_archived = 0 WHERE id = ?").bind(app.incomeCategoryId).run();

  const fundingActor = actorWithConcurrentWrite(app.db.prepare("UPDATE accounts SET is_archived = 1 WHERE id = ?").bind(funding));
  await expect(completeIncomeAccount(fundingActor, app.spaceId, { income_id: pending.income.id, destination_account_id: funding }))
    .rejects.toMatchObject({ status: 400, code: "invalid_funding_account_id" });
  expect(await app.db.prepare("SELECT reconcile_status, version FROM incomes WHERE id = ?").bind(pending.income.id).first())
    .toEqual({ reconcile_status: "needs_review", version: 1 });

  const refundActor = actorWithConcurrentWrite(
    app.db.prepare("UPDATE orders SET reconcile_status = 'draft_import' WHERE id = ?").bind(purchase.order.id),
  );
  await expect(recordRefund(refundActor, { space_id: app.spaceId, idempotency_key: "race-write-refund",
    candidate_order_item_id: purchase.items[0]!.id, amount_cents: 25 }))
    .rejects.toMatchObject({ status: 400, code: "invalid_order_item_id" });
  expect(await app.db.prepare("SELECT COUNT(*) AS count FROM idempotency_records WHERE idempotency_key IN ('race-write-income', 'race-write-refund')")
    .first("count")).toBe(0);
  expect(await app.db.prepare("SELECT COUNT(*) AS count FROM refunds").first("count")).toBe(0);
});

it("uses the same expense-only filters for the balance summary and the Income ledger", async () => {
  const app = await setup();
  const funding = await app.account("示例资金账户");
  await app.call("record_purchase", { idempotency_key: "filtered-purchase", merchant_name: "示例商户",
    category_id: app.categoryId, funding_account_id: funding, settlement_role: "family_card",
    detail_status: "summary_only", accounting_type: "asset_purchase", amount_cents: 30 });
  await json(await app.req("POST", "/incomes", {
    category_id: app.incomeCategoryId, idempotency_key: "filtered-income", income_type: "real_income",
    counterparty_name: "示例对方", title: "示例收入", amount_cents: 100, destination_account_id: funding,
  }), 201);
  expect(await json(await app.req("GET", "/summary"), 200))
    .toMatchObject({ total_income_base_cents: 100, total_net_expense_base_cents: 30, net_balance_base_cents: 70 });
  for (const filter of ["settlement_role=family_card", "accounting_type=asset_purchase", "detail_status=summary_only"]) {
    expect(await json(await app.req("GET", `/summary?${filter}`), 200))
      .toMatchObject({ total_income_base_cents: 0, total_net_expense_base_cents: 30, net_balance_base_cents: -30 });
    expect(await json(await app.req("GET", `/ledger?record_type=incomes&${filter}`), 200))
      .toMatchObject({ total_count: 0, incomes: [] });
  }
});

it("initializes directional categories, guards Beneficiary references and keeps investment principal outside income and expense", async () => {
  const app = await setup();
  const incomeCategories = await json<{ categories: { name: string; level: number }[] }>(
    await app.req("GET", "/categories?direction=income"), 200);
  expect(incomeCategories.categories).toEqual(expect.arrayContaining([
    expect.objectContaining({ name: "工资薪酬", level: 1 }),
    expect.objectContaining({ name: "工资", level: 2 }),
  ]));
  const seeded = await json<{ seeded_count: number }>(await app.req("POST", "/categories/seed-defaults"), 200);
  expect(seeded.seeded_count).toBe(0);
  const { category: expense } = await json<{ category: Identified }>(await app.req("POST", "/categories",
    { name: "示例同名分类" }), 201);
  const { category: income } = await json<{ category: Identified }>(await app.req("POST", "/categories?direction=income",
    { name: "示例同名分类" }), 201);
  await json(await app.req("POST", "/categories", { name: "示例跨方向", direction: "income", parent_id: expense.id }), 400);
  await json(await app.req("PATCH", `/categories/${income.id}?direction=expense`, { name: "示例修改" }), 400);
  expect((await app.req("DELETE", `/categories/${income.id}?direction=income`)).status).toBe(204);

  const { beneficiary } = await app.call<{ beneficiary: Identified }>("manage_ledger_dictionaries", {
    action: "create_beneficiary", name: "示例消费人", linked_user_id: app.owner.id, default_category_id: app.categoryId,
  });
  await json(await app.req("POST", "/beneficiaries", { name: "重复成员", linked_user_id: app.owner.id }), 409);
  await json(await app.req("POST", "/beneficiaries", { name: "其他消费人", default_category_id: app.incomeCategoryId }), 400);
  await app.call("manage_ledger_dictionaries", { action: "archive_beneficiary", beneficiary_id: beneficiary.id });
  expect(await json(await app.req("GET", "/beneficiaries?include_archived=false"), 200)).toEqual({ beneficiaries: [] });
  await app.call("manage_ledger_dictionaries", { action: "unarchive_beneficiary", beneficiary_id: beneficiary.id });
  const listed = await app.call("manage_ledger_dictionaries", { action: "list" });
  expect(listed).toMatchObject({ beneficiaries: [{ id: beneficiary.id, is_archived: false }],
    categories: expect.arrayContaining([expect.objectContaining({ direction: "income" })]) });
  await json(await app.req("PATCH", `/beneficiaries/${beneficiary.id}`, { name: "已修改的消费人" }), 200);

  const cash = await app.account("示例现金");
  const investment = await app.account("示例理财", "investment");
  await json(await app.req("POST", "/accounts",
    { name: "错误账单日", account_kind: "funding_account", funding_subtype: "investment", billing_day: 1 }), 400);
  for (const [type, from, to] of [["investment_purchase", cash, investment], ["investment_redeem", investment, cash]]) {
    await app.call("record_transfer", { action: "record", idempotency_key: type, from_account_id: from,
      to_account_id: to, transfer_type: type, amount_cents: 500 });
  }
  await app.call("record_purchase", { idempotency_key: "used-beneficiary", merchant_name: "示例商户", category_id: app.categoryId,
    beneficiary_id: beneficiary.id, funding_account_id: cash, amount_cents: 20 });
  await json(await app.req("DELETE", `/beneficiaries/${beneficiary.id}`), 409);
  const { beneficiary: unused } = await json<{ beneficiary: Identified }>(
    await app.req("POST", "/beneficiaries", { name: "未引用消费人" }), 201);
  expect((await app.req("DELETE", `/beneficiaries/${unused.id}`)).status).toBe(204);
  expect(await json(await app.req("GET", "/summary"), 200))
    .toMatchObject({ total_income_base_cents: 0, total_net_expense_base_cents: 20, net_balance_base_cents: -20 });
});

it("records all four Income types, preserves shared-recovery Order Items, handles idempotency and completes missing accounts", async () => {
  const app = await setup();
  const destination = await app.account("示例入账账户");
  const base = { category_id: app.incomeCategoryId, counterparty_name: "示例对方", title: "示例收入", amount_cents: 200 };
  const pending = await json<Income>(await app.req("POST", "/incomes",
    { ...base, income_type: "real_income", note: "示例备注", reconcile_note: "示例核对备注" },
    { "Idempotency-Key": "wage" }), 201);
  expect(pending).toMatchObject({ income: { reconcile_status: "needs_review", received_on: "2026-06-16" } });
  expect(await app.db.prepare("SELECT base_currency_locked FROM spaces WHERE id = ?").bind(app.spaceId)
    .first("base_currency_locked")).toBe(1);
  const cached = await app.db.prepare("SELECT response_json FROM idempotency_records WHERE scope = 'record_income'").first<string>("response_json");
  expect(JSON.parse(cached!).income).not.toHaveProperty("note");
  expect(JSON.parse(cached!).income).not.toHaveProperty("reconcile_note");
  expect(await json(await app.req("POST", "/incomes", { ...base, income_type: "real_income",
    note: "示例备注", reconcile_note: "示例核对备注" }, { "Idempotency-Key": "wage" }), 200))
    .toMatchObject({ idempotent_replay: true, income: { id: pending.income.id } });
  await json(await app.req("POST", "/incomes", { ...base, income_type: "real_income", amount_cents: 201 },
    { "Idempotency-Key": "wage" }), 409);

  const spend = await app.call<Purchase>("record_purchase", { idempotency_key: "shared-purchase", merchant_name: "示例商户",
    category_id: app.categoryId, funding_account_id: destination, amount_cents: 50 });
  const itemId = spend.items[0]!.id;
  const original = await app.db.prepare("SELECT * FROM order_items WHERE id = ?").bind(itemId).first();
  await app.call("record_income", { action: "record", ...base, income_type: "investment_income", idempotency_key: "yield",
    destination_account_id: destination, amount_cents: 10, currency: "USD", fx_rate_num: 7, fx_rate_den: 1 });
  await app.call("record_income", { action: "record", ...base, income_type: "shared_recovery", idempotency_key: "recovery",
    linked_order_item_id: itemId, destination_account_id: destination, amount_cents: 25 });
  await app.call("record_income", { action: "record", ...base, income_type: "asset_sale_proceeds", idempotency_key: "sale",
    destination_account_id: destination, amount_cents: 90 });
  expect(await app.db.prepare("SELECT * FROM order_items WHERE id = ?").bind(itemId).first()).toEqual(original);
  expect(await app.db.prepare("SELECT COUNT(*) AS count FROM reimbursements").first("count")).toBe(0);

  const readOnly = await app.pat(["ledger:read"]);
  expect(await app.call("record_income", { action: "list", from_on: "2026-06-16", limit: 1 }, readOnly))
    .toMatchObject({ incomes: [{ id: expect.any(String) }], has_more: true });
  expect(await app.call("resolve_review_item", { action: "list", type: "incomes" }, readOnly))
    .toMatchObject({ incomes: [{ id: pending.income.id, version: 1 }] });
  expect(await json(await app.req("GET", "/summary?date_from=2026-06-16&exclude_needs_review=true"), 200))
    .toMatchObject({ total_income_base_cents: 185, operating_income_base_cents: 70, income_needs_review_count: 1,
      income_needs_review_base_cents: 200, net_balance_base_cents: 135 });
  expect(await app.call("resolve_review_item", { action: "complete_income_account", income_id: pending.income.id,
    destination_account_id: destination, expected_version: 1 }))
    .toMatchObject({ income: { id: pending.income.id, reconcile_status: "reconciled", version: 2 } });
  expect(await json(await app.req("GET", "/summary"), 200))
    .toMatchObject({ total_income_base_cents: 385, real_income_base_cents: 200, investment_income_base_cents: 70,
      shared_recovery_base_cents: 25, asset_sale_proceeds_base_cents: 90, operating_income_base_cents: 270,
      net_balance_base_cents: 335, income_by_category: [{ children: [{ income_base_cents: 385 }] }] });
  expect(await json(await app.req("GET", `/ledger?record_type=incomes&funding_account_id=${destination}`), 200))
    .toMatchObject({ total_count: 4, incomes: expect.arrayContaining([expect.objectContaining({ id: pending.income.id })]) });
});

it("conserves multiple own-funds legs, supports fully covered purchases and completes missing funding", async () => {
  const app = await setup();
  const first = await app.account("示例资金一");
  const second = await app.account("示例资金二");
  const { beneficiary: payer } = await json<{ beneficiary: Identified }>(
    await app.req("POST", "/beneficiaries", { name: "示例家人", default_category_id: app.categoryId }), 201);
  const { beneficiary: override } = await json<{ beneficiary: Identified }>(
    await app.req("POST", "/beneficiaries", { name: "示例覆写消费人" }), 201);
  const legs = [
    { leg_type: "funding_account", funding_account_id: first, amount_cents: 2 },
    { leg_type: "funding_account", funding_account_id: second, amount_cents: 3 },
    { leg_type: "channel_promo", amount_cents: 2 },
    { leg_type: "bank_promo", amount_cents: 1 },
  ];
  const base = { merchant_name: "示例商户", category_id: app.categoryId };
  const purchase = await app.call<Purchase>("record_purchase", {
    ...base, idempotency_key: "mixed", external_payment_no: "demo-payment",
    payment_legs: legs, beneficiary_id: payer.id, settlement_role: "family_card", detail_status: "summary_only", promo_unsplit: true,
    items: [{ gross_order_cents: 4 }, { gross_order_cents: 4, beneficiary_id: override.id }],
  });
  expect(purchase).toMatchObject({ payment: { funding_account_id: null, platform_discount_cents: 3, amount_cents: 5,
    reconcile_status: "reconciled", promo_unsplit: true, detail_status: "summary_only" },
    items: [{ beneficiary_id: payer.id }, { beneficiary_id: override.id }] });

  const query = await json(await app.req("GET", `/ledger?funding_account_id=${second}&beneficiary_id=${override.id}&settlement_role=family_card&detail_status=summary_only`), 200);
  expect(query).toMatchObject({ total_count: 1, items: [{ beneficiary_id: override.id, payment_legs: legs.map((leg) => expect.objectContaining(leg)) }] });
  const a = await json<{ total_net_expense_base_cents: number }>(await app.req("GET", `/summary?funding_account_id=${first}`), 200);
  const b = await json<{ total_net_expense_base_cents: number }>(await app.req("GET", `/summary?funding_account_id=${second}`), 200);
  expect([a.total_net_expense_base_cents, b.total_net_expense_base_cents]).toEqual([2, 3]);
  expect(await json(await app.req("GET", "/summary?settlement_role=family_card"), 200))
    .toMatchObject({ by_settlement_role: [{ settlement_role: "family_card", net_base_cents: 5 }],
      by_beneficiary: expect.arrayContaining([expect.objectContaining({ beneficiary_id: override.id })]) });
  expect(await json(await app.req("POST", "/purchases", { ...base, idempotency_key: "double-discount", payment_legs: legs,
    platform_discount_cents: 6, subtotal_cents: 8 }), 400)).toMatchObject({ error: "payment_leg_discount_or_account_mismatch" });

  for (const type of ["channel_promo", "prepaid_benefit", "third_party_covered"]) {
    const covered = await app.call("record_purchase", { ...base, idempotency_key: type, amount_cents: 0,
      items: [{ gross_order_cents: 60 }], payment_legs: [{ leg_type: type, amount_cents: 60 }] });
    expect(covered).toMatchObject({ payment: { funding_account_id: null, base_amount_cents: 0, reconcile_status: "reconciled" } });
  }
  const append = await app.call("record_purchase", {
    ...base, idempotency_key: "append-mixed", external_payment_no: "demo-payment", payment_legs: legs, subtotal_cents: 1,
  });
  expect(append).toMatchObject({ combined_payment: true, payment: { id: purchase.payment.id,
    funding_account_id: null, amount_cents: 5, version: 2 } });
  expect(await app.db.prepare("SELECT COUNT(*) AS count FROM payment_legs WHERE payment_id = ?")
    .bind(purchase.payment.id).first("count")).toBe(4);
  await json(await app.req("POST", "/purchases", { ...base, idempotency_key: "bad-append", external_payment_no: "demo-payment",
    settlement_role: "self", subtotal_cents: 1 }), 409);

  const legacy = await app.call("record_purchase", { ...base, idempotency_key: "single", funding_account_id: first, amount_cents: 5 });
  expect(legacy).toMatchObject({ payment: { funding_account_id: first, payment_legs: [{ leg_type: "funding_account", amount_cents: 5 }] } });
  const pending = await app.call<Purchase>("record_purchase", { ...base, idempotency_key: "pending", amount_cents: 80 });
  expect(pending).toMatchObject({ payment: { funding_account_id: null, reconcile_status: "needs_review" } });
  expect(await app.call("resolve_review_item", { action: "list", type: "payments" })).toMatchObject({
    payments: expect.arrayContaining([{ payment_id: pending.payment.id, reasons: ["missing_funding_account"], can_confirm_reconciled: false }].map((payment) => expect.objectContaining(payment))),
  });
  await json(await app.req("POST", "/review-queue/resolve", { action: "confirm_payment_reconciled", payment_id: pending.payment.id,
    reason: "示例核对" }), 409);
  expect(await json(await app.req("POST", "/review-queue/resolve", { action: "complete_payment_funding",
    payment_id: pending.payment.id, funding_account_id: first, expected_payment_version: 1 }), 200))
    .toMatchObject({ payment: { id: pending.payment.id, funding_account_id: first, version: 2, reconcile_status: "reconciled" } });

  const pendingWithDiscount = await app.call<Purchase>("record_purchase", {
    ...base, idempotency_key: "pending-with-discount", amount_cents: 80, platform_discount_cents: 10,
  });
  const discount = {
    leg_type: "channel_promo", amount_cents: 10, base_amount_cents: 10,
    funding_account_id: null, label: null,
  };
  const queue = await json<{ payments: Array<{ payment_id: string; version: number; payment_legs: object[] }> }>(
    await app.req("GET", "/review-queue?type=payments"), 200,
  );
  const queued = queue.payments.find((payment) => payment.payment_id === pendingWithDiscount.payment.id)!;
  expect(queued.payment_legs).toEqual([discount]);
  expect(await json(await app.req("POST", "/review-queue/resolve", {
    action: "complete_payment_funding",
    payment_id: queued.payment_id,
    expected_payment_version: queued.version,
    payment_legs: [
      { leg_type: "funding_account", funding_account_id: first, amount_cents: 30 },
      { leg_type: "funding_account", funding_account_id: second, amount_cents: 50 },
      ...queued.payment_legs,
    ],
  }), 200)).toMatchObject({
    payment: { funding_account_id: null, reconcile_status: "reconciled",
      payment_legs: [expect.objectContaining({ amount_cents: 30 }),
        expect.objectContaining({ amount_cents: 50 }), discount] },
  });
});

it("reviews and links orphan Refunds in one cross-aggregate batch, preserving LIFO payout impact and idempotent replay", async () => {
  const app = await setup();
  const cash = await app.account("示例资金");
  const purchase = await app.call<Purchase>("record_purchase", { idempotency_key: "foreign", merchant_name: "示例外币商户",
    category_id: app.categoryId, accounting_type: "reimbursable_advance", funding_account_id: cash,
    payment_currency: "USD", amount_cents: 100, base_amount_cents: 200, paid_on: "2026-01-12" });
  const itemId = purchase.items[0]!.id;
  const claims: string[] = [];
  for (const [index, amount] of [100, 80].entries()) {
    const { reimbursement } = await app.call<{ reimbursement: Identified }>("manage_reimbursement",
      { action: "create", title: `示例报销 ${index}`, items: [{ order_item_id: itemId, claimed_base_cents: amount }] });
    claims.push(reimbursement.id);
    await app.call("manage_reimbursement", { action: "submit", reimbursement_id: reimbursement.id });
    await app.call("manage_reimbursement", { action: "record_payout", reimbursement_id: reimbursement.id,
      idempotency_key: `payout-${index}`, order_item_id: itemId, cash_payout_base_cents: amount,
      paid_at: `2026-01-${14 + index}T00:00:00Z` });
  }
  const candidate = await app.call<Refund>("record_refund", { idempotency_key: "orphan-fx", candidate_order_item_id: itemId,
    currency: "USD", amount_cents: 40, base_amount_cents: 90, refunded_on: "2026-06-17", external_refund_no: "demo-orphan-fx" });
  const orphan = await app.call<Refund>("record_refund", { idempotency_key: "other-orphan", amount_cents: 4, refunded_on: "2026-06-17" });
  await json(await app.req("POST", "/refunds", { idempotency_key: "duplicate-orphan", amount_cents: 4,
    external_refund_no: "demo-orphan-fx" }), 409);
  const orphanList = await app.call("query_ledger", { record_type: "orphan_refunds", date_from: "2026-06-17" });
  expect(orphanList).toMatchObject({ total_count: 2, orphan_refunds: expect.arrayContaining([
    expect.objectContaining({ id: candidate.refund.id, match_status: "candidate", candidate_title: expect.any(String) }),
    expect.objectContaining({ id: orphan.refund.id, match_status: "unmatched" }),
  ]) });
  expect(await app.call("resolve_review_item", { action: "list", type: "refunds" }))
    .toMatchObject({ counts: { refunds: 2 } });
  await app.call("resolve_review_item", { action: "reject_refund_candidate", refund_id: candidate.refund.id });
  await app.call("resolve_review_item", { action: "confirm_orphan_refund", refund_id: candidate.refund.id, expected_version: 2 });
  expect(await json(await app.req("GET", "/summary?date_from=2026-06-17"), 200)).toMatchObject({
    unmatched_refunds_base_cents: 94, item_level_net_expense_base_cents: 0,
    total_net_expense_base_cents: -94, net_balance_base_cents: 94,
  });
  expect(await json(await app.req("GET", "/summary?date_from=2026-06-17&exclude_needs_review=true"), 200))
    .toMatchObject({ unmatched_refunds_base_cents: 90 });

  const link = { action: "link_orphan_refund", refund_id: candidate.refund.id, order_item_id: itemId,
    idempotency_key: "demo-link", expected_version: 3 };
  await json(await app.req("POST", "/review-queue/resolve", { ...link, expected_version: 2 }), 409);
  const response = await app.call("resolve_review_item", link);
  expect(response).toMatchObject({ refund: { id: candidate.refund.id, match_status: "matched", order_item_id: itemId,
    principal_base_cents: 80, fx_gain_loss_base_cents: 10, version: 4 },
    order_item: { allocation_frozen: true }, idempotent_replay: false });
  expect(await app.call("resolve_review_item", link)).toMatchObject({ refund: { version: 4 }, idempotent_replay: true });
  expect((await app.db.prepare("SELECT id, over_reimbursed_base_cents FROM reimbursements ORDER BY title").all()).results)
    .toEqual([{ id: claims[0], over_reimbursed_base_cents: 0 }, { id: claims[1], over_reimbursed_base_cents: 60 }]);
  expect(await json(await app.req("GET", "/summary?date_from=2026-06-17"), 200))
    .toMatchObject({ unmatched_refunds_base_cents: 4, total_net_expense_base_cents: -4, fx_gain_loss_base_cents: 10 });
  expect(await json(await app.req("GET", `/summary?date_from=2026-06-17&category_id=${app.categoryId}`), 200))
    .toMatchObject({ unmatched_refunds_base_cents: 0 });
});

it("retries orphan links on concurrent Payment versions and rolls back after three conflicts", async () => {
  const app = await setup();
  const funding = await app.account("示例重试账户");
  const purchase = await app.call<Purchase>("record_purchase", { idempotency_key: "retry-purchase", merchant_name: "示例商户",
    category_id: app.categoryId, funding_account_id: funding, amount_cents: 100 });
  const orderItemId = purchase.items[0]!.id;
  const makeCandidate = (key: string) => app.call<Refund>("record_refund", {
    idempotency_key: key, candidate_order_item_id: orderItemId, amount_cents: 20,
  });
  async function execute(refundId: string, conflictCount: number) {
    let attempts = 0;
    const db = new Proxy(app.db, {
      get(target, key) {
        if (key === "batch") {
          return async (statements: D1PreparedStatement[]) => {
            if (++attempts <= conflictCount) {
              await target.prepare("UPDATE payments SET version = version + 1 WHERE id = ?").bind(purchase.payment.id).run();
            }
            return target.batch(statements);
          };
        }
        const value = Reflect.get(target, key);
        return typeof value === "function" ? value.bind(target) : value;
      },
    });
    const result = resolveReviewItem({ db, clock: app.clock, userId: app.owner.id, credentialNamespace: "web",
      credentialGuard: () => batchGuardStatement(db, "1") },
    { action: "link_orphan_refund", space_id: app.spaceId, refund_id: refundId });
    return { result, attempts: () => attempts };
  }
  const first = await makeCandidate("retry-once");
  const resolved = await execute(first.refund.id, 1);
  await expect(resolved.result).resolves.toMatchObject({ refund: { match_status: "matched", version: 2 } });
  expect(resolved.attempts()).toBe(2);

  const second = await makeCandidate("retry-exhausted");
  const failed = await execute(second.refund.id, 3);
  await expect(failed.result).rejects.toMatchObject({ status: 409 });
  expect(failed.attempts()).toBe(3);
  expect(await app.db.prepare("SELECT version, match_status, order_item_id FROM refunds WHERE id = ?").bind(second.refund.id).first())
    .toEqual({ version: 1, match_status: "candidate", order_item_id: null });
});
