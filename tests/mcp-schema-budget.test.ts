import { Buffer } from "node:buffer";
import { expect, it } from "vitest";
import { createTestSeam } from "./helpers/seam";

const ORIGIN = "https://ledger.example.com";
const BOOTSTRAP = crypto.randomUUID();
const SCHEMA_BUDGET_BYTES = 1800;

async function setupMcp(scopes = ["ledger:read", "ledger:write"]) {
  const seam = await createTestSeam({
    envOverrides: { PUBLIC_ORIGIN: ORIGIN, BOOTSTRAP_SECRET: BOOTSTRAP },
  });
  function post(path: string, payload: object, headers: Record<string, string> = {}) {
    return seam.fetch(path, {
      method: "POST",
      headers: {
        "Content-Type": "application/json",
        Origin: ORIGIN,
        "Sec-Fetch-Site": "same-origin",
        ...headers,
      },
      body: JSON.stringify(payload),
    });
  }

  const start = await post("/api/auth/bootstrap", { username: "demo-schema-owner", password: "synthetic-password", invite_code: BOOTSTRAP });
  expect(start.status).toBe(200);
  const cookie = start.headers.getSetCookie()
    .find((value) => value.includes("ledger_session="))!.split(";")[0]!;
  const me = await seam.fetch("/api/web/me", { headers: { Cookie: cookie } });
  expect(me.status).toBe(200);
  const { csrf_token } = await me.json<{ csrf_token: string }>();
  const created = await post("/api/tokens", { name: "示例 Schema 测试凭证", scopes }, {
    Cookie: cookie,
    "X-CSRF-Token": csrf_token,
  });
  expect(created.status).toBe(201);
  const { token } = await created.json<{ token: string }>();

  return async function request(method: string, params?: object, status = 200) {
    const response = await post("/mcp", { jsonrpc: "2.0", id: 1, method, params }, {
      Accept: "application/json",
      Authorization: `Bearer ${token}`,
    });
    expect(response.status).toBe(status);
    return response;
  };
}

it("keeps every registered MCP inputSchema below 1800 UTF-8 bytes", async () => {
  const request = await setupMcp();
  const response = await request("tools/list");
  const { result: { tools } } = await response.json<{
    result: {
      tools: Array<{ name: string; description: string; inputSchema: Record<string, unknown> }>;
    };
  }>();
  expect(tools).toHaveLength(15);
  expect(tools.map(({ name }) => name)).toEqual(expect.arrayContaining([
    "list_spaces",
    "set_default_space",
    "manage_ledger_dictionaries",
    "record_transfer",
    "record_purchase",
    "record_refund",
    "record_income",
    "query_ledger",
    "get_spending_summary",
    "manage_reimbursement",
    "manage_fixed_asset",
    "manage_consumable",
    "request_attachment_upload",
    "resolve_review_item",
    "manage_import_batch",
  ]));
  const sizes = tools.map(({ name, inputSchema }) => ({
    name,
    bytes: Buffer.byteLength(JSON.stringify(inputSchema), "utf8"),
  }));
  console.info(sizes.map(({ name, bytes }) => `${name}: ${bytes} B`).join("\n"));
  for (const { name, description, inputSchema } of tools) {
    expect.soft(description, name).toMatch(/\S/);
    expect.soft(inputSchema, name).toMatchObject({ type: "object", additionalProperties: false });
  }
  for (const { name, bytes } of sizes) {
    expect.soft(bytes, `${name}: ${bytes} UTF-8 bytes`).toBeLessThan(SCHEMA_BUDGET_BYTES);
  }
});

it("rejects invalid nested fields, boundaries and combinations after schema compaction", async () => {
  const request = await setupMcp();
  async function call(name: string, args: object) {
    const response = await request("tools/call", { name, arguments: args });
    const { result } = await response.json<{
      result: { isError: boolean; structuredContent: Record<string, unknown> };
    }>();
    return result;
  }

  const draft = await call("manage_reimbursement", { action: "create", title: "示例报销" });
  expect(draft.isError).toBe(false);
  const { id: reimbursementId } = draft.structuredContent.reimbursement as { id: string };
  const purchase = {
    idempotency_key: "demo-purchase",
    funding_account_id: "acct_demo_01",
    merchant_name: "示例商户",
    category_id: "cat_demo_01",
    amount_cents: 100,
  };
  const claimItem = { order_item_id: "item_demo_01", claimed_base_cents: 100 };
  const payout = {
    action: "record_payout",
    reimbursement_id: reimbursementId,
    idempotency_key: "demo-payout",
  };
  const payoutLine = { order_item_id: claimItem.order_item_id, payout_base_cents: 100 };
  const review = { action: "resolve_reimbursement_excess_hint", reimbursement_id: reimbursementId };
  const dictionary = {
    action: "create_account",
    name: "acct_demo_02",
    account_kind: "funding_account",
    funding_subtype: "credit_card",
  };
  const unknownField = { unexpected: true };
  const cases = [
    { name: "record_purchase", args: { ...purchase, ...unknownField }, error: "invalid_arguments" },
    { name: "record_purchase", args: { ...purchase, items: [{ gross_order_cents: 100, ...unknownField }] }, error: "invalid_arguments" },
    { name: "record_purchase", args: { ...purchase, items: [{ gross_order_cents: 100, quantity: 1_000_001 }] }, error: "invalid_amount" },
    { name: "record_purchase", args: { ...purchase, amount_cents: Number.MAX_SAFE_INTEGER + 1 }, error: "invalid_amount" },
    { name: "record_purchase", args: { ...purchase, paid_on: "2026-02-29" }, error: "invalid_calendar_date" },
    { name: "manage_reimbursement", args: { action: "list", ...unknownField }, error: "invalid_arguments" },
    {
      name: "manage_reimbursement",
      args: { action: "create", title: "示例报销", items: [{ ...claimItem, ...unknownField }] },
      error: "invalid_arguments",
    },
    { name: "manage_reimbursement", args: { ...payout, payouts: [{ ...payoutLine, ...unknownField }] }, error: "invalid_arguments" },
    { name: "manage_reimbursement", args: { ...payout, payouts: [{ order_item_id: claimItem.order_item_id, payout_base_cents: 0 }] }, error: "invalid_amount" },
    { name: "manage_reimbursement", args: { ...payout, paid_on: "2026-02-29", payout_base_cents: 100 }, error: "invalid_calendar_date" },
    { name: "manage_reimbursement", args: { ...payout, payouts: [] }, error: "invalid_arguments" },
    { name: "manage_reimbursement", args: { ...payout, ...payoutLine, payouts: [payoutLine] }, error: "invalid_arguments" },
    { name: "manage_import_batch", args: { action: "commit", batch_id: "batch_demo_01" }, error: "mcp_import_commit_forbidden" },
    { name: "resolve_review_item", args: { ...review, ...unknownField }, error: "invalid_arguments" },
    { name: "resolve_review_item", args: { ...review, items: [{ ...claimItem, ...unknownField }] }, error: "invalid_arguments" },
    { name: "resolve_review_item", args: { ...review, items: [{ ...claimItem, claimed_base_cents: 0 }] }, error: "invalid_amount" },
    { name: "manage_ledger_dictionaries", args: { ...dictionary, ...unknownField }, error: "invalid_arguments" },
    { name: "manage_ledger_dictionaries", args: { ...dictionary, billing_day: 32 }, error: "invalid_billing_schedule" },
    { name: "manage_ledger_dictionaries", args: { ...dictionary, currency: "cny" }, error: "invalid_currency" },
    { name: "record_transfer", args: { action: "list", limit: "10" }, error: "invalid_limit" },
  ];

  for (const [index, { name, args, error }] of cases.entries()) {
    expect(await call(name, args), `${name} case ${index + 1} should return ${error}`).toMatchObject({
      isError: true,
      structuredContent: { error },
    });
  }
});

it("requires write scope for Consumable events and isolates spaces", async () => {
  const read = await setupMcp(["ledger:read"]);
  const name = "manage_consumable";
  const list = { name, arguments: { action: "list" } };
  expect(await (await read("tools/call", list)).json()).toMatchObject({ result: { isError: false } });
  const create = { name, arguments: { action: "create", name: "示例耗材", idempotency_key: crypto.randomUUID() } };
  await read("tools/call", create, 403);
  const write = await setupMcp();
  expect(await (await write("tools/call", create)).json()).toMatchObject({ result: { isError: false } });
  const foreign = { name, arguments: { ...create.arguments, space_id: "space_demo_other" } };
  expect(await (await write("tools/call", foreign)).json()).toMatchObject({ result: { isError: true } });
});
