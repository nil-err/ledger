import { readFileSync } from "node:fs";
import { describe, expect, it } from "vitest";
import { centsToYuanInput, formatMoney, parseOptionalYuanToCents, parseYuanToCents } from "../web/format";
import { formatRouteUrl, parseRoute } from "../web/router";
import {
  buildQuickExpensePayload,
  buildQuickIncomePayload,
  buildQuickRefundPayload,
  buildQuickTransferPayload,
  extractWalletSavedMapping,
  formatBankCardTitle,
  formatMonthlyTotals,
  pickLatestProfile,
  selectHighSignalRowBadges,
} from "../web/ux-helpers";
import { createTestSeam } from "./helpers/seam";

describe("web/format — BigInt exact yuan/cents conversion & formatting", () => {
  it("converts classic floating-point edge cases without rounding drift", () => {
    expect(parseYuanToCents("0.1")).toBe(10);
    expect(parseYuanToCents("0.2")).toBe(20);
    expect(parseYuanToCents("19.99")).toBe(1999);
    expect(parseYuanToCents("1.15")).toBe(115);
    expect(parseYuanToCents("35.85")).toBe(3585);
    expect(parseYuanToCents("0.29")).toBe(29);
    expect(parseYuanToCents("28.5")).toBe(2850);
    expect(parseYuanToCents("1,234.50")).toBe(123450);
    expect(parseYuanToCents("9999999999.99")).toBe(999999999999);
    expect(parseYuanToCents("-50.05", { allowNegative: true })).toBe(-5005);
    expect(parseYuanToCents("0", { allowZero: true })).toBe(0);
    expect(parseOptionalYuanToCents("   ")).toBeNull();
  });

  it("rejects invalid precision, negatives when disallowed, zero when disallowed, and overflow", () => {
    expect(() => parseYuanToCents("1.001")).toThrow();
    expect(() => parseYuanToCents("1e2")).toThrow();
    expect(() => parseYuanToCents("abc")).toThrow();
    expect(() => parseYuanToCents("-1.00", { allowNegative: false })).toThrow();
    expect(() => parseYuanToCents("0.00", { allowZero: false })).toThrow();
    expect(() => parseYuanToCents("999999999999999.99")).toThrow();
  });

  it("formats integer cents back to exact yuan input strings and display money", () => {
    expect(centsToYuanInput(0)).toBe("0.00");
    expect(centsToYuanInput(5)).toBe("0.05");
    expect(centsToYuanInput(12050)).toBe("120.50");
    expect(centsToYuanInput(-5005)).toBe("-50.05");
    expect(centsToYuanInput(9007199254740991)).toBe("90071992547409.91");
    expect(centsToYuanInput(null)).toBe("");

    expect(formatMoney(123450, "CNY")).toBe("¥1,234.50");
    expect(formatMoney(1999, "USD")).toBe("$19.99");
    expect(formatMoney(2000, "CNY", true)).toBe("+¥20.00");
    expect(formatMoney(-5005, "CNY", true)).toBe("-¥50.05");
    expect(formatMoney(1000, "AUD")).toBe("AUD 10.00");
  });
});

describe("web/router — clean URL routing round-trips & sanitization", () => {
  it("parses and serializes tabs, space, month, settings sub-tabs, and overview filters", () => {
    const monthly = parseRoute("/monthly", "?space=sp_demo_1&month=2026-05");
    expect(monthly.tab).toBe("monthly");
    expect(monthly.spaceId).toBe("sp_demo_1");
    expect(monthly.month).toBe("2026-05");
    expect(formatRouteUrl(monthly)).toBe("/monthly?space=sp_demo_1&month=2026-05");

    const settingsByPath = parseRoute("/settings/security", "?space=sp_demo_1");
    expect(settingsByPath.tab).toBe("settings");
    expect(settingsByPath.settingsSection).toBe("security");
    expect(formatRouteUrl(settingsByPath)).toBe("/settings?space=sp_demo_1&section=security");

    const overview = parseRoute(
      "/",
      "?space=sp_demo_1&preset=custom&from=2026-01-01&to=2026-01-31&view=incomes&q=%E5%92%96%E5%95%A1&review=needs_review&basis=reimbursed_only&exclude_review=1",
    );
    expect(overview.tab).toBe("overview");
    expect(overview.overview).toEqual({
      preset: "custom",
      from: "2026-01-01",
      to: "2026-01-31",
      view: "incomes",
      q: "咖啡",
      review: "needs_review",
      basis: "reimbursed_only",
      exclude_review: true,
    });
    expect(parseRoute("/", formatRouteUrl(overview).split("?")[1] ?? "")).toEqual(overview);
  });

  it("sanitizes invalid tabs, months, and malformed IDs safely", () => {
    const fallback = parseRoute("/nonexistent", "?space=bad/id&month=2026-13&section=hack");
    expect(fallback.tab).toBe("overview");
    expect(fallback.spaceId).toBeNull();
    expect(fallback.month).toBe("");
    expect(fallback.settingsSection).toBe("accounts");
  });
});

describe("Persisted import mapping reuse & quick-record payload helpers", () => {
  it("picks the most recently updated mapping profile and extracts saved accounts/channel/beneficiaries", () => {
    const profiles = [
      {
        space_id: "sp_1",
        source_platform: "alipay",
        source_account_id: "old_wallet",
        mapping: { kind: "wallet", accounts: { 卡甲: "acct_old" } },
        updated_at: "2026-05-01T00:00:00.000Z",
      },
      {
        space_id: "sp_1",
        source_platform: "alipay",
        source_account_id: "main_wallet",
        mapping: {
          kind: "wallet",
          channel_account_id: "ch_alipay",
          accounts: { 卡甲: "acct_new" },
          beneficiaries: { 家人: "ben_1" },
        },
        updated_at: "2026-06-01T00:00:00.000Z",
      },
    ];
    const latest = pickLatestProfile(profiles, "alipay");
    expect(latest?.source_account_id).toBe("main_wallet");
    expect(extractWalletSavedMapping(latest!)).toEqual({
      kind: "wallet",
      channel_account_id: "ch_alipay",
      accounts: { 卡甲: "acct_new" },
      beneficiaries: { 家人: "ben_1" },
    });
  });

  it("builds exact yuan-to-cents payloads for expense, income, transfer, and refund", () => {
    expect(
      buildQuickExpensePayload({
        title: "美式咖啡",
        amountYuan: "28.50",
        categoryId: "cat_food",
        fundingAccountId: "acct_cash",
        accountingType: "daily_expense",
        currency: "CNY",
        baseCurrency: "CNY",
      }),
    ).toMatchObject({
      merchant_name: "美式咖啡",
      title: "美式咖啡",
      amount_cents: 2850,
      payment_currency: "CNY",
      funding_account_id: "acct_cash",
    });

    expect(
      buildQuickIncomePayload({
        title: "兼职稿费",
        counterparty: "示例出版社",
        amountYuan: "1,200.00",
        incomeType: "real_income",
        categoryId: "cat_inc",
        destinationAccountId: "acct_bank",
        currency: "CNY",
        baseCurrency: "CNY",
      }),
    ).toMatchObject({
      title: "兼职稿费",
      amount_cents: 120000,
      destination_account_id: "acct_bank",
    });

    expect(
      buildQuickTransferPayload({
        fromAccountId: "acct_bank",
        toAccountId: "acct_wallet",
        transferType: "top_up",
        amountYuan: "300.00",
        currency: "CNY",
        baseCurrency: "CNY",
      }),
    ).toMatchObject({
      from_account_id: "acct_bank",
      to_account_id: "acct_wallet",
      amount_cents: 30000,
    });

    expect(
      buildQuickRefundPayload({
        orderItemId: "item_1",
        amountYuan: "19.99",
        currency: "CNY",
        baseCurrency: "CNY",
      }),
    ).toMatchObject({
      order_item_id: "item_1",
      amount_cents: 1999,
    });

    expect(() =>
      buildQuickTransferPayload({
        fromAccountId: "same",
        toAccountId: "same",
        transferType: "bank_transfer",
        amountYuan: "10.00",
        currency: "CNY",
        baseCurrency: "CNY",
      }),
    ).toThrow();
  });

  it("supports GET /api/spaces/:spaceId/reconciliation/grants for Settings LifeLog UI without leaking token hashes", async () => {
    const origin = "https://ledger.example.com";
    const bootstrap = crypto.randomUUID();
    const seam = await createTestSeam({
      initialTime: "2026-06-15T08:00:00.000Z",
      envOverrides: {
        PUBLIC_ORIGIN: origin,
        BOOTSTRAP_SECRET: bootstrap,
        JWT_SIGNING_SECRET: "demo-ux-jwt-secret-0123456789abcdef",
        TOTP_KEY: "0123456789abcdef0123456789abcdef0123456789",
        RECONCILIATION_DAY_ENABLED: "false",
      },
    });
    const postHeaders = { "Content-Type": "application/json", Origin: origin, "Sec-Fetch-Site": "same-origin" };
    const boot = await seam.fetch("/api/auth/bootstrap", {
      method: "POST",
      headers: postHeaders,
      body: JSON.stringify({ username: "demo-ux", password: "synthetic-password-1234", invite_code: bootstrap }),
    });
    const cookie = boot.headers.getSetCookie().find((c) => c.includes("ledger_session="))!.split(";")[0]!;
    const me = await (await seam.fetch("/api/web/me", { headers: { Cookie: cookie } })).json<{
      csrf_token: string;
      default_space_id: string;
    }>();
    const grantsUrl = `/api/spaces/${me.default_space_id}/reconciliation/grants`;

    const disabledRes = await seam.fetch(grantsUrl, { headers: { Cookie: cookie } });
    expect(disabledRes.status).toBe(200);
    expect(await disabledRes.json()).toEqual({ enabled: false, grants: [] });

    seam.env.RECONCILIATION_DAY_ENABLED = "true";
    const issued = await seam.fetch(grantsUrl, {
      method: "POST",
      headers: { ...postHeaders, Cookie: cookie, "X-CSRF-Token": me.csrf_token },
      body: JSON.stringify({ expires_in_days: 7 }),
    });
    expect(issued.status).toBe(201);
    const { id, token } = await issued.json<{ id: string; token: string }>();

    const listRes = await seam.fetch(grantsUrl, { headers: { Cookie: cookie } });
    expect(listRes.status).toBe(200);
    const listBody = await listRes.json<{ enabled: boolean; grants: Array<Record<string, unknown>> }>();
    expect(listBody.enabled).toBe(true);
    expect(listBody.grants).toHaveLength(1);
    expect(listBody.grants[0]).toMatchObject({ id, revoked_at: null });
    expect(listBody.grants[0]).not.toHaveProperty("token_hash");
    expect(JSON.stringify(listBody)).not.toContain(token);

    const dayBlocked = await seam.fetch(grantsUrl, { headers: { Authorization: `Bearer ${token}` } });
    expect(dayBlocked.status).toBe(403);
  });
});

describe("Tier-2 UI/UX invariants — no integer cents, no raw UUIDs, capped row badges, plain Chinese copy", () => {
  it("formats monthly card titles with real account names and totals in yuan (zero integer cents)", () => {
    const title = formatBankCardTitle({
      funding_subtype: "debit_card",
      name: "工资招行卡",
      currency: "CNY",
      is_archived: false,
    });
    expect(title).toBe("储蓄卡 · 工资招行卡（CNY）");

    const totals = formatMonthlyTotals({
      base_currency: "CNY",
      total_net_expense_base_cents: 12050,
      total_income_base_cents: 50000,
    });
    expect(totals).toBe("净支出 ¥120.50 · 收入 ¥500.00");
    expect(totals).not.toContain("分");
  });

  it("caps collapsed overview ledger row badges to at most 3 high-signal pills", () => {
    const badges = selectHighSignalRowBadges({
      reconcile_status: "needs_review",
      accounting_type: "asset_purchase",
      is_estimated: true,
      detail_status: "summary_only",
      promo_unsplit: true,
      refunds: [{ id: "r1" }],
      payment: { order_count: 3 },
    });
    expect(badges.length).toBeLessThanOrEqual(3);
    expect(badges.map((b) => b.text)).toEqual(["待核对", "固定资产", "已退 1 笔"]);
  });

  it("keeps web templates free of /healthz links, integer-cent prompts, raw JSON dumps, and jargon", () => {
    const indexHtml = readFileSync("web/index.html", "utf8");
    const monthlyTs = readFileSync("web/monthly.ts", "utf8");
    const reviewTs = readFileSync("web/review.ts", "utf8");
    const dictTs = readFileSync("web/dictionaries.ts", "utf8");
    const attachTs = readFileSync("web/attachments.ts", "utf8");
    const uploadTs = readFileSync("web/statement-upload.ts", "utf8");
    const stylesCss = readFileSync("web/styles.css", "utf8");

    expect(indexHtml).not.toContain("/healthz");
    expect(monthlyTs).not.toMatch(/（分）|\b分\s*·/);
    expect(reviewTs).not.toMatch(/（分）|（draft_import）|allocation_adjustments|（over_reimbursed）|已打款待冲抵/);
    expect(dictTs).not.toMatch(/Funding Account|Payment Channel|二级分类（Category）|name="account_id"/);
    expect(attachTs).not.toMatch(/魔数|R2 对象存储/);
    expect(uploadTs).not.toContain("JSON.stringify(item, null, 2)");
    expect(uploadTs).not.toContain('account.currency === "CNY"');
    expect(stylesCss).toContain(".ledger-card");
    expect(stylesCss).toContain(".badge-muted");
  });
});
