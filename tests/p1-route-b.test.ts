import { createHmac } from "node:crypto";
import { describe, expect, it } from "vitest";
import { hashToken, randomToken } from "../src/auth/crypto";
import { computeRequestHash } from "../src/ledger/idempotency";
import { createTestSeam } from "./helpers/seam";

const ORIGIN = "https://ledger.example.com";
const RESOURCE = `${ORIGIN}/mcp`;
const REDIRECT = "http://127.0.0.1:43219/callback";
const BOOTSTRAP = crypto.randomUUID();
const JWT_SECRET = "demo-p1-jwt-signing-secret-0123456789";

type Session = { cookie: string; csrf: string; userId: string; spaceId: string };

async function setup() {
  const seam = await createTestSeam({
    initialTime: "2026-06-15T17:00:00.000Z",
    envOverrides: {
      PUBLIC_ORIGIN: ORIGIN,
      BOOTSTRAP_SECRET: BOOTSTRAP,
      JWT_SIGNING_SECRET: JWT_SECRET,
      TOTP_KEY: "0123456789abcdef0123456789abcdef0123456789",
      RECONCILIATION_DAY_ENABLED: "true",
    },
  });

  function send(
    method: string,
    path: string,
    body?: object,
    session?: Session,
    extraHeaders: Record<string, string | null> = {},
  ) {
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
    for (const [k, v] of Object.entries(extraHeaders)) {
      if (v === null) headers.delete(k);
      else headers.set(k, v);
    }
    return seam.fetch(path, {
      method,
      headers,
      ...(body !== undefined ? { body: JSON.stringify(body) } : {}),
    });
  }

  async function sessionFrom(res: Response): Promise<Session> {
    expect(res.status, await res.clone().text()).toBe(200);
    const cookie = res.headers.getSetCookie().find((v) => v.includes("ledger_session="))!.split(";")[0]!;
    const me = await seam.fetch("/api/web/me", { headers: { Cookie: cookie } });
    expect(me.status).toBe(200);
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

  async function bootstrapOwner(username = "demo-p1-owner", password = "synthetic-password-1") {
    const res = await send("POST", "/api/auth/bootstrap", {
      username,
      password,
      invite_code: BOOTSTRAP,
    });
    return sessionFrom(res);
  }

  return { ...seam, send, sessionFrom, bootstrapOwner };
}

describe("Route B Backend P1 Regression Suite (L-02, L-03, L-06, L-07, L-09, L-11, L-12)", () => {
  it("L-02 + L-03 + L-09: monthly bank movements include reimbursement payouts & cash returns, exclude archived zero-flow cards, and return real card & confirmer names", async () => {
    const app = await setup();
    const owner = await app.bootstrapOwner("demo-alice");
    const base = `/api/spaces/${owner.spaceId}`;

    const createAcct = async (name: string, subtype: string) => {
      const r = await app.send("POST", `${base}/accounts`, {
        name,
        account_kind: "funding_account",
        funding_subtype: subtype,
      }, owner);
      expect(r.status).toBe(201);
      return (await r.json<{ account: { id: string } }>()).account.id;
    };
    const activeDebit = await createAcct("工资招行卡", "debit_card");
    const archivedZeroCard = await createAcct("已注销旧卡", "debit_card");
    const archivedFlowCard = await createAcct("本月刚注销有流水卡", "debit_card");

    const catRes = await app.send("POST", `${base}/categories`, { name: "差旅费", level: 1 }, owner);
    const catId = (await catRes.json<{ category: { id: string } }>()).category.id;

    // 1. Purchase 10_000 on activeDebit (2026-05-10) & 500 on archivedFlowCard (2026-05-12)
    const p1 = await (await app.send("POST", `${base}/purchases`, {
      idempotency_key: "p1-l02-buy-1",
      funding_account_id: activeDebit,
      category_id: catId,
      merchant_name: "示例航司",
      accounting_type: "reimbursable_advance",
      amount_cents: 10_000,
      paid_on: "2026-05-10",
    }, owner)).json<{ items: Array<{ id: string }> }>();

    await app.send("POST", `${base}/purchases`, {
      idempotency_key: "p1-l02-buy-2",
      funding_account_id: archivedFlowCard,
      category_id: catId,
      merchant_name: "示例便利店",
      amount_cents: 500,
      paid_on: "2026-05-12",
    }, owner);

    // Archive both old cards
    expect((await app.send("PATCH", `${base}/accounts/${archivedZeroCard}`, { is_archived: true }, owner)).status).toBe(200);
    expect((await app.send("PATCH", `${base}/accounts/${archivedFlowCard}`, { is_archived: true }, owner)).status).toBe(200);

    // 2. Reimburse 10_000 into activeDebit on 2026-05-20 (+10_000 credit_cents), then refund 2_000 on purchase & cash-return 2_000 from activeDebit on 2026-05-25 (+2_000 debit_cents)
    const rCreate = await (await app.send("POST", `${base}/reimbursements`, {
      title: "五月差旅报销",
      items: [{ order_item_id: p1.items[0]!.id, claimed_base_cents: 10_000 }],
    }, owner)).json<{ reimbursement: { id: string } }>();
    await app.send("POST", `${base}/reimbursements/${rCreate.reimbursement.id}/submit`, {}, owner);
    expect((await app.send("POST", `${base}/reimbursements/${rCreate.reimbursement.id}/payouts`, {
      idempotency_key: "l02-payout-1",
      payout_base_cents: 10_000,
      paid_on: "2026-05-20",
      reimbursed_account_id: activeDebit,
    }, owner)).status).toBe(201);

    await app.send("POST", `${base}/refunds`, {
      idempotency_key: "l02-refund-1",
      order_item_id: p1.items[0]!.id,
      amount_cents: 2_000,
      refunded_on: "2026-05-22",
      destination_account_id: activeDebit,
    }, owner);
    expect((await app.send("POST", `${base}/reimbursements/${rCreate.reimbursement.id}/cash-returns`, {
      order_item_id: p1.items[0]!.id,
      amount_base_cents: 2_000,
      return_account_id: activeDebit,
      returned_on: "2026-05-25",
    }, owner)).status).toBe(201);

    // For activeDebit in 2026-05:
    //   debit_cents  = 10_000 (purchase) + 2_000 (cash_return) = 12_000
    //   credit_cents = 10_000 (reimbursement payout) + 2_000 (refund) = 12_000
    //   movement_cents = 0!
    // Provide bank statements ONLY for activeDebit and archivedFlowCard (NOT archivedZeroCard!)
    const statements = [
      {
        account_id: activeDebit,
        currency: "CNY",
        reference: "stmt-active-05",
        opening_cents: 50_000,
        debit_cents: 12_000,
        credit_cents: 12_000,
        closing_cents: 50_000,
      },
      {
        account_id: archivedFlowCard,
        currency: "CNY",
        reference: "stmt-archived-flow-05",
        opening_cents: 500,
        debit_cents: 500,
        credit_cents: 0,
        closing_cents: 0,
      },
    ];

    const prevRes = await app.send("POST", `${base}/monthly/2026-05/preview`, { statements }, owner);
    expect(prevRes.status, await prevRes.clone().text()).toBe(200);
    const preview = await prevRes.json<{
      preview_hash: string;
      after: {
        bank_balanced: boolean;
        balances: Array<{
          id: string;
          name: string;
          is_archived: boolean;
          debit_cents: number;
          credit_cents: number;
          movement_cents: number;
          balanced: boolean;
        }>;
      };
    }>();

    // Archived zero-flow card excluded -> bank_balanced is TRUE without supplying its statement!
    expect(preview.after.bank_balanced).toBe(true);
    expect(preview.after.balances.map((b) => b.id).sort()).toEqual([activeDebit, archivedFlowCard].sort());
    expect(preview.after.balances.find((b) => b.id === activeDebit)).toMatchObject({
      name: "工资招行卡",
      is_archived: false,
      debit_cents: 12_000,
      credit_cents: 12_000,
      movement_cents: 0,
      balanced: true,
    });
    expect(preview.after.balances.find((b) => b.id === archivedFlowCard)).toMatchObject({
      name: "本月刚注销有流水卡",
      is_archived: true,
      debit_cents: 500,
      credit_cents: 0,
      movement_cents: -500,
      balanced: true,
    });

    // An unrelated draft must not invalidate the May preview.
    app.db.run(`INSERT INTO import_batches (id, space_id, created_by_user_id, source_platform, filename, status, created_at)
      VALUES ('other-draft', ?, ?, 'demo', 'synthetic.csv', 'draft', ?)`, owner.spaceId, owner.userId, app.clock.nowIso());

    app.db.run(`INSERT INTO source_records (id, space_id, import_batch_id, source_platform, source_layer, source_row_key,
      occurred_on, direction, currency, amount_cents, raw_payload_json, created_at, updated_at)
      VALUES ('other-row', ?, 'other-draft', 'demo', 'payer_channel', 'demo-key', '2026-06-01', 'neutral', 'CNY', 0, '{}', ?, ?)`,
      owner.spaceId, app.clock.nowIso(), app.clock.nowIso());
    const june = await (await app.send("POST", `${base}/monthly/2026-06/preview`, {}, owner)).json<{ preview_hash: string }>();
    app.db.run("UPDATE import_batches SET version = version + 1 WHERE id = 'other-draft'");
    const stale = await app.send("POST", `${base}/monthly/2026-06/confirm`, { preview_hash: june.preview_hash }, owner);
    expect(stale.status).toBe(409);
    expect(await stale.json()).toMatchObject({ error: "monthly_preview_changed" });

    // Confirm and verify history returns confirmed_by_name ("demo-alice")
    const confRes = await app.send("POST", `${base}/monthly/2026-05/confirm`, {
      statements,
      preview_hash: preview.preview_hash,
    }, owner);
    expect(confRes.status).toBe(200);

    const histRes = await app.send("GET", `${base}/monthly/2026-05`, undefined, owner);
    expect(histRes.status).toBe(200);
    const hist = await histRes.json<{ versions: Array<{ confirmed_by: string; confirmed_by_name: string }> }>();
    expect(hist.versions[0]).toMatchObject({
      confirmed_by: owner.userId,
      confirmed_by_name: "demo-alice",
    });

    // P1-1: Account-less reimbursement payout & cash return must NOT be silently dropped;
    // both surface in monthly preview `unassigned` and prevent `bank_balanced` from passing.
    const pUnassigned = await (await app.send("POST", `${base}/purchases`, {
      idempotency_key: "p1-unassigned-buy",
      funding_account_id: activeDebit,
      category_id: catId,
      merchant_name: "示例酒店",
      accounting_type: "reimbursable_advance",
      amount_cents: 8_000,
      paid_on: "2026-06-02",
    }, owner)).json<{ items: Array<{ id: string }> }>();
    const rUnassigned = await (await app.send("POST", `${base}/reimbursements`, {
      title: "六月无卡号报销测试",
      items: [{ order_item_id: pUnassigned.items[0]!.id, claimed_base_cents: 8_000 }],
    }, owner)).json<{ reimbursement: { id: string } }>();
    await app.send("POST", `${base}/reimbursements/${rUnassigned.reimbursement.id}/submit`, {}, owner);
    expect((await app.send("POST", `${base}/reimbursements/${rUnassigned.reimbursement.id}/payouts`, {
      idempotency_key: "p1-unassigned-payout",
      payout_base_cents: 8_000,
      paid_on: "2026-06-05",
    }, owner)).status).toBe(201);
    await app.send("POST", `${base}/refunds`, {
      idempotency_key: "p1-unassigned-refund",
      order_item_id: pUnassigned.items[0]!.id,
      amount_cents: 1_500,
      refunded_on: "2026-06-06",
      destination_account_id: activeDebit,
    }, owner);
    expect((await app.send("POST", `${base}/reimbursements/${rUnassigned.reimbursement.id}/cash-returns`, {
      order_item_id: pUnassigned.items[0]!.id,
      amount_base_cents: 1_500,
      returned_on: "2026-06-07",
    }, owner)).status).toBe(201);

    const junePreview = await (await app.send("POST", `${base}/monthly/2026-06/preview`, {}, owner)).json<{
      after: {
        bank_balanced: boolean;
        unassigned: Array<{ account_id: string | null; currency: string; debit_cents: number; credit_cents: number }>;
      };
    }>();
    expect(junePreview.after.bank_balanced).toBe(false);
    expect(junePreview.after.unassigned).toEqual([
      { account_id: null, currency: "CNY", debit_cents: 1_500, credit_cents: 8_000 },
    ]);
  });

  it("L-06: password change & revoke-all increment token_version (revoking all Web sessions and OAuth JWTs), TOTP-gated when enabled, and login success resets username throttle", { timeout: 30_000 }, async () => {
    const app = await setup();
    const s1 = await app.bootstrapOwner("demo-sec-user", "initial-password-1234");
    const s2 = await app.sessionFrom(
      await app.send("POST", "/api/auth/login", { username: "demo-sec-user", password: "initial-password-1234" }),
    );

    // Issue an OAuth 2.1 access + refresh token for demo-sec-user
    const reg = await (await app.fetch("/oauth/register", {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ client_name: "demo-l06-client", redirect_uris: [REDIRECT] }),
    })).json<{ client_id: string }>();
    const issueAuthCode = async (session: Session) => {
      const v = randomToken();
      const p = new URLSearchParams({
        client_id: reg.client_id,
        redirect_uri: REDIRECT,
        resource: RESOURCE,
        scope: "ledger:read",
        response_type: "code",
        code_challenge: await hashToken(v),
        code_challenge_method: "S256",
        state: "st",
      });
      const res = await app.fetch(`/oauth/authorize?${p}`, {
        method: "POST",
        headers: { Origin: ORIGIN, "Sec-Fetch-Site": "same-origin", Cookie: session.cookie, "X-CSRF-Token": session.csrf },
        body: new URLSearchParams({ decision: "approve" }),
      });
      expect(res.status).toBe(303);
      return { code: new URL(res.headers.get("Location")!).searchParams.get("code")!, verifier: v };
    };
    const exchangeAuthCode = (c: string, v: string) =>
      app.fetch("/oauth/token", {
        method: "POST",
        body: new URLSearchParams({
          grant_type: "authorization_code",
          client_id: reg.client_id,
          code: c,
          redirect_uri: REDIRECT,
          resource: RESOURCE,
          code_verifier: v,
        }),
      });

    const firstAuth = await issueAuthCode(s1);
    const tokens = await (await exchangeAuthCode(firstAuth.code, firstAuth.verifier)).json<{
      access_token: string;
      refresh_token: string;
    }>();

    // P0-1: Issue an unused OAuth auth code BEFORE changing password; password change must invalidate it.
    const unusedBeforePassword = await issueAuthCode(s1);

    const callMcpList = (accessToken: string) => app.fetch("/mcp", {
      method: "POST",
      headers: { Authorization: `Bearer ${accessToken}`, Accept: "application/json", "Content-Type": "application/json" },
      body: JSON.stringify({ jsonrpc: "2.0", id: 1, method: "tools/call", params: { name: "list_spaces", arguments: {} } }),
    });
    expect((await callMcpList(tokens.access_token)).status).toBe(200);

    // 1. Change password via POST /api/web/password -> wrong current password fails (401)
    expect((await app.send("POST", "/api/web/password", {
      current_password: "wrong-password-1234",
      new_password: "updated-password-5678",
    }, s1)).status).toBe(401);

    // Valid password change updates hash, increments token_version, revokes s1/s2, OAuth JWT & unused auth codes
    const changed = await app.send("POST", "/api/web/password", {
      current_password: "initial-password-1234",
      new_password: "updated-password-5678",
    }, s1);
    const s3 = await app.sessionFrom(changed);

    expect((await app.send("GET", "/api/web/me", undefined, s1)).status).toBe(401);
    expect((await app.send("GET", "/api/web/me", undefined, s2)).status).toBe(401);
    expect((await callMcpList(tokens.access_token)).status).toBe(401);
    const stalePwExchange = await exchangeAuthCode(unusedBeforePassword.code, unusedBeforePassword.verifier);
    expect(stalePwExchange.status).toBe(400);
    expect(await stalePwExchange.json()).toEqual({ error: "invalid_grant" });
    expect((await app.send("GET", "/api/web/me", undefined, s3)).status).toBe(200);

    // 2. Enable TOTP -> password change now requires valid TOTP code
    const startTotp = await app.send("POST", "/api/web/totp/start", { password: "updated-password-5678" }, s3);
    expect(startTotp.status).toBe(200);
    const { uri } = await startTotp.json<{ uri: string }>();
    const secret = new URL(uri).searchParams.get("secret")!;
    const bits = [...secret].map((c) => "ABCDEFGHIJKLMNOPQRSTUVWXYZ234567".indexOf(c).toString(2).padStart(5, "0")).join("");
    const key = Buffer.from(bits.match(/.{8}/g)!.map((x) => parseInt(x, 2)));
    const otp = () => {
      const buf = Buffer.alloc(8);
      buf.writeBigUInt64BE(BigInt(Math.floor(app.clock.nowMs() / 30000)));
      const hmac = createHmac("sha1", key).update(buf).digest();
      return String((hmac.readUInt32BE(hmac[19]! & 15) & 0x7fffffff) % 1000000).padStart(6, "0");
    };
    const s4 = await app.sessionFrom(await app.send("POST", "/api/web/totp/confirm", { code: otp() }, s3));
    // TOTP confirm rotates the session; the fresh session must re-authenticate before changing the password.
    expect((await app.send("POST", "/api/auth/reauth", { password: "updated-password-5678" }, s4)).status).toBe(200);

    // Without TOTP code -> 401
    expect((await app.send("POST", "/api/web/password", {
      current_password: "updated-password-5678",
      new_password: "final-password-9012",
    }, s4)).status).toBe(401);

    app.clock.advanceByMinutes(1);
    const s5 = await app.sessionFrom(await app.send("POST", "/api/web/password", {
      current_password: "updated-password-5678",
      new_password: "final-password-9012",
      code: otp(),
    }, s4));
    expect((await app.send("GET", "/api/web/me", undefined, s4)).status).toBe(401);

    // Disable TOTP so we can test throttle reset cleanly
    app.clock.advanceByMinutes(1);
    expect((await app.send("POST", "/api/web/totp/disable", {
      password: "final-password-9012",
      code: otp(),
    }, s5)).status).toBe(200);

    // 3. POST /api/web/sessions/revoke-all revokes all active sessions AND invalidates unused OAuth auth codes (P0-1)
    const sA = await app.sessionFrom(await app.send("POST", "/api/auth/login", { username: "demo-sec-user", password: "final-password-9012" }));
    const sB = await app.sessionFrom(await app.send("POST", "/api/auth/login", { username: "demo-sec-user", password: "final-password-9012" }));
    const unusedBeforeRevokeAll = await issueAuthCode(sA);
    expect((await app.send("POST", "/api/web/sessions/revoke-all", {}, sA)).status).toBe(200);
    expect((await app.send("GET", "/api/web/me", undefined, sA)).status).toBe(401);
    expect((await app.send("GET", "/api/web/me", undefined, sB)).status).toBe(401);
    const staleRevokeExchange = await exchangeAuthCode(unusedBeforeRevokeAll.code, unusedBeforeRevokeAll.verifier);
    expect(staleRevokeExchange.status).toBe(400);
    expect(await staleRevokeExchange.json()).toEqual({ error: "invalid_grant" });

    // Defense-in-depth: direct users.token_version bump also blocks stale auth code exchange
    const sC = await app.sessionFrom(await app.send("POST", "/api/auth/login", { username: "demo-sec-user", password: "final-password-9012" }));
    const unusedBeforeDirectBump = await issueAuthCode(sC);
    app.db.run("UPDATE users SET token_version = token_version + 1 WHERE id = ?", sC.userId);
    const staleDirectExchange = await exchangeAuthCode(unusedBeforeDirectBump.code, unusedBeforeDirectBump.verifier);
    expect(staleDirectExchange.status).toBe(400);
    expect(await staleDirectExchange.json()).toEqual({ error: "invalid_grant" });

    // 4. Successful login resets username throttle bucket: 8 failures -> 1 success -> 8 more failures all return 401 (no false 429!)
    app.clock.advanceByMinutes(2);
    for (let i = 0; i < 8; i++) {
      expect((await app.send("POST", "/api/auth/login", { username: "demo-sec-user", password: "wrong-password-xxxx" })).status).toBe(401);
    }
    expect((await app.send("POST", "/api/auth/login", { username: "demo-sec-user", password: "final-password-9012" })).status).toBe(200);
    for (let i = 0; i < 8; i++) {
      expect((await app.send("POST", "/api/auth/login", { username: "demo-sec-user", password: "wrong-password-xxxx" })).status).toBe(401);
    }
  });

  it("L-07 (DB ingest): ingests needs_review held rows without blocking the batch, surfaces them in review-queue, and allows dismissal", async () => {
    const app = await setup();
    const owner = await app.bootstrapOwner();
    const patRes = await app.send("POST", "/api/tokens", { name: "l07-pat", scopes: ["ledger:read", "ledger:write"] }, owner);
    const { token } = await patRes.json<{ token: string }>();
    const patHeaders = { Authorization: `Bearer ${token}` };

    const created = await app.send("POST", "/api/imports/batches", {
      source_platform: "alipay",
      source_layer: "payer_channel",
      filename: "alipay_demo.csv",
    }, undefined, patHeaders);
    expect(created.status).toBe(201);
    const { id: batchId } = await created.json<{ id: string }>();

    const chunkRes = await app.send("POST", `/api/imports/batches/${batchId}/chunks`, {
      chunk_index: 0,
      rows: [
        {
          source_row_key: "normal-row-1",
          external_trade_no: "demo-trade-1",
          occurred_on: "2026-06-10",
          direction: "expense",
          amount_cents: 3500,
          counterparty_name: "示例咖啡馆",
        },
        {
          source_row_key: "held-row-1",
          occurred_on: "2026-06-10",
          direction: "neutral",
          amount_cents: 9900,
          counterparty_name: "未识别方向流水",
          needs_review: true,
          review_reason: "unknown_direction",
        },
      ],
    }, undefined, patHeaders);
    expect(chunkRes.status, await chunkRes.clone().text()).toBe(200);
    expect(await chunkRes.json()).toMatchObject({ accepted_count: 2 });
    const batchInfo = await (await app.send("GET", `/api/spaces/${owner.spaceId}/import-batches/${batchId}`, undefined, owner))
      .json<{ conflict_count: number }>();
    expect(batchInfo.conflict_count).toBe(1);

    // Commit via Web UI succeeds cleanly
    const commitRes = await app.send("POST", `/api/spaces/${owner.spaceId}/import-batches/${batchId}/commit`, {}, owner);
    expect(commitRes.status, await commitRes.clone().text()).toBe(200);
    expect(await commitRes.json()).toMatchObject({ status: "committed", processed_count: 2 });

    // Spending summary only counts the normal 3500 row, NOT the held 9900 row
    const summary = await (await app.send("GET", `/api/spaces/${owner.spaceId}/summary`, undefined, owner)).json<{
      daily_expense_net_base_cents: number;
    }>();
    expect(summary.daily_expense_net_base_cents).toBe(3500);

    // Held row appears in review-queue under source_conflicts and can be dismissed cleanly
    const queue = await (await app.send("GET", `/api/spaces/${owner.spaceId}/review-queue?type=source_conflicts`, undefined, owner)).json<{
      source_conflicts: Array<{ id: string; version: number; disposition_reason: string }>;
    }>();
    expect(queue.source_conflicts).toHaveLength(1);
    expect(queue.source_conflicts[0]!.disposition_reason).toBe("unknown_direction");

    const dismissed = await app.send("POST", `/api/spaces/${owner.spaceId}/review-queue/resolve`, {
      action: "resolve_source_conflict",
      source_record_id: queue.source_conflicts[0]!.id,
      expected_version: queue.source_conflicts[0]!.version,
      resolution: "keep_existing",
      reason: "确认该行无需入账",
    }, owner);
    expect(dismissed.status, await dismissed.clone().text()).toBe(200);

    const countAfter = await (await app.send("GET", `/api/spaces/${owner.spaceId}/review-queue/count`, undefined, owner)).json<{
      counts: { source_conflicts: number };
    }>();
    expect(countAfter.counts.source_conflicts).toBe(0);
  });

  it("L-11 + L-12: MCP version 0.3.0 omits/forbids commit, import-mappings CRUD rejects secret keys, imports:ingest PAT strictly enforces 5-route Space boundary, review-queue/count & ledger limit>200 work", async () => {
    const app = await setup();
    const owner = await app.bootstrapOwner();
    const spaceA = owner.spaceId;
    const spaceB = (await (await app.send("POST", "/api/spaces", { name: "空间 B" }, owner)).json<{ id: string }>()).id;

    // 1. L-11: MCP initialize reports 0.3.0, tools/list omits commit, tools/call commit returns mcp_import_commit_forbidden
    const rwPat = (await (await app.send("POST", "/api/tokens", { name: "mcp-rw", scopes: ["ledger:read", "ledger:write"] }, owner))
      .json<{ token: string }>()).token;
    const mcpPost = (body: object, token = rwPat) => app.fetch("/mcp", {
      method: "POST",
      headers: { Authorization: `Bearer ${token}`, Accept: "application/json", "Content-Type": "application/json" },
      body: JSON.stringify(body),
    });

    const init = await (await mcpPost({
      jsonrpc: "2.0", id: 1, method: "initialize",
      params: { protocolVersion: "2025-11-25", capabilities: {}, clientInfo: { name: "demo", version: "1.0" } },
    })).json<{ result: { serverInfo: { version: string } } }>();
    expect(init.result.serverInfo.version).toBe("0.3.0");

    const tools = await (await mcpPost({ jsonrpc: "2.0", id: 2, method: "tools/list" }))
      .json<{ result: { tools: Array<{ name: string; inputSchema: { properties: { action?: { enum?: string[] } } } }> } }>();
    const importTool = tools.result.tools.find((t) => t.name === "manage_import_batch")!;
    expect(importTool.inputSchema.properties.action?.enum).not.toContain("commit");

    const commitCall = await (await mcpPost({
      jsonrpc: "2.0", id: 3, method: "tools/call",
      params: { name: "manage_import_batch", arguments: { action: "commit", batch_id: "batch-demo" } },
    })).json<{ result: { isError: boolean; structuredContent: { error: string } } }>();
    expect(commitCall.result).toMatchObject({ isError: true, structuredContent: { error: "mcp_import_commit_forbidden" } });

    // 2. L-12: import-mappings CRUD + secret key rejection
    const badMapping = await app.send("PUT", `/api/spaces/${spaceA}/import-mappings`, {
      source_platform: "alipay",
      source_account_id: "demo-acct",
      mapping: { zip_password: "must-reject" },
    }, owner);
    expect(badMapping.status).toBe(400);

    const savedMapping = await app.send("PUT", `/api/spaces/${spaceA}/import-mappings`, {
      source_platform: "alipay",
      source_account_id: "demo-acct",
      mapping: { account_map: { "Cookie 密码": "acct_demo_01" } },
    }, owner);
    expect(savedMapping.status).toBe(200);
    expect(await savedMapping.json()).toMatchObject({
      profile: {
        space_id: spaceA,
        source_platform: "alipay",
        source_account_id: "demo-acct",
        mapping: { accounts: { "Cookie 密码": "acct_demo_01" } },
      },
    });

    // 3. L-12: Space-bound imports:ingest PAT validation & strict 5-route allowlist
    // Rejects missing space_id or mixing with ledger:write
    expect((await app.send("POST", "/api/tokens", { name: "bad-ingest-1", scopes: ["imports:ingest"] }, owner)).status).toBe(400);
    expect((await app.send("POST", "/api/tokens", { name: "bad-ingest-2", scopes: ["imports:ingest", "ledger:write"], space_id: spaceA }, owner)).status).toBe(400);

    const ingestPatRes = await app.send("POST", "/api/tokens", {
      name: "LetterRoost 桥接令牌",
      scopes: ["imports:ingest"],
      space_id: spaceA,
    }, owner);
    expect(ingestPatRes.status, await ingestPatRes.clone().text()).toBe(201);
    const { token: ingestToken } = await ingestPatRes.json<{ token: string }>();
    const ingestHeaders = { Authorization: `Bearer ${ingestToken}` };

    // Allowed #1: GET /api/spaces/:spaceA/import-mappings
    const readMap = await app.fetch(`/api/spaces/${spaceA}/import-mappings`, { headers: ingestHeaders });
    expect(readMap.status).toBe(200);
    expect((await readMap.json<{ profiles: unknown[] }>()).profiles).toHaveLength(1);

    // Allowed #2, #3, #4: POST /api/imports/batches, PUT .../original, POST .../chunks
    const origBytes = new TextEncoder().encode("synthetic-ingest-csv");
    const origSha = await crypto.subtle.digest("SHA-256", origBytes)
      .then((buf) => Array.from(new Uint8Array(buf)).map((b) => b.toString(16).padStart(2, "0")).join(""));

    const ingestRows = [{
      source_row_key: "ingest-r1",
      external_trade_no: "ingest-trade-1",
      occurred_on: "2026-06-12",
      direction: "expense",
      amount_cents: 1200,
      counterparty_name: "桥接示例商户",
    }];
    const bRes = await app.fetch("/api/imports/batches", {
      method: "POST",
      headers: { ...ingestHeaders, "Content-Type": "application/json", "Idempotency-Key": "ingest-batch-1" },
      body: JSON.stringify({
        space_id: spaceA,
        source_platform: "alipay",
        source_layer: "payer_channel",
        filename: "auto.csv",
        source_file_sha256: origSha,
        chunk_hashes: [await computeRequestHash(ingestRows)],
      }),
    });
    expect(bRes.status, await bRes.clone().text()).toBe(201);
    const { id: ingestBatchId } = await bRes.json<{ id: string }>();

    const putOrig = await app.fetch(`/api/imports/batches/${ingestBatchId}/original?space_id=${spaceA}`, {
      method: "PUT",
      headers: { ...ingestHeaders, "Content-Type": "application/octet-stream" },
      body: origBytes,
    });
    expect(putOrig.status).toBe(204);

    const postChunk = await app.fetch(`/api/imports/batches/${ingestBatchId}/chunks`, {
      method: "POST",
      headers: { ...ingestHeaders, "Content-Type": "application/json" },
      body: JSON.stringify({
        space_id: spaceA,
        chunk_index: 0,
        rows: ingestRows,
      }),
    });
    expect(postChunk.status, await postChunk.clone().text()).toBe(200);

    // Pre-populate Bank A statement via Web session so we can assert P1-2 (ingest PAT never receives other bank balances)
    const bankA = (await (await app.send("POST", `/api/spaces/${spaceA}/accounts`, {
      name: "隐私校验银行卡A",
      account_kind: "funding_account",
      funding_subtype: "debit_card",
    }, owner)).json<{ account: { id: string } }>()).account.id;
    const bankB = (await (await app.send("POST", `/api/spaces/${spaceA}/accounts`, {
      name: "桥接写入银行卡B",
      account_kind: "funding_account",
      funding_subtype: "debit_card",
    }, owner)).json<{ account: { id: string } }>()).account.id;
    expect((await app.send("POST", `/api/spaces/${spaceA}/monthly/2026-06/evidence-draft`, {
      statements: [{
        account_id: bankA,
        currency: "CNY",
        reference: "secret-bank-a-ref",
        opening_cents: 987654,
        closing_cents: 876543,
        debit_cents: 111111,
        credit_cents: 0,
      }],
    }, owner)).status).toBe(200);

    // Allowed #5: POST /api/spaces/:spaceA/monthly/:month/evidence-draft
    // P1-2: Response for imports:ingest PAT is a minimal receipt and MUST NOT echo Bank A's balance/reference!
    const postDraft = await app.fetch(`/api/spaces/${spaceA}/monthly/2026-06/evidence-draft`, {
      method: "POST",
      headers: { ...ingestHeaders, "Content-Type": "application/json" },
      body: JSON.stringify({
        sources: [{
          source_platform: "alipay",
          source_layer: "payer_channel",
          source_account_id: "demo-acct",
          currency: "CNY",
          count: 1,
          amount_cents: 1200,
          reference: "auto-2026-06",
        }],
      }),
    });
    expect(postDraft.status, await postDraft.clone().text()).toBe(200);
    const postDraftBody = await postDraft.json<Record<string, unknown>>();
    expect(postDraftBody).toMatchObject({
      ok: true,
      space_id: spaceA,
      month: "2026-06",
      sources: [expect.objectContaining({ reference: "auto-2026-06", amount_cents: 1200 })],
    });
    expect(postDraftBody).not.toHaveProperty("draft");
    expect(postDraftBody).not.toHaveProperty("statements");
    const postDraftRaw = JSON.stringify(postDraftBody);
    expect(postDraftRaw).not.toContain(bankA);
    expect(postDraftRaw).not.toContain("secret-bank-a-ref");
    expect(postDraftRaw).not.toContain("987654");
    expect(postDraftRaw).not.toContain("876543");

    // Ingesting Bank B statement also returns only Bank B receipt without leaking Bank A
    const postBankBDraft = await app.fetch(`/api/spaces/${spaceA}/monthly/2026-06/evidence-draft`, {
      method: "POST",
      headers: { ...ingestHeaders, "Content-Type": "application/json" },
      body: JSON.stringify({
        statements: [{
          account_id: bankB,
          currency: "CNY",
          reference: "ingest-bank-b-ref",
          opening_cents: 5000,
          closing_cents: 4500,
          debit_cents: 500,
          credit_cents: 0,
        }],
      }),
    });
    expect(postBankBDraft.status, await postBankBDraft.clone().text()).toBe(200);
    const postBankBBody = await postBankBDraft.json<Record<string, unknown>>();
    expect(postBankBBody).toMatchObject({
      ok: true,
      space_id: spaceA,
      month: "2026-06",
      statements: [expect.objectContaining({ account_id: bankB, reference: "ingest-bank-b-ref" })],
    });
    const postBankBRaw = JSON.stringify(postBankBBody);
    expect(postBankBRaw).not.toContain(bankA);
    expect(postBankBRaw).not.toContain("secret-bank-a-ref");
    expect(postBankBRaw).not.toContain("987654");

    // Web session can read the complete merged evidence draft (sources + Bank A + Bank B)
    const getDraft = await app.send("GET", `/api/spaces/${spaceA}/monthly/2026-06/evidence-draft`, undefined, owner);
    expect(getDraft.status).toBe(200);
    expect(await getDraft.json()).toMatchObject({
      month: "2026-06",
      draft: {
        sources: [expect.objectContaining({ reference: "auto-2026-06", amount_cents: 1200 })],
        statements: expect.arrayContaining([
          expect.objectContaining({ account_id: bankA, reference: "secret-bank-a-ref" }),
          expect.objectContaining({ account_id: bankB, reference: "ingest-bank-b-ref" }),
        ]),
      },
    });

    // P0-2: Even full ledger:write PAT CANNOT call /api/imports/batches/:id/commit (strictly Web Session only)
    const rwPatCommit = await app.fetch(`/api/imports/batches/${ingestBatchId}/commit`, {
      method: "POST",
      headers: { Authorization: `Bearer ${rwPat}`, "Content-Type": "application/json" },
      body: JSON.stringify({ space_id: spaceA }),
    });
    expect(rwPatCommit.status).toBe(403);
    expect(await rwPatCommit.json()).toEqual({ error: "web_session_required", code: "web_session_required" });

    // STRICTLY FORBIDDEN for imports:ingest PAT: commit, rollback, list batches, download original, MCP, Space B, write mappings, read ledger, read evidence-draft
    expect((await app.fetch(`/api/imports/batches/${ingestBatchId}/commit`, {
      method: "POST", headers: { ...ingestHeaders, "Content-Type": "application/json" }, body: JSON.stringify({ space_id: spaceA }),
    })).status).toBe(403);
    expect((await app.fetch(`/api/imports/batches/${ingestBatchId}/rollback`, {
      method: "POST", headers: { ...ingestHeaders, "Content-Type": "application/json" }, body: JSON.stringify({ space_id: spaceA }),
    })).status).toBe(403);
    expect((await app.fetch("/api/imports/batches", { headers: ingestHeaders })).status).toBe(403);
    expect((await app.fetch(`/api/imports/batches/${ingestBatchId}/original?space_id=${spaceA}`, { headers: ingestHeaders })).status).toBe(403);
    expect((await mcpPost({ jsonrpc: "2.0", id: 4, method: "ping" }, ingestToken)).status).toBe(403);
    expect((await app.fetch(`/api/spaces/${spaceB}/import-mappings`, { headers: ingestHeaders })).status).toBe(403);
    expect((await app.fetch(`/api/spaces/${spaceA}/import-mappings`, {
      method: "PUT", headers: { ...ingestHeaders, "Content-Type": "application/json" },
      body: JSON.stringify({ source_platform: "alipay", source_account_id: "x", mapping: {} }),
    })).status).toBe(403);
    expect((await app.fetch(`/api/spaces/${spaceA}/monthly/2026-06/evidence-draft`, { headers: ingestHeaders })).status).toBe(403);
    expect((await app.fetch(`/api/spaces/${spaceA}/ledger`, { headers: ingestHeaders })).status).toBe(403);
    expect((await app.fetch("/api/imports/batches", {
      method: "POST", headers: { ...ingestHeaders, "Content-Type": "application/json" },
      body: JSON.stringify({ space_id: spaceB, source_platform: "alipay", source_layer: "payer_channel", filename: "b.csv" }),
    })).status).toBe(403);

    // Web deletes import mapping cleanly
    expect((await app.send("DELETE", `/api/spaces/${spaceA}/import-mappings/alipay/demo-acct`, undefined, owner)).status).toBe(204);

    // 4. L-12: review-queue/count matches full review-queue & ledger accepts limit up to 500
    expect((await app.send("POST", `/api/spaces/${spaceA}/import-batches/${ingestBatchId}/commit`, {}, owner)).status).toBe(200);
    const fullQueue = await (await app.send("GET", `/api/spaces/${spaceA}/review-queue`, undefined, owner)).json<{ total_count: number }>();
    const countQueue = await (await app.send("GET", `/api/spaces/${spaceA}/review-queue/count`, undefined, owner)).json<{ total_count: number }>();
    expect(countQueue.total_count).toBe(fullQueue.total_count);
    expect(countQueue.total_count).toBeGreaterThan(0);

    const bigLimit = await app.send("GET", `/api/spaces/${spaceA}/ledger?limit=350&search=桥接`, undefined, owner);
    expect(bigLimit.status).toBe(200);
    expect(await bigLimit.json()).toMatchObject({ limit: 350, total_count: 1 });
  });
});
