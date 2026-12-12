import { existsSync } from "node:fs";
import { timingSafeEqual } from "node:crypto";
import { Miniflare, convertV4MiniflareOptions } from "miniflare";
import { expect, it } from "vitest";
import { createApp } from "../src/app";
import { applyMigrations } from "../src/platform/d1";
import { loadMigrationFilesFromDir } from "../tests/helpers/migrations-loader";
import { FakeExternalOAuth } from "../tests/helpers/fake-external-oauth";
import { actionConfirmation, client, localPreview } from "./batches.ts";
import { prepare } from "./statement.ts";
import { xlsx, csv, wx, ali } from "./fixtures.ts";

// The draft PAT is unavailable on the pre-A3 schema. Never substitute a general PAT for upload.
const migrations = "migrations";
it.runIf(existsSync(migrations + "/0012_import_draft_grants.sql"))(
  "uploads through imports:draft, retries lost creation and chunk replies, then reviews separately", async () => {
  Object.assign(crypto.subtle, { timingSafeEqual: (a: ArrayBuffer, b: ArrayBuffer) => timingSafeEqual(new Uint8Array(a), new Uint8Array(b)) });
  const options = convertV4MiniflareOptions({
    modules: true, compatibilityDate: "2026-11-01", cf: false,
    script: "export default {fetch(){return Response.error()}}", d1Databases: ["DB"],
  });
  const mf = new Miniflare({ ...options, cf: false, telemetry: { enabled: false } });
  try {
    const DB = await mf.getD1Database("DB");
    await applyMigrations(DB, await loadMigrationFilesFromDir(migrations));
    const origin = "https://ledger.example.com";
    const idp = new FakeExternalOAuth();
    const app = createApp({ externalOAuth: idp });
    const env = { DB, PUBLIC_ORIGIN: origin, BOOTSTRAP_SECRET: "synthetic" };
    const request = (url: string, init: RequestInit) => app.fetch(new Request(new URL(url, origin), init), env);
    const headers = { "Content-Type": "application/json", Origin: origin, "Sec-Fetch-Site": "same-origin" };
    const start = await request("/api/auth/bootstrap", { method: "POST", headers,
      body: JSON.stringify({ provider: "github", secret: env.BOOTSTRAP_SECRET }) });
    const callback = idp.authorize((await start.json() as { authorization_url: string }).authorization_url, "demo");
    const auth = await request(callback.href, { headers: { ...headers, Cookie: start.headers.getSetCookie()[0]!.split(";")[0]! } });
    const Cookie = auth.headers.getSetCookie().find(value => value.includes("ledger_session="))!.split(";")[0]!;
    const me = await request("/api/web/me", { headers: { ...headers, Cookie } });
    const session = { ...headers, Cookie, "X-CSRF-Token": (await me.json() as { csrf_token: string }).csrf_token };
    const token = await request("/api/tokens", { method: "POST", headers: session, body: JSON.stringify({ name: "demo" }) });
    const pat = (await token.json() as { token: string }).token;
    const space = (await DB.prepare("SELECT default_space_id FROM users").first<string>("default_space_id"))!;
    async function account(name: string) {
      const res = await request(`/api/spaces/${space}/accounts`, { method: "POST", headers: session,
        body: JSON.stringify({ name, account_kind: "funding_account", funding_subtype: "cash" }) });
      return (await res.json() as { account: { id: string } }).account.id;
    }
    const cash = await account("示例余额");
    const card = await account("示例卡");
    const accounts = { 零钱: cash, 卡甲: card };
    const source_account_id = "demo_wallet";
    const api = client(origin, space, pat, async (url, init) => request(String(url), init!));
    const grants = new Map<string, string>();
    let lostCreate = false, lostChunk = false;
    const upload = async (bill: Awaited<ReturnType<typeof prepare>>, resume: string | undefined, onBatch: (id: string) => void) => {
      const { request_hash, upload_confirmation } = localPreview(bill, origin, space, resume);
      if (!request_hash) throw Error("missing grant");
      if (!grants.has(request_hash)) {
        const response = await request("/api/tokens", { method: "POST", headers: session,
          body: JSON.stringify({ name: "draft", scopes: ["imports:draft"], space_id: space, request_hash }) });
        expect(response.status).toBe(201);
        grants.set(request_hash, (await response.json() as { token: string }).token);
      }
      const draft = client(origin, space, grants.get(request_hash)!, async (url, init) => {
        expect(init?.method).toBe("POST");
        expect(init?.redirect).toBe("error");
        const response = await request(String(url), init!);
        if (!lostCreate && response.ok) {
          lostCreate = true;
          throw Error("lost creation");
        }
        if (String(url).includes("/chunks") && !lostChunk && response.ok) {
          lostChunk = true;
          throw Error("interrupted");
        }
        return response;
      });
      return draft.upload(bill, resume, onBatch, upload_confirmation);
    };
    const finish = async (action: "commit" | "rollback", id: string) =>
      api.finish(action, id, actionConfirmation(action, origin, space, await api.preview(id)));
    const data = Array.from({ length: 51 }, (_, i) => {
      const row = [...ali]; row[9] = "demo_" + i; row[8] = "已关闭"; return row;
    });
    const statement = await prepare("alipay", csv(...data), { source_account_id });
    let id = "";
    await expect(upload(statement, undefined, () => {})).rejects.toThrow("lost creation");
    await expect(upload(statement, undefined, value => { id = value; })).rejects.toThrow("interrupted");
    expect(await DB.prepare("SELECT COUNT(*) AS n FROM import_batches").first("n")).toBe(1);
    expect((await api.preview(id)).row_count).toBe(50);
    const missing = await request(`/api/spaces/${space}/import-batches/${id}/commit`, { method: "POST", headers: session, body: "{}" });
    expect(missing.status).toBe(409);
    await expect(finish("commit", id)).rejects.toThrow("分片完整");
    const original = localPreview(statement, origin, space, id);
    const draft = client(origin, space, grants.get(original.request_hash!)!, async (url, init) => request(String(url), init!));
    const changed = { ...statement, rows: statement.rows.slice(1) };
    await expect(draft.upload(changed, id, () => {}, original.upload_confirmation)).rejects.toThrow("不匹配");
    await expect(draft.upload(changed, id, () => {}, localPreview(changed, origin, space, id).upload_confirmation))
      .rejects.toThrow("409");
    expect((await upload(statement, id, () => {})).row_count).toBe(51);
    expect((await finish("rollback", id)).status).toBe("rolled_back");
    const split = [...wx]; split[8] = "split"; split[9] = "split-order";
    const unknown = [...wx]; unknown[6] = "未知账户";
    const other = await upload(await prepare("wechat", xlsx(unknown, split), { source_account_id, accounts }), undefined, () => {});
    expect((await finish("commit", other.id)).status).toBe("committed");
    expect(await DB.prepare("SELECT COUNT(*) FROM payments WHERE reconcile_status='needs_review'").first("COUNT(*)")).toBe(1);
    expect(await DB.prepare("SELECT SUM(amount_cents) AS total FROM payment_legs").first("total")).toBe(325);
    const transfer = [...ali]; transfer[1] = "账户存取"; transfer[4] = "提现"; transfer[7] = "零钱";
    transfer[5] = "不计收支";
    const zero = [...transfer]; zero[1] = "退款"; zero[8] = "退款成功"; zero[6] = "0.00"; zero[9] = "zero";
    const flow = await prepare("alipay", csv(transfer, zero), {
      source_account_id, accounts, routes: [{ type: "withdrawal", method: "零钱", from: cash, to: card }],
    });
    const flowBatch = await upload(flow, undefined, () => {});
    expect((await api.preview(flowBatch.id)).ignored_count).toBe(1);
    await finish("commit", flowBatch.id);
    expect(await DB.prepare("SELECT transfer_type FROM transfers").first("transfer_type")).toBe("withdrawal");
    expect(await DB.prepare("SELECT COUNT(*) AS n FROM refunds").first("n")).toBe(0);
    // A different file with the same rows exercises cross-batch deduplication even with idempotent creation.
    const repeated = await prepare("alipay", Buffer.concat([csv(transfer, zero), Buffer.from("\r\n")]), {
      source_account_id, accounts, routes: [{ type: "withdrawal", method: "零钱", from: cash, to: card }],
    });
    expect((await upload(repeated, undefined, () => {})).row_count).toBe(0);
    const credit = [...split];
    credit[0] = "46001.5"; credit[1] = "亲属卡退款"; credit[4] = "收入"; credit[6] = "零钱"; credit[8] = "refund_demo";
    const walletB = await prepare("wechat", xlsx(split), { source_account_id: "demo_wallet_b", accounts });
    const walletA = await prepare("wechat", xlsx(split), { source_account_id, accounts });
    expect(walletB.rows[0]!.source_row_key).toEqual(walletA.rows[0]!.source_row_key);
    expect(localPreview(walletB, origin, space).request_hash).not.toBe(localPreview(walletA, origin, space).request_hash);
    const collision = await upload(walletB, undefined, () => {});
    await finish("commit", collision.id);
    expect(await DB.prepare("SELECT disposition,disposition_reason FROM source_records WHERE import_batch_id=?")
      .bind(collision.id).raw()).toEqual([["conflict", "source_account_conflict"]]);
    const creditB = [...credit]; creditB[8] = "refund_demo_b";
    const b = await upload(await prepare("wechat", xlsx(creditB), { source_account_id: "demo_wallet_b", accounts }), undefined, () => {});
    await finish("commit", b.id);
    expect(await DB.prepare("SELECT match_status,candidate_order_item_id FROM refunds").raw()).toEqual([["unmatched", null]]);
    expect(await DB.prepare("SELECT SUM(allocation_frozen) FROM order_items").raw()).toEqual([[0]]);
    const refund = await upload(await prepare("wechat", xlsx(credit), { source_account_id, accounts }), undefined, () => {});
    await finish("commit", refund.id);
    expect(await DB.prepare("SELECT match_status FROM refunds WHERE external_refund_no='refund_demo'").first("match_status"))
      .toBe("matched");
    const separate = [...split]; separate[8] = "another-purchase"; separate[9] = "split";
    const order = await upload(await prepare("wechat", xlsx(separate), { source_account_id, accounts }), undefined, () => {});
    await finish("commit", order.id);
    expect(await DB.prepare("SELECT COUNT(*) FROM payments WHERE external_payment_no IN ('split','another-purchase')")
      .raw()).toEqual([[2]]);
  } finally {
    await mf.dispose();
  }
}, 20000);
