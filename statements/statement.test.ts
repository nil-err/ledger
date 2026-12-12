import { it, expect } from "vitest";
import office from "officecrypto-tool";
import { prepare, mapping } from "./statement.ts";
import { chunks, client } from "./batches.ts";
import { xlsx, csv, wx, ali } from "./fixtures.ts";

const config = mapping({ accounts: { 零钱: "cash", 卡甲: "card" }, beneficiaries: { 示例: "person" } });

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
  expect(bill.rows[2]?.funding_account_id).toBeUndefined();
  expect(bill.review.map(r => r.reason)).toEqual(["transfer_mapping", "unsplit_payment"]);
  await expect(client("https://example.com", "demo", "demo", async () => { throw Error("network"); })
    .upload(bill, undefined, () => {}, undefined)).rejects.toThrow("核对");
});

it("checks cents and byte limits before creating a draft", async () => {
  const bad = [...ali]; bad[6] = "1.001";
  await expect(prepare("alipay", csv(bad))).rejects.toThrow("金额");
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
