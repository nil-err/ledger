import { reset } from "cloudflare:test";
import { afterEach, describe, expect, it } from "vitest";
import { DEFAULT_CATEGORY_COUNT } from "../src/ledger/default-categories";
import { serializeSanitizedIdempotencyResponse } from "../src/ledger/idempotency";
import { isForeignKeysEnabled } from "../src/platform/d1";
import { buildAccountUpdatePayload, centsToDecimalString } from "../web/account-payload";
import { FakeExternalOAuth } from "./helpers/fake-external-oauth";
import { createTestSeam } from "./helpers/seam";

const ORIGIN = "https://ledger.example.com";
const BOOTSTRAP = "demo-bootstrap-secret";
const RESOURCE_METADATA = `${ORIGIN}/.well-known/oauth-protected-resource`;

interface BrowserSession {
  cookie: string;
  csrf: string;
  userId: string;
  personalId: string;
}

interface CreatedPatResponse {
  id: string;
  token: string;
  scopes: string[];
}

interface AccountDto {
  id: string;
  space_id: string;
  name: string;
  account_kind: "payment_channel" | "funding_account";
  funding_subtype: string | null;
  currency: string;
  billing_day: number | null;
  due_day: number | null;
  balance_snapshot_cents: number | null;
  balance_snapshot_at: string | null;
  is_archived: boolean;
}

interface CategoryDto {
  id: string;
  space_id: string;
  level: 1 | 2;
  parent_id: string | null;
  name: string;
  sort_order: number;
  is_archived: boolean;
}

interface TransferDto {
  id: string;
  space_id: string;
  from_account_id: string;
  to_account_id: string;
  from_account_name?: string;
  to_account_name?: string;
  transfer_type: string;
  currency: string;
  amount_cents: number;
  base_amount_cents: number;
  fx_rate_num: number | null;
  fx_rate_den: number | null;
  fx_source: string;
  transferred_on: string;
  idempotency_key: string;
  import_batch_id: string | null;
  note: string | null;
}

interface McpToolCallResponse {
  jsonrpc: "2.0";
  id: string | number | null;
  result?: {
    isError: boolean;
    content: Array<{ type: "text"; text: string }>;
    structuredContent: Record<string, unknown>;
  };
  error?: {
    code: number;
    message: string;
  };
}

async function setupApp(opts: { initialTime?: string } = {}) {
  const idp = new FakeExternalOAuth();
  const seam = await createTestSeam({
    upToPrefix: "0005",
    ...(opts.initialTime ? { initialTime: opts.initialTime } : {}),
    externalOAuth: idp,
    envOverrides: {
      PUBLIC_ORIGIN: ORIGIN,
      BOOTSTRAP_SECRET: BOOTSTRAP,
    },
  });

  function webRequest(
    path: string | URL,
    method = "GET",
    body?: object,
    session?: BrowserSession,
    overrides?: Record<string, string | null>,
  ) {
    const headers = new Headers();
    if (method !== "GET") {
      headers.set("Origin", ORIGIN);
      headers.set("Sec-Fetch-Site", "same-origin");
    }
    if (body !== undefined) headers.set("Content-Type", "application/json");
    if (session) {
      headers.set("Cookie", session.cookie);
      headers.set("X-CSRF-Token", session.csrf);
    }
    for (const [key, value] of Object.entries(overrides ?? {})) {
      if (value === null) headers.delete(key);
      else headers.set(key, value);
    }
    return seam.fetch(
      new Request(new URL(path, ORIGIN), {
        method,
        headers,
        ...(body !== undefined ? { body: JSON.stringify(body) } : {}),
      }),
    );
  }

  async function login(
    subject: string,
    loginOpts: { bootstrap?: boolean; invite?: string } = {},
  ): Promise<BrowserSession> {
    const start = await webRequest(
      loginOpts.bootstrap ? "/api/auth/bootstrap" : "/api/auth/login",
      "POST",
      {
        provider: "github",
        ...(loginOpts.bootstrap ? { secret: BOOTSTRAP } : {}),
        ...(loginOpts.invite ? { invite_code: loginOpts.invite } : {}),
      },
    );
    expect(start.status, await start.clone().text()).toBe(200);
    const loginCookie = start.headers.get("Set-Cookie")!.split(";")[0]!;
    const { authorization_url } = await start.json<{ authorization_url: string }>();
    const callbackUrl = idp.authorize(authorization_url, subject);
    const callbackRes = await webRequest(callbackUrl, "GET", undefined, undefined, { cookie: loginCookie });
    expect(callbackRes.status, await callbackRes.clone().text()).toBe(303);
    const sessionCookie = callbackRes.headers
      .getSetCookie()
      .find((value) => value.includes("ledger_session="))!
      .split(";")[0]!;
    const meRes = await webRequest("/api/web/me", "GET", undefined, undefined, { cookie: sessionCookie });
    expect(meRes.status).toBe(200);
    const me = await meRes.json<{
      user: { id: string };
      csrf_token: string;
      spaces: Array<{ id: string; kind: string }>;
    }>();
    return {
      cookie: sessionCookie,
      csrf: me.csrf_token,
      userId: me.user.id,
      personalId: me.spaces.find((s) => s.kind === "personal")!.id,
    };
  }

  async function issueInvite(session: BrowserSession, base = "/api/admin/invites", maxUses = 1, role = "member") {
    const res = await webRequest(
      base,
      "POST",
      {
        expires_at: new Date(seam.clock.nowMs() + 3600_000).toISOString(),
        max_uses: maxUses,
        role,
      },
      session,
    );
    expect(res.status, await res.clone().text()).toBe(201);
    return res.json<{ id: string; code: string }>();
  }

  async function createHousehold(
    session: BrowserSession,
    body: { name: string; timezone?: string; base_currency?: string } = { name: "示例家庭空间" },
  ): Promise<string> {
    const res = await webRequest("/api/spaces", "POST", body, session);
    expect(res.status, await res.clone().text()).toBe(201);
    return (await res.json<{ id: string }>()).id;
  }

  async function createPat(
    session: BrowserSession,
    body: Record<string, unknown> = { name: "演示 PAT" },
  ): Promise<CreatedPatResponse> {
    const res = await webRequest("/api/tokens", "POST", body, session);
    expect(res.status, await res.clone().text()).toBe(201);
    return res.json<CreatedPatResponse>();
  }

  async function mcpCall(
    token: string,
    toolName: string,
    args: Record<string, unknown>,
    id: string | number = 1,
  ) {
    const res = await seam.fetch(
      new Request(new URL("/mcp", ORIGIN), {
        method: "POST",
        headers: {
          Authorization: `Bearer ${token}`,
          Accept: "application/json",
          "Content-Type": "application/json",
        },
        body: JSON.stringify({
          jsonrpc: "2.0",
          id,
          method: "tools/call",
          params: { name: toolName, arguments: args },
        }),
      }),
    );
    return {
      response: res,
      body: (await res.clone().json()) as McpToolCallResponse,
    };
  }

  return {
    ...seam,
    webRequest,
    login,
    issueInvite,
    createHousehold,
    createPat,
    mcpCall,
  };
}

afterEach(async () => {
  await reset();
});

describe("T5 cumulative migration prefix (0001..0003 + 0005) and schema invariants", () => {
  it("applies 0001..0003 + 0005 cleanly and completes first real Transfer with NULL import_batch_id", async () => {
    const app = await setupApp();
    expect(app.migrationResult?.applied).toEqual([
      "0001_t1_foundation.sql",
      "0002_t2_identity_spaces.sql",
      "0003_t3_pat.sql",
      "0004_t4_oauth21.sql",
      "0005_t5_dictionaries_transfers.sql",
    ]);
    expect(await isForeignKeysEnabled(app.db)).toBe(true);

    const admin = await app.login("admin", { bootstrap: true });
    const base = `/api/spaces/${admin.personalId}`;

    const debitRes = await app.webRequest(
      `${base}/accounts`,
      "POST",
      {
        account_kind: "funding_account",
        funding_subtype: "debit_card",
        name: "acct_demo_debit_01",
      },
      admin,
    );
    expect(debitRes.status).toBe(201);
    const debit = (await debitRes.json<{ account: AccountDto }>()).account;

    const creditRes = await app.webRequest(
      `${base}/accounts`,
      "POST",
      {
        account_kind: "funding_account",
        funding_subtype: "credit_card",
        name: "acct_demo_credit_01",
        billing_day: 5,
        due_day: 23,
      },
      admin,
    );
    expect(creditRes.status).toBe(201);
    const credit = (await creditRes.json<{ account: AccountDto }>()).account;

    // First real Transfer write with import_batch_id = NULL
    const transferRes = await app.webRequest(
      `${base}/transfers`,
      "POST",
      {
        idempotency_key: "first-transfer-001",
        from_account_id: debit.id,
        to_account_id: credit.id,
        transfer_type: "credit_repayment",
        amount_cents: 123_45,
        note: "示例信用卡还款",
      },
      admin,
    );
    expect(transferRes.status).toBe(201);
    const payload = await transferRes.json<{ transfer: TransferDto; idempotent_replay: boolean }>();
    expect(payload.idempotent_replay).toBe(false);
    expect(payload.transfer).toMatchObject({
      space_id: admin.personalId,
      from_account_id: debit.id,
      to_account_id: credit.id,
      transfer_type: "credit_repayment",
      currency: "CNY",
      amount_cents: 123_45,
      base_amount_cents: 123_45,
      fx_source: "same_currency",
      import_batch_id: null,
      // 2026-06-15T16:30:00.000Z in Asia/Shanghai is 2026-06-16 (not UTC 2026-06-15)
      transferred_on: "2026-06-16",
    });

    // Recording first ledger movement locks Space Base Currency
    const spaceRow = await app.db
      .prepare("SELECT base_currency_locked FROM spaces WHERE id = ?")
      .bind(admin.personalId)
      .first<{ base_currency_locked: number }>();
    expect(spaceRow?.base_currency_locked).toBe(1);

    // import_batches table is writable and composite FK blocks cross-space batch references
    const otherSpace = await app.createHousehold(admin, { name: "另一空间" });
    await app.db
      .prepare(
        `INSERT INTO import_batches (id, space_id, created_by_user_id, source_platform, filename, status, created_at)
         VALUES ('batch_other', ?, ?, 'demo_bank', 'demo.csv', 'draft', ?)`,
      )
      .bind(otherSpace, admin.userId, app.clock.nowIso())
      .run();

    await expect(
      app.db
        .prepare(
          `INSERT INTO transfers (
             id, space_id, from_account_id, to_account_id, funding_account_kind,
             transfer_type, currency, amount_cents, base_amount_cents, fx_source,
             transferred_on, idempotency_key, import_batch_id, created_by_user_id, created_at, updated_at
           ) VALUES ('t_cross_batch', ?, ?, ?, 'funding_account', 'bank_transfer', 'CNY', 100, 100, 'same_currency',
             '2026-06-16', 'k_cross_batch', 'batch_other', ?, ?, ?)`,
        )
        .bind(admin.personalId, debit.id, credit.id, admin.userId, app.clock.nowIso(), app.clock.nowIso())
        .run(),
    ).rejects.toThrow(/FOREIGN KEY constraint failed/);

    expect(await app.db.prepare("PRAGMA foreign_key_check").all()).toMatchObject({ results: [] });
  });

  it("auto-seeds default Chinese two-level Categories for every new Space and enforces DB 2-level/cross-space/uniqueness constraints", async () => {
    const app = await setupApp();
    const admin = await app.login("admin", { bootstrap: true });
    const invite = await app.issueInvite(admin);
    const member = await app.login("invitee", { invite: invite.code });
    const householdId = await app.createHousehold(admin, { name: "示例家庭" });

    // Every new Space (admin Personal, invitee Personal, Household) received the full default tree
    for (const [spaceId, session] of [
      [admin.personalId, admin],
      [member.personalId, member],
      [householdId, admin],
    ] as const) {
      const res = await app.webRequest(`/api/spaces/${spaceId}/categories`, "GET", undefined, session);
      expect(res.status).toBe(200);
      const data = await res.json<{ categories: CategoryDto[]; tree: Array<CategoryDto & { children: CategoryDto[] }> }>();
      expect(data.categories.length).toBe(DEFAULT_CATEGORY_COUNT);
      expect(data.tree.map((r) => r.name)).toEqual(
        expect.arrayContaining(["餐饮", "交通", "购物", "居家", "医疗健康", "文化娱乐", "人情往来", "差旅报销"]),
      );
      const dining = data.tree.find((r) => r.name === "餐饮")!;
      expect(dining.children.map((c) => c.name)).toEqual(expect.arrayContaining(["三餐", "咖啡饮品", "零食生鲜"]));
    }

    // Idempotent seed-defaults on already seeded Space adds 0 rows
    const reseedRes = await app.webRequest(
      `/api/spaces/${admin.personalId}/categories/seed-defaults`,
      "POST",
      {},
      admin,
    );
    expect(reseedRes.status).toBe(200);
    expect((await reseedRes.json<{ seeded_count: number }>()).seeded_count).toBe(0);

    // Fetch level-1 and level-2 categories from admin Personal Space and Household Space
    const personalCats = (
      await (await app.webRequest(`/api/spaces/${admin.personalId}/categories`, "GET", undefined, admin)).json<{
        categories: CategoryDto[];
      }>()
    ).categories;
    const householdCats = (
      await (await app.webRequest(`/api/spaces/${householdId}/categories`, "GET", undefined, admin)).json<{
        categories: CategoryDto[];
      }>()
    ).categories;

    const personalL1 = personalCats.find((c) => c.level === 1 && c.name === "餐饮")!;
    const personalL2 = personalCats.find((c) => c.level === 2 && c.parent_id === personalL1.id)!;
    const householdL1 = householdCats.find((c) => c.level === 1 && c.name === "餐饮")!;

    // API rejects 3rd-level category
    const thirdLevelApi = await app.webRequest(
      `/api/spaces/${admin.personalId}/categories`,
      "POST",
      { level: 2, parent_id: personalL2.id, name: "非法三级" },
      admin,
    );
    expect(thirdLevelApi.status).toBe(400);
    expect(await thirdLevelApi.json()).toEqual({ error: "category_max_depth_exceeded" });

    // DB composite FK physically rejects 3rd-level category
    await expect(
      app.db
        .prepare(
          `INSERT INTO categories (id, space_id, level, parent_id, parent_level, name, sort_order, is_archived, created_at, updated_at)
           VALUES ('cat_3rd', ?, 2, ?, 1, '非法三级SQL', 0, 0, ?, ?)`,
        )
        .bind(admin.personalId, personalL2.id, app.clock.nowIso(), app.clock.nowIso())
        .run(),
    ).rejects.toThrow(/FOREIGN KEY constraint failed/);

    // API rejects cross-space parent_id
    const crossSpaceApi = await app.webRequest(
      `/api/spaces/${admin.personalId}/categories`,
      "POST",
      { level: 2, parent_id: householdL1.id, name: "跨空间子类" },
      admin,
    );
    expect(crossSpaceApi.status).toBe(400);
    expect(await crossSpaceApi.json()).toEqual({ error: "invalid_category_parent" });

    // DB composite FK physically rejects cross-space parent_id
    await expect(
      app.db
        .prepare(
          `INSERT INTO categories (id, space_id, level, parent_id, parent_level, name, sort_order, is_archived, created_at, updated_at)
           VALUES ('cat_cross', ?, 2, ?, 1, '跨空间SQL', 0, 0, ?, ?)`,
        )
        .bind(admin.personalId, householdL1.id, app.clock.nowIso(), app.clock.nowIso())
        .run(),
    ).rejects.toThrow(/FOREIGN KEY constraint failed/);

    // Same-parent duplicate rejected (409), while upsert=true reuses existing row matching ON CONFLICT
    const dupRes = await app.webRequest(
      `/api/spaces/${admin.personalId}/categories`,
      "POST",
      { level: 2, parent_id: personalL1.id, name: "三餐" },
      admin,
    );
    expect(dupRes.status).toBe(409);
    expect(await dupRes.json()).toEqual({ error: "category_name_exists" });

    const existingMeal = personalCats.find((c) => c.parent_id === personalL1.id && c.name === "三餐")!;
    const upsertRes = await app.webRequest(
      `/api/spaces/${admin.personalId}/categories`,
      "POST",
      { level: 2, parent_id: personalL1.id, name: "三餐", sort_order: 99, upsert: true },
      admin,
    );
    expect(upsertRes.status).toBe(201);
    const upserted = (await upsertRes.json<{ category: CategoryDto }>()).category;
    expect(upserted.id).toBe(existingMeal.id);
    expect(upserted.sort_order).toBe(99);

    // Top-level duplicate rejected by uq_categories_space_parent_name
    const dupRootRes = await app.webRequest(
      `/api/spaces/${admin.personalId}/categories`,
      "POST",
      { level: 1, name: "餐饮" },
      admin,
    );
    expect(dupRootRes.status).toBe(409);

    // Deleting level-1 category with children is blocked by ON DELETE RESTRICT (409 category_in_use),
    // while archiving it succeeds and deleting an unreferenced leaf succeeds (204)
    const delParentRes = await app.webRequest(
      `/api/spaces/${admin.personalId}/categories/${personalL1.id}`,
      "DELETE",
      undefined,
      admin,
    );
    expect(delParentRes.status).toBe(409);
    expect(await delParentRes.json()).toEqual({ error: "category_in_use" });

    const archiveParentRes = await app.webRequest(
      `/api/spaces/${admin.personalId}/categories/${personalL1.id}`,
      "PATCH",
      { is_archived: true },
      admin,
    );
    expect(archiveParentRes.status).toBe(200);
    expect((await archiveParentRes.json<{ category: CategoryDto }>()).category.is_archived).toBe(true);

    const customLeafRes = await app.webRequest(
      `/api/spaces/${admin.personalId}/categories`,
      "POST",
      { level: 2, parent_id: personalL1.id, name: "临时子分类" },
      admin,
    );
    expect(customLeafRes.status).toBe(201);
    const customLeaf = (await customLeafRes.json<{ category: CategoryDto }>()).category;

    const delLeafRes = await app.webRequest(
      `/api/spaces/${admin.personalId}/categories/${customLeaf.id}`,
      "DELETE",
      undefined,
      admin,
    );
    expect(delLeafRes.status).toBe(204);
  });
});

describe("T5 two-layer Accounts, archival integrity, Transfers, and command-level idempotency", () => {
  it("enforces Payment Channel vs Funding Account rules, balance snapshots, archival retention, and Transfer validation", async () => {
    const app = await setupApp();
    const admin = await app.login("admin", { bootstrap: true });
    const base = `/api/spaces/${admin.personalId}`;

    // Funding Account requires subtype; non-credit-card rejects billing_day; Payment Channel rejects subtype & balance snapshot
    for (const [body, expectedError] of [
      [{ account_kind: "funding_account", name: "无子类型" }, "invalid_funding_subtype"],
      [
        { account_kind: "funding_account", funding_subtype: "debit_card", name: "借记卡带账单日", billing_day: 5 },
        "invalid_billing_schedule",
      ],
      [
        { account_kind: "payment_channel", funding_subtype: "cash", name: "渠道带子类型" },
        "invalid_funding_subtype",
      ],
      [
        { account_kind: "payment_channel", name: "渠道带余额快照", balance_snapshot_cents: 1000 },
        "invalid_balance_snapshot",
      ],
      [
        { account_kind: "funding_account", funding_subtype: "cash", name: "浮点快照", balance_snapshot_cents: 12.5 },
        "invalid_balance_snapshot",
      ],
    ] as const) {
      const res = await app.webRequest(`${base}/accounts`, "POST", body, admin);
      expect(res.status, expectedError).toBe(400);
      expect(await res.json(), expectedError).toEqual({ error: expectedError });
    }

    // Create Payment Channel and two Funding Accounts (same name allowed across different account_kind)
    const channelRes = await app.webRequest(
      `${base}/accounts`,
      "POST",
      { account_kind: "payment_channel", name: "示例支付通道" },
      admin,
    );
    expect(channelRes.status).toBe(201);
    const channel = (await channelRes.json<{ account: AccountDto }>()).account;

    const walletRes = await app.webRequest(
      `${base}/accounts`,
      "POST",
      {
        account_kind: "funding_account",
        funding_subtype: "stored_value",
        name: "示例支付通道",
        balance_snapshot_cents: 50_000,
      },
      admin,
    );
    expect(walletRes.status).toBe(201);
    const wallet = (await walletRes.json<{ account: AccountDto }>()).account;
    expect(wallet.balance_snapshot_cents).toBe(50_000);
    expect(wallet.balance_snapshot_at).toBe(app.clock.nowIso());

    const cardRes = await app.webRequest(
      `${base}/accounts`,
      "POST",
      {
        account_kind: "funding_account",
        funding_subtype: "credit_card",
        name: "acct_demo_card_02",
        billing_day: 10,
        due_day: 28,
        balance_snapshot_cents: -120_000,
      },
      admin,
    );
    expect(cardRes.status).toBe(201);
    const card = (await cardRes.json<{ account: AccountDto }>()).account;

    // Update balance calibration snapshot and verify timestamp updates
    app.clock.advanceByMinutes(5);
    const snapUpdateRes = await app.webRequest(
      `${base}/accounts/${card.id}`,
      "PATCH",
      { balance_snapshot_cents: -80_000 },
      admin,
    );
    expect(snapUpdateRes.status).toBe(200);
    const updatedCard = (await snapUpdateRes.json<{ account: AccountDto }>()).account;
    expect(updatedCard.balance_snapshot_cents).toBe(-80_000);
    expect(updatedCard.balance_snapshot_at).toBe(app.clock.nowIso());

    // Invalid currency update returns 400 rather than leaking DB CHECK error
    expect(
      (await app.webRequest(`${base}/accounts/${card.id}`, "PATCH", { currency: "" }, admin)).status,
    ).toBe(400);
    expect(
      (await app.webRequest(`${base}/accounts/${card.id}`, "PATCH", { currency: null }, admin)).status,
    ).toBe(400);

    // Transfer rejects Payment Channel, same account, non-positive amounts, and invalid Gregorian dates
    for (const [body, expectedError] of [
      [
        {
          idempotency_key: "bad-channel",
          from_account_id: channel.id,
          to_account_id: card.id,
          transfer_type: "credit_repayment",
          amount_cents: 1000,
        },
        "funding_account_required",
      ],
      [
        {
          idempotency_key: "bad-same",
          from_account_id: wallet.id,
          to_account_id: wallet.id,
          transfer_type: "bank_transfer",
          amount_cents: 1000,
        },
        "same_transfer_account",
      ],
      [
        {
          idempotency_key: "bad-zero",
          from_account_id: wallet.id,
          to_account_id: card.id,
          transfer_type: "credit_repayment",
          amount_cents: 0,
        },
        "invalid_amount",
      ],
      [
        {
          idempotency_key: "bad-neg",
          from_account_id: wallet.id,
          to_account_id: card.id,
          transfer_type: "credit_repayment",
          amount_cents: -500,
        },
        "invalid_amount",
      ],
      [
        {
          idempotency_key: "bad-date",
          from_account_id: wallet.id,
          to_account_id: card.id,
          transfer_type: "credit_repayment",
          amount_cents: 500,
          transferred_on: "2026-02-30",
        },
        "invalid_calendar_date",
      ],
    ] as const) {
      const res = await app.webRequest(`${base}/transfers`, "POST", body, admin);
      expect(res.status, expectedError).toBe(400);
      expect(await res.json(), expectedError).toEqual({ error: expectedError });
    }

    // DB composite FK also physically blocks inserting a Transfer pointing at a Payment Channel
    await expect(
      app.db
        .prepare(
          `INSERT INTO transfers (
             id, space_id, from_account_id, to_account_id, funding_account_kind,
             transfer_type, currency, amount_cents, base_amount_cents, fx_source,
             transferred_on, idempotency_key, created_by_user_id, created_at, updated_at
           ) VALUES ('t_channel_sql', ?, ?, ?, 'funding_account', 'top_up', 'CNY', 100, 100, 'same_currency',
             '2026-06-16', 'k_channel_sql', ?, ?, ?)`,
        )
        .bind(admin.personalId, channel.id, wallet.id, admin.userId, app.clock.nowIso(), app.clock.nowIso())
        .run(),
    ).rejects.toThrow(/FOREIGN KEY constraint failed/);

    // Record a valid Transfer, then verify hard delete is blocked (409) while archive preserves reference
    const okTransferRes = await app.webRequest(
      `${base}/transfers`,
      "POST",
      {
        idempotency_key: "tr-archive-check",
        from_account_id: wallet.id,
        to_account_id: card.id,
        transfer_type: "credit_repayment",
        amount_cents: 40_000,
      },
      admin,
    );
    expect(okTransferRes.status).toBe(201);

    const delReferencedRes = await app.webRequest(`${base}/accounts/${wallet.id}`, "DELETE", undefined, admin);
    expect(delReferencedRes.status).toBe(409);
    expect(await delReferencedRes.json()).toEqual({ error: "account_in_use" });

    const archiveRes = await app.webRequest(
      `${base}/accounts/${wallet.id}`,
      "PATCH",
      { is_archived: true },
      admin,
    );
    expect(archiveRes.status).toBe(200);
    expect((await archiveRes.json<{ account: AccountDto }>()).account.is_archived).toBe(true);

    // Historical Transfer still lists with intact account name
    const listTransfersRes = await app.webRequest(`${base}/transfers`, "GET", undefined, admin);
    expect(listTransfersRes.status).toBe(200);
    const listed = (await listTransfersRes.json<{ transfers: TransferDto[] }>()).transfers;
    expect(listed).toHaveLength(1);
    expect(listed[0]).toMatchObject({
      from_account_id: wallet.id,
      from_account_name: wallet.name,
      to_account_id: card.id,
      to_account_name: card.name,
      amount_cents: 40_000,
    });

    // New Transfer using archived Funding Account is rejected
    const archivedTransferRes = await app.webRequest(
      `${base}/transfers`,
      "POST",
      {
        idempotency_key: "tr-after-archive",
        from_account_id: wallet.id,
        to_account_id: card.id,
        transfer_type: "credit_repayment",
        amount_cents: 1000,
      },
      admin,
    );
    expect(archivedTransferRes.status).toBe(409);
    expect(await archivedTransferRes.json()).toEqual({ error: "account_archived" });

    // Unreferenced Payment Channel can be deleted cleanly
    const delUnusedRes = await app.webRequest(`${base}/accounts/${channel.id}`, "DELETE", undefined, admin);
    expect(delUnusedRes.status).toBe(204);
  });

  it("enforces command-level sanitized idempotency (replay, 409 mismatch, concurrent collision, actor/namespace/space isolation) and Space timezone fallback", async () => {
    // 2026-06-15T16:30:00.000Z => 2026-06-16 in Asia/Shanghai, 2026-06-15 in America/Los_Angeles
    const app = await setupApp({ initialTime: "2026-06-15T16:30:00.000Z" });
    const owner = await app.login("owner", { bootstrap: true });
    const usSpaceId = await app.createHousehold(owner, {
      name: "示例美西家庭",
      timezone: "America/Los_Angeles",
      base_currency: "USD",
    });

    const householdInvite = await app.issueInvite(owner, `/api/spaces/${usSpaceId}/invites`, 1, "member");
    const member = await app.login("member", { invite: householdInvite.code });

    const ownerPat = await app.createPat(owner, { name: "所有者 PAT" });

    // Create two Funding Accounts in the Household Space (USD, America/Los_Angeles)
    const acctA = (
      await (
        await app.webRequest(
          `/api/spaces/${usSpaceId}/accounts`,
          "POST",
          { account_kind: "funding_account", funding_subtype: "debit_card", name: "acct_demo_us_01", currency: "USD" },
          owner,
        )
      ).json<{ account: AccountDto }>()
    ).account;
    const acctB = (
      await (
        await app.webRequest(
          `/api/spaces/${usSpaceId}/accounts`,
          "POST",
          { account_kind: "funding_account", funding_subtype: "stored_value", name: "acct_demo_us_02", currency: "USD" },
          owner,
        )
      ).json<{ account: AccountDto }>()
    ).account;

    // 1. Cross-currency integer ratio transfer (EUR -> USD) with omitted transferred_on -> America/Los_Angeles date 2026-06-15
    const fxBody = {
      idempotency_key: "idem-fx-001",
      from_account_id: acctA.id,
      to_account_id: acctB.id,
      transfer_type: "bank_transfer",
      currency: "EUR",
      amount_cents: 100_00,
      fx_rate_num: 1085,
      fx_rate_den: 1000,
      note: "跨币种演示流转",
    };

    const firstRes = await app.webRequest(`/api/spaces/${usSpaceId}/transfers`, "POST", fxBody, owner);
    expect(firstRes.status).toBe(201);
    const first = await firstRes.json<{ transfer: TransferDto; idempotent_replay: boolean }>();
    expect(first.idempotent_replay).toBe(false);
    expect(first.transfer).toMatchObject({
      currency: "EUR",
      amount_cents: 100_00,
      base_amount_cents: 108_50,
      fx_rate_num: 1085,
      fx_rate_den: 1000,
      fx_source: "manual_ratio",
      transferred_on: "2026-06-15",
    });

    // 2. Same key + same payload (with shuffled key order) replays identical Transfer
    const replayRes = await app.webRequest(
      `/api/spaces/${usSpaceId}/transfers`,
      "POST",
      {
        note: "跨币种演示流转",
        fx_rate_den: 1000,
        fx_rate_num: 1085,
        amount_cents: 100_00,
        currency: "EUR",
        transfer_type: "bank_transfer",
        to_account_id: acctB.id,
        from_account_id: acctA.id,
        idempotency_key: "idem-fx-001",
      },
      owner,
    );
    expect(replayRes.status).toBe(200);
    const replayed = await replayRes.json<{ transfer: TransferDto; idempotent_replay: boolean }>();
    expect(replayed.idempotent_replay).toBe(true);
    expect(replayed.transfer.id).toBe(first.transfer.id);

    // Verify stored response_json is sanitized (no session cookies, CSRF tokens, or PATs)
    const idemRow = await app.db
      .prepare("SELECT response_json, actor_user_id, credential_namespace FROM idempotency_records WHERE idempotency_key = ?")
      .bind("idem-fx-001")
      .first<{ response_json: string; actor_user_id: string; credential_namespace: string }>();
    expect(idemRow?.actor_user_id).toBe(owner.userId);
    expect(idemRow?.credential_namespace).toBe("web");
    expect(idemRow?.response_json).not.toContain(owner.csrf);
    expect(idemRow?.response_json).not.toContain(owner.cookie);

    // 3. Same key + different payload -> 409 Conflict
    const conflictRes = await app.webRequest(
      `/api/spaces/${usSpaceId}/transfers`,
      "POST",
      { ...fxBody, amount_cents: 200_00 },
      owner,
    );
    expect(conflictRes.status).toBe(409);
    expect(await conflictRes.json()).toEqual({ error: "idempotency_conflict" });

    // 4. Cross-actor isolation: Member B reusing Owner's idempotency_key in same Space -> 403
    const crossActorRes = await app.webRequest(`/api/spaces/${usSpaceId}/transfers`, "POST", fxBody, member);
    expect(crossActorRes.status).toBe(403);
    expect(await crossActorRes.json()).toEqual({ error: "idempotency_forbidden" });

    // 5. Cross-credential-namespace isolation: Owner reusing 'web' key via 'pat' MCP -> 403
    const crossNsMcp = await app.mcpCall(ownerPat.token, "record_transfer", {
      space_id: usSpaceId,
      ...fxBody,
    });
    expect(crossNsMcp.response.status).toBe(200);
    expect(crossNsMcp.body.result?.isError).toBe(true);
    expect(crossNsMcp.body.result?.structuredContent).toMatchObject({ error: "idempotency_forbidden" });

    // 6. Concurrent first-time same-key collision (same payload -> both converge to 1 row & same id)
    const concurrentSame = await Promise.all([
      app.webRequest(
        `/api/spaces/${usSpaceId}/transfers`,
        "POST",
        {
          idempotency_key: "idem-race-same",
          from_account_id: acctA.id,
          to_account_id: acctB.id,
          transfer_type: "top_up",
          amount_cents: 25_00,
        },
        owner,
      ),
      app.webRequest(
        `/api/spaces/${usSpaceId}/transfers`,
        "POST",
        {
          idempotency_key: "idem-race-same",
          from_account_id: acctA.id,
          to_account_id: acctB.id,
          transfer_type: "top_up",
          amount_cents: 25_00,
        },
        owner,
      ),
    ]);
    expect(concurrentSame.map((r) => r.status).sort()).toEqual([200, 201]);
    const sameBodies = await Promise.all(
      concurrentSame.map((r) => r.json<{ transfer: TransferDto; idempotent_replay: boolean }>()),
    );
    expect(sameBodies[0]!.transfer.id).toBe(sameBodies[1]!.transfer.id);
    expect(sameBodies.map((b) => b.idempotent_replay).sort()).toEqual([false, true]);

    // 7. Concurrent first-time same-key collision (different payloads -> one commits, one gets 409)
    const concurrentDiff = await Promise.all([
      app.webRequest(
        `/api/spaces/${usSpaceId}/transfers`,
        "POST",
        {
          idempotency_key: "idem-race-diff",
          from_account_id: acctA.id,
          to_account_id: acctB.id,
          transfer_type: "withdrawal",
          amount_cents: 30_00,
        },
        owner,
      ),
      app.webRequest(
        `/api/spaces/${usSpaceId}/transfers`,
        "POST",
        {
          idempotency_key: "idem-race-diff",
          from_account_id: acctA.id,
          to_account_id: acctB.id,
          transfer_type: "withdrawal",
          amount_cents: 99_00,
        },
        owner,
      ),
    ]);
    expect(concurrentDiff.map((r) => r.status).sort()).toEqual([201, 409]);

    const raceCount = await app.db
      .prepare("SELECT count(*) AS count FROM transfers WHERE space_id = ? AND idempotency_key IN ('idem-race-same', 'idem-race-diff')")
      .bind(usSpaceId)
      .first<{ count: number }>();
    expect(raceCount?.count).toBe(2);

    // 8. Cross-space isolation: same idempotency_key in Owner's Personal Space succeeds independently
    const pAcctA = (
      await (
        await app.webRequest(
          `/api/spaces/${owner.personalId}/accounts`,
          "POST",
          { account_kind: "funding_account", funding_subtype: "debit_card", name: "acct_demo_cn_01" },
          owner,
        )
      ).json<{ account: AccountDto }>()
    ).account;
    const pAcctB = (
      await (
        await app.webRequest(
          `/api/spaces/${owner.personalId}/accounts`,
          "POST",
          { account_kind: "funding_account", funding_subtype: "cash", name: "acct_demo_cn_02" },
          owner,
        )
      ).json<{ account: AccountDto }>()
    ).account;
    const otherSpaceSameKey = await app.webRequest(
      `/api/spaces/${owner.personalId}/transfers`,
      "POST",
      {
        idempotency_key: "idem-fx-001",
        from_account_id: pAcctA.id,
        to_account_id: pAcctB.id,
        transfer_type: "withdrawal",
        amount_cents: 10_000,
      },
      owner,
    );
    expect(otherSpaceSameKey.status).toBe(201);
  });
});

describe("T5 MCP tools, Web CSRF/PAT isolation, and Space write barrier", () => {
  it("exposes manage_ledger_dictionaries & record_transfer over MCP with scope checks, default Space fallback, and live Membership revocation", async () => {
    const app = await setupApp();
    const owner = await app.login("owner", { bootstrap: true });
    const householdId = await app.createHousehold(owner, { name: "共享家庭" });
    const invite = await app.issueInvite(owner, `/api/spaces/${householdId}/invites`, 1, "member");
    const member = await app.login("member", { invite: invite.code });

    const roPat = await app.createPat(owner, { name: "只读 PAT", scopes: ["ledger:read"] });
    const rwPat = await app.createPat(owner, { name: "读写 PAT", scopes: ["ledger:read", "ledger:write"] });
    const memberPat = await app.createPat(member, { name: "成员 PAT" });

    // tools/list includes both T5 deep tools
    const listToolsRes = await app.fetch(
      new Request(new URL("/mcp", ORIGIN), {
        method: "POST",
        headers: {
          Authorization: `Bearer ${roPat.token}`,
          Accept: "application/json",
          "Content-Type": "application/json",
        },
        body: JSON.stringify({ jsonrpc: "2.0", id: "tl", method: "tools/list" }),
      }),
    );
    const listTools = await listToolsRes.json<{ result: { tools: Array<{ name: string }> } }>();
    expect(listTools.result.tools.map((t) => t.name)).toEqual(expect.arrayContaining([
      "manage_ledger_dictionaries",
      "record_transfer",
    ]));

    // Read-only PAT can list dictionaries & transfers (defaulting to Personal Space when space_id omitted)
    const roListDict = await app.mcpCall(roPat.token, "manage_ledger_dictionaries", { action: "list" }, "ro-1");
    expect(roListDict.response.status).toBe(200);
    expect(roListDict.body.result?.isError).toBe(false);
    expect(roListDict.body.result?.structuredContent).toMatchObject({
      space_id: owner.personalId,
      base_currency: "CNY",
      timezone: "Asia/Shanghai",
    });

    const roListTransfers = await app.mcpCall(roPat.token, "record_transfer", { action: "list" }, "ro-2");
    expect(roListTransfers.response.status).toBe(200);
    expect(roListTransfers.body.result?.isError).toBe(false);

    // Read-only PAT is blocked with 403 insufficient_scope on mutating calls
    const roCreateAcct = await app.mcpCall(
      roPat.token,
      "manage_ledger_dictionaries",
      { action: "create_account", account_kind: "payment_channel", name: "被拒渠道" },
      "ro-3",
    );
    expect(roCreateAcct.response.status).toBe(403);
    expect(roCreateAcct.response.headers.get("WWW-Authenticate")).toBe(
      `Bearer realm="ledger", resource_metadata="${RESOURCE_METADATA}", error="insufficient_scope", scope="ledger:write"`,
    );

    const roRecordTransfer = await app.mcpCall(
      roPat.token,
      "record_transfer",
      {
        idempotency_key: "ro-blocked",
        from_account_id: "a",
        to_account_id: "b",
        transfer_type: "bank_transfer",
        amount_cents: 100,
      },
      "ro-4",
    );
    expect(roRecordTransfer.response.status).toBe(403);

    // Write PAT creates Payment Channel, 2 Funding Accounts (with balance snapshot), custom Category, and records Transfer in Household Space
    const c1 = await app.mcpCall(
      rwPat.token,
      "manage_ledger_dictionaries",
      {
        action: "create_account",
        space_id: householdId,
        account_kind: "funding_account",
        funding_subtype: "debit_card",
        name: "acct_demo_mcp_01",
        balance_snapshot_cents: 250_000,
      },
      "w-1",
    );
    expect(c1.body.result?.isError).toBe(false);
    const mcpAcct1 = c1.body.result?.structuredContent.account as AccountDto;

    const c2 = await app.mcpCall(
      rwPat.token,
      "manage_ledger_dictionaries",
      {
        action: "create_account",
        space_id: householdId,
        account_kind: "funding_account",
        funding_subtype: "credit_card",
        name: "acct_demo_mcp_02",
        billing_day: 1,
        due_day: 20,
      },
      "w-2",
    );
    expect(c2.body.result?.isError).toBe(false);
    const mcpAcct2 = c2.body.result?.structuredContent.account as AccountDto;

    const tr1 = await app.mcpCall(
      memberPat.token,
      "record_transfer",
      {
        space_id: householdId,
        idempotency_key: "mcp-tr-001",
        from_account_id: mcpAcct1.id,
        to_account_id: mcpAcct2.id,
        transfer_type: "credit_repayment",
        amount_cents: 88_800,
        note: "MCP 还款演示",
      },
      "m-1",
    );
    expect(tr1.body.result?.isError).toBe(false);
    expect(tr1.body.result?.structuredContent).toMatchObject({
      space_id: householdId,
      idempotent_replay: false,
      transfer: {
        amount_cents: 88_800,
        transferred_on: "2026-06-16",
      },
    });

    // Replay same key by member succeeds
    const trReplay = await app.mcpCall(
      memberPat.token,
      "record_transfer",
      {
        space_id: householdId,
        idempotency_key: "mcp-tr-001",
        from_account_id: mcpAcct1.id,
        to_account_id: mcpAcct2.id,
        transfer_type: "credit_repayment",
        amount_cents: 88_800,
        note: "MCP 还款演示",
      },
      "m-2",
    );
    expect(trReplay.body.result?.isError).toBe(false);
    expect(trReplay.body.result?.structuredContent).toMatchObject({ idempotent_replay: true });

    // Owner removes Member -> Member immediately loses both MCP (including idempotency replay!) and Web API access
    const removeRes = await app.webRequest(
      `/api/spaces/${householdId}/members/${member.userId}`,
      "DELETE",
      undefined,
      owner,
    );
    expect(removeRes.status).toBe(204);

    const replayAfterRemoval = await app.mcpCall(
      memberPat.token,
      "record_transfer",
      {
        space_id: householdId,
        idempotency_key: "mcp-tr-001",
        from_account_id: mcpAcct1.id,
        to_account_id: mcpAcct2.id,
        transfer_type: "credit_repayment",
        amount_cents: 88_800,
        note: "MCP 还款演示",
      },
      "m-3",
    );
    expect(replayAfterRemoval.body.result?.isError).toBe(true);
    expect(replayAfterRemoval.body.result?.structuredContent).toMatchObject({ error: "space_access_required" });

    expect((await app.webRequest(`/api/spaces/${householdId}/accounts`, "GET", undefined, member)).status).toBe(403);
    expect((await app.webRequest(`/api/spaces/${householdId}/transfers`, "GET", undefined, member)).status).toBe(403);
  });

  it("enforces CSRF and PAT isolation on Web dictionary/transfer endpoints and rolls back on mid-flight Space deletion", async () => {
    const app = await setupApp();
    const owner = await app.login("owner", { bootstrap: true });
    const householdId = await app.createHousehold(owner, { name: "安全测试家庭" });
    const pat = await app.createPat(owner, { name: "隔离测试 PAT" });
    const base = `/api/spaces/${householdId}`;

    // PAT cannot call Web Session dictionary or transfer endpoints (403 credential_not_allowed)
    for (const [method, path, body] of [
      ["GET", `${base}/accounts`, undefined],
      ["POST", `${base}/accounts`, { account_kind: "payment_channel", name: "pat-blocked" }],
      ["GET", `${base}/categories`, undefined],
      ["POST", `${base}/categories`, { level: 1, name: "pat-blocked" }],
      ["GET", `${base}/transfers`, undefined],
      [
        "POST",
        `${base}/transfers`,
        { idempotency_key: "k", from_account_id: "a", to_account_id: "b", transfer_type: "other", amount_cents: 100 },
      ],
    ] as const) {
      const res = await app.fetch(
        new Request(new URL(path, ORIGIN), {
          method,
          headers: {
            Authorization: `Bearer ${pat.token}`,
            ...(body ? { "Content-Type": "application/json" } : {}),
          },
          ...(body ? { body: JSON.stringify(body) } : {}),
        }),
      );
      expect(res.status, `PAT ${method} ${path}`).toBe(403);
      expect(await res.json()).toEqual({ error: "credential_not_allowed" });
    }

    // All three CSRF conditions enforced on Web write routes
    for (const [path, body] of [
      [`${base}/accounts`, { account_kind: "payment_channel", name: "csrf-blocked" }],
      [`${base}/categories`, { level: 1, name: "csrf-blocked" }],
      [
        `${base}/transfers`,
        { idempotency_key: "k", from_account_id: "a", to_account_id: "b", transfer_type: "other", amount_cents: 100 },
      ],
    ] as const) {
      for (const [headers, expectedError] of [
        [{ Origin: "https://evil.example.com" }, "invalid_origin"],
        [{ "Sec-Fetch-Site": "cross-site" }, "invalid_fetch_site"],
        [{ "X-CSRF-Token": null }, "invalid_csrf_token"],
      ] as const) {
        const res = await app.webRequest(path, "POST", body, owner, headers);
        expect(res.status, path).toBe(403);
        expect(await res.json()).toEqual({ error: expectedError });
      }
    }

    // Create two Funding Accounts, then simulate Space transitioning to 'deleting' inside final D1 batch
    const a1 = (
      await (
        await app.webRequest(
          `${base}/accounts`,
          "POST",
          { account_kind: "funding_account", funding_subtype: "debit_card", name: "acct_demo_race_1" },
          owner,
        )
      ).json<{ account: AccountDto }>()
    ).account;
    const a2 = (
      await (
        await app.webRequest(
          `${base}/accounts`,
          "POST",
          { account_kind: "funding_account", funding_subtype: "cash", name: "acct_demo_race_2" },
          owner,
        )
      ).json<{ account: AccountDto }>()
    ).account;

    // Trigger fires after the first _batch_guard (credential guard) and marks the Space 'deleting'
    // before spaceWriteGuard runs inside the same D1 batch.
    await app.db
      .prepare(
        `CREATE TRIGGER test_t5_deleting_race AFTER INSERT ON _batch_guard
         BEGIN UPDATE spaces SET status = 'deleting' WHERE id = '${householdId}'; END`,
      )
      .run();

    const raceTransferRes = await app.webRequest(
      `${base}/transfers`,
      "POST",
      {
        idempotency_key: "race-deleting-001",
        from_account_id: a1.id,
        to_account_id: a2.id,
        transfer_type: "withdrawal",
        amount_cents: 5000,
      },
      owner,
    );
    expect(raceTransferRes.status).toBe(409);
    expect(await raceTransferRes.json()).toEqual({ error: "space_access_changed" });

    // Zero leaked transfers or idempotency_records
    const leaked = await app.db.batch<{ count: number }>([
      app.db.prepare("SELECT count(*) AS count FROM transfers WHERE space_id = ?").bind(householdId),
      app.db.prepare("SELECT count(*) AS count FROM idempotency_records WHERE space_id = ?").bind(householdId),
    ]);
    expect(leaked[0]!.results[0]!.count).toBe(0);
    expect(leaked[1]!.results[0]!.count).toBe(0);
  });

  it("P1-1: rolls back first Transfer and refuses to lock mismatched Base Currency on concurrent Space currency change", async () => {
    const app = await setupApp();
    const owner = await app.login("owner", { bootstrap: true });
    const householdId = await app.createHousehold(owner, {
      name: "本位币竞态家庭",
      base_currency: "CNY",
    });
    const base = `/api/spaces/${householdId}`;

    const a1 = (
      await (
        await app.webRequest(
          `${base}/accounts`,
          "POST",
          { account_kind: "funding_account", funding_subtype: "debit_card", name: "acct_demo_fx_1" },
          owner,
        )
      ).json<{ account: AccountDto }>()
    ).account;
    const a2 = (
      await (
        await app.webRequest(
          `${base}/accounts`,
          "POST",
          { account_kind: "funding_account", funding_subtype: "cash", name: "acct_demo_fx_2" },
          owner,
        )
      ).json<{ account: AccountDto }>()
    ).account;

    // Simulate concurrent Space settings PATCH changing base_currency from CNY -> USD
    // after recordTransfer computed same_currency=CNY and before its final D1 batch commits.
    await app.db
      .prepare(
        `CREATE TRIGGER test_t5_base_currency_race AFTER INSERT ON _batch_guard
         WHEN (SELECT base_currency FROM spaces WHERE id = '${householdId}') = 'CNY'
         BEGIN
           UPDATE spaces SET base_currency = 'USD' WHERE id = '${householdId}';
         END`,
      )
      .run();

    const res = await app.webRequest(
      `${base}/transfers`,
      "POST",
      {
        idempotency_key: "race-base-currency-001",
        from_account_id: a1.id,
        to_account_id: a2.id,
        transfer_type: "bank_transfer",
        currency: "CNY",
        amount_cents: 500,
      },
      owner,
    );
    expect(res.status).toBe(409);
    expect(await res.json()).toEqual({ error: "space_access_changed" });

    // Entire batch rolled back: zero transfers, zero idempotency records, base_currency_locked stays 0
    const [transfersCnt, idemCnt, spaceState] = await app.db.batch<{
      count?: number;
      base_currency?: string;
      base_currency_locked?: number;
    }>([
      app.db.prepare("SELECT count(*) AS count FROM transfers WHERE space_id = ?").bind(householdId),
      app.db.prepare("SELECT count(*) AS count FROM idempotency_records WHERE space_id = ?").bind(householdId),
      app.db.prepare("SELECT base_currency, base_currency_locked FROM spaces WHERE id = ?").bind(householdId),
    ]);
    expect(transfersCnt!.results[0]!.count).toBe(0);
    expect(idemCnt!.results[0]!.count).toBe(0);
    expect(spaceState!.results[0]).toEqual({ base_currency: "CNY", base_currency_locked: 0 });
  });

  it("P1-2: preserves balance_snapshot_at when Web Account edit only renames or updates non-snapshot fields", async () => {
    const app = await setupApp({ initialTime: "2026-06-01T00:00:00.000Z" });
    const owner = await app.login("owner", { bootstrap: true });
    const base = `/api/spaces/${owner.personalId}`;

    const createRes = await app.webRequest(
      `${base}/accounts`,
      "POST",
      {
        account_kind: "funding_account",
        funding_subtype: "debit_card",
        name: "acct_demo_snap_old",
        balance_snapshot_cents: 500,
      },
      owner,
    );
    expect(createRes.status).toBe(201);
    const created = (await createRes.json<{ account: AccountDto }>()).account;
    expect(created.balance_snapshot_cents).toBe(500);
    expect(created.balance_snapshot_at).toBe("2026-06-01T00:00:00.000Z");

    // Advance clock 14 days to June 15 (re-login since Web Session TTL is 7 days),
    // then submit Web edit payload that only renames the account
    app.clock.advanceByDays(14);
    const ownerLater = await app.login("owner");
    const renamePayload = buildAccountUpdatePayload(created, {
      name: "acct_demo_snap_renamed",
      currency: created.currency,
      funding_subtype: "debit_card",
      billing_day: "",
      due_day: "",
      balance_snapshot: centsToDecimalString(created.balance_snapshot_cents),
      recalibrate_snapshot: false,
    });
    expect(Object.prototype.hasOwnProperty.call(renamePayload, "balance_snapshot_cents")).toBe(false);

    const renameRes = await app.webRequest(`${base}/accounts/${created.id}`, "PATCH", renamePayload, ownerLater);
    expect(renameRes.status).toBe(200);
    const renamed = (await renameRes.json<{ account: AccountDto }>()).account;
    expect(renamed.name).toBe("acct_demo_snap_renamed");
    expect(renamed.balance_snapshot_cents).toBe(500);
    expect(renamed.balance_snapshot_at).toBe("2026-06-01T00:00:00.000Z");

    // Explicitly checking recalibrate_snapshot refreshes balance_snapshot_at even with same amount
    const recalibratePayload = buildAccountUpdatePayload(renamed, {
      name: renamed.name,
      currency: renamed.currency,
      funding_subtype: "debit_card",
      balance_snapshot: centsToDecimalString(renamed.balance_snapshot_cents),
      recalibrate_snapshot: true,
    });
    expect(recalibratePayload.balance_snapshot_cents).toBe(500);

    const recalRes = await app.webRequest(`${base}/accounts/${created.id}`, "PATCH", recalibratePayload, ownerLater);
    expect(recalRes.status).toBe(200);
    const recalibrated = (await recalRes.json<{ account: AccountDto }>()).account;
    expect(recalibrated.balance_snapshot_cents).toBe(500);
    expect(recalibrated.balance_snapshot_at).toBe("2026-06-15T00:00:00.000Z");

    // Clearing balance_snapshot clears both value and timestamp
    const clearPayload = buildAccountUpdatePayload(recalibrated, {
      name: recalibrated.name,
      currency: recalibrated.currency,
      funding_subtype: "debit_card",
      balance_snapshot: "",
      recalibrate_snapshot: false,
    });
    expect(clearPayload.balance_snapshot_cents).toBeNull();
    const clearRes = await app.webRequest(`${base}/accounts/${created.id}`, "PATCH", clearPayload, ownerLater);
    expect(clearRes.status).toBe(200);
    const cleared = (await clearRes.json<{ account: AccountDto }>()).account;
    expect(cleared.balance_snapshot_cents).toBeNull();
    expect(cleared.balance_snapshot_at).toBeNull();
  });

  it("P1-3: stores only whitelisted structured Transfer fields in idempotency_records and excludes free-text note/URLs", async () => {
    const app = await setupApp();
    const owner = await app.login("owner", { bootstrap: true });
    const base = `/api/spaces/${owner.personalId}`;

    const a1 = (
      await (
        await app.webRequest(
          `${base}/accounts`,
          "POST",
          { account_kind: "funding_account", funding_subtype: "debit_card", name: "acct_demo_idem_1" },
          owner,
        )
      ).json<{ account: AccountDto }>()
    ).account;
    const a2 = (
      await (
        await app.webRequest(
          `${base}/accounts`,
          "POST",
          { account_kind: "funding_account", funding_subtype: "stored_value", name: "acct_demo_idem_2" },
          owner,
        )
      ).json<{ account: AccountDto }>()
    ).account;

    const syntheticUploadUrl = "https://ledger.example.com/upload?ticket=demo_one_time_ticket_xyz";
    const body = {
      idempotency_key: "idem-whitelist-001",
      from_account_id: a1.id,
      to_account_id: a2.id,
      transfer_type: "top_up",
      amount_cents: 15_000,
      note: `凭证链接 ${syntheticUploadUrl}`,
    };

    const firstRes = await app.webRequest(`${base}/transfers`, "POST", body, owner);
    expect(firstRes.status).toBe(201);
    const first = await firstRes.json<{ transfer: Record<string, unknown>; idempotent_replay: boolean }>();
    expect(first.idempotent_replay).toBe(false);
    expect(Object.prototype.hasOwnProperty.call(first.transfer, "note")).toBe(false);

    // Inspect raw D1 idempotency_records.response_json: must NOT contain free-text note or synthetic URL
    const idemRow = await app.db
      .prepare("SELECT response_json FROM idempotency_records WHERE space_id = ? AND idempotency_key = ?")
      .bind(owner.personalId, "idem-whitelist-001")
      .first<{ response_json: string }>();
    expect(idemRow).toBeTruthy();
    expect(idemRow!.response_json).not.toContain(syntheticUploadUrl);
    expect(idemRow!.response_json).not.toContain("demo_one_time_ticket_xyz");
    expect(idemRow!.response_json).not.toContain('"note"');

    // Replay returns the exact same stable structured result
    const replayRes = await app.webRequest(`${base}/transfers`, "POST", body, owner);
    expect(replayRes.status).toBe(200);
    const replayed = await replayRes.json<{ transfer: Record<string, unknown>; idempotent_replay: boolean }>();
    expect(replayed.idempotent_replay).toBe(true);
    expect(replayed.transfer).toEqual(first.transfer);

    // The Transfer table itself still preserves note for listing queries
    const listedRes = await app.webRequest(`${base}/transfers`, "GET", undefined, owner);
    expect(listedRes.status).toBe(200);
    const listed = (await listedRes.json<{ transfers: TransferDto[] }>()).transfers;
    expect(listed[0]?.note).toBe(`凭证链接 ${syntheticUploadUrl}`);

    // Idempotency serializer guardrail rejects unsanitized forbidden keys at runtime
    expect(() =>
      serializeSanitizedIdempotencyResponse({ transfer: { id: "t1", note: syntheticUploadUrl } }),
    ).toThrow(/unsanitized field/);
    expect(() =>
      serializeSanitizedIdempotencyResponse({ upload_ticket: "demo_ticket" }),
    ).toThrow(/unsanitized field/);
  });
});


it("omits billing fields when changing an account to investment", () => {
  expect(buildAccountUpdatePayload({
    account_kind: "funding_account", currency: "CNY", balance_snapshot_cents: null,
  }, {
    name: "示例理财账户", funding_subtype: "investment", billing_day: "5", due_day: "15",
  })).toEqual({
    name: "示例理财账户", currency: "CNY", funding_subtype: "investment",
  });
});
