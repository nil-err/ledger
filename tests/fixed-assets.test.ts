import { expect, it } from "vitest";
import type { FixedAsset } from "../src/ledger/fixed-assets";
import { applyMigrations } from "../src/platform/sqlite";
import { createTestSeam } from "./helpers/seam";

async function setup(upgrade = false) {
  const invite = crypto.randomUUID();
  const app = await createTestSeam({
    initialTime: "2026-06-15T17:00:00Z",
    applyMigrations: !upgrade,
    envOverrides: { BOOTSTRAP_SECRET: invite },
  });
  const { db, migrations } = app;
  if (upgrade) applyMigrations(db, migrations.slice(0, 3));
  const headers = new Headers({
    "Content-Type": "application/json",
    Origin: app.env.PUBLIC_ORIGIN!,
    "Sec-Fetch-Site": "same-origin",
  });
  const post = (path: string, body: object) =>
    app.fetch(path, { method: "POST", headers, body: JSON.stringify(body) });
  const start = await post("/api/auth/bootstrap", {
    username: "demo-asset",
    password: "synthetic-password",
    invite_code: invite,
  });
  expect(start.status).toBe(200);
  headers.set(
    "Cookie",
    start.headers
      .getSetCookie()
      .find((v) => v.includes("ledger_session="))!
      .split(";")[0]!,
  );
  const me = await (
    await app.fetch("/api/web/me", { headers })
  ).json<{ csrf_token: string; default_space_id: string; spaces: { id: string }[] }>();
  headers.set("X-CSRF-Token", me.csrf_token);
  const space = me.spaces[0]!.id;
  const base = "/api/spaces/" + space;
  async function write<T = unknown>(path: string, body: object) {
    const res = await post(base + path, body);
    expect(res.ok, await res.clone().text()).toBe(true);
    return res.json<T>();
  }
  const { account } = await write<{ account: { id: string } }>("/accounts", {
    name: "示例资金",
    account_kind: "funding_account",
    funding_subtype: "debit_card",
  });
  const category = db.value(
    "SELECT id FROM categories WHERE space_id=? AND direction='expense' AND level=2",
    "id",
    space,
  );
  async function buy(options: object = {}) {
    const { items } = await write<{ items: { id: string }[] }>("/purchases", {
      idempotency_key: crypto.randomUUID(),
      merchant_name: "示例商户",
      title: "示例相机",
      category_id: category,
      accounting_type: "asset_purchase",
      funding_account_id: account.id,
      amount_cents: 12000,
      paid_on: "2026-06-14",
      ...options,
    });
    return items[0]!.id;
  }
  const asset = async (body: object) => (await write<{ asset: FixedAsset }>("/fixed-assets", body)).asset;
  const list = async () =>
    (await app.fetch(base + "/fixed-assets", { headers })).json<{ assets: FixedAsset[]; today: string }>();
  const refund = (order_item_id: string, amount_cents: number) =>
    write("/refunds", { order_item_id, amount_cents, idempotency_key: crypto.randomUUID() });
  const summary = async () =>
    (await app.fetch(base + "/summary?date_from=2026-06-01&date_to=2026-06-30", { headers })).json();
  return {
    db,
    migrations,
    buy,
    asset,
    list,
    refund,
    write,
    summary,
    account: account.id,
    tryAsset: (body: object) => post(base + "/fixed-assets", body),
  };
}

it("upgrades a populated 0001–0003 database without changing existing rows or schemas", async () => {
  const { db, migrations, buy, list } = await setup(true);
  await buy({ accounting_type: "daily_expense" });
  const snapshot = () =>
    ["payments", "orders", "order_items", "payment_legs", "idempotency_records"].map((table) => [
      db.get("SELECT sql FROM sqlite_schema WHERE name=?", table),
      db.all("SELECT * FROM " + table),
    ]);
  const before = snapshot();
  expect(applyMigrations(db, migrations).applied).toEqual(["0004_fixed_assets.sql"]);
  expect(snapshot()).toEqual(before);
  expect((await list()).assets).toEqual([]);
  await buy();
  expect((await list()).assets).toHaveLength(1);
  expect(db.all("PRAGMA foreign_key_check")).toEqual([]);
});

it("registers one card per line, honors opt-outs and unlinks without losing disposal history", async () => {
  const { buy, list, write, asset } = await setup();
  await buy({ create_fixed_asset: false });
  const item = await buy({
    items: [
      { quantity: 3, gross_order_cents: 9000 },
      { gross_order_cents: 3000, create_fixed_asset: false },
    ],
  });
  const { assets, today } = await list();
  expect(today).toBe("2026-06-16");
  expect(assets).toHaveLength(1);
  expect(assets[0]).toMatchObject({
    order_item_id: item,
    name: "示例相机",
    original_cost_cents: 9000,
    holding_days: 3,
    daily_cost_cents: 3000,
  });
  const change = (accounting_type: string, options: object = {}) =>
    write("/review-queue/resolve", { action: "resolve_item", order_item_id: item, accounting_type, ...options });
  await asset({ action: "dispose", fixed_asset_id: assets[0]!.id, status: "scrapped", disposed_on: today });
  await change("daily_expense");
  expect((await list()).assets[0]).toMatchObject({ order_item_id: null, status: "scrapped", disposed_on: today });
  await change("asset_purchase", { create_fixed_asset: false });
  expect((await list()).assets).toHaveLength(1);
  await change("daily_expense");
  await change("asset_purchase");
  await change("asset_purchase", { create_fixed_asset: true });
  expect((await list()).assets.filter((a) => a.order_item_id === item)).toHaveLength(1);
});

it("keeps unknown and free distinct, includes purchase day and tracks local warranty boundaries", async () => {
  const { asset, tryAsset } = await setup();
  const create = { action: "create", name: "旧物", purchased_on: "2026-06-16", original_cost_cents: null };
  const old = await asset(create);
  expect(old).toMatchObject({
    net_cost_cents: null,
    daily_cost_cents: null,
    holding_days: 1,
    warranty_status: "unknown",
  });
  expect(await asset({ ...create, purchased_on: "2026-07-01", original_cost_cents: 0 })).toMatchObject({
    holding_days: 1,
    daily_cost_cents: 0,
  });
  const update = { action: "update", fixed_asset_id: old.id };
  expect((await tryAsset({ ...update, original_cost_cents: 0 })).status).toBe(400);
  for (const [warranty_until, warranty_status, warranty_days_remaining] of [
    ["2026-06-15", "expired", -1],
    ["2026-07-16", "expiring", 30],
    ["2026-07-17", "covered", 31],
  ]) {
    expect(await asset({ ...update, warranty_until })).toMatchObject({ warranty_status, warranty_days_remaining });
  }
  for (const status of ["sold", "scrapped", "returned"]) {
    for (const disposed_on of [undefined, "2026-06-15"])
      expect((await tryAsset({ ...update, action: "dispose", status, disposed_on })).status).toBe(400);
  }
});

it("updates idle cost on partial refund and closes only on the full linked orphan refund", async () => {
  const { buy, list, asset, refund, write } = await setup();
  const item = await buy();
  const fixed_asset_id = (await list()).assets[0]!.id;
  await asset({ action: "update", fixed_asset_id, status: "idle" });
  await refund(item, 2000);
  expect((await list()).assets[0]).toMatchObject({
    status: "idle",
    original_cost_cents: 12000,
    refunded_cents: 2000,
    net_cost_cents: 10000,
  });
  const { refund: orphan } = await write<{ refund: { id: string } }>("/refunds", {
    amount_cents: 10000,
    refunded_on: "2026-06-16",
    idempotency_key: crypto.randomUUID(),
  });
  await write("/review-queue/resolve", {
    action: "link_orphan_refund",
    order_item_id: item,
    refund_id: orphan.id,
    expected_version: 1,
  });
  expect((await list()).assets[0]).toMatchObject({
    status: "returned",
    disposed_on: "2026-06-16",
    net_cost_cents: 0,
  });
});

it.each(["sold", "scrapped", "returned"])("does not reverse %s after a full refund", async (status) => {
  const { buy, list, asset, refund } = await setup();
  const item = await buy();
  const fixed_asset_id = (await list()).assets[0]!.id;
  const disposed = await asset({
    action: "dispose",
    fixed_asset_id,
    status,
    disposed_on: "2026-06-14",
    ...(status === "sold" ? { disposal_proceeds_cents: 3000 } : {}),
  });
  expect(disposed).toMatchObject({
    holding_days: 1,
    disposal_income_id: null,
    daily_cost_cents: status === "sold" ? 9000 : 12000,
  });
  await refund(item, 12000);
  expect((await list()).assets[0]).toMatchObject({
    status,
    disposed_on: "2026-06-14",
    net_cost_cents: 0,
    daily_cost_cents: status === "sold" ? -3000 : 0,
  });
});

it("atomically records a sale once and keeps both sides outside daily totals", async () => {
  const { buy, list, asset, tryAsset, summary, account, db } = await setup();
  await buy();
  const fixed_asset_id = (await list()).assets[0]!.id;
  const sale = {
    action: "dispose",
    status: "sold",
    fixed_asset_id,
    disposed_on: "2026-06-15",
    disposal_proceeds_cents: 4000,
    record_income: true,
    destination_account_id: account,
  };
  expect((await tryAsset({ ...sale, destination_account_id: "missing" })).status).toBe(400);
  expect((await list()).assets[0]!.status).toBe("active");
  const sold = await asset(sale);
  expect(sold).toMatchObject({ holding_days: 2, daily_cost_cents: 4000, disposal_income_id: expect.any(String) });
  expect((await tryAsset(sale)).status).toBe(409);
  expect(db.all("SELECT id,income_type FROM incomes")).toEqual([
    { id: sold.disposal_income_id, income_type: "asset_sale_proceeds" },
  ]);
  expect(await summary()).toMatchObject({
    daily_expense_net_base_cents: 0,
    operating_income_base_cents: 0,
    asset_purchase_net_base_cents: 12000,
    asset_sale_proceeds_base_cents: 4000,
  });
});
