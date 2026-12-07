# Ledger 技术架构蓝图

本文档沉淀 `nil-err/ledger` 经多轮需求与架构评审确认后的完整技术蓝图，涵盖系统架构、认证与多空间隔离、D1 Schema、核心状态机与计算口径、深模块边界与测试 Seam、MCP 深工具契约、Web 看板职责及 4 阶段垂直切片路线图。

> 阅读前置：领域术语以仓库根目录 [GLOSSARY.md](../GLOSSARY.md) 为唯一权威词汇表；不可逆架构取舍详见 [docs/adr/](adr/)。

---

## 1. 系统定位、技术栈与非目标

### 1.1 定位与技术栈

- **核心定位**：面向个人与小范围多用户/多家庭的收支台账、垫付报销（含发票附件）、固定资产与日用消耗品管理系统。以 AI Agent 通过无状态 **Streamable HTTP MCP** 操作为主交互，辅以极简 Web 看板用于查看筛选、待核对审核、报销/发票直传与系统设置。
- **运行与存储底座**：
  - Compute & Routing：Cloudflare Workers + TypeScript + Hono
  - Relational Store：Cloudflare D1（SQLite，开启 `PRAGMA foreign_keys = ON`）
  - Object Storage：Cloudflare R2（附件对象，短时 Presigned URL 直传直下）
  - Web Console：Workers Static Assets 托管极简前端
- **金额与时间铁律**：
  - 全系统金额一律采用整数「分（`*_cents`）」存储与运算，禁止浮点数金额。
  - 每个 **Space** 配置独立的 **Base Currency**（默认 `CNY`）与默认 IANA 时区（默认 `Asia/Shanghai`）。
  - 所有自动回填的业务日期（如记账日、退款日、资产购入/处置日、消耗品开封/用完日）一律按该 **Space** 的默认时区计算 `YYYY-MM-DD`，严禁使用 UTC 日期直接回填；审计时间戳（`created_at` / `updated_at` 等）统一存 ISO-8601 UTC 字符串。

### 1.2 显式 Non-Goals（一期明确不做）

- 彻底放弃 Notion 同步层，不维护任何外部笔记双向同步。
- 不开放公网自助注册，不自建邮箱发信（SMTP）与密码找回流程。
- 不使用 Cloudflare KV 存储 OAuth 授权码、Refresh Token、吊销表或 DCR 客户端（规避免费版 1,000 写/天上限与最终一致性问题）。
- 不在 **Household Space** 内叠加记录级 `private/shared` 可见性字段；一期不做 `viewer` 只读角色，也不做行级「仅允许修改自己记录」锁。
- 一期不做成员间 AA 欠款清算（Splitwise），仅保留 `payer_user_id`（付款人）与 `claimant_user_id`（报销申请人）支持按人筛选与汇总。
- 不做强复式记账与账户余额实时强制对平（仅保留两层账户字典与可选余额校准快照）。
- 不在 Cloudflare Worker 内代理大文件传输或执行图片压缩。

---

## 2. 系统整体架构与请求/鉴权流

### 2.1 整体架构

```mermaid
flowchart TB
    subgraph Clients["客户端入口"]
        MCPClient["远程 AI Agent<br/>(Streamable HTTP MCP + OAuth 2.1)"]
        LocalClient["本地 CLI / iOS 快捷指令 / 导入脚本<br/>(Bearer PAT)"]
        Browser["极简 Web 看板<br/>(Static Assets + Session Cookie)"]
    end

    subgraph Edge["Cloudflare Worker (Hono)"]
        AuthGate["Auth & Space Guard<br/>(JWT / PAT / Session + Live space_members)"]
        MCPSurface["MCP Transport Surface<br/>(Stateless Streamable HTTP, 14 Deep Tools)"]
        APISurface["HTTP / Web API Surface<br/>(REST + OAuth 2.1 + Presign Endpoints)"]

        subgraph Core["Deep Domain Modules"]
            MAuth["Auth & Tenancy Module"]
            MLedger["Ledger Core Module"]
            MReimb["Reimbursement Module"]
            MAsset["Asset & Consumable Module"]
            MAttach["Attachment Module"]
            MImport["Import & Export Module"]
        end
    end

    subgraph Storage["持久化与外部依赖"]
        D1[("Cloudflare D1 (SQLite)<br/>业务表 + OAuth/PAT/Session 状态")]
        R2[("Cloudflare R2<br/>小票/发票原图")]
        IdP["第三方 OAuth IdP<br/>(GitHub / Google，可选开关)"]
    end

    MCPClient --> AuthGate
    LocalClient --> AuthGate
    Browser --> AuthGate
    Browser -. "短时 Presigned PUT/GET" .-> R2
    LocalClient -. "短时 Presigned PUT/GET" .-> R2

    AuthGate --> MCPSurface
    AuthGate --> APISurface
    MCPSurface --> Core
    APISurface --> Core

    Core --> D1
    MAttach --> R2
    MAuth --> IdP
```

### 2.2 准入与三种认证通道

1. **首启初始化与邀请码准入**：
   - 系统首次启动检测到 `users` 表为空时，开放一次性的管理员初始化流程（校验环境变量中的一次性 bootstrap secret 或首启令牌），创建首位管理员 **User** 并自动生成其 **Personal Space**。
   - 后续新用户只能凭有效未过期/未用尽的 `invite_codes` 经由已启用的第三方 OAuth（GitHub / Google，按环境变量开关控制）完成注册，注册同时在事务内自动创建其 **Personal Space**；若邀请码绑定了特定 **Household Space**，则同步加入该空间。
2. **OAuth 2.1 + PKCE (S256) + DCR（远程 MCP 客户端）**：
   - 暴露标准发现端点：`/.well-known/oauth-protected-resource` 与 `/.well-known/oauth-authorization-server`。
   - 暴露 `/oauth/register`（Dynamic Client Registration）：写入 D1 `oauth_clients`，强制执行来源限流与总客户端数上限（如默认上限 100 条并支持清理过期闲置客户端）。
   - `/oauth/authorize` 强制 `code_challenge_method=S256`，授权页复用 Web Session 登录态确认授权，颁发短时一次性 `oauth_auth_codes`（存哈希值，消费即标记 `used_at`）。
   - `/oauth/token` 校验 PKCE `code_verifier`，签发短时无状态签名 JWT Access Token（仅携带 `sub = user_id`、`cid`、`scope`、`exp`、`jti`，绝不携带 `space_id`）及 D1 持久化的 Refresh Token（支持 Rotation 与 Reuse Detection 吊销整条令牌链）。
   - `/oauth/revoke` 立即在 D1 标记 Refresh Token 吊销；Access Token 保持较短有效期（如 15 分钟），关键敏感操作可按需校验用户级 `token_version`。
3. **Personal Access Token（PAT，本地 Agent / CLI / iOS 快捷指令 / 导入脚本）**：
   - 用户在 Web 设置页创建与即时吊销，仅展示一次明文（带固定前缀便于识别），D1 仅存 SHA-256 哈希、前缀、名称、创建时间、最后使用时间与吊销时间。
   - 同样仅绑定 `user_id`，可直接访问 Streamable HTTP MCP 端点、Presigned Upload API 与批量导入端点。
4. **Web Session（极简 Web 看板）**：
   - 通过第三方 OAuth 登录后在 D1 `web_sessions` 落盘，返回 `HttpOnly; Secure; SameSite=Lax` Cookie。

### 2.3 Space-first 实时权限解析流

每次受保护请求进入业务模块前统一执行：

1. 鉴权解析出当前 `user_id`（来自 JWT `sub` / PAT 哈希查找 / Web Session）。
2. 解析目标 `space_id`：若请求显式传入 `space_id`，采用入参；否则取 `users.default_space_id`（初始为其 **Personal Space**）。
3. 实时查询 `space_members(space_id, user_id)`：
   - 无记录 → 立即返回 `403 Forbidden`（严禁跨空间读取或泄露存在性）。
   - 管理类操作（修改空间设置、管理成员、生成/吊销空间邀请码、删除空间）额外要求 `role = 'owner'`；常规记账/审核/报销/资产/消耗品读写对 `owner` 与 `member` 均开放。

---

## 3. 完整 D1 SQLite Schema 蓝图

以下 DDL 一次设计覆盖 Phase 1–4 全领域模型；所有主键采用应用层生成的有序 UUID/ULID（`TEXT`），所有金额字段采用 `INTEGER`（分），时间字段除 `*_date` / `*_on` 为空间时区 `YYYY-MM-DD` 外均为 ISO-8601 UTC 字符串。

### 3.1 身份、OAuth 2.1 与多空间表

```sql
PRAGMA foreign_keys = ON;

CREATE TABLE users (
  id TEXT PRIMARY KEY,
  display_name TEXT NOT NULL,
  is_admin INTEGER NOT NULL DEFAULT 0 CHECK (is_admin IN (0, 1)),
  default_space_id TEXT,                                 -- 指向 spaces(id)，首启/注册同事务回填，避免建表循环外键
  token_version INTEGER NOT NULL DEFAULT 1,
  created_at TEXT NOT NULL,
  updated_at TEXT NOT NULL
);

CREATE TABLE user_identities (
  id TEXT PRIMARY KEY,
  user_id TEXT NOT NULL REFERENCES users(id) ON DELETE CASCADE,
  provider TEXT NOT NULL CHECK (provider IN ('github', 'google')),
  provider_subject TEXT NOT NULL,
  created_at TEXT NOT NULL,
  UNIQUE (provider, provider_subject)
);

CREATE TABLE spaces (
  id TEXT PRIMARY KEY,
  kind TEXT NOT NULL CHECK (kind IN ('personal', 'household')),
  name TEXT NOT NULL,
  base_currency TEXT NOT NULL DEFAULT 'CNY',
  timezone TEXT NOT NULL DEFAULT 'Asia/Shanghai',
  storage_quota_bytes INTEGER NOT NULL DEFAULT 536870912, -- 默认 512 MiB
  created_by_user_id TEXT NOT NULL REFERENCES users(id),
  created_at TEXT NOT NULL,
  updated_at TEXT NOT NULL
);

CREATE TABLE space_members (
  space_id TEXT NOT NULL REFERENCES spaces(id) ON DELETE CASCADE,
  user_id TEXT NOT NULL REFERENCES users(id) ON DELETE CASCADE,
  role TEXT NOT NULL CHECK (role IN ('owner', 'member')),
  joined_at TEXT NOT NULL,
  PRIMARY KEY (space_id, user_id)
);

CREATE TABLE invite_codes (
  id TEXT PRIMARY KEY,
  code_hash TEXT NOT NULL UNIQUE,
  space_id TEXT REFERENCES spaces(id) ON DELETE CASCADE, -- 非空时注册后自动加入该 Household Space
  role TEXT NOT NULL DEFAULT 'member' CHECK (role IN ('owner', 'member')),
  max_uses INTEGER NOT NULL DEFAULT 1 CHECK (max_uses >= 1),
  used_count INTEGER NOT NULL DEFAULT 0 CHECK (used_count >= 0),
  expires_at TEXT NOT NULL,
  revoked_at TEXT,
  created_by_user_id TEXT NOT NULL REFERENCES users(id),
  created_at TEXT NOT NULL
);

CREATE TABLE web_sessions (
  id TEXT PRIMARY KEY,
  token_hash TEXT NOT NULL UNIQUE,
  user_id TEXT NOT NULL REFERENCES users(id) ON DELETE CASCADE,
  expires_at TEXT NOT NULL,
  revoked_at TEXT,
  created_at TEXT NOT NULL
);

CREATE TABLE personal_access_tokens (
  id TEXT PRIMARY KEY,
  user_id TEXT NOT NULL REFERENCES users(id) ON DELETE CASCADE,
  name TEXT NOT NULL,
  token_prefix TEXT NOT NULL,
  token_hash TEXT NOT NULL UNIQUE,
  expires_at TEXT,
  last_used_at TEXT,
  revoked_at TEXT,
  created_at TEXT NOT NULL
);

CREATE TABLE oauth_clients (
  client_id TEXT PRIMARY KEY,
  client_name TEXT NOT NULL,
  redirect_uris_json TEXT NOT NULL, -- JSON array of exact redirect URIs
  grant_types_json TEXT NOT NULL,
  token_endpoint_auth_method TEXT NOT NULL DEFAULT 'none',
  created_by_ip_hash TEXT,
  created_at TEXT NOT NULL,
  last_used_at TEXT
);

CREATE TABLE oauth_auth_codes (
  code_hash TEXT PRIMARY KEY,
  client_id TEXT NOT NULL REFERENCES oauth_clients(client_id) ON DELETE CASCADE,
  user_id TEXT NOT NULL REFERENCES users(id) ON DELETE CASCADE,
  redirect_uri TEXT NOT NULL,
  code_challenge TEXT NOT NULL,
  code_challenge_method TEXT NOT NULL CHECK (code_challenge_method = 'S256'),
  scope TEXT NOT NULL,
  expires_at TEXT NOT NULL,
  used_at TEXT,
  created_at TEXT NOT NULL
);

CREATE TABLE oauth_refresh_tokens (
  id TEXT PRIMARY KEY,
  family_id TEXT NOT NULL,
  token_hash TEXT NOT NULL UNIQUE,
  client_id TEXT NOT NULL REFERENCES oauth_clients(client_id) ON DELETE CASCADE,
  user_id TEXT NOT NULL REFERENCES users(id) ON DELETE CASCADE,
  scope TEXT NOT NULL,
  expires_at TEXT NOT NULL,
  rotated_at TEXT,
  revoked_at TEXT,
  created_at TEXT NOT NULL
);

CREATE INDEX idx_space_members_user ON space_members(user_id);
CREATE INDEX idx_oauth_refresh_family ON oauth_refresh_tokens(family_id);
CREATE INDEX idx_pat_user ON personal_access_tokens(user_id);
```

### 3.2 两层账户、二级分类、导入批次与内部流转表

```sql
CREATE TABLE accounts (
  id TEXT PRIMARY KEY,
  space_id TEXT NOT NULL REFERENCES spaces(id) ON DELETE CASCADE,
  name TEXT NOT NULL,
  account_kind TEXT NOT NULL CHECK (account_kind IN ('payment_channel', 'funding_account')),
  funding_subtype TEXT CHECK (
    (account_kind = 'payment_channel' AND funding_subtype IS NULL) OR
    (account_kind = 'funding_account' AND funding_subtype IN ('debit_card', 'credit_card', 'cash', 'stored_value', 'other'))
  ),
  currency TEXT NOT NULL DEFAULT 'CNY',
  billing_day INTEGER CHECK (billing_day IS NULL OR (billing_day BETWEEN 1 AND 31)),
  due_day INTEGER CHECK (due_day IS NULL OR (due_day BETWEEN 1 AND 31)),
  balance_snapshot_cents INTEGER,        -- 可选余额校准快照，不强制实时对平
  balance_snapshot_at TEXT,
  is_archived INTEGER NOT NULL DEFAULT 0 CHECK (is_archived IN (0, 1)),
  created_at TEXT NOT NULL,
  updated_at TEXT NOT NULL,
  UNIQUE (space_id, account_kind, name)
);

CREATE TABLE categories (
  id TEXT PRIMARY KEY,
  space_id TEXT NOT NULL REFERENCES spaces(id) ON DELETE CASCADE,
  parent_id TEXT REFERENCES categories(id) ON DELETE RESTRICT,
  name TEXT NOT NULL,
  sort_order INTEGER NOT NULL DEFAULT 0,
  is_archived INTEGER NOT NULL DEFAULT 0 CHECK (is_archived IN (0, 1)),
  created_at TEXT NOT NULL,
  updated_at TEXT NOT NULL
);

-- 使用 COALESCE(parent_id, '') 规避 SQLite NULL != NULL 导致一级分类重名
CREATE UNIQUE INDEX uq_categories_space_parent_name
  ON categories(space_id, COALESCE(parent_id, ''), name);

CREATE TABLE import_batches (
  id TEXT PRIMARY KEY,
  space_id TEXT NOT NULL REFERENCES spaces(id) ON DELETE CASCADE,
  created_by_user_id TEXT NOT NULL REFERENCES users(id),
  source_platform TEXT NOT NULL,         -- 如 wechat / alipay / taobao / bank_csv
  filename TEXT NOT NULL,
  status TEXT NOT NULL CHECK (status IN ('draft', 'committed', 'rolled_back')),
  row_count INTEGER NOT NULL DEFAULT 0,
  needs_review_count INTEGER NOT NULL DEFAULT 0,
  created_at TEXT NOT NULL,
  committed_at TEXT,
  rolled_back_at TEXT
);

CREATE TABLE transfers (
  id TEXT PRIMARY KEY,
  space_id TEXT NOT NULL REFERENCES spaces(id) ON DELETE CASCADE,
  from_account_id TEXT NOT NULL REFERENCES accounts(id),
  to_account_id TEXT NOT NULL REFERENCES accounts(id),
  transfer_type TEXT NOT NULL CHECK (transfer_type IN ('bank_transfer', 'credit_repayment', 'top_up', 'withdrawal', 'other')),
  currency TEXT NOT NULL,
  amount_cents INTEGER NOT NULL CHECK (amount_cents > 0),
  base_amount_cents INTEGER NOT NULL CHECK (base_amount_cents > 0),
  fx_rate TEXT,
  fx_source TEXT,
  transfer_date TEXT NOT NULL,           -- 空间时区 YYYY-MM-DD
  idempotency_key TEXT NOT NULL,
  import_batch_id TEXT REFERENCES import_batches(id),
  note TEXT,
  created_by_user_id TEXT NOT NULL REFERENCES users(id),
  created_at TEXT NOT NULL,
  updated_at TEXT NOT NULL,
  CHECK (from_account_id != to_account_id),
  UNIQUE (space_id, idempotency_key)
);

CREATE INDEX idx_accounts_space ON accounts(space_id, account_kind);
CREATE INDEX idx_categories_space ON categories(space_id, parent_id);
CREATE INDEX idx_transfers_space_date ON transfers(space_id, transfer_date);
```

### 3.3 交易三层（Payment / Order / Order Item）与退款表

```sql
CREATE TABLE payments (
  id TEXT PRIMARY KEY,
  space_id TEXT NOT NULL REFERENCES spaces(id) ON DELETE CASCADE,
  channel_account_id TEXT REFERENCES accounts(id),       -- Payment Channel
  funding_account_id TEXT NOT NULL REFERENCES accounts(id), -- Funding Account
  payer_user_id TEXT REFERENCES users(id),
  external_payment_no TEXT,                              -- 支付渠道外部单号（合并支付勾稽键）
  idempotency_key TEXT NOT NULL,                         -- 强制非空，避免 SQLite NULL != NULL 重复入账
  currency TEXT NOT NULL,
  amount_cents INTEGER NOT NULL CHECK (amount_cents >= 0),
  base_amount_cents INTEGER NOT NULL CHECK (base_amount_cents >= 0),
  fx_rate TEXT,
  fx_source TEXT,                                        -- actual_settlement / manual_rate / same_currency
  platform_discount_cents INTEGER NOT NULL DEFAULT 0,    -- 平台跨店满减/红包等
  platform_fee_cents INTEGER NOT NULL DEFAULT 0,         -- 支付手续费等
  paid_at TEXT NOT NULL,                                 -- ISO-8601 UTC
  paid_date TEXT NOT NULL,                               -- 空间时区 YYYY-MM-DD
  reconcile_status TEXT NOT NULL DEFAULT 'reconciled'
    CHECK (reconcile_status IN ('reconciled', 'needs_review', 'draft_import')),
  reconcile_note TEXT,
  import_batch_id TEXT REFERENCES import_batches(id),
  created_by_user_id TEXT NOT NULL REFERENCES users(id),
  created_at TEXT NOT NULL,
  updated_at TEXT NOT NULL,
  UNIQUE (space_id, idempotency_key)
);

-- 合并支付幂等唯一索引：仅在存在外部支付单号时生效，命中必须原地复用 payment.id
-- COALESCE(channel_account_id, '') 避免渠道为空时 SQLite NULL != NULL 穿透唯一约束
CREATE UNIQUE INDEX uq_payments_external_no
  ON payments(space_id, COALESCE(channel_account_id, ''), external_payment_no)
  WHERE external_payment_no IS NOT NULL;

CREATE TABLE orders (
  id TEXT PRIMARY KEY,
  space_id TEXT NOT NULL REFERENCES spaces(id) ON DELETE CASCADE,
  payment_id TEXT NOT NULL REFERENCES payments(id) ON DELETE RESTRICT,
  merchant_name TEXT NOT NULL,
  external_order_no TEXT,
  currency TEXT NOT NULL,
  subtotal_cents INTEGER NOT NULL CHECK (subtotal_cents >= 0),
  order_discount_cents INTEGER NOT NULL DEFAULT 0,
  shipping_cents INTEGER NOT NULL DEFAULT 0,
  allocated_amount_cents INTEGER NOT NULL CHECK (allocated_amount_cents >= 0),
  allocated_base_amount_cents INTEGER NOT NULL CHECK (allocated_base_amount_cents >= 0),
  order_date TEXT NOT NULL,                              -- 空间时区 YYYY-MM-DD
  reconcile_status TEXT NOT NULL DEFAULT 'reconciled'
    CHECK (reconcile_status IN ('reconciled', 'needs_review', 'draft_import')),
  import_batch_id TEXT REFERENCES import_batches(id),
  note TEXT,
  created_at TEXT NOT NULL,
  updated_at TEXT NOT NULL
);

CREATE UNIQUE INDEX uq_orders_external_no
  ON orders(space_id, payment_id, external_order_no)
  WHERE external_order_no IS NOT NULL;

CREATE TABLE order_items (
  id TEXT PRIMARY KEY,
  space_id TEXT NOT NULL REFERENCES spaces(id) ON DELETE CASCADE,
  order_id TEXT NOT NULL REFERENCES orders(id) ON DELETE CASCADE,
  title TEXT NOT NULL,
  category_id TEXT NOT NULL REFERENCES categories(id),
  accounting_type TEXT NOT NULL CHECK (
    accounting_type IN ('daily_expense', 'asset_purchase', 'consumable_purchase', 'reimbursable_advance')
  ),
  quantity INTEGER NOT NULL DEFAULT 1 CHECK (quantity >= 1),
  gross_amount_cents INTEGER NOT NULL CHECK (gross_amount_cents >= 0),
  allocated_discount_cents INTEGER NOT NULL DEFAULT 0,
  allocated_shipping_cents INTEGER NOT NULL DEFAULT 0,
  allocated_amount_cents INTEGER NOT NULL CHECK (allocated_amount_cents >= 0),
  allocated_base_amount_cents INTEGER NOT NULL CHECK (allocated_base_amount_cents >= 0),
  is_estimated INTEGER NOT NULL DEFAULT 0 CHECK (is_estimated IN (0, 1)),
  reconcile_status TEXT NOT NULL DEFAULT 'reconciled'
    CHECK (reconcile_status IN ('reconciled', 'needs_review', 'draft_import')),
  import_batch_id TEXT REFERENCES import_batches(id),
  note TEXT,
  created_at TEXT NOT NULL,
  updated_at TEXT NOT NULL
);

CREATE TABLE refunds (
  id TEXT PRIMARY KEY,
  space_id TEXT NOT NULL REFERENCES spaces(id) ON DELETE CASCADE,
  order_item_id TEXT NOT NULL REFERENCES order_items(id) ON DELETE RESTRICT,
  currency TEXT NOT NULL,
  amount_cents INTEGER NOT NULL CHECK (amount_cents > 0),
  base_amount_cents INTEGER NOT NULL CHECK (base_amount_cents > 0),
  fx_rate TEXT,
  fx_source TEXT,
  refund_date TEXT NOT NULL,                             -- 空间时区 YYYY-MM-DD
  external_refund_no TEXT,
  idempotency_key TEXT NOT NULL,
  import_batch_id TEXT REFERENCES import_batches(id),
  note TEXT,
  created_by_user_id TEXT NOT NULL REFERENCES users(id),
  created_at TEXT NOT NULL,
  UNIQUE (space_id, idempotency_key)
);

CREATE INDEX idx_payments_space_date ON payments(space_id, paid_date);
CREATE INDEX idx_payments_reconcile ON payments(space_id, reconcile_status);
CREATE INDEX idx_orders_payment ON orders(payment_id);
CREATE INDEX idx_order_items_space_order ON order_items(space_id, order_id);
CREATE INDEX idx_order_items_reporting ON order_items(space_id, accounting_type, category_id, reconcile_status);
CREATE INDEX idx_refunds_item ON refunds(order_item_id);
```

### 3.4 报销单与 R2 附件表

```sql
CREATE TABLE reimbursements (
  id TEXT PRIMARY KEY,
  space_id TEXT NOT NULL REFERENCES spaces(id) ON DELETE CASCADE,
  claimant_user_id TEXT NOT NULL REFERENCES users(id),
  title TEXT NOT NULL,
  status TEXT NOT NULL DEFAULT 'draft'
    CHECK (status IN ('draft', 'submitted', 'reimbursed', 'over_reimbursed', 'settled')),
  submitted_at TEXT,
  reimbursed_at TEXT,
  reimbursed_account_id TEXT REFERENCES accounts(id),    -- 报销打款入账资金账户（可选）
  over_reimbursed_base_cents INTEGER NOT NULL DEFAULT 0 CHECK (over_reimbursed_base_cents >= 0),
  settled_at TEXT,
  settlement_note TEXT,
  note TEXT,
  created_at TEXT NOT NULL,
  updated_at TEXT NOT NULL
);

CREATE TABLE reimbursement_items (
  id TEXT PRIMARY KEY,
  space_id TEXT NOT NULL REFERENCES spaces(id) ON DELETE CASCADE,
  reimbursement_id TEXT NOT NULL REFERENCES reimbursements(id) ON DELETE CASCADE,
  order_item_id TEXT NOT NULL REFERENCES order_items(id) ON DELETE RESTRICT,
  claimed_base_cents INTEGER NOT NULL CHECK (claimed_base_cents > 0),
  created_at TEXT NOT NULL,
  updated_at TEXT NOT NULL,
  UNIQUE (reimbursement_id, order_item_id)
);

CREATE TABLE files (
  id TEXT PRIMARY KEY,
  space_id TEXT NOT NULL REFERENCES spaces(id) ON DELETE CASCADE,
  uploaded_by_user_id TEXT NOT NULL REFERENCES users(id),
  r2_key TEXT NOT NULL UNIQUE,
  filename TEXT NOT NULL,
  mime_type TEXT NOT NULL,
  size_bytes INTEGER NOT NULL CHECK (size_bytes > 0),
  sha256 TEXT,
  status TEXT NOT NULL CHECK (status IN ('pending', 'active', 'deleted')),
  expires_at TEXT,                                       -- pending 状态超时回收时间
  created_at TEXT NOT NULL,
  confirmed_at TEXT,
  deleted_at TEXT
);

CREATE TABLE file_links (
  file_id TEXT NOT NULL REFERENCES files(id) ON DELETE CASCADE,
  space_id TEXT NOT NULL REFERENCES spaces(id) ON DELETE CASCADE,
  entity_type TEXT NOT NULL CHECK (entity_type IN ('payment', 'order', 'reimbursement', 'asset')),
  entity_id TEXT NOT NULL,
  created_at TEXT NOT NULL,
  PRIMARY KEY (file_id, entity_type, entity_id)
);

CREATE TABLE upload_tickets (
  id TEXT PRIMARY KEY,
  token_hash TEXT NOT NULL UNIQUE,
  space_id TEXT NOT NULL REFERENCES spaces(id) ON DELETE CASCADE,
  user_id TEXT NOT NULL REFERENCES users(id) ON DELETE CASCADE,
  entity_type TEXT NOT NULL CHECK (entity_type IN ('payment', 'order', 'reimbursement', 'asset')),
  entity_id TEXT NOT NULL,
  expires_at TEXT NOT NULL,
  used_at TEXT,
  created_at TEXT NOT NULL
);

CREATE INDEX idx_reimbursements_space_status ON reimbursements(space_id, status);
CREATE INDEX idx_reimb_items_order_item ON reimbursement_items(order_item_id);
CREATE INDEX idx_files_space_status ON files(space_id, status);
CREATE INDEX idx_file_links_entity ON file_links(space_id, entity_type, entity_id);
```

### 3.5 固定资产与日用消耗品表

```sql
CREATE TABLE assets (
  id TEXT PRIMARY KEY,
  space_id TEXT NOT NULL REFERENCES spaces(id) ON DELETE CASCADE,
  order_item_id TEXT UNIQUE REFERENCES order_items(id) ON DELETE SET NULL, -- 允许 NULL 支持无订单补录旧物
  name TEXT NOT NULL,
  category_id TEXT NOT NULL REFERENCES categories(id),
  purchase_date TEXT NOT NULL,                           -- 空间时区 YYYY-MM-DD
  purchase_base_cents INTEGER NOT NULL CHECK (purchase_base_cents >= 0),
  warranty_expires_on TEXT,                              -- YYYY-MM-DD
  status TEXT NOT NULL DEFAULT 'in_use' CHECK (status IN ('in_use', 'idle', 'sold', 'retired')),
  disposed_on TEXT,
  disposal_proceeds_base_cents INTEGER CHECK (disposal_proceeds_base_cents IS NULL OR disposal_proceeds_base_cents >= 0),
  note TEXT,
  created_at TEXT NOT NULL,
  updated_at TEXT NOT NULL
);

CREATE TABLE consumables (
  id TEXT PRIMARY KEY,
  space_id TEXT NOT NULL REFERENCES spaces(id) ON DELETE CASCADE,
  name TEXT NOT NULL,
  category_id TEXT NOT NULL REFERENCES categories(id),
  unit TEXT NOT NULL DEFAULT '件',
  stock_qty INTEGER NOT NULL DEFAULT 0 CHECK (stock_qty >= 0),
  opened_at TEXT,                                        -- 当前在用单位开封日 YYYY-MM-DD
  finished_at TEXT,                                      -- 最近一次用完日 YYYY-MM-DD
  avg_cycle_days REAL,                                   -- 历史平均消耗周期（天）
  estimated_depletion_on TEXT,                           -- 预计用完日 YYYY-MM-DD
  note TEXT,
  created_at TEXT NOT NULL,
  updated_at TEXT NOT NULL
);

CREATE TABLE consumable_logs (
  id TEXT PRIMARY KEY,
  space_id TEXT NOT NULL REFERENCES spaces(id) ON DELETE CASCADE,
  consumable_id TEXT NOT NULL REFERENCES consumables(id) ON DELETE CASCADE,
  order_item_id TEXT REFERENCES order_items(id) ON DELETE SET NULL,
  event_type TEXT NOT NULL CHECK (event_type IN ('purchase', 'open', 'finish', 'adjust')),
  qty_delta INTEGER NOT NULL DEFAULT 0,
  event_date TEXT NOT NULL,                              -- 空间时区 YYYY-MM-DD
  note TEXT,
  created_at TEXT NOT NULL
);

CREATE INDEX idx_assets_space_status ON assets(space_id, status);
CREATE INDEX idx_consumables_space ON consumables(space_id, estimated_depletion_on);
CREATE INDEX idx_consumable_logs_consumable ON consumable_logs(consumable_id, event_date);
```

---

## 4. 关键状态机与核心计算口径

### 4.1 合并支付幂等勾稽与分摊重算

1. **Payment 幂等 Upsert**：
   - 若请求带 `external_payment_no`：在事务内先按 `(space_id, channel_account_id, external_payment_no)` 查询已有 **Payment**；命中时**原地复用 `payment.id`** 更新可补全字段，严禁删除重建导致 `orders.payment_id` 悬空。
   - 若无外部支付单号（如线下现金/小票）：必须提供显式 `idempotency_key`，或由模块按 `(space_id, funding_account_id, paid_date, amount_cents, merchant_name, client_nonce)` 生成确定性 `idempotency_key` 落库，彻底消除 SQLite `NULL != NULL` 导致的重复记账。
2. **默认 Order Item 与全兄弟订单分摊重算**：
   - 任意 **Order** 写入时，若调用方未传明细列表，自动生成 1 条默认 `order_item`（金额等于订单小计，分类与会计类型取订单入参）。
   - 每次增改同一 `payment_id` 下的 **Order** 或 **Order Item** 时，在事务内拉取该 `payment_id` 关联的全部 `orders` 与 `order_items`：
     - 按各明细 `gross_amount_cents` 比例分配订单级优惠/运费及平台级跨店优惠/手续费；使用**最大余数法（Largest Remainder Method）**分配余数，确保整数分总和严格守恒。
     - 若部分兄弟订单尚未提供商品明细，允许按订单总额做临时估算并置 `is_estimated = 1`。
   - **一致性核对**：计算 `allocated_sum = SUM(order_items.allocated_amount_cents)` 与 `payment.amount_cents` 比较：
     - 若 `allocated_sum != payment.amount_cents` 或存在 `is_estimated = 1`，允许入库，但自动将对应 `payment`、`orders` 与 `order_items` 标记为 `reconcile_status = 'needs_review'` 并记录差异原因。
     - 若差额为 0 且无估算明细（且非导入草稿），自动恢复为 `reconcile_status = 'reconciled'`。

### 4.2 多币种折算与空间时区规则

- **同币种**：`currency == space.base_currency` 时，`base_amount_cents = amount_cents`，`fx_source = 'same_currency'`。
- **外币**：优先使用调用方提供的实际入账/扣款本位币整数分（`fx_source = 'actual_settlement'`）；若未提供，支持传入 `fx_rate` 按 `Math.round(amount_cents * rate)` 折算并标注 `fx_source = 'manual_rate'`；两者均缺失则拒绝入库并返回明确错误码。
- **日期回填**：当调用方省略业务日期时，使用注入的 `ClockPort` 获取当前 UTC 时间戳，并按 `space.timezone`（默认 `Asia/Shanghai`）格式化为 `YYYY-MM-DD`。

### 4.3 个人净支出与统计口径

对任意有效（非 `draft_import`）的 `order_item`：

```text
item_post_refund_base_cents =
  order_item.allocated_base_amount_cents - SUM(refunds.base_amount_cents)

item_net_expense_base_cents =
  item_post_refund_base_cents - SUM(applicable_reimbursement_items.claimed_base_cents)
```

- **报销扣减口径开关（统计查询入参）**：
  - `submitted_and_reimbursed`（默认）：扣减状态为 `submitted`、`reimbursed`、`over_reimbursed`、`settled` 的报销单对应实效金额（超额冲抵后按退款后净额封顶，避免净支出被扣成负数）。
  - `reimbursed_only`：仅扣减状态为 `reimbursed`、`over_reimbursed`、`settled` 的已打款金额。
- **日常月度收支过滤口径**：
  - `transfers`（内部流转）永久不计入收支。
  - `accounting_type = 'asset_purchase'` 的购入金额与 **Fixed Asset** 的二手处置回款均**不计入**日常月度收支（单独在资产视图统计）。
  - `accounting_type = 'consumable_purchase'` 在购入时即计入日常支出，后续开封与用完日志**不二次计费**。

### 4.4 垫付报销状态机与超额冲抵

```mermaid
stateDiagram-v2
    [*] --> draft: 创建报销单 / 挂载 order_items
    draft --> submitted: 提交报销
    submitted --> draft: 退回修改
    submitted --> reimbursed: 确认打款入账
    reimbursed --> over_reimbursed: 关联 order_item 发生退款导致累计报销 > 退款后净额
    over_reimbursed --> settled: 退回差额或下期报销冲抵并登记说明
```

- **拆分不变量**：新建或编辑 `reimbursement_items` 时，事务内校验该 `order_item` 在所有未删除报销单中的 `SUM(claimed_base_cents) <= item_post_refund_base_cents`。
- **退款自动联动**：当 `record_refund` 为某 `order_item` 写入退款后，事务内检查关联报销单：
  - 若处于 `draft` / `submitted` 且总申报额超过新净额：自动标记涉及订单/报销需核对，要求调整申报额后再打款。
  - 若已处于 `reimbursed`（或已是 `over_reimbursed`）且累计已打款额超过新净额：计算超额差值 `over_reimbursed_base_cents`，自动流转状态至 `over_reimbursed`，并将关联明细推入待核对队列提醒人工冲抵，待确认退回或下期冲抵后流转至 `settled`。

### 4.5 固定资产与消耗品计算公式

- **固定资产日均持有成本**：
  - 截止日 `end_date`：`status IN ('sold', 'retired')` 时取 `disposed_on`；`status IN ('in_use', 'idle')` 时取当前空间时区日期。
  - 持有天数 `holding_days = max(1, days_between(purchase_date, end_date) + 1)`。
  - 净持有成本 `net_cost_base_cents = max(0, purchase_base_cents - COALESCE(disposal_proceeds_base_cents, 0))`。
  - 日均持有成本 `daily_holding_cost_cents = net_cost_base_cents / holding_days`（展示层按元保留两位小数，计算基于整数分）。
- **日用消耗品周期与预计用完日**：
  - `purchase` 日志增加 `stock_qty`；`open` 日志扣减 `stock_qty`（须 `>= 1`）并刷新 `opened_at`；`finish` 日志记录 `finished_at` 并与最近一次未闭合 `open` 配对产生一条消耗时长样本（`>= 1` 天）。
  - `avg_cycle_days` 取历史有效 `open → finish` 配对样本的平均值（至少 1 个完整周期后生效）。
  - 若当前存在已开封未用完单位且 `avg_cycle_days` 存在：`estimated_depletion_on = opened_at + round(avg_cycle_days)`；剩余库存总覆盖预计耗尽日 = `estimated_depletion_on + round(stock_qty * avg_cycle_days)`。

### 4.6 历史导入批次状态机

- **状态流转**：`draft → committed` 或 `draft → rolled_back`。
- **整批原子回滚**：在单事务内先校验该 `import_batch_id` 关联的 `order_items` 是否已被活跃报销单或已处置资产引用（若有则给出明确冲突清单拒绝静默删除，或由用户先解除关联），确认无冲突后按依赖倒序删除 `refunds` → `order_items` → `orders` → `payments` → `transfers`，并将 `import_batches.status` 置为 `rolled_back`。

---

## 5. 深模块边界与核心测试 Seam 提案

遵循 `codebase-design` 词汇（**Module** / **Interface** / **Seam** / **Adapter** / **Depth**），将系统收敛为 6 个高内聚深模块与 2 个薄传输入口，杜绝按数据库表机械拆分薄 CRUD 封装。

### 5.1 深模块划分

| Module | 核心职责（隐藏的复杂度） | Interface 概览 | 依赖分类 |
| --- | --- | --- | --- |
| **Auth & Tenancy Module** | 首启初始化、邀请码校验、第三方 OAuth 回调、OAuth 2.1 PKCE/DCR/Refresh 轮换与复用检测、PAT 哈希鉴权、Space-first 实时成员权限解析 | `resolvePrincipal`, `assertSpaceAccess`, `bootstrapAdmin`, `createInvite`, `handleOAuth*`, `managePat`, `manageSpace` | D1 (Local-substitutable) + `ExternalOAuthPort` (True external) + `ClockPort` |
| **Ledger Core Module** | 两层账户与默认中文二级分类初始化、合并支付原地复用 upsert、无单号 `idempotency_key` 防重、跨兄弟订单最大余数分摊重算、多币种与空间时区折算、`reconcile_status` 自动打标、明细退款、多维查询与本位币汇总 | `manageDictionaries`, `recordPurchase`, `recordRefund`, `recordTransfer`, `queryLedger`, `getSpendingSummary`, `resolveReviewItem` | D1 (Local-substitutable) + `ClockPort` |
| **Reimbursement Module** | 报销单拆分金额不变量校验、状态机流转、与 `Ledger Core` 退款事件的超额冲抵联动、报销扣减口径计算 | `createOrUpdateReimbursement`, `transitionReimbursement`, `reconcileRefundImpact`, `listReimbursements` | D1 (Local-substitutable) + `ClockPort` |
| **Asset & Consumable Module** | 固定资产关联/旧物建档、保修与日均持有成本计算、二手处置隔离；消耗品库存变更、`open → finish` 周期统计与预计用完日推算 | `manageAsset`, `listAssetsWithMetrics`, `manageConsumable`, `logConsumableEvent` | D1 (Local-substitutable) + `ClockPort` |
| **Attachment Module** | 单文件大小/MIME 校验、空间总配额统计、短时单次 `upload_tickets` 颁发与核销、R2 Presigned PUT/GET 签发、上传确认与过期 `pending` 清理 | `createUploadTicket`, `requestPresignedUpload`, `confirmUpload`, `requestPresignedDownload`, `listAttachments` | D1 (Local-substitutable) + `ObjectStoragePort` (True external) + `ClockPort` |
| **Import & Export Module** | 批量账单草稿写入与重复跳过、待核对统计、整批原子依赖检查与回滚、空间全量 JSON+CSV 流式组装导出 | `importBatchDraft`, `commitImportBatch`, `rollbackImportBatch`, `exportSpaceData` | D1 (Local-substitutable) + `ClockPort` |
| **Transport Surfaces（薄入口）** | Hono HTTP 路由（Web API + OAuth 端点 + Static Assets）与无状态 Streamable HTTP MCP JSON-RPC 适配层 | `createApp(deps)` → `fetch(Request): Promise<Response>` | 组合上述 6 个 Module |

### 5.2 核心测试 Seam 提案（待确认后进入 `to-spec`）

> 原则：优先在**最高单一 Seam** 上测试可观察行为（*The interface is the test surface*）；仅为存在「生产 + 测试」两个真实 **Adapter** 的外部依赖设立 Port，不为本地可替代的 D1/SQLite 制造假 Repository Seam。

1. **主外部测试 Seam（1 个）**：Worker HTTP / MCP 统一入口 `createApp(deps).fetch(request)`。
   - **底座（Local-substitutable）**：测试直接使用真实本地 SQLite/D1（开启 `PRAGMA foreign_keys = ON` 并执行仓库真实迁移 SQL），验证真实外键、部分唯一索引（合并支付原地复用）、`idempotency_key` 防重与事务原子性。
   - **覆盖范围**：一条 HTTP / JSON-RPC 测试即可贯穿鉴权 → `space_members` 实时隔离 → 深模块业务不变量 → 持久化结果 → 响应契约。
2. **仅设 3 个真实外部 Port / Adapter**：
   - **`ObjectStoragePort`**：生产 **Adapter** 为 R2 SigV4 Presigner + R2 Bucket API；测试 **Adapter** 为内存对象存储 + 确定性伪 Presigned URL 签发器，验证上传确认、大小/MIME 拒绝、空间配额耗尽与跨空间下载隔离。
   - **`ExternalOAuthPort`**：生产 **Adapter** 为 GitHub / Google OAuth HTTP 客户端；测试 **Adapter** 为可控内存 Fake IdP，模拟首次注册、邀请码绑定与既有用户登录。
   - **`ClockPort`**：生产 **Adapter** 为系统时钟；测试 **Adapter** 为可推进虚拟时钟，确定性测试空间时区跨日边界、OAuth Code / JWT / Upload Ticket 过期、资产持有天数及消耗品预计耗尽日。
3. **明确不设立的 Seam**：不抽 DAO / Repository 接口、不 Mock SQL 查询结果，遵循「替换而非叠加（Replace, don't layer）」。

---

## 6. 高内聚 MCP 深工具清单（14 个）

所有工具通过无状态 Streamable HTTP MCP 暴露，均接受可选参数 `space_id`（缺省自动解析当前用户默认 **Space**），返回结构化 JSON 与简洁人类可读摘要：

| # | 工具名 | 业务意图与核心输入 | 核心输出与副作用 |
| --- | --- | --- | --- |
| 1 | `list_spaces` | 查询当前用户所属全部 **Space** | 返回空间列表（id、类型、名称、角色、本位币、时区、是否默认） |
| 2 | `set_default_space` | 切换当前用户默认操作空间（`space_id`） | 校验成员资格后更新默认空间并返回确认 |
| 3 | `manage_ledger_dictionaries` | 查询/创建/归档两层账户（渠道/资金账户、可选余额快照）与二级分类 | 返回最新账户/分类字典，供记账前解析 ID |
| 4 | `record_purchase` | 单笔或合并支付一步入账（渠道/资金账户、外部单号或幂等键、币种/实付、订单与明细、可选关联资产/消耗品、可选请求上传链接） | 事务内幂等 upsert Payment、重算分摊、自动标 `needs_review`、按需建档资产/消耗品并返回结果及可选单次上传链接 |
| 5 | `record_refund` | 按 `order_item_id` 记录全额或部分退款（金额、币种、日期、幂等键） | 扣减明细净额并自动检测关联报销单是否进入 `over_reimbursed` |
| 6 | `record_transfer` | 记录同空间内两资金账户间内部流转（转账/还款/充值提现） | 幂等写入 `transfers`，不计入收支汇总 |
| 7 | `query_ledger` | 多维检索流水/订单/明细与待核对队列（时间、分类、账户、付款人、会计类型、`reconcile_status`、关键词） | 返回分页结构化流水及明细拆解 |
| 8 | `get_spending_summary` | 按空间本位币汇总收支报表（区间、分组维度、报销扣减口径开关） | 返回排除内部流转与固定资产后的净支出汇总 |
| 9 | `resolve_review_item` | 修正待核对条目（补齐/调整明细、重算分摊、改分类或归属、确认通过） | 更新记录并在差额归零后将 `reconcile_status` 置为 `reconciled` |
| 10 | `manage_reimbursement` | 创建/更新报销单、增改 `order_items` 拆分金额、推进状态机或查询报销清单 | 强校验申报额不超明细净额；支持 `draft/submitted/reimbursed/settled` 流转 |
| 11 | `manage_asset` | 固定资产建档（关联订单明细或旧物补录）、状态流转（闲置/出售/报废）与指标查询 | 返回资产列表及实时计算的保修状态与日均持有成本 |
| 12 | `manage_consumable` | 消耗品建档、补货/开封/用完/盘点日志记录及库存周期查询 | 更新 `stock_qty`、`avg_cycle_days` 与 `estimated_depletion_on` |
| 13 | `request_attachment_upload` | 为指定实体（payment/order/reimbursement/asset）申请附件上传或列出已有附件 | 远程 MCP 返回短时单次 Web 上传链接（不收二进制）；同时返回实体附件元数据列表 |
| 14 | `manage_import_batch` | 查询历史 CSV 导入批次状态、确认提交草稿或按 `batch_id` 一键原子回滚 | 返回批次数目统计、冲突提示或原子回滚确认 |

---

## 7. 极简 Web 看板与附件直传时序

### 7.1 极简 Web 看板 5 个页面

前端构建为纯静态资源由 Workers Static Assets 托管，仅聚焦 5 个轻量页面：

1. **收支总览与筛选**：月度/自定义区间本位币收支卡片、二级分类分布、报销扣减口径切换（`已提交+已打款` / `仅已打款`）、按付款人/账户/分类/会计类型筛选与明细展开。
2. **待核对队列**：统一收口 `reconcile_status = 'needs_review'` 的分摊差额、估算明细、超额报销冲抵提醒与导入草稿；支持行内补齐明细、重算分摊并一键确认。
3. **报销单管理与发票直传**：按状态分栏查看报销单、勾选 `order_items` 设置部分报销拆分额、推进状态机、通过浏览器直传 R2 Presigned URL 绑定小票/发票原图并在线预览/下载。
4. **资产与消耗品清单**：固定资产保修状态、持有天数与日均成本榜单、快捷录入二手出售/报废；消耗品库存、快捷点击「开封/用完」与预计耗尽提醒。
5. **空间与系统设置**：个人/家庭空间切换与创建、成员与角色管理、邀请码生成与吊销、两层账户与二级分类维护、PAT 创建与吊销、一键导出当前空间全量 JSON+CSV。

### 7.2 附件 R2 Presigned 直传与直下时序

```mermaid
sequenceDiagram
    actor User as 用户 / 本地 Agent / iOS 快捷指令
    participant MCP as 远程 MCP 客户端
    participant Worker as Cloudflare Worker (Hono)
    participant D1 as Cloudflare D1
    participant R2 as Cloudflare R2

    Note over User,R2: 路径 A：远程 MCP 触发短时单次 Web 上传
    MCP->>Worker: request_attachment_upload(entity_type, entity_id)
    Worker->>D1: 校验 space_members & 写入 upload_tickets (短时单次)
    Worker-->>MCP: 返回一次性 Web 上传链接 (/upload?ticket=...)
    User->>Worker: 打开上传页，选择文件请求 Presigned URL
    Worker->>D1: 校验 ticket、MIME/单文件大小/空间总配额，写入 files(pending)
    Worker-->>User: 返回短时 R2 Presigned PUT URL + file_id
    User->>R2: 直接 HTTP PUT 上传原图（不经 Worker）
    R2-->>User: 200 OK
    User->>Worker: POST /api/files/{file_id}/confirm
    Worker->>R2: HEAD 校验对象存在与实际字节数
    Worker->>D1: files 置 active + 写入 file_links + 核销 ticket
    Worker-->>User: 上传完成

    Note over User,R2: 路径 B：本地 Agent / iOS 快捷指令通过 PAT 直传
    User->>Worker: POST /api/files/presign (Bearer PAT + 元数据)
    Worker->>D1: 校验 PAT & space_members & 配额，写入 files(pending)
    Worker-->>User: 返回短时 R2 Presigned PUT URL + file_id
    User->>R2: 直接 HTTP PUT 上传原图
    User->>Worker: POST /api/files/{file_id}/confirm (Bearer PAT)
    Worker->>D1: 校验对象后置 active 并关联实体

    Note over User,R2: 下载/预览（Web / PAT 统一路径）
    User->>Worker: GET /api/files/{file_id}/download-url
    Worker->>D1: 校验当前用户对 file.space_id 的成员资格
    Worker-->>User: 返回短时 R2 Presigned GET URL
    User->>R2: 直接 HTTP GET 下载原图
```

---

## 8. 4 阶段垂直切片路线图与 Ticket 草案

领域模型与 D1 Schema 一次设计完整，研发按 4 个垂直切片阶段交付。以下 **12 个 Tracer-Bullet Ticket 草案**遵循 `to-tickets` 垂直切片规范（每个 Ticket 切穿 Schema、深模块逻辑、接口/MCP、必要 Web 页与 Seam 端到端测试），供 Maintainer 确认粒度与依赖边后通过 `to-spec` / `to-tickets` 正式发布为 GitHub Issues。

### Phase 1：认证多空间底座 + 字典 + 日常记账 + 核心 MCP + 极简看板基础

1. **T1：工程脚手架、全量 D1 迁移基线与测试 Seam 底座**
   - **Blocked by**：None（可立即启动）
   - **交付行为**：搭建 Cloudflare Workers + Hono + TypeScript 工程与静态前端骨架；落地完整 D1 SQLite 初始迁移 SQL、`wrangler.example.jsonc` / `.dev.vars.example` 脱敏模板、基础健康检查，以及基于真实本地 SQLite/D1 + `ObjectStoragePort` / `ExternalOAuthPort` / `ClockPort` 的端到端测试 Seam 套件。
2. **T2：管理员首启初始化、邀请码注册、第三方 OAuth 登录与 Space-first 多空间底座**
   - **Blocked by**：T1
   - **交付行为**：打通首启管理员初始化、邀请码生成与受限注册、GitHub/Google OAuth 登录与 D1 Web Session、自动创建 **Personal Space**、按需创建/加入 **Household Space**，以及全请求 `space_members` 实时隔离校验与 Web 设置页空间/成员管理。
3. **T3：OAuth 2.1（PKCE S256 + D1 DCR）、个人 PAT 与无状态 Streamable HTTP MCP 网关**
   - **Blocked by**：T2
   - **交付行为**：实现 `/.well-known/*` 发现端点、D1 持久化 DCR（含限流与上限）、PKCE 授权码与 Refresh Token 轮换/复用检测吊销、无状态签名 JWT Access Token、Web PAT 创建/吊销管理，以及无状态 Streamable HTTP MCP 端点与 `list_spaces` / `set_default_space` 工具。
4. **T4：两层账户字典、自定义二级分类与内部资金流转**
   - **Blocked by**：T2, T3
   - **交付行为**：新建空间自动初始化默认中文二级分类；支持维护 **Payment Channel** 与 **Funding Account**（含信用卡账单/还款日与可选余额快照）；实现 `transfers` 内部流转（含幂等键且排除出收支）、`manage_ledger_dictionaries` / `record_transfer` MCP 工具与 Web 设置页字典管理。
5. **T5：日常记账、合并支付幂等勾稽、分摊重算与明细级退款**
   - **Blocked by**：T4
   - **交付行为**：实现 `record_purchase` 与 `record_refund` 完整链路：合并支付命中外部单号原地复用 `payment.id`、无单号强制 `idempotency_key` 防重、缺省自动生成 1 条 `order_item`、事务内跨兄弟订单最大余数分摊重算、多币种折算与空间时区日期回填、差额或估算自动标记 `needs_review` 及明细级退款。
6. **T6：多维流水查询、本位币收支汇总与 Web 收支总览页**
   - **Blocked by**：T5
   - **交付行为**：实现 `query_ledger` 与 `get_spending_summary` MCP 工具（按 `order_items` 净额与空间本位币汇总，支持报销扣减口径开关框架）及 Web 看板「收支总览与筛选」页面，形成 Phase 1 端到端闭环。

### Phase 2：垫付报销状态机 + R2 附件直传 + 待核对队列

7. **T7：垫付报销拆分、状态机与退款触发超额冲抵联动**
   - **Blocked by**：T5
   - **交付行为**：实现 `reimbursements` / `reimbursement_items` 拆分金额不超明细净额校验、`draft → submitted → reimbursed → over_reimbursed → settled` 状态机、退款自动检测超额报销并推入待核对、`manage_reimbursement` MCP 工具，以及 `get_spending_summary` 中两种报销扣减口径实装。
8. **T8：R2 Presigned 附件直传直下、配额鉴权与远程 MCP 单次上传链路**
   - **Blocked by**：T3, T7
   - **交付行为**：实现 `files` / `file_links` / `upload_tickets` 的空间级鉴权、MIME/单文件大小/空间总配额控制、PAT 保护的 Presigned Upload/Download API、`request_attachment_upload` MCP 工具返回短时单次 Web 上传页、Web「报销单管理与发票直传」页面及超期未确认 `pending` 记录清理。
9. **T9：待核对队列闭环（MCP 修正工具 + Web 审核页）**
   - **Blocked by**：T6, T7, T8
   - **交付行为**：实现 `resolve_review_item` MCP 工具与 Web「待核对队列」页面，支持集中审核与修正合并支付分摊差异、估算明细补齐与超额报销冲抵提醒。

### Phase 3：固定资产与日用消耗品

10. **T10：固定资产建档、保修追踪、日均持有成本与二手处置**
    - **Blocked by**：T6, T8
    - **交付行为**：实现 `assets` 关联 `asset_purchase` 明细与无订单旧物补录、状态流转（`in_use / idle / sold / retired`）、日均持有成本计算（确保购入与处置回款不污染日常收支）、`manage_asset` MCP 工具与 Web 固定资产清单页。
11. **T11：日用消耗品库存、开封/用完日志与耗尽周期推算**
    - **Blocked by**：T6
    - **交付行为**：实现 `consumables` + `consumable_logs` 购入即计日常支出且开封/用完不二次计费、库存变更、平均消耗周期与预计用完日推算、`manage_consumable` MCP 工具与 Web 消耗品清单页。

### Phase 4：历史导入、全量导出与定期备份模板

12. **T12：历史账单本地 CSV 清洗导入 CLI、批次审核/原子回滚、全量导出与 D1 备份模板**
    - **Blocked by**：T9, T10, T11
    - **交付行为**：交付本地 CSV 清洗导入 CLI（微信/支付宝/淘宝/银行账单解析并经 PAT 批量写入 `import_batches` 草稿态）、`manage_import_batch` MCP 工具与 Web 批次确认/整批一键原子回滚、Web 设置页一键导出空间全量 JSON+CSV，以及脱敏的 D1 定期 SQL 备份脚本与定时工作流模板。
