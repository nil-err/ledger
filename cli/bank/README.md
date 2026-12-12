# 银行 CSV 本地预览与草稿

仅验证虚构的单月人民币 CSV。没有预设银行。仅 upload 会读取受限凭据并联网写草稿。银行 CLI 不提供正式提交或回滚命令。Node.js 24，依赖与钱包 CLI 共用 `csv-parse`。在仓库外的私有目录存放输入和草稿。草稿含逐笔原文，禁止提交到仓库或写入日志。

```sh
node cli/bank/import.ts preview /private/demo.csv /private/map.json
node cli/bank/import.ts preview /private/demo.csv /private/map.json --details
node cli/bank/import.ts draft /private/demo.csv /private/map.json "$CONFIRMATION" /private/new.json
```

默认预览显示目标 Space、来源、账户余额、行号、异常及合格批次的确认摘要。逐笔核对使用交互终端的 `--details`。人工核对后才将该批的 `confirmation` 作为第三条命令的确认值。每次从原文件重算，改变文件、映射、证据或空间须重新确认。输出仅允许新建文件，权限 0600。确认值用于防止误用预览，无身份认证能力。

## 逐批授权上传

1. 在 Web「设置」的目标空间，从账户字典复制资金账户 ID 填入 `funding_account_id`，从逐批授权区取得空间 ID。运行下方第一条命令。预览完全在本地完成，可在交互终端末尾追加 `--details` 检查每行。核实 HTTPS 站点、空间、来源账户、账期、金额和差异。必须使用站点根地址，不能带路径或末尾斜杠。
2. 在同一站点的 Web 设置中选中目标空间，在个人访问令牌区域选择“仅上传本批草稿”，核对站点和空间标识后输入本次 `request_hash`，创建本批专用令牌。通过安全方式提供环境变量 `LEDGER_DRAFT_PAT`，不要写入命令行、文件或日志。
3. 逐批确认后，将本次 `upload_confirmation` 用于第二条命令。上传包含原始字段。原文件、映射、空间、站点或证据变化须重新预览和授权。中断后用原输入和原令牌重试，会重放同一创建请求。草稿按序重放分片，已提交的原批次返回 `committed` 并停止。未能确认结果时，先核验原批次，避免重复授权。
4. 在同一空间的 Web「导入审核」粘贴上传返回的 `id`，点「查看批次」核查草稿来源、待核和冲突，另行确认提交。发生跨月退款时，在“月度对账”选择原月，重新录入独立凭证、预览差异并确认新版。参见 [月报版本与凭证](../../docs/monthly.md)。

```sh
node cli/bank/import.ts upload-preview /private/demo.csv /private/map.json https://ledger.example.com
node cli/bank/import.ts upload /private/demo.csv /private/map.json https://ledger.example.com "$UPLOAD_CONFIRMATION"
```

## 虚构示例

```csv
日,户,借,贷,余,号,类,共同,原,对端
2026-02-01,A,,50,150,R,退,REF,P,
2026-02-02,A,,150,0,CA,还,T,,B
2026-02-02,B,150,,10,DB,还,T,,A
```

```json
{
  "space_id": "space_demo",
  "source_platform": "bank_demo",
  "month": "2026-02",
  "currency": "CNY",
  "columns": {
    "date": "日", "account": "户", "debit": "借", "credit": "贷", "balance": "余",
    "reference": "号", "event": "类", "shared": "共同", "original": "原", "peer": "对端"
  },
  "events": { "购": "expense", "收": "income", "退": "refund", "还": "credit_repayment" },
  "accounts": {
    "A": { "source_account_id": "source_a", "funding_account_id": "card_demo", "kind": "credit_card",
      "debit": "out", "opening_cents": 20000, "closing_cents": 0 },
    "B": { "source_account_id": "source_b", "funding_account_id": "cash_demo", "kind": "deposit",
      "debit": "out", "opening_cents": 16000, "closing_cents": 1000 }
  }
}
```

- UTF-8，可带 BOM，首行唯一列名，按每账户入账顺序排列。日期为账期内的 YYYY-MM-DD。CSV 金额单位元，最多两位小数。借贷恰有一侧为正，另一侧为空或零。每个账户自行指定借方为流出 `out` 或流入 `in`，贷方相反。存款流出减少余额，信用卡流出增加负债。期初、期末以整数分提供，信用卡欠款为正。可选列为 balance、shared、original、peer、currency。不映射币种时由配置明确声明全表人民币。输入上限 32 MiB、5 万行、128 列，配置上限 1 MiB。
- 每个账户配置独立稳定的来源标识和 Funding Account。不得使用卡尾号。表头、金额格式或结构错误拒绝解析。缺账户、缺流水号、方向冲突、账期不符、缺余额凭证、逐行余额或期末差异阻止整批生成草稿。每个配置账户均须有流水。
- 同账户同事件同银行流水号且版本相同只计算一次，内容冲突或跨来源账户重号待核。还款要求存款和信用卡双侧同日、同额、共同编号一致、互指对端。两边分别影响余额，仅存款侧生成 Transfer。Refund 保留独立流水号与原单号，无自动挂单、冻结或改写历史。收入仅表达 real_income。
- 可选 `evidence` 是本地已有财务目标的数组。订单和钱包已归属同一 Payment 时提供一个目标，例如 `{"space_id":"space_demo","target":"payment_demo","funding_account_id":"card_demo","event":"expense","date":"2026-01-01","currency":"CNY","amount_cents":20000,"shared":"P"}`。Transfer 用出款账户和 `peer_account_id` 指向收款账户。共同编号需由调用方确保命名空间一致。只在事件、共同编号唯一匹配且金额、币种、账户一致时复用。人工修改或冻结传 `locked:true`，多腿传 `split:true`，均待核。同日同额缺强匹配仅提示候选，明细最多列十个目标。跨空间证据拒绝。未提供证据只能检查文件内部，不能证明全账本无重复。

## A6 月度核对接口与集成条件

- `preview(bytes, mapping)` 返回 `summary`、逐行 `entries` 和确认信息。按 space_id、source_platform、month、currency 及 balances 内的 source_account_id、funding_account_id 取数。用 lines 对应 entries.line，表头计第一行。opening_cents + movement_cents + difference_cents = closing_cents。缺失或不可计算时差额为 null。issues 与 review 分开列示。arithmetic_ok 只代表本地校验通过。A6 还须检查缺失账户、上期衔接、正式账目及人工核对状态。
- 逐行先看 review，再看 disposition。new 是拟新增，linked 是复用目标，counterpart 为还款另一侧，duplicate 是重复来源。除 duplicate 外均保留余额影响。targets、target_count 用于核查关联，row.raw_payload 保留原始字段。A6 需关联正式 Source Record 与处理结果，分别统计已处理、明确排除、待核及未分配项。退款按到账月计余额，原月净支出修订由 A6 单独预览审批。
- `draft(bytes, mapping, confirmation)` 返回 local_draft，包含完整本地证据及仅针对拟新增行的 metadata、request_hash、key、bodies。全为复用时仅保留证据，前三项为 null，分片为空。本地草稿不能直接上传。两种预览复用钱包 CLI 的分片与摘要算法。
- `uploadPreview` 与 `uploadBank` 从原文件重算。仅凭证的 linked 和还款 counterpart 都写入 Source Record，服务端核对唯一共同编号、账户、金额、币种和目标，只有一侧创建 Transfer。银行 CSV 不自动校准已有 Payment。冻结、人工修改、弱匹配和目标冲突保留待核，避免重复入账。银行退款以同来源账户的原流水号或共同编号精确匹配，到账账户须与原支付相符。
- 本地余额校验只作为上传条件。月核仍须独立填入各账户凭证，不能把本地通过当作月报已核平。尚未验证真实银行、生产认证、外币及高并发。

```sh
node node_modules/typescript/bin/tsc -p cli/bank
node --test cli/bank/statement.test.ts
node_modules/.bin/vitest run --config cli/vitest.config.ts cli/bank-monthly.test.ts
```
