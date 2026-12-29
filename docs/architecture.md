# Ledger 技术架构蓝图（单容器 Node + SQLite 终局版）

本文档描述 `nil-err/ledger`（`0.3.0`）的纯单容器 **Node.js 24 + `node:sqlite`（WAL）+ 文件对象存储（`/data/objects/<sha256>`）** 架构，涵盖运行时与持久化契约、认证与凭证边界、账务与轻量报销核心模型、多源账单导入底座及 MCP/Web 接口面。

> 领域术语以仓库根目录 [GLOSSARY.md](../GLOSSARY.md) 为权威来源；历史演进取舍详见 [docs/adr/](adr/)。

---

## 1. 系统定位与核心技术栈

- **运行时**：单容器 Node.js 24 + TypeScript + Hono（HTTP/Web API + 无状态 Streamable HTTP MCP + Vite 构建的静态 Web 看板）。
- **关系数据库**：Node 内置 `node:sqlite`（`src/platform/sqlite.ts` 封装 `LedgerDb`），固定开启：
  - `PRAGMA journal_mode = WAL;`
  - `PRAGMA synchronous = NORMAL;`
  - `PRAGMA busy_timeout = 5000;`
  - `PRAGMA foreign_keys = ON;`
  - `PRAGMA temp_store = MEMORY;`
  - 所有写操作在单连接同步 `BEGIN IMMEDIATE ... COMMIT / ROLLBACK` 事务内原子提交，彻底消除分布式/乐观锁重试与竞态窗口。
- **文件对象存储**：内容寻址本地文件目录 `<DATA_DIR>/objects/<sha256>`（`src/platform/object-store.ts` 封装 `FileObjectStore`）：
  - 仅接受合法 64 位小写 hex SHA-256 摘要，杜绝路径穿越；
  - 单步原子写入：写 `.tmp/<uuid>.tmp` → `fsync` → 原子 `rename` 至目标摘要路径（天然去重）；
  - 附件删除、导入失败或批次 `rollback()` 后若该摘要已无活跃引用立即删除文件，配合每小时孤儿扫描；启动 `--verify` 仅核对活跃引用（`files` 与 `draft`/`committing`/`committed` 批次）。
- **金额与时间铁律**：
  - 全系统金额统一以整数分（`*_cents`）存储，跨币种换算与分摊使用 `BigInt` 精确整数比率运算；
  - 业务日期 `*_on`（`YYYY-MM-DD`）严格校验公历合法性并按 **Space** 当前 IANA 时区回填；审计时间戳 `*_at` 统一 24 字符毫秒精度 UTC `Z`。

---

## 2. 整体架构

```mermaid
flowchart TB
    subgraph Clients["客户端入口"]
        MCPClient["AI Agent<br/>(Streamable HTTP MCP + OAuth 2.1 / PAT)"]
        Bridge["自动化桥接 / 快捷指令<br/>(Space 绑定 imports:ingest PAT)"]
        Browser["Web 看板<br/>(同源 Session + CSRF + 浏览器账单解析)"]
    end

    subgraph Runtime["单容器 Node.js 24 (Hono)"]
        Guard["Origin / Sec-Fetch-Site / CSRF / Auth Guard<br/>(Session / OAuth JWT / PAT + 实时 space_members)"]
        MCP["MCP Gateway (/mcp, v0.3.0)<br/>15 Deep Tools (< 1.8 KiB)"]
        HTTP["REST / Web / OAuth / Upload API"]

        subgraph Core["Deep Domain Modules (BEGIN IMMEDIATE)"]
            Auth["Auth & Tenancy<br/>(LocalAuth / TOTP / OAuth 2.1 / PAT / token_version)"]
            Ledger["Ledger Core<br/>(Accounts / Categories / Transfers / Purchases / Refunds / Incomes)"]
            Reimb["Lightweight Reimbursement<br/>(draft / submitted / paid / cancelled + Cash Return)"]
            Import["Multi-Source Import & Monthly<br/>(Staging / Reconcile / Mappings / Monthly Snapshots)"]
            Attach["Single-Step Attachments<br/>(Magic Check / Quota / MCP Ticket)"]
        end
    end

    subgraph Storage["本地持久化 (<DATA_DIR>)"]
        SQLite[("ledger.sqlite (WAL, STRICT)<br/>Space-first 复合外键 + schema_migrations")]
        Objects[("/data/objects/<sha256><br/>tmp -> fsync -> rename 原子落盘")]
    end

    MCPClient --> Guard
    Bridge --> Guard
    Browser --> Guard
    Guard --> MCP
    Guard --> HTTP
    MCP --> Core
    HTTP --> Core
    Core --> SQLite
    Attach --> Objects
    Import --> Objects
```

---

## 3. 安全边界与凭证矩阵

- **Web Session**：PBKDF2-HMAC-SHA256（600,000 次迭代）本地密码 + 可选 AES-256-GCM 加密 TOTP；Cookie 使用 `HttpOnly; SameSite=Lax; Path=/`（HTTPS 下附 `Secure` 与 `__Host-` 前缀）；会话写请求强制校验 `Origin === PUBLIC_ORIGIN` 与 `X-CSRF-Token`，携带 `Sec-Fetch-Site` 时仅接受 `same-origin`。
- **全局撤权与限流**：
  - `POST /api/web/password`（开启 TOTP 时须校验验证码）与 `POST /api/web/sessions/revoke-all` 在事务内递增 `users.token_version`，立即作废全部既有 Web 会话与 OAuth JWT；
  - 登录限流在成功登录后重置对应用户名桶，避免正常用户误触 429；
  - 服务端每小时自动执行 `cleanupOAuthCredentials` 清理过期授权码、刷新令牌与闲置动态客户端。

| 凭证类型 | 作用域 / 约束 | 允许路径 | 禁止边界 |
| --- | --- | --- | --- |
| **Web Session** | `web_sessions` + `users.token_version` + 三重 CSRF | `/api/web/*`、`/api/spaces/*`、`/api/tokens*`、`/api/admin/*`（需管理员）、`/oauth/authorize`、`/upload` | 不可调用 `/mcp` 或 `/api/files*` |
| **OAuth 2.1 JWT** | 无状态签名（15m），校验 `iss`/`aud`/`scope`/`tv` | 仅 `/mcp`（`ledger:read` / `ledger:write`） | 禁止 `/api/web/*`、`/api/admin/*`、`/api/imports/*`、`/api/files*` |
| **普通 PAT** | SHA-256 存库，即时吊销，`ledger:read` / `ledger:write` | `/mcp`、`/api/files*`、`/api/imports/*` | 禁止 `/api/web/*`、`/api/admin/*`、空间成员/邀请管理 |
| **受限 `imports:ingest` PAT** | 长期可吊销、强制绑定单一 `space_id`，不可混配其他 scope | 仅放行 5 个写入/预填端点：`POST /api/imports/batches`、`PUT .../original`、`POST .../chunks`、`GET /api/spaces/:spaceId/import-mappings`、`POST /api/spaces/:spaceId/monthly/:month/evidence-draft` | 严禁 `commit`、`rollback`、读取批次/原件/正式账、跨空间访问与 `/mcp` |
| **单批 `imports:draft` PAT** | 绑定单一 `space_id` 与单批 `request_hash` | 仅对应单批创建、上传原件与上传分片 | 同上，且不能跨批复用 |
| **单日对账令牌 (`ldg_day_`)** | 空间绑定、独立表、按需开启 | 仅 `GET /api/spaces/:spaceId/reconciliation/day/:date` | 严禁访问其他任何路由 |

---

## 4. 数据库基线与核心模块契约

### 4.1 干净基线迁移（`migrations/0001_init.sql`）

- 迁移记录表为 `schema_migrations(name, applied_at)`，所有表使用 SQLite `STRICT` + 空间内复合外键 `(space_id, id)` + 财务历史 `ON DELETE RESTRICT`。
- 彻底移除已废弃的 Workers/D1/R2 兼容表与复杂状态机表（`_batch_guard`、`local_objects`、`file_gc_jobs`、`user_identities`、`oauth_login_states`、`reimbursement_adjustments`、`reimbursement_payout_offsets`）。
- 新增底座表：
  - `import_mapping_profiles(space_id, source_platform, source_account_id, mapping_json, updated_by_user_id, created_at, updated_at)`：按空间持久化各平台账单映射配置（拒绝密码/令牌类键名）。
  - `monthly_evidence_drafts(space_id, month, sources_json, statements_json, updated_by_user_id, updated_at)`：支持外部桥接预填月度对账凭证草稿，供 Web 审阅确认。

### 4.2 账务、轻量报销与月度对账不变量

1. **Order Item 唯一真相源**：多订单合并支付（`payments` → `orders` → `order_items`）支持 `payment_legs`（多资金源/优惠拆分）；退款（`refunds`）按累计差额法折算本金并单独记录汇兑损益，触发消费明细 `allocation_frozen = 1`。
2. **个人轻量报销闭环（`src/ledger/reimbursements.ts`）**：
   - 状态机精简为 `draft` / `submitted` / `paid` / `cancelled`；
   - 部分唯一索引 `uq_reimb_items_active_order_item` 保证每条 `order_item_id` 最多归属一张有效报销单；
   - `submit` 锁定明细并冻结 `order_items.allocation_frozen = 1`；
   - `record_payout` 支持整单或逐项实收打款（记录 `payout_base_cents`、`paid_on`、`reimbursed_account_id`）且幂等防重；
   - 打款后发生消费退款时自动更新 `over_reimbursed_base_cents` 与 `claim_excess_flagged`，通过 `record_cash_return` 登记退回银行卡与日期消除差额，不引入跨多单 LIFO 或下期冲抵。
3. **月度对账（`src/ledger/monthly.ts`）**：
   - 银行账户当月资金流水（`movements`）完整纳入：消费资金腿（流出）、退款入账（流入）、外部收入（流入）、内部转账（转出/转入）、**报销打款入账（`reimbursement_payouts`，流入）与报销现金退回（`reimbursement_cash_returns`，流出）**；
   - 仅要求 `is_archived = 0` 或当月存在非零资金流水的银行卡核平，已归档零流水卡自动排除；
   - 响应直接返回账户真实名称 `name`、`is_archived` 及确认人 `confirmed_by_name`；
   - `reconciliation/day/:date` 仅检查当月未提交草稿，跨月草稿不影响已确认历史月份的 `complete` 状态。
4. **账单导入与人工提交红线**：
   - 共享 `decodeCsvText(bytes)`（UTF-8 严格解码去 BOM，失败自动回退 GB18030）；支付宝 CSV 自动截断表尾分隔线与汇总说明并上报截断行数；边界 `held` 行与缺单号行基于稳定 `source_row_key` 以 `needs_review` 随批入库不阻塞整月导入；
   - MCP `manage_import_batch` 严禁 `action: "commit"`（返回 `403 mcp_import_commit_forbidden`），正式入账须人工在 Web 核对确认；
   - 轻量角标查询 `GET /api/spaces/:spaceId/review-queue/count` 与放宽至 500 条分页 + 搜索的 `/ledger` 接口供看板高效联动。

---

### 4.3 固定资产

`0004_fixed_assets.sql` 只新增资产、资产附件关联和票据表及索引。资产附件沿用 `files`、对象库和一次性上传流程。空间导出包含资产和附件关联，排除上传票据。导入回滚与明细替换会先检查资产依赖。

- `record_purchase` 可在整单或单条明细传 `create_fixed_asset: false`。每条已入账的资产购置明细默认只建一张卡，改回其他类型会解绑并保留资产、退款快照和附件。
- `manage_fixed_asset` 的 `list`、`get` 需要 `ledger:read`，`create`、`update`、`dispose` 需要 `ledger:write`。独立补录需提供名称、购入日和原成本（整数分或空值）。写入接口不允许修改原成本。
- 退款按原单币种判断是否全退，按基准币本金调减成本。在用及闲置资产全退时登记退货，已处置资产保留原处置状态和日期。售出时可在同一事务中记入 `asset_sale_proceeds`。
- 持有天数含购入日和空间今日（已处置则取处置日），至少一天。净成本扣除售出回款后按天均摊，四舍五入到分。总净投入统计在用和闲置资产，在用日均合计只加总在用资产的日均成本。未知成本单列，所有成本均未知时合计也为未知。

### 4.4 消耗品

`0005_consumables.sql` 仅新增品目、日志和索引。采购日志以空间和订单明细为唯一键，退货与库存不足日志共享另一条唯一约束。两张表参与空间导出和解散清理，导入回滚和明细替换会检查日志引用。

- `record_purchase` 的单笔或各条明细可提供 `quantity` 和 `consumable_id` 或 `new_consumable_name`。采购按日常支出统计，库存操作不产生账务。待核对改回其他口径保留历史入库关联。累计全退时按原采购数量扣未开封库存，不足则保留数量并提示按实物校准。
- `manage_consumable` 的 `list`、`get` 要求 `ledger:read`。写入要求 `ledger:write` 与 `idempotency_key`。库存命令和待核对认领使用 `log_consumable_event`，记账与退款沿用各自命令事务。认领可传 `order_item_id` 或一组不重复的 `order_item_ids`。
- 每个品目只允许一件在用。开封、用完默认取空间当日，可用 `occurred_on` 补记。每个完整周期按自然日差计算，最短一天，平均值四舍五入到整天。当前开封日加平均天数得到预计用完日。七天提醒包含已超期品目，未开封数量小于等于阈值时提醒补货。归档品目不参与提醒。

## 5. 测试与 CI 策略

- **真实底座**：Vitest 直接运行于 Node 24 原生 `node:sqlite` 与临时目录 `FileObjectStore`（`tests/helpers/seam.ts`），零 mock 数据库。
- **CI 全覆盖（`.github/workflows/ci.yml`）**：每次 PR/Push 自动执行公开仓隐私守卫、`pnpm typecheck`、`pnpm build`、`pnpm test`（全量单元测试 + 自托管运行态/恢复/WAL 测试 + 账单解析测试 + 离线安装校验），确保无任何运行时盲区。
