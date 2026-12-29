import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { expect, it } from "vitest";
import { createApp } from "../src/app";
import type { LedgerEnv } from "../src/env";
import { FileObjectStore } from "../src/platform/object-store";
import { applyMigrations, LedgerDb, loadMigrationsFromDir } from "../src/platform/sqlite";
import { uploadBank, uploadPreview, type Mapping } from "./bank/statement.ts";
import { client, localPreview, requestHash } from "./batches.ts";
import { ali, csv as alipay } from "./fixtures.ts";
import { sha } from "./hash.ts";
import { prepare } from "./statement.ts";
import { resolveBankFormFx } from "../web/ux-helpers.ts";

it("reconciles approved bank drafts and separately confirms monthly revisions", async () => {
  const temp = mkdtempSync(join(tmpdir(), "ledger-bank-monthly-"));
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

    async function post(path: string, body: object, auth = session) {
      const response = await request(path, { method: "POST", headers: auth, body: JSON.stringify(body) });
      expect(response.ok, path + " " + response.status).toBe(true);
      return (await response.json()) as Record<string, any>;
    }

    const space = (await post("/api/spaces", { name: "Demo" })).id;
    const base = "/api/spaces/" + space;
    const invite = await post(base + "/invites", {
      role: "member",
      max_uses: 1,
      expires_at: new Date(Date.now() + 600000).toISOString(),
    });
    const login = await request("/api/auth/login", {
      method: "POST",
      headers,
      body: JSON.stringify({ username: "reviewer", password: "synthetic-password", invite_code: invite.code }),
    });
    const reviewerCookie = login.headers.getSetCookie().find((value) => value.includes("ledger_session="))!.split(";")[0]!;
    const who = await request("/api/web/me", { headers: { ...headers, Cookie: reviewerCookie } });
    const reviewer = { ...headers, Cookie: reviewerCookie, "X-CSRF-Token": ((await who.json()) as { csrf_token: string }).csrf_token };
    const review = (path: string, body: object) => post(base + path, body, reviewer);
    const account = async (name: string) =>
      (await post(base + "/accounts", { account_kind: "funding_account", funding_subtype: name, name })).account.id;
    const card = await account("credit_card");
    const cash = await account("debit_card");

    const jan: Mapping = {
      space_id: space,
      month: "2026-01",
      currency: "CNY",
      source_platform: "bank_demo",
      columns: {
        date: "day",
        account: "account",
        debit: "out",
        credit: "in",
        event: "event",
        reference: "ref",
        shared: "shared",
        original: "original",
        peer: "peer",
      },
      accounts: {
        A: {
          source_account_id: "source_a",
          funding_account_id: card,
          kind: "credit_card",
          debit: "out",
          opening_cents: 0,
          closing_cents: 20000,
        },
      },
      events: { pay: "expense", back: "refund", repay: "credit_repayment" },
    };
    const csv = (...rows: string[]) => Buffer.from(["day,account,out,in,event,ref,shared,original,peer", ...rows].join("\n"));
    const purchase = csv("2026-01-01,A,200,,pay,A1,P,,");
    const send = async (url: Parameters<typeof fetch>[0], init?: RequestInit) => request(String(url), init!);

    async function upload(bytes: Buffer, mapping: Mapping, lost = false) {
      const { request_hash, upload_confirmation } = uploadPreview(bytes, mapping, origin);
      expect(upload_confirmation).toBeTruthy();
      const { token } = await post("/api/tokens", {
        name: "upload",
        scopes: ["imports:draft"],
        space_id: space,
        request_hash,
      });
      const uploadFn = (transport: typeof fetch) =>
        uploadBank(bytes, mapping, origin, upload_confirmation!, token, transport);
      if (lost) {
        const offline = async (): Promise<Response> => {
          throw Error("unexpected request");
        };
        await expect(uploadBank(bytes, mapping, "https://other.example.com", upload_confirmation!, token, offline)).rejects.toThrow("重新");
        await expect(uploadBank(bytes, { ...mapping, space_id: "other" }, origin, upload_confirmation!, token, offline)).rejects.toThrow("重新");
        await expect(uploadBank(Buffer.concat([bytes, Buffer.from("\n")]), mapping, origin, upload_confirmation!, token, offline)).rejects.toThrow("重新");
        await expect(uploadFn(async (url, init) => { await send(url, init); throw Error("lost"); })).rejects.toThrow(/无法确认上传结果.*导入审核/);
        await expect(
          uploadFn(async (url, init) => {
            const response = await send(url, init);
            if (String(url).includes("/chunks") && response.ok) throw Error("lost chunk");
            return response;
          }),
        ).rejects.toThrow(/无法确认上传结果.*导入审核/);
      }
      const batch = await uploadFn(send);
      for (const action of ["commit", "rollback"]) {
        expect(
          (
            await request("/api/imports/batches/" + batch.id + "/" + action + "?space_id=" + space, {
              method: "POST",
              headers: { ...headers, Authorization: "Bearer " + token },
              body: "{}",
            })
          ).status,
        ).toBe(403);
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
    expect(db.value<number>("SELECT COUNT(*) AS n FROM import_batches", "n")).toBe(1);
    expect((await review("/monthly/2026-01/preview", {})).after.sources).toHaveLength(0);
    expect((await approveBatch(first.id)).conflict_count).toBe(0);

    const janEvidence = {
      statements: [
        { account_id: card, opening_cents: 0, debit_cents: 20000, credit_cents: 0, closing_cents: 20000, currency: "CNY", reference: "jan-a" },
        { account_id: cash, opening_cents: 16000, debit_cents: 0, credit_cents: 0, closing_cents: 16000, currency: "CNY", reference: "jan-b" },
      ],
    };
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
    feb.accounts.B = {
      source_account_id: "source_b",
      funding_account_id: cash,
      kind: "deposit",
      debit: "out",
      opening_cents: 16000,
      closing_cents: 1000,
    };
    const second = await upload(
      csv("2026-02-01,A,,50,back,R,REF,A1,", "2026-02-02,A,,150,repay,CA,T,,B", "2026-02-02,B,150,,repay,DB,T,,A"),
      feb,
    );
    expect(second.row_count).toBe(3);
    expect((await approveBatch(second.id)).conflict_count).toBe(0);
    expect(
      db.get("SELECT COUNT(*) AS links, COUNT(DISTINCT transfer_id) AS transfers FROM source_record_links WHERE transfer_id IS NOT NULL"),
    ).toEqual({ links: 2, transfers: 1 });
    expect(db.all("SELECT allocation_frozen FROM order_items")).toEqual([{ allocation_frozen: 1 }]);

    const statements = [
      { ...janEvidence.statements[0], opening_cents: 20000, debit_cents: 0, credit_cents: 20000, closing_cents: 0, reference: "feb-a" },
      { ...janEvidence.statements[1], debit_cents: 15000, closing_cents: 1000, reference: "feb-b" },
    ];
    const report = await review("/monthly/2026-02/preview", { statements });
    expect(report.after).toMatchObject({ bank_balanced: true, pending: false, refunds: [{ match_status: "matched" }] });
    expect((await review("/monthly/2026-02/preview", {})).after.bank_balanced).toBe(false);

    const revision = await review(path + "/preview", janEvidence);
    expect(revision).toMatchObject({
      before: { version: 1, report: { total_net_expense_base_cents: 20000 } },
      expense_delta_base_cents: -5000,
      after: { total_net_expense_base_cents: 15000, bank_balanced: true },
    });
    expect((await review(path + "/confirm", { ...janEvidence, preview_hash: revision.preview_hash })).version).toBe(2);
    expect(db.all("SELECT version FROM monthly_reports ORDER BY version")).toEqual([{ version: 1 }, { version: 2 }]);

    const frozen = await upload(csv("2026-01-01,A,200,,pay,A2,P,,"), jan);
    expect((await approveBatch(frozen.id)).conflict_count).toBe(1);
    expect(db.all("SELECT amount_cents FROM payments")).toEqual([{ amount_cents: 20000 }]);
    expect(db.all("SELECT allocation_frozen FROM order_items")).toEqual([{ allocation_frozen: 1 }]);

    const independent = await upload(csv("2026-01-01,A,200,,pay,A3,Q,,"), jan);
    expect((await approveBatch(independent.id)).conflict_count).toBe(0);
    expect(db.value<number>("SELECT count(*) AS n FROM payments", "n")).toBe(2);

    const walletRow = [...ali];
    walletRow[7] = "卡甲";
    walletRow[9] = "shared_demo";
    const wallet = await prepare("alipay", alipay(walletRow), { source_account_id: "wallet_demo", accounts: { 卡甲: card } });
    const approval = localPreview(wallet, origin, space);
    const pat = await post("/api/tokens", {
      name: "wallet",
      scopes: ["imports:draft"],
      space_id: space,
      request_hash: approval.request_hash,
    });
    const walletBatch = await client(origin, space, pat.token, send).upload(
      wallet,
      undefined,
      () => {},
      approval.upload_confirmation,
    );
    await approveBatch(walletBatch.id);
    const payment = db.value<string>("SELECT id FROM payments WHERE external_payment_no='shared_demo'", "id");
    expect(payment).toBeTruthy();

    const may = structuredClone(jan);
    may.month = "2026-05";
    may.accounts.A!.closing_cents = 120;
    may.evidence = [
      {
        space_id: space,
        target: payment!,
        event: "expense",
        shared: "shared_demo",
        funding_account_id: card,
        date: "2026-05-01",
        amount_cents: 120,
        currency: "CNY",
      },
    ];
    const statement = csv("2026-05-01,A,1.20,,pay,MA,shared_demo,,");
    const linked = await upload(statement, may);
    expect(linked.row_count).toBe(1);
    expect((await approveBatch(linked.id)).conflict_count).toBe(0);
    expect(db.value<number>("SELECT COUNT(*) AS n FROM source_record_links WHERE payment_id = ?", "n", payment!)).toBe(2);

    const mayReport = await review("/monthly/2026-05/preview", {
      sources: [
        {
          source_layer: "payer_channel",
          source_platform: "alipay",
          source_account_id: "wallet_demo",
          count: 1,
          amount_cents: 120,
          currency: "CNY",
          reference: "m",
        },
      ],
    });
    expect(mayReport.after).toMatchObject({ wallet_covered: true, bank_balanced: false, total_net_expense_base_cents: 120 });
    delete may.evidence;
    expect((await upload(statement, may)).row_count).toBe(0);
    may.source_platform = "another_bank_demo";
    const weak = await upload(csv("2026-05-01,A,1.20,,pay,MB,,,"), may);
    expect((await approveBatch(weak.id)).conflict_count).toBe(1);
    expect(db.value<number>("SELECT count(*) AS n FROM payments", "n")).toBe(3);

    const income = structuredClone(jan);
    income.month = "2026-06";
    income.accounts = { B: { ...feb.accounts.B!, opening_cents: 0, closing_cents: 100 } };
    income.events.receive = "income";
    const deposit = csv("2026-06-01,B,,1,receive,BI,U,,");
    const incoming = await upload(deposit, income);
    expect((await approveBatch(incoming.id)).conflict_count).toBe(0);
    expect(db.all("SELECT amount_cents, destination_account_id FROM incomes")).toEqual([
      { amount_cents: 100, destination_account_id: cash },
    ]);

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
      const bill = await prepare(
        "alipay",
        replay ? Buffer.concat([bytes, Buffer.from("\r\n")]) : bytes,
        { channel_account_id: channel, source_account_id: "wallet_demo", accounts: { 卡甲: card, 卡乙: cash } },
      );
      const grant = localPreview(bill, origin, space);
      const issued = await post("/api/tokens", {
        name: "wallet credits",
        scopes: ["imports:draft"],
        space_id: space,
        request_hash: grant.request_hash,
      });
      return client(origin, space, issued.token, send).upload(bill, undefined, () => {}, grant.upload_confirmation);
    }

    const credits = [credit("2026-06-01", "U"), credit("2026-02-01", "REF", true)];
    const reverse = await walletCredits(credits);
    const plans = db.all(
      "SELECT direction, json_extract(planned_action_json,'$.plan.kind') AS kind FROM source_records WHERE import_batch_id=? ORDER BY direction",
      reverse.id,
    );
    expect.soft(plans).toEqual([
      { direction: "income", kind: "linked" },
      { direction: "refund", kind: "linked" },
    ]);
    await approveBatch(reverse.id);
    expect.soft((await review("/monthly/2026-06/preview", {})).after).toMatchObject({
      total_income_base_cents: 100,
      pending: false,
    });
    const afterRefund = (await review("/monthly/2026-02/preview", { statements })).after;
    expect.soft(afterRefund).toMatchObject({
      total_net_expense_base_cents: 0,
      pending: false,
      bank_balanced: true,
      refunds: [{ match_status: "matched" }],
    });
    expect.soft(afterRefund.balances.find((b: { id: string }) => b.id === card).credit_cents).toBe(20000);
    expect.soft(db.all("SELECT allocation_frozen FROM order_items WHERE allocation_frozen=1")).toEqual([
      { allocation_frozen: 1 },
    ]);
    const counts = () =>
      db.get("SELECT (SELECT COUNT(*) FROM incomes) AS incomes, (SELECT COUNT(*) FROM refunds) AS refunds");
    expect(counts()).toEqual({ incomes: 1, refunds: 1 });
    expect(
      db.get(
        `SELECT COUNT(DISTINCT income_id) AS di, COUNT(DISTINCT refund_id) AS dr, COUNT(income_id) AS ci, COUNT(refund_id) AS cr
         FROM source_record_links WHERE link_role='primary'`,
      ),
    ).toEqual({ di: 1, dr: 1, ci: 2, cr: 2 });

    const resent = await walletCredits(credits, true);
    expect(resent.row_count).toBe(0);
    await approveBatch(resent.id);
    expect(counts()).toEqual({ incomes: 1, refunds: 1 });

    const suspected = await walletCredits([credit("2026-06-01", "BI"), credit("2026-02-01", "R", true)]);
    expect((await approveBatch(suspected.id)).conflict_count).toBe(2);
    expect(counts()).toEqual({ incomes: 1, refunds: 1 });
    expect((await review("/monthly/2026-02/preview", { statements })).after).toMatchObject({
      pending: true,
      bank_balanced: false,
      total_net_expense_base_cents: 0,
    });
    expect(db.all("SELECT allocation_frozen FROM order_items WHERE allocation_frozen=1")).toEqual([
      { allocation_frozen: 1 },
    ]);

    const forward = await walletCredits([credit("2026-06-03", "I3"), credit("2026-06-03", "R3", true)]);
    await approveBatch(forward.id);
    const both = structuredClone(income);
    both.accounts.A = { ...jan.accounts.A!, opening_cents: 5000, closing_cents: 0 };
    const bankPair = (day: string) =>
      csv(`2026-06-0${day},B,,1,receive,B${day},I${day},,`, `2026-06-0${day},A,,50,back,C${day},R${day},A1,`);
    const evidence = await upload(bankPair("3"), both);
    expect((await approveBatch(evidence.id)).conflict_count).toBe(0);
    const bankReplay = await upload(Buffer.concat([bankPair("3"), Buffer.from("\n")]), both);
    expect(bankReplay.row_count).toBe(0);
    await approveBatch(bankReplay.id);
    expect(counts()).toEqual({ incomes: 2, refunds: 2 });

    const stale = await walletCredits([credit("2026-06-04", "I4"), credit("2026-06-04", "R4", true)]);
    const intervening = await upload(bankPair("4"), both);
    await approveBatch(intervening.id);
    expect((await approveBatch(stale.id)).conflict_count).toBe(2);
    expect(counts()).toEqual({ incomes: 3, refunds: 3 });
    expect(
      db.all("SELECT disposition, disposition_reason FROM source_records WHERE import_batch_id=?", stale.id),
    ).toEqual([
      { disposition: "conflict", disposition_reason: "bank_evidence_changed" },
      { disposition: "conflict", disposition_reason: "bank_evidence_changed" },
    ]);

    const changed = csv("2026-06-02,B,,1,receive,BJ,V,,");
    const view = uploadPreview(changed, income, origin);
    const revoked = await post("/api/tokens", {
      name: "revoked",
      scopes: ["imports:draft"],
      space_id: space,
      request_hash: view.request_hash,
    });
    expect((await request("/api/tokens/" + revoked.id, { method: "DELETE", headers: session })).ok).toBe(true);
    await expect(uploadBank(changed, income, origin, view.upload_confirmation!, revoked.token, send)).rejects.toThrow("401");
  } finally {
    db.close();
    rmSync(temp, { recursive: true, force: true });
  }
}, 30000);

it("supports foreign-currency (USD) bank CSV preview, chunk upload, and commit in both USD and CNY spaces", async () => {
  const temp = mkdtempSync(join(tmpdir(), "ledger-bank-fx-"));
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
      BOOTSTRAP_INVITE_CODE: "synthetic-bootstrap-for-fx-local-testing",
    };
    const request = (url: string, init: RequestInit) => app.fetch(new Request(new URL(url, origin), init), env);
    const send = async (url: Parameters<typeof fetch>[0], init?: RequestInit) => request(String(url), init!);
    const headers = { "Content-Type": "application/json", Origin: origin, "Sec-Fetch-Site": "same-origin" };

    const start = await request("/api/auth/bootstrap", {
      method: "POST",
      headers,
      body: JSON.stringify({
        username: "demofx",
        password: "synthetic-password-fx",
        invite_code: env.BOOTSTRAP_INVITE_CODE,
      }),
    });
    expect(start.ok, "bootstrap " + start.status).toBe(true);
    const Cookie = start.headers.getSetCookie().find((v) => v.includes("ledger_session="))!.split(";")[0]!;
    const me = await request("/api/web/me", { headers: { ...headers, Cookie } });
    const session = { ...headers, Cookie, "X-CSRF-Token": ((await me.json()) as { csrf_token: string }).csrf_token };
    // PAT creation is behind the 10-minute Reauth window.
    expect((await request("/api/auth/reauth", { method: "POST", headers: session, body: JSON.stringify({ password: "synthetic-password-fx" }) })).status).toBe(200);

    async function post(path: string, body: object) {
      const response = await request(path, { method: "POST", headers: session, body: JSON.stringify(body) });
      expect(response.ok, path + " " + response.status).toBe(true);
      return (await response.json()) as Record<string, any>;
    }

    // 1. Cross-base-currency: USD card + USD debit repayment in a CNY space (using fx_rate_num/den and base_amount)
    const cnySpace = (await post("/api/spaces", { name: "CNY Space", base_currency: "CNY" })).id as string;
    const cnyBase = "/api/spaces/" + cnySpace;
    const usdCard = (
      await post(cnyBase + "/accounts", {
        account_kind: "funding_account",
        funding_subtype: "credit_card",
        name: "USD Visa",
        currency: "USD",
      })
    ).account.id as string;
    const usdChecking = (
      await post(cnyBase + "/accounts", {
        account_kind: "funding_account",
        funding_subtype: "debit_card",
        name: "USD Checking",
        currency: "USD",
      })
    ).account.id as string;
    const cnyCard = (
      await post(cnyBase + "/accounts", {
        account_kind: "funding_account",
        funding_subtype: "credit_card",
        name: "CNY Card",
        currency: "CNY",
      })
    ).account.id as string;

    const fxCsv = Buffer.from(
      [
        "day,account,out,in,event,ref,shared,peer,currency,base_amount",
        "2026-03-01,UCard,25.00,,pay,U1,,,USD,180.00",
        "2026-03-02,UCard,,10.00,repay,U2,REP1,UChk,USD,",
        "2026-03-02,UChk,10.00,,repay,U3,REP1,UCard,USD,",
      ].join("\n"),
    );
    const fxMap: Mapping = {
      space_id: cnySpace,
      source_platform: "us_bank",
      month: "2026-03",
      currency: "USD",
      fx_rate_num: 720,
      fx_rate_den: 100,
      columns: {
        date: "day",
        account: "account",
        debit: "out",
        credit: "in",
        event: "event",
        reference: "ref",
        shared: "shared",
        peer: "peer",
        currency: "currency",
        base_amount: "base_amount",
      },
      accounts: {
        UCard: {
          source_account_id: "us_card_1",
          funding_account_id: usdCard,
          kind: "credit_card",
          debit: "out",
          opening_cents: 0,
          closing_cents: 1500,
        },
        UChk: {
          source_account_id: "us_chk_1",
          funding_account_id: usdChecking,
          kind: "deposit",
          debit: "out",
          opening_cents: 5000,
          closing_cents: 4000,
        },
      },
      events: { pay: "expense", repay: "credit_repayment" },
    };

    const fxPreview = uploadPreview(fxCsv, fxMap, origin);
    expect(fxPreview.upload_confirmation).toBeTruthy();
    expect(fxPreview.summary.currency).toBe("USD");
    const fxToken = (
      await post("/api/tokens", {
        name: "usd-bank-upload",
        scopes: ["imports:draft"],
        space_id: cnySpace,
        request_hash: fxPreview.request_hash,
      })
    ).token as string;
    const fxBatch = await uploadBank(fxCsv, fxMap, origin, fxPreview.upload_confirmation!, fxToken, send);
    expect(fxBatch.row_count).toBe(3);

    const committedFx = await post(cnyBase + "/import-batches/" + fxBatch.id + "/commit", {});
    expect(committedFx.status).toBe("committed");
    expect(committedFx.conflict_count).toBe(0);

    const payment = db.get<{ currency: string; amount_cents: number; base_amount_cents: number; fx_source: string }>(
      "SELECT currency, amount_cents, base_amount_cents, fx_source FROM payments WHERE space_id = ?",
      cnySpace,
    );
    expect(payment).toEqual({
      currency: "USD",
      amount_cents: 2500,
      base_amount_cents: 18000,
      fx_source: "actual_settlement",
    });

    const transfer = db.get<{ currency: string; amount_cents: number; base_amount_cents: number; fx_source: string }>(
      "SELECT currency, amount_cents, base_amount_cents, fx_source FROM transfers WHERE space_id = ?",
      cnySpace,
    );
    expect(transfer).toEqual({
      currency: "USD",
      amount_cents: 1000,
      base_amount_cents: 7200,
      fx_source: "manual_ratio",
    });

    // Reject USD CSV targeting a CNY card (400 invalid_bank_account)
    const mismatchedMap: Mapping = {
      space_id: cnySpace,
      source_platform: "us_bank_bad",
      month: "2026-03",
      currency: "USD",
      fx_rate_num: 720,
      fx_rate_den: 100,
      columns: { date: "day", account: "account", debit: "out", credit: "in", event: "event", reference: "ref" },
      accounts: {
        BadCard: {
          source_account_id: "bad_card",
          funding_account_id: cnyCard,
          kind: "credit_card",
          debit: "out",
          opening_cents: 0,
          closing_cents: 1000,
        },
      },
      events: { pay: "expense" },
    };
    const badCsv = Buffer.from(["day,account,out,in,event,ref", "2026-03-05,BadCard,10.00,,pay,BAD1"].join("\n"));
    const badPrev = uploadPreview(badCsv, mismatchedMap, origin);
    const badToken = (
      await post("/api/tokens", {
        name: "bad-currency",
        scopes: ["imports:draft"],
        space_id: cnySpace,
        request_hash: badPrev.request_hash,
      })
    ).token as string;
    await expect(uploadBank(badCsv, mismatchedMap, origin, badPrev.upload_confirmation!, badToken, send)).rejects.toThrow(
      /400/,
    );

    // 2. Same-currency non-CNY space (USD space + USD card, no FX fields needed)
    const usdSpace = (await post("/api/spaces", { name: "USD Space", base_currency: "USD" })).id as string;
    const usdBase = "/api/spaces/" + usdSpace;
    const nativeUsdCard = (
      await post(usdBase + "/accounts", {
        account_kind: "funding_account",
        funding_subtype: "credit_card",
        name: "Native USD Card",
        currency: "USD",
      })
    ).account.id as string;
    const nativeCsv = Buffer.from(["day,account,out,in,event,ref", "2026-04-01,NCard,42.50,,pay,N1"].join("\n"));
    const nativeMap: Mapping = {
      space_id: usdSpace,
      source_platform: "us_native",
      month: "2026-04",
      currency: "USD",
      columns: { date: "day", account: "account", debit: "out", credit: "in", event: "event", reference: "ref" },
      accounts: {
        NCard: {
          source_account_id: "native_card",
          funding_account_id: nativeUsdCard,
          kind: "credit_card",
          debit: "out",
          opening_cents: 0,
          closing_cents: 4250,
        },
      },
      events: { pay: "expense" },
    };
    const nativePrev = uploadPreview(nativeCsv, nativeMap, origin);
    const nativeToken = (
      await post("/api/tokens", {
        name: "native-usd",
        scopes: ["imports:draft"],
        space_id: usdSpace,
        request_hash: nativePrev.request_hash,
      })
    ).token as string;
    const nativeBatch = await uploadBank(nativeCsv, nativeMap, origin, nativePrev.upload_confirmation!, nativeToken, send);
    expect(nativeBatch.row_count).toBe(1);
    const nativeCommitted = await post(usdBase + "/import-batches/" + nativeBatch.id + "/commit", {});
    expect(nativeCommitted.status).toBe("committed");
    expect(nativeCommitted.conflict_count).toBe(0);

    // 3. R2-1: Mixed CSV (row 1 has base_amount, row 2 empty) built via Web form FX helper:
    //    - Without fallback FX rate: preview blocks row 2 with missing_fx_conversion (never passes preview to fail upload)
    //    - With both base_amount column AND fallback FX rate: fallback rate is preserved and mixed upload commits cleanly
    const mixedCsv = Buffer.from(
      [
        "day,account,out,in,event,ref,currency,base_amount",
        "2026-05-01,UCard,20.00,,pay,MIX1,USD,144.00",
        "2026-05-02,UCard,10.00,,pay,MIX2,USD,",
      ].join("\n"),
    );
    const mixedBaseMap: Mapping = {
      space_id: cnySpace,
      source_platform: "us_mixed",
      month: "2026-05",
      currency: "USD",
      base_currency: "CNY",
      columns: {
        date: "day",
        account: "account",
        debit: "out",
        credit: "in",
        event: "event",
        reference: "ref",
        currency: "currency",
        base_amount: "base_amount",
      },
      accounts: {
        UCard: {
          source_account_id: "us_card_1",
          funding_account_id: usdCard,
          kind: "credit_card",
          debit: "out",
          opening_cents: 0,
          closing_cents: 3000,
        },
      },
      events: { pay: "expense" },
    };
    const noFallbackFx = resolveBankFormFx({
      currency: "USD",
      baseCurrency: "CNY",
      hasBaseAmountColumn: true,
      fxRateText: "",
    });
    expect(noFallbackFx).toBeUndefined();
    const blockedPreview = uploadPreview(mixedCsv, { ...mixedBaseMap, ...(noFallbackFx ?? {}) }, origin);
    expect(blockedPreview.upload_confirmation).toBeUndefined();
    expect(blockedPreview.summary.review).toEqual([{ line: 3, reasons: ["missing_fx_conversion"] }]);

    const preservedFallbackFx = resolveBankFormFx({
      currency: "USD",
      baseCurrency: "CNY",
      hasBaseAmountColumn: true,
      fxRateText: "7.25",
    });
    expect(preservedFallbackFx).toEqual({ fx_rate_num: 29, fx_rate_den: 4 });
    const mixedMapWithFallback: Mapping = { ...mixedBaseMap, ...preservedFallbackFx };
    const mixedPrev = uploadPreview(mixedCsv, mixedMapWithFallback, origin);
    expect(mixedPrev.upload_confirmation).toBeTruthy();
    expect(mixedPrev.summary.review).toEqual([]);
    const mixedToken = (
      await post("/api/tokens", {
        name: "usd-mixed-fx",
        scopes: ["imports:draft"],
        space_id: cnySpace,
        request_hash: mixedPrev.request_hash,
      })
    ).token as string;
    const mixedBatch = await uploadBank(
      mixedCsv,
      mixedMapWithFallback,
      origin,
      mixedPrev.upload_confirmation!,
      mixedToken,
      send,
    );
    expect(mixedBatch.row_count).toBe(2);
    const mixedCommitted = await post(cnyBase + "/import-batches/" + mixedBatch.id + "/commit", {});
    expect(mixedCommitted.status).toBe("committed");
    expect(mixedCommitted.conflict_count).toBe(0);
    const mixedPayments = db.all<{ amount_cents: number; base_amount_cents: number; fx_source: string }>(
      `SELECT amount_cents, base_amount_cents, fx_source FROM payments
       WHERE space_id = ? AND import_batch_id = ? ORDER BY amount_cents DESC`,
      cnySpace,
      mixedBatch.id,
    );
    expect(mixedPayments).toEqual([
      { amount_cents: 2000, base_amount_cents: 14400, fx_source: "actual_settlement" },
      { amount_cents: 1000, base_amount_cents: 7250, fx_source: "manual_ratio" },
    ]);

    // 4. R2-2: Cross-currency repayment with mismatched base settlement amounts must NOT silently pair:
    //    (a) Client preview flags fx_mismatch on both legs and refuses auto-pairing
    const mismatchRepayCsv = Buffer.from(
      [
        "day,account,out,in,event,ref,shared,peer,currency,base_amount",
        "2026-06-02,UCard,,10.00,repay,R_CARD,REP_FX_DIFF,UChk,USD,72.50",
        "2026-06-02,UChk,10.00,,repay,R_CHK,REP_FX_DIFF,UCard,USD,72.00",
      ].join("\n"),
    );
    const repayMap: Mapping = {
      ...fxMap,
      month: "2026-06",
      base_currency: "CNY",
      accounts: {
        UCard: {
          source_account_id: "us_card_1",
          funding_account_id: usdCard,
          kind: "credit_card",
          debit: "out",
          opening_cents: 1000,
          closing_cents: 0,
        },
        UChk: {
          source_account_id: "us_chk_1",
          funding_account_id: usdChecking,
          kind: "deposit",
          debit: "out",
          opening_cents: 2000,
          closing_cents: 1000,
        },
      },
    };
    const mismatchPrev = uploadPreview(mismatchRepayCsv, repayMap, origin);
    expect(mismatchPrev.upload_confirmation).toBeUndefined();
    expect(mismatchPrev.summary.counterparts).toBe(0);
    expect(mismatchPrev.summary.review).toEqual([
      { line: 2, reasons: ["fx_mismatch"] },
      { line: 3, reasons: ["fx_mismatch"] },
    ]);

    //    (b) Matched base settlement (debit via base_amount 72.00, credit via fallback fx 7.20 -> 7200) auto-pairs cleanly
    const matchedRepayCsv = Buffer.from(
      [
        "day,account,out,in,event,ref,shared,peer,currency,base_amount",
        "2026-06-02,UCard,,10.00,repay,R_CARD_OK,REP_FX_OK,UChk,USD,",
        "2026-06-02,UChk,10.00,,repay,R_CHK_OK,REP_FX_OK,UCard,USD,72.00",
      ].join("\n"),
    );
    const matchedPrev = uploadPreview(matchedRepayCsv, repayMap, origin);
    expect(matchedPrev.upload_confirmation).toBeTruthy();
    expect(matchedPrev.summary.counterparts).toBe(1);
    expect(matchedPrev.summary.review).toEqual([]);

    //    (c) Server-side bank-evidence.ts defense-in-depth: crafted chunk sending mismatched counterpart base_amount_cents
    //        must flag counterpart as bank_evidence_conflict rather than silently linking it
    const craftedRows = [
      {
        source_row_key: "crafted_debit_1",
        source_account_id: "us_chk_1",
        bank_ref_no: "CR_DB_1",
        occurred_on: "2026-06-10",
        currency: "USD",
        amount_cents: 1000,
        base_amount_cents: 7200,
        direction: "transfer",
        transfer_type: "credit_repayment",
        from_account_id: usdChecking,
        to_account_id: usdCard,
        external_trade_no: "REP_CRAFTED_1",
        bank_csv: "new",
        bank_kind: "deposit",
      },
      {
        source_row_key: "crafted_credit_1",
        source_account_id: "us_card_1",
        bank_ref_no: "CR_CR_1",
        occurred_on: "2026-06-10",
        currency: "USD",
        amount_cents: 1000,
        base_amount_cents: 7250,
        direction: "transfer",
        transfer_type: "credit_repayment",
        from_account_id: usdChecking,
        to_account_id: usdCard,
        external_trade_no: "REP_CRAFTED_1",
        bank_csv: "counterpart",
        bank_kind: "credit_card",
      },
    ];
    const craftedOriginal = Buffer.from("synthetic-crafted-bank-csv");
    const craftedCreateRes = await request(cnyBase + "/import-batches", {
      method: "POST",
      headers: { ...session, "Idempotency-Key": "crafted-fx-repay-batch-1" },
      body: JSON.stringify({
        source_platform: "us_bank_crafted",
        source_layer: "bank_statement",
        filename: "crafted-repay-fx.csv",
        source_file_sha256: sha(craftedOriginal),
        chunk_hashes: [requestHash(craftedRows)],
      }),
    });
    expect(craftedCreateRes.ok, "crafted batch " + craftedCreateRes.status).toBe(true);
    const craftedBatch = (await craftedCreateRes.json()) as { id: string };
    const craftedOrigRes = await request(cnyBase + "/import-batches/" + craftedBatch.id + "/original", {
      method: "PUT",
      headers: {
        Origin: origin,
        "Sec-Fetch-Site": "same-origin",
        Cookie,
        "X-CSRF-Token": session["X-CSRF-Token"],
        "Content-Type": "application/octet-stream",
      },
      body: craftedOriginal,
    });
    expect(craftedOrigRes.ok, "crafted original " + craftedOrigRes.status).toBe(true);
    const craftedChunkRes = await request(cnyBase + "/import-batches/" + craftedBatch.id + "/chunks", {
      method: "POST",
      headers: { ...session, "Idempotency-Key": "crafted-fx-repay-chunk-1" },
      body: JSON.stringify({ chunk_index: 0, rows: craftedRows }),
    });
    expect(craftedChunkRes.ok, "crafted chunk " + craftedChunkRes.status).toBe(true);
    const craftedRecords = db.all<{ bank_ref_no: string; disposition: string; disposition_reason: string | null }>(
      "SELECT bank_ref_no, disposition, disposition_reason FROM source_records WHERE import_batch_id = ? ORDER BY bank_ref_no",
      craftedBatch.id,
    );
    expect(craftedRecords).toEqual([
      { bank_ref_no: "CR_CR_1", disposition: "conflict", disposition_reason: "bank_evidence_conflict" },
      { bank_ref_no: "CR_DB_1", disposition: "pending", disposition_reason: null },
    ]);
    const craftedCommitted = await post(cnyBase + "/import-batches/" + craftedBatch.id + "/commit", {});
    expect(craftedCommitted.status).toBe("committed");
    expect(craftedCommitted.conflict_count).toBe(1);
    const linkedCounterparts = db.value<number>(
      `SELECT COUNT(*) AS n FROM source_record_links l
       JOIN source_records s ON s.id = l.source_record_id
       WHERE s.import_batch_id = ? AND l.link_role = 'primary'`,
      "n",
      craftedBatch.id,
    );
    expect(linkedCounterparts).toBe(1);
  } finally {
    db.close();
    rmSync(temp, { recursive: true, force: true });
  }
}, 30000);
