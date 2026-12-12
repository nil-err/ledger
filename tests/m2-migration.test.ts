import { classifySourceRows } from "../src/ledger/import-versions";
import { reset } from "cloudflare:test";
import { afterEach, expect, it } from "vitest";
import { insert, normalizeRow } from "../src/ledger/import-rows";
import { applyMigrations } from "../src/platform/d1";
import { createTestSeam } from "./helpers/seam";

const now = "2026-06-15T00:00:00.000Z";
const day = "2026-06-15";
const audit = { created_at: now, updated_at: now };
const owned = { space_id: "demo", import_batch_id: "batch" };
const financial = { ...owned, created_by_user_id: "owner", currency: "CNY", amount_cents: 100,
  base_amount_cents: 100, fx_source: "same_currency", idempotency_key: "synthetic", ...audit };

async function seed(db: D1Database) {
  await db.batch([
    insert(db, "users", { id: "owner", display_name: "示例成员", ...audit }),
    insert(db, "spaces", { id: "demo", kind: "household", name: "示例空间", created_by_user_id: "owner", ...audit }),
    insert(db, "accounts", { id: "fund", space_id: "demo", name: "示例资金账户", account_kind: "funding_account", funding_subtype: "cash", ...audit }),
    insert(db, "accounts", { id: "fund2", space_id: "demo", name: "示例资金账户二", account_kind: "funding_account", funding_subtype: "cash", ...audit }),
    insert(db, "categories", { id: "root", space_id: "demo", direction: "expense", level: 1, name: "示例", ...audit }),
    insert(db, "categories", { id: "child", space_id: "demo", direction: "expense", level: 2, name: "示例子类", parent_id: "root", ...audit }),
    insert(db, "categories", { id: "income-cat", space_id: "demo", direction: "income", level: 1, name: "示例收入", ...audit }),
  ]);
}
const batchRow = { id: "batch", space_id: "demo", created_by_user_id: "owner", source_platform: "demo",
  filename: "demo.csv", created_at: now, row_count: 7 };

async function checkForeignKeys(db: D1Database) {
  expect((await db.prepare("PRAGMA foreign_key_check").all()).results).toEqual([]);
  expect(await db.prepare("PRAGMA foreign_keys").first()).toEqual({ foreign_keys: 1 });
  expect(await db.prepare("PRAGMA defer_foreign_keys").first()).toEqual({ defer_foreign_keys: 0 });
}

afterEach(async () => { await reset(); });

it("applies 0001–0011 on an empty database and enforces imported-row and link constraints", async () => {
  const { db, migrationResult } = await createTestSeam({ upToPrefix: "0011" });
  expect(migrationResult?.applied).toHaveLength(11);
  await seed(db);
  await insert(db, "import_batches", { ...batchRow, status: "committing", row_count: 50000, source_file_sha256: "a".repeat(64) }).run();
  await expect(insert(db, "import_batches", { ...batchRow, id: "too-large", status: "draft", row_count: 50001 }).run()).rejects.toThrow(/CHECK/);
  await expect(insert(db, "import_batches", { ...batchRow, id: "bad-hash", status: "draft", source_file_sha256: "A".repeat(64) }).run()).rejects.toThrow(/CHECK/);
  const row = { id: "src", ...owned, source_platform: "demo", source_layer: "payer_channel", source_row_key: "row",
    direction: "neutral", currency: "CNY", amount_cents: 0, occurred_on: day, raw_payload_json: "{}", ...audit };
  await insert(db, "source_records", row).run();
  await expect(insert(db, "source_records", { ...row, id: "dup" }).run()).rejects.toThrow(/UNIQUE/);
  const link = { id: "link", space_id: "demo", source_record_id: "src", link_role: "primary", created_at: now };
  await expect(insert(db, "source_record_links", link).run()).rejects.toThrow(/CHECK/);
  await expect(insert(db, "source_record_links", { ...link, payment_id: "missing" }).run()).rejects.toThrow(/FOREIGN KEY/);
  await checkForeignKeys(db);
});

it("upgrades 0010 with each of the seven inbound foreign keys populated", async () => {
  const { db, migrations } = await createTestSeam({ upToPrefix: "0010" });
  await seed(db);
  await db.batch([
    insert(db, "import_batches", { ...batchRow, status: "committed" }),
    insert(db, "import_batches", { ...batchRow, id: "draft", status: "draft" }),
    insert(db, "import_batches", { ...batchRow, id: "rolled", status: "rolled_back" }),
    insert(db, "idempotency_records", { ...owned, scope: "record_purchase", idempotency_key: "demo",
      actor_user_id: "owner", credential_namespace: "pat", request_hash: "demo", resource_id: "payment",
      response_json: "{}", created_at: now, expires_at: now }),
    insert(db, "transfers", { ...financial, id: "transfer", from_account_id: "fund", to_account_id: "fund2", transfer_type: "bank_transfer", transferred_on: day }),
    insert(db, "payments", { ...financial, id: "payment", funding_account_id: "fund", paid_on: day, paid_at: now }),
    insert(db, "orders", { ...owned, ...audit, id: "order", payment_id: "payment", merchant_name: "示例商户", currency: "CNY",
      subtotal_cents: 100, allocated_payment_cents: 100, allocated_base_cents: 100, ordered_on: day }),
    insert(db, "order_items", { ...owned, ...audit, id: "item", order_id: "order", title: "示例明细", category_id: "child",
      accounting_type: "daily_expense", gross_order_cents: 100, allocated_order_cents: 100, allocated_payment_cents: 100, allocated_base_cents: 100 }),
    insert(db, "refunds", { ...financial, id: "refund", order_item_id: "item", refunded_on: day, principal_base_cents: 100 }),
    insert(db, "incomes", { ...financial, id: "income", income_type: "real_income", category_id: "income-cat",
      destination_account_id: "fund", counterparty_name: "示例来款", title: "示例收入", received_on: day, received_at: now }),
  ]);
  const children = ["idempotency_records", "transfers", "payments", "orders", "order_items", "refunds", "incomes"];
  const read = (table: string) => db.prepare(`SELECT * FROM ${table}`).all().then((res) => res.results);
  const before = await Promise.all(children.map(read));
  expect((await applyMigrations(db, migrations, { upToPrefix: "0011" })).applied).toEqual(["0011_m2_multi_source_import.sql"]);
  expect(await Promise.all(children.map(read))).toEqual(before);
  expect((await db.prepare(`SELECT id, source_layer, source_file_sha256, summary_json, processed_count
    FROM import_batches ORDER BY id`).all()).results).toEqual(["batch", "draft", "rolled"].map((id) => ({
    id, source_layer: "payer_channel", source_file_sha256: null, summary_json: "{}", processed_count: id === "draft" ? 0 : 7,
  })));
  await checkForeignKeys(db);
  await expect(db.prepare("UPDATE incomes SET import_batch_id = 'missing'").run()).rejects.toThrow(/FOREIGN KEY/);
});

it.each(["0011", "0012"])("upgrades populated %s Source Records to 0013 and recognizes a relocated replay", async (prefix) => {
  const { db, migrations } = await createTestSeam({ upToPrefix: prefix });
  await seed(db);
  await insert(db, "import_batches", { ...batchRow, status: "committed" }).run();
  const data = { source_row_key: "old", direction: "expense", external_trade_no: "demo-trade", amount_cents: 100 };
  const saved = { ...owned, ...audit, ...data, source_platform: "demo", source_layer: "payer_channel",
    currency: "CNY", occurred_on: day, raw_payload_json: JSON.stringify(data), planned_action_json: JSON.stringify({ data }) };
  await insert(db, "source_records", { ...saved, id: "demo-source" }).run();
  const selected = prefix === "0012" ? migrations : migrations.filter((m) => !m.name.startsWith("0012_"));
  expect((await applyMigrations(db, selected, { upToPrefix: "0013" })).applied).toEqual(["0013_source_versions.sql"]);
  const row = normalizeRow({ ...data, source_row_key: "new" }, { id: "next", source_platform: "demo",
    source_layer: "payer_channel" }, { id: "demo", kind: "household", name: "示例空间", role: "owner",
      base_currency_locked: false, base_currency: "CNY", timezone: "Asia/Shanghai" }, now);
  expect(await classifySourceRows(db, "demo", "demo", [row])).toEqual([]);
  expect(await db.prepare("SELECT raw_payload_json FROM source_records").first("raw_payload_json")).toBe(saved.raw_payload_json);
  await checkForeignKeys(db);
});
