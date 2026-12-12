# 按月核对与确认

依次应用 `0012_import_draft_grants.sql`、`0013_source_versions.sql`、`0014_monthly_reports.sql`。入口使用现有 Web 会话，写请求与预览均带同源请求头、`Content-Type: application/json` 和 `X-CSRF-Token`。只接受当前有效的 Space 成员。导入凭据不能用于确认。

## 预览

对 `/api/spaces/{spaceId}/monthly/2026-01/preview` 发 POST。可先发送 `{}` 检查实际分组与资金账户，再根据手上的独立凭证填写。以下示例只包含一个钱包和一张信用卡。金额单位均为分。

```json
{
  "sources": [
    {
      "source_platform": "wechat",
      "source_layer": "payer_channel",
      "source_account_id": "demo_wallet",
      "currency": "CNY",
      "count": 1,
      "amount_cents": 20000,
      "reference": "demo-export-01"
    }
  ],
  "statements": [
    {
      "account_id": "acct_demo_credit",
      "currency": "CNY",
      "opening_cents": 0,
      "debit_cents": 20000,
      "credit_cents": 0,
      "closing_cents": 20000,
      "reference": "demo-statement-01"
    }
  ]
}
```

- `after.sources` 按平台、层级、来源账户、本月与币种列出已处理、明确排除和待核的行数与金额。修订观察另计 `revisions`，可在 `source_changes` 查批次、原记录和冲突原因。控制总数与金额仅统计每个事件首次观察，含明确排除的行，各方向绝对金额相加。差额为外部控制金额减账内控制金额。各状态的金额含修订观察，不能相加当作支出。
- `wallet_covered` 要求至少一个钱包组，且所有已观察或声明的付款方、消费方钱包逐组核对笔数及总额。外部控制数来自空间时区对应账期的独立汇总。应列出本月所有预期账户，含缺失的导出。系统无法发现既未声明也无记录的账户。覆盖不证明逐笔一致。
- `pending` 单列交易待核。`refunds` 区分 matched、candidate 和 unmatched，并返回原单支付日期与退款入账日。`unassigned` 单列资金腿不足、收款账户缺失或账户币种不一致的金额。无资金账户时不补虚拟账户。
- `balances` 按已登记的储蓄卡和信用卡列出流出 debit、流入 credit 与余额变动。储蓄卡按流入减流出，信用卡按流出减流入，以正数表示负债。还本金同时记两端，不增加支出。差额为凭证期末减期初再减账内变动。余额差和两个方向的发生额都须分别相符。首版使用人工抄录的本月对账单汇总和凭证索引，不上传附件，也不验证凭证真伪。请勿用账内推算值代填。
- `bank_balanced` 要求至少一张银行卡、每张卡均有同币种凭证且核平。本月有待核或未指认金额时保守阻止银行核平。当前包括已归档卡，不自动推断开销户日期。非银行卡账户不参与银行核平。草稿不计入月报，Space 有提交中的批次时返回 409，须先续提。

## 人工确认与回查

比较 `before.report` 和 `after`，检查 `expense_delta_base_cents`。人工批准后，向同一路径的 `/confirm` 发 POST，提交与预览相同的凭证和返回的 `preview_hash`。每次预览都要明确提交本次所依据的凭证。未提供时显示缺证。确认保留当时的核对状态，不能强制核平或解决来源冲突。版本、底账或凭证变化后如返回 409，请重新预览。确认回执丢失时先查版本列表，按摘要定位。

GET `/api/spaces/{spaceId}/monthly/2026-01` 按新到旧返回版本、确认人、时间和摘要。加 `?version=1` 取该版快照。实时支出汇总沿用原单口径，晚到退款会即时影响实时数。已确认的月报只在批准后追加新版本。例中若 2 月退款 5000 分并还款 15000 分，1 月修订预览的净支出为 15000 分，1 月信用卡期末仍欠 20000 分。2 月两笔入账共 20000 分，期末负债为零，储蓄卡同期减少 15000 分。

月核使用整月汇总和版本校验，包含空间内的退款、报销与批次版本。其他账期写入也可能令预览失效。大账期的 Worker 算力、D1 单行及快照大小限制尚未压测。

## 可选的单日只读接口

先应用增量迁移 `0020_reconciliation_day_grants.sql` 和 `0021_import_originals.sql`。仅当 `RECONCILIATION_DAY_ENABLED` 为字符串 `true` 时允许签发和读取，默认关闭。建议由调用方后端保管 Bearer，关闭时停止请求，断开或收到 401 时清除凭据与缓存。

- 通过现有同源 Web 会话及 CSRF 校验向 `/api/spaces/{spaceId}/reconciliation/grants` 发 POST，正文只接受 `{"expires_in_days":1}`（整数 1–30）。保存响应中的授权 `id`、一次性显示的 `token` 和 `expires_at`。D1 仅保存令牌哈希。签发者通过同一 Web 会话机制向该路径追加 `/{id}` 发 DELETE 撤销，关闭开关后仍可撤销。移出空间会删除授权。
- 使用 `Authorization: Bearer <token>`，不带 Cookie 或查询参数，请求 `GET /api/spaces/{spaceId}/reconciliation/day/2026-01-01`。授权只允许读取该空间的单日状态。响应禁止缓存，示例为 `{"date":"2026-01-01","coverage":"partial","has_pending":true}`。无效、过期、已撤销、空间不符或空间失效返回 401。普通 PAT、草稿 PAT 和 Web 会话均不能代替此授权。
- 按 Source Record 的 `occurred_on` 归日。没有当天来源记录为 `unknown`，有记录时默认 `partial`。只有最新确认月报的钱包已覆盖、所有来源组凭证与当前笔数和金额相符、当月记录都有确认前完整提交的分片清单且无修订、空间无未完成批次时才给出 `complete`。批次没有可靠的覆盖区间，因此其他月份的草稿也会保守降级。此状态无法证明从未声明的账户是否齐全，也不表示银行核平。
- `has_pending` 独立反映当天已入账来源在月报中的待核状态，含来源冲突及关联交易待核。草稿、无来源关联的手工账目不计入。响应不含交易内容、来源标识或金额。
