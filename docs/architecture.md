# Ledger 技术架构蓝图

本文档沉淀 `nil-err/ledger` 经多轮需求访谈与架构评审后的完整技术蓝图，涵盖系统架构、认证与浏览器安全边界、D1 原子并发契约、完整 `STRICT` SQLite Schema、核心状态机与计算口径、深模块边界与测试 Seam、14 个 MCP 深工具契约、极简 Web 看板职责及 4 阶段 16 个垂直切片交付路线图。

> 阅读前置：领域术语以仓库根目录 [GLOSSARY.md](../GLOSSARY.md) 为唯一权威词汇表；不可逆架构取舍详见 [docs/adr/](adr/)。

---

## 1. 系统定位、技术栈与非目标

### 1.1 定位与技术栈

- **核心定位**：面向个人与小范围多用户/多家庭的收支台账、垫付报销（含发票附件）、固定资产与日用消耗品管理系统。主交互面向 AI Agent（无状态 **Streamable HTTP MCP**），辅以极简 Web 看板用于查看筛选、待核对审核、报销与发票直传及系统设置。
- **运行与存储底座**：
  - Compute & Routing：Cloudflare Workers + TypeScript + Hono
  - Relational Store：Cloudflare D1（SQLite `STRICT` 表，开启 `PRAGMA foreign_keys = ON`）
  - Object Storage：Cloudflare R2（附件对象，短时 Presigned URL 直传直下）
  - Rate Limiting：Cloudflare Workers Rate Limiting binding（边缘近似滤流，配合 D1 全局容量门禁）
  - Web Console：Workers Static Assets 托管极简前端
- **金额、币种与时间铁律**：
  - 全系统金额统一使用整数次级单位（`*_cents`，SQLite `STRICT` `INTEGER` 且受限于 JS 安全整数范围 `[-9007199254740991, 9007199254740991]`），跨币种折算与分摊一律采用 `BigInt` 整数比率，严禁浮点数金额计算。
  - 每个 **Space** 配置独立 **Base Currency**（默认 `CNY`；产生首笔账务记录时自动冻结 `base_currency_locked = 1`）与默认 IANA 时区（默认 `Asia/Shanghai`，写入前按 `Intl.DateTimeFormat` 校验合法性）。
  - **日期与时间戳命名统一**：
    - 业务本地日期统一命名为 `*_on`（如 `paid_on`、`ordered_on`、`refunded_on`、`transferred_on`、`purchased_on`、`opened_on`、`finished_on`、`occurred_on`），格式为 `YYYY-MM-DD`，省略时按空间当前 IANA 时区回填，严禁使用 UTC 日期直接回填。**空间修改默认时区仅影响后续新记账与相对“今日”的计算，绝不追溯改写历史 `*_on` 本地日期。**
    - 审计时间戳统一命名为 `*_at`，存储固定毫秒精度的 UTC ISO-8601 字符串且必须以 `Z` 结尾（`YYYY-MM-DDTHH:MM:SS.sssZ`）。

### 1.2 显式 Non-Goals（一期明确不做）

- 彻底放弃 Notion 同步层，不维护任何外部笔记双向同步。
- 不开放公网自助注册，不自建邮箱发信（SMTP）与密码找回流程。
- 不使用 Cloudflare KV 存储 OAuth 授权码、Refresh Token、吊销状态或 DCR 客户端（规避免费版 1,000 写/天上限与最终一致性）。
- 不在 **Household Space** 内叠加记录级 `private/shared` 可见性字段；一期不做 `viewer` 只读角色，也不做行级“仅允许修改自己记录”锁。
- 一期不做成员间 AA 欠款清算（Splitwise），仅保留 `payer_user_id` 与 `claimant_user_id` 支持按人筛选与汇总。
- 不做强复式记账与账户余额实时强制对平（保留两层账户字典与可选余额校准快照）。
- 不在 Cloudflare Worker 内代理大文件传输或执行图片压缩。

---

## 2. 系统架构、认证与浏览器安全边界

### 2.1 整体架构

```mermaid
flowchart TB
    subgraph Clients["客户端入口"]
        MCPClient["远程 AI Agent<br/>(Streamable HTTP MCP + OAuth 2.1)"]
        LocalClient["本地 CLI / iOS 快捷指令 / 导入脚本<br/>(Bearer PAT)"]
        Browser["极简 Web 看板<br/>(Static Assets + Same-Origin Session)"]
    end

    subgraph Edge["Cloudflare Worker (Hono)"]
        EdgeGuard["Origin / CSRF / Rate Limit / Auth Guard<br/>(JWT / PAT / Session + Live space_members)"]
        MCPSurface["MCP Transport Surface<br/>(Stateless Streamable HTTP, 14 Deep Tools)"]
        APISurface["HTTP / Web API Surface<br/>(REST + OAuth 2.1 + Presign Endpoints)"]

        subgraph Core["Deep Domain Modules (单命令聚合提交)"]
            MAuth["Auth & Tenancy Module"]
            MLedger["Ledger Core Module"]
            MReimb["Reimbursement Module"]
            MAsset["Asset & Consumable Module"]
            MAttach["Attachment Module"]
            MImport["Import & Export Module"]
        end
    end

    subgraph Storage["持久化与外部依赖"]
        D1[("Cloudflare D1 (SQLite STRICT)<br/>复合外键业务表 + OAuth/PAT/Session/GC 队列")]
        R2[("Cloudflare R2<br/>小票/发票原图")]
        IdP["第三方 OAuth IdP<br/>(GitHub / Google，按环境开关)"]
    end

    MCPClient --> EdgeGuard
    LocalClient --> EdgeGuard
    Browser --> EdgeGuard
    Browser -. "短时 Presigned PUT/GET" .-> R2
    LocalClient -. "短时 Presigned PUT/GET" .-> R2

    EdgeGuard --> MCPSurface
    EdgeGuard --> APISurface
    MCPSurface --> Core
    APISurface --> Core

    Core --> D1
    MAttach --> R2
    MAuth --> IdP
```

### 2.2 准入、MCP OAuth 2.1（RFC 8707 / 9728）与 DCR 防滥用

1. **首启初始化与邀请码准入**：
   - 首启初始化使用单例表 `system_state(singleton = 1)` 作为 D1 原子锁：首位管理员凭部署期一次性 `BOOTSTRAP_SECRET` 完成初始化时，在同一 `db.batch()` 中写入 `system_state(1)`、首位管理员 **User**、其 **Personal Space** 与 **Membership**；任何并发或二次初始化均因主键冲突整批回滚。
   - 后续用户须持未过期、未吊销、未用尽的 `invite_codes` 经第三方 OAuth（GitHub / Google，按环境变量开关）完成注册；邀请码消耗在单次原子提交中以 `invite_code_redemptions` + `_batch_guard` 校验 `used_count <= max_uses` 防止并发超发。
2. **MCP OAuth 2.1 + PKCE (S256) + RFC 8707 资源绑定**：
   - 固定规范 MCP 资源 URI：`MCP_RESOURCE_URI = "${PUBLIC_ORIGIN}/mcp"`（不含尾部斜杠与查询串）。
   - `/.well-known/oauth-protected-resource` 按 RFC 9728 返回 `resource`、`authorization_servers`、`scopes_supported`（`ledger:read`、`ledger:write`）、`bearer_methods_supported: ["header"]`。
   - `/.well-known/oauth-authorization-server` 返回授权服务器元数据，声明 `code_challenge_methods_supported: ["S256"]` 与受支持的端点。
   - `/mcp` 未携带有效凭据时返回 `401 Unauthorized` 且带 `WWW-Authenticate: Bearer resource_metadata="${PUBLIC_ORIGIN}/.well-known/oauth-protected-resource", error="invalid_token"`；scope 不足时返回 `403 Forbidden` 且带 `WWW-Authenticate: Bearer error="insufficient_scope", scope="..."`。
   - `/oauth/authorize` 强制 `code_challenge_method=S256`、`resource == MCP_RESOURCE_URI`、精确匹配已注册 `redirect_uri`；授权码、Refresh 家族与 Refresh Token 全部落 D1 并绑定 `resource`。
   - 无状态签名 JWT Access Token（有效期 15 分钟）强制包含并校验：`iss`（精确授权源）、`aud`（必须严格等于 `MCP_RESOURCE_URI`）、`sub`（`user_id`）、`cid`（`client_id`）、`scope`、`iat`、`exp`、`jti`、`tv`（`users.token_version`）。**绝不携带 `space_id`**；每个 MCP 请求校验 JWT 与工具所需 `scope` 后，实时查 `space_members`。
3. **OAuth 授权码一次性消费与 Refresh 家族原子轮换（RFC 9700）**：
   - **授权码消费**：在 `/oauth/token` 校验 S256 `code_verifier` 后，在单次 `db.batch()` 内执行条件更新 `UPDATE oauth_auth_codes SET used_at = ?now, used_attempt_id = ?aid WHERE code_hash = ? AND client_id = ? AND redirect_uri = ? AND resource = ? AND expires_at > ?now AND used_at IS NULL`，紧跟 `_batch_guard` 断言 `used_attempt_id = ?aid`；任何重放或并发二次兑换均整批回滚并返回 `400 invalid_grant`（若检测到已用授权码被重放，同时吊销关联家族）。
   - **Refresh Token 家族轮换与复用检测**：引入 `oauth_refresh_families`（记录整条家族的 `revoked_at`）与 `oauth_refresh_tokens`（记录 `family_id`、`parent_token_id`、`replaced_by_token_id`、`rotated_at`）。
     - 正常刷新在同一 `db.batch()` 内原子执行：① 断言 `oauth_refresh_families.revoked_at IS NULL`；② 条件更新旧令牌 `SET rotated_at = ?now, replaced_by_token_id = ?new_id WHERE id = ?old_id AND rotated_at IS NULL AND revoked_at IS NULL AND expires_at > ?now`；③ `_batch_guard` 断言旧令牌已精确绑定到 `?new_id`；④ 插入唯一继任令牌。
     - 若检测到已轮换令牌被再次提交（含并发重试或令牌被盗重放），按 RFC 9700 立即执行原子整族吊销（更新 `oauth_refresh_families.revoked_at` 与该家族所有 `oauth_refresh_tokens.revoked_at`）并拒绝后续全部刷新，客户端需重新授权；已签发的短效 Access Token（15 分钟）随自然过期失效，且高敏管理接口不接受 OAuth JWT。
4. **DCR（`/oauth/register`）防滥用与容量恢复**：
   - **两层防护**：Cloudflare Workers Rate Limiting binding 作为边缘近似滤流（按 IP/子网突发现流）+ D1 原子全局容量门禁（默认动态客户端上限 `MAX_DYNAMIC_OAUTH_CLIENTS = 100`，通过 `_batch_guard` 断言当前 `registration_type = 'dynamic'` 数量未超上限）。
   - **注册体硬约束**：请求体 ≤ 8 KiB；`redirect_uris` 数量 1–5 个且必须为精确 URI（无通配符、无 fragment），仅允许 `https://` 或本机 loopback（`http://127.0.0.1` / `http://[::1]` / `http://localhost`）；仅允许公共客户端（`token_endpoint_auth_method = 'none'`，`grant_types` 须为 `["authorization_code", "refresh_token"]` 子集）。
   - **安全闲置回收**：后台/注册前惰性回收仅删除 `registration_type = 'dynamic'`、超过 30 天无使用（`COALESCE(last_used_at, created_at) < now - 30d`）且 **不存在任何未过期授权码与未吊销未过期刷新令牌** 的客户端（`oauth_auth_codes` / `oauth_refresh_tokens` 对 `oauth_clients` 使用 `ON DELETE RESTRICT`，绝不级联撤掉仍有效凭证）。
   - **容量耗尽恢复路径**：管理员可通过受保护管理接口（Web Session）查看并手工清理闲置动态客户端、临时关闭公网 DCR 开关，或直接创建 `registration_type = 'preregistered'` 客户端（不占动态上限、不参与自动回收），兼容预注册与目标 MCP 客户端发现模式。

### 2.3 凭证路径与作用域矩阵（敏感操作门禁）

| 凭证类型 | 签发/吊销机制 | 允许访问路径 | 明确禁止 / 门禁规则 |
| --- | --- | --- | --- |
| **OAuth 2.1 JWT** | 无状态签名 JWT（15m），绑定 `aud = MCP_RESOURCE_URI`、`scope`、`tv` | 仅 `/mcp`（按 `ledger:read` / `ledger:write` 放行工具） | 禁止访问 `/api/web/*`、`/api/files/*`、`/api/imports/*`、`/api/admin/*`；禁止管理 PAT、邀请码、成员与解散空间 |
| **PAT** | D1 存 SHA-256 哈希，Web 即时吊销（每次请求查 `revoked_at IS NULL`） | `/mcp`、`/api/files/presign`、`/api/files/:id/confirm`、`/api/files/:id/download-url`、`/api/imports/*`、`/api/export` | 受 PAT 自身 `scopes` 约束；禁止创建/吊销 PAT、变更空间 `owner`、生成邀请码、解散空间或管理员 DCR 运维 |
| **Web Session** | 第三方 OAuth 登录签发，D1 `web_sessions` 存哈希，立即吊销 | `/api/web/*`、`/oauth/authorize` 授权确认、`/upload` 票据上传确认、`/api/admin/*`（仅 `is_admin = 1`） | 写操作必须通过同源与 CSRF 校验；管理类操作（成员/角色/邀请码/解散空间）额外校验 `space_members.role = 'owner'` 与实时会话有效及 `users.token_version` |

### 2.4 浏览器与传输侧安全边界

- **MCP `Origin` 校验**：`/mcp` 端点遵循 MCP Streamable HTTP Transport 规范校验 `Origin` 请求头；允许无 `Origin` 的非浏览器原生客户端，若存在 `Origin` 且不在受信任白名单（`PUBLIC_ORIGIN` 及显式配置的受信任客户端源）内则直接返回 `403 Forbidden`。
- **Web Session CSRF 防护**：Session Cookie 设置 `HttpOnly; Secure; SameSite=Lax; Path=/`；所有非幂等/写方法（`POST`/`PUT`/`PATCH`/`DELETE`）的 `/api/web/*` 与 `/oauth/authorize` 表单提交强制双重校验：① `Origin`（或 `Sec-Fetch-Site: same-origin`）必须严格等于 `PUBLIC_ORIGIN`；② 请求头 `X-CSRF-Token` 必须匹配当前 `web_sessions.csrf_token_hash`。
- **外部 IdP 登录回调防重放**：发起 GitHub / Google 登录前在 D1 `oauth_login_states` 写入 10 分钟有效的随机 `state_hash`、PKCE `code_verifier` 及（Google OIDC）`nonce_hash`，并与短时 `HttpOnly; Secure; SameSite=Lax` 登录绑定 Cookie 绑定；回调时在单次原子提交中消耗 `state_hash` 并校验 OIDC `id_token` 的 `nonce`、`iss`、`aud` 与 `exp`。
- **CORS 策略**：`/api/web/*` 严格同源，不下发 `Access-Control-Allow-Credentials: true` 的跨源头；R2 Bucket CORS 仅放行精确 `PUBLIC_ORIGIN` 的 `PUT` 与 `GET`，`AllowedHeaders` 显式限定 `["Content-Type", "Content-Length", "If-None-Match"]`。

### 2.5 Space-first 实时权限与历史成员归属

1. 鉴权解析出当前 `user_id`；若请求显式传 `space_id` 则取入参，否则取 `users.default_space_id`。
2. 实时查询 `space_members(space_id, user_id)` 且要求 `spaces.status = 'active'`；无成员资格立即返回 `403 Forbidden`（严禁泄露其他空间记录是否存在）。
3. **成员角色字段写入校验**：写入或更新 `payments.payer_user_id`、`reimbursements.claimant_user_id` 等成员归属字段时，在同一原子写入中校验 `EXISTS (SELECT 1 FROM space_members WHERE space_id = ? AND user_id = ?)`；当成员后续退出或被移出空间时，其历史记录上的 `payer_user_id` / `claimant_user_id` 完整保留（引用 `users(id) ON DELETE RESTRICT`），不被破坏或匿名抹除。

---

## 3. 完整 D1 SQLite `STRICT` Schema 蓝图

> 说明：以下为 Phase 1–4 全领域目标 Schema，实际工程实施按第 8 节垂直切片以增量 SQL 迁移文件逐步落地。所有表采用 SQLite `STRICT` 模式、`PRAGMA foreign_keys = ON`，空间内全部父子关联使用复合外键 `(space_id, ref_id)` 在数据库层锁死空间隔离；正常财务历史表禁用 `ON DELETE CASCADE`（一律 `ON DELETE RESTRICT`），防止级联误删历史账目或遗留悬空附件。

### 3.1 原子卫语句、幂等记录、身份与多空间表

```sql
PRAGMA foreign_keys = ON;

-- 系统首启单例锁（原子防止并发重复初始化管理员）
CREATE TABLE system_state (
  singleton INTEGER PRIMARY KEY CHECK (singleton = 1),
  initialized_at TEXT NOT NULL CHECK (initialized_at LIKE '%Z')
) STRICT;

-- D1 db.batch() 原子条件断言哨兵表：ok = 0 触发 CHECK 失败并回滚整批
CREATE TABLE _batch_guard (
  id INTEGER PRIMARY KEY CHECK (id = 1),
  ok INTEGER NOT NULL CHECK (ok = 1)
) STRICT;

CREATE TABLE users (
  id TEXT PRIMARY KEY,
  display_name TEXT NOT NULL,
  is_admin INTEGER NOT NULL DEFAULT 0 CHECK (is_admin IN (0, 1)),
  default_space_id TEXT,                                 -- 指向 spaces(id)，首启/注册同批回填
  token_version INTEGER NOT NULL DEFAULT 1 CHECK (token_version >= 1),
  created_at TEXT NOT NULL CHECK (created_at LIKE '%Z'),
  updated_at TEXT NOT NULL CHECK (updated_at LIKE '%Z')
) STRICT;

CREATE TABLE user_identities (
  id TEXT PRIMARY KEY,
  user_id TEXT NOT NULL REFERENCES users(id) ON DELETE RESTRICT,
  provider TEXT NOT NULL CHECK (provider IN ('github', 'google')),
  provider_subject TEXT NOT NULL,
  created_at TEXT NOT NULL CHECK (created_at LIKE '%Z'),
  UNIQUE (provider, provider_subject)
) STRICT;

CREATE TABLE spaces (
  id TEXT PRIMARY KEY,
  kind TEXT NOT NULL CHECK (kind IN ('personal', 'household')),
  name TEXT NOT NULL,
  base_currency TEXT NOT NULL DEFAULT 'CNY' CHECK (length(base_currency) = 3),
  base_currency_locked INTEGER NOT NULL DEFAULT 0 CHECK (base_currency_locked IN (0, 1)),
  timezone TEXT NOT NULL DEFAULT 'Asia/Shanghai',
  storage_quota_bytes INTEGER NOT NULL DEFAULT 536870912 CHECK (storage_quota_bytes > 0 AND storage_quota_bytes <= 9007199254740991),
  status TEXT NOT NULL DEFAULT 'active' CHECK (status IN ('active', 'deleting')),
  deleting_requested_at TEXT CHECK (deleting_requested_at IS NULL OR deleting_requested_at LIKE '%Z'),
  created_by_user_id TEXT NOT NULL REFERENCES users(id) ON DELETE RESTRICT,
  created_at TEXT NOT NULL CHECK (created_at LIKE '%Z'),
  updated_at TEXT NOT NULL CHECK (updated_at LIKE '%Z')
) STRICT;

CREATE TABLE space_members (
  space_id TEXT NOT NULL REFERENCES spaces(id) ON DELETE RESTRICT,
  user_id TEXT NOT NULL REFERENCES users(id) ON DELETE RESTRICT,
  role TEXT NOT NULL CHECK (role IN ('owner', 'member')),
  joined_at TEXT NOT NULL CHECK (joined_at LIKE '%Z'),
  PRIMARY KEY (space_id, user_id)
) STRICT;

CREATE TABLE invite_codes (
  id TEXT PRIMARY KEY,
  code_hash TEXT NOT NULL UNIQUE,
  space_id TEXT REFERENCES spaces(id) ON DELETE RESTRICT,
  role TEXT NOT NULL DEFAULT 'member' CHECK (role IN ('owner', 'member')),
  max_uses INTEGER NOT NULL DEFAULT 1 CHECK (max_uses >= 1),
  used_count INTEGER NOT NULL DEFAULT 0 CHECK (used_count >= 0 AND used_count <= max_uses),
  expires_at TEXT NOT NULL CHECK (expires_at LIKE '%Z'),
  revoked_at TEXT CHECK (revoked_at IS NULL OR revoked_at LIKE '%Z'),
  created_by_user_id TEXT NOT NULL REFERENCES users(id) ON DELETE RESTRICT,
  created_at TEXT NOT NULL CHECK (created_at LIKE '%Z')
) STRICT;

CREATE TABLE invite_code_redemptions (
  invite_code_id TEXT NOT NULL REFERENCES invite_codes(id) ON DELETE RESTRICT,
  user_id TEXT NOT NULL REFERENCES users(id) ON DELETE RESTRICT,
  redeemed_at TEXT NOT NULL CHECK (redeemed_at LIKE '%Z'),
  PRIMARY KEY (invite_code_id, user_id)
) STRICT;

CREATE TABLE oauth_login_states (
  state_hash TEXT PRIMARY KEY,
  provider TEXT NOT NULL CHECK (provider IN ('github', 'google')),
  nonce_hash TEXT,                                       -- OIDC Google 登录必填
  pkce_verifier TEXT NOT NULL,
  cookie_binding_hash TEXT NOT NULL,
  invite_code_hash TEXT,
  return_to TEXT NOT NULL DEFAULT '/',
  expires_at TEXT NOT NULL CHECK (expires_at LIKE '%Z'),
  used_at TEXT CHECK (used_at IS NULL OR used_at LIKE '%Z'),
  used_attempt_id TEXT,
  created_at TEXT NOT NULL CHECK (created_at LIKE '%Z')
) STRICT;

CREATE TABLE web_sessions (
  id TEXT PRIMARY KEY,
  token_hash TEXT NOT NULL UNIQUE,
  csrf_token_hash TEXT NOT NULL,
  user_id TEXT NOT NULL REFERENCES users(id) ON DELETE RESTRICT,
  expires_at TEXT NOT NULL CHECK (expires_at LIKE '%Z'),
  revoked_at TEXT CHECK (revoked_at IS NULL OR revoked_at LIKE '%Z'),
  created_at TEXT NOT NULL CHECK (created_at LIKE '%Z')
) STRICT;

CREATE TABLE personal_access_tokens (
  id TEXT PRIMARY KEY,
  user_id TEXT NOT NULL REFERENCES users(id) ON DELETE RESTRICT,
  name TEXT NOT NULL,
  token_prefix TEXT NOT NULL,
  token_hash TEXT NOT NULL UNIQUE,
  scopes_json TEXT NOT NULL,
  expires_at TEXT CHECK (expires_at IS NULL OR expires_at LIKE '%Z'),
  last_used_at TEXT CHECK (last_used_at IS NULL OR last_used_at LIKE '%Z'),
  revoked_at TEXT CHECK (revoked_at IS NULL OR revoked_at LIKE '%Z'),
  created_at TEXT NOT NULL CHECK (created_at LIKE '%Z')
) STRICT;

CREATE TABLE oauth_clients (
  client_id TEXT PRIMARY KEY,
  client_name TEXT NOT NULL,
  registration_type TEXT NOT NULL DEFAULT 'dynamic' CHECK (registration_type IN ('dynamic', 'preregistered')),
  redirect_uris_json TEXT NOT NULL,
  grant_types_json TEXT NOT NULL,
  token_endpoint_auth_method TEXT NOT NULL DEFAULT 'none' CHECK (token_endpoint_auth_method = 'none'),
  created_by_ip_hash TEXT,
  created_at TEXT NOT NULL CHECK (created_at LIKE '%Z'),
  last_used_at TEXT CHECK (last_used_at IS NULL OR last_used_at LIKE '%Z')
) STRICT;

CREATE TABLE oauth_auth_codes (
  code_hash TEXT PRIMARY KEY,
  client_id TEXT NOT NULL REFERENCES oauth_clients(client_id) ON DELETE RESTRICT,
  user_id TEXT NOT NULL REFERENCES users(id) ON DELETE RESTRICT,
  redirect_uri TEXT NOT NULL,
  resource TEXT NOT NULL,                                -- RFC 8707 规范 MCP resource URI
  code_challenge TEXT NOT NULL,
  code_challenge_method TEXT NOT NULL CHECK (code_challenge_method = 'S256'),
  scope TEXT NOT NULL,
  expires_at TEXT NOT NULL CHECK (expires_at LIKE '%Z'),
  used_at TEXT CHECK (used_at IS NULL OR used_at LIKE '%Z'),
  used_attempt_id TEXT,
  created_at TEXT NOT NULL CHECK (created_at LIKE '%Z')
) STRICT;

CREATE TABLE oauth_refresh_families (
  family_id TEXT PRIMARY KEY,
  client_id TEXT NOT NULL REFERENCES oauth_clients(client_id) ON DELETE RESTRICT,
  user_id TEXT NOT NULL REFERENCES users(id) ON DELETE RESTRICT,
  resource TEXT NOT NULL,                                -- RFC 8707 绑定资源
  scope TEXT NOT NULL,
  revoked_at TEXT CHECK (revoked_at IS NULL OR revoked_at LIKE '%Z'),
  revoke_reason TEXT,
  created_at TEXT NOT NULL CHECK (created_at LIKE '%Z')
) STRICT;

CREATE TABLE oauth_refresh_tokens (
  id TEXT PRIMARY KEY,
  family_id TEXT NOT NULL REFERENCES oauth_refresh_families(family_id) ON DELETE RESTRICT,
  parent_token_id TEXT REFERENCES oauth_refresh_tokens(id) ON DELETE RESTRICT,
  replaced_by_token_id TEXT UNIQUE REFERENCES oauth_refresh_tokens(id) ON DELETE RESTRICT,
  token_hash TEXT NOT NULL UNIQUE,
  client_id TEXT NOT NULL REFERENCES oauth_clients(client_id) ON DELETE RESTRICT,
  user_id TEXT NOT NULL REFERENCES users(id) ON DELETE RESTRICT,
  resource TEXT NOT NULL,
  scope TEXT NOT NULL,
  expires_at TEXT NOT NULL CHECK (expires_at LIKE '%Z'),
  rotated_at TEXT CHECK (rotated_at IS NULL OR rotated_at LIKE '%Z'),
  revoked_at TEXT CHECK (revoked_at IS NULL OR revoked_at LIKE '%Z'),
  created_at TEXT NOT NULL CHECK (created_at LIKE '%Z')
) STRICT;

-- 命令级幂等记录表：同一批次与业务写入原子提交，彻底杜绝无单号重放重复建子订单
CREATE TABLE idempotency_records (
  space_id TEXT NOT NULL REFERENCES spaces(id) ON DELETE RESTRICT,
  scope TEXT NOT NULL CHECK (scope IN ('record_purchase', 'record_refund', 'record_transfer', 'log_consumable_event', 'import_batch_draft')),
  idempotency_key TEXT NOT NULL,
  request_hash TEXT NOT NULL,
  status TEXT NOT NULL DEFAULT 'completed' CHECK (status = 'completed'),
  resource_id TEXT NOT NULL,
  response_json TEXT NOT NULL,
  created_at TEXT NOT NULL CHECK (created_at LIKE '%Z'),
  expires_at TEXT CHECK (expires_at IS NULL OR expires_at LIKE '%Z'),
  PRIMARY KEY (space_id, scope, idempotency_key)
) STRICT;

CREATE INDEX idx_user_identities_user ON user_identities(user_id);
CREATE INDEX idx_space_members_user ON space_members(user_id);
CREATE INDEX idx_invite_codes_space ON invite_codes(space_id) WHERE space_id IS NOT NULL;
CREATE INDEX idx_web_sessions_user ON web_sessions(user_id);
CREATE INDEX idx_pat_user ON personal_access_tokens(user_id);
CREATE INDEX idx_oauth_clients_reclaim ON oauth_clients(registration_type, last_used_at, created_at);
CREATE INDEX idx_oauth_auth_codes_client ON oauth_auth_codes(client_id);
CREATE INDEX idx_oauth_refresh_families_client ON oauth_refresh_families(client_id);
CREATE INDEX idx_oauth_refresh_tokens_family ON oauth_refresh_tokens(family_id);
CREATE INDEX idx_oauth_refresh_tokens_client ON oauth_refresh_tokens(client_id);
```

### 3.2 两层账户、二级分类、导入批次与内部流转表

```sql
CREATE TABLE accounts (
  id TEXT PRIMARY KEY,
  space_id TEXT NOT NULL REFERENCES spaces(id) ON DELETE RESTRICT,
  name TEXT NOT NULL,
  account_kind TEXT NOT NULL CHECK (account_kind IN ('payment_channel', 'funding_account')),
  funding_subtype TEXT,
  currency TEXT NOT NULL DEFAULT 'CNY' CHECK (length(currency) = 3),
  billing_day INTEGER CHECK (billing_day IS NULL OR (billing_day BETWEEN 1 AND 31)),
  due_day INTEGER CHECK (due_day IS NULL OR (due_day BETWEEN 1 AND 31)),
  -- 余额快照允许为负（如信用卡当前待还账单）
  balance_snapshot_cents INTEGER CHECK (
    balance_snapshot_cents IS NULL OR
    (balance_snapshot_cents BETWEEN -9007199254740991 AND 9007199254740991)
  ),
  balance_snapshot_at TEXT CHECK (balance_snapshot_at IS NULL OR balance_snapshot_at LIKE '%Z'),
  is_archived INTEGER NOT NULL DEFAULT 0 CHECK (is_archived IN (0, 1)),
  created_at TEXT NOT NULL CHECK (created_at LIKE '%Z'),
  updated_at TEXT NOT NULL CHECK (updated_at LIKE '%Z'),
  -- 显式 IS NOT NULL 避免 SQLite 三值逻辑放过 NULL subtype
  CHECK (
    (account_kind = 'payment_channel' AND funding_subtype IS NULL AND billing_day IS NULL AND due_day IS NULL) OR
    (account_kind = 'funding_account' AND funding_subtype IS NOT NULL AND funding_subtype IN ('debit_card', 'credit_card', 'cash', 'stored_value', 'other'))
  ),
  UNIQUE (space_id, id, account_kind),
  UNIQUE (space_id, account_kind, name)
) STRICT;

CREATE TABLE categories (
  id TEXT PRIMARY KEY,
  space_id TEXT NOT NULL REFERENCES spaces(id) ON DELETE RESTRICT,
  level INTEGER NOT NULL CHECK (level IN (1, 2)),
  parent_id TEXT,
  parent_level INTEGER NOT NULL DEFAULT 1 CHECK (parent_level = 1),
  name TEXT NOT NULL,
  sort_order INTEGER NOT NULL DEFAULT 0,
  is_archived INTEGER NOT NULL DEFAULT 0 CHECK (is_archived IN (0, 1)),
  created_at TEXT NOT NULL CHECK (created_at LIKE '%Z'),
  updated_at TEXT NOT NULL CHECK (updated_at LIKE '%Z'),
  -- 数据库层硬约束：最多两层、无自环、同空间父节点必为 level=1
  CHECK (
    (level = 1 AND parent_id IS NULL) OR
    (level = 2 AND parent_id IS NOT NULL AND parent_id != id)
  ),
  UNIQUE (space_id, id),
  UNIQUE (space_id, id, level),
  FOREIGN KEY (space_id, parent_id, parent_level) REFERENCES categories(space_id, id, level) ON DELETE RESTRICT
) STRICT;

-- 规避 SQLite NULL != NULL 导致同空间一级分类重名
CREATE UNIQUE INDEX uq_categories_space_parent_name
  ON categories(space_id, COALESCE(parent_id, ''), name);

CREATE TABLE import_batches (
  id TEXT PRIMARY KEY,
  space_id TEXT NOT NULL REFERENCES spaces(id) ON DELETE RESTRICT,
  created_by_user_id TEXT NOT NULL REFERENCES users(id) ON DELETE RESTRICT,
  source_platform TEXT NOT NULL,
  filename TEXT NOT NULL,
  status TEXT NOT NULL CHECK (status IN ('draft', 'committed', 'rolled_back')),
  row_count INTEGER NOT NULL DEFAULT 0 CHECK (row_count >= 0 AND row_count <= 200),
  needs_review_count INTEGER NOT NULL DEFAULT 0 CHECK (needs_review_count >= 0),
  version INTEGER NOT NULL DEFAULT 1 CHECK (version >= 1),
  last_write_token TEXT NOT NULL DEFAULT '',
  created_at TEXT NOT NULL CHECK (created_at LIKE '%Z'),
  committed_at TEXT CHECK (committed_at IS NULL OR committed_at LIKE '%Z'),
  rolled_back_at TEXT CHECK (rolled_back_at IS NULL OR rolled_back_at LIKE '%Z'),
  UNIQUE (space_id, id)
) STRICT;

CREATE TABLE transfers (
  id TEXT PRIMARY KEY,
  space_id TEXT NOT NULL REFERENCES spaces(id) ON DELETE RESTRICT,
  from_account_id TEXT NOT NULL,
  to_account_id TEXT NOT NULL,
  funding_account_kind TEXT NOT NULL DEFAULT 'funding_account' CHECK (funding_account_kind = 'funding_account'),
  transfer_type TEXT NOT NULL CHECK (transfer_type IN ('bank_transfer', 'credit_repayment', 'top_up', 'withdrawal', 'other')),
  currency TEXT NOT NULL CHECK (length(currency) = 3),
  amount_cents INTEGER NOT NULL CHECK (amount_cents > 0 AND amount_cents <= 9007199254740991),
  base_amount_cents INTEGER NOT NULL CHECK (base_amount_cents > 0 AND base_amount_cents <= 9007199254740991),
  fx_rate_num INTEGER CHECK (fx_rate_num IS NULL OR fx_rate_num > 0),
  fx_rate_den INTEGER CHECK (fx_rate_den IS NULL OR fx_rate_den > 0),
  fx_source TEXT CHECK (fx_source IS NULL OR fx_source IN ('same_currency', 'actual_settlement', 'manual_ratio')),
  transferred_on TEXT NOT NULL CHECK (transferred_on GLOB '[0-9][0-9][0-9][0-9]-[0-9][0-9]-[0-9][0-9]'),
  idempotency_key TEXT NOT NULL,
  import_batch_id TEXT,
  version INTEGER NOT NULL DEFAULT 1 CHECK (version >= 1),
  manually_edited INTEGER NOT NULL DEFAULT 0 CHECK (manually_edited IN (0, 1)),
  note TEXT,
  created_by_user_id TEXT NOT NULL REFERENCES users(id) ON DELETE RESTRICT,
  created_at TEXT NOT NULL CHECK (created_at LIKE '%Z'),
  updated_at TEXT NOT NULL CHECK (updated_at LIKE '%Z'),
  CHECK (from_account_id != to_account_id),
  CHECK ((fx_rate_num IS NULL) = (fx_rate_den IS NULL)),
  UNIQUE (space_id, id),
  UNIQUE (space_id, idempotency_key),
  FOREIGN KEY (space_id, from_account_id, funding_account_kind) REFERENCES accounts(space_id, id, account_kind) ON DELETE RESTRICT,
  FOREIGN KEY (space_id, to_account_id, funding_account_kind) REFERENCES accounts(space_id, id, account_kind) ON DELETE RESTRICT,
  FOREIGN KEY (space_id, import_batch_id) REFERENCES import_batches(space_id, id) ON DELETE RESTRICT
) STRICT;

CREATE INDEX idx_categories_parent ON categories(space_id, parent_id);
CREATE INDEX idx_transfers_space_on ON transfers(space_id, transferred_on);
CREATE INDEX idx_transfers_from_acct ON transfers(space_id, from_account_id);
CREATE INDEX idx_transfers_to_acct ON transfers(space_id, to_account_id);
CREATE INDEX idx_transfers_batch ON transfers(space_id, import_batch_id) WHERE import_batch_id IS NOT NULL;
```

### 3.3 交易三层（Payment / Order / Order Item）、调整记录与退款表

```sql
CREATE TABLE payments (
  id TEXT PRIMARY KEY,
  space_id TEXT NOT NULL REFERENCES spaces(id) ON DELETE RESTRICT,
  channel_account_id TEXT,
  channel_account_kind TEXT NOT NULL DEFAULT 'payment_channel' CHECK (channel_account_kind = 'payment_channel'),
  funding_account_id TEXT NOT NULL,
  funding_account_kind TEXT NOT NULL DEFAULT 'funding_account' CHECK (funding_account_kind = 'funding_account'),
  payer_user_id TEXT REFERENCES users(id) ON DELETE RESTRICT,
  external_payment_no TEXT,
  idempotency_key TEXT NOT NULL,
  currency TEXT NOT NULL CHECK (length(currency) = 3),
  -- 允许 0 元购（全额抵扣），拒绝负数
  amount_cents INTEGER NOT NULL CHECK (amount_cents >= 0 AND amount_cents <= 9007199254740991),
  base_amount_cents INTEGER NOT NULL CHECK (base_amount_cents >= 0 AND base_amount_cents <= 9007199254740991),
  fx_rate_num INTEGER CHECK (fx_rate_num IS NULL OR fx_rate_num > 0),
  fx_rate_den INTEGER CHECK (fx_rate_den IS NULL OR fx_rate_den > 0),
  fx_source TEXT NOT NULL CHECK (fx_source IN ('same_currency', 'actual_settlement', 'manual_ratio')),
  platform_discount_cents INTEGER NOT NULL DEFAULT 0 CHECK (platform_discount_cents >= 0 AND platform_discount_cents <= 9007199254740991),
  platform_fee_cents INTEGER NOT NULL DEFAULT 0 CHECK (platform_fee_cents >= 0 AND platform_fee_cents <= 9007199254740991),
  paid_at TEXT NOT NULL CHECK (paid_at LIKE '%Z'),
  paid_on TEXT NOT NULL CHECK (paid_on GLOB '[0-9][0-9][0-9][0-9]-[0-9][0-9]-[0-9][0-9]'),
  reconcile_status TEXT NOT NULL DEFAULT 'reconciled' CHECK (reconcile_status IN ('reconciled', 'needs_review', 'draft_import')),
  reconcile_note TEXT,
  import_batch_id TEXT,
  version INTEGER NOT NULL DEFAULT 1 CHECK (version >= 1),
  last_write_token TEXT NOT NULL DEFAULT '',
  manually_edited INTEGER NOT NULL DEFAULT 0 CHECK (manually_edited IN (0, 1)),
  created_by_user_id TEXT NOT NULL REFERENCES users(id) ON DELETE RESTRICT,
  created_at TEXT NOT NULL CHECK (created_at LIKE '%Z'),
  updated_at TEXT NOT NULL CHECK (updated_at LIKE '%Z'),
  CHECK ((fx_rate_num IS NULL) = (fx_rate_den IS NULL)),
  UNIQUE (space_id, id),
  UNIQUE (space_id, idempotency_key),
  FOREIGN KEY (space_id, channel_account_id, channel_account_kind) REFERENCES accounts(space_id, id, account_kind) ON DELETE RESTRICT,
  FOREIGN KEY (space_id, funding_account_id, funding_account_kind) REFERENCES accounts(space_id, id, account_kind) ON DELETE RESTRICT,
  FOREIGN KEY (space_id, import_batch_id) REFERENCES import_batches(space_id, id) ON DELETE RESTRICT
) STRICT;

-- 合并支付幂等唯一索引：UPSERT 须完整匹配本表达式与 WHERE 子句，命中原地复用 payment.id
CREATE UNIQUE INDEX uq_payments_external_no
  ON payments(space_id, COALESCE(channel_account_id, ''), external_payment_no)
  WHERE external_payment_no IS NOT NULL;

CREATE TABLE orders (
  id TEXT PRIMARY KEY,
  space_id TEXT NOT NULL REFERENCES spaces(id) ON DELETE RESTRICT,
  payment_id TEXT NOT NULL,
  merchant_name TEXT NOT NULL,
  external_order_no TEXT,
  currency TEXT NOT NULL CHECK (length(currency) = 3), -- 订单原币（可与支付结算币不同）
  order_to_payment_rate_num INTEGER CHECK (order_to_payment_rate_num IS NULL OR order_to_payment_rate_num > 0),
  order_to_payment_rate_den INTEGER CHECK (order_to_payment_rate_den IS NULL OR order_to_payment_rate_den > 0),
  subtotal_cents INTEGER NOT NULL CHECK (subtotal_cents >= 0 AND subtotal_cents <= 9007199254740991),
  order_discount_cents INTEGER NOT NULL DEFAULT 0 CHECK (order_discount_cents >= 0 AND order_discount_cents <= 9007199254740991),
  shipping_cents INTEGER NOT NULL DEFAULT 0 CHECK (shipping_cents >= 0 AND shipping_cents <= 9007199254740991),
  allocated_payment_cents INTEGER NOT NULL CHECK (allocated_payment_cents >= 0 AND allocated_payment_cents <= 9007199254740991),
  allocated_base_cents INTEGER NOT NULL CHECK (allocated_base_cents >= 0 AND allocated_base_cents <= 9007199254740991),
  ordered_on TEXT NOT NULL CHECK (ordered_on GLOB '[0-9][0-9][0-9][0-9]-[0-9][0-9]-[0-9][0-9]'),
  reconcile_status TEXT NOT NULL DEFAULT 'reconciled' CHECK (reconcile_status IN ('reconciled', 'needs_review', 'draft_import')),
  import_batch_id TEXT,
  version INTEGER NOT NULL DEFAULT 1 CHECK (version >= 1),
  manually_edited INTEGER NOT NULL DEFAULT 0 CHECK (manually_edited IN (0, 1)),
  note TEXT,
  created_at TEXT NOT NULL CHECK (created_at LIKE '%Z'),
  updated_at TEXT NOT NULL CHECK (updated_at LIKE '%Z'),
  CHECK ((order_to_payment_rate_num IS NULL) = (order_to_payment_rate_den IS NULL)),
  UNIQUE (space_id, id),
  FOREIGN KEY (space_id, payment_id) REFERENCES payments(space_id, id) ON DELETE RESTRICT,
  FOREIGN KEY (space_id, import_batch_id) REFERENCES import_batches(space_id, id) ON DELETE RESTRICT
) STRICT;

CREATE UNIQUE INDEX uq_orders_external_no
  ON orders(space_id, payment_id, external_order_no)
  WHERE external_order_no IS NOT NULL;

CREATE TABLE order_items (
  id TEXT PRIMARY KEY,
  space_id TEXT NOT NULL REFERENCES spaces(id) ON DELETE RESTRICT,
  order_id TEXT NOT NULL,
  title TEXT NOT NULL,
  category_id TEXT NOT NULL,
  accounting_type TEXT NOT NULL CHECK (
    accounting_type IN ('daily_expense', 'asset_purchase', 'consumable_purchase', 'reimbursable_advance')
  ),
  quantity INTEGER NOT NULL DEFAULT 1 CHECK (quantity >= 1 AND quantity <= 1000000),
  gross_order_cents INTEGER NOT NULL CHECK (gross_order_cents >= 0 AND gross_order_cents <= 9007199254740991),
  allocated_discount_cents INTEGER NOT NULL DEFAULT 0 CHECK (allocated_discount_cents >= 0 AND allocated_discount_cents <= 9007199254740991),
  allocated_shipping_cents INTEGER NOT NULL DEFAULT 0 CHECK (allocated_shipping_cents >= 0 AND allocated_shipping_cents <= 9007199254740991),
  allocated_order_cents INTEGER NOT NULL CHECK (allocated_order_cents >= 0 AND allocated_order_cents <= 9007199254740991),
  allocated_payment_cents INTEGER NOT NULL CHECK (allocated_payment_cents >= 0 AND allocated_payment_cents <= 9007199254740991),
  allocated_base_cents INTEGER NOT NULL CHECK (allocated_base_cents >= 0 AND allocated_base_cents <= 9007199254740991),
  allocation_frozen INTEGER NOT NULL DEFAULT 0 CHECK (allocation_frozen IN (0, 1)),
  is_estimated INTEGER NOT NULL DEFAULT 0 CHECK (is_estimated IN (0, 1)),
  reconcile_status TEXT NOT NULL DEFAULT 'reconciled' CHECK (reconcile_status IN ('reconciled', 'needs_review', 'draft_import')),
  import_batch_id TEXT,
  version INTEGER NOT NULL DEFAULT 1 CHECK (version >= 1),
  manually_edited INTEGER NOT NULL DEFAULT 0 CHECK (manually_edited IN (0, 1)),
  note TEXT,
  created_at TEXT NOT NULL CHECK (created_at LIKE '%Z'),
  updated_at TEXT NOT NULL CHECK (updated_at LIKE '%Z'),
  UNIQUE (space_id, id),
  FOREIGN KEY (space_id, order_id) REFERENCES orders(space_id, id) ON DELETE RESTRICT,
  FOREIGN KEY (space_id, category_id) REFERENCES categories(space_id, id) ON DELETE RESTRICT,
  FOREIGN KEY (space_id, import_batch_id) REFERENCES import_batches(space_id, id) ON DELETE RESTRICT
) STRICT;

-- 冻结明细显式更正审计日志
CREATE TABLE allocation_adjustments (
  id TEXT PRIMARY KEY,
  space_id TEXT NOT NULL REFERENCES spaces(id) ON DELETE RESTRICT,
  order_item_id TEXT NOT NULL,
  old_allocated_order_cents INTEGER NOT NULL CHECK (old_allocated_order_cents >= 0),
  new_allocated_order_cents INTEGER NOT NULL CHECK (new_allocated_order_cents >= 0),
  old_allocated_payment_cents INTEGER NOT NULL CHECK (old_allocated_payment_cents >= 0),
  new_allocated_payment_cents INTEGER NOT NULL CHECK (new_allocated_payment_cents >= 0),
  old_allocated_base_cents INTEGER NOT NULL CHECK (old_allocated_base_cents >= 0),
  new_allocated_base_cents INTEGER NOT NULL CHECK (new_allocated_base_cents >= 0),
  reason TEXT NOT NULL,
  adjusted_by_user_id TEXT NOT NULL REFERENCES users(id) ON DELETE RESTRICT,
  created_at TEXT NOT NULL CHECK (created_at LIKE '%Z'),
  UNIQUE (space_id, id),
  FOREIGN KEY (space_id, order_item_id) REFERENCES order_items(space_id, id) ON DELETE RESTRICT
) STRICT;

CREATE TABLE refunds (
  id TEXT PRIMARY KEY,
  space_id TEXT NOT NULL REFERENCES spaces(id) ON DELETE RESTRICT,
  payment_id TEXT NOT NULL,
  order_item_id TEXT NOT NULL,
  currency TEXT NOT NULL CHECK (length(currency) = 3), -- 订单原币，按原币校验退款上限
  amount_cents INTEGER NOT NULL CHECK (amount_cents > 0 AND amount_cents <= 9007199254740991),
  principal_base_cents INTEGER NOT NULL CHECK (principal_base_cents >= 0 AND principal_base_cents <= 9007199254740991),
  base_amount_cents INTEGER NOT NULL CHECK (base_amount_cents >= 0 AND base_amount_cents <= 9007199254740991),
  -- 显式汇差 = 实际到账本位币 - 按原比例退回本位币本金（正为汇兑收益，负为汇兑损失）
  fx_gain_loss_base_cents INTEGER NOT NULL DEFAULT 0 CHECK (
    fx_gain_loss_base_cents = base_amount_cents - principal_base_cents AND
    fx_gain_loss_base_cents BETWEEN -9007199254740991 AND 9007199254740991
  ),
  fx_rate_num INTEGER CHECK (fx_rate_num IS NULL OR fx_rate_num > 0),
  fx_rate_den INTEGER CHECK (fx_rate_den IS NULL OR fx_rate_den > 0),
  fx_source TEXT NOT NULL CHECK (fx_source IN ('same_currency', 'actual_settlement', 'manual_ratio')),
  refunded_on TEXT NOT NULL CHECK (refunded_on GLOB '[0-9][0-9][0-9][0-9]-[0-9][0-9]-[0-9][0-9]'),
  external_refund_no TEXT,
  idempotency_key TEXT NOT NULL,
  import_batch_id TEXT,
  note TEXT,
  created_by_user_id TEXT NOT NULL REFERENCES users(id) ON DELETE RESTRICT,
  created_at TEXT NOT NULL CHECK (created_at LIKE '%Z'),
  CHECK ((fx_rate_num IS NULL) = (fx_rate_den IS NULL)),
  UNIQUE (space_id, id),
  UNIQUE (space_id, idempotency_key),
  FOREIGN KEY (space_id, payment_id) REFERENCES payments(space_id, id) ON DELETE RESTRICT,
  FOREIGN KEY (space_id, order_item_id) REFERENCES order_items(space_id, id) ON DELETE RESTRICT,
  FOREIGN KEY (space_id, import_batch_id) REFERENCES import_batches(space_id, id) ON DELETE RESTRICT
) STRICT;

CREATE INDEX idx_payments_space_on ON payments(space_id, paid_on);
CREATE INDEX idx_payments_reconcile ON payments(space_id, reconcile_status);
CREATE INDEX idx_payments_channel ON payments(space_id, channel_account_id) WHERE channel_account_id IS NOT NULL;
CREATE INDEX idx_payments_funding ON payments(space_id, funding_account_id);
CREATE INDEX idx_payments_batch ON payments(space_id, import_batch_id) WHERE import_batch_id IS NOT NULL;
CREATE INDEX idx_orders_payment ON orders(space_id, payment_id);
CREATE INDEX idx_orders_batch ON orders(space_id, import_batch_id) WHERE import_batch_id IS NOT NULL;
CREATE INDEX idx_order_items_order ON order_items(space_id, order_id);
CREATE INDEX idx_order_items_category ON order_items(space_id, category_id);
CREATE INDEX idx_order_items_reporting ON order_items(space_id, reconcile_status, accounting_type, category_id);
CREATE INDEX idx_order_items_batch ON order_items(space_id, import_batch_id) WHERE import_batch_id IS NOT NULL;
CREATE INDEX idx_alloc_adj_item ON allocation_adjustments(space_id, order_item_id);
CREATE INDEX idx_refunds_item ON refunds(space_id, order_item_id);
CREATE INDEX idx_refunds_payment ON refunds(space_id, payment_id);
CREATE INDEX idx_refunds_batch ON refunds(space_id, import_batch_id) WHERE import_batch_id IS NOT NULL;
```

### 3.4 报销单、可审计超额冲抵、附件多目标复合外键与 R2 GC 队列表

```sql
CREATE TABLE reimbursements (
  id TEXT PRIMARY KEY,
  space_id TEXT NOT NULL REFERENCES spaces(id) ON DELETE RESTRICT,
  claimant_user_id TEXT NOT NULL REFERENCES users(id) ON DELETE RESTRICT,
  title TEXT NOT NULL,
  status TEXT NOT NULL DEFAULT 'draft' CHECK (status IN ('draft', 'submitted', 'reimbursed', 'over_reimbursed', 'settled')),
  claim_excess_flagged INTEGER NOT NULL DEFAULT 0 CHECK (claim_excess_flagged IN (0, 1)),
  submitted_at TEXT CHECK (submitted_at IS NULL OR submitted_at LIKE '%Z'),
  reimbursed_at TEXT CHECK (reimbursed_at IS NULL OR reimbursed_at LIKE '%Z'),
  reimbursed_account_id TEXT,
  reimbursed_account_kind TEXT NOT NULL DEFAULT 'funding_account' CHECK (reimbursed_account_kind = 'funding_account'),
  over_reimbursed_base_cents INTEGER NOT NULL DEFAULT 0 CHECK (over_reimbursed_base_cents >= 0 AND over_reimbursed_base_cents <= 9007199254740991),
  settled_at TEXT CHECK (settled_at IS NULL OR settled_at LIKE '%Z'),
  version INTEGER NOT NULL DEFAULT 1 CHECK (version >= 1),
  last_write_token TEXT NOT NULL DEFAULT '',
  note TEXT,
  created_at TEXT NOT NULL CHECK (created_at LIKE '%Z'),
  updated_at TEXT NOT NULL CHECK (updated_at LIKE '%Z'),
  UNIQUE (space_id, id),
  FOREIGN KEY (space_id, reimbursed_account_id, reimbursed_account_kind) REFERENCES accounts(space_id, id, account_kind) ON DELETE RESTRICT
) STRICT;

CREATE TABLE reimbursement_items (
  id TEXT PRIMARY KEY,
  space_id TEXT NOT NULL REFERENCES spaces(id) ON DELETE RESTRICT,
  reimbursement_id TEXT NOT NULL,
  order_item_id TEXT NOT NULL,
  claimed_base_cents INTEGER NOT NULL CHECK (claimed_base_cents > 0 AND claimed_base_cents <= 9007199254740991),
  reimbursed_base_cents INTEGER NOT NULL DEFAULT 0 CHECK (reimbursed_base_cents >= 0 AND reimbursed_base_cents <= claimed_base_cents),
  over_reimbursed_base_cents INTEGER NOT NULL DEFAULT 0 CHECK (over_reimbursed_base_cents >= 0 AND over_reimbursed_base_cents <= reimbursed_base_cents),
  created_at TEXT NOT NULL CHECK (created_at LIKE '%Z'),
  updated_at TEXT NOT NULL CHECK (updated_at LIKE '%Z'),
  UNIQUE (space_id, id),
  UNIQUE (space_id, reimbursement_id, order_item_id),
  FOREIGN KEY (space_id, reimbursement_id) REFERENCES reimbursements(space_id, id) ON DELETE RESTRICT,
  FOREIGN KEY (space_id, order_item_id) REFERENCES order_items(space_id, id) ON DELETE RESTRICT
) STRICT;

-- 可审计超额冲抵/返还记录：记录退回现金或冲抵下期报销单，杜绝双方重复扣减
CREATE TABLE reimbursement_adjustments (
  id TEXT PRIMARY KEY,
  space_id TEXT NOT NULL REFERENCES spaces(id) ON DELETE RESTRICT,
  source_reimbursement_id TEXT NOT NULL,
  order_item_id TEXT NOT NULL,
  adjustment_type TEXT NOT NULL CHECK (adjustment_type IN ('cash_return', 'next_claim_offset')),
  amount_base_cents INTEGER NOT NULL CHECK (amount_base_cents > 0 AND amount_base_cents <= 9007199254740991),
  offset_target_reimbursement_id TEXT,
  settled_on TEXT NOT NULL CHECK (settled_on GLOB '[0-9][0-9][0-9][0-9]-[0-9][0-9]-[0-9][0-9]'),
  note TEXT,
  created_by_user_id TEXT NOT NULL REFERENCES users(id) ON DELETE RESTRICT,
  created_at TEXT NOT NULL CHECK (created_at LIKE '%Z'),
  CHECK (
    (adjustment_type = 'cash_return' AND offset_target_reimbursement_id IS NULL) OR
    (adjustment_type = 'next_claim_offset' AND offset_target_reimbursement_id IS NOT NULL AND offset_target_reimbursement_id != source_reimbursement_id)
  ),
  UNIQUE (space_id, id),
  FOREIGN KEY (space_id, source_reimbursement_id) REFERENCES reimbursements(space_id, id) ON DELETE RESTRICT,
  FOREIGN KEY (space_id, order_item_id) REFERENCES order_items(space_id, id) ON DELETE RESTRICT,
  FOREIGN KEY (space_id, offset_target_reimbursement_id) REFERENCES reimbursements(space_id, id) ON DELETE RESTRICT
) STRICT;

CREATE TABLE files (
  id TEXT PRIMARY KEY,
  space_id TEXT NOT NULL REFERENCES spaces(id) ON DELETE RESTRICT,
  uploaded_by_user_id TEXT NOT NULL REFERENCES users(id) ON DELETE RESTRICT,
  r2_key TEXT NOT NULL UNIQUE,
  filename TEXT NOT NULL,
  mime_type TEXT NOT NULL,
  size_bytes INTEGER NOT NULL CHECK (size_bytes > 0 AND size_bytes <= 20971520), -- 单文件上限 20 MiB
  sha256 TEXT,
  status TEXT NOT NULL CHECK (status IN ('pending', 'active', 'expired', 'deleted')),
  put_url_expires_at TEXT NOT NULL CHECK (put_url_expires_at LIKE '%Z'),
  version INTEGER NOT NULL DEFAULT 1 CHECK (version >= 1),
  last_write_token TEXT NOT NULL DEFAULT '',
  created_at TEXT NOT NULL CHECK (created_at LIKE '%Z'),
  confirmed_at TEXT CHECK (confirmed_at IS NULL OR confirmed_at LIKE '%Z'),
  deleted_at TEXT CHECK (deleted_at IS NULL OR deleted_at LIKE '%Z'),
  UNIQUE (space_id, id)
) STRICT;

-- R2 持久化异步清理队列：严格在 put_url_expires_at 之后执行并支持幂等重试
CREATE TABLE file_gc_jobs (
  id TEXT PRIMARY KEY,
  space_id TEXT NOT NULL REFERENCES spaces(id) ON DELETE RESTRICT,
  file_id TEXT,
  r2_key TEXT NOT NULL,
  reason TEXT NOT NULL CHECK (reason IN ('pending_expired', 'file_deleted', 'space_dissolved', 'staging_sealed')),
  not_before_at TEXT NOT NULL CHECK (not_before_at LIKE '%Z'),
  status TEXT NOT NULL DEFAULT 'queued' CHECK (status IN ('queued', 'processing', 'done', 'dead_letter')),
  attempts INTEGER NOT NULL DEFAULT 0 CHECK (attempts >= 0),
  last_error TEXT,
  created_at TEXT NOT NULL CHECK (created_at LIKE '%Z'),
  updated_at TEXT NOT NULL CHECK (updated_at LIKE '%Z')
) STRICT;

CREATE INDEX idx_reimbursements_space_status ON reimbursements(space_id, status, claim_excess_flagged);
CREATE INDEX idx_reimb_items_order_item ON reimbursement_items(space_id, order_item_id);
CREATE INDEX idx_reimb_adj_source ON reimbursement_adjustments(space_id, source_reimbursement_id);
CREATE INDEX idx_reimb_adj_item ON reimbursement_adjustments(space_id, order_item_id);
CREATE INDEX idx_reimb_adj_target ON reimbursement_adjustments(space_id, offset_target_reimbursement_id) WHERE offset_target_reimbursement_id IS NOT NULL;
CREATE INDEX idx_files_space_status_exp ON files(space_id, status, put_url_expires_at);
CREATE INDEX idx_file_gc_due ON file_gc_jobs(status, not_before_at);
```

### 3.5 固定资产、日用消耗品与附件关联表（复合外键校验目标）

```sql
CREATE TABLE assets (
  id TEXT PRIMARY KEY,
  space_id TEXT NOT NULL REFERENCES spaces(id) ON DELETE RESTRICT,
  order_item_id TEXT,                                    -- NULL 表示无订单补录旧物
  name TEXT NOT NULL,
  category_id TEXT NOT NULL,
  purchased_on TEXT NOT NULL CHECK (purchased_on GLOB '[0-9][0-9][0-9][0-9]-[0-9][0-9]-[0-9][0-9]'),
  -- NULL 表示历史旧物成本未知，0 表示明确免费/零元购
  purchase_base_cents INTEGER CHECK (purchase_base_cents IS NULL OR (purchase_base_cents >= 0 AND purchase_base_cents <= 9007199254740991)),
  warranty_expires_on TEXT CHECK (warranty_expires_on IS NULL OR warranty_expires_on GLOB '[0-9][0-9][0-9][0-9]-[0-9][0-9]-[0-9][0-9]'),
  status TEXT NOT NULL DEFAULT 'in_use' CHECK (status IN ('in_use', 'idle', 'sold', 'retired', 'returned')),
  disposed_on TEXT CHECK (disposed_on IS NULL OR disposed_on GLOB '[0-9][0-9][0-9][0-9]-[0-9][0-9]-[0-9][0-9]'),
  disposal_proceeds_base_cents INTEGER CHECK (disposal_proceeds_base_cents IS NULL OR (disposal_proceeds_base_cents >= 0 AND disposal_proceeds_base_cents <= 9007199254740991)),
  version INTEGER NOT NULL DEFAULT 1 CHECK (version >= 1),
  note TEXT,
  created_at TEXT NOT NULL CHECK (created_at LIKE '%Z'),
  updated_at TEXT NOT NULL CHECK (updated_at LIKE '%Z'),
  CHECK (
    (status IN ('sold', 'retired', 'returned') AND disposed_on IS NOT NULL) OR
    (status IN ('in_use', 'idle') AND disposed_on IS NULL AND disposal_proceeds_base_cents IS NULL)
  ),
  UNIQUE (space_id, id),
  FOREIGN KEY (space_id, order_item_id) REFERENCES order_items(space_id, id) ON DELETE RESTRICT,
  FOREIGN KEY (space_id, category_id) REFERENCES categories(space_id, id) ON DELETE RESTRICT
) STRICT;

CREATE UNIQUE INDEX uq_assets_order_item
  ON assets(space_id, order_item_id)
  WHERE order_item_id IS NOT NULL;

CREATE TABLE consumables (
  id TEXT PRIMARY KEY,
  space_id TEXT NOT NULL REFERENCES spaces(id) ON DELETE RESTRICT,
  name TEXT NOT NULL,
  category_id TEXT NOT NULL,
  unit TEXT NOT NULL DEFAULT '件',
  stock_qty INTEGER NOT NULL DEFAULT 0 CHECK (stock_qty >= 0 AND stock_qty <= 1000000), -- 未开封库存
  active_open_qty INTEGER NOT NULL DEFAULT 0 CHECK (active_open_qty IN (0, 1)),        -- 一期单件在用约束
  opened_on TEXT CHECK (opened_on IS NULL OR opened_on GLOB '[0-9][0-9][0-9][0-9]-[0-9][0-9]-[0-9][0-9]'),
  finished_on TEXT CHECK (finished_on IS NULL OR finished_on GLOB '[0-9][0-9][0-9][0-9]-[0-9][0-9]-[0-9][0-9]'),
  avg_cycle_days REAL CHECK (avg_cycle_days IS NULL OR avg_cycle_days >= 1.0),
  estimated_depletion_on TEXT CHECK (estimated_depletion_on IS NULL OR estimated_depletion_on GLOB '[0-9][0-9][0-9][0-9]-[0-9][0-9]-[0-9][0-9]'),
  version INTEGER NOT NULL DEFAULT 1 CHECK (version >= 1),
  last_write_token TEXT NOT NULL DEFAULT '',
  note TEXT,
  created_at TEXT NOT NULL CHECK (created_at LIKE '%Z'),
  updated_at TEXT NOT NULL CHECK (updated_at LIKE '%Z'),
  CHECK ((active_open_qty = 0) OR (opened_on IS NOT NULL)),
  UNIQUE (space_id, id),
  FOREIGN KEY (space_id, category_id) REFERENCES categories(space_id, id) ON DELETE RESTRICT
) STRICT;

CREATE TABLE consumable_logs (
  id TEXT PRIMARY KEY,
  space_id TEXT NOT NULL REFERENCES spaces(id) ON DELETE RESTRICT,
  consumable_id TEXT NOT NULL,
  order_item_id TEXT,
  event_type TEXT NOT NULL CHECK (event_type IN ('purchase', 'open', 'finish', 'adjust')),
  qty_delta INTEGER NOT NULL CHECK (
    (event_type = 'purchase' AND qty_delta > 0) OR
    (event_type = 'open' AND qty_delta = -1) OR
    (event_type = 'finish' AND qty_delta = 0) OR
    (event_type = 'adjust' AND qty_delta != 0)
  ),
  occurred_on TEXT NOT NULL CHECK (occurred_on GLOB '[0-9][0-9][0-9][0-9]-[0-9][0-9]-[0-9][0-9]'),
  idempotency_key TEXT NOT NULL,
  note TEXT,
  created_at TEXT NOT NULL CHECK (created_at LIKE '%Z'),
  UNIQUE (space_id, id),
  UNIQUE (space_id, idempotency_key),
  FOREIGN KEY (space_id, consumable_id) REFERENCES consumables(space_id, id) ON DELETE RESTRICT,
  FOREIGN KEY (space_id, order_item_id) REFERENCES order_items(space_id, id) ON DELETE RESTRICT
) STRICT;

-- 显式可空目标列 + 复合外键 + 恰好 1 个目标非空，数据库层彻底杜绝跨空间引用与悬空附件
CREATE TABLE file_links (
  id TEXT PRIMARY KEY,
  space_id TEXT NOT NULL REFERENCES spaces(id) ON DELETE RESTRICT,
  file_id TEXT NOT NULL,
  payment_id TEXT,
  order_id TEXT,
  order_item_id TEXT,
  reimbursement_id TEXT,
  asset_id TEXT,
  created_at TEXT NOT NULL CHECK (created_at LIKE '%Z'),
  CHECK (
    (payment_id IS NOT NULL) + (order_id IS NOT NULL) + (order_item_id IS NOT NULL) +
    (reimbursement_id IS NOT NULL) + (asset_id IS NOT NULL) = 1
  ),
  FOREIGN KEY (space_id, file_id) REFERENCES files(space_id, id) ON DELETE RESTRICT,
  FOREIGN KEY (space_id, payment_id) REFERENCES payments(space_id, id) ON DELETE RESTRICT,
  FOREIGN KEY (space_id, order_id) REFERENCES orders(space_id, id) ON DELETE RESTRICT,
  FOREIGN KEY (space_id, order_item_id) REFERENCES order_items(space_id, id) ON DELETE RESTRICT,
  FOREIGN KEY (space_id, reimbursement_id) REFERENCES reimbursements(space_id, id) ON DELETE RESTRICT,
  FOREIGN KEY (space_id, asset_id) REFERENCES assets(space_id, id) ON DELETE RESTRICT
) STRICT;

CREATE TABLE upload_tickets (
  id TEXT PRIMARY KEY,
  token_hash TEXT NOT NULL UNIQUE,
  space_id TEXT NOT NULL REFERENCES spaces(id) ON DELETE RESTRICT,
  user_id TEXT NOT NULL REFERENCES users(id) ON DELETE RESTRICT,
  payment_id TEXT,
  order_id TEXT,
  order_item_id TEXT,
  reimbursement_id TEXT,
  asset_id TEXT,
  claimed_file_id TEXT UNIQUE,                           -- presign 时原子绑定唯一 pending 文件
  claimed_at TEXT CHECK (claimed_at IS NULL OR claimed_at LIKE '%Z'),
  expires_at TEXT NOT NULL CHECK (expires_at LIKE '%Z'),
  used_at TEXT CHECK (used_at IS NULL OR used_at LIKE '%Z'),
  created_at TEXT NOT NULL CHECK (created_at LIKE '%Z'),
  CHECK (
    (payment_id IS NOT NULL) + (order_id IS NOT NULL) + (order_item_id IS NOT NULL) +
    (reimbursement_id IS NOT NULL) + (asset_id IS NOT NULL) = 1
  ),
  FOREIGN KEY (space_id, claimed_file_id) REFERENCES files(space_id, id) ON DELETE RESTRICT,
  FOREIGN KEY (space_id, payment_id) REFERENCES payments(space_id, id) ON DELETE RESTRICT,
  FOREIGN KEY (space_id, order_id) REFERENCES orders(space_id, id) ON DELETE RESTRICT,
  FOREIGN KEY (space_id, order_item_id) REFERENCES order_items(space_id, id) ON DELETE RESTRICT,
  FOREIGN KEY (space_id, reimbursement_id) REFERENCES reimbursements(space_id, id) ON DELETE RESTRICT,
  FOREIGN KEY (space_id, asset_id) REFERENCES assets(space_id, id) ON DELETE RESTRICT
) STRICT;

CREATE UNIQUE INDEX uq_file_links_payment ON file_links(space_id, file_id, payment_id) WHERE payment_id IS NOT NULL;
CREATE UNIQUE INDEX uq_file_links_order ON file_links(space_id, file_id, order_id) WHERE order_id IS NOT NULL;
CREATE UNIQUE INDEX uq_file_links_order_item ON file_links(space_id, file_id, order_item_id) WHERE order_item_id IS NOT NULL;
CREATE UNIQUE INDEX uq_file_links_reimb ON file_links(space_id, file_id, reimbursement_id) WHERE reimbursement_id IS NOT NULL;
CREATE UNIQUE INDEX uq_file_links_asset ON file_links(space_id, file_id, asset_id) WHERE asset_id IS NOT NULL;

CREATE INDEX idx_file_links_file ON file_links(space_id, file_id);
CREATE INDEX idx_file_links_payment ON file_links(space_id, payment_id) WHERE payment_id IS NOT NULL;
CREATE INDEX idx_file_links_order ON file_links(space_id, order_id) WHERE order_id IS NOT NULL;
CREATE INDEX idx_file_links_order_item ON file_links(space_id, order_item_id) WHERE order_item_id IS NOT NULL;
CREATE INDEX idx_file_links_reimb ON file_links(space_id, reimbursement_id) WHERE reimbursement_id IS NOT NULL;
CREATE INDEX idx_file_links_asset ON file_links(space_id, asset_id) WHERE asset_id IS NOT NULL;
CREATE INDEX idx_upload_tickets_expiry ON upload_tickets(expires_at) WHERE used_at IS NULL;
CREATE INDEX idx_upload_tickets_order ON upload_tickets(space_id, order_id) WHERE order_id IS NOT NULL;
CREATE INDEX idx_upload_tickets_payment ON upload_tickets(space_id, payment_id) WHERE payment_id IS NOT NULL;
CREATE INDEX idx_assets_space_status ON assets(space_id, status);
CREATE INDEX idx_assets_category ON assets(space_id, category_id);
CREATE INDEX idx_consumables_space_depletion ON consumables(space_id, estimated_depletion_on);
CREATE INDEX idx_consumables_category ON consumables(space_id, category_id);
CREATE INDEX idx_consumable_logs_consumable ON consumable_logs(space_id, consumable_id, occurred_on);
CREATE INDEX idx_consumable_logs_order_item ON consumable_logs(space_id, order_item_id) WHERE order_item_id IS NOT NULL;
```

---

## 4. D1 原子并发契约、关键状态机与计算口径

### 4.1 Cloudflare D1 原子读改写契约

Workers D1 binding **拒绝**应用层发送 `BEGIN` / `COMMIT` / `ROLLBACK` 事务控制语句，仅支持以单条 SQL 或 `db.batch([...])` 原子提交预先拼装的语句批（批内任一语句违背约束即整批回滚）。因此系统强制遵循以下并发写入规则：

1. **单一命令原子收敛**：跨模块账务操作（如「新增/修改兄弟订单 + 全兄弟分摊重算」「写退款 + 资产成本修正 + 多报销单超额重算」「导入批次冲突检测 + 整批删除」「附件 ticket 认领 + 配额预占」）**必须收敛进同一个应用命令的单次 `db.batch([...])`**，严禁先提交模块 A 再另起请求调用模块 B。
2. **模式 A（纯 SQL 条件原子提交，无读改写竞态）**：
   - 首启管理员：`INSERT INTO system_state(singleton, initialized_at) VALUES (1, ?)` 置于批首；
   - 邀请码核销：`UPDATE invite_codes SET used_count = used_count + 1 WHERE id = ? AND revoked_at IS NULL AND expires_at > ?now AND used_count < max_uses` + `INSERT INTO invite_code_redemptions(...)` + `_batch_guard` 断言最新 `used_count <= max_uses` 与本次记录已写入；
   - 授权码一次性消费、Refresh Token 轮换、DCR 全局容量门禁、附件 ticket 认领与配额预占：均在同批以 `WHERE` 条件更新 + `INSERT OR REPLACE INTO _batch_guard(id, ok) VALUES (1, <boolean_expr>)` 断言成功；条件不满足则 `ok = 0` 触发 `CHECK (ok = 1)` 失败并原子回滚整批，**零副作用**且不依赖跨语句 `changes()`。
3. **模式 B（Worker 计算 + 聚合根乐观锁 + 有限重试）**：
   - 凡需先读后在 Worker 中计算的多行写（合并支付分摊重算、退款与多报销单联动、消耗品状态推进、导入提交/回滚），在读阶段读取聚合根当前 `version`（如 `payments.version`、`reimbursements.version`、`consumables.version`、`import_batches.version`），生成本次尝试唯一 `attempt_id`（UUID）。
   - 在提交 `db.batch()` 顶部放入乐观锁与校验卫语句：
     ```sql
     UPDATE payments
       SET version = version + 1, last_write_token = ?attempt_id, updated_at = ?now
       WHERE space_id = ?space AND id = ?pid AND version = ?expected_ver;
     INSERT OR REPLACE INTO _batch_guard(id, ok)
       VALUES (1, EXISTS(
         SELECT 1 FROM payments WHERE space_id = ?space AND id = ?pid AND last_write_token = ?attempt_id
       ));
     ```
   - 批尾附加领域不变量 `_batch_guard`（如全明细 `allocated_order_cents >= SUM(refunds.amount_cents)`、成员资格 `EXISTS(SELECT 1 FROM space_members ...)` 等）。
   - 若因并发冲突导致 `_batch_guard` 回滚，命令层执行最多 3 次指数退避重读重算重试；耗尽后返回 `409 Conflict`。

### 4.2 命令级幂等、合并支付勾稽与分摊冻结规则

1. **命令级幂等（`idempotency_records`）**：
   - `record_purchase`、`record_refund`、`record_transfer`、`log_consumable_event`、`import_batch_draft` 均要求调用方传入或由确定性字段推导 `(space_id, scope, idempotency_key)` 并计算规范化载荷摘要 `request_hash`。
   - 请求入口先查 `idempotency_records`：
     - 命中且 `request_hash` 相同 → 直接短路返回原始 `response_json`（彻底杜绝无单号消费重放时复用 Payment 却重复插入两张 Order）；
     - 命中但 `request_hash` 不同 → 返回 `409 Conflict (IDEMPOTENCY_KEY_PAYLOAD_MISMATCH)`。
   - 首次执行时将 `INSERT INTO idempotency_records(...)` 放进**同一 `db.batch()`** 提交。
   - 合法的同日、同额、同商户现金消费使用不同 `client_nonce` / `idempotency_key` 区分；向已有合并支付增补兄弟订单使用独立命令键或显式修订命令并引用同一 `(channel_account_id, external_payment_no)` 或 `payment_id`。
2. **显式完整 `ON CONFLICT` 契约**：
   - 针对表达式/部分唯一索引执行 `UPSERT` 时，必须写出 SQLite 严格匹配的冲突目标与 `WHERE` 子句：
     - 分类：`ON CONFLICT(space_id, COALESCE(parent_id, ''), name) DO NOTHING`
     - 带外部支付单号的 Payment：`ON CONFLICT(space_id, COALESCE(channel_account_id, ''), external_payment_no) WHERE external_payment_no IS NOT NULL DO UPDATE SET ...`（原地复用 `payment.id`，绝不删除重建；空渠道查询统一用 `COALESCE(channel_account_id, '') = COALESCE(?, '')`）。
3. **分摊冻结与可审计更正**：
   - 一旦某 `order_item` 存在任意 `refunds` 或存在父报销单 `status != 'draft'` 的 `reimbursement_items`，即自动置 `allocation_frozen = 1`。
   - 在同一 `payment_id` 下增删改其他兄弟 `orders` / `order_items` 触发分摊重算时，**禁止改写任何 `allocation_frozen = 1` 明细的 `allocated_order_cents` / `allocated_payment_cents` / `allocated_base_cents`**；仅将剩余可分摊额 `payment.amount_cents - SUM(frozen.allocated_payment_cents)` 分配给未冻结明细；若剩余额为负或无未冻结明细可承接差额，保持冻结明细原值并将关联单据标为 `reconcile_status = 'needs_review'`。
   - 如确需更正冻结明细的历史分摊（如录入错误），必须走显式审计调整命令写入 `allocation_adjustments`，且在同批 `_batch_guard` 中强校验新分摊仍满足 `allocated_order_cents >= SUM(refunds.amount_cents)`。
4. **确定性最大余数分摊规则**：
   - 权重口径：统一折算至**支付结算币**的毛额权重；若参与项总权重为 `0` 且目标可分摊额 `> 0`，按项数均分权重 `1`；若目标可分摊额为 `0`，各项分配 `0`。
   - 超折扣处理：单项净额下限为 `0`，单品溢出的超额折扣按比例转由其余正净额项承担；若全单总折扣超过总毛额，净额归零并标记 `needs_review`。
   - 同余稳定排序：余数相同一律按 `order_items.id ASC` 递增顺序分配最后 1 分，确保结果完全确定。
   - 双向守恒校验：事务内同时核对 **支付结算币**（`SUM(allocated_payment_cents) == payment.amount_cents`）与 **空间本位币**（`SUM(allocated_base_cents) == payment.base_amount_cents`）；任一边不等或存在 `is_estimated = 1` 则允许入库但自动标 `needs_review`。
5. **`needs_review` 统计口径**：
   - 正式统计查询**默认计入 `reconcile_status = 'needs_review'` 记录**（避免隐匿真实支出），响应体同时显式返回 `needs_review_count` 与 `needs_review_base_cents` 提醒；支持传入 `exclude_needs_review = true` 仅看已核对数据。`draft_import` 始终排除在正式统计之外。

### 4.3 多币种维度、整数比率与汇差规则

- **三层币种与次级单位**：系统明确区分 ① 订单原币（`orders.currency`）、② 支付结算币（`payments.currency`）、③ 空间本位币（`spaces.base_currency`）。每种 ISO-4217 币种按固定小数位存储整数次级单位（如 `CNY`/`USD`/`EUR`/`HKD` 2 位，`JPY`/`KRW` 0 位，`KWD`/`BHD` 3 位）。
- **无浮点折算**：跨币种汇率以正整数分子/分母 `(fx_rate_num, fx_rate_den)` 存储，转换公式统一采用 `BigInt` 半入舍入：
  `converted = (BigInt(amount) * BigInt(num) + BigInt(den) / 2n) / BigInt(den)`。
- **首笔账务冻结本位币**：向空间写入首笔 `payments`、`transfers`、`assets` 或消耗品购入时，在同一 `db.batch()` 中将 `spaces.base_currency_locked` 置为 `1`；锁定后禁止直接修改 `spaces.base_currency`（如需切换须新建 Space）。
- **原币退款上限与显式本位币汇差**：
  - 退款上限严格按**订单原币**校验：`SUM(refunds.amount_cents for item) <= order_item.allocated_order_cents`。
  - 原比例退回本位币本金：`principal_base_cents` 按 `order_item.allocated_base_cents * refund.amount_cents / order_item.allocated_order_cents`（BigInt 半入；当原币累计全退时做末笔尾差封口，保证 `SUM(principal_base_cents) == allocated_base_cents`）。
  - 实际到账本位币 `base_amount_cents` 与 `principal_base_cents` 的差额显式记录在 `refunds.fx_gain_loss_base_cents = base_amount_cents - principal_base_cents`（例如 100 外币扣 710 元，全退实际到账 690 元则记 `-20` 汇兑损失；到账 730 元则记 `+20` 汇兑收益），报表单列汇差项，绝不强行夹零。

### 4.4 垫付报销、部分打款与跨报销单超额归属

```mermaid
stateDiagram-v2
    [*] --> draft: 创建报销单 / 挂载 order_items
    draft --> submitted: 提交报销（须无超额申报）
    submitted --> draft: 退回修改
    submitted --> reimbursed: 记录实付（支持部分打款或全额打款）
    reimbursed --> over_reimbursed: 关联 order_item 退款致超额 > 0
    over_reimbursed --> settled: 写入 reimbursement_adjustments 使超额归零
    settled --> over_reimbursed: 二次退款再次产生新超额
```

- **申报与实付分离**：`reimbursement_items` 区分 `claimed_base_cents`（申报额）与 `reimbursed_base_cents`（实际已打款额，支持分次或部分打款）。
- **确定性跨报销单超额归属（按明细 LIFO）**：
  - 对单条 `order_item`，定义：
    - `post_refund_base = order_item.allocated_base_cents - SUM(refunds.principal_base_cents)`
    - `total_reimbursed = SUM(reimbursement_items.reimbursed_base_cents)`
    - `total_settled = SUM(reimbursement_adjustments.amount_base_cents)`
    - `item_remaining_excess = MAX(0, total_reimbursed - total_settled - post_refund_base)`
  - 当 `item_remaining_excess > 0` 且该明细挂接了多张已打款报销单时，按各报销单 `(reimbursements.reimbursed_at DESC, reimbursements.id DESC)` 倒序（LIFO）将超额依次分摊到每条 `reimbursement_items.over_reimbursed_base_cents`（每条不超过其未结清实付额 `reimbursed_base_cents - 该单该明细已冲抵额`），再汇总到 `reimbursements.over_reimbursed_base_cents`；彻底避免同一笔超额在两张报销单重复计债。
- **二次退款与 `draft`/`submitted` 超额处理**：
  - 每次 `record_refund` 或新增 `reimbursement_adjustments` 都在同一 `db.batch()` 内重算关联报销单：即使原状态已为 `settled`，若二次退款使 `over_reimbursed_base_cents > 0`，自动重开为 `over_reimbursed`；归零则回 `settled`。
  - 若 `draft` / `submitted` 报销单因关联明细退款导致累计活跃申报额超过 `post_refund_base`，自动置 `claim_excess_flagged = 1` 并可被待核对队列检索，同时阻止提交或过账打款直至调减申报额。
  - 若通过 `next_claim_offset` 在下期目标报销单冲抵超额，调整记录绑定 `offset_target_reimbursement_id`，目标报销单实收净现金自动扣除该冲抵额，双方均不重复扣减支出。
- **两种口径下的明细级有效扣减公式**：
  - `reimbursed_only`：`effective_reimb = MIN(post_refund_base, MAX(0, total_reimbursed - total_settled))`
  - `submitted_and_reimbursed`（默认）：`effective_reimb = MIN(post_refund_base, MAX(0, SUM(submitted_claimed_base) + total_reimbursed - total_settled))`
  - `item_net_expense_base = post_refund_base - effective_reimb`（`transfers` 与 `asset_purchase`/资产处置回款永久排除在日常收支之外；`consumable_purchase` 购入即计日常支出，开封/用完不二次计费）。

### 4.5 固定资产与消耗品生命周期规则

- **固定资产（`assets`）**：
  - 状态机：`in_use` / `idle` / `sold` / `retired` / `returned`（`sold` / `retired` / `returned` 强制填写 `disposed_on`）。
  - 旧物补录 `purchase_base_cents = NULL` 表示历史成本未知（日均成本返回 `null`），`0` 表示明确零元购。
  - **关联订单退款联动**：① 部分退款在同一 `db.batch()` 中按 `refund.principal_base_cents` 调减资产净购入成本（下限 `0`）；② 原币全退时由调用方显式指定为「退货退回（`status = 'returned'`，`disposed_on = refunded_on`）」或「全退仍持有（保持 `in_use`，净购入成本归 `0`）」。
  - **日均持有成本**（当 `purchase_base_cents IS NOT NULL` 且 `status != 'returned'`）：
    - `end_on = status IN ('sold', 'retired') ? disposed_on : today_in_space_tz`
    - `holding_days = max(1, days_between(purchased_on, end_on) + 1)`
    - `net_cost_base_cents = max(0, purchase_base_cents - COALESCE(disposal_proceeds_base_cents, 0))`
    - `daily_holding_cost_cents = net_cost_base_cents / holding_days`
- **日用消耗品（`consumables` + `consumable_logs`）**：
  - `stock_qty` 严格定义为**未开封库存**；一期采用**单件在用约束**（`active_open_qty IN (0, 1)`），确保每段 `open → finish` 周期归属无歧义。
  - 原子规则（均带命令级 `idempotency_key` 与 `consumables.version` 乐观锁）：
    - `purchase`：`qty_delta > 0`，`stock_qty += qty_delta`；
    - `open`：`qty_delta = -1`，要求 `stock_qty >= 1`、`active_open_qty = 0` 且（若存在 `finished_on`）`occurred_on >= finished_on`，更新 `stock_qty -= 1`、`active_open_qty = 1`、`opened_on = occurred_on`；
    - `finish`：`qty_delta = 0`，要求 `active_open_qty = 1` 且 `occurred_on >= opened_on`，更新 `active_open_qty = 0`、`finished_on = occurred_on`，记录周期样本 `days_between(opened_on, occurred_on) + 1` 并重算 `avg_cycle_days`；
    - `adjust`：`qty_delta != 0` 且 `stock_qty + qty_delta >= 0`。
  - 若 `active_open_qty = 1` 且 `avg_cycle_days` 存在：`estimated_depletion_on = opened_on + round(avg_cycle_days)`；总库存覆盖日另行展示 `estimated_depletion_on + round(stock_qty * avg_cycle_days)`。

### 4.6 历史导入草稿回滚与空间解散清理

- **仅草稿允许物理撤销**：单批导入上限 **200 行**（CLI 对大文件自动分批）。仅 `import_batches.status = 'draft'` 允许物理撤销（`draft → rolled_back`）；一旦 `committed`，任何更正须走显式冲销/调整记录，避免破坏审计链。
- **原子冲突检测**：撤销前在同批校验以下全部条件，命中任一即整批中止并返回可定位冲突列表（`entity_type`、`entity_id`、`reason`）：
  1. 批内任一 `payment` / `order` / `order_item` / `transfer` 存在手工编辑（`manually_edited = 1` 或 `version > 1`）；
  2. 批内任一 `payment` 挂有非本批次 `orders`（跨批次复用 Payment）；
  3. 批内任一 `order` 挂有 `import_batch_id IS NULL` 或异批次 `order_items`；
  4. 批内任一记录已被 `reimbursement_items`、`assets`、`consumable_logs`、`file_links` 或未过期 `upload_tickets` 引用。
- **空间解散与持久化 R2 GC**：空间删除先置 `spaces.status = 'deleting'` 冻结写入，将该空间所有 `files.r2_key` 入队 `file_gc_jobs`，由异步/定时任务幂等删除 R2 对象并按外键逆序安全清理空间数据，杜绝 `RESTRICT` 死锁与孤儿 R2 对象。

---

## 5. 深模块边界与核心测试 Seam 提案

遵循 `codebase-design` 词汇（**Module** / **Interface** / **Seam** / **Adapter** / **Depth**），将核心业务逻辑收敛为 6 个深模块，并通过单命令聚合提交守住跨模块原子不变量。

### 5.1 深模块划分

| Module | 核心职责（隐藏的复杂度） | Interface 概览 | 依赖分类 |
| --- | --- | --- | --- |
| **Auth & Tenancy Module** | 原子首启、邀请码核销、第三方 OAuth（`state`/`nonce`）、OAuth 2.1（RFC 8707/9728、S256 一次性码、Refresh 家族轮换与复用吊销、两层 DCR 防护与安全回收）、PAT 实时吊销、CSRF 与 `space_members` 实时隔离 | `resolvePrincipal`, `assertSpaceAccess`, `bootstrapAdmin`, `redeemInvite`, `handleOAuth*`, `managePat`, `manageSpace` | D1 (Local-substitutable) + `ExternalOAuthPort` + `ClockPort` |
| **Ledger Core Module** | 两层账户与默认中文二级分类初始化、命令级幂等、合并支付原地复用 upsert、分摊冻结与稳定最大余数重算、BigInt 多币种折算与本位币冻结、空间时区回填、原币退款与显式汇差、多维查询与本位币汇总 | `manageDictionaries`, `recordPurchase`, `recordRefund`, `recordTransfer`, `adjustFrozenAllocation`, `queryLedger`, `getSpendingSummary`, `resolveReviewItem` | D1 (Local-substitutable) + `ClockPort` |
| **Reimbursement Module** | 申报与实付分离、LIFO 跨报销单超额归属、`reimbursement_adjustments` 审计冲抵、二次退款重开 `over_reimbursed`、`draft/submitted` 超额标记、两口径有效扣减 | `createOrUpdateReimbursement`, `recordPayout`, `recordAdjustment`, `planRefundReimbursementImpact`, `listReimbursements` | D1 (Local-substitutable) + `ClockPort` |
| **Asset & Consumable Module** | 固定资产建档/退货/成本修正/日均成本；消耗品未开封库存、单件在用事件机与周期推算 | `manageAsset`, `listAssetsWithMetrics`, `manageConsumable`, `logConsumableEvent` | D1 (Local-substitutable) + `ClockPort` |
| **Attachment Module** | Ticket 原子单次认领与 `active + unexpired pending` 配额预占、Presigned PUT（`Content-Length` + `If-None-Match: *`）、confirm 重鉴权与魔数校验、过期后 `file_gc_jobs` 幂等清理 | `createUploadTicket`, `requestPresignedUpload`, `confirmUpload`, `requestPresignedDownload`, `runFileGc`, `listAttachments` | D1 (Local-substitutable) + `ObjectStoragePort` + `ClockPort` |
| **Import & Export Module** | 200 行分批草稿入库、冲突感知原子回滚、全量 JSON+CSV 导出、空间解散编排 | `importBatchDraft`, `commitImportBatch`, `rollbackImportBatch`, `exportSpaceData`, `dissolveSpace` | D1 (Local-substitutable) + `ClockPort` |
| **Transport Surfaces（薄入口）** | Hono 路由（`Origin`/CSRF/Rate Limit 门禁 + Web API + OAuth 端点 + Static Assets）与无状态 Streamable HTTP MCP 适配层 | `createApp(deps)` → `fetch(Request): Promise<Response>` | 组合上述 6 个 Module（跨模块写收敛进单命令 `db.batch()`） |

### 5.2 核心测试 Seam 提案（供 `to-spec` 前确认）

> 原则：在最高单一外部 Seam 上验证端到端行为（*The interface is the test surface*），确保测试底座保真于真实 Cloudflare D1 语义；不为本地可替代的 D1 制造假 Repository Seam。

1. **主外部测试 Seam（1 个）**：Worker HTTP / MCP 统一入口 `createApp(deps).fetch(request)`。
   - **保真底座**：运行于 **workerd / Miniflare（Wrangler 本地 D1 binding）**，执行仓库真实增量迁移 SQL 与真实 `db.batch()`，直接验证外键复合约束、D1 禁止 `BEGIN/COMMIT` 语义、乐观锁并发冲突整批回滚（零副作用）与跨模块单命令不变量（**禁止**测试先写模块 A 再另起调用模块 B 绕过原子提交）。
2. **3 个真实外部 Port / Adapter（领域测试用 Fake + 独立 Adapter 契约测试）**：
   - **`ObjectStoragePort`**：
     - 领域测试用内存 Fake 验证空间隔离、配额预占、ticket 单次幂等认领、魔数拒收与过期 GC；
     - 独立 **R2 Adapter 契约测试**针对真实 Cloudflare R2 验收 SigV4 签名、浏览器实际 `Content-Length` 强校验、`If-None-Match: *` 防覆盖及 R2 浏览器 CORS。
   - **`ExternalOAuthPort`**：
     - 领域测试用可控内存 Fake IdP 验证首次注册、邀请码原子核销、一次性 `state`/OIDC `nonce` 校验与既有用户登录；
     - 独立 **IdP Adapter 契约测试**验收真实 GitHub/Google OAuth 回调与 MCP `/.well-known/*` + RFC 8707 Discovery 互通。
   - **`ClockPort`**：
     - 生产为系统时钟，测试为可推进虚拟时钟，覆盖空间时区跨日与夏令时（DST）边界、OAuth Code / Refresh / Upload Ticket / PUT URL 过期、资产持有天数与消耗品周期推算。
3. **明确拒绝的假 Seam**：不抽 DAO/Repository 接口、不 Mock SQL、不用普通内存 SQLite 替代 D1 binding 作为最终验收底座。

---

## 6. 高内聚 MCP 深工具清单（14 个）

所有工具通过无状态 Streamable HTTP MCP 暴露，校验 `aud = MCP_RESOURCE_URI`、`scope` 与实时 `space_members`，均接受可选 `space_id`（缺省取用户默认 **Space**）：

| # | 工具名 | 所需 Scope | 业务意图与核心输入 | 核心输出与副作用 |
| --- | --- | --- | --- | --- |
| 1 | `list_spaces` | `ledger:read` | 查询当前用户有 **Membership** 的全部 **Space** | 返回空间列表（id、类型、名称、角色、本位币、是否锁定、时区、是否默认） |
| 2 | `set_default_space` | `ledger:write` | 切换当前用户默认 **Space**（`space_id`） | 实时校验成员资格后更新默认空间 |
| 3 | `manage_ledger_dictionaries` | `ledger:read/write` | 查询/创建/归档两层账户（渠道/资金账户、可选余额快照）与二级分类 | 校验账户种类与两层分类约束，返回最新字典 |
| 4 | `record_purchase` | `ledger:write` | 单笔或合并支付入账（`idempotency_key`、渠道/资金账户、外部单号、原币/结算币/本位币、订单与明细、可选关联资产/消耗品、可选请求上传票据） | 命令级幂等；单批原子完成 Payment 原地复用、未冻结明细最大余数分摊、首笔冻结本位币、差异标 `needs_review` 及可选单次上传链接 |
| 5 | `record_refund` | `ledger:write` | 按 `order_item_id` 记录全额或部分退款（`idempotency_key`、原币退款额、实收本位币、日期、资产全退是否退回） | 单批原子校验原币上限、记显式汇差 `fx_gain_loss_base_cents`、冻结原明细、联动资产成本/退货与多报销单 LIFO 超额状态重算 |
| 6 | `record_transfer` | `ledger:write` | 记录同空间内两 **Funding Account** 间内部流转（`idempotency_key`） | 命令级幂等写入 `transfers`，不计收支 |
| 7 | `query_ledger` | `ledger:read` | 多维检索流水/订单/明细与待核对队列（时间、分类、账户、付款人、会计类型、`reconcile_status`、关键词） | 返回分页结构化流水及明细拆解 |
| 8 | `get_spending_summary` | `ledger:read` | 按空间本位币汇总收支报表（区间、维度、报销扣减口径开关、`exclude_needs_review`） | 返回明细级净支出、单列 `fx_gain_loss_base_cents` 与 `needs_review` 计数/金额提示 |
| 9 | `resolve_review_item` | `ledger:write` | 修正待核对条目（补齐未冻结明细、重算分摊、改分类/归属、或对冻结明细执行显式 `allocation_adjustments`） | 单批原子校验差额与退款下限后更新 `reconcile_status` |
| 10 | `manage_reimbursement` | `ledger:read/write` | 创建/编辑报销单与拆分申报额、提交、记录部分/全额打款、登记 `reimbursement_adjustments` 冲抵或查询报销清单 | 校验非超额申报、维护实付/超额/二次退款重开状态机 |
| 11 | `manage_asset` | `ledger:read/write` | 固定资产建档（关联订单明细或旧物补录）、更新状态（闲置/出售/报废/退货）与指标查询 | 返回资产列表及保修/日均持有成本（未知成本为 `null`） |
| 12 | `manage_consumable` | `ledger:read/write` | 消耗品建档、补货/开封/用完/盘点日志（带 `idempotency_key`）及库存周期查询 | 单批原子维护未开封库存、单件在用约束、平均周期与预计耗尽日 |
| 13 | `request_attachment_upload` | `ledger:read/write` | 为指定实体申请短时单次上传票据或列出实体已有附件摘要 | 远程 MCP 返回一次性上传页链接（不含二进制，不写日志），不接收 Base64 |
| 14 | `manage_import_batch` | `ledger:read/write` | 查询历史 CSV 导入批次状态、确认提交草稿或对 `draft` 批次执行冲突感知原子回滚 | 返回批次统计、可定位冲突清单或原子撤销确认 |

---

## 7. 极简 Web 看板与附件直传安全时序

### 7.1 极简 Web 看板 5 个页面

1. **收支总览与筛选**：月度/区间本位币净支出、二级分类占比、汇差单列、报销扣减口径切换（`已提交+已打款` / `仅已打款`）、`needs_review` 提示徽标与排除开关、按付款人/账户/分类/会计类型筛选。
2. **待核对队列**：集中展示分摊差额、估算明细、`draft/submitted` 超额报销告警、已打款 `over_reimbursed` 冲抵提醒与 `draft` 导入批次；支持行内修正或显式审计调整。
3. **报销单管理与发票直传**：报销单全状态看板、按 `order_items` 勾选拆分与部分打款登记、`cash_return` / `next_claim_offset` 冲抵登记，以及通过浏览器直传 R2 Presigned URL 挂载/预览小票与发票。
4. **资产与消耗品清单**：固定资产保修倒计时、日均持有成本与出售/报废/退货登记；消耗品未开封库存、一键「开封/用完」与预计耗尽提醒。
5. **空间与系统设置**：个人/家庭空间切换与创建、成员与角色管理、邀请码管理、两层账户与二级分类维护、PAT 创建与即时吊销、一键导出全量 JSON+CSV、空间解散触发。

### 7.2 附件原子认领、防覆盖直传与 GC 时序

```mermaid
sequenceDiagram
    actor User as 用户 / 本地 Agent / iOS 快捷指令
    participant MCP as 远程 MCP 客户端
    participant Worker as Cloudflare Worker (Hono)
    participant D1 as Cloudflare D1
    participant R2 as Cloudflare R2

    Note over User,R2: 路径 A：远程 MCP 触发短时单次 Web 上传（须登录本人 Web Session）
    MCP->>Worker: request_attachment_upload(target)
    Worker->>D1: 校验 space_members & 目标同空间存在，写入 upload_tickets(短时 15m)
    Worker-->>MCP: 返回 /upload?ticket=...（客户端与服务端不记录查询串日志）
    User->>Worker: 打开 /upload（校验本人 Web Session；前端 replaceState 清 URL + no-referrer）
    User->>Worker: POST /api/web/files/presign-by-ticket (CSRF + 元数据)
    Worker->>D1: 单次 db.batch(): 校验 ticket + 认领唯一 claimed_file_id + 校验 active+未过期 pending 配额 -> 写 files(pending)
    Note right of D1: 同 ticket 重试直接返回同一 pending file_id 与预占，绝不重复建记录
    Worker-->>User: 返回短时 R2 Presigned PUT URL (TTL=5m, 绑定 key/Content-Length/If-None-Match:*)
    User->>R2: HTTP PUT（带 Content-Length 与 If-None-Match:*，防覆盖）
    R2-->>User: 200 OK
    User->>Worker: POST /api/web/files/{file_id}/confirm (重鉴权)
    Worker->>R2: HEAD 验真实字节数 + Range(0-4095) 验魔数与白名单 MIME
    Worker->>D1: 单次 db.batch(): 校验 files 未过期 -> 置 active + 写复合 FK file_links + 置 ticket.used_at
    Worker-->>User: 上传确认完成

    Note over User,R2: 路径 B：本地 Agent / iOS 快捷指令走 PAT 直传
    User->>Worker: POST /api/files/presign (Bearer PAT + 目标与元数据)
    Worker->>D1: 单次 db.batch(): 校验 PAT/space_members/目标/配额 -> 写 files(pending)
    Worker-->>User: 返回短时 Presigned PUT URL (TTL=5m)
    User->>R2: HTTP PUT 直传原图
    User->>Worker: POST /api/files/{file_id}/confirm (Bearer PAT 重鉴权 + 魔数校验)
    Worker->>D1: 置 active + 写 file_links

    Note over User,R2: 路径 C：下载/预览与过期 GC
    User->>Worker: GET /api/files/{file_id}/download-url (Cache-Control: no-store, no-referrer)
    Worker->>D1: 实时校验当前用户对 file.space_id 的成员资格
    Worker-->>User: 返回短时 Presigned GET URL (TTL=2m，说明到期前存在固有撤权窗口)
    User->>R2: HTTP GET 直下原图
    Note over Worker,R2: 定时 GC 仅在 now > put_url_expires_at + grace 后原子置 files=expired 并经 file_gc_jobs 幂等删除 R2
```

> 防覆盖兜底说明：若 R2 Adapter 契约测试发现特定浏览器 CORS 场景对签名 `If-None-Match: *` 存在兼容限制，confirm 阶段将对象在 R2 内部复制到不可变定稿键 `final/{space_id}/{file_id}` 并立即将暂存键入队 `file_gc_jobs`，确保已签 PUT URL 永远无法篡改已确认文件内容。

---

## 8. 4 阶段垂直切片路线图与 Ticket 草案（16 个 Tracer-Bullet Tickets）

遵循 `to-tickets` 垂直切片规范：每个切片切穿增量迁移、深模块逻辑、HTTP/MCP 接口、对应增量 UI 与真实本地 D1 binding Seam 测试，体量适配单次上下文窗口，依赖图无漏边、无传递冗余边。

### Phase 1：底座、认证、字典、日常记账与总览闭环

1. **T1：工程脚手架、健康检查与本地 D1 Binding Seam 底座**
   - **Blocked by**：None（可立即启动）
   - **交付行为**：搭建 Cloudflare Workers + Hono + TypeScript + 静态前端骨架与脱敏模板（`wrangler.example.jsonc` / `.dev.vars.example`）；落地迁移 runner、`system_state`、`_batch_guard` 基线与 `/healthz`；建立基于 workerd/Miniflare 本地 D1 binding + `ClockPort` 的 Seam 测试套件并实测演示乐观锁并发冲突与失败整批回滚。
2. **T2：管理员首启初始化、邀请码注册、第三方 OAuth 登录与 Space-first 多空间底座**
   - **Blocked by**：T1
   - **交付行为**：增量迁移用户/身份/空间/成员/邀请码/登录状态/Session 表；打通原子首启、邀请码原子核销、GitHub/Google OAuth（`state` + OIDC `nonce` + `ExternalOAuthPort` 契约测试）与同源 CSRF Web Session；自动建 **Personal Space**、创建/加入 **Household Space**、全请求 `space_members` 实时隔离与 Web 设置页空间/成员管理。
3. **T3：个人 PAT 鉴权与无状态 Streamable HTTP MCP 基础网关**
   - **Blocked by**：T2
   - **交付行为**：增量迁移 PAT 表；交付 Web PAT 创建与即时吊销 UI；上线无状态 Streamable HTTP MCP 端点（含 `Origin` 校验、401 `WWW-Authenticate`、凭证路径作用域矩阵）并端到端跑通 `list_spaces` / `set_default_space`。
4. **T4：OAuth 2.1（PKCE S256 + RFC 8707 Resource + D1 原子 DCR 与 Refresh 家族）**
   - **Blocked by**：T3
   - **交付行为**：增量迁移 OAuth 客户端/授权码/刷新家族/刷新令牌表；实现 RFC 9728 `/.well-known/oauth-protected-resource` 与 `oauth-authorization-server`、边缘限流 + D1 全局容量门禁 DCR（含安全闲置回收与 `preregistered` 恢复路径）、S256 一次性授权码、Refresh 家族原子轮换与复用整族吊销、JWT（`iss`/`aud`/`scope`/`tv`）接入 `/mcp` 及 Discovery 契约测试。
5. **T5：两层账户字典、二级分类与内部资金流转**
   - **Blocked by**：T3
   - **交付行为**：增量迁移 `accounts`、`categories`、`transfers`、`idempotency_records`（含复合外键、账户种类匹配、`funding_subtype IS NOT NULL` 与 2 层无环分类约束）；新空间自动初始化默认中文二级分类；交付 `manage_ledger_dictionaries` / `record_transfer` MCP 工具与 Web 设置页字典管理。
6. **T6：单笔可靠入账、多币种整数比率折算与空间时区回填**
   - **Blocked by**：T5
   - **交付行为**：增量迁移 `payments`、`orders`、`order_items`（全 `STRICT` + 复合外键）；交付单笔 `record_purchase`：命令级幂等短路/异载荷冲突、默认 `order_item` 自动生成、BigInt 整数比率多币种折算、首笔入账冻结 `base_currency`、空间时区 `*_on` 日期回填与完整 `ON CONFLICT` 契约。
7. **T7：合并支付幂等勾稽、分摊冻结重算与明细级退款（含显式汇差）**
   - **Blocked by**：T6
   - **交付行为**：增量迁移 `refunds`、`allocation_adjustments`；交付合并支付原地复用 `payment.id`、未冻结明细确定性最大余数重算、下游冻结保护与显式审计调整、支付币与本位币双向守恒、差异/估算自动标 `needs_review` 及 `record_refund`（原币退款上限校验 + 本位币显式汇差 `fx_gain_loss_base_cents`）。
8. **T8：多维流水查询、本位币收支汇总与 Web 收支总览页**
   - **Blocked by**：T7
   - **交付行为**：交付 `query_ledger` / `get_spending_summary` MCP 工具（默认纳入 `needs_review` 并提示计数/金额，支持排除筛选，单列汇差，预留报销扣减口径开关）与 Web「收支总览与筛选」页面，完成 Phase 1 端到端闭环。

### Phase 2：垫付报销、R2 附件直传与待核对队列

9. **T9：垫付报销拆分、部分打款、退款超额冲抵状态机与 Web 报销基础页**
   - **Blocked by**：T8
   - **交付行为**：增量迁移 `reimbursements`、`reimbursement_items`、`reimbursement_adjustments`；实现申报/实付分离、按明细 LIFO 跨报销单超额归属、二次退款重开 `over_reimbursed`、`draft/submitted` 超额标记、单命令原子联动 `record_refund`、`get_spending_summary` 两口径实装、`manage_reimbursement` MCP 工具与可操作的 Web 报销管理页。
10. **T10：R2 Presigned 附件直传直下、原子单次 Ticket、配额预占与 GC 闭环**
    - **Blocked by**：T4, T9
    - **交付行为**：增量迁移 `files`、`file_links`（显式多目标复合 FK）、`upload_tickets`、`file_gc_jobs`；交付 `ObjectStoragePort` 与真实 R2 Adapter 契约测试（SigV4 + `Content-Length` + `If-None-Match: *` + CORS）；实现 ticket 原子单次认领与 `active + unexpired pending` 配额预占、confirm 重鉴权与魔数校验、PUT 过期后幂等 GC、`request_attachment_upload` MCP 工具及 Web 报销/订单页增量接入发票直传与预览。
11. **T11：待核对队列闭环（MCP 修正工具 + Web 审核页）**
    - **Blocked by**：T9
    - **交付行为**：交付 `resolve_review_item` MCP 工具与 Web「待核对队列」页面，统一处理分摊差额、估算明细补齐、冻结明细审计调整与超额报销提醒。

### Phase 3：固定资产与日用消耗品

12. **T12：固定资产建档、退货/处置、保修与日均持有成本**
    - **Blocked by**：T7
    - **交付行为**：增量迁移 `assets`；实现关联 `asset_purchase` 与旧物补录（成本 `NULL` 区分 0 元）、部分退款调减成本与全退 `returned` 生命周期、出售/报废必填 `disposed_on`、日均持有成本计算（不污染日常收支）、`manage_asset` MCP 工具与 Web 资产清单页。
13. **T13：日用消耗品库存、开封/用完日志与耗尽周期推算**
    - **Blocked by**：T6
    - **交付行为**：增量迁移 `consumables`、`consumable_logs`；实现购入即计日常支出且开封/用完不二次计费、未开封库存与单件在用事件机（拒绝无库存 open、重复 open、无 open finish 与时间逆序）、命令幂等键、平均周期与预计耗尽日推算、`manage_consumable` MCP 工具与 Web 消耗品清单页。

### Phase 4：历史导入、全量导出与备份恢复演练

14. **T14：历史账单单源 CSV 草稿导入 CLI、批次审核与冲突感知原子回滚**
    - **Blocked by**：T11, T12, T13
    - **交付行为**：增量迁移 `import_batches`；交付首个主流渠道 CSV 本地清洗导入 CLI（单批 ≤ 200 行自动分批经 PAT 写入 `draft`）；实现仅 `draft` 可物理撤销且原子检测手工编辑/跨批次 Payment/下游引用冲突、`manage_import_batch` MCP 工具与 Web 批次审核/确认/回滚页。
15. **T15：扩展多渠道历史账单 CSV 解析器（微信 / 支付宝 / 淘宝 / 银行）**
    - **Blocked by**：T14
    - **交付行为**：复用已验证的导入批次契约补齐其余主流渠道 CSV 解析器、去重键映射与合成脱敏夹具回归测试。
16. **T16：全量数据导出（JSON+CSV）、空间解散 GC 与 D1/R2 备份恢复演练模板**
    - **Blocked by**：T10, T12, T13
    - **交付行为**：交付 Web 设置页一键导出空间全量 JSON+CSV、空间解散（`status = 'deleting'` + `file_gc_jobs` 异步清理与顺序安全删除）、脱敏的 D1 定期 SQL 备份 + R2 原件清单同步脚本、定时工作流模板及可执行的本地恢复演练验证脚本。
