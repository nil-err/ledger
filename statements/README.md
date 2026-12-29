# 导入账单与自动化 API

## 网页操作

1. 在「设置」创建所需资金账户。进入「导入审核」选择目标空间，选择微信 `.xlsx`、支付宝 CSV 或银行 CSV（每批一份，原件上限 32 MiB，仅打开可信导出）。
2. 账单映射配置可按空间与平台持久化保存在 `import_mapping_profiles`（也可导入导出本地 JSON 映射文件）。按需填写 ZIP 与工作簿密码，密码仅在浏览器本地解密使用、不离开客户端。
3. 为同一个平台账户跨月份沿用同一别名，避免卡号和文件名。点「预览映射」，核对空间、文件、行数、截断表尾行数与待核行。单行边界异常（如未识别方向、缺单号或未映射流转）不再阻断整月上传，会以 `needs_review` 随草稿入库并在待核中心处理。
4. 点「确认上传原件和草稿」。原件与解析分片存入所选空间，原件原子落盘至 `<DATA_DIR>/objects/<sha256>`。核对批次详情后点「确认提交」正式入账。若撤销草稿（`rollback`），无其他活跃引用的原件文件会即时从磁盘清理。
5. 上传中断可按原文件、同一文件名与相同映射重试；已提交批次不会重复入账，正式提交完成后无法撤销。

## 文件编码与解析规则

- **微信**：支持单工作表、1900 日期系统的 `.xlsx`（含 Office Standard / Agile 加密）。
- **支付宝 / 银行 CSV**：共用 `decodeCsvText(bytes)`——优先严格 UTF-8（自动去除 BOM），失败自动回退 GB18030；按表头定位明细，保留引号、字段内换行与单号前导零；支付宝 CSV 遇到全 `-` 分隔线或表尾汇总说明段时自动优雅截断并在预览元数据中上报 `truncated_footer_lines`。
- **压缩包**：支持有注释或子目录的 ZIP32，忽略 `__MACOSX` 和说明文件后须唯一确定一份 CSV / XLSX（仅内存解压，拒绝路径穿越、账单符号链接、ZIP64 与 AES ZIP），输入与外层解包各限 32 MiB，工作簿解压总量限 128 MiB。
- **边界容错**：单批最多 50,000 行。钱包按表头识别平台，XLSX 公式只读取缓存值。解析异常行在预览中列出行号和原因，修正后才能上传。未识别方向、未配置流转规则或缺少外部单号的边界行会生成稳定的 `source_row_key`（支持按交易号或 `source_row_key` 在 `decisions` / `routes` 中配置），默认作为 `needs_review` 随批次入库而不阻断其余正常账单。

自动化脚本可复用 `statements/statement.ts` 的 `prepareFile(name, bytes, mapping(config), passwords)` 与 `statements/batches.ts` 的 `draft(bill, origin, space)`；银行账单可使用 `statements/bank/statement.ts` 的 `uploadPlan(bytes, map, origin)`。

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

## 自动化 API 与受限凭证

通过 HTTPS 访问，认证使用 `Authorization: Bearer <PAT>`，禁止将令牌放在 URL。支持三种 PAT 形态：

1. **空间绑定 `imports:ingest` PAT（推荐给邮件/定时账单桥接工具）**：长期可吊销、绑定单一 `space_id`、不可与其他 scope 混用；**仅放行以下 5 个接口**：
   - `GET /api/spaces/:spaceId/import-mappings`（读取持久化映射）
   - `POST /api/imports/batches`（创建草稿批次）
   - `PUT /api/imports/batches/:id/original`（上传原件）
   - `POST /api/imports/batches/:id/chunks`（上传解析分片）
   - `POST /api/spaces/:spaceId/monthly/:month/evidence-draft`（预填月度对账凭证草稿）
   - 严禁执行 `commit`、`rollback`、下载原件、读取正式账务或访问 `/mcp`。
2. **单批 `imports:draft` PAT**：绑定单一 `space_id` 与单批 `request_hash`，仅能执行该批创建、原件上传与分片上传。
3. **普通 PAT（`ledger:read` / `ledger:write`）**：可查询批次、逐行记录与原件；**MCP `manage_import_batch` 工具禁止执行 `commit`**，正式入账须人工在 Web 看板核对确认。

| 方法和路径 | 请求与回执 |
| --- | --- |
| `POST /api/imports/batches` | 头 `Idempotency-Key`（1–128 字符，不含逗号），正文含 `space_id`、`source_layer`、`source_platform`、`filename`、`source_file_sha256`、`chunk_hashes`。201 返回批次 `id`。 |
| `PUT /api/imports/batches/:id/original` | `Content-Type: application/octet-stream`，正文为 1 字节至 32 MiB 原件，成功 204（同摘要幂等重试返回 204）。 |
| `POST /api/imports/batches/:id/chunks` | 按序提交 `{"space_id":"...","chunk_index":0,"rows":[...]}`（每片 1–100 行，JSON ≤ 512 KiB）。 |
| `GET /api/spaces/:spaceId/import-mappings` / `PUT` / `DELETE` | 读写/删除空间级平台映射配置（Web 写入，Web 与 `imports:ingest` 只读；拒绝顶层密码/密钥键名）。 |
| `POST /api/spaces/:spaceId/monthly/:month/evidence-draft` / `GET` | 预填/读取月度对账凭证草稿。 |
| `POST /api/spaces/:spaceId/import-batches/:id/commit` 或 `/rollback` | Web 人工核对后执行；`committing`/`rolling_back` 可续跑直至终态。 |

## 存储与完整性校验

- 账单原件与发票附件共用 `<DATA_DIR>/objects/<sha256>` 内容寻址文件存储，单步 `tmp -> fsync -> rename` 原子写入，下载时核对字节大小与 SHA-256。
- 批次 `rollback()` 或导入失败后，若原件摘要无其他活跃引用会立即从磁盘删除；`node dist/server/main.mjs --verify` 仅校验活跃批次（`draft`/`committing`/`committed`）与活跃附件的对象完整性，已撤销批次不会阻塞启动。
