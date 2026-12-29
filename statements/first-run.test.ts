import { cpSync, mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { expect, it } from "vitest";
import { createApp } from "../src/app";
import type { LedgerEnv } from "../src/env";
import { FileObjectStore } from "../src/platform/object-store";
import { applyMigrations, LedgerDb, loadMigrationsFromDir } from "../src/platform/sqlite";
import { actionConfirmation, client, localPreview } from "./batches.ts";
import { ali, csv } from "./fixtures.ts";
import { prepare } from "./statement.ts";

it("首次安装、合成账单导入、月核和离线恢复（纯 Node+SQLite + 文件对象存储）", async () => {
  const temp = mkdtempSync(join(tmpdir(), "ledger-demo-"));
  const live = join(temp, "live");
  const restored = join(temp, "restored");
  const migrations = loadMigrationsFromDir("migrations");
  let db = LedgerDb.open(join(temp, "cold.sqlite"));
  try {
    expect(migrations[0]?.name).toBe("0001_init.sql");
    expect(applyMigrations(db, migrations).applied).toEqual(migrations.map((m) => m.name));
    expect(applyMigrations(db, migrations).applied).toEqual([]);
    expect(db.all("PRAGMA foreign_key_check")).toEqual([]);
    console.log("全新 SQLite 已应用 %d 个基线迁移。", migrations.length);
    db.close();

    const liveDbPath = join(live, "ledger.sqlite");
    const liveObjectsDir = join(live, "objects");
    const liveObjects = new FileObjectStore(liveObjectsDir);
    db = LedgerDb.open(liveDbPath);
    applyMigrations(db, migrations);

    const origin = "https://ledger.example.com";
    const app = createApp();
    const env: LedgerEnv = {
      DB: db,
      OBJECTS: liveObjects,
      PUBLIC_ORIGIN: origin,
      BOOTSTRAP_INVITE_CODE: "synthetic-bootstrap-for-local-testing",
    };
    const request = (url: string, init: RequestInit) => app.fetch(new Request(new URL(url, origin), init), env);
    const headers = { "Content-Type": "application/json", Origin: origin, "Sec-Fetch-Site": "same-origin" };
    const start = await request("/api/auth/bootstrap", {
      method: "POST",
      headers,
      body: JSON.stringify({
        username: "demo",
        password: "synthetic-password",
        invite_code: env.BOOTSTRAP_INVITE_CODE,
      }),
    });
    const Cookie = start.headers.getSetCookie().find((value) => value.includes("ledger_session="))!.split(";")[0]!;
    const me = await request("/api/web/me", { headers: { ...headers, Cookie } });
    const session = { ...headers, Cookie, "X-CSRF-Token": ((await me.json()) as { csrf_token: string }).csrf_token };
    // PAT creation is behind the 10-minute Reauth window.
    expect((await request("/api/auth/reauth", { method: "POST", headers: session, body: JSON.stringify({ password: "synthetic-password" }) })).status).toBe(200);
    const token = await request("/api/tokens", { method: "POST", headers: session, body: JSON.stringify({ name: "demo" }) });
    const pat = ((await token.json()) as { token: string }).token;
    const space = db.value<string>("SELECT default_space_id FROM users", "default_space_id")!;
    async function account(name: string) {
      const res = await request(`/api/spaces/${space}/accounts`, {
        method: "POST",
        headers: session,
        body: JSON.stringify({ name, account_kind: "funding_account", funding_subtype: "debit_card" }),
      });
      return ((await res.json()) as { account: { id: string } }).account.id;
    }
    const card = await account("示例储蓄卡");
    expect(applyMigrations(db, migrations).applied).toEqual([]);
    console.log("已建立个人空间和储蓄卡，重复迁移无变更。");

    const row = [...ali];
    row[7] = "卡甲";
    const source_account_id = "demo_wallet";
    const bill = await prepare("alipay", csv(row), { source_account_id, accounts: { 卡甲: card } });
    const plan = localPreview(bill, origin, space);
    expect(plan).toMatchObject({ total: 1, held: 0 });
    expect(plan.request_hash).toBeTruthy();
    const grant = await request("/api/tokens", {
      method: "POST",
      headers: session,
      body: JSON.stringify({ name: "draft", scopes: ["imports:draft"], space_id: space, request_hash: plan.request_hash }),
    });
    expect(grant.status).toBe(201);
    const send: typeof fetch = async (url, init) => request(String(url), init!);
    const draftToken = ((await grant.json()) as { token: string }).token;
    const draft = client(origin, space, draftToken, send);
    const batch = await draft.upload(bill, undefined, () => {}, plan.upload_confirmation);
    const restricted = { ...headers, Authorization: "Bearer " + draftToken };
    expect(
      (
        await request(`/api/imports/batches/${batch.id}/commit`, {
          method: "POST",
          headers: restricted,
          body: JSON.stringify({ space_id: space }),
        })
      ).status,
    ).toBe(403);
    const api = client(origin, space, pat, send);
    const preview = await api.preview(batch.id);
    expect(preview.row_count).toBe(1);
    const monthly = `/api/spaces/${space}/monthly/2026-05`;
    async function post(action: string, data: object) {
      const response = await request(monthly + "/" + action, {
        method: "POST",
        headers: session,
        body: JSON.stringify(data),
      });
      expect(response.status).toBe(200);
      return (await response.json()) as { after: unknown; preview_hash: string; version?: number };
    }
    expect((await post("preview", {})).after).toMatchObject({ total_net_expense_base_cents: 0 });
    await expect(api.finish("commit", batch.id, actionConfirmation("commit", origin, space, preview))).rejects.toThrow("403");
    const committed = await request(`/api/spaces/${space}/import-batches/${batch.id}/commit`, {
      method: "POST",
      headers: session,
      body: JSON.stringify({ batch_size: 50 }),
    });
    expect(committed.status).toBe(200);
    expect((await committed.json()) as { status: string }).toMatchObject({ status: "committed" });
    expect((await post("preview", {})).after).toMatchObject({
      total_net_expense_base_cents: 120,
      wallet_covered: false,
      bank_balanced: false,
    });
    console.log("2026-05 支付宝支出 1 笔。草稿净支出 0 分，提交后 120 分，尚缺外部凭证。");
    const evidence = {
      sources: [
        {
          source_platform: "alipay",
          source_layer: "payer_channel",
          source_account_id,
          currency: "CNY",
          count: 1,
          amount_cents: 120,
          reference: "demo-wallet",
        },
      ],
      statements: [
        {
          account_id: card,
          currency: "CNY",
          opening_cents: 1000,
          debit_cents: 120,
          credit_cents: 0,
          closing_cents: 880,
          reference: "demo-bank",
        },
      ],
    };
    const { after, preview_hash } = await post("preview", evidence);
    expect(after).toMatchObject({
      wallet_covered: true,
      bank_balanced: true,
      pending: false,
      total_net_expense_base_cents: 120,
    });
    expect(
      (
        await request(monthly + "/confirm", {
          method: "POST",
          headers: { ...session, ...restricted },
          body: JSON.stringify({ ...evidence, preview_hash }),
        })
      ).status,
    ).toBe(403);
    console.log("草稿令牌提交批次、混用会话确认月报均返回 403。");
    expect((await post("confirm", { ...evidence, preview_hash })).version).toBe(1);
    console.log("钱包覆盖，储蓄卡 1000 − 120 = 880 分，无待核。已确认第 1 版。");

    db.close();
    cpSync(live, restored, { recursive: true });
    db = LedgerDb.open(join(restored, "ledger.sqlite"));
    env.DB = db;
    env.OBJECTS = new FileObjectStore(join(restored, "objects"));
    const original = await request(`/api/spaces/${space}/import-batches/${batch.id}/original`, { headers: session });
    expect(original.status).toBe(200);
    expect(Buffer.from(await original.arrayBuffer()).equals(csv(row))).toBe(true);
    expect(db.all("PRAGMA foreign_key_check")).toEqual([]);
    expect(applyMigrations(db, migrations).applied).toEqual([]);
    const history = await request(monthly + "?version=1", { headers: session });
    expect(history.status).toBe(200);
    expect(await history.json()).toMatchObject({ version: 1, preview_hash, report: after });
    expect((await post("preview", evidence)).after).toEqual(after);
    console.log("已从停机副本恢复到独立 SQLite + objects 目录。外键、历史版本、摘要与重新计算结果均通过。");
  } finally {
    db.close();
    rmSync(temp, { recursive: true, force: true });
  }
}, 30000);
