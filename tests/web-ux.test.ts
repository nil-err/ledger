import { hasCredentialKey } from "../src/mapping-keys";
import { readFileSync } from "node:fs";
import { describe, expect, it } from "vitest";
import { centsToYuanInput, formatMoney, parseOptionalYuanToCents, parseYuanToCents } from "../web/format";
import { formatRouteUrl, parseRoute } from "../web/router";
import {
  applyThemeMode,
  buildQuickExpensePayload,
  buildQuickIncomePayload,
  buildQuickRefundPayload,
  buildQuickTransferPayload,
  computeRefundableOrderCents,
  extractWalletSavedMapping,
  filterWalletFundingAccounts,
  formatBankCardTitle,
  formatMonthlyTotals,
  loadReimbursements,
  mergePersistedMapping,
  parseDecimalRatio,
  parseThemeMode,
  persistThemeMode,
  pickLatestProfile,
  readThemeMode,
  resolveAccountCurrency,
  resolveBankFormFx,
  resolveWalletProfileSelection,
  saveMergedImportMapping,
  selectHighSignalRowBadges,
  shouldIgnoreShortcut,
  THEME_STORAGE_KEY,
} from "../web/ux-helpers";
import { createTestSeam } from "./helpers/seam";

it("loads the only outstanding reimbursement on page two", async () => {
  const rows = await loadReimbursements(async offset => {
    expect([0, 200]).toContain(offset);
    return { has_more: offset === 0, reimbursements: offset === 0 ?
      Array.from({ length: 200 }, () => ({ status: "paid", total_unpaid_base_cents: 0 })) :
      [{ status: "submitted", total_unpaid_base_cents: 123 }] };
  });
  expect(rows).toHaveLength(201);
  expect(rows.filter(r => r.status === "submitted").map(r => r.total_unpaid_base_cents)).toEqual([123]);
});

it("checks mapping credentials only at the top level", () => {
  expect(hasCredentialKey({ beneficiaries: { Cookie: "person", 密码: "demo" } })).toBe(false);
  for (const key of ["private_key", "cookie", "密码", "zip_password"]) expect(hasCredentialKey({ [key]: "demo" })).toBe(true);
});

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

  it("rejects invalid precision, European decimal commas, negatives when disallowed, zero when disallowed, and overflow", () => {
    expect(parseYuanToCents("1,234.56")).toBe(123456);
    expect(parseYuanToCents("-1,234,567.89", { allowNegative: true })).toBe(-123456789);
    expect(() => parseYuanToCents("19,99")).toThrow();
    expect(() => parseYuanToCents("12,34")).toThrow();
    expect(() => parseYuanToCents("1,23.45")).toThrow();
    expect(() => parseYuanToCents("1234,567")).toThrow();
    expect(() => parseYuanToCents("1,,000")).toThrow();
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

    // P1-8: review tab month filter set & clear round-trips cleanly in URL
    const reviewWithMonth = parseRoute("/review", "?space=sp_demo_1&month=2026-06&section=payments");
    expect(reviewWithMonth.month).toBe("2026-06");
    expect(formatRouteUrl(reviewWithMonth)).toBe("/review?space=sp_demo_1&month=2026-06&section=payments");
    expect(formatRouteUrl({ ...reviewWithMonth, month: "" })).toBe("/review?space=sp_demo_1&section=payments");
  });
});

describe("R1 P1 regression checks — currency sync, partial refund, profile reset/merge, FX ratio", () => {
  it("parses decimal FX rates into exact reduced positive integer ratios", () => {
    expect(parseDecimalRatio("7.25")).toEqual({ num: 29, den: 4 });
    expect(parseDecimalRatio("7.2")).toEqual({ num: 36, den: 5 });
    expect(parseDecimalRatio("1")).toEqual({ num: 1, den: 1 });
    expect(() => parseDecimalRatio("0")).toThrow();
    expect(() => parseDecimalRatio("-7.2")).toThrow();
    expect(() => parseDecimalRatio("7,25")).toThrow();
    expect(() => parseDecimalRatio("7.1234567")).toThrow();
  });

  it("syncs default foreign account currency, enforces same-currency transfer, and restricts wallet funding to CNY", () => {
    const accounts = [
      { id: "acct_usd", currency: "USD", account_kind: "funding_account", is_archived: false },
      { id: "acct_cny", currency: "CNY", account_kind: "funding_account", is_archived: false },
      { id: "acct_cny_old", currency: "CNY", account_kind: "funding_account", is_archived: true },
      { id: "ch_wx", currency: "CNY", account_kind: "payment_channel", is_archived: false },
    ];
    expect(resolveAccountCurrency(accounts, "acct_usd", "CNY")).toBe("USD");
    expect(resolveAccountCurrency(accounts, "acct_cny", "USD")).toBe("CNY");
    expect(resolveAccountCurrency(accounts, "", "CNY")).toBe("CNY");

    expect(filterWalletFundingAccounts(accounts).map((a) => a.id)).toEqual(["acct_cny"]);

    expect(() =>
      buildQuickTransferPayload({
        fromAccountId: "acct_usd",
        toAccountId: "acct_cny",
        fromAccountCurrency: "USD",
        toAccountCurrency: "CNY",
        transferType: "bank_transfer",
        amountYuan: "100.00",
        currency: "USD",
        baseCurrency: "CNY",
        baseAmountYuan: "720.00",
      }),
    ).toThrow(/币种不一致/);

    expect(
      buildQuickTransferPayload({
        fromAccountId: "acct_usd",
        toAccountId: "acct_usd_2",
        fromAccountCurrency: "USD",
        toAccountCurrency: "USD",
        transferType: "credit_repayment",
        amountYuan: "100.00",
        currency: "USD",
        baseCurrency: "CNY",
        baseAmountYuan: "720.00",
      }),
    ).toMatchObject({
      currency: "USD",
      amount_cents: 10000,
      base_amount_cents: 72000,
    });
  });

  it("computes remaining refundable order cents after partial refunds", () => {
    expect(
      computeRefundableOrderCents({
        allocated_order_cents: 10000,
        refunded_order_cents: 3500,
        allocated_base_cents: 10000,
        refunded_principal_base_cents: 3500,
      }),
    ).toBe(6500);

    expect(
      computeRefundableOrderCents({
        allocated_order_cents: 5000,
        refunded_order_cents: 1200,
        allocated_base_cents: 36000,
        refunded_principal_base_cents: 8640,
      }),
    ).toBe(3800);

    expect(
      computeRefundableOrderCents({
        allocated_order_cents: 2000,
        refunded_order_cents: 2000,
        allocated_base_cents: 2000,
        refunded_principal_base_cents: 2000,
      }),
    ).toBe(0);
  });

  it("clears stale channel, account, and beneficiary selections when switching saved wallet profiles", () => {
    const profileA = {
      space_id: "sp_1",
      source_platform: "wechat",
      source_account_id: "wallet_a",
      mapping: {
        kind: "wallet",
        channel_account_id: "ch_wx",
        accounts: { 零钱: "acct_1", 招行储蓄卡: "acct_2" },
        beneficiaries: { 家人: "ben_1" },
      },
      updated_at: "2026-05-01T00:00:00.000Z",
    };
    const profileB = {
      space_id: "sp_1",
      source_platform: "wechat",
      source_account_id: "wallet_b",
      mapping: {
        kind: "wallet",
        accounts: { 零钱: "acct_3" },
      },
      updated_at: "2026-06-01T00:00:00.000Z",
    };
    const common = {
      methodKeys: ["零钱", "招行储蓄卡"],
      beneficiaryKeys: ["家人"],
      activeFundingIds: new Set(["acct_1", "acct_2", "acct_3"]),
      activeChannelIds: new Set(["ch_wx"]),
      activeBeneficiaryIds: new Set(["ben_1"]),
    };

    const snapA = resolveWalletProfileSelection({ ...common, profile: profileA });
    expect(snapA).toEqual({
      source_account_id: "wallet_a",
      channel_account_id: "ch_wx",
      accounts: { 零钱: "acct_1", 招行储蓄卡: "acct_2" },
      beneficiaries: { 家人: "ben_1" },
      matchedCount: 4,
    });

    const snapB = resolveWalletProfileSelection({ ...common, profile: profileB });
    expect(snapB).toEqual({
      source_account_id: "wallet_b",
      channel_account_id: "",
      accounts: { 零钱: "acct_3", 招行储蓄卡: "" },
      beneficiaries: { 家人: "" },
      matchedCount: 1,
    });

    const cleared = resolveWalletProfileSelection({ ...common, profile: undefined });
    expect(cleared).toEqual({
      source_account_id: "",
      channel_account_id: "",
      accounts: { 零钱: "", 招行储蓄卡: "" },
      beneficiaries: { 家人: "" },
      matchedCount: 0,
    });
  });

  it("merges subset mapping updates with previously persisted keys instead of wiping absent entries", () => {
    const existingWallet = {
      kind: "wallet",
      channel_account_id: "ch_alipay",
      accounts: { 余额宝: "acct_1", 招行卡: "acct_2", 工行卡: "acct_3" },
      beneficiaries: { 家人: "ben_1", 室友: "ben_2" },
    };
    const subsetWallet = {
      kind: "wallet",
      accounts: { 余额宝: "acct_1_new" },
    };
    expect(mergePersistedMapping(existingWallet, subsetWallet)).toEqual({
      kind: "wallet",
      channel_account_id: "ch_alipay",
      accounts: { 余额宝: "acct_1_new", 招行卡: "acct_2", 工行卡: "acct_3" },
      beneficiaries: { 家人: "ben_1", 室友: "ben_2" },
    });

    const existingBank = {
      kind: "bank",
      currency: "USD",
      columns: { date: "day", account: "acct", balance: "bal" },
      accounts: {
        CardA: { source_account_id: "card_a", funding_account_id: "f1", debit: "out" },
        CardB: { source_account_id: "card_b", funding_account_id: "f2", debit: "out" },
      },
      events: { pay: "expense", back: "refund" },
    };
    const subsetBank = {
      kind: "bank",
      currency: "USD",
      columns: { date: "day", account: "acct" },
      accounts: {
        CardA: { source_account_id: "card_a_v2", funding_account_id: "f1", debit: "out" },
      },
      events: { pay: "expense" },
    };
    expect(mergePersistedMapping(existingBank, subsetBank)).toEqual({
      kind: "bank",
      currency: "USD",
      columns: { date: "day", account: "acct", balance: "bal" },
      accounts: {
        CardA: { source_account_id: "card_a_v2", funding_account_id: "f1", debit: "out" },
        CardB: { source_account_id: "card_b", funding_account_id: "f2", debit: "out" },
      },
      events: { pay: "expense", back: "refund" },
    });
  });

  it("removes explicitly cleared keys present in the current form while preserving absent historical keys", () => {
    const existingWallet = {
      kind: "wallet",
      channel_account_id: "ch_alipay",
      accounts: { 余额宝: "acct_1", 招行卡: "acct_2", 工行卡: "acct_3" },
      beneficiaries: { 家人: "ben_1", 室友: "ben_2" },
    };
    // Current bill has 余额宝, 招行卡, 家人 (does NOT contain 工行卡 or 室友);
    // user keeps 余额宝, explicitly clears channel, 招行卡, and 家人.
    const clearedWallet = mergePersistedMapping(
      existingWallet,
      {
        kind: "wallet",
        accounts: { 余额宝: "acct_1" },
      },
      {
        channelPresent: true,
        accounts: ["余额宝", "招行卡"],
        beneficiaries: ["家人"],
      },
    );
    expect(clearedWallet).toEqual({
      kind: "wallet",
      accounts: { 余额宝: "acct_1", 工行卡: "acct_3" },
      beneficiaries: { 室友: "ben_2" },
    });

    const existingBank = {
      kind: "bank",
      currency: "USD",
      columns: { date: "day", account: "acct", balance: "bal" },
      accounts: {
        CardA: { source_account_id: "card_a", funding_account_id: "f1", debit: "out" },
        CardB: { source_account_id: "card_b", funding_account_id: "f2", debit: "out" },
      },
      events: { pay: "expense", back: "refund" },
    };
    // User cleared optional "balance" column on current CSV while CardB & back did not appear in this CSV.
    const clearedBank = mergePersistedMapping(
      existingBank,
      {
        kind: "bank",
        currency: "USD",
        columns: { date: "day", account: "acct" },
        accounts: {
          CardA: { source_account_id: "card_a", funding_account_id: "f1", debit: "out" },
        },
        events: { pay: "expense" },
      },
      {
        columns: ["date", "account", "balance"],
        accounts: ["CardA"],
        events: ["pay"],
      },
    );
    expect(clearedBank).toEqual({
      kind: "bank",
      currency: "USD",
      columns: { date: "day", account: "acct" },
      accounts: {
        CardA: { source_account_id: "card_a", funding_account_id: "f1", debit: "out" },
        CardB: { source_account_id: "card_b", funding_account_id: "f2", debit: "out" },
      },
      events: { pay: "expense", back: "refund" },
    });
  });

  it("preserves fallback FX rate alongside base_amount column in bank form mapping", () => {
    expect(
      resolveBankFormFx({
        currency: "USD",
        baseCurrency: "CNY",
        hasBaseAmountColumn: true,
        fxRateText: "7.25",
      }),
    ).toEqual({ fx_rate_num: 29, fx_rate_den: 4 });

    expect(
      resolveBankFormFx({
        currency: "CNY",
        baseCurrency: "CNY",
        hasBaseAmountColumn: false,
        fxRateText: "7.25",
      }),
    ).toBeUndefined();

    expect(() =>
      resolveBankFormFx({
        currency: "USD",
        baseCurrency: "CNY",
        hasBaseAmountColumn: false,
        fxRateText: "",
      }),
    ).toThrow(/本位币实结列/);
  });

  it("retries GET /import-mappings when initial load failed and never overwrites remote history if GET still fails", async () => {
    let putCount = 0;
    const failedOutcome = await saveMergedImportMapping({
      profilesLoaded: false,
      cachedProfiles: [],
      profile: {
        source_platform: "alipay",
        source_account_id: "main_wallet",
        mapping: { kind: "wallet", accounts: { 余额宝: "acct_1" } },
        presentKeys: { channelPresent: true, accounts: ["余额宝"], beneficiaries: [] },
      },
      loadProfiles: async () => {
        throw new Error("network down");
      },
      putProfile: async () => {
        putCount += 1;
        throw new Error("must not call PUT");
      },
    });
    expect(failedOutcome.saved).toBe(false);
    expect(failedOutcome.profilesLoaded).toBe(false);
    expect(failedOutcome.warning).toContain("跳过");
    expect(putCount).toBe(0);

    let putPayload: Record<string, unknown> | undefined;
    const recoveredOutcome = await saveMergedImportMapping({
      profilesLoaded: false,
      cachedProfiles: [],
      profile: {
        source_platform: "alipay",
        source_account_id: "main_wallet",
        mapping: { kind: "wallet", accounts: { 余额宝: "acct_1_new" } },
        presentKeys: { channelPresent: false, accounts: ["余额宝"], beneficiaries: [] },
      },
      loadProfiles: async () => [
        {
          space_id: "sp_1",
          source_platform: "alipay",
          source_account_id: "main_wallet",
          mapping: {
            kind: "wallet",
            channel_account_id: "ch_alipay",
            accounts: { 余额宝: "acct_1", 历史工行: "acct_3" },
          },
          updated_at: "2026-05-01T00:00:00.000Z",
        },
      ],
      putProfile: async (body) => {
        putPayload = body.mapping;
        return {
          space_id: "sp_1",
          source_platform: body.source_platform,
          source_account_id: body.source_account_id,
          mapping: body.mapping,
          updated_at: "2026-06-01T00:00:00.000Z",
        };
      },
    });
    expect(recoveredOutcome.saved).toBe(true);
    expect(recoveredOutcome.profilesLoaded).toBe(true);
    expect(putPayload).toEqual({
      kind: "wallet",
      channel_account_id: "ch_alipay",
      accounts: { 余额宝: "acct_1_new", 历史工行: "acct_3" },
    });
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
    const settingsTs = readFileSync("web/settings.ts", "utf8");
    const mainTs = readFileSync("web/main.ts", "utf8");
    const stylesCss = readFileSync("web/styles.css", "utf8");

    expect(indexHtml).not.toContain("/healthz");
    expect(monthlyTs).not.toMatch(/（分）|\b分\s*·/);
    expect(reviewTs).not.toMatch(/（分）|（draft_import）|allocation_adjustments|（over_reimbursed）|已打款待冲抵/);
    expect(dictTs).not.toMatch(/Funding Account|Payment Channel|二级分类（Category）|name="account_id"/);
    expect(attachTs).not.toMatch(/魔数|R2 对象存储/);
    expect(uploadTs).not.toContain("JSON.stringify(item, null, 2)");
    expect(uploadTs).not.toContain('account.currency === "CNY"');
    // P1-9: global revoke & password-change copy states exact Web+OAuth scope and notes PAT/LifeLog unaffected
    expect(settingsTs).toContain("Web 登录会话与 OAuth 授权");
    expect(settingsTs).toContain("个人访问令牌（PAT）与 LifeLog 对账令牌不受影响");
    expect(settingsTs).not.toContain("吊销已授权的外部应用");
    expect(mainTs).toContain("Web 登录会话与 OAuth 授权");
    expect(mainTs).toContain("PAT 与 LifeLog 对账令牌不受影响");
    expect(stylesCss).toContain(".ledger-card");
    expect(stylesCss).toContain(".badge-muted");
    expect(stylesCss).toContain('../design-tokens/generated/tokens.css');
    expect(stylesCss).toContain("--ds-warning-badge-bg");
    expect(stylesCss).toContain("--ds-warning-badge-fg");
    expect(stylesCss).not.toMatch(/#0f1722|#162231|#1b4d89|#e09b3e|Georgia/i);
    expect(indexHtml).toContain("ds_theme_mode");
    expect(indexHtml).toContain("%23204D88");
    expect(indexHtml).not.toContain("%230f766e");
  });

  it("persists 3-state theme mode and isolates single-key shortcuts from editable controls and modals", () => {
    expect(parseThemeMode("dark")).toBe("dark");
    expect(parseThemeMode("light")).toBe("light");
    expect(parseThemeMode("system")).toBe("system");
    expect(parseThemeMode("invalid")).toBe("system");

    const store = new Map<string, string>();
    const storage = {
      getItem: (k: string) => store.get(k) ?? null,
      setItem: (k: string, v: string) => {
        store.set(k, v);
      },
    };
    const root = { dataset: {} as Record<string, string | undefined> };
    expect(readThemeMode(storage)).toBe("system");
    persistThemeMode("dark", { storage, root });
    expect(store.get(THEME_STORAGE_KEY)).toBe("dark");
    expect(root.dataset.theme).toBe("dark");
    persistThemeMode("light", { storage, root });
    expect(root.dataset.theme).toBe("light");
    persistThemeMode("system", { storage, root });
    expect(root.dataset.theme).toBeUndefined();
    applyThemeMode("dark", root);
    expect(root.dataset.theme).toBe("dark");

    expect(shouldIgnoreShortcut({ target: { tagName: "BODY" } }, { tagName: "BODY" }, false)).toBe(false);
    expect(shouldIgnoreShortcut({ target: { tagName: "INPUT" } }, null, false)).toBe(true);
    expect(shouldIgnoreShortcut({ target: { tagName: "TEXTAREA" } }, null, false)).toBe(true);
    expect(shouldIgnoreShortcut({ target: { tagName: "SELECT" } }, null, false)).toBe(true);
    expect(shouldIgnoreShortcut({ target: { tagName: "DIV", isContentEditable: true } }, null, false)).toBe(true);
    expect(shouldIgnoreShortcut({ target: { tagName: "BODY" } }, { tagName: "INPUT" }, false)).toBe(true);
    expect(shouldIgnoreShortcut({ target: { tagName: "BODY" } }, null, true)).toBe(true);
    expect(shouldIgnoreShortcut({ metaKey: true, target: { tagName: "BODY" } }, null, false)).toBe(true);
    expect(shouldIgnoreShortcut({ isComposing: true, target: { tagName: "BODY" } }, null, false)).toBe(true);
  });
});
