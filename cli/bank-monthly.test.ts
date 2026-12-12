import { timingSafeEqual } from "node:crypto";
import { Miniflare, convertV4MiniflareOptions } from "miniflare";
import { expect, it } from "vitest";
import { createApp } from "../src/app";
import { applyMigrations } from "../src/platform/d1";
import { loadMigrationFilesFromDir } from "../tests/helpers/migrations-loader";
import { FakeExternalOAuth } from "../tests/helpers/fake-external-oauth";
import { uploadBank, uploadPreview, type Mapping } from "./bank/statement.ts";
import { client, localPreview } from "./batches.ts";
import { prepare } from "./statement.ts";
import { ali, csv as alipay } from "./fixtures.ts";

const migrations = "migrations";
it("reconciles approved bank drafts and separately confirms monthly revisions", async () => {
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
    async function post(path: string, body: object, auth = session) {
      const response = await request(path, { method: "POST", headers: auth, body: JSON.stringify(body) });
      expect(response.ok, path + " " + response.status).toBe(true);
      return await response.json() as Record<string, any>;
    }
    const space = (await post("/api/spaces", { name: "Demo" })).id;
    const base = "/api/spaces/" + space;
    const invite = await post(base + "/invites", { role: "member", max_uses: 1,
      expires_at: new Date(Date.now() + 600000).toISOString() });
    const login = await request("/api/auth/login", { method: "POST", headers,
      body: JSON.stringify({ provider: "github", invite_code: invite.code }) });
    const next = idp.authorize((await login.json() as { authorization_url: string }).authorization_url, "reviewer");
    const signed = await request(next.href, { headers: { ...headers, Cookie: login.headers.getSetCookie()[0]!.split(";")[0]! } });
    const reviewerCookie = signed.headers.getSetCookie().find(value => value.includes("ledger_session="))!.split(";")[0]!;
    const who = await request("/api/web/me", { headers: { ...headers, Cookie: reviewerCookie } });
    const reviewer = { ...headers, Cookie: reviewerCookie, "X-CSRF-Token": (await who.json() as { csrf_token: string }).csrf_token };
    const review = (path: string, body: object) => post(base + path, body, reviewer);
    const account = async (name: string) => (await post(base + "/accounts", {
      account_kind: "funding_account", funding_subtype: name, name,
    })).account.id;
    const card = await account("credit_card"), cash = await account("debit_card");
    const jan: Mapping = {
      space_id: space, month: "2026-01", currency: "CNY", source_platform: "bank_demo",
      columns: { date: "day", account: "account", debit: "out", credit: "in", event: "event", reference: "ref",
        shared: "shared", original: "original", peer: "peer" },
      accounts: { A: { source_account_id: "source_a", funding_account_id: card, kind: "credit_card",
        debit: "out", opening_cents: 0, closing_cents: 20000 } },
      events: { pay: "expense", back: "refund", repay: "credit_repayment" },
    };
    const csv = (...rows: string[]) => Buffer.from(["day,account,out,in,event,ref,shared,original,peer", ...rows].join("\n"));
    const purchase = csv("2026-01-01,A,200,,pay,A1,P,,");
    const send = async (url: Parameters<typeof fetch>[0], init?: RequestInit) => request(String(url), init!);
    async function upload(bytes: Buffer, mapping: Mapping, lost = false) {
      const { request_hash, upload_confirmation } = uploadPreview(bytes, mapping, origin);
      expect(upload_confirmation).toBeTruthy();
      const { token } = await post("/api/tokens", { name: "upload", scopes: ["imports:draft"], space_id: space, request_hash });
      const upload = (transport: typeof fetch) => uploadBank(bytes, mapping, origin, upload_confirmation!, token, transport);
      if (lost) {
        const offline = async (): Promise<Response> => { throw Error("unexpected request"); };
        await expect(uploadBank(bytes, mapping, "https://other.example.com", upload_confirmation!, token, offline)).rejects.toThrow("重新");
        await expect(uploadBank(bytes, { ...mapping, space_id: "other" }, origin, upload_confirmation!, token, offline)).rejects.toThrow("重新");
        await expect(uploadBank(Buffer.concat([bytes, Buffer.from("\n")]), mapping, origin, upload_confirmation!, token, offline))
          .rejects.toThrow("重新");
        await expect(upload(async (url, init) => { await send(url, init); throw Error("lost"); })).rejects.toThrow(/无法确认上传结果.*导入审核/);
        await expect(upload(async (url, init) => {
          const response = await send(url, init);
          if (String(url).includes("/chunks") && response.ok) throw Error("lost chunk");
          return response;
        })).rejects.toThrow(/无法确认上传结果.*导入审核/);
      }
      const batch = await upload(send);
      for (const action of ["commit","rollback"]) {
        expect((await request("/api/imports/batches/" + batch.id + "/" + action + "?space_id=" + space,
          { method: "POST", headers: { ...headers, Authorization: "Bearer " + token }, body: "{}" })).status).toBe(403);
      }
      return batch;
    }
    async function approveBatch(id: string) {
      const path = "/import-batches/" + id + "/commit";
      let result = await review(path, {});
      if (result.status === "committing") result = await review(path, {});
      expect(result.status).toBe("committed");
      return result;
    }
    const first = await upload(purchase, jan, true);
    expect(await DB.prepare("SELECT COUNT(*) FROM import_batches").raw()).toEqual([[1]]);
    expect((await review("/monthly/2026-01/preview", {})).after.sources).toHaveLength(0);
    expect((await approveBatch(first.id)).conflict_count).toBe(0);
    const janEvidence = { statements: [
      { account_id: card, opening_cents: 0, debit_cents: 20000, credit_cents: 0, closing_cents: 20000, currency: "CNY", reference: "jan-a" },
      { account_id: cash, opening_cents: 16000, debit_cents: 0, credit_cents: 0, closing_cents: 16000, currency: "CNY", reference: "jan-b" },
    ] };
    const path = "/monthly/2026-01";
    const initial = await review(path + "/preview", janEvidence);
    expect(initial.after).toMatchObject({ bank_balanced: true, total_net_expense_base_cents: 20000 });
    expect((await review(path + "/confirm", { ...janEvidence, preview_hash: initial.preview_hash })).version).toBe(1);
    const replay = await upload(Buffer.concat([purchase, Buffer.from("\n")]), jan);
    expect(replay.row_count).toBe(0);
    await approveBatch(replay.id);
    const feb = structuredClone(jan);
    feb.month = "2026-02";
    Object.assign(feb.accounts.A!, { opening_cents: 20000, closing_cents: 0 });
    feb.accounts.B = { source_account_id: "source_b", funding_account_id: cash, kind: "deposit", debit: "out",
      opening_cents: 16000, closing_cents: 1000 };
    const second = await upload(csv("2026-02-01,A,,50,back,R,REF,A1,", "2026-02-02,A,,150,repay,CA,T,,B",
      "2026-02-02,B,150,,repay,DB,T,,A"), feb);
    expect(second.row_count).toBe(3);
    expect((await approveBatch(second.id)).conflict_count).toBe(0);
    expect(await DB.prepare("SELECT COUNT(*),COUNT(DISTINCT transfer_id) FROM source_record_links WHERE transfer_id IS NOT NULL").raw()).toEqual([[2,1]]);
    expect(await DB.prepare("SELECT allocation_frozen FROM order_items").raw()).toEqual([[1]]);
    const statements = [
      { ...janEvidence.statements[0], opening_cents: 20000, debit_cents: 0, credit_cents: 20000, closing_cents: 0, reference: "feb-a" },
      { ...janEvidence.statements[1], debit_cents: 15000, closing_cents: 1000, reference: "feb-b" },
    ];
    const report = await review("/monthly/2026-02/preview", { statements });
    expect(report.after).toMatchObject({ bank_balanced: true, pending: false, refunds: [{ match_status: "matched" }] });
    expect((await review("/monthly/2026-02/preview", {})).after.bank_balanced).toBe(false);
    const revision = await review(path + "/preview", janEvidence);
    expect(revision).toMatchObject({ before: { version: 1, report: { total_net_expense_base_cents: 20000 } },
      expense_delta_base_cents: -5000, after: { total_net_expense_base_cents: 15000, bank_balanced: true } });
    expect((await review(path + "/confirm", { ...janEvidence, preview_hash: revision.preview_hash })).version).toBe(2);
    expect(await DB.prepare("SELECT version FROM monthly_reports ORDER BY version").raw()).toEqual([[1],[2]]);
    // Same shared payment after refund must remain frozen and never be calibrated.
    const frozen = await upload(csv("2026-01-01,A,200,,pay,A2,P,,"), jan);
    expect((await approveBatch(frozen.id)).conflict_count).toBe(1);
    expect(await DB.prepare("SELECT amount_cents FROM payments").raw()).toEqual([[20000]]);
    expect(await DB.prepare("SELECT allocation_frozen FROM order_items").raw()).toEqual([[1]]);
    // A second bank event with its own number is independent despite the same day and amount.
    const independent = await upload(csv("2026-01-01,A,200,,pay,A3,Q,,"), jan);
    expect((await approveBatch(independent.id)).conflict_count).toBe(0);
    expect(await DB.prepare("SELECT count(*) FROM payments").raw()).toEqual([[2]]);

    const walletRow = [...ali];
    walletRow[7] = "卡甲";
    walletRow[9] = "shared_demo";
    const wallet = await prepare("alipay", alipay(walletRow), { source_account_id: "wallet_demo", accounts: { 卡甲: card } });
    const approval = localPreview(wallet, origin, space);
    const pat = await post("/api/tokens", { name: "wallet", scopes: ["imports:draft"], space_id: space, request_hash: approval.request_hash });
    const walletBatch = await client(origin, space, pat.token, send).upload(wallet, undefined, () => {}, approval.upload_confirmation);
    await approveBatch(walletBatch.id);
    const payment = await DB.prepare("SELECT id FROM payments WHERE external_payment_no='shared_demo'").first<string>("id");
    expect(payment).toBeTruthy();
    const may = structuredClone(jan);
    may.month = "2026-05";
    may.accounts.A!.closing_cents = 120;
    may.evidence = [{ space_id: space, target: payment!, event: "expense", shared: "shared_demo",
      funding_account_id: card, date: "2026-05-01", amount_cents: 120, currency: "CNY" }];
    const statement = csv("2026-05-01,A,1.20,,pay,MA,shared_demo,,");
    const linked = await upload(statement, may);
    expect(linked.row_count).toBe(1);
    expect((await approveBatch(linked.id)).conflict_count).toBe(0);
    expect(await DB.prepare("SELECT COUNT(*) FROM source_record_links WHERE payment_id=?").bind(payment).raw()).toEqual([[2]]);
    const mayReport = await review("/monthly/2026-05/preview", { sources: [{ source_layer: "payer_channel",
      source_platform: "alipay", source_account_id: "wallet_demo", count: 1, amount_cents: 120, currency: "CNY", reference: "m" }] });
    expect(mayReport.after).toMatchObject({ wallet_covered: true, bank_balanced: false, total_net_expense_base_cents: 120 });
    delete may.evidence;
    expect((await upload(statement, may)).row_count).toBe(0);
    may.source_platform = "another_bank_demo";
    const weak = await upload(csv("2026-05-01,A,1.20,,pay,MB,,,"), may);
    expect((await approveBatch(weak.id)).conflict_count).toBe(1);
    expect(await DB.prepare("SELECT count(*) FROM payments").raw()).toEqual([[3]]);
    const income = structuredClone(jan);
    income.month = "2026-06";
    income.accounts = { B: { ...feb.accounts.B!, opening_cents: 0, closing_cents: 100 } };
    income.events.receive = "income";
    const deposit = csv("2026-06-01,B,,1,receive,BI,U,,");
    const incoming = await upload(deposit, income);
    expect((await approveBatch(incoming.id)).conflict_count).toBe(0);
    expect(await DB.prepare("SELECT amount_cents, destination_account_id FROM incomes").raw()).toEqual([[100,cash]]);
    const channel = (await post(base + "/accounts", { account_kind: "payment_channel", name: "Demo Pay" })).account.id;
    function credit(day: string, number: string, refund = false) {
      const row = [...ali];
      row[0] = day + " 12:00:00";
      row[1] = refund ? "退款" : "收入";
      row[5] = "收入";
      row[6] = refund ? "50.00" : "1.00";
      row[7] = refund ? "卡甲" : "卡乙";
      row[8] = refund ? "退款成功" : "交易成功";
      row[9] = number;
      row[10] = refund ? "A1" : "";
      return row;
    }
    async function walletCredits(rows: string[][], replay = false) {
      const bytes = alipay(...rows);
      const bill = await prepare("alipay", replay ? Buffer.concat([bytes, Buffer.from("\r\n")]) : bytes,
        { channel_account_id: channel, source_account_id: "wallet_demo", accounts: { 卡甲: card, 卡乙: cash } });
      const grant = localPreview(bill, origin, space);
      const issued = await post("/api/tokens", { name: "wallet credits", scopes: ["imports:draft"], space_id: space, request_hash: grant.request_hash });
      return client(origin, space, issued.token, send).upload(bill, undefined, () => {}, grant.upload_confirmation);
    }
    const credits = [credit("2026-06-01", "U"), credit("2026-02-01", "REF", true)];
    const reverse = await walletCredits(credits);
    const plans = await DB.prepare("SELECT direction,json_extract(planned_action_json,'$.plan.kind') FROM source_records WHERE import_batch_id=? ORDER BY direction")
      .bind(reverse.id).raw();
    expect.soft(plans).toEqual([["income","linked"],["refund","linked"]]);
    await approveBatch(reverse.id);
    expect.soft((await review("/monthly/2026-06/preview", {})).after).toMatchObject({ total_income_base_cents: 100, pending: false });
    const afterRefund = (await review("/monthly/2026-02/preview", { statements })).after;
    expect.soft(afterRefund).toMatchObject({ total_net_expense_base_cents: 0, pending: false, bank_balanced: true,
      refunds: [{ match_status: "matched" }] });
    expect.soft(afterRefund.balances.find((b: { id: string }) => b.id === card).credit_cents).toBe(20000);
    expect.soft(await DB.prepare("SELECT allocation_frozen FROM order_items WHERE allocation_frozen=1").raw()).toEqual([[1]]);
    const counts = async () => DB.prepare("SELECT (SELECT COUNT(*) FROM incomes), (SELECT COUNT(*) FROM refunds)").raw();
    expect(await counts()).toEqual([[1,1]]);
    expect(await DB.prepare(`SELECT COUNT(DISTINCT income_id),COUNT(DISTINCT refund_id),COUNT(income_id),COUNT(refund_id)
      FROM source_record_links WHERE link_role='primary'`).raw()).toEqual([[1,1,2,2]]);
    const resent = await walletCredits(credits, true);
    expect(resent.row_count).toBe(0);
    await approveBatch(resent.id);
    expect(await counts()).toEqual([[1,1]]);

    // With only date, account and amount (even when a local reference happens
    // to match), preserve both observations as conflicts without posting.
    const suspected = await walletCredits([credit("2026-06-01", "BI"), credit("2026-02-01", "R", true)]);
    expect((await approveBatch(suspected.id)).conflict_count).toBe(2);
    expect(await counts()).toEqual([[1,1]]);
    expect((await review("/monthly/2026-02/preview", { statements })).after).toMatchObject({
      pending: true, bank_balanced: false, total_net_expense_base_cents: 0 });
    expect(await DB.prepare("SELECT allocation_frozen FROM order_items WHERE allocation_frozen=1").raw()).toEqual([[1]]);

    // Wallet first: the bank observations must still reuse both targets.
    const forward = await walletCredits([credit("2026-06-03", "I3"), credit("2026-06-03", "R3", true)]);
    await approveBatch(forward.id);
    const both = structuredClone(income);
    both.accounts.A = { ...jan.accounts.A!, opening_cents: 5000, closing_cents: 0 };
    const bankPair = (day: string) => csv(`2026-06-0${day},B,,1,receive,B${day},I${day},,`,
      `2026-06-0${day},A,,50,back,C${day},R${day},A1,`);
    const evidence = await upload(bankPair("3"), both);
    expect((await approveBatch(evidence.id)).conflict_count).toBe(0);
    const bankReplay = await upload(Buffer.concat([bankPair("3"), Buffer.from("\n")]), both);
    expect(bankReplay.row_count).toBe(0);
    await approveBatch(bankReplay.id);
    expect(await counts()).toEqual([[2,2]]);

    // A bank batch posted between preview and commit cannot silently change
    // the reviewed targets or leave a second credit behind.
    const stale = await walletCredits([credit("2026-06-04", "I4"), credit("2026-06-04", "R4", true)]);
    const intervening = await upload(bankPair("4"), both);
    await approveBatch(intervening.id);
    expect((await approveBatch(stale.id)).conflict_count).toBe(2);
    expect(await counts()).toEqual([[3,3]]);
    expect(await DB.prepare("SELECT disposition,disposition_reason FROM source_records WHERE import_batch_id=?")
      .bind(stale.id).raw()).toEqual([["conflict","bank_evidence_changed"],["conflict","bank_evidence_changed"]]);
    const changed = csv("2026-06-02,B,,1,receive,BJ,V,,");
    const view = uploadPreview(changed, income, origin);
    const revoked = await post("/api/tokens", { name: "revoked", scopes: ["imports:draft"], space_id: space, request_hash: view.request_hash });
    expect((await request("/api/tokens/" + revoked.id, { method: "DELETE", headers: session })).ok).toBe(true);
    await expect(uploadBank(changed, income, origin, view.upload_confirmation!, revoked.token, send)).rejects.toThrow("401");
  } finally {
    await mf.dispose();
  }
}, 30000);
