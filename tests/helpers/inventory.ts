import { expect } from "vitest";
import type { FixedAsset } from "../../src/ledger/fixed-assets";
import { applyMigrations } from "../../src/platform/sqlite";
import { createTestSeam } from "./seam";

export async function setup(prefix?: number) {
  const invite = crypto.randomUUID();
  const app = await createTestSeam({
    initialTime: "2026-06-15T17:00:00Z",
    applyMigrations: !prefix,
    envOverrides: { BOOTSTRAP_SECRET: invite },
  });
  const { db, migrations } = app;
  if (prefix) {
    applyMigrations(db, migrations.slice(0, prefix));
    // Legacy-prefix fixtures drive the current HTTP session layer, which needs the 0006 auth-only
    // columns/tables. Pre-create exactly those (no ledger table is touched and the migration is not
    // recorded), so the ledger snapshots below still prove 0004/0005 leave business rows unchanged.
    db.exec(migrations.find((file) => file.name.startsWith("0006_"))!.sql);
  }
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
    post, base, space,
    tryAsset: (body: object) => post(base + "/fixed-assets", body),
  };
}
