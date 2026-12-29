import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { expect, it } from "vitest";
import { createApp } from "../src/app";
import { computeRequestHashSync } from "../src/ledger/idempotency";
import type { LedgerEnv } from "../src/env";
import { FileObjectStore } from "../src/platform/object-store";
import { applyMigrations, LedgerDb, loadMigrationsFromDir } from "../src/platform/sqlite";
import { actionConfirmation, client, localPreview } from "./batches.ts";
import { ali, csv, wx, xlsx } from "./fixtures.ts";
import { prepare } from "./statement.ts";

it("uploads through imports:draft, retries lost creation and chunk replies, cleans objects on rollback, and reviews separately", async () => {
  const temp = mkdtempSync(join(tmpdir(), "ledger-m2-"));
  const db = LedgerDb.open(":memory:");
  const objects = new FileObjectStore(join(temp, "objects"));
  try {
    applyMigrations(db, loadMigrationsFromDir("migrations"));
    const origin = "https://ledger.example.com";
    const app = createApp();
    const env: LedgerEnv = {
      DB: db,
      OBJECTS: objects,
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
        body: JSON.stringify({ name, account_kind: "funding_account", funding_subtype: "cash" }),
      });
      return ((await res.json()) as { account: { id: string } }).account.id;
    }
    const cash = await account("示例余额");
    const card = await account("示例卡");
    const accounts = { 零钱: cash, 卡甲: card };
    const source_account_id = "demo_wallet";
    const api = client(origin, space, pat, async (url, init) => request(String(url), init!));
    const grants = new Map<string, string>();
    let lostCreate = false;
    let lostChunk = false;
    const upload = async (bill: Awaited<ReturnType<typeof prepare>>, resume: string | undefined, onBatch: (id: string) => void) => {
      const { request_hash, upload_confirmation } = localPreview(bill, origin, space, resume);
      if (!request_hash) throw Error("missing grant");
      if (!grants.has(request_hash)) {
        const response = await request("/api/tokens", {
          method: "POST",
          headers: session,
          body: JSON.stringify({ name: "draft", scopes: ["imports:draft"], space_id: space, request_hash }),
        });
        expect(response.status).toBe(201);
        grants.set(request_hash, ((await response.json()) as { token: string }).token);
      }
      const draft = client(origin, space, grants.get(request_hash)!, async (url, init) => {
        expect(init?.method).toBe(String(url).includes("/original?") ? "PUT" : "POST");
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
    const finish = async (action: "commit" | "rollback", id: string) => {
      if (action === "rollback") {
        return api.finish(action, id, actionConfirmation(action, origin, space, await api.preview(id)));
      }
      for (let i = 0; i < 1000; i += 1) {
        const res = await request(`/api/spaces/${space}/import-batches/${id}/commit`, {
          method: "POST",
          headers: session,
          body: JSON.stringify({ batch_size: 50 }),
        });
        expect(res.status, await res.clone().text()).toBe(200);
        const batch = (await res.json()) as { status: string };
        if (batch.status === "committed") return batch;
        expect(batch.status).toBe("committing");
      }
      throw new Error("commit did not reach committed");
    };

    const data = Array.from({ length: 51 }, (_, i) => {
      const row = [...ali];
      row[9] = "demo_" + i;
      row[8] = "已关闭";
      return row;
    });
    const statement = await prepare("alipay", csv(...data), { source_account_id });
    let id = "";
    await expect(upload(statement, undefined, () => {})).rejects.toThrow("lost creation");
    await expect(upload(statement, undefined, (value) => { id = value; })).rejects.toThrow("interrupted");
    expect(db.value<number>("SELECT COUNT(*) AS n FROM import_batches", "n")).toBe(1);
    expect((await api.preview(id)).row_count).toBe(50);
    const missing = await request(`/api/spaces/${space}/import-batches/${id}/commit`, {
      method: "POST",
      headers: session,
      body: "{}",
    });
    expect(missing.status).toBe(409);
    await expect(api.finish("commit", id, actionConfirmation("commit", origin, space, await api.preview(id)))).rejects.toThrow("分片完整");
    const original = localPreview(statement, origin, space, id);
    const draft = client(origin, space, grants.get(original.request_hash!)!, async (url, init) => request(String(url), init!));
    const changed = { ...statement, rows: statement.rows.slice(1) };
    await expect(draft.upload(changed, id, () => {}, original.upload_confirmation)).rejects.toThrow("不匹配");
    await expect(draft.upload(changed, id, () => {}, localPreview(changed, origin, space, id).upload_confirmation)).rejects.toThrow("409");
    expect((await upload(statement, id, () => {})).row_count).toBe(51);
    expect(objects.stat(statement.hash)).not.toBeNull();
    objects.delete(statement.hash);
    const blocked = await request(`/api/spaces/${space}/import-batches/${id}/commit`, {
      method: "POST", headers: session, body: "{}",
    });
    expect(blocked.status).toBe(409);
    expect(await blocked.json()).toMatchObject({ error: "import_original_missing" });
    expect((await api.preview(id)).status).toBe("draft");
    objects.put(statement.original);
    expect((await finish("rollback", id)).status).toBe("rolled_back");
    // L-10: Rolling back immediately cleans up the unreferenced original object file on disk.
    expect(objects.stat(statement.hash)).toBeNull();

    const split = [...wx];
    split[8] = "split";
    split[9] = "split-order";
    const unknown = [...wx];
    unknown[6] = "未知账户";
    const other = await upload(await prepare("wechat", xlsx(unknown, split), { source_account_id, accounts }), undefined, () => {});
    await expect(api.finish("commit", other.id, actionConfirmation("commit", origin, space, await api.preview(other.id)))).rejects.toThrow("403");
    expect((await finish("commit", other.id)).status).toBe("committed");
    expect(db.value<number>("SELECT COUNT(*) AS n FROM payments WHERE reconcile_status='needs_review'", "n")).toBe(1);
    expect(db.value<number>("SELECT SUM(amount_cents) AS total FROM payment_legs", "total")).toBe(325);

    const transfer = [...ali];
    transfer[1] = "账户存取";
    transfer[4] = "提现";
    transfer[7] = "零钱";
    transfer[5] = "不计收支";
    const zero = [...transfer];
    zero[1] = "退款";
    zero[8] = "退款成功";
    zero[6] = "0.00";
    zero[9] = "zero";
    const flow = await prepare("alipay", csv(transfer, zero), {
      source_account_id,
      accounts,
      routes: [{ type: "withdrawal", method: "零钱", from: cash, to: card }],
    });
    const flowBatch = await upload(flow, undefined, () => {});
    expect((await api.preview(flowBatch.id)).ignored_count).toBe(1);
    await finish("commit", flowBatch.id);
    expect(db.value<string>("SELECT transfer_type FROM transfers", "transfer_type")).toBe("withdrawal");
    expect(db.value<number>("SELECT COUNT(*) AS n FROM refunds", "n")).toBe(0);

    const repeated = await prepare("alipay", Buffer.concat([csv(transfer, zero), Buffer.from("\r\n")]), {
      source_account_id,
      accounts,
      routes: [{ type: "withdrawal", method: "零钱", from: cash, to: card }],
    });
    expect((await upload(repeated, undefined, () => {})).row_count).toBe(0);

    const credit = [...split];
    credit[0] = "46001.5";
    credit[1] = "亲属卡退款";
    credit[4] = "收入";
    credit[6] = "零钱";
    credit[8] = "refund_demo";
    const walletB = await prepare("wechat", xlsx(split), { source_account_id: "demo_wallet_b", accounts });
    const walletA = await prepare("wechat", xlsx(split), { source_account_id, accounts });
    expect(walletB.rows[0]!.source_row_key).toEqual(walletA.rows[0]!.source_row_key);
    expect(localPreview(walletB, origin, space).request_hash).not.toBe(localPreview(walletA, origin, space).request_hash);
    const collision = await upload(walletB, undefined, () => {});
    await finish("commit", collision.id);
    expect(
      db.all<{ disposition: string; disposition_reason: string }>(
        "SELECT disposition, disposition_reason FROM source_records WHERE import_batch_id = ?",
        collision.id,
      ),
    ).toEqual([{ disposition: "conflict", disposition_reason: "source_account_conflict" }]);

    const creditB = [...credit];
    creditB[8] = "refund_demo_b";
    const b = await upload(await prepare("wechat", xlsx(creditB), { source_account_id: "demo_wallet_b", accounts }), undefined, () => {});
    await finish("commit", b.id);
    expect(db.all("SELECT match_status, candidate_order_item_id FROM refunds")).toEqual([
      { match_status: "unmatched", candidate_order_item_id: null },
    ]);
    expect(db.value<number>("SELECT SUM(allocation_frozen) AS n FROM order_items", "n")).toBe(0);

    const refund = await upload(await prepare("wechat", xlsx(credit), { source_account_id, accounts }), undefined, () => {});
    await finish("commit", refund.id);
    expect(db.value<string>("SELECT match_status FROM refunds WHERE external_refund_no='refund_demo'", "match_status")).toBe(
      "matched",
    );

    const separate = [...split];
    separate[8] = "another-purchase";
    separate[9] = "split";
    const order = await upload(await prepare("wechat", xlsx(separate), { source_account_id, accounts }), undefined, () => {});
    await finish("commit", order.id);
    expect(
      db.value<number>(
        "SELECT COUNT(*) AS n FROM payments WHERE external_payment_no IN ('split','another-purchase')",
        "n",
      ),
    ).toBe(2);

    // Simulate a pre-upgrade digest that still includes the exact Excel serial.
    const resaved = [...separate];
    resaved[0] = "46000.500000001";
    const reimport = async () => upload(await prepare("wechat", xlsx(resaved), { source_account_id, accounts }), undefined, () => {});
    expect((await reimport()).row_count).toBe(0);
    const { source_row_key, source_updated_at, ...legacy } = (await prepare("wechat", xlsx(separate), { source_account_id, accounts })).rows[0]!;
    db.run("UPDATE source_records SET source_digest = ? WHERE external_trade_no = 'another-purchase'", computeRequestHashSync(legacy));
    resaved[0] = "46000.499999999";
    expect((await reimport()).row_count).toBe(0);
    expect(db.get(`SELECT json_extract(raw_payload_json, '$.交易时间') AS serial FROM source_records
      WHERE external_trade_no = 'another-purchase'`)).toEqual({ serial: "46000.5" });
    for (const [column, value, reason] of [
      [0, "46000.500012", "source_content_changed"],
      [10, "示例备注", "source_content_changed"],
      [7, "交易关闭", "source_status_changed"],
      [5, "4.25", "source_amount_conflict"],
    ] as const) {
      resaved[column] = value;
      const changed = await reimport();
      await finish("commit", changed.id);
      expect(db.get("SELECT disposition, disposition_reason FROM source_records WHERE import_batch_id = ?", changed.id))
        .toEqual({ disposition: "conflict", disposition_reason: reason });
      resaved[column] = separate[column]!;
    }
  } finally {
    db.close();
    rmSync(temp, { recursive: true, force: true });
  }
}, 20000);
