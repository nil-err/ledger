// Run with node --test tests/review-center.browser.mjs on Linux with Chromium.
// Use a private TMPDIR for the disposable profile. No HTTP server or network.
import { test } from "node:test";
import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { mkdtempSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { build } from "vite";

function exercise({ reviewCenter, reviewFilters }) {
  const verify = (ok, message) => {
    if (!ok) throw new Error(message);
  };
  const payments = ["01", "02"].map((month, index) => ({
    payment_id: "demo-" + month,
    source_account_ids: ["wallet-" + month],
    version: index + 1,
    paid_on: "2026-" + month + "-01",
    currency: "CNY",
    amount_cents: 100,
    items: [{ reconcile_status: "reconciled", title: "<img>", merchant_name: "Demo Cafe" }],
    channel_account_id: "channel",
    reasons: ["missing_funding_account"],
  }));
  const accounts = ["cash", "card"].map((id) => ({ id, name: id, currency: "CNY", account_kind: "funding_account" }));
  const calls = [];
  const panel = reviewCenter({
    accounts,
    payments,
    history: { space_id: "demo", events: [], rules: [{ channel_id: "channel", currency: "CNY", account_id: "card" }] },
    api: (...args) => calls.push(args),
    run: (_button, action) => action(),
  });
  document.body.append(panel);
  const find = (text) => [...panel.querySelectorAll("button")].find((b) => b.textContent === text);
  const account = panel.querySelector("select");
  verify(!panel.querySelector("img") && panel.textContent.includes("建议 card") && !account.value, "suggestion only");
  panel.querySelectorAll("input")[0].click();
  panel.querySelectorAll("input")[1].click();
  account.value = "cash";
  find("预览差异").click();
  verify(!calls.length && panel.textContent.includes("未指认 → cash") && find("确认 2 笔"), "preview only");
  account.value = "card";
  account.dispatchEvent(new Event("change", { bubbles: true }));
  verify(!find("确认 2 笔") && !calls.length, "invalidate preview");
  find("预览差异").click();
  find("确认 2 笔").click();
  const [url, method, body] = calls[0];
  verify(
    calls.length === 1 &&
      method === "POST" &&
      url === "/api/spaces/demo/review-queue/confirm" &&
      body.account_id === "card" &&
      body.rows[1].version === 2 &&
      !body.remember,
    "commit preview",
  );
  let result;
  const monthChanges = [];
  const filters = reviewFilters(
    { payments, order_items: [], counts: { source_conflicts: 101 },
      source_conflicts: Array.from({ length: 100 }, () => ({ occurred_on: "2026-01-01", currency: "CNY" })),
      refunds: [{ refunded_on: "2026-02-02", currency: "USD" }] },
    (r) => (result = r),
    { onMonthChange: (m) => monthChanges.push(m) },
  );
  document.body.append(filters);
  filters.querySelector("input[type=month]").value = "2026-02";
  filters.querySelector("input[type=search]").value = "cafe";
  filters.requestSubmit();
  verify(result.payments.length === 1 && result.payments[0].version === 2 && !result.refunds.length, "filter");
  verify(monthChanges[0] === "2026-02", "month submit notifies route sync");
  filters.querySelector("select").value = "wallet-01";
  filters.requestSubmit();
  verify(!result.payments.length, "source account filter");
  verify(!result.source_conflicts.length && filters.textContent.includes("共 101 条，仅加载最近 100 条"), "truncated even after filtering");
  const clearBtn = [...filters.querySelectorAll("button")].find((b) => b.textContent === "清空");
  clearBtn.click();
  verify(monthChanges[monthChanges.length - 1] === "" && result.payments.length === 2, "month clear notifies route sync");
  const complete = reviewFilters({ payments, order_items: [], counts: { source_conflicts: 100 },
    source_conflicts: Array.from({ length: 100 }, () => ({})) }, () => {});
  verify(!complete.textContent.includes("仅加载"), "complete at limit");
  document.body.replaceChildren("review passed");
}

test("review preview has no writes and changes invalidate confirmation", async () => {
  const bundle = await build({
    configFile: false,
    logLevel: "silent",
    build: {
      lib: { entry: "web/review-center.ts", name: "center", formats: ["iife"] },
      write: false,
    },
  });
  const html = `<!doctype html><meta charset="utf-8"><body><script>${bundle[0].output[0].code}
    (${exercise.toString()})(center);</script>`;
  const output = execFileSync(
    "unshare",
    [
      "-Ucn",
      "chromium",
      "--headless",
      "--disable-gpu",
      "--disable-background-networking",
      "--no-first-run",
      "--disable-dev-shm-usage",
      "--user-data-dir=" + mkdtempSync(join(tmpdir(), "review-")),
      "--dump-dom",
      "data:text/html;base64," + Buffer.from(html).toString("base64"),
    ],
    { encoding: "utf8", timeout: 15000 },
  );
  assert.ok(output.includes("<body>review passed</body>"));
});

async function exerciseMonthlyHydration({ buildMonthlyPage }) {
  const verify = (ok, message) => {
    if (!ok) throw new Error(message);
  };
  const calls = [];
  const sampleReport = {
    space_id: "sp_demo",
    month: "2026-05",
    base_currency: "CNY",
    total_net_expense_base_cents: 20000,
    total_income_base_cents: 0,
    wallet_covered: true,
    pending: false,
    bank_balanced: true,
    sources: [],
    balances: [
      {
        id: "card_1",
        name: "招商储蓄卡",
        funding_subtype: "debit_card",
        currency: "CNY",
        is_archived: false,
        debit_cents: 20000,
        credit_cents: 0,
        movement_cents: -20000,
        statement: {
          opening_cents: 100000,
          debit_cents: 20000,
          credit_cents: 0,
          closing_cents: 80000,
          reference: "2026-05 招商账单",
        },
        difference_cents: 0,
        balanced: true,
      },
    ],
    unassigned: [],
    refunds: [],
    source_changes: [],
  };
  const savedDraft = {
    sources: [],
    statements: [
      {
        account_id: "card_1",
        currency: "CNY",
        opening_cents: 100000,
        debit_cents: 20000,
        credit_cents: 0,
        closing_cents: 80000,
        reference: "2026-05 招商账单",
      },
    ],
    updated_at: "2026-05-31T08:00:00.000Z",
  };
  const api = async (path, method = "GET", body) => {
    calls.push({ path, method, body });
    if (path.endsWith("/evidence-draft")) return { draft: savedDraft };
    if (path.endsWith("/preview")) {
      return { before: null, after: sampleReport, preview_hash: "hash-v1", expense_delta_base_cents: null };
    }
    if (path.endsWith("/confirm")) {
      return { before: null, after: sampleReport, preview_hash: "hash-v1", version: 1, confirmed_at: "2026-06-01T00:00:00.000Z" };
    }
    return { versions: [] };
  };

  const page = buildMonthlyPage({
    api,
    selected: { id: "sp_demo", name: "个人账本", kind: "personal", base_currency: "CNY", timezone: "Asia/Shanghai" },
    initialMonth: "2026-05",
    inform: () => {},
    onMonthChange: () => {},
    openReview: async () => {},
  });
  document.body.append(page);

  // Wait for async draft load + preview render
  for (let i = 0; i < 40; i++) {
    if (page.querySelector("input[name=approve]")) break;
    await new Promise((r) => setTimeout(r, 20));
  }
  const opening = page.querySelector("input[name=opening_yuan]");
  verify(opening && opening.value === "1000.00", "draft statement prefilled in yuan");
  const approve = page.querySelector("input[name=approve]");
  verify(Boolean(approve), "confirm checkbox rendered without being invalidated by draft hydration");
  const confirmBtn = [...page.querySelectorAll("button")].find((b) => b.textContent.includes("确认并保存 v1"));
  verify(Boolean(confirmBtn), "confirm button present");
  approve.click();
  confirmBtn.click();
  for (let i = 0; i < 40; i++) {
    if (calls.some((c) => c.path.endsWith("/confirm"))) break;
    await new Promise((r) => setTimeout(r, 20));
  }
  const confirmCall = calls.find((c) => c.path.endsWith("/confirm"));
  verify(Boolean(confirmCall) && confirmCall.body.preview_hash === "hash-v1", "confirm submitted on first load with draft");

  // Second instance: verify real user edit AFTER hydration still invalidates confirmation
  calls.length = 0;
  const page2 = buildMonthlyPage({
    api,
    selected: { id: "sp_demo", name: "个人账本", kind: "personal", base_currency: "CNY", timezone: "Asia/Shanghai" },
    initialMonth: "2026-05",
    inform: () => {},
    onMonthChange: () => {},
    openReview: async () => {},
  });
  document.body.replaceChildren(page2);
  for (let i = 0; i < 40; i++) {
    if (page2.querySelector("input[name=approve]")) break;
    await new Promise((r) => setTimeout(r, 20));
  }
  const refInput = page2.querySelector("input[name=reference]");
  refInput.value = "2026-05 招商账单-已改";
  refInput.dispatchEvent(new Event("input", { bubbles: true }));
  verify(!page2.querySelector("input[name=approve]") && page2.textContent.includes("凭证已修改"), "user edit invalidates confirmation");
  document.body.replaceChildren("monthly draft hydration passed");
}

test("monthly non-empty evidence draft hydration allows immediate confirm without false invalidation", async () => {
  const bundle = await build({
    configFile: false,
    logLevel: "silent",
    build: {
      lib: { entry: "web/monthly.ts", name: "monthlyMod", formats: ["iife"] },
      write: false,
    },
  });
  const html = `<!doctype html><meta charset="utf-8"><body><script>${bundle[0].output[0].code}
    (${exerciseMonthlyHydration.toString()})(monthlyMod).catch((err) => { document.body.textContent = "ERR:" + err.message; });</script>`;
  const output = execFileSync(
    "unshare",
    [
      "-Ucn",
      "chromium",
      "--headless",
      "--disable-gpu",
      "--disable-background-networking",
      "--no-first-run",
      "--disable-dev-shm-usage",
      "--user-data-dir=" + mkdtempSync(join(tmpdir(), "monthly-")),
      "--virtual-time-budget=3000",
      "--dump-dom",
      "data:text/html;base64," + Buffer.from(html).toString("base64"),
    ],
    { encoding: "utf8", timeout: 15000 },
  );
  assert.ok(output.includes("<body>monthly draft hydration passed</body>"), output);
});
