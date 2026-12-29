# LetterRoost → Ledger 草稿桥接

独立的 Node.js 24 服务。接收 LetterRoost v0.3.0 的签名 Webhook v2，在单个 Ledger Space 内保存原件、生成导入草稿或预填月度对账凭证。正式入账与月度确认都留给 Web 用户。服务无本地数据库，不记录请求体、附件、令牌或解析结果。

## 准备

1. Ledger 升级到含本桥接的版本，支持长幂等键和零行原件批。在目标空间「设置」创建「自动化导入草稿」PAT，仅授予 `imports:ingest`。在「导入审核」用合成账单或私有样本保存对应的来源账户映射。先核实资金账户、币种和来源别名。
2. 在 LetterRoost 创建仅有 `read` 的 Scoped PAT，`allowed_accounts` 只选个人邮箱。在订阅中选择相同账号及所需的 `mail.archived` / `mail.collected` / `mail.received` 事件，关闭工作邮箱，正文模式建议 `snippet_200`，保留附件清单。复制本订阅的完整签名密钥，含 `whsec_` 前缀。先保持订阅停用。
3. 把 [.env.example](.env.example) 和 [rules.example.json](rules.example.json) 复制到仓库外。私有目录权限 `0700`，两个文件权限 `0600`，服务用户可读。填入两端实际基址、上述两个 PAT、签名密钥及规则文件的绝对路径。仅在本机回环使用明文 HTTP，跨机使用 HTTPS。禁止在公开仓库或命令行参数中填写私有内容。
4. 可选在 **Ledger 自己的私有配置文件** 另填 `LETTERROOST_BASE_URL=https://mail.example.com`，重启 Ledger。这里使用浏览器能访问的 Web 基址。导入详情会显示来源行的主题、邮件时间和 ID，链接使用当前浏览器的 LetterRoost 登录态下载原始 `.eml`。未配置或含非法协议、用户信息、查询串及片段时只显示文字。零行原件批可直接下载账单。

## 构建与启动

在仓库根目录运行，构建阶段复用现有账单解析库，部署只需要 Node.js 24 和独立产物。

```sh
pnpm install --frozen-lockfile
pnpm build
pnpm typecheck
pnpm test:unit
node --env-file=/etc/ledger-bridge/bridge.env dist/letterroost/main.mjs
```

长期运行可使用 [systemd 示例](ledger-letterroost.service)。创建专用非登录用户和同名组 `ledger-bridge`，将构建产物放到 `/opt/ledger-bridge/main.mjs`，由管理员持有、服务用户只读。核对单元中的 Node 路径及配置权限，安装单元后重新加载并启用。桥接始终监听 `127.0.0.1`，默认端口 `18424`。用 `curl -fsS http://127.0.0.1:18424/health` 检查进程存活。

订阅 URL 为 `http://127.0.0.1:18424/webhook/letterroost`，前提是 LetterRoost 与桥接共享网络命名空间。容器内的回环地址只指向该容器，独立容器可让桥接共享 LetterRoost 的网络命名空间，并相应调整两端 API 基址。LetterRoost 默认阻止私网 Webhook。仅在可信、已授权的部署中评估 `LETTERROOST_WEBHOOK_ALLOW_PRIVATE=true`，它会扩大该实例所有订阅的可达范围。不要将桥接直接暴露到公网。

启用后先投递一封合成账单，核对「导入审核」的草稿、原件和来源明细，再核对月报预填。重放同一邮件检查批次不增加。停用时先暂停订阅，再停止服务并吊销两个专用 PAT。

## 规则和解析范围

- `allowed_account_ids` 填 LetterRoost 内部账号 ID。规则可用 `account_id` 进一步限定。只有明确标记为 `personal` 且命中白名单才可能发出下游请求。仅接受 v2 的 `account.id` / `account.sensitivity`。附件规则命中但缺少附件清单时返回 `metadata_only_attachments_unavailable`，不回源获取附件。
- 每条规则都要指定事件、目标空间、来源平台、来源账户别名和解析器。一个实例只服务一个空间。`folder` 匹配该文件夹及子目录，`from_contains` 为忽略大小写的子串，`subject_regex` 为忽略大小写的 JavaScript 正则，`attachment_extensions` 为不含点的小写扩展名数组。条件同时满足才命中。发件人显示名可伪造，建议先在上游使用受控规则归档到专用文件夹。仅配置来自可信管理员、运行时间有界的正则。
- 对相同附件摘要及同一正文分别按顺序使用首条命中的规则。同一邮件可同时命中原件和摘要。示例中前后两条规则演示了这个组合，只有附件时应删除摘要规则。
- `generic-original` 必填扩展名。按 `source_platform`、`source_account_id` 读取精确匹配的 Ledger 映射。按 CSV 或 XLSX 表头识别 `alipay` 和 `wechat`，解析器使用已保存的钱包映射。ZIP、PDF、没有映射或不支持解析的文件只保存原件，零行批禁止追加分片及提交。解析失败、加密文件或账目不平时需人工检查，桥接不接收解密密码。
- 单账户银行 CSV 使用网页保存的 `kind=bank` 映射。将平台和别名改为已保存的值，指定 `bank_kind` 为 `deposit` 或 `credit_card`，从摘要示例复制 `patterns` 的 `month`、`opening`、`closing`。账期和余额来自当封邮件。仅在银行解析器核平后写入分片，未核平时告警并保留零行原件草稿。多账户、跨币种换算及复杂还款请在 Web 核对。
- `credit-card-summary` 使用 Ledger 信用卡资金账户 ID 和币种，提取文本来自完整正文，缺失或标记 `text_body_truncated` 时经只读 API 获取。每个正则必须恰好命中一次，第一个捕获组分别给出 `YYYY-MM`、期初、期末、消费和还款。金额以主币单位表示，支持千位逗号和最多两位小数，按十进制字符串转换成整数分。消费、还款须非负。摘要只预填凭证，不产生收支。示例正文如下。

```text
Period: 2026-05
Opening: 1,000.01
Closing: 901.21
Purchases: 1.20
Repayments: 100
```

新增解析器实现 [StatementMailParser](parsers/index.ts)，注册到解析器表并更新规则校验。解析器接收规则、事件、匹配的映射及可选正文和原件字节。网络和凭证由桥接客户端管理。

## 失败与重放

- 签名使用 `X-MailHub-Timestamp` 的十进制秒、一个句点和原始请求字节，HMAC-SHA256 结果与 `X-MailHub-Signature-256` 常量时间比较。时间偏差上限 5 分钟。签名无效返回 401，工作账号或未命中规则返回 200 并标明跳过原因。
- Webhook 限 2 MiB，完整邮件 JSON 限 8 MiB，单次投递最多 32 个选中附件、单件 32 MiB、合计 64 MiB。同一投递的下游请求共享 `BRIDGE_TIMEOUT_MS`（默认 25 秒，建议小于上游投递超时），不跟随重定向。所有选中附件都须同时通过声明大小、事件 SHA-256、响应头 `X-LetterRoost-SHA256` 和实际内容校验。旧邮件缺少摘要时需先在上游补齐。逐件暂存，失败响应报告成功和失败数，可幂等重放。缺 RFC Message-ID 时使用 `letterroost:<account_id>:<message.id>` 作为稳定标识。
- 幂等键为 `lr:v1:<account_id>:<RFC Message-ID 的 SHA-256>:<附件 SHA-256 或 body>`。先通过受限映射接口验证 PAT，随后建批并上传原件和分片。每行保留四个来源字段，邮件时间取事件 `message.date`。重试复用原批及分片回执，旧邮件重放不会覆盖后来人工修订的月报。明确的重复回执视为成功，内容或映射发生变化导致的冲突会报错。
- 下载、解析或写入失败返回非 2xx，检查订阅投递记录、配置、映射和现有草稿。多份原件及月报分别写入，部分成功时可在问题解决后重放原事件。不要改动幂等键或为续传另建批次。

## 观测与告警

`GET /health` 仍只表示进程存活。`GET /status` 返回只含计数、时间戳和固定原因码的 JSON（`schema` 为 `bridge-status/v1`），不含主题、金额、正文、发件人、消息或事件 ID，以及任何令牌。桥接只监听回环地址，抓取方应在同一网络命名空间内访问。状态保存在进程内，重启后计数清零。

| 字段 | 含义 |
| --- | --- |
| `last_success_at` | 最近一次全部下游写入成功（含幂等重放）的时间 |
| `last_webhook_at` | 最近一次通过验签的请求时间；安静邮箱长期为旧值或 `null`，这本身不告警 |
| `oldest_pending_age_seconds` | 失败后尚未重放成功的最老投递的年龄，没有积压时为 `null`。24 小时仍未恢复的记入 `pending_abandoned` 并移出积压 |
| `signature_failures` | 验签失败次数（无签名、改包、时间窗外） |
| `consecutive_auth_failures` | 连续因 LetterRoost 或 Ledger 返回 401/403 失败的投递数，任一次成功即清零；`last_auth_failure_stage` 给出发生阶段 |
| `consecutive_delivery_failures` | 连续失败投递数 |
| `filtered_counts` | 按原因计数的跳过邮件，如 `non_personal_blocked`、`account_not_allowlisted`、`folder_not_allowed`、`sender_not_allowed`、`subject_not_matched`、`event_type_mismatch`、`attachment_extension_not_matched`、`metadata_only_attachments_unavailable`、`invalid_envelope` |
| `duplicate_skips` / `drafts_created` | 重放时 Ledger 已有而跳过的次数 / 本次真正写入的草稿数（月报证据草稿是幂等覆盖，按新建计） |
| `downstream_errors`、`downstream_errors_by_stage` | 失败的原件或摘要数，及按 `message`、`attachment`、`mapping`、`parse`、`stage` 的分布 |

`alerts` 数组给出当前触发的告警码：`backlog_stale`（最老积压超过 30 分钟）、`auth_failures`（连续 3 次及以上 401/403）、`delivery_failures`（连续失败多于 3 次）。告警在开始和恢复时各输出一行只含告警码的 JSON 日志。仓外的巡检脚本应周期读取 `/status`，并把请求失败本身视为桥接不可用。
