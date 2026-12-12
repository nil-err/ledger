import { cpSync, mkdtempSync, rmSync } from "node:fs";
import { join } from "node:path";
import { tmpdir } from "node:os";
import { timingSafeEqual } from "node:crypto";
import { Miniflare, convertV4MiniflareOptions } from "miniflare";
import { expect, it } from "vitest";
import { createApp } from "../src/app";
import { applyMigrations } from "../src/platform/d1";
import { loadMigrationFilesFromDir } from "../tests/helpers/migrations-loader";
import { actionConfirmation, client, localPreview } from "./batches.ts";
import { prepare } from "./statement.ts";
import { csv, ali } from "./fixtures.ts";

function localD1(resourcePersistencePath: string) {
  const options = convertV4MiniflareOptions({
    modules: true, compatibilityDate: "2026-12-01", cf: false,
    script: "export default {fetch(){return Response.error()}}", d1Databases: ["DB"], r2Buckets: ["IMPORT_ORIGINALS"],
  });
  return new Miniflare({ ...options, cf: false, resourcePersistencePath, telemetry: { enabled: false } });
}

it("首次安装、升级、合成账单导入、月核和离线恢复", async () => {
  const temp = mkdtempSync(join(tmpdir(), "ledger-demo-"));
  const live = join(temp, "live");
  const restored = join(temp, "restored");
  let mf = localD1(join(temp, "cold"));
  try {
    Object.assign(crypto.subtle, { timingSafeEqual: (a: ArrayBuffer, b: ArrayBuffer) =>
      timingSafeEqual(new Uint8Array(a), new Uint8Array(b)) });
    const migrations = await loadMigrationFilesFromDir("migrations");
    expect(migrations.slice(10, 17).map(m => m.name)).toEqual([
      "0011_m2_multi_source_import.sql", "0012_import_draft_grants.sql", "0013_source_versions.sql",
      "0014_monthly_reports.sql", "0019_review_center.sql", "0020_reconciliation_day_grants.sql", "0021_import_originals.sql",
    ]);
    let DB = await mf.getD1Database("DB");
    expect((await applyMigrations(DB, migrations)).applied).toEqual(migrations.map(m => m.name));
    expect((await DB.prepare("PRAGMA foreign_key_check").all()).results).toEqual([]);
    console.log("全新 D1 已应用 %d 个迁移。", migrations.length);
    await mf.dispose();

    mf = localD1(live);
    DB = await mf.getD1Database("DB");
    await applyMigrations(DB, migrations.slice(0, 11));
    await applyMigrations(DB, migrations.filter(m => m.name.startsWith("0022_")));
    const origin = "https://ledger.example.com";
    const app = createApp();
    const env = { DB, IMPORT_ORIGINALS: await mf.getR2Bucket("IMPORT_ORIGINALS"), PUBLIC_ORIGIN: origin, BOOTSTRAP_SECRET: "synthetic-bootstrap-for-local-testing" };
    const request = (url: string, init: RequestInit) => app.fetch(new Request(new URL(url, origin), init), env);
    const headers = { "Content-Type": "application/json", Origin: origin, "Sec-Fetch-Site": "same-origin" };
    const start = await request("/api/auth/bootstrap", { method: "POST", headers,
      body: JSON.stringify({ username: "demo", password: "synthetic-password", invite_code: env.BOOTSTRAP_SECRET }) });
    const Cookie = start.headers.getSetCookie().find(value => value.includes("ledger_session="))!.split(";")[0]!;
    const me = await request("/api/web/me", { headers: { ...headers, Cookie } });
    const session = { ...headers, Cookie, "X-CSRF-Token": (await me.json() as { csrf_token: string }).csrf_token };
    const token = await request("/api/tokens", { method: "POST", headers: session, body: JSON.stringify({ name: "demo" }) });
    const pat = (await token.json() as { token: string }).token;
    const space = (await DB.prepare("SELECT default_space_id FROM users").first<string>("default_space_id"))!;
    async function account(name: string) {
      const res = await request(`/api/spaces/${space}/accounts`, { method: "POST", headers: session,
        body: JSON.stringify({ name, account_kind: "funding_account", funding_subtype: "debit_card" }) });
      return (await res.json() as { account: { id: string } }).account.id;
    }
    const card = await account("示例储蓄卡");
    expect((await applyMigrations(DB, migrations)).applied).toEqual(migrations.slice(11).filter(m => !m.name.startsWith("0022_")).map(m => m.name));
    expect((await applyMigrations(DB, migrations)).applied).toEqual([]);
    console.log("已建立个人空间和储蓄卡，升级后再次迁移无变更。");

    const row = [...ali];
    row[7] = "卡甲";
    const source_account_id = "demo_wallet";
    const bill = await prepare("alipay", csv(row), { source_account_id, accounts: { 卡甲: card } });
    const plan = localPreview(bill, origin, space);
    expect(plan).toMatchObject({ total: 1, held: 0 });
    expect(plan.request_hash).toBeTruthy();
    const grant = await request("/api/tokens", { method: "POST", headers: session,
      body: JSON.stringify({ name: "draft", scopes: ["imports:draft"], space_id: space, request_hash: plan.request_hash }) });
    expect(grant.status).toBe(201);
    const send: typeof fetch = async (url, init) => request(String(url), init!);
    const draftToken = (await grant.json() as { token: string }).token;
    const draft = client(origin, space, draftToken, send);
    const batch = await draft.upload(bill, undefined, () => {}, plan.upload_confirmation);
    const restricted = { ...headers, Authorization: "Bearer " + draftToken };
    expect((await request(`/api/imports/batches/${batch.id}/commit`, {
      method: "POST", headers: restricted, body: JSON.stringify({ space_id: space }),
    })).status).toBe(403);
    const api = client(origin, space, pat, send);
    const preview = await api.preview(batch.id);
    expect(preview.row_count).toBe(1);
    const monthly = `/api/spaces/${space}/monthly/2026-05`;
    async function post(action: string, data: object) {
      const response = await request(monthly + "/" + action, { method: "POST", headers: session, body: JSON.stringify(data) });
      expect(response.status).toBe(200);
      return await response.json() as { after: unknown; preview_hash: string; version?: number };
    }
    expect((await post("preview", {})).after).toMatchObject({ total_net_expense_base_cents: 0 });
    expect((await api.finish("commit", batch.id, actionConfirmation("commit", origin, space, preview))).status).toBe("committed");
    expect((await post("preview", {})).after).toMatchObject({
      total_net_expense_base_cents: 120, wallet_covered: false, bank_balanced: false,
    });
    console.log("2026-05 支付宝支出 1 笔。草稿净支出 0 分，提交后 120 分，尚缺外部凭证。");
    const evidence = {
      sources: [{ source_platform: "alipay", source_layer: "payer_channel", source_account_id,
        currency: "CNY", count: 1, amount_cents: 120, reference: "demo-wallet" }],
      statements: [{ account_id: card, currency: "CNY", opening_cents: 1000, debit_cents: 120,
        credit_cents: 0, closing_cents: 880, reference: "demo-bank" }],
    };
    const { after, preview_hash } = await post("preview", evidence);
    expect(after).toMatchObject({ wallet_covered: true, bank_balanced: true, pending: false, total_net_expense_base_cents: 120 });
    expect((await request(monthly + "/confirm", {
      method: "POST", headers: { ...session, ...restricted }, body: JSON.stringify({ ...evidence, preview_hash }),
    })).status).toBe(403);
    console.log("草稿令牌提交批次、混用会话确认月报均返回 403。");
    expect((await post("confirm", { ...evidence, preview_hash })).version).toBe(1);
    console.log("钱包覆盖，储蓄卡 1000 − 120 = 880 分，无待核。已确认第 1 版。");

    await mf.dispose();
    cpSync(live, restored, { recursive: true });
    mf = localD1(restored);
    DB = await mf.getD1Database("DB");
    env.DB = DB;
    env.IMPORT_ORIGINALS = await mf.getR2Bucket("IMPORT_ORIGINALS");
    const original = await request(`/api/spaces/${space}/import-batches/${batch.id}/original`, { headers: session });
    expect(original.status).toBe(200);
    expect(Buffer.from(await original.arrayBuffer()).equals(csv(row))).toBe(true);
    expect((await DB.prepare("PRAGMA foreign_key_check").all()).results).toEqual([]);
    expect((await applyMigrations(DB, migrations)).applied).toEqual([]);
    const history = await request(monthly + "?version=1", { headers: session });
    expect(history.status).toBe(200);
    expect(await history.json()).toMatchObject({ version: 1, preview_hash, report: after });
    expect((await post("preview", evidence)).after).toEqual(after);
    console.log("已从停机副本恢复到独立 D1 目录。外键、历史版本、摘要与重新计算结果均通过。");
  } finally {
    await mf.dispose();
    rmSync(temp, { recursive: true, force: true });
  }
}, 30000);
