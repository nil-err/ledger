import { describe, expect, it } from "vitest";
import type { PurchaseResult } from "../src/ledger/purchases";
import type { QueryLedgerResult, SpendingSummaryResult } from "../src/ledger/queries";
import type { ReimbursementRecord } from "../src/ledger/reimbursements";
import { createTestSeam } from "./helpers/seam";

const ORIGIN = "https://ledger.example.com";
const BOOTSTRAP = crypto.randomUUID();

type Session = { cookie: string; csrf: string; userId: string; spaceId: string };

async function setup() {
  const seam = await createTestSeam({
    initialTime: "2026-06-15T17:00:00.000Z",
    envOverrides: { PUBLIC_ORIGIN: ORIGIN, BOOTSTRAP_SECRET: BOOTSTRAP },
  });

  function send(method: string, path: string, body?: object, session?: Session) {
    const headers = new Headers();
    if (method !== "GET" && method !== "HEAD") {
      headers.set("Origin", ORIGIN);
      headers.set("Sec-Fetch-Site", "same-origin");
    }
    if (body !== undefined) headers.set("Content-Type", "application/json");
    if (session) {
      headers.set("Cookie", session.cookie);
      if (method !== "GET" && method !== "HEAD") headers.set("X-CSRF-Token", session.csrf);
    }
    return seam.fetch(path, { method, headers, ...(body !== undefined ? { body: JSON.stringify(body) } : {}) });
  }

  async function login(subject: string, invite?: string): Promise<Session> {
    const start = await send("POST", invite ? "/api/auth/login" : "/api/auth/bootstrap", {
      username: subject,
      password: "synthetic-password",
      ...(invite ? { invite_code: invite } : { invite_code: BOOTSTRAP }),
    });
    expect(start.status, await start.clone().text()).toBe(200);
    const cookie = start.headers.getSetCookie().find((v) => v.includes("ledger_session="))!.split(";")[0]!;
    const me = await seam.fetch("/api/web/me", { headers: { Cookie: cookie } });
    const info = await me.json<{
      user: { id: string };
      csrf_token: string;
      spaces: Array<{ id: string; kind: string }>;
    }>();
    return {
      cookie,
      csrf: info.csrf_token,
      userId: info.user.id,
      spaceId: info.spaces.find((s) => s.kind === "personal")!.id,
    };
  }

  const owner = await login("demo-reimb-owner");
  const personal = `/api/spaces/${owner.spaceId}`;

  const createAcct = async (name: string, subtype: string) => {
    const res = await send("POST", `${personal}/accounts`, {
      name,
      account_kind: "funding_account",
      funding_subtype: subtype,
    }, owner);
    expect(res.status).toBe(201);
    return (await res.json<{ account: { id: string } }>()).account.id;
  };
  const creditCard = await createAcct("acct_demo_cc_01", "credit_card");
  const debitCard = await createAcct("acct_demo_debit_01", "debit_card");

  const catRes = await send("POST", `${personal}/categories`, { name: "示例差旅", level: 1 }, owner);
  const travelCatId = (await catRes.json<{ category: { id: string } }>()).category.id;

  const patRes = await send("POST", "/api/tokens", { name: "demo-reimb-pat", scopes: ["ledger:read", "ledger:write"] }, owner);
  const pat = (await patRes.json<{ token: string }>()).token;

  async function mcpCall<T>(name: string, args: object) {
    const res = await seam.fetch("/mcp", {
      method: "POST",
      headers: {
        Authorization: `Bearer ${pat}`,
        Accept: "application/json",
        "Content-Type": "application/json",
      },
      body: JSON.stringify({ jsonrpc: "2.0", id: 1, method: "tools/call", params: { name, arguments: args } }),
    });
    expect(res.status).toBe(200);
    return res.json<{ result: { isError: boolean; structuredContent: T } }>();
  }

  async function buyAdvance(key: string, amountCents: number, title = "差旅垫付") {
    const res = await send("POST", `${personal}/purchases`, {
      idempotency_key: key,
      funding_account_id: creditCard,
      category_id: travelCatId,
      merchant_name: "示例航司",
      title,
      accounting_type: "reimbursable_advance",
      amount_cents: amountCents,
      paid_on: "2026-06-10",
    }, owner);
    expect(res.status, await res.clone().text()).toBe(201);
    return res.json<PurchaseResult>();
  }

  return { ...seam, owner, personal, creditCard, debitCard, travelCatId, pat, send, login, mcpCall, buyAdvance };
}

describe("Lightweight personal Reimbursement closed loop (Route B)", () => {
  it("completes create -> update -> submit -> record_payout -> refund excess -> record_cash_return and deducts summaries cleanly", async () => {
    const app = await setup();
    const buyA = await app.buyAdvance("reimb-a", 12_000, "机票");
    const buyB = await app.buyAdvance("reimb-b", 8_000, "酒店");
    const itemA = buyA.items[0]!.id;
    const itemB = buyB.items[0]!.id;

    // 1. Create draft claim with two items
    const created = await app.send("POST", `${app.personal}/reimbursements`, {
      title: "2026-06 出差报销",
      items: [
        { order_item_id: itemA, claimed_base_cents: 12_000 },
        { order_item_id: itemB, claimed_base_cents: 8_000 },
      ],
    }, app.owner);
    expect(created.status, await created.clone().text()).toBe(201);
    const { reimbursement: draft } = await created.json<{ reimbursement: ReimbursementRecord }>();
    expect(draft).toMatchObject({
      status: "draft",
      total_claimed_base_cents: 20_000,
      total_reimbursed_base_cents: 0,
      total_unpaid_base_cents: 20_000,
      claim_excess_flagged: false,
      over_reimbursed_base_cents: 0,
    });

    // 2. Single-active-claim invariant: same order_item_id cannot be added to a second active claim
    const dupClaim = await app.send("POST", `${app.personal}/reimbursements`, {
      title: "重复申领应被拦截",
      items: [{ order_item_id: itemA, claimed_base_cents: 1_000 }],
    }, app.owner);
    expect(dupClaim.status).toBe(409);
    expect(await dupClaim.json()).toEqual({ error: "order_item_already_claimed", code: "order_item_already_claimed" });

    // 3. Submit locks items and freezes Order Item allocations
    const submitted = await app.send("POST", `${app.personal}/reimbursements/${draft.id}/submit`, {}, app.owner);
    expect(submitted.status).toBe(200);
    expect((await submitted.json<{ reimbursement: ReimbursementRecord }>()).reimbursement.status).toBe("submitted");
    expect(app.db.value<number>("SELECT allocation_frozen FROM order_items WHERE id = ?", "allocation_frozen", itemA)).toBe(1);

    // Summary deducts submitted claim under submitted_and_reimbursed, but NOT under reimbursed_only
    const sumSubmitted = await (await app.send("GET", `${app.personal}/summary?reimbursement_basis=submitted_and_reimbursed`, undefined, app.owner)).json<SpendingSummaryResult>();
    expect(sumSubmitted.daily_expense_net_base_cents).toBe(0);
    expect(sumSubmitted.reimbursement_deduction_base_cents).toBe(20_000);

    const sumPaidOnly = await (await app.send("GET", `${app.personal}/summary?reimbursement_basis=reimbursed_only`, undefined, app.owner)).json<SpendingSummaryResult>();
    expect(sumPaidOnly.daily_expense_net_base_cents).toBe(20_000);
    expect(sumPaidOnly.reimbursement_deduction_base_cents).toBe(0);

    // 4. Whole-claim payout with idempotent replay (payout_base_cents = 20_000 splits cleanly across items)
    const payBody = {
      idempotency_key: "payout-whole-1",
      payout_base_cents: 20_000,
      paid_on: "2026-06-20",
      reimbursed_account_id: app.debitCard,
    };
    const payRes1 = await app.send("POST", `${app.personal}/reimbursements/${draft.id}/payouts`, payBody, app.owner);
    expect(payRes1.status, await payRes1.clone().text()).toBe(201);
    const paidPayload = await payRes1.json<{ idempotent_replay: boolean; reimbursement: { status: string } }>();
    expect(paidPayload.idempotent_replay).toBe(false);
    expect(paidPayload.reimbursement.status).toBe("paid");

    // Replay returns 200 idempotent_replay: true
    const payRes2 = await app.send("POST", `${app.personal}/reimbursements/${draft.id}/payouts`, payBody, app.owner);
    expect(payRes2.status).toBe(200);
    expect((await payRes2.json<{ idempotent_replay: boolean }>()).idempotent_replay).toBe(true);

    // Now reimbursed_only also deducts full 20_000
    const sumAfterPaid = await (await app.send("GET", `${app.personal}/summary?reimbursement_basis=reimbursed_only`, undefined, app.owner)).json<SpendingSummaryResult>();
    expect(sumAfterPaid.daily_expense_net_base_cents).toBe(0);
    expect(sumAfterPaid.reimbursement_deduction_base_cents).toBe(20_000);

    // 5. Post-payout refund of 3_000 on hotel (itemB) -> post_refund_base = 5_000, paid = 8_000 -> over_reimbursed = 3_000
    const refRes = await app.send("POST", `${app.personal}/refunds`, {
      idempotency_key: "reimb-refund-hotel",
      order_item_id: itemB,
      amount_cents: 3_000,
      refunded_on: "2026-06-22",
    }, app.owner);
    expect(refRes.status).toBe(201);

    const afterRefund = await (await app.send("GET", `${app.personal}/reimbursements/${draft.id}`, undefined, app.owner))
      .json<{ reimbursement: ReimbursementRecord }>();
    expect(afterRefund.reimbursement).toMatchObject({
      status: "paid",
      over_reimbursed_base_cents: 3_000,
      claim_excess_flagged: true,
    });

    // 6. Cash return of 3_000 from debitCard clears over-reimbursed excess
    const retRes = await app.send("POST", `${app.personal}/reimbursements/${draft.id}/cash-returns`, {
      order_item_id: itemB,
      amount_base_cents: 3_000,
      return_account_id: app.debitCard,
      returned_on: "2026-06-25",
      note: "退回多报酒店差额",
    }, app.owner);
    expect(retRes.status, await retRes.clone().text()).toBe(201);
    expect(await retRes.json()).toMatchObject({
      reimbursement: {
        status: "paid",
        over_reimbursed_base_cents: 0,
        claim_excess_flagged: false,
      },
    });

    // Ledger item shows net_base_cents = 0 and final reimbursement deduction = 5_000 (8_000 paid - 3_000 returned)
    const ledger = await (await app.send("GET", `${app.personal}/ledger?search=酒店`, undefined, app.owner)).json<QueryLedgerResult>();
    expect(ledger.items[0]).toMatchObject({
      reimbursement_deduction_base_cents: 5_000,
      net_base_cents: 0,
    });
    expect(app.db.all("PRAGMA foreign_key_check")).toEqual([]);
  });

  it("supports return_to_draft, cancel (releasing order_item for re-claim), delete draft, and prevents races under BEGIN IMMEDIATE", async () => {
    const app = await setup();
    const buy = await app.buyAdvance("reimb-cancel", 5_000, "打车");
    const itemId = buy.items[0]!.id;

    // Create + submit + return_to_draft + cancel via MCP
    const c1 = await app.mcpCall<{ reimbursement: ReimbursementRecord }>("manage_reimbursement", {
      action: "create",
      title: "初版打车报销",
      items: [{ order_item_id: itemId, claimed_base_cents: 5_000 }],
    });
    expect(c1.result.isError).toBe(false);
    const id1 = c1.result.structuredContent.reimbursement.id;

    expect((await app.mcpCall("manage_reimbursement", { action: "submit", reimbursement_id: id1 })).result.isError).toBe(false);
    expect((await app.mcpCall("manage_reimbursement", { action: "return_to_draft", reimbursement_id: id1 })).result.isError).toBe(false);
    expect((await app.mcpCall("manage_reimbursement", { action: "submit", reimbursement_id: id1 })).result.isError).toBe(false);

    const cancelled = await app.mcpCall<{ reimbursement: ReimbursementRecord }>("manage_reimbursement", {
      action: "cancel",
      reimbursement_id: id1,
    });
    expect(cancelled.result.isError).toBe(false);
    expect(cancelled.result.structuredContent.reimbursement.status).toBe("cancelled");

    // After cancel, order_item_id is free to be claimed in a new reimbursement; concurrent double-create allows exactly 1!
    const [r1, r2] = await Promise.all([
      app.send("POST", `${app.personal}/reimbursements`, {
        title: "并发申领 A",
        items: [{ order_item_id: itemId, claimed_base_cents: 5_000 }],
      }, app.owner),
      app.send("POST", `${app.personal}/reimbursements`, {
        title: "并发申领 B",
        items: [{ order_item_id: itemId, claimed_base_cents: 5_000 }],
      }, app.owner),
    ]);
    expect([r1.status, r2.status].sort()).toEqual([201, 409]);
    const winnerId = (await (r1.status === 201 ? r1 : r2).json<{ reimbursement: ReimbursementRecord }>()).reimbursement.id;

    // Submit and concurrently fire two distinct payout requests for full amount -> exactly one succeeds (zero race, #31 fixed!)
    await app.send("POST", `${app.personal}/reimbursements/${winnerId}/submit`, {}, app.owner);
    const [p1, p2] = await Promise.all([
      app.send("POST", `${app.personal}/reimbursements/${winnerId}/payouts`, {
        idempotency_key: "race-pay-1",
        order_item_id: itemId,
        payout_base_cents: 5_000,
        paid_on: "2026-06-21",
        reimbursed_account_id: app.debitCard,
      }, app.owner),
      app.send("POST", `${app.personal}/reimbursements/${winnerId}/payouts`, {
        idempotency_key: "race-pay-2",
        order_item_id: itemId,
        payout_base_cents: 5_000,
        paid_on: "2026-06-21",
        reimbursed_account_id: app.debitCard,
      }, app.owner),
    ]);
    expect([p1.status, p2.status].sort()).toEqual([201, 409]);

    // Paid reimbursement cannot be cancelled or deleted
    expect((await app.send("POST", `${app.personal}/reimbursements/${winnerId}/cancel`, {}, app.owner)).status).toBe(409);
    expect((await app.send("DELETE", `${app.personal}/reimbursements/${winnerId}`, undefined, app.owner)).status).toBe(409);

    // Draft without attachments can be deleted cleanly
    const temp = await app.send("POST", `${app.personal}/reimbursements`, { title: "空草稿" }, app.owner);
    const tempId = (await temp.json<{ reimbursement: ReimbursementRecord }>()).reimbursement.id;
    expect((await app.send("DELETE", `${app.personal}/reimbursements/${tempId}`, undefined, app.owner)).status).toBe(204);
  });
});
