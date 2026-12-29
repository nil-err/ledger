import { it, expect } from "vitest";
import office from "officecrypto-tool";
import { prepare, mapping } from "./statement.ts";
import { chunks, client, draft, localPreview } from "./batches.ts";
import { xlsx, csv, wx, ali } from "./fixtures.ts";

const config = mapping({ accounts: { 零钱: "cash", 卡甲: "card" }, beneficiaries: { 示例: "person" } });

it("normalizes legacy wallet accounts before validating the mapping", () => {
  expect(mapping({ account_map: { demo: "old" } })).toEqual({ accounts: { demo: "old" } });
  expect(mapping({ accounts: { demo: "new" }, account_map: { demo: "old" } })).toEqual({ accounts: { demo: "new" } });
  expect(() => mapping({ account_map: { demo: 123 } })).toThrow("映射");
});

it("decrypts locally, keeps refunded expenses and matches WeChat refunds by merchant number", async () => {
  const credit = [...wx];
  credit[1] = "亲属卡退款";
  credit[4] = "收入";
  credit[6] = "零钱";
  credit[8] = "refund_demo";
  const input = office.encrypt(xlsx(wx, credit), { password: "synthetic" });
  await expect(prepare("wechat", input, config, "wrong")).rejects.toThrow("密码");
  const { rows, review } = await prepare("wechat", input, config, "synthetic");
  expect(review).toEqual([]);
  expect(rows[0]).toMatchObject({ direction: "expense", amount_cents: 325, beneficiary_id: "person",
    settlement_role: "family_card", detail_status: "summary_only", occurred_at: "2025-12-09T12:00:00+08:00",
    payment_legs: [{ funding_account_id: "cash", amount_cents: 100 }, { funding_account_id: "card", amount_cents: 225 }] });
  expect(rows[1]).toMatchObject({ direction: "refund", destination_account_id: "cash", external_refund_no: "refund_demo",
    original_external_order_no: "merchant_demo", raw_status: "已全额退款" });
});

it("retains GB18030 quoted fields, exact keys, zero refunds and closed orders", async () => {
  const credit = [...ali];
  credit[1] = "退款";
  credit[5] = "不计收支";
  credit[8] = "退款成功";
  credit[9] = "demo_2\t";
  const zero = [...credit]; zero[6] = "0.00"; zero[9] = "demo_3";
  const closed = [...ali]; closed[8] = "交易关闭"; closed[9] = "demo_closed";
  const { rows } = await prepare("alipay", csv(ali, credit, zero, closed), config);
  expect(rows[0]).toMatchObject({ direction: "expense", funding_account_id: "card", promo_unsplit: true,
    external_trade_no: ali[9]!.trim(), title: ali[4], raw_payload: { 交易订单号: ali[9] } });
  expect(rows[1]).toMatchObject({ direction: "refund", external_refund_no: "demo_2", original_external_order_no: "demo",
    merchant_order_no: "order_demo", raw_payload: { 商家订单号: "order_demo\t" } });
  expect(rows[2]).toMatchObject({ direction: "neutral", amount_cents: 0, raw_status: "退款成功" });
  expect(rows[3]?.direction).toBe("neutral");
  expect((await prepare("alipay", csv(credit))).rows[0]?.source_row_key).toBe(rows[1]?.source_row_key);
});

it("distinguishes investment income, internal principal, repayments and ambiguous splits", async () => {
  const purchase = [...ali]; purchase[1] = "投资理财"; purchase[4] = "余额宝转入"; purchase[5] = "不计收支"; purchase[7] = "卡甲";
  const profit = [...purchase]; profit[4] = "余额宝收益"; profit[9] = "profit";
  const repayment = [...purchase]; repayment[1] = "其他"; repayment[4] = "信用卡还款"; repayment[8] = "还款成功"; repayment[9] = "repay";
  const mixed = [...ali]; mixed[7] = "卡甲&零钱"; mixed[9] = "mixed";
  const bill = await prepare("alipay", csv(purchase, profit, repayment, mixed), {
    ...config, routes: [{ type: "investment_purchase", method: "卡甲", from: "card", to: "investment" }],
  });
  expect(bill.rows[0]).toMatchObject({ direction: "transfer", transfer_type: "investment_purchase", to_account_id: "investment" });
  expect(bill.rows[1]).toMatchObject({ direction: "income", income_type: "investment_income" });
  // L-07: Held transfer_mapping row lands in rows as draftable needs_review rather than blocking whole bill
  expect(bill.rows[2]).toMatchObject({ direction: "neutral", needs_review: true, review_reason: "transfer_mapping" });
  expect(bill.rows[3]?.funding_account_id).toBeUndefined();
  expect(bill.review.map(r => r.reason)).toEqual(["transfer_mapping", "unsplit_payment"]);
  await expect(client("https://example.com", "demo", "demo", async () => { throw Error("network"); })
    .upload(bill, undefined, () => {}, undefined)).rejects.toThrow("source_account_id");
});

it("checks cents and byte limits before creating a draft", async () => {
  const bad = [...ali]; bad[6] = "1.001";
  const invalidTime = [...ali]; invalidTime[0] = "invalid";
  const valid = [...ali]; valid[6] = "1,234.50";
  const preview = await prepare("alipay", csv(bad, valid, invalidTime), { source_account_id: "demo" });
  expect(preview.rows.map(r => r.amount_cents)).toEqual([123450]);
  expect(preview.errors).toEqual([{ line: 3, reason: "金额格式错误" }, { line: 5, reason: "交易时间无效" }]);
  const local = localPreview(preview, "https://example.com", "demo");
  expect(local.error_count).toBe(2);
  expect(local.upload_confirmation).toBeUndefined();
  expect(() => draft(preview, "https://example.com", "demo")).toThrow("异常行");
  const row = (await prepare("alipay", csv(ali))).rows[0]!;
  expect(chunks(Array(101).fill(row)).map(body => JSON.parse(body).rows.length)).toEqual([50,50,1]);
  expect(chunks(Array(4).fill({ ...row, note: "测".repeat(90000) }))).toHaveLength(4);
  expect(() => chunks([{ ...row, note: "测".repeat(180000) }])).toThrow("限制");
});

it("holds conflicting routes and unresolved non-financial labels until explicitly reviewed", async () => {
  const other = [...ali]; other[5] = "不计收支"; other[9] = "unknown";
  expect((await prepare("alipay", csv(other))).review[0]?.held).toBe(true);
  const reviewed = await prepare("alipay", csv(other), mapping({ decisions: { unknown: "neutral" } }));
  expect(reviewed.rows[0]?.direction).toBe("neutral");
  const principal = [...wx]; principal[1] = "理财通购买"; principal[4] = "/"; principal[6] = "零钱";
  const route = { type: "investment_purchase", method: "零钱", from: "cash", to: "fund" };
  expect((await prepare("wechat", xlsx(principal), mapping({ routes: [route, route] }))).review[0]?.held).toBe(true);
  const wrong = [...wx]; wrong[5] = "4.00";
  const mismatch = await prepare("wechat", xlsx(wrong), config);
  expect(mismatch.review[0]?.reason).toBe("unsplit_payment");
  expect(mismatch.rows[0]?.payment_legs).toBeUndefined();
  expect(() => mapping({ routes: [{ ...route, to: "cash" }] })).toThrow("映射");
});

it("separates mixed CRLF and LF records while preserving both inside quoted fields", async () => {
  const first = [...ali], second = [...ali];
  first[4] = "商品甲\r\n说明甲\n补充";
  second[9] = "another_trade";
  const input = csv(first, second);
  // The preamble ends with CRLF, the header and first record use LF.
  const headerEnd = input.indexOf("\r\n", input.indexOf("\r\n") + 2);
  const firstEnd = input.indexOf("\r\n", input.indexOf("\r\n", headerEnd + 2) + 2);
  const mixed = Buffer.concat([input.subarray(0, headerEnd), input.subarray(headerEnd + 1, firstEnd),
    input.subarray(firstEnd + 1), Buffer.from("\r\n")]);
  const { rows } = await prepare("alipay", mixed);
  expect(rows.map(row => row.raw_payload["交易订单号"])).toEqual([first[9], second[9]]);
  expect(rows.map(row => row.raw_payload["商品说明"])).toEqual([first[4], second[4]]);
});

it("handles UTF-8 (with BOM) and GB18030 Alipay CSV, truncates footer lines, and unblocks single held/missing-trade rows (L-07)", async () => {
  // 1) UTF-8 with BOM + trailing dash separator & summary footer
  const header = "交易时间,交易分类,交易对方,对方账号,商品说明,收/支,金额,收/付款方式,交易状态,交易订单号,商家订单号,备注";
  const line1 = "2026-05-01 09:00:00,餐饮美食,示例商户,/,早餐,支出,15.50,卡甲,交易成功,utf8_trade_1,m1,";
  const utf8Csv = Buffer.from(
    "\uFEFF" +
      [
        "支付宝交易记录明细查询",
        header,
        line1,
        "----------------------------------------------------------------",
        "共1笔记录，支出15.50元",
        "导出时间：2026-05-02 10:00:00",
      ].join("\r\n"),
    "utf8",
  );
  const parsedUtf8 = await prepare("alipay", utf8Csv, { ...config, source_account_id: "demo_wallet" });
  expect(parsedUtf8.rows).toHaveLength(1);
  expect(parsedUtf8.truncated_footer_lines).toBe(3);
  expect(parsedUtf8.rows[0]).toMatchObject({ direction: "expense", amount_cents: 1550, external_trade_no: "utf8_trade_1" });

  // 2) Held row WITHOUT 交易订单号 can be uploaded as needs_review OR ignored via source_row_key
  const missingTrade = [...ali];
  missingTrade[5] = "不计收支";
  missingTrade[9] = "";
  const heldBill = await prepare("alipay", csv(ali, missingTrade), { ...config, source_account_id: "demo_wallet" });
  expect(heldBill.rows).toHaveLength(2);
  expect(heldBill.review.some((r) => r.held && r.reason === "unknown_direction")).toBe(true);
  const heldRow = heldBill.rows[1]!;
  expect(heldRow).toMatchObject({ direction: "neutral", needs_review: true, review_reason: "unknown_direction" });
  expect(heldRow.source_row_key).toMatch(/^[0-9a-f]{64}$/);

  // Resolve the trade-less row using its stable source_row_key fingerprint
  const ignoredBill = await prepare(
    "alipay",
    csv(ali, missingTrade),
    mapping({ ...config, source_account_id: "demo_wallet", decisions: { [heldRow.source_row_key]: "neutral" } }),
  );
  expect(ignoredBill.review.filter((r) => r.held)).toHaveLength(0);
  expect(ignoredBill.rows[1]).toMatchObject({ direction: "neutral" });
  expect(ignoredBill.rows[1]!.needs_review).toBeUndefined();

  // 3) P1-3: Mid-file malformed row or stray divider followed by valid transactions MUST NOT silently truncate
  const line2 = "2026-05-02 10:30:00,日用百货,示例超市,/,纸巾,支出,24.00,卡甲,交易成功,utf8_trade_2,m2,";
  const midDividerCsv = Buffer.from(
    [
      "支付宝交易记录明细查询",
      header,
      line1,
      "----------------------------------------------------------------",
      line2,
    ].join("\r\n"),
    "utf8",
  );
  await expect(prepare("alipay", midDividerCsv, { ...config, source_account_id: "demo_wallet" })).rejects.toThrow("防漏账");

  const midNoteCsv = Buffer.from(
    [
      "支付宝交易记录明细查询",
      header,
      line1,
      "特别提示：中间异常夹杂行",
      line2,
    ].join("\r\n"),
    "utf8",
  );
  await expect(prepare("alipay", midNoteCsv, { ...config, source_account_id: "demo_wallet" })).rejects.toThrow("防漏账");
});

it("allows ignoring an unmapped transfer_mapping boundary row via neutral decision", async () => {
  const transferRow = [...ali];
  transferRow[1] = "投资理财";
  transferRow[4] = "余额宝转入";
  transferRow[5] = "不计收支";
  transferRow[7] = "卡甲";
  transferRow[9] = "trade_transfer_ignore_1";

  const before = await prepare("alipay", csv(transferRow), { ...config, source_account_id: "demo_wallet" });
  expect(before.review[0]).toMatchObject({ held: true, reason: "transfer_mapping" });

  const ignored = await prepare(
    "alipay",
    csv(transferRow),
    mapping({
      ...config,
      source_account_id: "demo_wallet",
      decisions: { trade_transfer_ignore_1: "neutral" },
    }),
  );
  expect(ignored.review.filter((r) => r.held)).toHaveLength(0);
  expect(ignored.rows[0]).toMatchObject({ direction: "neutral" });
  expect(ignored.rows[0]?.needs_review).toBeUndefined();
});
