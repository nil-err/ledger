import { reset } from "cloudflare:test";
import { afterEach, expect, it } from "vitest";
import { applyMigrations } from "../src/platform/d1";
import { createTestSeam } from "./helpers/seam";

const timestamp = "2026-06-15T00:00:00.000Z";
const date = "2026-06-15";
const audit = { created_at: timestamp, updated_at: timestamp };
type Row = Record<string, string | number | null>;

function insert(db: D1Database, table: string, row: Row) {
  const columns = Object.keys(row);
  return db.prepare(`INSERT INTO ${table} (${columns.join(",")}) VALUES (${columns.map(() => "?").join(",")})`)
    .bind(...Object.values(row));
}

function legacyFixture() {
  const repayment = { space_id: "s", order_item_id: "item", ...audit };
  const payment = { space_id: "s", channel_account_id: "channel", funding_account_id: "fund",
    fx_source: "same_currency", currency: "CNY", paid_at: timestamp, paid_on: date, created_by_user_id: "user", ...audit };
  const order = { space_id: "s", payment_id: "payment", merchant_name: "示例商家", currency: "CNY",
    subtotal_cents: 30, allocated_payment_cents: 20, allocated_base_cents: 20, ordered_on: date, ...audit };
  const item = { space_id: "s", order_id: "order", title: "示例明细", category_id: "child", accounting_type: "daily_expense",
    gross_order_cents: 30, allocated_order_cents: 20, allocated_payment_cents: 20, allocated_base_cents: 20, ...audit };
  return {
    users: [{ id: "user", display_name: "示例成员", ...audit }],
    spaces: ["s", "other"].map((id) => ({ id, kind: "household", name: id, created_by_user_id: "user", ...audit })),
    space_members: [{ space_id: "s", user_id: "user", role: "owner", joined_at: timestamp }],
    import_batches: ["draft", "committed", "rolled_back"].map((status) => ({
      id: status, space_id: "s", source_platform: "demo", filename: "example.csv", status, created_by_user_id: "user", created_at: timestamp,
    })),
    accounts: [
      { id: "fund", space_id: "s", name: "示例资金账户", account_kind: "funding_account", funding_subtype: "cash", ...audit },
      { id: "fund2", space_id: "s", name: "示例资金账户二", account_kind: "funding_account", funding_subtype: "cash", ...audit },
      { id: "channel", space_id: "s", name: "示例支付通道", account_kind: "payment_channel", ...audit },
    ],
    categories: [
      { id: "parent", space_id: "s", level: 1, name: "示例父类", ...audit },
      { id: "child", space_id: "s", level: 2, parent_id: "parent", name: "示例子类", ...audit },
    ],
    transfers: [{ id: "transfer", space_id: "s", from_account_id: "fund", to_account_id: "fund2",
      transfer_type: "bank_transfer", currency: "CNY", amount_cents: 5, base_amount_cents: 5, transferred_on: date,
      created_by_user_id: "user", idempotency_key: "legacy-transfer", import_batch_id: "committed", ...audit }],
    idempotency_records: [{ space_id: "s", scope: "record_reimbursement_payout", idempotency_key: "legacy-payout",
      actor_user_id: "user", credential_namespace: "web", request_hash: "demo", resource_id: "payout",
      response_json: "{}", import_batch_id: "committed", created_at: timestamp, expires_at: timestamp }],
    payments: [
      { ...payment, id: "payment", external_payment_no: "demo-combined", idempotency_key: "demo-payment",
        amount_cents: 40, base_amount_cents: 40, platform_discount_cents: 20 },
      { ...payment, id: "free", idempotency_key: "demo-free", amount_cents: 0, base_amount_cents: 0, platform_discount_cents: 30 },
      { ...payment, id: "foreign", idempotency_key: "demo-fx", amount_cents: 40, base_amount_cents: 20,
        platform_discount_cents: 2, currency: "USD", fx_source: "actual_settlement" },
    ],
    orders: [
      { ...order, id: "order" },
      { ...order, id: "sibling", external_order_no: "demo-order" },
      { ...order, id: "free-order", payment_id: "free", allocated_payment_cents: 0, allocated_base_cents: 0 },
    ],
    order_items: [
      { ...item, id: "item", allocation_frozen: 1 },
      { ...item, id: "sibling-item", order_id: "sibling" },
      { ...item, id: "free-item", order_id: "free-order", allocated_order_cents: 0, allocated_payment_cents: 0, allocated_base_cents: 0 },
    ],
    allocation_adjustments: [{
      id: "allocation", space_id: "s", order_item_id: "item", reason: "示例更正",
      old_allocated_order_cents: 20, new_allocated_order_cents: 20, old_allocated_payment_cents: 20, new_allocated_payment_cents: 20,
      old_allocated_base_cents: 20, new_allocated_base_cents: 20, adjusted_by_user_id: "user", created_at: timestamp,
    }],
    refunds: ["draft", "committed"].map((batch) => ({ id: batch, space_id: "s", order_item_id: "item", currency: "CNY",
      amount_cents: 1, principal_base_cents: 1, base_amount_cents: 1, fx_source: "same_currency", refunded_on: date,
      external_refund_no: `external-${batch}`, idempotency_key: `refund-${batch}`, import_batch_id: batch,
      created_by_user_id: "user", created_at: timestamp })),
    reimbursements: ["claim", "other-claim"].map((id) => ({
      id, space_id: "s", claimant_user_id: "user", title: "示例报销", status: "reimbursed", ...audit,
    })),
    reimbursement_items: ["claim", "other-claim"].map((id) => ({
      ...repayment, id: `item-${id}`, reimbursement_id: id, claimed_base_cents: 5, reimbursed_base_cents: 5,
    })),
    reimbursement_payouts: [{ id: "payout", space_id: "s", reimbursement_id: "other-claim", order_item_id: "item",
      cash_payout_base_cents: 4, offset_applied_base_cents: 1, total_settled_base_cents: 5, reimbursed_account_id: "fund",
      paid_at: timestamp, paid_on: date, created_by_user_id: "user", created_at: timestamp }],
    reimbursement_adjustments: [{ id: "adjustment", space_id: "s", reimbursement_id: "claim", order_item_id: "item",
      adjustment_type: "next_claim_offset", status: "applied", amount_base_cents: 1, offset_target_reimbursement_id: "other-claim",
      settled_on: date, created_by_user_id: "user", created_at: timestamp }],
    reimbursement_offset_applications: [{ id: "application", space_id: "s", adjustment_id: "adjustment",
      payout_id: "payout", target_reimbursement_id: "other-claim", applied_base_cents: 1, created_at: timestamp }],
    files: [{ id: "file", space_id: "s", uploaded_by_user_id: "user", staging_r2_key: "demo/staging", r2_key: "demo/final",
      final_r2_key: "demo/final", filename: "example.pdf", mime_type: "application/pdf", size_bytes: 10,
      status: "active", put_url_expires_at: timestamp, created_at: timestamp }],
    file_gc_jobs: [{ id: "gc", space_id: "s", file_id: "file", r2_key: "demo/staging",
      reason: "staging_sealed", not_before_at: timestamp, ...audit }],
    file_links: [{ id: "file-payment", space_id: "s", file_id: "file", payment_id: "payment", created_at: timestamp },
      { id: "file-item", space_id: "s", file_id: "file", order_item_id: "item", created_at: timestamp }],
    upload_tickets: [{ id: "ticket-payment", channel: "web_ticket", token_hash: "demo-payment-hash",
      space_id: "s", user_id: "user", payment_id: "payment", expires_at: timestamp, created_at: timestamp },
      { id: "ticket-item", channel: "web_ticket", token_hash: "demo-item-hash",
        space_id: "s", user_id: "user", order_item_id: "item", expires_at: timestamp, created_at: timestamp }],
  } satisfies Record<string, Row[]>;
}

async function assertForeignKeys(db: D1Database) {
  expect((await db.prepare("PRAGMA foreign_key_check").all()).results).toEqual([]);
  expect(await db.prepare("PRAGMA foreign_keys").first("foreign_keys")).toBe(1);
  expect(await db.prepare("PRAGMA defer_foreign_keys").first("defer_foreign_keys")).toBe(0);
}

afterEach(async () => { await reset(); });

it("applies 0001..0010 to an empty D1 database and enforces the new model", async () => {
  const { db, migrationResult } = await createTestSeam({ upToPrefix: "0010" });
  expect(migrationResult?.applied).toHaveLength(10);
  await assertForeignKeys(db);
  const fixture = legacyFixture();
  for (const table of ["users", "spaces", "accounts", "categories", "payments", "orders", "order_items"] as const) {
    await db.batch(fixture[table].map((row) => insert(db, table, row)));
  }
  const incomeCategory = { id: "income", space_id: "s", direction: "income", level: 1, name: "示例父类", ...audit };
  await insert(db, "categories", incomeCategory).run();
  await expect(insert(db, "categories", { ...incomeCategory, id: "bad-child", level: 2, parent_id: "parent" }).run())
    .rejects.toThrow(/FOREIGN KEY constraint failed/);
  await expect(insert(db, "beneficiaries", { id: "bad", space_id: "s", name: "示例", default_category_id: "income", ...audit }).run())
    .rejects.toThrow(/FOREIGN KEY constraint failed/);
  await expect(insert(db, "order_items", { ...fixture.order_items[0]!, id: "bad-item", category_id: "income" }).run())
    .rejects.toThrow(/FOREIGN KEY constraint failed/);
  await expect(insert(db, "payment_legs", { id: "bad-leg", space_id: "other", payment_id: "payment", leg_type: "channel_promo",
    amount_cents: 20, ...audit }).run()).rejects.toThrow(/FOREIGN KEY constraint failed/);

  const income = { id: "deposit", space_id: "s", income_type: "real_income", category_id: "income",
    destination_account_id: "fund", counterparty_name: "示例对方", title: "示例收入", currency: "CNY", amount_cents: 10,
    base_amount_cents: 10, fx_source: "same_currency", received_at: timestamp, received_on: date, external_income_no: "demo-income",
    idempotency_key: "demo-income", created_by_user_id: "user", ...audit };
  await insert(db, "incomes", income).run();
  for (const [changes, error] of [
    [{ category_id: "child" }, /FOREIGN KEY constraint failed/],
    [{ space_id: "other" }, /FOREIGN KEY constraint failed/],
    [{ linked_order_item_id: "item" }, /CHECK constraint failed/],
    [{ destination_account_id: null }, /CHECK constraint failed/],
    [{ external_income_no: "demo-income" }, /UNIQUE constraint failed/],
  ] as const) {
    await expect(insert(db, "incomes", { ...income, external_income_no: null, id: "invalid",
      idempotency_key: "demo-invalid", ...changes }).run()).rejects.toThrow(error);
  }

  const orphan = { ...fixture.refunds[0]!, id: "orphan", order_item_id: null, match_status: "unmatched",
    reconcile_status: "needs_review", external_refund_no: "demo-unmatched", import_batch_id: null, updated_at: timestamp };
  await insert(db, "refunds", orphan).run();
  await expect(insert(db, "refunds", { ...orphan, id: "dup", idempotency_key: "duplicate" }).run()).rejects.toThrow(/UNIQUE constraint failed/);
  await expect(insert(db, "refunds", { ...orphan, id: "bad", external_refund_no: null, idempotency_key: "bad-refund",
    candidate_order_item_id: "item" }).run()).rejects.toThrow(/CHECK constraint failed/);
  await assertForeignKeys(db);
});

it("upgrades every populated 0009 dependency, retaining rows and enforcing live foreign keys", async () => {
  const { db, migrations } = await createTestSeam({ upToPrefix: "0009" });
  const fixture = legacyFixture();
  const tables = Object.entries(fixture);
  await db.batch(tables.flatMap(([table, rows]) => rows.map((row) => insert(db, table, row))));
  const before = new Map<string, Row[]>();
  for (const [table] of tables) before.set(table, (await db.prepare(`SELECT * FROM ${table} ORDER BY rowid`).all<Row>()).results);
  expect((await applyMigrations(db, migrations, { upToPrefix: "0010" })).applied).toEqual(["0010_m1_bill_model_core.sql"]);
  await assertForeignKeys(db);

  for (const [table, rows] of before) {
    const cols = Object.keys(rows[0]!);
    const expected = rows.map((row) => table === "payments" && row.amount_cents === 0 ? { ...row, funding_account_id: null } : row);
    const actual = await db.prepare(`SELECT ${cols.join(",")} FROM ${table}`).all<Row>();
    expect(actual.results, table).toHaveLength(rows.length);
    expect(actual.results, table).toEqual(expect.arrayContaining(expected));
  }
  expect((await db.prepare(`SELECT id, funding_account_id, amount_cents, base_amount_cents
    FROM payment_legs ORDER BY id`).all()).results).toEqual([
    { id: "mig0010_fund_foreign", funding_account_id: "fund", amount_cents: 40, base_amount_cents: 20 },
    { id: "mig0010_fund_payment", funding_account_id: "fund", amount_cents: 40, base_amount_cents: 40 },
    { id: "mig0010_promo_foreign", funding_account_id: null, amount_cents: 2, base_amount_cents: null },
    { id: "mig0010_promo_free", funding_account_id: null, amount_cents: 30, base_amount_cents: 30 },
    { id: "mig0010_promo_payment", funding_account_id: null, amount_cents: 20, base_amount_cents: 20 },
  ]);
  expect(await db.prepare("SELECT funding_account_id FROM payments WHERE id = 'free'").first()).toEqual({ funding_account_id: null });
  expect(await db.prepare("SELECT match_status, reconcile_status FROM refunds WHERE id = 'draft'").first())
    .toEqual({ match_status: "matched", reconcile_status: "draft_import" });
  expect(await db.prepare("SELECT direction, parent_id FROM categories WHERE id = 'child'").first())
    .toEqual({ direction: "expense", parent_id: "parent" });

  const invalidChildren: [string, Row][] = [
    ["orders", { ...fixture.orders[0]!, id: "invalid-order", payment_id: "missing" }],
    ["transfers", { ...fixture.transfers[0]!, id: "invalid-transfer", idempotency_key: "invalid-transfer", from_account_id: "missing" }],
    ["reimbursement_payouts", { ...fixture.reimbursement_payouts[0]!, id: "invalid-payout", reimbursed_account_id: "missing" }],
    ["reimbursement_items", { ...fixture.reimbursement_items[0]!, id: "invalid-claim-item", order_item_id: "missing" }],
    ["file_links", { ...fixture.file_links[0]!, id: "invalid-link", payment_id: "missing" }],
    ["upload_tickets", { ...fixture.upload_tickets[1]!, id: "invalid-ticket", token_hash: "demo-invalid", order_item_id: "missing" }],
    ["allocation_adjustments", { ...fixture.allocation_adjustments[0]!, id: "invalid-adjustment", order_item_id: "missing" }],
    ["refunds", { ...fixture.refunds[0]!, id: "invalid-refund", idempotency_key: "invalid-refund", order_item_id: "missing", updated_at: timestamp }],
  ];
  for (const [table, row] of invalidChildren) {
    await expect(insert(db, table, row).run(), table).rejects.toThrow(/FOREIGN KEY constraint failed/);
  }
});
