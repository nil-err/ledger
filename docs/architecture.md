# Ledger 技术架构蓝图

本文档沉淀 `nil-err/ledger` 经多轮需求访谈与两轮独立架构评审后的完整技术蓝图，涵盖系统架构、认证与浏览器安全边界、D1 原子并发契约、完整 `STRICT` SQLite Schema（按分期迁移前缀可独立运行）、核心状态机与计算口径、深模块边界与测试 Seam、14 个 MCP 深工具契约、极简 Web 看板职责及 4 阶段 16 个垂直切片交付路线图。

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
  - 全系统金额与汇率比率统一使用整数存储（SQLite `STRICT` `INTEGER` 且受限于 JS 安全整数范围 `[-9007199254740991, 9007199254740991]`）。跨币种折算与分摊在 Worker 内部使用 `BigInt` 整数比率精确运算，验证结果落入 JS 安全整数范围后转回 `number` 传入 D1 binding（不直接向 D1 binding 传 `BigInt`）。
  - 每个 **Space** 配置独立 **Base Currency**（默认 `CNY`；产生首笔账务记录时同批冻结 `base_currency_locked = 1`）与默认 IANA 时区（默认 `Asia/Shanghai`，写入前按 `Intl.DateTimeFormat` 校验合法性）。
  - **日期与时间戳命名与严格解析约定**：
    - 业务本地日期统一命名为 `*_on`（如 `paid_on`、`ordered_on`、`refunded_on`、`transferred_on`、`purchased_on`、`opened_on`、`finished_on`、`occurred_on`、`settled_on`、`disposed_on`），格式 `YYYY-MM-DD`，省略时按空间当前 IANA 时区回填，严禁使用 UTC 日期直接回填。**空间修改默认时区仅影响后续新记账与相对“今日”的计算，绝不追溯改写历史 `*_on` 本地日期。**
    - 审计时间戳统一命名为 `*_at`，存储固定 3 位毫秒精度的 UTC ISO-8601 字符串且以 `Z` 结尾（`YYYY-MM-DDTHH:MM:SS.sssZ`）。
    - **应用层严格校验**：DDL 中的 `GLOB` / `LIKE '%Z'` 仅作粗粒度形态兜底；应用层写入前必须对全部 `*_on` 做严格公历合法性校验（如拒绝 `2026-02-30`、月份 `13`）并对全部 `*_at` 归一化为固定 24 字符毫秒精度 UTC `Z` 文本，保证文本字典序比较与时间序严格一致。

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
        APISurface["HTTP / Web API Surface<br/>(REST + OAuth 2.1 + Admin + Presign)"]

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

1. **首启初始化（部署者密钥门禁）与邀请码原子核销**：
   - **首启初始化**：必须校验请求携带的部署环境变量 `BOOTSTRAP_SECRET`（恒定时间比对，拒绝未授权首启），校验通过后才使用单例表 `system_state(singleton = 1)` 作为原子锁，在单次 `db.batch()` 内同时写入 `system_state(1)`、首位管理员 **User**、其 **Personal Space** 与 **Membership**；引导密钥授权一次浏览器绑定的外部登录。回调在首启批内同时创建第三方身份和 Web Session。并发或二次初始化由 `_batch_guard` 与单例主键阻止。首启成功后该入口永久关闭，推荐部署者在完成初始化后立即移除 `BOOTSTRAP_SECRET`。
   - **邀请码原子核销**：所有注册写入（邀请码递增 + 目标空间活跃校验 + 用户 + Identity + 个人空间 + 家庭空间成员 + 核销日志）必须在**同一次 `db.batch()`** 内按以下顺序完成：
     1. 条件递增并打本次唯一 `attempt_token`：
        `UPDATE invite_codes SET used_count = used_count + 1, last_write_token = :attempt_token WHERE id = :id AND revoked_at IS NULL AND expires_at > :now AND used_count < max_uses;`
     2. 紧接 `_batch_guard` 联合断言本次确已递增且（若为家庭空间邀请码）目标空间仍处于 `active`：
        ```sql
        INSERT OR REPLACE INTO _batch_guard(id, ok) VALUES (1,
          EXISTS(SELECT 1 FROM invite_codes WHERE id = :id AND last_write_token = :attempt_token)
          AND (
            (SELECT space_id FROM invite_codes WHERE id = :id) IS NULL
            OR EXISTS(
              SELECT 1 FROM invite_codes ic JOIN spaces s ON s.id = ic.space_id
              WHERE ic.id = :id AND s.status = 'active'
            )
          )
        );
        ```
     3. 依次写入 `users`、`user_identities`、个人 `spaces`、`space_members`（及邀请码绑定的家庭空间成员）、回填 `users.default_space_id` 与 `invite_code_redemptions`。
     - 竞争最后一次名额、已耗尽、已过期、已吊销或目标家庭空间已进入 `deleting` 时，步骤 2 触发 `CHECK (ok = 1)` 失败并整批回滚，**零残余用户、空间或成员**。
2. **MCP OAuth 2.1 + PKCE (S256) + RFC 8707 资源绑定**：
   - 固定规范 MCP 资源 URI：`MCP_RESOURCE_URI = "${PUBLIC_ORIGIN}/mcp"`（不含尾部斜杠与查询串）。
   - `/.well-known/oauth-protected-resource` 按 RFC 9728 返回 `resource`、`authorization_servers`、`scopes_supported`（`ledger:read`、`ledger:write`）、`bearer_methods_supported: ["header"]`。
   - `/.well-known/oauth-authorization-server` 返回授权服务器元数据，声明 `code_challenge_methods_supported: ["S256"]` 与受支持端点。
   - `/mcp` 未认证或令牌无效返回 `401 Unauthorized` + `WWW-Authenticate: Bearer resource_metadata="${PUBLIC_ORIGIN}/.well-known/oauth-protected-resource", error="invalid_token"`；scope 不足返回 `403 Forbidden` + `WWW-Authenticate: Bearer error="insufficient_scope", scope="..."`。
   - `/oauth/authorize` 强制 `code_challenge_method=S256`、`resource == MCP_RESOURCE_URI`、精确匹配已注册 `redirect_uri`。
   - 无状态签名 JWT Access Token（有效期 15 分钟）强制包含并校验：`iss`、`aud`（必须严格等于 `MCP_RESOURCE_URI`）、`sub`（`user_id`）、`cid`（`client_id`）、`scope`、`iat`、`exp`、`jti`、`tv`（`users.token_version`）。**绝不携带 `space_id`**。
3. **授权码一次性消费与单向 Refresh 家族原子轮换（RFC 9700）**：
   - **授权码兑换（`/oauth/token`, `grant_type=authorization_code`）**：校验注册 `client_id`、`redirect_uri`、`resource == MCP_RESOURCE_URI`、`scope` 与 S256 `code_verifier` 后，在同一 `db.batch()` 内：① 先 `INSERT INTO oauth_refresh_families(family_id, ...)`；② 条件更新 `UPDATE oauth_auth_codes SET used_at = :now, used_attempt_id = :aid, issued_family_id = :fid WHERE code_hash = :h AND client_id = :cid AND redirect_uri = :ruri AND resource = :res AND expires_at > :now AND used_at IS NULL`；③ `_batch_guard` 断言 `EXISTS(SELECT 1 FROM oauth_auth_codes WHERE code_hash = :h AND used_attempt_id = :aid)`；④ 插入该家族首个根 `oauth_refresh_tokens(parent_token_id = NULL)`。
   - **授权码重放吊销**：若读取发现 `oauth_auth_codes.used_at IS NOT NULL`，立即依据 `issued_family_id` 原子吊销该次兑换创建的整个 Refresh 家族与全部令牌并返回 `400 invalid_grant`。
   - **单向 Refresh 轮换（`grant_type=refresh_token`）**：`oauth_refresh_tokens` **仅保留单向 `parent_token_id TEXT UNIQUE`**（移除双向 `replaced_by_token_id` 彻底杜绝插入前立即 FK 失败与双向 RESTRICT 死锁；SQLite `UNIQUE(parent_token_id)` 允许多条根令牌 `NULL`，同时全局保证每个非空父令牌最多 1 个继任）。正常轮换在同一 `db.batch()` 内按严格顺序执行：
     1. 条件消费旧令牌（绑定 `client_id`、`family_id`、`resource`、`scope`）：
        `UPDATE oauth_refresh_tokens SET consumed_at = :now, last_write_token = :aid WHERE id = :old_id AND client_id = :cid AND family_id = :fid AND resource = :res AND scope = :scope AND consumed_at IS NULL AND revoked_at IS NULL AND expires_at > :now;`
     2. `_batch_guard` 断言旧令牌已由本次消费且所属家族未吊销、参数匹配：
        `INSERT OR REPLACE INTO _batch_guard(id, ok) VALUES (1, EXISTS(SELECT 1 FROM oauth_refresh_tokens t JOIN oauth_refresh_families f ON f.family_id = t.family_id WHERE t.id = :old_id AND t.last_write_token = :aid AND f.client_id = :cid AND f.resource = :res AND f.scope = :scope AND f.revoked_at IS NULL));`
     3. 插入唯一继任令牌 `INSERT INTO oauth_refresh_tokens(..., parent_token_id = :old_id, ...)`（并发第二路即便绕过也会被 `UNIQUE(parent_token_id)` 硬件拦停）。
   - **复用检测与统一两阶段家族清理（与 DCR 共用规则）**：若已消费令牌被二次提交（含并发重试），立即原子更新 `oauth_refresh_families.revoked_at = :now` 与该家族全部 `oauth_refresh_tokens.revoked_at = :now` 并拒绝后续刷新。过期/已吊销家族清理统一遵循两阶段保留契约：
     - **阶段 A（重放保留期内仅回收令牌）**：当家族已过期/吊销、但其关联已兑换 `oauth_auth_codes` 仍在 7 天重放定位保留期内时，仅同批执行 `UPDATE oauth_refresh_tokens SET parent_token_id = NULL WHERE family_id = :fid` → `DELETE FROM oauth_refresh_tokens WHERE family_id = :fid`，**保留 `oauth_refresh_families` 与 `oauth_auth_codes`** 以支撑授权码重放检测。
     - **阶段 B（保留期满后整组回收）**：当关联授权码与历史令牌均已满 7 天保留期后，在同一 `db.batch()` 内按严格外键顺序先删授权码再删令牌与家族：`DELETE FROM oauth_auth_codes WHERE issued_family_id = :fid` → `UPDATE oauth_refresh_tokens SET parent_token_id = NULL WHERE family_id = :fid` → `DELETE FROM oauth_refresh_tokens WHERE family_id = :fid` → `DELETE FROM oauth_refresh_families WHERE family_id = :fid`（彻底避免触碰 `oauth_auth_codes.issued_family_id ON DELETE RESTRICT`）。
4. **DCR（`/oauth/register`）防滥用、无活跃凭证清理与容量恢复**：
   - **两层防护**：Cloudflare Workers Rate Limiting binding（边缘近似滤流）+ D1 原子全局容量门禁（默认动态上限 `MAX_DYNAMIC_OAUTH_CLIENTS = 100`，`_batch_guard` 断言动态客户端数未超上限）。
   - **注册体硬约束**：请求体 ≤ 8 KiB；`redirect_uris` 1–5 个且必须精确匹配（无通配符、无 fragment），仅允许 `https://` 或本机 loopback（`http://127.0.0.1` / `http://[::1]` / `http://localhost`）；仅公共客户端（`token_endpoint_auth_method = 'none'`，`grant_types` 须为 `["authorization_code", "refresh_token"]` 子集）。
   - **安全有序回收（复用上述阶段 B）**：对 `registration_type = 'dynamic'`、闲置超 30 天、无任何未过期授权码与未吊销未过期刷新令牌、且全部历史凭证均已过 7 天保留窗口的客户端，在同一 `db.batch()` 内：① `_batch_guard` 复核其确无活跃凭证与未满保留期授权码；② `DELETE FROM oauth_auth_codes WHERE client_id = :cid` → `UPDATE oauth_refresh_tokens SET parent_token_id = NULL WHERE client_id = :cid` → `DELETE FROM oauth_refresh_tokens WHERE client_id = :cid` → `DELETE FROM oauth_refresh_families WHERE client_id = :cid`；③ `DELETE FROM oauth_clients WHERE client_id = :cid` 释放动态名额（绝不误伤仍有活跃凭证的客户端，也不撞上 RESTRICT）。
   - **容量耗尽恢复**：管理员经 `/api/admin/*`（Web Session + `is_admin = 1` + CSRF）可查看并手工清理闲置动态客户端、关闭公网 DCR 开关或创建免配额的 `registration_type = 'preregistered'` 客户端。

### 2.3 凭证路径与作用域矩阵（含 `/api/admin/*`）

| 凭证类型 | 签发/吊销机制 | 允许访问路径 | 明确禁止 / 门禁规则 |
| --- | --- | --- | --- |
| **OAuth 2.1 JWT** | 无状态签名 JWT（15m），强校验 `iss` / `aud = MCP_RESOURCE_URI` / `scope` / `tv` | 仅 `/mcp`（按 `ledger:read` / `ledger:write` 放行） | 禁止访问 `/api/web/*`、`/api/admin/*`、`/api/files/*`、`/api/imports/*`；禁止管理 PAT、邀请码、成员与解散空间 |
| **PAT** | D1 存 SHA-256 哈希，Web 即时吊销（实时查 `revoked_at IS NULL`） | `/mcp`、`/api/files/presign`、`/api/files/:id/confirm`、`/api/files/:id/download-url`、`/api/imports/*`、`/api/export` | 受 `scopes_json` 约束；禁止访问 `/api/web/*` 与 `/api/admin/*`（一律 403）；禁止管理 PAT、变更 `owner`、生成邀请码或解散空间 |
| **Web Session** | 第三方 OAuth 登录签发，D1 `web_sessions` 存哈希，立即吊销 | `/api/web/*`、`/oauth/authorize` 同意页、`/upload` 票据上传、`/api/admin/*`（额外要求 `users.is_admin = 1`） | 所有写操作强制通过同源 + Fetch Metadata + CSRF 校验；空间管理与解散额外校验 `space_members.role = 'owner'` 与 `users.token_version` |

### 2.4 浏览器与传输侧安全边界

- **MCP `Origin` 校验**：`/mcp` 按 MCP Streamable HTTP Transport 规范校验 `Origin` 头；允许无 `Origin` 的非浏览器原生客户端；若携带 `Origin` 但不在受信任白名单（`PUBLIC_ORIGIN` 及显式配置的受信任客户端源）内则拒绝 `403`。
- **Web Session 全路径 CSRF 防护（含 `/api/web/*`、`/api/admin/*`、`/oauth/authorize` 表单提交）**：
  - Session Cookie 使用 `HttpOnly; SameSite=Lax; Path=/`，在 HTTPS 下额外使用 `Secure` 和 `__Host-` 前缀。
  - 所有 Web Session 状态变更请求（`POST`/`PUT`/`PATCH`/`DELETE`）必须同时通过以下三条独立校验（独立规则、禁止混写）：
    1. **Origin 精确匹配**：必须携带 `Origin` 请求头且 `Origin === PUBLIC_ORIGIN`；
    2. **Fetch Metadata 校验**：必须携带 `Sec-Fetch-Site`，其值必须严格等于 `same-origin`；
    3. **会话绑定 CSRF Token**：请求头 `X-CSRF-Token` 的哈希必须匹配当前有效 `web_sessions.csrf_token_hash`。
  - 集成测试必须同时覆盖 `/api/web/*` 与 `/api/admin/*` 的跨源/缺 CSRF 拒绝用例。
- **外部 IdP 登录回调防重放**：发起 GitHub / Google 登录前在 D1 `oauth_login_states` 写入 10 分钟有效的 `state_hash`、PKCE `pkce_verifier` 及（Google OIDC）`nonce_hash`，并绑定短时 `HttpOnly; Secure; SameSite=Lax` Cookie；回调时在单次原子提交中以 `used_attempt_id` + `_batch_guard` 一次性消耗 `state_hash` 并校验 OIDC `id_token` 的 `nonce`、`iss`、`aud`、`exp`。
- **CORS 策略**：`/api/web/*` 与 `/api/admin/*` 严格同源，不下发跨源凭据头；R2 Bucket CORS 仅放行精确 `PUBLIC_ORIGIN` 的 `PUT` / `GET` 与显式 `AllowedHeaders: ["Content-Type", "Content-Length", "If-None-Match"]`。

### 2.5 Space-first 实时权限、写入屏障与历史成员归属

1. 入口鉴权解析出 `user_id` 与目标 `space_id`（入参优先，否则回退 `users.default_space_id`）。
2. **最终写入屏障（Closing TOCTOU）**：不仅在请求入口检查 `space_members` 与 `spaces.status = 'active'`，**所有空间内写命令在最终提交的 `db.batch()` 内都必须附带 `_batch_guard` 断言**：
   `EXISTS(SELECT 1 FROM spaces s JOIN space_members sm ON sm.space_id = s.id WHERE s.id = :space_id AND s.status = 'active' AND sm.user_id = :actor_id)`（管理操作附加 `AND sm.role = 'owner'`），彻底消除「读 `active` 后空间开始解散再落盘写入」的竞态窗口。新用户凭家庭邀请码注册时尚无 `Membership`，按 §2.2 在邀请码核销同批单独执行目标空间 `spaces.status = 'active'` 断言。
3. **成员角色归属写入校验与历史保留**：写入或修改 `payments.payer_user_id`、`reimbursements.claimant_user_id` 时在同批 `_batch_guard` 中校验该用户当前属于 `space_members(space_id, user_id)`；成员后续退出或被移除后，历史记录完整保留其 `user_id`（外键指向 `users(id) ON DELETE RESTRICT`）。

---

## 3. 完整 D1 SQLite `STRICT` Schema 蓝图（按增量迁移前缀对齐）

> 说明：以下 5 段 DDL 严格按增量迁移依赖顺序编排（每张表标注所属 Ticket `-- [Migration: T<N>]`），既可整体执行，也保证任意分期前缀（如 `T1..T5`、`T1..T10`、`T1..T12`、`T1..T13`）均可独立建表并完成首个真实写入，绝不出现缺失父表的 `no such table` 错误。全表启用 `STRICT`、`PRAGMA foreign_keys = ON`，空间内引用一律使用复合外键 `(space_id, ref_id)`，财务历史表一律 `ON DELETE RESTRICT`。

### 3.1 底座、身份、OAuth 2.1 与多空间表（T1–T4）

```sql
PRAGMA foreign_keys = ON;

-- [Migration: T1] 系统首启单例锁与 D1 db.batch() 原子卫语句哨兵
CREATE TABLE system_state (
  singleton INTEGER PRIMARY KEY CHECK (singleton = 1),
  initialized_at TEXT NOT NULL CHECK (initialized_at LIKE '%Z')
) STRICT;

CREATE TABLE _batch_guard (
  id INTEGER PRIMARY KEY CHECK (id = 1),
  ok INTEGER NOT NULL CHECK (ok = 1)
) STRICT;

-- [Migration: T2] 用户、第三方身份、空间、成员、邀请码、登录态与 Web Session
CREATE TABLE users (
  id TEXT PRIMARY KEY,
  display_name TEXT NOT NULL,
  is_admin INTEGER NOT NULL DEFAULT 0 CHECK (is_admin IN (0, 1)),
  default_space_id TEXT,                                 -- 指向 spaces(id)，首启/注册同批回填
  token_version INTEGER NOT NULL DEFAULT 1 CHECK (token_version >= 1),
  created_at TEXT NOT NULL CHECK (created_at LIKE '%Z'),
  updated_at TEXT NOT NULL CHECK (updated_at LIKE '%Z'),
  FOREIGN KEY (default_space_id, id) REFERENCES space_members(space_id, user_id) ON DELETE RESTRICT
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
  last_write_token TEXT NOT NULL DEFAULT '',             -- 原子核销条件更新令牌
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
  nonce_hash TEXT,                                       -- Google OIDC 必填
  pkce_verifier TEXT NOT NULL,
  cookie_binding_hash TEXT NOT NULL,
  bootstrap INTEGER NOT NULL DEFAULT 0 CHECK (bootstrap IN (0, 1)),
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
  token_version INTEGER NOT NULL CHECK (token_version >= 1),
  expires_at TEXT NOT NULL CHECK (expires_at LIKE '%Z'),
  revoked_at TEXT CHECK (revoked_at IS NULL OR revoked_at LIKE '%Z'),
  created_at TEXT NOT NULL CHECK (created_at LIKE '%Z')
) STRICT;

-- [Migration: T3] 个人可吊销 PAT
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

-- [Migration: T4] OAuth 2.1 DCR、一次性授权码与单向 Refresh 家族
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

CREATE TABLE oauth_refresh_families (
  family_id TEXT PRIMARY KEY,
  client_id TEXT NOT NULL REFERENCES oauth_clients(client_id) ON DELETE RESTRICT,
  user_id TEXT NOT NULL REFERENCES users(id) ON DELETE RESTRICT,
  resource TEXT NOT NULL,                                -- RFC 8707 规范 MCP resource URI
  scope TEXT NOT NULL,
  revoked_at TEXT CHECK (revoked_at IS NULL OR revoked_at LIKE '%Z'),
  revoke_reason TEXT,
  created_at TEXT NOT NULL CHECK (created_at LIKE '%Z')
) STRICT;

CREATE TABLE oauth_auth_codes (
  code_hash TEXT PRIMARY KEY,
  client_id TEXT NOT NULL REFERENCES oauth_clients(client_id) ON DELETE RESTRICT,
  user_id TEXT NOT NULL REFERENCES users(id) ON DELETE RESTRICT,
  redirect_uri TEXT NOT NULL,
  resource TEXT NOT NULL,
  code_challenge TEXT NOT NULL,
  code_challenge_method TEXT NOT NULL CHECK (code_challenge_method = 'S256'),
  scope TEXT NOT NULL,
  expires_at TEXT NOT NULL CHECK (expires_at LIKE '%Z'),
  used_at TEXT CHECK (used_at IS NULL OR used_at LIKE '%Z'),
  used_attempt_id TEXT,
  issued_family_id TEXT REFERENCES oauth_refresh_families(family_id) ON DELETE RESTRICT, -- 授权码重放时定位吊销家族
  created_at TEXT NOT NULL CHECK (created_at LIKE '%Z')
) STRICT;

CREATE TABLE oauth_refresh_tokens (
  id TEXT PRIMARY KEY,
  family_id TEXT NOT NULL REFERENCES oauth_refresh_families(family_id) ON DELETE RESTRICT,
  -- 单向父引用 + UNIQUE：多条根令牌 NULL 不冲突，非空保证每个父令牌全局最多 1 个继任
  parent_token_id TEXT UNIQUE REFERENCES oauth_refresh_tokens(id) ON DELETE RESTRICT,
  token_hash TEXT NOT NULL UNIQUE,
  client_id TEXT NOT NULL REFERENCES oauth_clients(client_id) ON DELETE RESTRICT,
  user_id TEXT NOT NULL REFERENCES users(id) ON DELETE RESTRICT,
  resource TEXT NOT NULL,
  scope TEXT NOT NULL,
  expires_at TEXT NOT NULL CHECK (expires_at LIKE '%Z'),
  consumed_at TEXT CHECK (consumed_at IS NULL OR consumed_at LIKE '%Z'),
  last_write_token TEXT NOT NULL DEFAULT '',
  revoked_at TEXT CHECK (revoked_at IS NULL OR revoked_at LIKE '%Z'),
  created_at TEXT NOT NULL CHECK (created_at LIKE '%Z')
) STRICT;

CREATE INDEX idx_user_identities_user ON user_identities(user_id);
CREATE INDEX idx_space_members_user ON space_members(user_id);
CREATE INDEX idx_invite_codes_space ON invite_codes(space_id) WHERE space_id IS NOT NULL;
CREATE INDEX idx_web_sessions_user ON web_sessions(user_id);
CREATE INDEX idx_pat_user ON personal_access_tokens(user_id);
CREATE INDEX idx_oauth_clients_reclaim ON oauth_clients(registration_type, last_used_at, created_at);
CREATE INDEX idx_oauth_auth_codes_client ON oauth_auth_codes(client_id);
CREATE INDEX idx_oauth_auth_codes_family ON oauth_auth_codes(issued_family_id) WHERE issued_family_id IS NOT NULL;
CREATE INDEX idx_oauth_refresh_families_client ON oauth_refresh_families(client_id);
CREATE INDEX idx_oauth_refresh_tokens_family ON oauth_refresh_tokens(family_id);
CREATE INDEX idx_oauth_refresh_tokens_client ON oauth_refresh_tokens(client_id);
```

### 3.2 导入基表、命令级幂等、两层账户、二级分类与内部流转（T5）

```sql
-- [Migration: T5] 前置 import_batches 基表，确保 T5/T6/T7 增量迁移前缀可直接写入且不报 no such table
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

-- [Migration: T5] 命令级幂等记录：仅存脱敏稳定业务结果，严禁存一次性上传链接或 Presigned URL
CREATE TABLE idempotency_records (
  space_id TEXT NOT NULL REFERENCES spaces(id) ON DELETE RESTRICT,
  scope TEXT NOT NULL CHECK (scope IN ('record_purchase', 'record_refund', 'record_transfer', 'log_consumable_event', 'import_batch_draft')),
  idempotency_key TEXT NOT NULL,
  actor_user_id TEXT NOT NULL REFERENCES users(id) ON DELETE RESTRICT,
  credential_namespace TEXT NOT NULL CHECK (credential_namespace IN ('web', 'mcp_oauth', 'pat')),
  request_hash TEXT NOT NULL,
  status TEXT NOT NULL DEFAULT 'completed' CHECK (status = 'completed'),
  resource_id TEXT NOT NULL,
  response_json TEXT NOT NULL,
  import_batch_id TEXT,                                  -- 草稿撤销时同批清理，避免重放返回已删记录
  created_at TEXT NOT NULL CHECK (created_at LIKE '%Z'),
  expires_at TEXT NOT NULL CHECK (expires_at LIKE '%Z'),
  PRIMARY KEY (space_id, scope, idempotency_key),
  FOREIGN KEY (space_id, import_batch_id) REFERENCES import_batches(space_id, id) ON DELETE RESTRICT
) STRICT;

-- [Migration: T5] 两层账户字典
CREATE TABLE accounts (
  id TEXT PRIMARY KEY,
  space_id TEXT NOT NULL REFERENCES spaces(id) ON DELETE RESTRICT,
  name TEXT NOT NULL,
  account_kind TEXT NOT NULL CHECK (account_kind IN ('payment_channel', 'funding_account')),
  funding_subtype TEXT,
  currency TEXT NOT NULL DEFAULT 'CNY' CHECK (length(currency) = 3),
  billing_day INTEGER CHECK (billing_day IS NULL OR (billing_day BETWEEN 1 AND 31)),
  due_day INTEGER CHECK (due_day IS NULL OR (due_day BETWEEN 1 AND 31)),
  balance_snapshot_cents INTEGER CHECK (
    balance_snapshot_cents IS NULL OR
    (balance_snapshot_cents BETWEEN -9007199254740991 AND 9007199254740991)
  ),
  balance_snapshot_at TEXT CHECK (balance_snapshot_at IS NULL OR balance_snapshot_at LIKE '%Z'),
  is_archived INTEGER NOT NULL DEFAULT 0 CHECK (is_archived IN (0, 1)),
  created_at TEXT NOT NULL CHECK (created_at LIKE '%Z'),
  updated_at TEXT NOT NULL CHECK (updated_at LIKE '%Z'),
  CHECK (
    (account_kind = 'payment_channel' AND funding_subtype IS NULL AND billing_day IS NULL AND due_day IS NULL) OR
    (account_kind = 'funding_account' AND funding_subtype IS NOT NULL AND funding_subtype IN ('debit_card', 'credit_card', 'cash', 'stored_value', 'other'))
  ),
  UNIQUE (space_id, id, account_kind),
  UNIQUE (space_id, account_kind, name)
) STRICT;

-- [Migration: T5] 二级无环分类字典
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
  CHECK (
    (level = 1 AND parent_id IS NULL) OR
    (level = 2 AND parent_id IS NOT NULL AND parent_id != id)
  ),
  UNIQUE (space_id, id),
  UNIQUE (space_id, id, level),
  FOREIGN KEY (space_id, parent_id, parent_level) REFERENCES categories(space_id, id, level) ON DELETE RESTRICT
) STRICT;

CREATE UNIQUE INDEX uq_categories_space_parent_name
  ON categories(space_id, COALESCE(parent_id, ''), name);

-- [Migration: T5] 内部资金流转（不计收支）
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
  fx_rate_num INTEGER CHECK (fx_rate_num IS NULL OR (fx_rate_num BETWEEN 1 AND 9007199254740991)),
  fx_rate_den INTEGER CHECK (fx_rate_den IS NULL OR (fx_rate_den BETWEEN 1 AND 9007199254740991)),
  fx_source TEXT CHECK (fx_source IS NULL OR fx_source IN ('same_currency', 'actual_settlement', 'manual_ratio')),
  transferred_on TEXT NOT NULL CHECK (transferred_on GLOB '[0-9][0-9][0-9][0-9]-[0-9][0-9]-[0-9][0-9]'),
  idempotency_key TEXT NOT NULL,
  import_batch_id TEXT,
  version INTEGER NOT NULL DEFAULT 1 CHECK (version >= 1),
  manually_edited_at TEXT CHECK (manually_edited_at IS NULL OR manually_edited_at LIKE '%Z'),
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

CREATE INDEX idx_idempotency_batch ON idempotency_records(space_id, import_batch_id) WHERE import_batch_id IS NOT NULL;
CREATE INDEX idx_idempotency_expiry ON idempotency_records(expires_at);
CREATE INDEX idx_categories_parent ON categories(space_id, parent_id);
CREATE INDEX idx_transfers_space_on ON transfers(space_id, transferred_on);
CREATE INDEX idx_transfers_from_acct ON transfers(space_id, from_account_id);
CREATE INDEX idx_transfers_to_acct ON transfers(space_id, to_account_id);
CREATE INDEX idx_transfers_batch ON transfers(space_id, import_batch_id) WHERE import_batch_id IS NOT NULL;
```

### 3.3 交易三层、冻结调整日志与明细退款表（T6–T7）

```sql
-- [Migration: T6] 支付、订单、订单明细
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
  amount_cents INTEGER NOT NULL CHECK (amount_cents >= 0 AND amount_cents <= 9007199254740991),
  base_amount_cents INTEGER NOT NULL CHECK (base_amount_cents >= 0 AND base_amount_cents <= 9007199254740991),
  fx_rate_num INTEGER CHECK (fx_rate_num IS NULL OR (fx_rate_num BETWEEN 1 AND 9007199254740991)),
  fx_rate_den INTEGER CHECK (fx_rate_den IS NULL OR (fx_rate_den BETWEEN 1 AND 9007199254740991)),
  fx_source TEXT NOT NULL CHECK (fx_source IN ('same_currency', 'actual_settlement', 'manual_ratio')),
  platform_discount_cents INTEGER NOT NULL DEFAULT 0 CHECK (platform_discount_cents >= 0 AND platform_discount_cents <= 9007199254740991),
  platform_fee_cents INTEGER NOT NULL DEFAULT 0 CHECK (platform_fee_cents >= 0 AND platform_fee_cents <= 9007199254740991),
  paid_at TEXT NOT NULL CHECK (paid_at LIKE '%Z'),
  paid_on TEXT NOT NULL CHECK (paid_on GLOB '[0-9][0-9][0-9][0-9]-[0-9][0-9]-[0-9][0-9]'),
  reconcile_status TEXT NOT NULL DEFAULT 'reconciled' CHECK (reconcile_status IN ('reconciled', 'needs_review', 'draft_import')),
  reconcile_note TEXT,
  import_batch_id TEXT,
  version INTEGER NOT NULL DEFAULT 1 CHECK (version >= 1),  -- Payment 聚合根共享锁版本
  last_write_token TEXT NOT NULL DEFAULT '',
  manually_edited_at TEXT CHECK (manually_edited_at IS NULL OR manually_edited_at LIKE '%Z'),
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

CREATE UNIQUE INDEX uq_payments_external_no
  ON payments(space_id, COALESCE(channel_account_id, ''), external_payment_no)
  WHERE external_payment_no IS NOT NULL;

CREATE TABLE orders (
  id TEXT PRIMARY KEY,
  space_id TEXT NOT NULL REFERENCES spaces(id) ON DELETE RESTRICT,
  payment_id TEXT NOT NULL,
  merchant_name TEXT NOT NULL,
  external_order_no TEXT,
  currency TEXT NOT NULL CHECK (length(currency) = 3),
  order_to_payment_rate_num INTEGER CHECK (order_to_payment_rate_num IS NULL OR (order_to_payment_rate_num BETWEEN 1 AND 9007199254740991)),
  order_to_payment_rate_den INTEGER CHECK (order_to_payment_rate_den IS NULL OR (order_to_payment_rate_den BETWEEN 1 AND 9007199254740991)),
  subtotal_cents INTEGER NOT NULL CHECK (subtotal_cents >= 0 AND subtotal_cents <= 9007199254740991),
  order_discount_cents INTEGER NOT NULL DEFAULT 0 CHECK (order_discount_cents >= 0 AND order_discount_cents <= 9007199254740991),
  shipping_cents INTEGER NOT NULL DEFAULT 0 CHECK (shipping_cents >= 0 AND shipping_cents <= 9007199254740991),
  allocated_payment_cents INTEGER NOT NULL CHECK (allocated_payment_cents >= 0 AND allocated_payment_cents <= 9007199254740991),
  allocated_base_cents INTEGER NOT NULL CHECK (allocated_base_cents >= 0 AND allocated_base_cents <= 9007199254740991),
  ordered_on TEXT NOT NULL CHECK (ordered_on GLOB '[0-9][0-9][0-9][0-9]-[0-9][0-9]-[0-9][0-9]'),
  reconcile_status TEXT NOT NULL DEFAULT 'reconciled' CHECK (reconcile_status IN ('reconciled', 'needs_review', 'draft_import')),
  import_batch_id TEXT,
  version INTEGER NOT NULL DEFAULT 1 CHECK (version >= 1),
  manually_edited_at TEXT CHECK (manually_edited_at IS NULL OR manually_edited_at LIKE '%Z'),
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
  -- 显式更正已退款明细时固化历史累计退款锚点，后续退款仅对锚点后剩余池做累计差值舍入
  refund_basis_anchor_order_cents INTEGER NOT NULL DEFAULT 0 CHECK (
    refund_basis_anchor_order_cents >= 0 AND refund_basis_anchor_order_cents <= allocated_order_cents
  ),
  refund_basis_anchor_base_cents INTEGER NOT NULL DEFAULT 0 CHECK (
    refund_basis_anchor_base_cents >= 0 AND refund_basis_anchor_base_cents <= allocated_base_cents
  ),
  allocation_frozen INTEGER NOT NULL DEFAULT 0 CHECK (allocation_frozen IN (0, 1)),
  is_estimated INTEGER NOT NULL DEFAULT 0 CHECK (is_estimated IN (0, 1)),
  reconcile_status TEXT NOT NULL DEFAULT 'reconciled' CHECK (reconcile_status IN ('reconciled', 'needs_review', 'draft_import')),
  import_batch_id TEXT,
  version INTEGER NOT NULL DEFAULT 1 CHECK (version >= 1),
  manually_edited_at TEXT CHECK (manually_edited_at IS NULL OR manually_edited_at LIKE '%Z'),
  note TEXT,
  created_at TEXT NOT NULL CHECK (created_at LIKE '%Z'),
  updated_at TEXT NOT NULL CHECK (updated_at LIKE '%Z'),
  UNIQUE (space_id, id),
  FOREIGN KEY (space_id, order_id) REFERENCES orders(space_id, id) ON DELETE RESTRICT,
  FOREIGN KEY (space_id, category_id) REFERENCES categories(space_id, id) ON DELETE RESTRICT,
  FOREIGN KEY (space_id, import_batch_id) REFERENCES import_batches(space_id, id) ON DELETE RESTRICT
) STRICT;

-- [Migration: T7] 冻结明细显式审计调整与明细级退款（无冗余 payment_id，由 order_item->order->payment 推导）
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
  order_item_id TEXT NOT NULL,
  currency TEXT NOT NULL CHECK (length(currency) = 3),
  amount_cents INTEGER NOT NULL CHECK (amount_cents > 0 AND amount_cents <= 9007199254740991),
  principal_base_cents INTEGER NOT NULL CHECK (principal_base_cents >= 0 AND principal_base_cents <= 9007199254740991),
  base_amount_cents INTEGER NOT NULL CHECK (base_amount_cents >= 0 AND base_amount_cents <= 9007199254740991),
  fx_gain_loss_base_cents INTEGER NOT NULL DEFAULT 0 CHECK (
    fx_gain_loss_base_cents = base_amount_cents - principal_base_cents AND
    fx_gain_loss_base_cents BETWEEN -9007199254740991 AND 9007199254740991
  ),
  fx_rate_num INTEGER CHECK (fx_rate_num IS NULL OR (fx_rate_num BETWEEN 1 AND 9007199254740991)),
  fx_rate_den INTEGER CHECK (fx_rate_den IS NULL OR (fx_rate_den BETWEEN 1 AND 9007199254740991)),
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
CREATE INDEX idx_refunds_batch ON refunds(space_id, import_batch_id) WHERE import_batch_id IS NOT NULL;
```

### 3.4 报销单、打款流水、冲抵记录与 R2 附件表（T9–T10，不含尚未迁移的 `assets` 依赖）

```sql
-- [Migration: T9] 报销单、报销明细、可重放打款流水与冲抵记录
CREATE TABLE reimbursements (
  id TEXT PRIMARY KEY,
  space_id TEXT NOT NULL REFERENCES spaces(id) ON DELETE RESTRICT,
  claimant_user_id TEXT NOT NULL REFERENCES users(id) ON DELETE RESTRICT,
  title TEXT NOT NULL,
  status TEXT NOT NULL DEFAULT 'draft' CHECK (status IN ('draft', 'submitted', 'reimbursed', 'over_reimbursed', 'settled')),
  claim_excess_flagged INTEGER NOT NULL DEFAULT 0 CHECK (claim_excess_flagged IN (0, 1)),
  submitted_at TEXT CHECK (submitted_at IS NULL OR submitted_at LIKE '%Z'),
  reimbursed_at TEXT CHECK (reimbursed_at IS NULL OR reimbursed_at LIKE '%Z'),
  over_reimbursed_base_cents INTEGER NOT NULL DEFAULT 0 CHECK (over_reimbursed_base_cents >= 0 AND over_reimbursed_base_cents <= 9007199254740991),
  settled_at TEXT CHECK (settled_at IS NULL OR settled_at LIKE '%Z'),
  version INTEGER NOT NULL DEFAULT 1 CHECK (version >= 1),
  last_write_token TEXT NOT NULL DEFAULT '',
  note TEXT,
  created_at TEXT NOT NULL CHECK (created_at LIKE '%Z'),
  updated_at TEXT NOT NULL CHECK (updated_at LIKE '%Z'),
  UNIQUE (space_id, id)
) STRICT;

CREATE TABLE reimbursement_items (
  id TEXT PRIMARY KEY,
  space_id TEXT NOT NULL REFERENCES spaces(id) ON DELETE RESTRICT,
  reimbursement_id TEXT NOT NULL,
  order_item_id TEXT NOT NULL,
  claimed_base_cents INTEGER NOT NULL CHECK (claimed_base_cents > 0 AND claimed_base_cents <= 9007199254740991),
  -- 总已结报销额（含现金实收 + 下期冲抵信用额）
  reimbursed_base_cents INTEGER NOT NULL DEFAULT 0 CHECK (reimbursed_base_cents >= 0 AND reimbursed_base_cents <= claimed_base_cents),
  over_reimbursed_base_cents INTEGER NOT NULL DEFAULT 0 CHECK (over_reimbursed_base_cents >= 0 AND over_reimbursed_base_cents <= reimbursed_base_cents),
  created_at TEXT NOT NULL CHECK (created_at LIKE '%Z'),
  updated_at TEXT NOT NULL CHECK (updated_at LIKE '%Z'),
  UNIQUE (space_id, id),
  UNIQUE (space_id, reimbursement_id, order_item_id),
  FOREIGN KEY (space_id, reimbursement_id) REFERENCES reimbursements(space_id, id) ON DELETE RESTRICT,
  FOREIGN KEY (space_id, order_item_id) REFERENCES order_items(space_id, id) ON DELETE RESTRICT
) STRICT;

-- 可重放打款事件流水：支持部分/分次打款、区分现金实收与冲抵抵扣，并以 paid_at 作为 LIFO 排序依据
CREATE TABLE reimbursement_payouts (
  id TEXT PRIMARY KEY,
  space_id TEXT NOT NULL REFERENCES spaces(id) ON DELETE RESTRICT,
  reimbursement_id TEXT NOT NULL,
  order_item_id TEXT NOT NULL,
  cash_payout_base_cents INTEGER NOT NULL DEFAULT 0 CHECK (cash_payout_base_cents >= 0 AND cash_payout_base_cents <= 9007199254740991),
  offset_applied_base_cents INTEGER NOT NULL DEFAULT 0 CHECK (offset_applied_base_cents >= 0 AND offset_applied_base_cents <= 9007199254740991),
  total_settled_base_cents INTEGER NOT NULL CHECK (
    total_settled_base_cents > 0 AND
    total_settled_base_cents = cash_payout_base_cents + offset_applied_base_cents AND
    total_settled_base_cents <= 9007199254740991
  ),
  reimbursed_account_id TEXT,
  reimbursed_account_kind TEXT NOT NULL DEFAULT 'funding_account' CHECK (reimbursed_account_kind = 'funding_account'),
  paid_at TEXT NOT NULL CHECK (paid_at LIKE '%Z'),
  paid_on TEXT NOT NULL CHECK (paid_on GLOB '[0-9][0-9][0-9][0-9]-[0-9][0-9]-[0-9][0-9]'),
  note TEXT,
  created_by_user_id TEXT NOT NULL REFERENCES users(id) ON DELETE RESTRICT,
  created_at TEXT NOT NULL CHECK (created_at LIKE '%Z'),
  UNIQUE (space_id, id, reimbursement_id),
  FOREIGN KEY (space_id, reimbursement_id, order_item_id) REFERENCES reimbursement_items(space_id, reimbursement_id, order_item_id) ON DELETE RESTRICT,
  FOREIGN KEY (space_id, reimbursed_account_id, reimbursed_account_kind) REFERENCES accounts(space_id, id, account_kind) ON DELETE RESTRICT
) STRICT;

-- 复合外键直接绑定 reimbursement_items(space_id, reimbursement_id, order_item_id)，杜绝无关报销单挂冲抵
CREATE TABLE reimbursement_adjustments (
  id TEXT PRIMARY KEY,
  space_id TEXT NOT NULL REFERENCES spaces(id) ON DELETE RESTRICT,
  reimbursement_id TEXT NOT NULL,
  order_item_id TEXT NOT NULL,
  adjustment_type TEXT NOT NULL CHECK (adjustment_type IN ('cash_return', 'next_claim_offset')),
  status TEXT NOT NULL CHECK (status IN ('reserved', 'applied', 'cancelled')),
  amount_base_cents INTEGER NOT NULL CHECK (amount_base_cents > 0 AND amount_base_cents <= 9007199254740991),
  offset_target_reimbursement_id TEXT,
  settled_on TEXT NOT NULL CHECK (settled_on GLOB '[0-9][0-9][0-9][0-9]-[0-9][0-9]-[0-9][0-9]'),
  note TEXT,
  created_by_user_id TEXT NOT NULL REFERENCES users(id) ON DELETE RESTRICT,
  created_at TEXT NOT NULL CHECK (created_at LIKE '%Z'),
  CHECK (
    (adjustment_type = 'cash_return' AND status = 'applied' AND offset_target_reimbursement_id IS NULL) OR
    (adjustment_type = 'next_claim_offset' AND offset_target_reimbursement_id IS NOT NULL AND offset_target_reimbursement_id != reimbursement_id)
  ),
  UNIQUE (space_id, id, offset_target_reimbursement_id),
  FOREIGN KEY (space_id, reimbursement_id, order_item_id) REFERENCES reimbursement_items(space_id, reimbursement_id, order_item_id) ON DELETE RESTRICT,
  FOREIGN KEY (space_id, offset_target_reimbursement_id) REFERENCES reimbursements(space_id, id) ON DELETE RESTRICT
) STRICT;

-- 下期冲抵应用明细表：通过 target_reimbursement_id 双复合外键物理锁死来源冲抵的目标报销单与目标打款属于同一报销单
CREATE TABLE reimbursement_offset_applications (
  id TEXT PRIMARY KEY,
  space_id TEXT NOT NULL REFERENCES spaces(id) ON DELETE RESTRICT,
  adjustment_id TEXT NOT NULL,
  payout_id TEXT NOT NULL,
  target_reimbursement_id TEXT NOT NULL,
  applied_base_cents INTEGER NOT NULL CHECK (applied_base_cents > 0 AND applied_base_cents <= 9007199254740991),
  created_at TEXT NOT NULL CHECK (created_at LIKE '%Z'),
  UNIQUE (space_id, adjustment_id, payout_id),
  FOREIGN KEY (space_id, adjustment_id, target_reimbursement_id) REFERENCES reimbursement_adjustments(space_id, id, offset_target_reimbursement_id) ON DELETE RESTRICT,
  FOREIGN KEY (space_id, payout_id, target_reimbursement_id) REFERENCES reimbursement_payouts(space_id, id, reimbursement_id) ON DELETE RESTRICT
) STRICT;

-- [Migration: T10] 附件元数据（支持两阶段持久化定稿）、可恢复租约 GC 队列、四目标 file_links 与统一持久化 upload_tickets
CREATE TABLE files (
  id TEXT PRIMARY KEY,
  space_id TEXT NOT NULL REFERENCES spaces(id) ON DELETE RESTRICT,
  uploaded_by_user_id TEXT NOT NULL REFERENCES users(id) ON DELETE RESTRICT,
  staging_r2_key TEXT NOT NULL UNIQUE,                   -- Presigned PUT 暂存键（spaces/{space_id}/staging/{file_id}）
  final_r2_key TEXT UNIQUE,                              -- CopyObject 之前即持久化的不可变定稿键（spaces/{space_id}/final/{file_id}）
  r2_key TEXT NOT NULL UNIQUE,                           -- 当前生效键（active 前等于 staging_r2_key，active 时等于 final_r2_key）
  filename TEXT NOT NULL,
  mime_type TEXT NOT NULL,
  size_bytes INTEGER NOT NULL CHECK (size_bytes > 0 AND size_bytes <= 20971520),
  sha256 TEXT,
  status TEXT NOT NULL CHECK (status IN ('pending', 'finalizing', 'active', 'expired', 'deleting', 'deleted')),
  put_url_expires_at TEXT NOT NULL CHECK (put_url_expires_at LIKE '%Z'),
  confirm_started_at TEXT CHECK (confirm_started_at IS NULL OR confirm_started_at LIKE '%Z'),
  version INTEGER NOT NULL DEFAULT 1 CHECK (version >= 1),
  last_write_token TEXT NOT NULL DEFAULT '',
  created_at TEXT NOT NULL CHECK (created_at LIKE '%Z'),
  confirmed_at TEXT CHECK (confirmed_at IS NULL OR confirmed_at LIKE '%Z'),
  deleted_at TEXT CHECK (deleted_at IS NULL OR deleted_at LIKE '%Z'),
  CHECK (status != 'finalizing' OR (final_r2_key IS NOT NULL AND confirm_started_at IS NOT NULL)),
  CHECK (status != 'active' OR (final_r2_key IS NOT NULL AND r2_key = final_r2_key)),
  UNIQUE (space_id, id)
) STRICT;

-- 可恢复租约式 R2 GC 队列：支持过期租约重领、活跃 r2_key 去重与 dead_letter 运维恢复
CREATE TABLE file_gc_jobs (
  id TEXT PRIMARY KEY,
  space_id TEXT NOT NULL REFERENCES spaces(id) ON DELETE RESTRICT,
  file_id TEXT,
  r2_key TEXT NOT NULL,
  reason TEXT NOT NULL CHECK (reason IN ('pending_expired', 'file_deleted', 'space_dissolved', 'staging_sealed', 'confirm_failed_final', 'verify_delete')),
  not_before_at TEXT NOT NULL CHECK (not_before_at LIKE '%Z'),
  status TEXT NOT NULL DEFAULT 'queued' CHECK (status IN ('queued', 'processing', 'done', 'dead_letter')),
  claim_token TEXT,
  leased_until TEXT CHECK (leased_until IS NULL OR leased_until LIKE '%Z'),
  attempt_count INTEGER NOT NULL DEFAULT 0 CHECK (attempt_count >= 0),
  max_attempts INTEGER NOT NULL DEFAULT 10 CHECK (max_attempts >= 1),
  last_error TEXT,
  created_at TEXT NOT NULL CHECK (created_at LIKE '%Z'),
  updated_at TEXT NOT NULL CHECK (updated_at LIKE '%Z')
) STRICT;

CREATE UNIQUE INDEX uq_file_gc_active_key
  ON file_gc_jobs(r2_key)
  WHERE status IN ('queued', 'processing');

-- T10 仅引用已迁移的 4 类目标；资产附件关联由 T12 增量表独立接入，杜绝 T10 缺少 assets 表报错
CREATE TABLE file_links (
  id TEXT PRIMARY KEY,
  space_id TEXT NOT NULL REFERENCES spaces(id) ON DELETE RESTRICT,
  file_id TEXT NOT NULL,
  payment_id TEXT,
  order_id TEXT,
  order_item_id TEXT,
  reimbursement_id TEXT,
  created_at TEXT NOT NULL CHECK (created_at LIKE '%Z'),
  CHECK (
    (payment_id IS NOT NULL) + (order_id IS NOT NULL) + (order_item_id IS NOT NULL) + (reimbursement_id IS NOT NULL) = 1
  ),
  FOREIGN KEY (space_id, file_id) REFERENCES files(space_id, id) ON DELETE RESTRICT,
  FOREIGN KEY (space_id, payment_id) REFERENCES payments(space_id, id) ON DELETE RESTRICT,
  FOREIGN KEY (space_id, order_id) REFERENCES orders(space_id, id) ON DELETE RESTRICT,
  FOREIGN KEY (space_id, order_item_id) REFERENCES order_items(space_id, id) ON DELETE RESTRICT,
  FOREIGN KEY (space_id, reimbursement_id) REFERENCES reimbursements(space_id, id) ON DELETE RESTRICT
) STRICT;

-- 统一覆盖 Web Ticket（channel='web_ticket'）与 PAT 直传意图持久化目标绑定（channel='pat_direct'）
CREATE TABLE upload_tickets (
  id TEXT PRIMARY KEY,
  channel TEXT NOT NULL CHECK (channel IN ('web_ticket', 'pat_direct')),
  token_hash TEXT NOT NULL UNIQUE,
  space_id TEXT NOT NULL REFERENCES spaces(id) ON DELETE RESTRICT,
  user_id TEXT NOT NULL REFERENCES users(id) ON DELETE RESTRICT,
  payment_id TEXT,
  order_id TEXT,
  order_item_id TEXT,
  reimbursement_id TEXT,
  claimed_file_id TEXT UNIQUE,
  claimed_at TEXT CHECK (claimed_at IS NULL OR claimed_at LIKE '%Z'),
  expires_at TEXT NOT NULL CHECK (expires_at LIKE '%Z'),
  used_at TEXT CHECK (used_at IS NULL OR used_at LIKE '%Z'),
  created_at TEXT NOT NULL CHECK (created_at LIKE '%Z'),
  CHECK (
    (payment_id IS NOT NULL) + (order_id IS NOT NULL) + (order_item_id IS NOT NULL) + (reimbursement_id IS NOT NULL) = 1
  ),
  FOREIGN KEY (space_id, claimed_file_id) REFERENCES files(space_id, id) ON DELETE RESTRICT,
  FOREIGN KEY (space_id, payment_id) REFERENCES payments(space_id, id) ON DELETE RESTRICT,
  FOREIGN KEY (space_id, order_id) REFERENCES orders(space_id, id) ON DELETE RESTRICT,
  FOREIGN KEY (space_id, order_item_id) REFERENCES order_items(space_id, id) ON DELETE RESTRICT,
  FOREIGN KEY (space_id, reimbursement_id) REFERENCES reimbursements(space_id, id) ON DELETE RESTRICT
) STRICT;

CREATE UNIQUE INDEX uq_file_links_payment ON file_links(space_id, file_id, payment_id) WHERE payment_id IS NOT NULL;
CREATE UNIQUE INDEX uq_file_links_order ON file_links(space_id, file_id, order_id) WHERE order_id IS NOT NULL;
CREATE UNIQUE INDEX uq_file_links_order_item ON file_links(space_id, file_id, order_item_id) WHERE order_item_id IS NOT NULL;
CREATE UNIQUE INDEX uq_file_links_reimb ON file_links(space_id, file_id, reimbursement_id) WHERE reimbursement_id IS NOT NULL;

CREATE INDEX idx_reimbursements_space_status ON reimbursements(space_id, status, claim_excess_flagged);
CREATE INDEX idx_reimb_items_order_item ON reimbursement_items(space_id, order_item_id);
CREATE INDEX idx_reimb_payouts_item_paid ON reimbursement_payouts(space_id, order_item_id, paid_at);
CREATE INDEX idx_reimb_payouts_reimb ON reimbursement_payouts(space_id, reimbursement_id, order_item_id);
CREATE INDEX idx_reimb_adj_reimb_item ON reimbursement_adjustments(space_id, reimbursement_id, order_item_id);
CREATE INDEX idx_reimb_adj_target ON reimbursement_adjustments(space_id, offset_target_reimbursement_id) WHERE offset_target_reimbursement_id IS NOT NULL;
CREATE INDEX idx_reimb_offset_app_payout ON reimbursement_offset_applications(space_id, payout_id);
CREATE INDEX idx_files_space_status_exp ON files(space_id, status, put_url_expires_at);
CREATE INDEX idx_files_finalizing ON files(status, confirm_started_at) WHERE status = 'finalizing';
CREATE INDEX idx_file_gc_due ON file_gc_jobs(status, not_before_at, leased_until);
CREATE INDEX idx_file_gc_space ON file_gc_jobs(space_id, status);
CREATE INDEX idx_file_links_file ON file_links(space_id, file_id);
CREATE INDEX idx_file_links_payment ON file_links(space_id, payment_id) WHERE payment_id IS NOT NULL;
CREATE INDEX idx_file_links_order ON file_links(space_id, order_id) WHERE order_id IS NOT NULL;
CREATE INDEX idx_file_links_order_item ON file_links(space_id, order_item_id) WHERE order_item_id IS NOT NULL;
CREATE INDEX idx_file_links_reimb ON file_links(space_id, reimbursement_id) WHERE reimbursement_id IS NOT NULL;
CREATE INDEX idx_upload_tickets_expiry ON upload_tickets(expires_at) WHERE used_at IS NULL;
CREATE INDEX idx_upload_tickets_payment ON upload_tickets(space_id, payment_id) WHERE payment_id IS NOT NULL;
CREATE INDEX idx_upload_tickets_order ON upload_tickets(space_id, order_id) WHERE order_id IS NOT NULL;
CREATE INDEX idx_upload_tickets_order_item ON upload_tickets(space_id, order_item_id) WHERE order_item_id IS NOT NULL;
CREATE INDEX idx_upload_tickets_reimb ON upload_tickets(space_id, reimbursement_id) WHERE reimbursement_id IS NOT NULL;
```

### 3.5 固定资产、资产附件关联与日用消耗品表（T12–T13）

```sql
-- [Migration: T12] 固定资产（原始购入成本不可变 + 退款成本累计派生净成本）与资产附件专用关联表
CREATE TABLE assets (
  id TEXT PRIMARY KEY,
  space_id TEXT NOT NULL REFERENCES spaces(id) ON DELETE RESTRICT,
  order_item_id TEXT,                                    -- NULL 表示无订单补录旧物
  name TEXT NOT NULL,
  category_id TEXT NOT NULL,
  purchased_on TEXT NOT NULL CHECK (purchased_on GLOB '[0-9][0-9][0-9][0-9]-[0-9][0-9]-[0-9][0-9]'),
  -- 原始不可变购入成本：NULL 表示旧物成本未知，0 表示明确免费/零元购
  purchase_base_cents INTEGER CHECK (purchase_base_cents IS NULL OR (purchase_base_cents >= 0 AND purchase_base_cents <= 9007199254740991)),
  -- 累计退款调减本金，不直接覆写 purchase_base_cents
  refunded_base_cents INTEGER NOT NULL DEFAULT 0 CHECK (
    refunded_base_cents >= 0 AND
    refunded_base_cents <= 9007199254740991 AND
    (purchase_base_cents IS NULL OR refunded_base_cents <= purchase_base_cents)
  ),
  warranty_expires_on TEXT CHECK (warranty_expires_on IS NULL OR warranty_expires_on GLOB '[0-9][0-9][0-9][0-9]-[0-9][0-9]-[0-9][0-9]'),
  status TEXT NOT NULL DEFAULT 'in_use' CHECK (status IN ('in_use', 'idle', 'sold', 'retired', 'returned')),
  disposed_on TEXT CHECK (disposed_on IS NULL OR disposed_on GLOB '[0-9][0-9][0-9][0-9]-[0-9][0-9]-[0-9][0-9]'),
  disposal_proceeds_base_cents INTEGER CHECK (disposal_proceeds_base_cents IS NULL OR (disposal_proceeds_base_cents >= 0 AND disposal_proceeds_base_cents <= 9007199254740991)),
  version INTEGER NOT NULL DEFAULT 1 CHECK (version >= 1),
  last_write_token TEXT NOT NULL DEFAULT '',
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

CREATE TABLE asset_file_links (
  id TEXT PRIMARY KEY,
  space_id TEXT NOT NULL REFERENCES spaces(id) ON DELETE RESTRICT,
  file_id TEXT NOT NULL,
  asset_id TEXT NOT NULL,
  created_at TEXT NOT NULL CHECK (created_at LIKE '%Z'),
  UNIQUE (space_id, file_id, asset_id),
  FOREIGN KEY (space_id, file_id) REFERENCES files(space_id, id) ON DELETE RESTRICT,
  FOREIGN KEY (space_id, asset_id) REFERENCES assets(space_id, id) ON DELETE RESTRICT
) STRICT;

CREATE TABLE asset_upload_tickets (
  id TEXT PRIMARY KEY,
  channel TEXT NOT NULL CHECK (channel IN ('web_ticket', 'pat_direct')),
  token_hash TEXT NOT NULL UNIQUE,
  space_id TEXT NOT NULL REFERENCES spaces(id) ON DELETE RESTRICT,
  user_id TEXT NOT NULL REFERENCES users(id) ON DELETE RESTRICT,
  asset_id TEXT NOT NULL,
  claimed_file_id TEXT UNIQUE,
  claimed_at TEXT CHECK (claimed_at IS NULL OR claimed_at LIKE '%Z'),
  expires_at TEXT NOT NULL CHECK (expires_at LIKE '%Z'),
  used_at TEXT CHECK (used_at IS NULL OR used_at LIKE '%Z'),
  created_at TEXT NOT NULL CHECK (created_at LIKE '%Z'),
  FOREIGN KEY (space_id, claimed_file_id) REFERENCES files(space_id, id) ON DELETE RESTRICT,
  FOREIGN KEY (space_id, asset_id) REFERENCES assets(space_id, id) ON DELETE RESTRICT
) STRICT;

-- [Migration: T13] 日用消耗品与库存事件日志
CREATE TABLE consumables (
  id TEXT PRIMARY KEY,
  space_id TEXT NOT NULL REFERENCES spaces(id) ON DELETE RESTRICT,
  name TEXT NOT NULL,
  category_id TEXT NOT NULL,
  unit TEXT NOT NULL DEFAULT '件',
  stock_qty INTEGER NOT NULL DEFAULT 0 CHECK (stock_qty >= 0 AND stock_qty <= 1000000),
  active_open_qty INTEGER NOT NULL DEFAULT 0 CHECK (active_open_qty IN (0, 1)),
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

-- 同一 order_item 至多触发一次消耗品购入入库，杜绝换幂等键重复入库
CREATE UNIQUE INDEX uq_consumable_logs_purchase_item
  ON consumable_logs(space_id, order_item_id)
  WHERE event_type = 'purchase' AND order_item_id IS NOT NULL;

CREATE INDEX idx_assets_space_status ON assets(space_id, status);
CREATE INDEX idx_assets_category ON assets(space_id, category_id);
CREATE INDEX idx_asset_file_links_asset ON asset_file_links(space_id, asset_id);
CREATE INDEX idx_asset_upload_tickets_asset ON asset_upload_tickets(space_id, asset_id);
CREATE INDEX idx_asset_upload_tickets_expiry ON asset_upload_tickets(expires_at) WHERE used_at IS NULL;
CREATE INDEX idx_consumables_space_depletion ON consumables(space_id, estimated_depletion_on);
CREATE INDEX idx_consumables_category ON consumables(space_id, category_id);
CREATE INDEX idx_consumable_logs_consumable ON consumable_logs(space_id, consumable_id, occurred_on);
CREATE INDEX idx_consumable_logs_order_item ON consumable_logs(space_id, order_item_id) WHERE order_item_id IS NOT NULL;
```

---

## 4. D1 原子并发契约、关键状态机与计算口径

### 4.1 Cloudflare D1 原子读改写与跨聚合乐观锁契约

Workers D1 binding 拒绝应用层发送 `BEGIN` / `COMMIT` / `ROLLBACK`，仅支持以单条 SQL 或 `db.batch([...])` 原子提交预装语句批（批内任一语句违背约束即整批回滚）。系统强制遵循以下规则：

1. **单一命令原子收敛**：所有跨记录/跨模块写操作（「合并支付分摊重算」「退款 + 资产净成本 + 多报销单超额重算」「草稿批次冲突检测 + 清理 + 回滚」「附件 `files` 写入 + ticket 认领 + 配额预占」）必须收敛在**同一应用命令的单次 `db.batch()`** 内。
2. **统一空间写入屏障**：全部空间内写命令在 `db.batch()` 顶部附带 `_batch_guard` 断言 `spaces.status = 'active'` 且调用者在 `space_members` 中具备所需角色。
3. **跨聚合共享版本锁（防写偏）**：
   - `payments.version` + `payments.last_write_token` 作为整个 Payment 家族（`payments` / `orders` / `order_items` / `refunds` / `allocation_adjustments`）的共享版本根。
   - 当一条命令同时读取并影响多个聚合根（例如 `record_refund` 或 `adjustFrozenAllocation` 同时涉及 `payments`、受影响的全部 `reimbursements`、关联 `assets` 或 `consumables`），**必须在同一 `db.batch()` 顶部对每一个被读取的聚合根执行条件 `version + 1` + 写入本次 `attempt_id`，并在 `_batch_guard` 中联合断言全部聚合根的 `last_write_token = :attempt_id`**。任一聚合根被并发修改（如同时发生报销打款或资产处置），整批回滚并在命令层执行最多 3 次重读重算重试（耗尽返回 `409 Conflict`）。

### 4.2 命令级幂等、合并支付勾稽与分摊冻结规则

1. **命令级幂等（`idempotency_records`，剥离敏感短期能力）**：
   - `response_json` **仅保存脱敏的稳定业务结果**（实体 ID、金额、核对状态等），**绝不保存**一次性 `upload_ticket` 原文、`/upload?ticket=...` 链接或 Presigned URL。重放若需补传附件，调用方凭已返回的实体 ID 另行调用 `request_attachment_upload` 签发新票据。
   - **重放权限与命名空间隔离**：命中 `(space_id, scope, idempotency_key)` 时，仍先实时校验当前 `space_members` 权限，并校验 `actor_user_id` 与 `credential_namespace`（`web` / `mcp_oauth` / `pat`）与原记录一致（跨用户或跨凭证命名空间复用返回 `403`）；一致时若 `request_hash` 相同直接返回 `response_json`，不同返回 `409 Conflict`。
   - **首次并发冲突重读**：两路并发首次请求同键竞态时，后到者捕获 `UNIQUE(space_id, scope, idempotency_key)` 冲突后重读已提交的 `idempotency_records`，校验主体与 `request_hash`（一致返回原结果，不一致返 `409`）。
   - **保留期与草稿撤销清理**：默认 7 天滚动过期清理（`expires_at`）；属于某 `draft` `import_batch_id` 的幂等记录在草稿撤销同批一并删除，避免撤销后重新导入返回已删实体。
2. **显式完整 `ON CONFLICT` 契约**：
   - 分类：`ON CONFLICT(space_id, COALESCE(parent_id, ''), name) DO NOTHING`
   - 带外部单号支付：`ON CONFLICT(space_id, COALESCE(channel_account_id, ''), external_payment_no) WHERE external_payment_no IS NOT NULL DO UPDATE SET updated_at = excluded.updated_at RETURNING id`（原地复用 `payment.id`；空渠道查询统一用 `COALESCE(channel_account_id, '') = COALESCE(?, '')`）。
3. **分摊冻结与显式审计更正**：
   - 存在任意 `refunds` 或父报销单 `status != 'draft'` 的 `reimbursement_items` 时，自动置 `order_items.allocation_frozen = 1`。普通增删改兄弟订单禁止改写任何冻结明细的 3 个分摊字段；剩余可分摊额仅分配给未冻结明细，无法吸收时标 `reconcile_status = 'needs_review'`。
   - 显式更正冻结明细须写入 `allocation_adjustments`，且在同批 `_batch_guard` 中**同时强制校验两条下限并固化退款计价锚点**：
     - 订单原币下限：`new_allocated_order_cents >= COALESCE(SUM(refunds.amount_cents), 0)`
     - 空间本位币本金下限：`new_allocated_base_cents >= COALESCE(SUM(refunds.principal_base_cents), 0)`
     - **固化退款计价锚点**：同批将当前历史累计原币退款与累计已退本金写入 `order_items.refund_basis_anchor_order_cents` 与 `order_items.refund_basis_anchor_base_cents`，使历史退款本金永不被追溯破坏，后续退款仅对锚点后的剩余池按比例分摊；同时锁住关联 `reimbursements` 与 `assets` 版本同步重算下游超额与净成本。
4. **确定性最大余数分摊与 `needs_review` 口径**：
   - 权重以支付结算币毛额为准；总权重 0 且目标额 > 0 时均分权重 1；单项净额底线为 0（超额折扣按比例转由其余正净额项承担）；同余稳定排序键为 `(remainder DESC, order_items.id ASC)`；同时检查支付币与本位币双向守恒。
   - 正式统计默认计入 `reconcile_status = 'needs_review'` 并返回 `needs_review_count` / `needs_review_base_cents` 提醒，支持 `exclude_needs_review = true` 仅看已核对数据；`draft_import` 始终排除。

### 4.3 多币种维度、累计差值退款本金与显式汇差

- **三层币种与次级单位比率基准**：
  - 区分 ① 订单原币（`orders.currency`）、② 支付结算币（`payments.currency`）、③ 空间本位币（`spaces.base_currency`，首笔账务同批置 `base_currency_locked = 1` 冻结）。
  - 汇率比率 `(fx_rate_num, fx_rate_den)` 统一定义为：**1 个源币种最小次级单位 = `num / den` 个目标币种最小次级单位**（如 JPY 0 位小数转 CNY 2 位小数已把倍率纳入 `num/den`），且 `1 <= num, den <= 9007199254740991`。
  - 当 `orders.currency != payments.currency` 时，订单原币分摊额由支付币分摊额通过 `order_to_payment_rate` 整数逆比率反推：`allocated_order_cents = roundHalfUp(BigInt(allocated_payment_cents) * BigInt(den), BigInt(num))`（同币种直接相等）。
- **锚点剩余池累计差值法计算每笔退款本位币本金（杜绝单路径与更正组合路径负尾差）**：
  - 退款上限严格按订单原币校验：`C_curr = C_prev + refund.amount_cents <= order_item.allocated_order_cents`。
  - 记该明细的计价锚点为 `(anchor_order, anchor_base) = (refund_basis_anchor_order_cents, refund_basis_anchor_base_cents)`（未经显式更正时均为 `0`），剩余池与锚点后增量定义为：
    ```text
    rem_order       = allocated_order_cents - anchor_order
    rem_base        = allocated_base_cents  - anchor_base
    delta_order_curr = C_curr - anchor_order
    delta_base_prev  = P_prev - anchor_base

    principal_base_cents =
      (rem_order == 0) ? 0
      : Number(roundHalfUp(BigInt(rem_base) * BigInt(delta_order_curr), BigInt(rem_order)) - BigInt(delta_base_prev))
    ```
    其中 `roundHalfUp(a, b) = (a + b / 2n) / b`（正整数半入）。当两锚点为 `0` 时自动退化为全量累计差值公式。
  - **单路径守恒示例**：`4` 原币分摊 `2` 本位币（锚点 `(0, 0)`），分 4 次每次退 `1` 原币 → 本金依次为 `[1, 0, 1, 0]`，累计 `2` 精确归零。
  - **更正组合路径守恒示例**：`4` 原币 / `8` 本位币先退 `1` 原币（本金 `2`）→ 显式更正本位币分摊为 `2`（固化锚点 `anchor_order = 1, anchor_base = 2`，剩余池 `rem_order = 3, rem_base = 0`）→ 第 2 次退 `1` 原币（`delta_order_curr = 1`, `roundHalfUp(0*1, 3) - 0 = 0`）→ 第 3 次全退 `2` 原币（本金 `0`），全程非负且不触碰 `CHECK (principal_base_cents >= 0)`。
  - **显式汇差**：`refunds.fx_gain_loss_base_cents = base_amount_cents - principal_base_cents`（正为汇兑收益，负为汇兑损失），报表单列汇差项。

### 4.4 垫付报销、部分打款流水、下期冲抵与守恒样例

```mermaid
stateDiagram-v2
    [*] --> draft: 创建报销单 / 挂载 order_items
    draft --> submitted: 提交报销（须 claim_excess_flagged = 0）
    submitted --> draft: 退回修改
    submitted --> reimbursed: 记入 reimbursement_payouts（支持分次/部分打款）
    reimbursed --> over_reimbursed: 关联 order_item 退款致超额 > 0
    over_reimbursed --> settled: 记入 reimbursement_adjustments 使超额归零
    settled --> over_reimbursed: 二次退款再次产生新超额
```

- **来源复合外键、预留/已应用区分与目标打款显式绑定**：
  - `reimbursement_adjustments` 通过 `FOREIGN KEY (space_id, reimbursement_id, order_item_id) REFERENCES reimbursement_items(space_id, reimbursement_id, order_item_id)` 硬件保证只有真正申报该明细的报销单才能登记冲抵。
  - 严格区分 **预留（`reserved`）** 与 **已应用（`applied`）**：`cash_return` 写入即 `applied`；`next_claim_offset` 在目标报销单仍为 `draft` / `submitted` 阶段登记时状态为 `reserved`，**绝不提前将来源报销单置为 `settled`**，也不计入来源 `total_settled_out`。若目标报销单被取消或撤回，将未应用的 `reserved` 冲抵单置为 `cancelled` 释放来源超额。
  - **目标过账原子消费绑定（`reimbursement_offset_applications`）**：目标报销单执行 `reimbursement_payouts` 过账（支持跨多明细与分次打款）时，在同一 `db.batch()` 内写入 `reimbursement_offset_applications(adjustment_id, payout_id, target_reimbursement_id, applied_base_cents)`；除由双复合外键（分别引用 `reimbursement_adjustments(space_id, id, offset_target_reimbursement_id)` 与 `reimbursement_payouts(space_id, id, reimbursement_id)`）在数据库层物理锁死目标报销单一致性外，同批 `_batch_guard` 联合断言：
    1. 每条来源 `adjustment` 必满足 `adjustment_type = 'next_claim_offset' AND status = 'reserved' AND offset_target_reimbursement_id = payout.reimbursement_id`（拒绝把指定给 A 的冲抵应用到 B，也拒绝消费 `cash_return`/`cancelled`/`applied`）；
    2. 每条来源 `adjustment` 的累计已应用额 `SUM(reimbursement_offset_applications.applied_base_cents) <= adjustment.amount_base_cents`（彻底杜绝同一笔 19 元在多个目标明细或分次打款中被重复消费）；
    3. 每条目标 `payout` 的 `offset_applied_base_cents == SUM(applied_base_cents for payout_id)`；
    4. 目标明细累计 `reimbursed_base_cents <= claimed_base_cents` 且来源未结超额与目标可抵余额均不越界、无自抵扣/循环抵扣；
    5. 当某 `adjustment` 全部应用完毕后，同批将其 `status` 置为 `applied` 并重算来源报销单状态（归零转 `settled`）。
- **部分打款流水与 LIFO 排序**：每次实付或下期抵扣记入 `reimbursement_payouts`（区分 `cash_payout_base_cents` 银行实收现金与 `offset_applied_base_cents` 冲抵抵扣额，二者之和 `total_settled_base_cents` 累加到 `reimbursement_items.reimbursed_base_cents`）。退款产生超额时，按明细关联的 `reimbursement_payouts` 事件以 `(paid_at DESC, id DESC)` 倒序（LIFO）逐笔归属超额至对应报销单，避免多单重复计债。
- **两口径明细级有效扣减公式**：
  - `post_refund_base = allocated_base_cents - SUM(refunds.principal_base_cents)`
  - `total_reimbursed = SUM(reimbursement_items.reimbursed_base_cents)`（含现金实收与已应用冲抵）
  - `total_settled_out = SUM(cash_return.amount_base_cents) + SUM(reimbursement_offset_applications.applied_base_cents)`（仅计已退回现金与**已实际应用**的下期冲抵，不含 `reserved` / `cancelled`）
  - `reimbursed_only`：`effective_reimb = MIN(post_refund_base, MAX(0, total_reimbursed - total_settled_out))`
  - `submitted_and_reimbursed`（默认）：`effective_reimb = MIN(post_refund_base, MAX(0, SUM(submitted_unpaid_claimed_base) + total_reimbursed - total_settled_out))`
  - `item_net_expense_base = post_refund_base - effective_reimb`
- **跨两张报销单、跨月份完整守恒样例（验证零双扣）**：
  - **1 月**：购入 Item A = 51 元。报销单 R1 申报并现金打款 30 元（`paid_at = T1`），报销单 R2 申报并现金打款 20 元（`paid_at = T2 > T1`）。
  - **1 月下旬**：Item A 发生退款 20 元 → `post_refund_base(A) = 31`，总已报销 `50`，合计超额 `19`，按 LIFO 全归 R2（R2 进入 `over_reimbursed = 19`）。
  - **2 月**：购入 Item B = 100 元，提交报销单 R3 申报 100 元：
    - 预留阶段：R2 登记 `reimbursement_adjustments(type='next_claim_offset', status='reserved', amount=19, offset_target=R3)` → R2 仍维持 `over_reimbursed = 19`（未过账不提前结清）。
    - 过账阶段：公司向 R3 银行实付现金 `81` 元，同批写入 `reimbursement_payouts(cash=81, offset=19, total=100)` 与 `reimbursement_offset_applications(adjustment=R2_adj, payout=R3_p1, applied=19)` → R2 冲抵置 `applied` 且超额归 0 迁至 `settled`，R3 的 `reimbursed_base_cents = 100`（总已结报销额，**非** 81）。
  - **现金与公式双向核验**：
    - 实际现金流：支出 `51 + 100 = 151`；收回 `退款 20 + R1 现金 30 + R2 现金 20 + R3 现金 81 = 151` → 真实净支出 = **0**。
    - 明细统计公式：Item A `31 - MIN(31, 50 - 19) = 0`；Item B `100 - MIN(100, 100 - 0) = 0` → 合计净支出 = **0**（来源减已应用 `19`、目标实结计 `100` 仅现金收 `81`，完全守恒无双扣）。

### 4.5 固定资产与消耗品生命周期规则

- **固定资产（`assets`）**：
  - 保留原始不可变 `purchase_base_cents`（`NULL` 未知 vs `0` 免费），退款增量累计在 `refunded_base_cents`；净持有成本 `net_cost_base_cents = max(0, purchase_base_cents - refunded_base_cents - COALESCE(disposal_proceeds_base_cents, 0))`。
  - **日均持有成本分母规则**（当 `purchase_base_cents IS NOT NULL` 且 `status != 'returned'`）：
    - 截止日 `end_on`：`status IN ('sold', 'retired')` 取 `disposed_on`；`status IN ('in_use', 'idle')` 取当前空间时区今日。
    - 持有天数 `holding_days = MAX(1, julianday(end_on) - julianday(purchased_on) + 1)`（购入当日即计 1 天，避免除零）；`daily_holding_cost_cents = net_cost_base_cents / holding_days`。
  - **退款合法状态迁移表（绝不逆转历史处置）**：
    - 部分退款：仅更新 `refunded_base_cents`，保持原状态（`in_use`/`idle`/`sold`/`retired` 均不变）。
    - 原币全退 + 退货（`returned = true`）：仅允许从 `in_use` / `idle` 迁往 `returned` 并写入 `disposed_on = refunded_on`；若原状态已为 `sold` / `retired`，拒绝非法迁移（须先显式修正处置记录）。
    - 原币全退 + 仍持有（`returned = false`）：更新 `refunded_base_cents = purchase_base_cents`，**保持原状态不变**（绝不将 `idle`/`sold`/`retired` 强改回 `in_use`）。
- **日用消耗品（`consumables` + `consumable_logs`）**：
  - `stock_qty` 为未开封库存；一期单件在用（`active_open_qty IN (0, 1)`）。
  - **`open → finish` 三条硬约束**（均在单批 `db.batch()` 内原子校验）：① 已有在用件（`active_open_qty = 1`）或未开封库存不足（`stock_qty < 1`）时拒绝重复 `open`；② 无在用件（`active_open_qty = 0`）时拒绝 `finish`；③ 拒绝时间逆序（`finish` 须满足 `occurred_on >= opened_on`，再次 `open` 须满足 `finished_on IS NULL OR occurred_on >= finished_on`）。
  - **购入去重与数量上限**：通过部分唯一索引 `uq_consumable_logs_purchase_item` 限制同一 `order_item_id` 至多入库一次，且同批 `_batch_guard` 校验入库数量不超过该明细的合理购入份数。
  - **退货库存联动**：消耗品购入明细发生整件退货（`return_qty > 0`）时，在同批检查 `consumables.stock_qty >= return_qty`：足够则原子写负向 `adjust` 扣减 `stock_qty`；若因已开封导致 `stock_qty < return_qty`，**拒绝负库存**，允许财务退款入账但自动将对应明细标 `needs_review` 并提示人工执行库存盘点调整。

### 4.6 草稿批次撤销与空间解散清理

- **仅 `draft` 批次支持物理撤销**：单批上限 200 行，写入与删除按**逐行或小块参数化语句（每条 SQL ≤ 100 绑定参数，适配 D1 限额）**装入单次 `db.batch()` 执行。
- **冲突清单与 FK 完全一致**：
  - 系统分摊重算仅递增 `version`，用户手工编辑同步写入 `manually_edited_at`，据此准确区分系统重算与人工改动。
  - 撤销前同批先清理指向本批次且**已过期/未使用**的 `upload_tickets` / `asset_upload_tickets`（及其已过期的 `pending` 预占），再原子核查全部阻塞引用：`manually_edited_at IS NOT NULL`、跨批次 `orders`、无/异批次子 `order_items`、外部批次 `refunds`、`allocation_adjustments`、`reimbursement_items`、`assets`、`consumable_logs`、`file_links`、`asset_file_links` 及未过期 `upload_tickets` / `asset_upload_tickets`；命中任一即整批中止并返回可定位冲突清单。
  - 无冲突时按逆 FK 序删除 `refunds` → `order_items` → `orders` → `payments` → `transfers`，**同批删除关联 `idempotency_records`**，再置 `import_batches.status = 'rolled_back'`。
- **空间解散与可恢复 GC 队列（含 `finalizing` 排空与迟到写入复扫）**：
  1. 管理员/`owner` 发起解散 → `spaces.status = 'deleting'`（凭借 §2.5 写入屏障与 §2.2 邀请码空间活跃屏障，立刻拦截所有普通写、附件 confirm 发布及家庭邀请码核销）。
  2. confirm 阶段 2 的 `CopyObject` 严格绑定短请求超时（`AbortSignal.timeout(15s)` 配合 Workers 请求硬上限）；计算 `drain_after = MAX(put_url_expires_at, confirm_started_at) + grace`（`grace >= 5m`，远大于单次请求超时与重传窗口），并将全部空间 R2 对象键（包含 `staging_r2_key` 与所有已写入的 `final_r2_key`，统一采用 `spaces/{space_id}/` 前缀）入队 `file_gc_jobs`（`uq_file_gc_active_key` 活跃去重）。
  3. GC Worker 通过 `claim_token` + `leased_until` 租约领取到期任务（处理中崩溃超租约可被安全重领；超 `max_attempts` 进入 `dead_letter` 触发告警并支持管理员手工重试），扫描超期 `finalizing` 原子置 `expired` 后幂等清理暂存键与未发布定稿键，且**绝不删除普通运行期处于 `status = 'active'` 的定稿键**。针对 R2 `CopyObject` 源条件检查与目标提交非原子可能引发的极罕见迟到写入：
     - **普通超期 `finalizing` 回收**：首次删除完成后不立即丢弃追踪，自动追加一条带延迟 `not_before_at = now + 15m` 的 `reason = 'verify_delete'` 二次确认删除任务，再次对未发布 `final_r2_key`（前提仍为 `files.status != 'active'`）执行幂等 `DELETE`；
     - **空间解散前缀复扫**：在全部 `pending` / `finalizing` 排空、所有 `file_gc_jobs` 均为 `done` 且超过 `drain_after` 后，**在执行最终 D1 删除前**对 R2 执行一次 `prefix = "spaces/{space_id}/"` 列举复扫；若发现任何迟到对象即继续入队删除并复扫，直至前缀列表为空且超过最大在途窗口。
  4. 前缀复扫确认全空后，按严格逆 FK 序清理数据库（含过期 `upload_tickets`、`file_gc_jobs`、`invite_code_redemptions`、`invite_codes`）。将 `users.default_space_id = :space_id` 的用户回退至其 **Personal Space**，然后删除 `space_members` 和 `spaces`。

---

## 5. 深模块边界与核心测试 Seam 提案

### 5.1 深模块划分

| Module | 核心职责 | Interface 概览 | 依赖分类 |
| --- | --- | --- | --- |
| **Auth & Tenancy Module** | 原子首启、邀请码令牌核销、第三方 OAuth（`state`/`nonce`）、OAuth 2.1（RFC 8707/9728、单向 Refresh 家族、两层 DCR 与安全清理）、PAT、全路径 CSRF 与空间写入屏障 | `resolvePrincipal`, `assertSpaceAccess`, `bootstrapAdmin`, `redeemInvite`, `handleOAuth*`, `managePat`, `manageSpace` | D1 + `ExternalOAuthPort` + `ClockPort` |
| **Ledger Core Module** | 字典初始化、脱敏命令幂等、合并支付原地复用、冻结分摊与双下限显式调整、BigInt 比率折算、累计差值退款本金与汇差、多维查询与本位币汇总 | `manageDictionaries`, `recordPurchase`, `recordRefund`, `recordTransfer`, `adjustFrozenAllocation`, `queryLedger`, `getSpendingSummary`, `resolveReviewItem` | D1 + `ClockPort` |
| **Reimbursement Module** | `reimbursement_payouts` 流水、LIFO 超额归属、`reimbursement_adjustments` 复合 FK 冲抵与防环、两口径有效扣减 | `createOrUpdateReimbursement`, `recordPayout`, `recordAdjustment`, `planRefundReimbursementImpact`, `listReimbursements` | D1 + `ClockPort` |
| **Asset & Consumable Module** | 不可变原购入成本 + 合法退款迁移；消耗品单一购入去重、单件在用事件机与退货库存校验 | `manageAsset`, `listAssetsWithMetrics`, `manageConsumable`, `logConsumableEvent` | D1 + `ClockPort` |
| **Attachment Module** | 先写 `pending` `files` 再绑 ticket/PAT 持久目标、配额预占、ETag 条件复制定稿、魔数校验、租约式 `file_gc_jobs` | `createUploadTicket`, `requestPresignedUpload`, `confirmUpload`, `requestPresignedDownload`, `runFileGc`, `listAttachments` | D1 + `ObjectStoragePort` + `ClockPort` |
| **Import & Export Module** | ≤ 200 行分块参数化草稿导入、冲突感知原子撤销与幂等清理、全量 JSON+CSV 导出、空间解散编排 | `importBatchDraft`, `commitImportBatch`, `rollbackImportBatch`, `exportSpaceData`, `dissolveSpace` | D1 + `ClockPort` |
| **Transport Surfaces** | Hono 路由（`Origin`/Fetch Metadata/CSRF/Rate Limit + Web/Admin/OAuth/MCP） | `createApp(deps)` → `fetch(Request)` | 组合上述 6 个深模块 |

### 5.2 核心测试 Seam 提案（供 `to-spec` 前确认）

1. **主外部测试 Seam（1 个）**：`createApp(deps).fetch(request)` 运行于 **workerd / Miniflare（Wrangler 本地 D1 binding）**。
   - 真实执行分期迁移前缀（每张 Ticket 必以其累计迁移前缀跑通首个真实写入）与真实 `db.batch()`；
   - 通过单命令外部接口验证并发冲突回滚（邀请码最后名额竞争、Refresh 并发轮换与重用吊销、空间解散与写入竞态、跨聚合乐观锁冲突、GC 崩溃重领与重复清理）。
2. **3 个真实外部 Port（领域 Fake + 独立 Adapter 契约测试）**：
   - **`ObjectStoragePort`**：领域测试用内存 Fake；独立 **R2 Adapter 契约测试**针对真实 Cloudflare R2 验收 SigV4、`Content-Length`、`If-None-Match: *`、ETag `CopySourceIfMatch` 与浏览器 CORS。
   - **`ExternalOAuthPort`**：领域测试用可控 Fake IdP；独立 **IdP & MCP 契约测试**验收真实 GitHub/Google 回调（含 OIDC `nonce`）与 MCP RFC 8707/9728 Discovery。
   - **`ClockPort`**：虚拟时钟严格覆盖公历非法日期拒绝、固定毫秒 UTC 比较、DST 跨日边界、令牌/票据过期与默认时区变更语义。
3. **明确拒绝的假 Seam**：不抽 DAO/Repository 接口、不 Mock SQL、不以裸内存 SQLite 替代 D1 binding。

---

## 6. 高内聚 MCP 深工具清单（14 个）

所有工具通过无状态 Streamable HTTP MCP 暴露，校验 `aud = MCP_RESOURCE_URI`、`scope` 与实时 `space_members`，均接受可选 `space_id`（缺省取默认空间）：

| # | 工具名 | 所需 Scope | 业务意图与核心输入 | 核心输出与副作用 |
| --- | --- | --- | --- | --- |
| 1 | `list_spaces` | `ledger:read` | 查询当前用户有 **Membership** 的全部 **Space** | 返回空间列表（id、类型、名称、角色、本位币、是否锁定、时区、是否默认） |
| 2 | `set_default_space` | `ledger:write` | 切换默认 **Space** | 实时校验成员资格与空间 `active` 后更新 |
| 3 | `manage_ledger_dictionaries` | `ledger:read/write` | 维护两层账户（渠道/资金账户、余额快照）与二级分类 | 校验账户种类与两层无环分类，返回最新字典 |
| 4 | `record_purchase` | `ledger:write` | 单笔或合并支付入账（`idempotency_key`、账户、外部单号、币种/比率、订单与明细、可选关联资产/消耗品） | 命令级脱敏幂等（不存敏感上传链接）；单批原子完成 Payment 原地复用、未冻结明细最大余数分摊、本位币锁定；需传附件时另调 `request_attachment_upload` |
| 5 | `record_refund` | `ledger:write` | 按 `order_item_id` 记全额或部分退款（`idempotency_key`、原币额、实收本位币、日期、退货标志） | 单批跨聚合锁校验原币上限、累计差值算本金与显式汇差、冻结明细、联动资产合法状态与多报销单 LIFO 超额重算、消耗品退货库存检查 |
| 6 | `record_transfer` | `ledger:write` | 记录同空间内两 **Funding Account** 内部流转（`idempotency_key`） | 命令级幂等写入 `transfers`，不计收支 |
| 7 | `query_ledger` | `ledger:read` | 多维检索流水/订单/明细与待核对队列 | 返回分页结构化流水及明细拆解 |
| 8 | `get_spending_summary` | `ledger:read` | 按空间本位币汇总收支（报销扣减口径开关、`exclude_needs_review`） | 返回明细级净支出、单列 `fx_gain_loss_base_cents` 与 `needs_review` 提示 |
| 9 | `resolve_review_item` | `ledger:write` | 修正待核对条目或对冻结明细执行显式 `allocation_adjustments` | 单批校验原币与本位币双下限并联动下游重算后更新 `reconcile_status` |
| 10 | `manage_reimbursement` | `ledger:read/write` | 创建/编辑报销单、提交、记入 `reimbursement_payouts`、登记 `reimbursement_adjustments` 或查询 | 强制复合 FK 绑定来源明细、校验防环与余额上限 |
| 11 | `manage_asset` | `ledger:read/write` | 固定资产建档（关联明细或旧物补录）、更新状态（闲置/出售/报废/退货）与指标查询 | 返回不可变原成本、累计退款、保修与日均持有成本 |
| 12 | `manage_consumable` | `ledger:read/write` | 消耗品建档、补货/开封/用完/盘点日志（带 `idempotency_key`）与周期查询 | 单批维护未开封库存、单件在用约束、平均周期与预计耗尽日 |
| 13 | `request_attachment_upload` | `ledger:read/write` | 为指定实体申请短时单次上传票据或列出实体已有活跃附件摘要 | 远程 MCP 返回一次性上传页链接（不含二进制，不入幂等缓存与访问日志） |
| 14 | `manage_import_batch` | `ledger:read/write` | 查询导入批次、提交草稿或对 `draft` 批次执行冲突感知原子撤销 | 返回批次统计、可定位冲突清单或原子撤销确认 |

---

## 7. 极简 Web 看板与附件直传安全时序

### 7.1 极简 Web 看板 5 个页面

1. **收支总览与筛选**：月度/区间本位币净支出、二级分类占比、汇差单列、报销扣减口径切换（`已提交+已打款` / `仅已打款`）、`needs_review` 徽标与排除开关、按付款人/账户/分类/会计类型筛选。
2. **待核对队列**：集中处理分摊差额、估算明细、`draft/submitted` 超额报销告警、已打款 `over_reimbursed` 冲抵提醒、消耗品退货负库存告警与 `draft` 导入批次。
3. **报销单管理与发票直传**：报销单状态看板、分次打款流水登记、`cash_return` / `next_claim_offset` 冲抵登记及浏览器直传 R2 挂载/预览小票与发票。
4. **资产与消耗品清单**：固定资产保修、原成本/退款调减/日均成本与出售/报废/退货登记；消耗品未开封库存、一键「开封/用完」与预计耗尽提醒。
5. **空间与系统设置**：个人/家庭空间管理、成员/角色与邀请码、两层账户与二级分类、PAT 创建与即时吊销、一键导出全量 JSON+CSV、空间解散触发（管理员另见 `/admin` DCR 与 GC dead-letter 运维面板）。

### 7.2 附件先写 `pending` 再认领、条件复制定稿与租约 GC 时序

```mermaid
sequenceDiagram
    actor User as 用户 / 本地 Agent / iOS 快捷指令
    participant MCP as 远程 MCP 客户端
    participant Worker as Cloudflare Worker (Hono)
    participant D1 as Cloudflare D1
    participant R2 as Cloudflare R2

    Note over User,R2: 路径 A：远程 MCP 触发短时单次 Web 上传（须登录本人 Web Session）
    MCP->>Worker: request_attachment_upload(target)
    Worker->>D1: 写入屏障 + 校验目标同空间存在 -> 写入 upload_tickets(channel='web_ticket', 15m)
    Worker-->>MCP: 返回 /upload?ticket=...（不入幂等表、不写查询串日志）
    User->>Worker: 打开 /upload（校验本人 Web Session；replaceState 清 URL + no-referrer）
    User->>Worker: POST /api/web/files/presign-by-ticket (Origin + Fetch-Site + CSRF + 元数据)
    Worker->>D1: 单次 db.batch(): 1) 写入屏障+配额预检 2) INSERT files(pending) 3) UPDATE upload_tickets SET claimed_file_id=:fid WHERE claimed_file_id IS NULL 4) _batch_guard 断言认领与配额
    Note right of D1: 同 ticket 重试直接返回已绑定的同一 pending file_id，绝不重复建记录
    Worker-->>User: 返回短时 Presigned PUT URL (5m, 绑定 key/Content-Length/If-None-Match:*)
    User->>R2: HTTP PUT 上传至暂存键（带 Content-Length 与 If-None-Match:*）
    R2-->>User: 200 OK
    User->>Worker: POST /api/web/files/{file_id}/confirm (重鉴权，强制使用 ticket 持久绑定目标)
    Worker->>R2: HEAD 取 ETag 与真实字节数 + Range(0-4095) 验魔数/白名单 MIME
    Worker->>D1: 阶段 1 db.batch(): 写入屏障(space active+member) + CAS files(pending -> finalizing, 持久化 final_r2_key & confirm_started_at)
    Worker->>R2: 阶段 2: CopyObject(CopySourceIfMatch: head_etag, timeout=15s) 固化至不可变定稿键 spaces/{space_id}/final/{file_id}
    Worker->>D1: 阶段 3 db.batch(): 写入屏障(space active+member) + CAS files(finalizing -> active, r2_key=final_r2_key) + 写复合 FK file_links + 置 ticket.used_at + staging_r2_key 入队 file_gc_jobs
    Note right of Worker: 阶段 2 崩溃或阶段 3 因 space=deleting 失败时，超期(grace>=5m) GC 置 expired 清理两键并追加 +15m verify_delete 复删；空间解散删 D1 前执行 spaces/{space_id}/ 前缀列举复扫防迟到写入
    Worker-->>User: 上传确认完成

    Note over User,R2: 路径 B：本地 Agent / iOS 快捷指令走 PAT 持久目标直传
    User->>Worker: POST /api/files/presign (Bearer PAT + 目标与元数据)
    Worker->>D1: 单次 db.batch(): 写入屏障+配额 -> INSERT files(pending, staging_r2_key) -> INSERT upload_tickets(channel='pat_direct', claimed_file_id=:fid, 绑定目标列)
    Worker-->>User: 返回短时 Presigned PUT URL (5m)
    User->>R2: HTTP PUT 直传原图
    User->>Worker: POST /api/files/{file_id}/confirm (Bearer PAT 重鉴权 + 读取持久化目标 + 魔数 + 阶段 1/2/3 两阶段定稿)
    Worker->>D1: pending -> finalizing(持久化 final_r2_key) -> active + 写 file_links + 置 used_at + 暂存键入队 GC

    Note over User,R2: 路径 C：下载（仅 active）与租约式 GC
    User->>Worker: GET /api/files/{file_id}/download-url (Cache-Control: no-store, no-referrer)
    Worker->>D1: 校验成员资格且 files.status = 'active'
    Worker-->>User: 返回短时 Presigned GET URL (TTL=2m，说明到期前存在固有撤权窗口)
    Note over Worker,R2: GC 仅在 put_url_expires_at / confirm_started_at + grace 后以租约领取清理 pending/finalizing 暂存与未发布定稿键，绝不删除 active 定稿键
```

---

## 8. 4 阶段垂直切片路线图、迁移归属与 Ticket 草案（16 个）

> **分期迁移与验收铁律**：每张 Ticket 只能创建和访问其**累计迁移前缀**内已存在的表；跨期可选联动严格按下方启用时点接入（早期 handler 禁止查询尚未迁移的表）；每张 Ticket 交付验收必须以其累计迁移前缀在真实本地 D1 binding 上跑通首个真实写入。

### 8.1 分期迁移归属与跨期联动启用矩阵

| Ticket | 增量新增表 | 跨期可选联动启用时点 |
| --- | --- | --- |
| **T1** | `system_state`, `_batch_guard` | 底座与并发乐观锁回滚演示 |
| **T2** | `users`, `user_identities`, `spaces`, `space_members`, `invite_codes`, `invite_code_redemptions`, `oauth_login_states`, `web_sessions` | 原子首启、邀请码核销、空间写入屏障基线 |
| **T3** | `personal_access_tokens` | PAT 鉴权与 MCP 基础网关 |
| **T4** | `oauth_clients`, `oauth_refresh_families`, `oauth_auth_codes`, `oauth_refresh_tokens` | MCP OAuth 2.1 + DCR 接入 `/mcp` |
| **T5** | `import_batches`, `idempotency_records`, `accounts`, `categories`, `transfers` | 前置 `import_batches` 与 `idempotency_records`，使 `transfers` 与后续交易表立即可写 |
| **T6** | `payments`, `orders`, `order_items` | 单笔 `record_purchase`（尚不触发报销/资产/消耗品联动） |
| **T7** | `allocation_adjustments`, `refunds` | 合并支付重算与 `record_refund`（此时仅校验原币/本位币并置冻结，尚不查报销/资产表） |
| **T8** | （无新表） | `query_ledger` / `get_spending_summary` 基础汇总（报销扣减项固定返回 0，待 T9 实装） |
| **T9** | `reimbursements`, `reimbursement_items`, `reimbursement_payouts`, `reimbursement_adjustments`, `reimbursement_offset_applications` | 在 `record_refund` 与 `adjustFrozenAllocation` 启用报销超额重算；在 `get_spending_summary` 启用两口径报销扣减 |
| **T10** | `files`, `file_gc_jobs`, `file_links`（4 目标）, `upload_tickets`（4 目标） | 启用支付/订单/明细/报销单附件直传与 GC（不访问尚未迁移的 `assets`） |
| **T11** | （无新表） | 待核对队列闭环 |
| **T12** | `assets`, `asset_file_links`, `asset_upload_tickets` | 在 `record_purchase` 启用资产建档联动、在 `record_refund` 启用资产退款/退货联动、启用资产附件直传 |
| **T13** | `consumables`, `consumable_logs` | 在 `record_purchase` 启用消耗品入库联动、在 `record_refund` 启用消耗品退货库存联动 |
| **T14–T16** | （无新表） | 启用 `import_batches` CLI 草稿/冲突撤销、多渠道解析器、全量导出、空间解散与 D1/R2 备份恢复演练 |

### 8.2 16 个 Tracer-Bullet Ticket 草案（无漏边、无传递冗余边）

#### Phase 1：底座、认证、字典、日常记账与总览闭环

1. **T1：工程脚手架、健康检查与本地 D1 Binding Seam 底座**
   - **Blocked by**：None（可立即启动）
   - **交付行为**：搭建 Cloudflare Workers + Hono + TypeScript + 静态前端骨架与脱敏模板；落地增量迁移 runner、`system_state`、`_batch_guard` 与 `/healthz`；建立 workerd/Miniflare 本地 D1 binding + `ClockPort` Seam 测试套件并实测演示乐观锁并发冲突与整批回滚。
2. **T2：管理员首启初始化、邀请码原子核销、第三方 OAuth 登录与 Space-first 多空间底座**
   - **Blocked by**：T1
   - **交付行为**：增量迁移 T2 表；实现带 `BOOTSTRAP_SECRET` 恒定时间校验的原子首启（验收未授权首启被拒与并发竞争零残余）、邀请码 `last_write_token` + 目标空间 `active` `_batch_guard` 原子核销（验收最后名额竞争/过期/吊销/与解散交错零残余）、GitHub/Google OAuth（`state` + OIDC `nonce`）、全路径同源+Fetch Metadata+CSRF Web Session、空间写入屏障与 Web 设置页空间/成员管理。
3. **T3：个人 PAT 鉴权与无状态 Streamable HTTP MCP 基础网关**
   - **Blocked by**：T2
   - **交付行为**：增量迁移 `personal_access_tokens`；交付 Web PAT 创建与即时吊销 UI；上线无状态 Streamable HTTP MCP 端点（含 `Origin` 校验、401 `WWW-Authenticate`、凭证路径矩阵隔离）并跑通 `list_spaces` / `set_default_space`。
4. **T4：OAuth 2.1（PKCE S256 + RFC 8707 Resource + 单向 Refresh 家族 + D1 DCR）**
   - **Blocked by**：T3
   - **交付行为**：增量迁移 T4 表；实现 RFC 9728/8707 元数据与资源绑定、单向 `parent_token_id` Refresh 原子轮换与复用整族吊销、授权码重放吊销家族、统一两阶段保留期清理（独立清理与 DCR 均补真实兑换后再回收验收）、两层 DCR 防护、`/api/admin/*` 预注册恢复与 CSRF 保护及 Discovery 契约测试。
5. **T5：两层账户字典、二级分类、导入/幂等基表与内部资金流转**
   - **Blocked by**：T3
   - **交付行为**：增量迁移 T5 表（含前置 `import_batches` 与 `idempotency_records`）；新空间自动初始化默认中文二级分类；交付 `manage_ledger_dictionaries` / `record_transfer` MCP 工具（含脱敏幂等与并发冲突重读）与 Web 设置页字典管理。
6. **T6：单笔可靠入账、多币种整数比率折算与空间时区回填**
   - **Blocked by**：T5
   - **交付行为**：增量迁移 T6 表；交付单笔 `record_purchase`：命令级脱敏幂等、默认 `order_item` 生成、BigInt 整数次级单位比率折算（转回 JS 安全整数传 D1）、首笔入账冻结 `base_currency`、严格公历日期与空间时区 `*_on` 回填及完整 `ON CONFLICT` 契约。
7. **T7：合并支付幂等勾稽、分摊冻结重算与明细级退款（锚点累计差值本金 + 汇差）**
   - **Blocked by**：T6
   - **交付行为**：增量迁移 T7 表（`refunds` 无冗余 `payment_id`）；交付合并支付原地复用 `payment.id`、未冻结明细稳定最大余数重算、冻结明细双下限审计调整并固化退款计价锚点（`allocation_adjustments`）、支付币与本位币双向守恒、`record_refund`（锚点剩余池累计差值防负尾差 + 显式 `fx_gain_loss_base_cents`，验收「有历史退款→更正→部分退→全退」组合路径）。
8. **T8：多维流水查询、本位币收支汇总与 Web 收支总览页**
   - **Blocked by**：T7
   - **交付行为**：交付 `query_ledger` / `get_spending_summary` MCP 工具（默认纳入 `needs_review` 并提示计数/金额，支持排除筛选，单列汇差）与 Web「收支总览与筛选」页面，完成 Phase 1 端到端闭环。

#### Phase 2：垫付报销、R2 附件直传与待核对队列

9. **T9：垫付报销拆分、部分打款流水、退款超额冲抵状态机与 Web 报销基础页**
   - **Blocked by**：T8
   - **交付行为**：增量迁移 T9 表（含 `reimbursement_offset_applications`）；实现 `reimbursement_payouts` 流水、按明细 LIFO 超额归属、`reserved`/`applied`/`cancelled` 冲抵生命周期与目标过账双复合外键 + `_batch_guard` 显式绑定（验收同一目标跨明细、分次过账、取消、重放、防重复消费以及**金额正确但目标报销单错误被拒绝并回滚**）、二次退款重开 `over_reimbursed`、`claim_excess_flagged` 阻塞超额提交、与 `record_refund`/`adjustFrozenAllocation` 跨聚合乐观锁单批联动、`get_spending_summary` 两口径实装、`manage_reimbursement` 与 Web 报销管理页。
10. **T10：R2 Presigned 附件直传直下、先写后认领、两阶段定稿与租约 GC 闭环**
    - **Blocked by**：T4, T9
    - **交付行为**：增量迁移 T10 表（4 目标 `file_links` / `upload_tickets`，不依赖 `assets`）；交付 `ObjectStoragePort` 与真实 R2 契约测试（SigV4 + `Content-Length` + `If-None-Match: *` + ETag `CopySourceIfMatch` + CORS）；实现先写 `pending` 再认领 ticket/PAT 持久目标、confirm 魔数校验与 `pending → finalizing(持久化 final_r2_key) → active` 两阶段定稿（阶段 2 15s 短超时）、租约式 `file_gc_jobs` 与延迟 `verify_delete` 二次复删（验收复制返回前后崩溃恢复、**CopyObject 迟到晚于首次 GC**、空间置 `deleting` 时 confirm 进行中及绝不误删 `active` 定稿键）、`request_attachment_upload` 及 Web 报销/订单页增量接入发票直传与预览。
11. **T11：待核对队列闭环（MCP 修正工具 + Web 审核页）**
    - **Blocked by**：T9
    - **交付行为**：交付 `resolve_review_item` MCP 工具与 Web「待核对队列」页面，统一处理分摊差额、估算明细补齐、冻结明细审计调整与超额报销提醒。

#### Phase 3：固定资产与日用消耗品

12. **T12：固定资产建档、退货/处置、保修、日均持有成本与资产附件**
    - **Blocked by**：T10
    - **交付行为**：增量迁移 T12 表（`assets`、`asset_file_links`、`asset_upload_tickets`）；实现不可变原购入成本 + `refunded_base_cents` 派生净成本、合法退款状态迁移（绝不逆转历史处置）、出售/报废/退货必填 `disposed_on`、日均持有成本（分母 `MAX(1, julianday(end_on) - julianday(purchased_on) + 1)`，购入当日计 1 天，在用取空间今日、已处置取 `disposed_on`）、与 `record_purchase`/`record_refund` 单批联动、资产保修凭证附件直传、`manage_asset` 与 Web 资产清单页。
13. **T13：日用消耗品库存、开封/用完日志、购入去重与耗尽周期推算**
    - **Blocked by**：T6
    - **交付行为**：增量迁移 T13 表；实现购入即计日常支出（`uq_consumable_logs_purchase_item` 去重）、未开封库存与单件在用 `open → finish` 硬约束（拒绝 `active_open_qty = 1` 时重复 `open`、拒绝 `active_open_qty = 0` 时 `finish`、拒绝 `finished_on < opened_on` 或早于前次 `finished_on` 的时间逆序）、退货负库存防护与 `needs_review` 提示、平均周期与预计耗尽日推算、`manage_consumable` 与 Web 消耗品清单页。

#### Phase 4：历史导入、全量导出与备份恢复演练

14. **T14：历史账单单源 CSV 草稿导入 CLI、批次审核与冲突感知原子回滚**
    - **Blocked by**：T11, T12, T13
    - **交付行为**：交付首个主流渠道 CSV 本地清洗导入 CLI（单批 ≤ 200 行按 ≤ 100 绑定参数分块经 PAT 写入 `draft`）；实现仅 `draft` 可物理撤销、自动清理过期未使用 ticket、全量 FK 引用与手工编辑冲突检测、同批清理关联 `idempotency_records`、`manage_import_batch` 与 Web 批次审核/确认/回滚页。
15. **T15：扩展多渠道历史账单 CSV 解析器（微信 / 支付宝 / 淘宝 / 银行）**
    - **Blocked by**：T14
    - **交付行为**：在已验证的导入批次契约上补齐其余主流渠道 CSV 解析器、去重键映射与合成脱敏夹具回归测试。
16. **T16：全量数据导出（JSON+CSV）、空间解散 GC 与 D1/R2 备份恢复演练模板**
    - **Blocked by**：T12, T13
    - **交付行为**：交付 Web 设置页一键导出空间全量 JSON+CSV、空间解散（`deleting` 写入屏障 + 排空所有 `pending`/`finalizing` 与 `file_gc_jobs` + 删 D1 前 `spaces/{space_id}/` 前缀列举复扫防 CopyObject 迟到写入，验收解散与 confirm/邀请核销交错及迟到晚于首次 GC + 严格逆序清理与 `default_space_id` 回退个人空间）、脱敏的 D1 定期 SQL 备份 + R2 原件清单同步脚本、定时工作流模板及可执行的本地恢复演练脚本。
