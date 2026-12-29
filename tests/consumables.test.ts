import { expect, it } from "vitest";
import { applyMigrations } from "../src/platform/sqlite";
import { setup } from "./helpers/inventory";
import type { Consumable } from "../src/ledger/consumables";

async function inventory(prefix?: number) {
  const app = await setup(prefix);
  const command = (action: string, fields: object = {}) => ({
    action,
    idempotency_key: crypto.randomUUID(),
    ...fields,
  });
  const run = (action: string, fields: object = {}) =>
    app.write<{ consumable_id: string; idempotent_replay: boolean; unopened_stock: number }>(
      "/consumables",
      command(action, fields),
    );
  const reject = async (action: string, fields: object, status = 409) => {
    const res = await app.post(app.base + "/consumables", command(action, fields));
    expect(res.status, await res.text()).toBe(status);
  };
  const list = (status = "active") =>
    app.write<{ consumables: Consumable[]; summary: { low_stock: number }; unclaimed: unknown[] }>(
      "/consumables",
      { action: "list", status },
    );
  const purchase = (options: object = {}) => app.buy({ accounting_type: "consumable_purchase", ...options });
  return { ...app, run, reject, list, purchase };
}

it("adds 0005 without changing existing business schemas or data and claims prior purchases", async () => {
  const { db, buy, purchase, migrations, list, run } = await inventory(4);
  await buy();
  const order_item_id = await purchase({ quantity: 3 });
  const snapshot = () =>
    ["fixed_assets", "order_items", "orders", "payments", "idempotency_records"].map((t) => [
      db.get("SELECT sql FROM sqlite_schema WHERE name=?", t),
      db.all("SELECT * FROM " + t),
    ]);
  const before = snapshot();
  expect(applyMigrations(db, migrations.slice(0, 5)).applied).toEqual(["0005_consumables.sql"]);
  expect(snapshot()).toEqual(before);
  expect((await list()).unclaimed).toHaveLength(1);
  expect(await run("claim", { order_item_id, new_consumable_name: "示例耗材" })).toMatchObject({
    unopened_stock: 3,
  });
  expect(db.all("PRAGMA foreign_key_check")).toEqual([]);
});

it("counts purchases once, enforces ordered single-unit cycles and forecasts using local dates", async () => {
  const { purchase, list, summary, run, reject } = await inventory();
  await purchase({ items: [{ quantity: 2, gross_order_cents: 12000, new_consumable_name: "示例耗材" }] });
  const row = (await list()).consumables[0]!;
  expect(row).toMatchObject({ unopened_stock: 2, average_days: null, expected_finish_on: null });
  const target = { consumable_id: row.id };
  const spend = { daily_expense_net_base_cents: 12000 };
  expect(await summary()).toMatchObject(spend);
  await reject("finish", target);
  const first = { ...target, occurred_on: "2026-06-11", idempotency_key: crypto.randomUUID() };
  await run("open", first);
  expect(await run("open", first)).toMatchObject({ idempotent_replay: true, unopened_stock: 1 });
  await reject("finish", first);
  await reject("open", target);
  await reject("finish", { ...target, occurred_on: "2026-06-10" }, 400);
  await run("finish", { ...target, occurred_on: "2026-06-14" });
  await reject("open", { ...target, occurred_on: "2026-06-13" }, 400);
  await run("open", target);
  expect((await list()).consumables[0]).toMatchObject({
    opened_on: "2026-06-16",
    average_days: 3,
    expected_finish_on: "2026-06-19",
    remaining_days: 3,
  });
  await run("finish", target);
  await reject("open", target);
  expect((await list("low")).consumables[0]).toMatchObject({ average_days: 2, unopened_stock: 0 });
  await run("restock", { ...target, quantity: 1 });
  await run("archive", target);
  expect(await list()).toMatchObject({ consumables: [], summary: { low_stock: 0 } });
  await reject("open", target);
  expect((await list("archived")).consumables).toHaveLength(1);
  await run("restore", target);
  expect((await list()).consumables[0]).toMatchObject({ average_days: 2, unopened_stock: 1 });
  expect(await summary()).toMatchObject(spend);
});

it("rejects duplicates within and across claims and rolls back partial batches", async () => {
  const { db, purchase, run, reject, list, write } = await inventory();
  const a = await purchase(),
    b = await purchase();
  const target = await run("create", { name: "示例耗材" });
  const consumable_id = target.consumable_id;
  await reject("claim", { consumable_id, order_item_ids: [a, a] }, 400);
  const review = {
    action: "resolve_item",
    order_item_id: a,
    accounting_type: "consumable_purchase",
    consumable_id,
    idempotency_key: crypto.randomUUID(),
  };
  await write("/review-queue/resolve", review);
  await write("/review-queue/resolve", review);
  await reject("claim", { consumable_id, order_item_ids: [b, a] });
  await write("/review-queue/resolve", {
    action: "resolve_item",
    order_item_id: a,
    accounting_type: "daily_expense",
  });
  expect((await list()).unclaimed).toHaveLength(1);
  expect((await list()).consumables[0]?.unopened_stock).toBe(1);
  expect(() =>
    db.run(`INSERT INTO consumable_logs(space_id,consumable_id,order_item_id,event,occurred_on,stock_delta,created_at)
 SELECT space_id,consumable_id,order_item_id,event,occurred_on,stock_delta,created_at FROM consumable_logs`),
  ).toThrow(/UNIQUE/);
});

it("deducts only at full refund including orphan links and flags shortfalls without negative stock", async () => {
  const { purchase, run, refund, list, write } = await inventory();
  const item = await purchase({ quantity: 2, new_consumable_name: "示例耗材" });
  await refund(item, 5000);
  const row = (await list()).consumables[0]!;
  expect(row.unopened_stock).toBe(2);
  const { refund: orphan } = await write<{ refund: { id: string } }>("/refunds", {
    amount_cents: 7000,
    idempotency_key: crypto.randomUUID(),
  });
  await write("/review-queue/resolve", {
    action: "link_orphan_refund",
    order_item_id: item,
    refund_id: orphan.id,
    expected_version: 1,
  });
  expect((await list()).consumables[0]?.unopened_stock).toBe(0);
  const target = { consumable_id: row.id };
  const second = await purchase({ ...target, quantity: 2 });
  await run("open", target);
  await refund(second, 12000);
  expect((await list()).consumables[0]).toMatchObject({ unopened_stock: 1, needs_calibration: true });
  await run("calibrate", { ...target, unopened_stock: 0 });
  expect((await list()).consumables[0]).toMatchObject({ unopened_stock: 0, needs_calibration: false });
});
