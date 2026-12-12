# 微信与支付宝账单导入

使用 Node.js 24.2 及以上版本，在仓库根目录安装锁文件依赖。账单和映射放在仓库外的私有目录，建议目录权限 700、文件权限 600。以下路径、标识和账户均为虚构示例。

## 先离线预览

```sh
node cli/import.ts preview /private/demo.xlsx
node cli/import.ts preview /private/demo.zip --map /private/alipay.json --origin https://ledger.example.com --space space_demo --details
```

微信支持单工作表、1900 日期系统的 XLSX（含 Office Standard / Agile 加密），密码由环境变量 `LEDGER_XLSX_PASSWORD` 提供。支付宝支持 GB18030 CSV，按表头识别明细，保留引号、换行所表达的字段内容和单号前导零。两者均按人民币、北京时间解析，M2 按空间时区计算记账日期。仅适用于人民币本位币空间。金额从十进制文本直接转换为整数分。

接受直接文件，或根目录只有一份 CSV / XLSX 的 ZIP32（存储、Deflate，未加密或传统 ZipCrypto）。外层解锁使用环境变量 `LEDGER_ZIP_PASSWORD`，与 Office 密码独立。仅在内存处理，不落地解压文件。拒绝路径、符号链接、多文件、嵌套压缩包、ZIP64、AES ZIP 和带归档注释的包。输入与外层解包各限 32 MiB，工作簿解压总量限 128 MiB，映射限 1 MiB。ZipCrypto 与 CRC 不能证明来源可信，只打开可信来源的导出。

预览无需 PAT，不访问网络。默认仅显示摘要，`period` 是交易记录的首末日期（北京时间），不能证明完整账期。使用 `--details` 在未录屏、未记日志的私有终端逐笔查看映射的通道账户、原始字段、规范化金额、资金账户和异常。通道账户来自映射，需自行核对来源，未配置时为 null。明细模式拒绝重定向或管道。可查看各方向数量、组合支付笔数、未拆优惠、亲属卡数量以及待核原因。`line` 从 1 开始计数，包含说明与表头，CSV 引号内换行属于同一记录。单份上限 50,000 行，格式错误、重复单号原文冲突会中止处理。

## 每个平台单独配置映射

```json
{
  "source_account_id": "source_demo",
  "channel_account_id": "channel_demo",
  "accounts": { "零钱": "acct_demo_cash", "卡甲": "acct_demo_card" },
  "beneficiaries": { "示例家人": "beneficiary_demo" },
  "routes": [
    { "type": "investment_purchase", "kind": "理财通购买", "method": "零钱", "from": "acct_demo_cash", "to": "acct_demo_fund" },
    { "type": "credit_repayment", "trade": "demo_trade", "method": "零钱", "from": "acct_demo_cash", "to": "acct_demo_card" }
  ],
  "decisions": { "demo_unknown": "neutral" }
}
```

上传前必须配置 `source_account_id`，为每个来源账户使用跨月份稳定的独立标识。通过 `preview --details` 核实。不要使用文件名、卡尾号、资金账户或交易对方账号代替。未配置时只能预览。只有账单逐笔明确提供“交易更新时间”才会按北京时间解析为带时区的 `source_updated_at`，不以交易时间或导入时间代填。其他映射字段可省略。在 Web「设置」选中目标空间，在「账户字典」建好相应账户，点「复制账户 ID」填入映射。浏览器禁止复制时手动复制选中的 ID。通道与资金账户分开，`accounts` 按收付款方式精确匹配，`beneficiaries` 按交易对方精确匹配。亲属卡、亲情卡及代付标为摘要。微信换行分列的“零钱¥1.00”和“卡甲¥2.00”只有在金额合计等于实付、账户明确且不同的情况下才拆为资金腿。支付宝“卡甲&银行立减”保留未拆优惠标记，不估算立减金额。

- `held: false` 表示可送入草稿。缺资金账户、缺入账账户或组合支付无法拆清时，CLI 提示核对并留空相应账户。M2 决定最终待核状态和退款匹配。零元退款、关闭单、已识别的冻结与解冻保留为中性来源。已退款的原支出仍计为支出。退款同时保留原交易单号、商户单号与独立退款号，支付宝退款交易号仅在推导原单时去掉末尾数字序号。
- `held: true` 时整份暂缓上传。对 `transfer_mapping` 核实两端资金账户。`routes` 按类型和完整支付方式匹配，可用 `kind` 限定交易类型或分类，缺失方式用空串。支持 `top_up`、`withdrawal`、`credit_repayment`、`investment_purchase`、`investment_redeem`，具体单号规则 `trade` 优先，也可明确指定 `bank_transfer`。同优先级多条命中会暂缓。理财本金与收益分开，明确收益按投资收入处理。
- `unknown_direction` 需核实原文，可在 `decisions` 按完整交易单号明确未识别行的方向（expense、income、refund、neutral）。不要把待核条目批量标为 neutral，这会让 M2 永久去重并忽略。流转规则与人工方向冲突需先消除。缺单号且无法判断方向时请核对源文件。

## 显式上传和审核

指定 `--origin` 和 `--space` 后，预览会显示目标和 `upload_confirmation`。站点必须是规范的 HTTPS origin，末尾不加斜杠。未指定目标、来源账户或有暂缓行时不生成确认值。逐批核对后才将该值传给 `--confirm`，不要自动串联预览与上传。确认值用于检测变更，服务端权限仍由凭据控制。文件按原始字节（含外层 ZIP）绑定，映射按解析后的完整 JSON 绑定。平台、分片内容、目标站点、空间或续传批次改变都需重新确认。

在 Web「设置」选择目标空间，在个人访问令牌区域选择「仅上传本批草稿」，使用显示的空间 ID 作为 `--space`。核对预览后填写令牌名称和预览给出的 `request_hash`，创建本批专用 PAT。CLI 对每片实际发送的 `rows` 按服务端规范 JSON 计算 SHA-256（无填充 base64url），按序组成 `chunk_hashes`，再按相同规则计算完整创建请求摘要。上传只读取 `LEDGER_DRAFT_PAT`，不会自动签发、查询或使用普通 PAT 重试。独立审核操作 `status`、`commit`、`rollback` 使用另行授权的 `LEDGER_PAT`，也可以在 Web 审核。密码与凭据不要放在命令行。上传只写草稿，会发送**包括逐笔原字段的 JSON**，原始文件和密码留在本地。

```sh
node cli/import.ts upload /private/demo.zip --map /private/alipay.json --origin https://ledger.example.com --space space_demo --confirm UPLOAD_CONFIRMATION
node cli/import.ts status --batch batch_demo --origin https://ledger.example.com --space space_demo
```

创建请求携带确定性的 `Idempotency-Key` 头。需要已启用草稿授权的服务端。建批响应丢失或分片中断时，使用相同草稿 PAT、文件、映射和原命令重试，同键重放创建请求即可取回原批次。获得批次 ID 后可在预览和上传两条命令都加 `--batch batch_demo`，使用新的续传确认值。每片最多 50 行、512 KiB，从第 0 片幂等重放。修改文件或映射后先审核旧草稿，再决定是否撤销。

上传返回 `draft` 时，在 Web「导入审核」选同一空间，粘贴返回的 `id`，点「查看批次」，核对 ID、来源、行数、明细和冲突后再点「确认提交」。无需查询接口。精确重试返回 `committed` 表示原批次已提交，本次没有上传分片，无需再提交。回执丢失、状态不明或 HTTP 409 时不能据此推断成功，请按原批次 ID 核验，没有 ID 时先查列表。文件、映射或批次不匹配时停止并重新核对。

如需改用 CLI 单独审核，在 Web 核对草稿后，用 `status` 返回的 `commit_confirmation` 或 `rollback_confirmation` 单独批准对应操作。提交前校验预期片数。中断后重新查询并确认。已提交批次无法撤销。只有导入权限的凭据不能用于提交或撤销。

```sh
node cli/import.ts commit --batch batch_demo --origin https://ledger.example.com --space space_demo --confirm COMMIT_CONFIRMATION
node cli/import.ts rollback --batch batch_demo --origin https://ledger.example.com --space space_demo --confirm ROLLBACK_CONFIRMATION
```

## 本地测试

`pnpm test:bill` 运行客户端类型检查、内存合成账单测试。存在草稿授权迁移时还运行本地 `imports:draft` 接口测试。测试请求直接交给 Hono，D1 使用独立 Miniflare 实例并设置 `cf: false`。无需提供真实账单、密码或 PAT。
