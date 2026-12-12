# 导入账单与自动化 API

## 网页操作

1. 在「设置」创建所需资金账户。进入「导入审核」选择目标空间，选择微信或支付宝文件，银行文件选择「银行 CSV」。每批一份，原件不能超过 32 MiB。只打开可信导出。
2. 已有映射的用户可在选择账单后再选择 JSON 文件（最多 1 MiB，仅读取到浏览器，账户须在当前空间可用）。按需填写 ZIP 和工作簿密码，点「读取文件」。两个密码互相独立，只在浏览器解密时使用，读取时清空输入框。不要把密码放在文件名、账户名称或原文中。
3. 为同一个平台账户跨月份沿用同一别名，避免卡号和文件名。按付款方式选择空间里的资金账户，按需选择渠道、受益人，核对每笔暂缓交易。银行账单还需指定月份、借贷方向、列和交易类型映射及独立期初期末余额，详见[银行格式](bank/README.md)。
4. 点「预览映射」，核对空间、文件、行数、明细和异常。修改映射后须重新预览。暂缓行阻止上传。缺资金账户的支出可先进入草稿，提交后到待核中心处理。
5. 点「确认上传原件和草稿」。原件（包括加密外层）及逐行字段均会存储在所选空间。空间成员可下载原件、读取解析后的内容。页面自动打开本批详情，核实后再点「确认提交」。撤销草稿会保留原件和批次审计记录。正式提交完成后无法撤销。
6. 上传中断可按原文件、同一文件名和相同映射重试。结果不明先查本空间批次列表。已提交的批次不会重复入账。提交或撤销中断后从列表点开原批继续。要重新导入已撤销的同一文件，可更换文件名后重新预览并确认。

## 文件与映射

微信支持单工作表、1900 日期系统的 XLSX（含 Office Standard / Agile 加密）。支付宝支持 GB18030 CSV，按表头识别明细，保留引号、换行所表达的字段内容和单号前导零。两者均按人民币、北京时间解析，M2 按空间时区计算记账日期。仅适用于人民币本位币空间。金额从十进制文本直接转换为整数分。

接受直接文件，或根目录只有一份 CSV / XLSX 的 ZIP32（存储、Deflate，未加密或传统 ZipCrypto）。仅在内存处理，不落地解压文件。拒绝路径、符号链接、多文件、嵌套压缩包、ZIP64、AES ZIP 和带归档注释的包。输入与外层解包各限 32 MiB，工作簿解压总量限 128 MiB。ZipCrypto 与 CRC 不能证明来源可信，只打开可信来源的导出。

单批最多 50,000 行。组合支付仅在金额合计等于实付、账户明确且互异时拆分。渠道优惠未拆分时保留待校准标志。预览中的起止日期代表首末交易，不证明账期完整。

自动化可复用 `statement.ts` 的 `prepareFile(name, bytes, mapping(config), passwords)`。输入 `Uint8Array` 原件，密码仅限本地参数 `{ zip?, xlsx? }`。检查 `details` 和 `review`，任何 `held` 都应中止。用 `batches.ts` 的 `draft(bill, origin, space)` 获取 `metadata`、分片字符串数组 `bodies`、幂等键 `key` 和 `request_hash`。银行使用 `bank/statement.ts` 的 `uploadPlan(bytes, map, origin)`，只有返回 `upload` 时才可上传。不要序列化整个解析结果或记录请求正文。以下是虚构的钱包映射。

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

`accounts` 按收付款方式、`beneficiaries` 按交易对方精确匹配。`routes` 支持 top_up、withdrawal、credit_repayment、investment_purchase、investment_redeem，特定交易号可指定 bank_transfer。相同优先级多条命中会暂缓。仅人工确认后才在 decisions 中指定未识别交易的方向，neutral 会使该行作为噪声去重。

## 自动化请求

使用 HTTPS，根路径 `/api/imports/batches`，每次请求携带 `Authorization: Bearer <PAT>` 和查询参数 `?space_id=<space>`，不要将令牌放在 URL。JSON 请求使用 `Content-Type: application/json`。每次请求重新校验成员资格。不要跟随重定向。

推荐上传者使用单批专用 `imports:draft` PAT。先在「设置」选空间并用下述创建正文的 `request_hash` 签发。它只能创建该批、上传原件和分片。普通 PAT 使用 `ledger:read` 获取批次、逐行数据和原件，使用 `ledger:write` 上传或独立审核。网页使用同源会话与 CSRF 写保护，对应根路径为 `/api/spaces/{space}/import-batches`，无需 PAT。

| 方法和相对路径 | 请求与回执 |
| --- | --- |
| POST 根路径 | 头 `Idempotency-Key` 为稳定的 1–128 字符，不含逗号。正文为下述 metadata。201 返回批次，按 `id` 继续。 |
| PUT /{id}/original | `Content-Type: application/octet-stream`，正文为 1 字节至 32 MiB 的未改动原件。成功 204。不得附密码、解包或转码。 |
| POST /{id}/chunks | 按序提交 `{"chunk_index":0,"rows":[...]}`，每片 1–100 行，建议最多 50 行，JSON 不超过 512 KiB。核验 batch_id、chunk_index、accepted_count 与 deduped_count。 |
| GET 根路径、/{id}、/{id}/records | 分别查询批次列表、详情、逐行数据。列表和逐行数据支持 limit 和 offset。详情的 summary_json 中 expected_chunks 表示应收片数，original_size 表示已存原件字节数。 |
| GET /{id}/original | 原始二进制下载，响应头 X-Content-SHA256 给出小写十六进制摘要。旧批次没有原件时返回 404。 |
| POST /{id}/commit 或 /{id}/rollback | 人工核对后才调用，正文 `{"batch_size":50}`。若返回 committing 或 rolling_back，继续同一操作直到 committed 或 rolled_back。 |

建批正文包含 `space_id`、`source_layer`（钱包 payer_channel 或银行 bank_statement）、`source_platform`、`filename`、`source_file_sha256`（原件 SHA-256 的 64 位小写十六进制）和非空 `chunk_hashes`。银行加 `origin`，须为目标 HTTPS 站点根地址，不带尾斜杠。第 i 个分片摘要对实际发送的 rows 数组计算，序号从 0 开始。创建摘要对整个 metadata 计算。两者递归按 JS 默认顺序排列对象键，保留数组顺序，按 JSON.stringify 紧凑序列化，取 UTF-8 SHA-256 再做无填充 base64url。可直接用 `batches.ts` 的 `requestHash`。不含文件的旧版普通 PAT 结构化写入仍可用，不生成原件。

以下示例在本地调用，传入已核实的上传计划、单批授权和原件。钱包和银行均使用同一协议。仅上传草稿，不提交。

```ts
import { client } from "./statements/batches.ts";

async function sendApproved(plan, bytes, origin, token) {
  const api = client(origin, plan.metadata.space_id, token);
  return api.uploadDraft(plan, bytes, undefined, () => {});
}
```

网络中断时原样重放创建、原件和分片。已提交时检查原批次，不再传分片。409 表示内容冲突、原件或分片缺失等，按错误码检查输入和批次。401/403 先核查授权，不能自动改用普通 PAT。变更文件、映射或目标须重新预览并取得批准。服务器校验原件摘要与分片授权，无法证明解密内容或账单来源的真实性。

## 存储与恢复

应用 `0021_import_originals.sql` 后，Workers 绑定私有 R2 桶 `IMPORT_ORIGINALS`。自托管由注入的 ObjectStoragePort 在进程内执行签名写入、查询大小和读取对象。对象键固定为 `spaces/{space_id}/imports/{batch_id}/{source_file_sha256}`，从批次元数据重建。账单不使用附件表和附件 GC。存储写成功但数据库确认失败时，以相同字节重试，不能用不同文件覆盖。备份与恢复须同时覆盖批次、分片清单和对象，按 original_size 和 SHA-256 核验。禁止开放桶或记录签名、上传内容和密码。
