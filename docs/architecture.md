# Ledger 技术架构蓝图

本文档沉淀 `nil-err/ledger` 经多轮需求访谈、两轮独立架构评审及真实多平台账单数据模型增强（Q1–Q12）后的完整技术蓝图，涵盖系统架构、认证与浏览器安全边界、D1 原子并发与迁移安全契约、完整 `STRICT` SQLite Schema（含已上线基线 `0001..0009` 与增量演进 `0010..0016`）、核心状态机与计算口径、深模块边界与测试 Seam、15 个 MCP 深工具契约（全量 `< 1.8KB` 精简 Schema）、极简 Web 看板职责及含 Phase 2.5（M0–M2）的 19 个垂直切片交付路线图。

> 阅读前置：领域术语以仓库根目录 [GLOSSARY.md](../GLOSSARY.md) 为唯一权威词汇表；不可逆架构取舍与 ADR 演进关系详见 [docs/adr/](adr/)（其中 [ADR-0004](adr/0004-multi-source-statements-and-payment-legs.md) 与 [ADR-0005](adr/0005-incomes-beneficiaries-and-unmatched-refunds.md) 显式扩展/修正了 [ADR-0002](adr/0002-order-items-as-single-accounting-source.md)）。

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
    - 业务本地日期统一命名为 `*_on`（如 `paid_on`、`ordered_on`、`refunded_on`、`transferred_on`、`received_on`、`purchased_on`、`opened_on`、`finished_on`、`occurred_on`、`settled_on`、`disposed_on`），格式 `YYYY-MM-DD`，省略时按空间当前 IANA 时区回填，严禁使用 UTC 日期直接回填。**空间修改默认时区仅影响后续新记账与相对“今日”的计算，绝不追溯改写历史 `*_on` 本地日期。**
    - 审计时间戳统一命名为 `*_at`，存储固定 3 位毫秒精度的 UTC ISO-8601 字符串且以 `Z` 结尾（`YYYY-MM-DDTHH:MM:SS.sssZ`）。
    - **应用层严格校验**：DDL 中的 `GLOB` / `LIKE '%Z'` 仅作粗粒度形态兜底；应用层写入前必须对全部 `*_on` 做严格公历合法性校验（如拒绝 `2026-02-30`、月份 `13`）并对全部 `*_at` 归一化为固定 24 字符毫秒精度 UTC `Z` 文本，保证文本字典序比较与时间序严格一致。

### 1.2 显式 Non-Goals（一期明确不做）

- 彻底放弃 Notion 同步层，不维护任何外部笔记双向同步。
- 不开放公网自助注册，不自建邮箱发信（SMTP）与密码找回流程。
- 不使用 Cloudflare KV 存储 OAuth 授权码、Refresh Token、吊销状态或 DCR 客户端（规避免费版 1,000 写/天上限与最终一致性）。
- 不在 **Household Space** 内叠加记录级 `private/shared` 可见性字段；一期不做 `viewer` 只读角色，也不做行级“仅允许修改自己记录”锁（空间级 **Beneficiary** 与 **Settlement Role** 仅用于消费归属与筛选分组，不构成行级可见性 ACL）。
- 一期不做成员间 AA 欠款清算（Splitwise），但保留 `payer_user_id`、`claimant_user_id`、`recipient_user_id`、`beneficiary_id` 及 `incomes(income_type = 'shared_recovery')` 支持按人筛选汇总与实收 AA/代付回款记录。
- 不做强复式记账与账户余额实时强制对平（保留两层账户字典与可选余额校准快照）。
- 不在 Cloudflare Worker 内代理大文件传输、执行图片压缩，也不在 Worker 服务端解密微信加密 `.xlsx` 或全量解析超大 `GB18030` `.csv`（均由本地 CLI 解密转码并按小分片经 PAT 上传）。

---

## 2. 系统架构、认证与浏览器安全边界

### 2.1 整体架构

```mermaid
flowchart TB
    subgraph Clients["客户端入口"]
        MCPClient["远程 AI Agent<br/>(Streamable HTTP MCP + OAuth 2.1)"]
        LocalClient["本地 CLI / iOS 快捷指令 / 账单解析导入器<br/>(Bearer PAT, 本地解密 .xlsx / GB18030 .csv 分片上传)"]
        Browser["极简 Web 看板<br/>(Static Assets + Same-Origin Session)"]
    end

    subgraph Edge["Cloudflare Worker (Hono)"]
        EdgeGuard["Origin / CSRF / Rate Limit / Auth Guard<br/>(JWT / PAT / Session + Live space_members)"]
        MCPSurface["MCP Transport Surface<br/>(Stateless Streamable HTTP, 15 Deep Tools < 1.8KB)"]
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
| **草稿 PAT** | Web 会话逐批签发，D1 实时校验 PAT、授权和成员关系 | 仅 `POST /api/imports/batches` 和 `POST /api/imports/batches/:id/chunks` | 独占 `imports:draft`，禁止读取、提交、回滚、MCP 和附件操作，详见 §4.9 |
| **普通 PAT** | D1 存 SHA-256 哈希，Web 即时吊销（实时查 `revoked_at IS NULL`） | `/mcp`、`/api/files/presign`、`/api/files/:id/confirm`、`/api/files/:id/download-url`、`/api/imports/*`、`/api/export` | 受 `scopes_json` 约束；禁止访问 `/api/web/*` 与 `/api/admin/*`（一律 403）；禁止管理 PAT、变更 `owner`、生成邀请码或解散空间 |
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
3. **成员角色归属写入校验与历史保留**：写入或修改 `payments.payer_user_id`、`reimbursements.claimant_user_id`、`incomes.recipient_user_id`、`beneficiaries.linked_user_id` 时在同批 `_batch_guard` 中校验该用户当前属于 `space_members(space_id, user_id)`；成员后续退出或被移除后，历史记录完整保留其 `user_id`（外键指向 `users(id) ON DELETE RESTRICT`）。

---

## 3. 完整 D1 SQLite `STRICT` Schema 蓝图（已上线基线 `0001..0009` + 增量演进 `0010..0016`）

> 说明：
> 1. **已合并迁移不可变铁律**：仓库 `migrations/0001..0009`（对应 T1–T11）已合入 `main` 并部署上线，**严禁修改任何已合并的 `0001..0009` 文件**；§3.1–§3.4 为基线设计快照（以 `migrations/0001..0009` 实际 SQL 为线上基线真相）。
> 2. **向前增量演进**：真实多平台账单模型增强通过 `0010_m1_bill_model_core.sql`（§3.5，M1）与 `0011_m2_multi_source_import.sql`（§3.6，M2）向前迁移；Phase 3 固定资产与消耗品表位于 §3.7（`0015` / `0016`，直接复用 M1 的 `categories.direction` 与 `incomes.asset_sale_proceeds`，不依赖 `0011`）。
> 3. 全表启用 `STRICT`、`PRAGMA foreign_keys = ON`，空间内引用一律使用复合外键 `(space_id, ref_id)`，财务历史表一律 `ON DELETE RESTRICT`。涉及改 `CHECK` / `NOT NULL` / 复合 FK 的重建严格遵循 §4.7 的 D1 6 步安全重建协议。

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

### 3.5 核心账务模型增强增量迁移（M1：`0010_m1_bill_model_core.sql`）

> 本迁移严格基于已合并的 `migrations/0001..0009` 向前演进：在单一 D1 迁移事务顶部开启 `PRAGMA defer_foreign_keys = ON;`，按 §4.7 验证过的 6 步重建协议（`_tmp_<t> -> DROP <t> -> CREATE <t> -> INSERT INTO <t> -> DROP _tmp_<t>`）安全重建需扩展 `CHECK` / 放宽 `NOT NULL` / 增加复合 FK 的 7 张表（`accounts`、`categories`、`transfers`、`idempotency_records`、`payments`、`order_items`、`refunds`），新增 `beneficiaries`、`payment_legs`、`incomes` 三张一级表，并确定性回填历史 `payments` 的主资金腿与渠道优惠腿。

```sql
PRAGMA defer_foreign_keys = ON;

-- [Migration: M1 / 0010] 1. 重建 accounts：funding_subtype 扩展 'investment'（Q6）
-- 入向外键：transfers(from/to)、payments(channel/funding)、reimbursement_payouts(reimbursed_account)
CREATE TABLE _tmp_accounts (
  id TEXT PRIMARY KEY,
  space_id TEXT NOT NULL,
  name TEXT NOT NULL,
  account_kind TEXT NOT NULL,
  funding_subtype TEXT,
  currency TEXT NOT NULL,
  billing_day INTEGER,
  due_day INTEGER,
  balance_snapshot_cents INTEGER,
  balance_snapshot_at TEXT,
  is_archived INTEGER NOT NULL,
  created_at TEXT NOT NULL,
  updated_at TEXT NOT NULL
) STRICT;

INSERT INTO _tmp_accounts
SELECT id, space_id, name, account_kind, funding_subtype, currency, billing_day, due_day,
       balance_snapshot_cents, balance_snapshot_at, is_archived, created_at, updated_at
FROM accounts;

DROP TABLE accounts;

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
    (account_kind = 'payment_channel'
      AND funding_subtype IS NULL
      AND billing_day IS NULL
      AND due_day IS NULL
      AND balance_snapshot_cents IS NULL
      AND balance_snapshot_at IS NULL) OR
    (account_kind = 'funding_account'
      AND funding_subtype IS NOT NULL
      AND funding_subtype IN ('debit_card', 'credit_card', 'cash', 'stored_value', 'investment', 'other')
      AND (funding_subtype = 'credit_card' OR (billing_day IS NULL AND due_day IS NULL)))
  ),
  CHECK ((balance_snapshot_cents IS NULL) = (balance_snapshot_at IS NULL)),
  UNIQUE (space_id, id, account_kind),
  UNIQUE (space_id, account_kind, name)
) STRICT;

INSERT INTO accounts
SELECT id, space_id, name, account_kind, funding_subtype, currency, billing_day, due_day,
       balance_snapshot_cents, balance_snapshot_at, is_archived, created_at, updated_at
FROM _tmp_accounts;

DROP TABLE _tmp_accounts;

CREATE INDEX idx_accounts_space_kind ON accounts(space_id, account_kind, is_archived, name);

-- [Migration: M1 / 0010] 2. 重建 categories：增加 direction ('expense'/'income') 与同向自引用复合外键（Q1）
-- 入向外键：categories 自引用、order_items(category_id)
CREATE TABLE _tmp_categories (
  id TEXT PRIMARY KEY,
  space_id TEXT NOT NULL,
  level INTEGER NOT NULL,
  parent_id TEXT,
  parent_level INTEGER NOT NULL,
  name TEXT NOT NULL,
  sort_order INTEGER NOT NULL,
  is_archived INTEGER NOT NULL,
  created_at TEXT NOT NULL,
  updated_at TEXT NOT NULL
) STRICT;

INSERT INTO _tmp_categories
SELECT id, space_id, level, parent_id, parent_level, name, sort_order, is_archived, created_at, updated_at
FROM categories;

DROP TABLE categories;

CREATE TABLE categories (
  id TEXT PRIMARY KEY,
  space_id TEXT NOT NULL REFERENCES spaces(id) ON DELETE RESTRICT,
  direction TEXT NOT NULL DEFAULT 'expense' CHECK (direction IN ('expense', 'income')),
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
  UNIQUE (space_id, id, direction),
  UNIQUE (space_id, id, level, direction),
  FOREIGN KEY (space_id, parent_id, parent_level, direction)
    REFERENCES categories(space_id, id, level, direction) ON DELETE RESTRICT
) STRICT;

INSERT INTO categories (
  id, space_id, direction, level, parent_id, parent_level, name, sort_order, is_archived, created_at, updated_at
)
SELECT id, space_id, 'expense', level, parent_id, parent_level, name, sort_order, is_archived, created_at, updated_at
FROM _tmp_categories
ORDER BY level ASC, id ASC;

DROP TABLE _tmp_categories;

-- 同空间内允许支出树与收入树各自存在同名分类（如"其他"/"红包"）
CREATE UNIQUE INDEX uq_categories_space_dir_parent_name
  ON categories(space_id, direction, COALESCE(parent_id, ''), name);
CREATE INDEX idx_categories_parent ON categories(space_id, parent_id);
CREATE INDEX idx_categories_space_dir ON categories(space_id, direction, is_archived, sort_order);

-- [Migration: M1 / 0010] 3. 重建 transfers：扩展 investment_purchase / investment_redeem（Q6，零入向外键）
CREATE TABLE _tmp_transfers (
  id TEXT PRIMARY KEY,
  space_id TEXT NOT NULL,
  from_account_id TEXT NOT NULL,
  to_account_id TEXT NOT NULL,
  funding_account_kind TEXT NOT NULL,
  transfer_type TEXT NOT NULL,
  currency TEXT NOT NULL,
  amount_cents INTEGER NOT NULL,
  base_amount_cents INTEGER NOT NULL,
  fx_rate_num INTEGER,
  fx_rate_den INTEGER,
  fx_source TEXT,
  transferred_on TEXT NOT NULL,
  idempotency_key TEXT NOT NULL,
  import_batch_id TEXT,
  version INTEGER NOT NULL,
  manually_edited_at TEXT,
  note TEXT,
  created_by_user_id TEXT NOT NULL,
  created_at TEXT NOT NULL,
  updated_at TEXT NOT NULL
) STRICT;

INSERT INTO _tmp_transfers SELECT * FROM transfers;
DROP TABLE transfers;

CREATE TABLE transfers (
  id TEXT PRIMARY KEY,
  space_id TEXT NOT NULL REFERENCES spaces(id) ON DELETE RESTRICT,
  from_account_id TEXT NOT NULL,
  to_account_id TEXT NOT NULL,
  funding_account_kind TEXT NOT NULL DEFAULT 'funding_account' CHECK (funding_account_kind = 'funding_account'),
  transfer_type TEXT NOT NULL CHECK (
    transfer_type IN ('bank_transfer', 'credit_repayment', 'top_up', 'withdrawal', 'investment_purchase', 'investment_redeem', 'other')
  ),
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

INSERT INTO transfers SELECT * FROM _tmp_transfers;
DROP TABLE _tmp_transfers;

CREATE INDEX idx_transfers_space_on ON transfers(space_id, transferred_on);
CREATE INDEX idx_transfers_from_acct ON transfers(space_id, from_account_id);
CREATE INDEX idx_transfers_to_acct ON transfers(space_id, to_account_id);
CREATE INDEX idx_transfers_batch ON transfers(space_id, import_batch_id) WHERE import_batch_id IS NOT NULL;

-- [Migration: M1 / 0010] 4. 重建 idempotency_records：扩展 record_income、link_unmatched_refund 与 import_batch_chunk（零入向外键）
CREATE TABLE _tmp_idempotency_records (
  space_id TEXT NOT NULL,
  scope TEXT NOT NULL,
  idempotency_key TEXT NOT NULL,
  actor_user_id TEXT NOT NULL,
  credential_namespace TEXT NOT NULL,
  request_hash TEXT NOT NULL,
  status TEXT NOT NULL,
  resource_id TEXT NOT NULL,
  response_json TEXT NOT NULL,
  import_batch_id TEXT,
  created_at TEXT NOT NULL,
  expires_at TEXT NOT NULL
) STRICT;

INSERT INTO _tmp_idempotency_records SELECT * FROM idempotency_records;
DROP TABLE idempotency_records;

CREATE TABLE idempotency_records (
  space_id TEXT NOT NULL REFERENCES spaces(id) ON DELETE RESTRICT,
  scope TEXT NOT NULL CHECK (scope IN (
    'record_purchase',
    'record_refund',
    'record_transfer',
    'record_income',
    'link_unmatched_refund',
    'record_reimbursement_payout',
    'log_consumable_event',
    'import_batch_draft',
    'import_batch_chunk'
  )),
  idempotency_key TEXT NOT NULL,
  actor_user_id TEXT NOT NULL REFERENCES users(id) ON DELETE RESTRICT,
  credential_namespace TEXT NOT NULL CHECK (credential_namespace IN ('web', 'mcp_oauth', 'pat')),
  request_hash TEXT NOT NULL,
  status TEXT NOT NULL DEFAULT 'completed' CHECK (status = 'completed'),
  resource_id TEXT NOT NULL,
  response_json TEXT NOT NULL,
  import_batch_id TEXT,
  created_at TEXT NOT NULL CHECK (created_at LIKE '%Z'),
  expires_at TEXT NOT NULL CHECK (expires_at LIKE '%Z'),
  PRIMARY KEY (space_id, scope, idempotency_key),
  FOREIGN KEY (space_id, import_batch_id) REFERENCES import_batches(space_id, id) ON DELETE RESTRICT
) STRICT;

INSERT INTO idempotency_records SELECT * FROM _tmp_idempotency_records;
DROP TABLE _tmp_idempotency_records;

CREATE INDEX idx_idempotency_batch ON idempotency_records(space_id, import_batch_id) WHERE import_batch_id IS NOT NULL;
CREATE INDEX idx_idempotency_expiry ON idempotency_records(expires_at);

-- [Migration: M1 / 0010] 5. 新增空间级消费人/受益人字典 beneficiaries（Q9）
CREATE TABLE beneficiaries (
  id TEXT PRIMARY KEY,
  space_id TEXT NOT NULL REFERENCES spaces(id) ON DELETE RESTRICT,
  name TEXT NOT NULL CHECK (length(trim(name)) > 0),
  linked_user_id TEXT REFERENCES users(id) ON DELETE RESTRICT,
  default_category_id TEXT,
  default_category_direction TEXT NOT NULL DEFAULT 'expense' CHECK (default_category_direction = 'expense'),
  is_archived INTEGER NOT NULL DEFAULT 0 CHECK (is_archived IN (0, 1)),
  created_at TEXT NOT NULL CHECK (created_at LIKE '%Z'),
  updated_at TEXT NOT NULL CHECK (updated_at LIKE '%Z'),
  UNIQUE (space_id, id),
  UNIQUE (space_id, name),
  FOREIGN KEY (space_id, default_category_id, default_category_direction)
    REFERENCES categories(space_id, id, direction) ON DELETE RESTRICT
) STRICT;

CREATE UNIQUE INDEX uq_beneficiaries_space_user
  ON beneficiaries(space_id, linked_user_id)
  WHERE linked_user_id IS NOT NULL;
CREATE INDEX idx_beneficiaries_space ON beneficiaries(space_id, is_archived, name);

-- [Migration: M1 / 0010] 6. 重建 payments：funding_account_id 可空 + 亲属卡/明细完备度/立减未拆标记（Q2, Q4, Q7, Q9）
-- 入向外键：orders(payment_id)、file_links(payment_id)、upload_tickets(payment_id)
CREATE TABLE _tmp_payments (
  id TEXT PRIMARY KEY,
  space_id TEXT NOT NULL,
  channel_account_id TEXT,
  channel_account_kind TEXT NOT NULL,
  funding_account_id TEXT NOT NULL,
  funding_account_kind TEXT NOT NULL,
  payer_user_id TEXT,
  external_payment_no TEXT,
  idempotency_key TEXT NOT NULL,
  currency TEXT NOT NULL,
  amount_cents INTEGER NOT NULL,
  base_amount_cents INTEGER NOT NULL,
  fx_rate_num INTEGER,
  fx_rate_den INTEGER,
  fx_source TEXT NOT NULL,
  platform_discount_cents INTEGER NOT NULL,
  platform_fee_cents INTEGER NOT NULL,
  paid_at TEXT NOT NULL,
  paid_on TEXT NOT NULL,
  reconcile_status TEXT NOT NULL,
  reconcile_note TEXT,
  import_batch_id TEXT,
  version INTEGER NOT NULL,
  last_write_token TEXT NOT NULL,
  manually_edited_at TEXT,
  created_by_user_id TEXT NOT NULL,
  created_at TEXT NOT NULL,
  updated_at TEXT NOT NULL
) STRICT;

INSERT INTO _tmp_payments SELECT * FROM payments;
DROP TABLE payments;

CREATE TABLE payments (
  id TEXT PRIMARY KEY,
  space_id TEXT NOT NULL REFERENCES spaces(id) ON DELETE RESTRICT,
  channel_account_id TEXT,
  channel_account_kind TEXT NOT NULL DEFAULT 'payment_channel' CHECK (channel_account_kind = 'payment_channel'),
  -- 单主腿冗余缓存：恰有 1 条 funding_account 腿时非空；0 条（零自费或待补资金账户）或 >=2 条（混合支付）时置 NULL
  funding_account_id TEXT,
  funding_account_kind TEXT NOT NULL DEFAULT 'funding_account' CHECK (funding_account_kind = 'funding_account'),
  payer_user_id TEXT REFERENCES users(id) ON DELETE RESTRICT,
  settlement_role TEXT NOT NULL DEFAULT 'self' CHECK (settlement_role IN ('self', 'family_card', 'proxy_pay')),
  beneficiary_id TEXT,
  detail_status TEXT NOT NULL DEFAULT 'detailed' CHECK (detail_status IN ('detailed', 'summary_only')),
  promo_unsplit INTEGER NOT NULL DEFAULT 0 CHECK (promo_unsplit IN (0, 1)),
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
  version INTEGER NOT NULL DEFAULT 1 CHECK (version >= 1),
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
  FOREIGN KEY (space_id, beneficiary_id) REFERENCES beneficiaries(space_id, id) ON DELETE RESTRICT,
  FOREIGN KEY (space_id, import_batch_id) REFERENCES import_batches(space_id, id) ON DELETE RESTRICT
) STRICT;

INSERT INTO payments (
  id, space_id, channel_account_id, channel_account_kind, funding_account_id, funding_account_kind,
  payer_user_id, settlement_role, beneficiary_id, detail_status, promo_unsplit,
  external_payment_no, idempotency_key, currency, amount_cents, base_amount_cents,
  fx_rate_num, fx_rate_den, fx_source, platform_discount_cents, platform_fee_cents,
  paid_at, paid_on, reconcile_status, reconcile_note, import_batch_id,
  version, last_write_token, manually_edited_at, created_by_user_id, created_at, updated_at
)
SELECT
  id, space_id, channel_account_id, channel_account_kind,
  CASE WHEN amount_cents > 0 THEN funding_account_id ELSE NULL END,
  funding_account_kind,
  payer_user_id, 'self', NULL, 'detailed', 0,
  external_payment_no, idempotency_key, currency, amount_cents, base_amount_cents,
  fx_rate_num, fx_rate_den, fx_source, platform_discount_cents, platform_fee_cents,
  paid_at, paid_on, reconcile_status, reconcile_note, import_batch_id,
  version, last_write_token, manually_edited_at, created_by_user_id, created_at, updated_at
FROM _tmp_payments;

DROP TABLE _tmp_payments;

CREATE UNIQUE INDEX uq_payments_external_no
  ON payments(space_id, COALESCE(channel_account_id, ''), external_payment_no)
  WHERE external_payment_no IS NOT NULL;
CREATE INDEX idx_payments_space_on ON payments(space_id, paid_on);
CREATE INDEX idx_payments_reconcile ON payments(space_id, reconcile_status);
CREATE INDEX idx_payments_channel ON payments(space_id, channel_account_id) WHERE channel_account_id IS NOT NULL;
CREATE INDEX idx_payments_funding ON payments(space_id, funding_account_id) WHERE funding_account_id IS NOT NULL;
CREATE INDEX idx_payments_batch ON payments(space_id, import_batch_id) WHERE import_batch_id IS NOT NULL;
CREATE INDEX idx_payments_payer ON payments(payer_user_id) WHERE payer_user_id IS NOT NULL;
CREATE INDEX idx_payments_creator ON payments(created_by_user_id);
CREATE INDEX idx_payments_beneficiary ON payments(space_id, beneficiary_id) WHERE beneficiary_id IS NOT NULL;
CREATE INDEX idx_payments_role_detail ON payments(space_id, settlement_role, detail_status, paid_on);

-- [Migration: M1 / 0010] 7. 新增多资金源与非自费优惠构成子表 payment_legs（Q4, Q7）并回填历史主腿/渠道优惠腿
CREATE TABLE payment_legs (
  id TEXT PRIMARY KEY,
  space_id TEXT NOT NULL REFERENCES spaces(id) ON DELETE RESTRICT,
  payment_id TEXT NOT NULL,
  leg_type TEXT NOT NULL CHECK (
    leg_type IN ('funding_account', 'channel_promo', 'bank_promo', 'prepaid_benefit', 'third_party_covered')
  ),
  funding_account_id TEXT,
  funding_account_kind TEXT NOT NULL DEFAULT 'funding_account' CHECK (funding_account_kind = 'funding_account'),
  amount_cents INTEGER NOT NULL CHECK (amount_cents > 0 AND amount_cents <= 9007199254740991),
  base_amount_cents INTEGER CHECK (
    base_amount_cents IS NULL OR (base_amount_cents >= 0 AND base_amount_cents <= 9007199254740991)
  ),
  label TEXT,
  sort_order INTEGER NOT NULL DEFAULT 0,
  created_at TEXT NOT NULL CHECK (created_at LIKE '%Z'),
  updated_at TEXT NOT NULL CHECK (updated_at LIKE '%Z'),
  CHECK (
    (leg_type = 'funding_account' AND funding_account_id IS NOT NULL AND base_amount_cents IS NOT NULL) OR
    (leg_type != 'funding_account' AND funding_account_id IS NULL)
  ),
  UNIQUE (space_id, id),
  FOREIGN KEY (space_id, payment_id) REFERENCES payments(space_id, id) ON DELETE RESTRICT,
  FOREIGN KEY (space_id, funding_account_id, funding_account_kind) REFERENCES accounts(space_id, id, account_kind) ON DELETE RESTRICT
) STRICT;

-- 同一支付下同一资金账户至多存在一条 funding_account 腿；非资金腿允许叠加多条优惠/权益
CREATE UNIQUE INDEX uq_payment_legs_funding_acct
  ON payment_legs(space_id, payment_id, funding_account_id)
  WHERE leg_type = 'funding_account' AND funding_account_id IS NOT NULL;
CREATE INDEX idx_payment_legs_payment ON payment_legs(space_id, payment_id, sort_order);
CREATE INDEX idx_payment_legs_funding ON payment_legs(space_id, funding_account_id) WHERE funding_account_id IS NOT NULL;

INSERT INTO payment_legs (
  id, space_id, payment_id, leg_type, funding_account_id, funding_account_kind,
  amount_cents, base_amount_cents, label, sort_order, created_at, updated_at
)
SELECT
  'mig0010_fund_' || p.id, p.space_id, p.id, 'funding_account', p.funding_account_id, 'funding_account',
  p.amount_cents, p.base_amount_cents, NULL, 0, p.created_at, p.updated_at
FROM payments p
WHERE p.funding_account_id IS NOT NULL AND p.amount_cents > 0;

INSERT INTO payment_legs (
  id, space_id, payment_id, leg_type, funding_account_id, funding_account_kind,
  amount_cents, base_amount_cents, label, sort_order, created_at, updated_at
)
SELECT
  'mig0010_promo_' || p.id, p.space_id, p.id, 'channel_promo', NULL, 'funding_account',
  p.platform_discount_cents,
  CASE WHEN p.currency = s.base_currency THEN p.platform_discount_cents ELSE NULL END,
  NULL, 1, p.created_at, p.updated_at
FROM payments p
JOIN spaces s ON s.id = p.space_id
WHERE p.platform_discount_cents > 0;

-- [Migration: M1 / 0010] 8. 重建 order_items：增加 beneficiary_id 与支出方向分类复合外键（Q1, Q9）
-- 入向外键：allocation_adjustments、refunds、reimbursement_items、file_links、upload_tickets
CREATE TABLE _tmp_order_items (
  id TEXT PRIMARY KEY,
  space_id TEXT NOT NULL,
  order_id TEXT NOT NULL,
  title TEXT NOT NULL,
  category_id TEXT NOT NULL,
  accounting_type TEXT NOT NULL,
  quantity INTEGER NOT NULL,
  gross_order_cents INTEGER NOT NULL,
  allocated_discount_cents INTEGER NOT NULL,
  allocated_shipping_cents INTEGER NOT NULL,
  allocated_order_cents INTEGER NOT NULL,
  allocated_payment_cents INTEGER NOT NULL,
  allocated_base_cents INTEGER NOT NULL,
  refund_basis_anchor_order_cents INTEGER NOT NULL,
  refund_basis_anchor_base_cents INTEGER NOT NULL,
  allocation_frozen INTEGER NOT NULL,
  is_estimated INTEGER NOT NULL,
  reconcile_status TEXT NOT NULL,
  import_batch_id TEXT,
  version INTEGER NOT NULL,
  manually_edited_at TEXT,
  note TEXT,
  created_at TEXT NOT NULL,
  updated_at TEXT NOT NULL
) STRICT;

INSERT INTO _tmp_order_items SELECT * FROM order_items;
DROP TABLE order_items;

CREATE TABLE order_items (
  id TEXT PRIMARY KEY,
  space_id TEXT NOT NULL REFERENCES spaces(id) ON DELETE RESTRICT,
  order_id TEXT NOT NULL,
  title TEXT NOT NULL,
  category_id TEXT NOT NULL,
  category_direction TEXT NOT NULL DEFAULT 'expense' CHECK (category_direction = 'expense'),
  beneficiary_id TEXT,                                   -- 为空时继承父 payments.beneficiary_id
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
  FOREIGN KEY (space_id, category_id, category_direction) REFERENCES categories(space_id, id, direction) ON DELETE RESTRICT,
  FOREIGN KEY (space_id, beneficiary_id) REFERENCES beneficiaries(space_id, id) ON DELETE RESTRICT,
  FOREIGN KEY (space_id, import_batch_id) REFERENCES import_batches(space_id, id) ON DELETE RESTRICT
) STRICT;

INSERT INTO order_items (
  id, space_id, order_id, title, category_id, category_direction, beneficiary_id,
  accounting_type, quantity, gross_order_cents, allocated_discount_cents, allocated_shipping_cents,
  allocated_order_cents, allocated_payment_cents, allocated_base_cents,
  refund_basis_anchor_order_cents, refund_basis_anchor_base_cents,
  allocation_frozen, is_estimated, reconcile_status, import_batch_id,
  version, manually_edited_at, note, created_at, updated_at
)
SELECT
  id, space_id, order_id, title, category_id, 'expense', NULL,
  accounting_type, quantity, gross_order_cents, allocated_discount_cents, allocated_shipping_cents,
  allocated_order_cents, allocated_payment_cents, allocated_base_cents,
  refund_basis_anchor_order_cents, refund_basis_anchor_base_cents,
  allocation_frozen, is_estimated, reconcile_status, import_batch_id,
  version, manually_edited_at, note, created_at, updated_at
FROM _tmp_order_items;

DROP TABLE _tmp_order_items;

CREATE INDEX idx_order_items_order ON order_items(space_id, order_id);
CREATE INDEX idx_order_items_category ON order_items(space_id, category_id);
CREATE INDEX idx_order_items_reporting ON order_items(space_id, reconcile_status, accounting_type, category_id);
CREATE INDEX idx_order_items_batch ON order_items(space_id, import_batch_id) WHERE import_batch_id IS NOT NULL;
CREATE INDEX idx_order_items_beneficiary ON order_items(space_id, beneficiary_id) WHERE beneficiary_id IS NOT NULL;

-- [Migration: M1 / 0010] 9. 重建 refunds：支持 matched/candidate/unmatched 三态、可空 order_item_id 与独立乐观锁（Q3, Q10，零入向外键）
CREATE TABLE _tmp_refunds (
  id TEXT PRIMARY KEY,
  space_id TEXT NOT NULL,
  order_item_id TEXT NOT NULL,
  currency TEXT NOT NULL,
  amount_cents INTEGER NOT NULL,
  principal_base_cents INTEGER NOT NULL,
  base_amount_cents INTEGER NOT NULL,
  fx_gain_loss_base_cents INTEGER NOT NULL,
  fx_rate_num INTEGER,
  fx_rate_den INTEGER,
  fx_source TEXT NOT NULL,
  refunded_on TEXT NOT NULL,
  external_refund_no TEXT,
  idempotency_key TEXT NOT NULL,
  import_batch_id TEXT,
  note TEXT,
  created_by_user_id TEXT NOT NULL,
  created_at TEXT NOT NULL
) STRICT;

INSERT INTO _tmp_refunds SELECT * FROM refunds;
DROP TABLE refunds;

CREATE TABLE refunds (
  id TEXT PRIMARY KEY,
  space_id TEXT NOT NULL REFERENCES spaces(id) ON DELETE RESTRICT,
  match_status TEXT NOT NULL DEFAULT 'matched' CHECK (match_status IN ('matched', 'candidate', 'unmatched')),
  order_item_id TEXT,                                    -- matched 时必填，candidate/unmatched 时必须 NULL
  candidate_order_item_id TEXT,                          -- 仅 candidate（唯一启发式命中）时非空，供待核对一键确认
  channel_account_id TEXT,
  channel_account_kind TEXT NOT NULL DEFAULT 'payment_channel' CHECK (channel_account_kind = 'payment_channel'),
  destination_account_id TEXT,                           -- 退款实际入账资金账户（可空）
  destination_account_kind TEXT NOT NULL DEFAULT 'funding_account' CHECK (destination_account_kind = 'funding_account'),
  counterparty_name TEXT,
  original_external_order_no TEXT,                       -- 规范化原单号（如去 _1 后缀），供后续补导历史账单自动回挂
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
  reconcile_status TEXT NOT NULL DEFAULT 'reconciled' CHECK (reconcile_status IN ('reconciled', 'needs_review', 'draft_import')),
  reconcile_note TEXT,
  idempotency_key TEXT NOT NULL,
  import_batch_id TEXT,
  version INTEGER NOT NULL DEFAULT 1 CHECK (version >= 1),
  last_write_token TEXT NOT NULL DEFAULT '',
  manually_edited_at TEXT CHECK (manually_edited_at IS NULL OR manually_edited_at LIKE '%Z'),
  note TEXT,
  created_by_user_id TEXT NOT NULL REFERENCES users(id) ON DELETE RESTRICT,
  created_at TEXT NOT NULL CHECK (created_at LIKE '%Z'),
  updated_at TEXT NOT NULL CHECK (updated_at LIKE '%Z'),
  CHECK ((fx_rate_num IS NULL) = (fx_rate_den IS NULL)),
  CHECK (
    (match_status = 'matched' AND order_item_id IS NOT NULL AND candidate_order_item_id IS NULL) OR
    (match_status = 'candidate' AND order_item_id IS NULL AND candidate_order_item_id IS NOT NULL AND reconcile_status != 'reconciled') OR
    (match_status = 'unmatched' AND order_item_id IS NULL AND candidate_order_item_id IS NULL)
  ),
  UNIQUE (space_id, id),
  UNIQUE (space_id, idempotency_key),
  FOREIGN KEY (space_id, order_item_id) REFERENCES order_items(space_id, id) ON DELETE RESTRICT,
  FOREIGN KEY (space_id, candidate_order_item_id) REFERENCES order_items(space_id, id) ON DELETE RESTRICT,
  FOREIGN KEY (space_id, channel_account_id, channel_account_kind) REFERENCES accounts(space_id, id, account_kind) ON DELETE RESTRICT,
  FOREIGN KEY (space_id, destination_account_id, destination_account_kind) REFERENCES accounts(space_id, id, account_kind) ON DELETE RESTRICT,
  FOREIGN KEY (space_id, import_batch_id) REFERENCES import_batches(space_id, id) ON DELETE RESTRICT
) STRICT;

INSERT INTO refunds (
  id, space_id, match_status, order_item_id, candidate_order_item_id,
  channel_account_id, channel_account_kind, destination_account_id, destination_account_kind,
  counterparty_name, original_external_order_no,
  currency, amount_cents, principal_base_cents, base_amount_cents, fx_gain_loss_base_cents,
  fx_rate_num, fx_rate_den, fx_source, refunded_on, external_refund_no,
  reconcile_status, reconcile_note, idempotency_key, import_batch_id,
  version, last_write_token, manually_edited_at, note, created_by_user_id, created_at, updated_at
)
SELECT
  id, space_id, 'matched', order_item_id, NULL,
  NULL, 'payment_channel', NULL, 'funding_account',
  NULL, NULL,
  currency, amount_cents, principal_base_cents, base_amount_cents, fx_gain_loss_base_cents,
  fx_rate_num, fx_rate_den, fx_source, refunded_on, external_refund_no,
  CASE
    WHEN EXISTS (
      SELECT 1 FROM import_batches ib
      WHERE ib.space_id = _tmp_refunds.space_id
        AND ib.id = _tmp_refunds.import_batch_id
        AND ib.status = 'draft'
    ) THEN 'draft_import'
    ELSE 'reconciled'
  END,
  NULL, idempotency_key, import_batch_id,
  1, '', NULL, note, created_by_user_id, created_at, created_at
FROM _tmp_refunds;

DROP TABLE _tmp_refunds;

-- 分离已匹配与孤儿态外部退款单号唯一索引，规避 SQLite NULL != NULL 导致孤儿退款重复入库
CREATE UNIQUE INDEX uq_refunds_matched_external_no
  ON refunds(space_id, order_item_id, external_refund_no)
  WHERE order_item_id IS NOT NULL AND external_refund_no IS NOT NULL;
CREATE UNIQUE INDEX uq_refunds_unmatched_external_no
  ON refunds(space_id, COALESCE(channel_account_id, ''), external_refund_no)
  WHERE order_item_id IS NULL AND external_refund_no IS NOT NULL;
CREATE INDEX idx_refunds_item ON refunds(space_id, order_item_id) WHERE order_item_id IS NOT NULL;
CREATE INDEX idx_refunds_candidate ON refunds(space_id, candidate_order_item_id) WHERE candidate_order_item_id IS NOT NULL;
CREATE INDEX idx_refunds_match_review ON refunds(space_id, match_status, reconcile_status, refunded_on);
CREATE INDEX idx_refunds_orig_order_no ON refunds(space_id, original_external_order_no) WHERE original_external_order_no IS NOT NULL;
CREATE INDEX idx_refunds_space_on ON refunds(space_id, refunded_on);
CREATE INDEX idx_refunds_batch ON refunds(space_id, import_batch_id) WHERE import_batch_id IS NOT NULL;
CREATE INDEX idx_refunds_creator ON refunds(created_by_user_id);

-- [Migration: M1 / 0010] 10. 新增一级收入与非退款回款表 incomes（Q1, Q6, Q7）
CREATE TABLE incomes (
  id TEXT PRIMARY KEY,
  space_id TEXT NOT NULL REFERENCES spaces(id) ON DELETE RESTRICT,
  income_type TEXT NOT NULL CHECK (
    income_type IN ('real_income', 'asset_sale_proceeds', 'shared_recovery', 'investment_income')
  ),
  category_id TEXT NOT NULL,
  category_direction TEXT NOT NULL DEFAULT 'income' CHECK (category_direction = 'income'),
  channel_account_id TEXT,
  channel_account_kind TEXT NOT NULL DEFAULT 'payment_channel' CHECK (channel_account_kind = 'payment_channel'),
  -- 导入缺失入账账户时允许为空，但硬件约束必须处于 needs_review 或 draft_import
  destination_account_id TEXT,
  destination_account_kind TEXT NOT NULL DEFAULT 'funding_account' CHECK (destination_account_kind = 'funding_account'),
  recipient_user_id TEXT REFERENCES users(id) ON DELETE RESTRICT,
  beneficiary_id TEXT,
  counterparty_name TEXT NOT NULL CHECK (length(trim(counterparty_name)) > 0),
  title TEXT NOT NULL CHECK (length(trim(title)) > 0),
  linked_order_item_id TEXT,                             -- 仅 shared_recovery 可选关联原支出 Order Item
  currency TEXT NOT NULL CHECK (length(currency) = 3),
  amount_cents INTEGER NOT NULL CHECK (amount_cents > 0 AND amount_cents <= 9007199254740991),
  base_amount_cents INTEGER NOT NULL CHECK (base_amount_cents >= 0 AND base_amount_cents <= 9007199254740991),
  fx_rate_num INTEGER CHECK (fx_rate_num IS NULL OR (fx_rate_num BETWEEN 1 AND 9007199254740991)),
  fx_rate_den INTEGER CHECK (fx_rate_den IS NULL OR (fx_rate_den BETWEEN 1 AND 9007199254740991)),
  fx_source TEXT NOT NULL CHECK (fx_source IN ('same_currency', 'actual_settlement', 'manual_ratio')),
  received_at TEXT NOT NULL CHECK (received_at LIKE '%Z'),
  received_on TEXT NOT NULL CHECK (received_on GLOB '[0-9][0-9][0-9][0-9]-[0-9][0-9]-[0-9][0-9]'),
  external_income_no TEXT,
  reconcile_status TEXT NOT NULL DEFAULT 'reconciled' CHECK (reconcile_status IN ('reconciled', 'needs_review', 'draft_import')),
  reconcile_note TEXT,
  idempotency_key TEXT NOT NULL,
  import_batch_id TEXT,
  version INTEGER NOT NULL DEFAULT 1 CHECK (version >= 1),
  last_write_token TEXT NOT NULL DEFAULT '',
  manually_edited_at TEXT CHECK (manually_edited_at IS NULL OR manually_edited_at LIKE '%Z'),
  note TEXT,
  created_by_user_id TEXT NOT NULL REFERENCES users(id) ON DELETE RESTRICT,
  created_at TEXT NOT NULL CHECK (created_at LIKE '%Z'),
  updated_at TEXT NOT NULL CHECK (updated_at LIKE '%Z'),
  CHECK ((fx_rate_num IS NULL) = (fx_rate_den IS NULL)),
  CHECK (linked_order_item_id IS NULL OR income_type = 'shared_recovery'),
  CHECK (reconcile_status != 'reconciled' OR destination_account_id IS NOT NULL),
  UNIQUE (space_id, id),
  UNIQUE (space_id, id, income_type),                    -- 供 T12 assets.disposal_income_id 硬约束指向 asset_sale_proceeds
  UNIQUE (space_id, idempotency_key),
  FOREIGN KEY (space_id, category_id, category_direction) REFERENCES categories(space_id, id, direction) ON DELETE RESTRICT,
  FOREIGN KEY (space_id, channel_account_id, channel_account_kind) REFERENCES accounts(space_id, id, account_kind) ON DELETE RESTRICT,
  FOREIGN KEY (space_id, destination_account_id, destination_account_kind) REFERENCES accounts(space_id, id, account_kind) ON DELETE RESTRICT,
  FOREIGN KEY (space_id, beneficiary_id) REFERENCES beneficiaries(space_id, id) ON DELETE RESTRICT,
  FOREIGN KEY (space_id, linked_order_item_id) REFERENCES order_items(space_id, id) ON DELETE RESTRICT,
  FOREIGN KEY (space_id, import_batch_id) REFERENCES import_batches(space_id, id) ON DELETE RESTRICT
) STRICT;

CREATE UNIQUE INDEX uq_incomes_external_no
  ON incomes(space_id, COALESCE(channel_account_id, ''), external_income_no)
  WHERE external_income_no IS NOT NULL;
CREATE INDEX idx_incomes_space_on ON incomes(space_id, received_on);
CREATE INDEX idx_incomes_reporting ON incomes(space_id, reconcile_status, income_type, category_id, received_on);
CREATE INDEX idx_incomes_dest_acct ON incomes(space_id, destination_account_id) WHERE destination_account_id IS NOT NULL;
CREATE INDEX idx_incomes_linked_item ON incomes(space_id, linked_order_item_id) WHERE linked_order_item_id IS NOT NULL;
CREATE INDEX idx_incomes_batch ON incomes(space_id, import_batch_id) WHERE import_batch_id IS NOT NULL;
CREATE INDEX idx_incomes_beneficiary ON incomes(space_id, beneficiary_id) WHERE beneficiary_id IS NOT NULL;
CREATE INDEX idx_incomes_recipient ON incomes(recipient_user_id) WHERE recipient_user_id IS NOT NULL;
```

### 3.6 多源原始账单对账层与 50,000 行分片导入增量迁移（M2：`0011_m2_multi_source_import.sql`）

> 本迁移在 `0010` 之上使用 §4.7 的 6 步重建协议放宽 `import_batches.row_count` 上限至 `50,000` 并引入可续传分片状态机，同时新增 `source_records` 与 N:M 6 目标映射表 `source_record_links`（与 `file_links` 同构）。

```sql
PRAGMA defer_foreign_keys = ON;

-- [Migration: M2 / 0011] 1. 重建 import_batches：上限扩至 50,000 行 + 分片预览与可续传 commit/rollback 状态机（Q11）
-- 入向外键：idempotency_records、transfers、payments、orders、order_items、refunds、incomes
CREATE TABLE _tmp_import_batches (
  id TEXT PRIMARY KEY,
  space_id TEXT NOT NULL,
  created_by_user_id TEXT NOT NULL,
  source_platform TEXT NOT NULL,
  filename TEXT NOT NULL,
  status TEXT NOT NULL,
  row_count INTEGER NOT NULL,
  needs_review_count INTEGER NOT NULL,
  version INTEGER NOT NULL,
  last_write_token TEXT NOT NULL,
  created_at TEXT NOT NULL,
  committed_at TEXT,
  rolled_back_at TEXT
) STRICT;

INSERT INTO _tmp_import_batches SELECT * FROM import_batches;
DROP TABLE import_batches;

CREATE TABLE import_batches (
  id TEXT PRIMARY KEY,
  space_id TEXT NOT NULL REFERENCES spaces(id) ON DELETE RESTRICT,
  created_by_user_id TEXT NOT NULL REFERENCES users(id) ON DELETE RESTRICT,
  source_platform TEXT NOT NULL CHECK (length(trim(source_platform)) > 0 AND length(source_platform) <= 64),
  source_layer TEXT NOT NULL DEFAULT 'payer_channel' CHECK (
    source_layer IN ('ecommerce', 'consumer_channel', 'payer_channel', 'bank_statement')
  ),
  filename TEXT NOT NULL,
  source_file_sha256 TEXT CHECK (
    source_file_sha256 IS NULL OR
    (length(source_file_sha256) = 64 AND source_file_sha256 NOT GLOB '*[^0-9a-f]*')
  ),
  summary_json TEXT NOT NULL DEFAULT '{}',
  status TEXT NOT NULL CHECK (status IN ('draft', 'committing', 'committed', 'rolling_back', 'rolled_back')),
  row_count INTEGER NOT NULL DEFAULT 0 CHECK (row_count >= 0 AND row_count <= 50000),
  chunk_count INTEGER NOT NULL DEFAULT 0 CHECK (chunk_count >= 0),
  needs_review_count INTEGER NOT NULL DEFAULT 0 CHECK (needs_review_count >= 0),
  ignored_count INTEGER NOT NULL DEFAULT 0 CHECK (ignored_count >= 0),
  conflict_count INTEGER NOT NULL DEFAULT 0 CHECK (conflict_count >= 0),
  enriched_count INTEGER NOT NULL DEFAULT 0 CHECK (enriched_count >= 0),
  processed_count INTEGER NOT NULL DEFAULT 0 CHECK (processed_count >= 0 AND processed_count <= row_count),
  version INTEGER NOT NULL DEFAULT 1 CHECK (version >= 1),
  last_write_token TEXT NOT NULL DEFAULT '',
  created_at TEXT NOT NULL CHECK (created_at LIKE '%Z'),
  committed_at TEXT CHECK (committed_at IS NULL OR committed_at LIKE '%Z'),
  rolled_back_at TEXT CHECK (rolled_back_at IS NULL OR rolled_back_at LIKE '%Z'),
  UNIQUE (space_id, id)
) STRICT;

INSERT INTO import_batches (
  id, space_id, created_by_user_id, source_platform, source_layer, filename,
  status, row_count, chunk_count, needs_review_count, ignored_count, conflict_count, enriched_count, processed_count,
  version, last_write_token, created_at, committed_at, rolled_back_at
)
SELECT
  id, space_id, created_by_user_id, source_platform, 'payer_channel', filename,
  status, row_count, 0, needs_review_count, 0, 0, 0,
  CASE WHEN status IN ('committed', 'rolled_back') THEN row_count ELSE 0 END,
  version, last_write_token, created_at, committed_at, rolled_back_at
FROM _tmp_import_batches;

DROP TABLE _tmp_import_batches;

CREATE INDEX idx_import_batches_space ON import_batches(space_id, status, created_at);

-- [Migration: M2 / 0011] 2. 新增多源原始账单行表 source_records（Q5, Q8, Q11）
CREATE TABLE source_records (
  id TEXT PRIMARY KEY,
  space_id TEXT NOT NULL REFERENCES spaces(id) ON DELETE RESTRICT,
  import_batch_id TEXT,
  source_platform TEXT NOT NULL CHECK (length(trim(source_platform)) > 0 AND length(source_platform) <= 64),
  source_layer TEXT NOT NULL CHECK (
    source_layer IN ('ecommerce', 'consumer_channel', 'payer_channel', 'bank_statement')
  ),
  source_row_key TEXT NOT NULL CHECK (length(trim(source_row_key)) > 0),
  external_trade_no TEXT,
  merchant_order_no TEXT,
  bank_ref_no TEXT,
  occurred_at TEXT CHECK (occurred_at IS NULL OR occurred_at LIKE '%Z'),
  occurred_on TEXT NOT NULL CHECK (occurred_on GLOB '[0-9][0-9][0-9][0-9]-[0-9][0-9]-[0-9][0-9]'),
  direction TEXT NOT NULL CHECK (direction IN ('expense', 'income', 'refund', 'transfer', 'neutral')),
  currency TEXT NOT NULL CHECK (length(currency) = 3),
  amount_cents INTEGER NOT NULL CHECK (amount_cents >= 0 AND amount_cents <= 9007199254740991),
  counterparty_name TEXT,
  raw_status TEXT,
  raw_payload_json TEXT NOT NULL,
  disposition TEXT NOT NULL DEFAULT 'pending' CHECK (
    disposition IN ('pending', 'linked', 'enriched', 'ignored', 'conflict')
  ),
  disposition_reason TEXT,
  planned_action_json TEXT,                              -- 草稿态暂存对已有提交记录的补全/校准/回挂计划，commit 时原子应用
  version INTEGER NOT NULL DEFAULT 1 CHECK (version >= 1),
  last_write_token TEXT NOT NULL DEFAULT '',
  created_at TEXT NOT NULL CHECK (created_at LIKE '%Z'),
  updated_at TEXT NOT NULL CHECK (updated_at LIKE '%Z'),
  UNIQUE (space_id, id),
  UNIQUE (space_id, source_platform, source_row_key),
  FOREIGN KEY (space_id, import_batch_id) REFERENCES import_batches(space_id, id) ON DELETE RESTRICT
) STRICT;

CREATE INDEX idx_source_records_batch ON source_records(space_id, import_batch_id, disposition) WHERE import_batch_id IS NOT NULL;
CREATE INDEX idx_source_records_disposition ON source_records(space_id, disposition, occurred_on);
CREATE INDEX idx_source_records_trade_no ON source_records(space_id, external_trade_no) WHERE external_trade_no IS NOT NULL;
CREATE INDEX idx_source_records_merchant_no ON source_records(space_id, merchant_order_no) WHERE merchant_order_no IS NOT NULL;
CREATE INDEX idx_source_records_bank_ref ON source_records(space_id, bank_ref_no) WHERE bank_ref_no IS NOT NULL;
CREATE INDEX idx_source_records_match_window ON source_records(space_id, occurred_on, amount_cents, direction);

-- [Migration: M2 / 0011] 3. 新增多源原始行 N:M 目标关联表 source_record_links（Q5, Q8，与 file_links 同构）
CREATE TABLE source_record_links (
  id TEXT PRIMARY KEY,
  space_id TEXT NOT NULL REFERENCES spaces(id) ON DELETE RESTRICT,
  source_record_id TEXT NOT NULL,
  link_role TEXT NOT NULL CHECK (
    link_role IN ('primary', 'enrichment', 'settlement_calibration', 'conflict_target')
  ),
  payment_id TEXT,
  order_id TEXT,
  order_item_id TEXT,
  refund_id TEXT,
  transfer_id TEXT,
  income_id TEXT,
  created_at TEXT NOT NULL CHECK (created_at LIKE '%Z'),
  CHECK (
    (payment_id IS NOT NULL) +
    (order_id IS NOT NULL) +
    (order_item_id IS NOT NULL) +
    (refund_id IS NOT NULL) +
    (transfer_id IS NOT NULL) +
    (income_id IS NOT NULL) = 1
  ),
  UNIQUE (space_id, id),
  FOREIGN KEY (space_id, source_record_id) REFERENCES source_records(space_id, id) ON DELETE RESTRICT,
  FOREIGN KEY (space_id, payment_id) REFERENCES payments(space_id, id) ON DELETE RESTRICT,
  FOREIGN KEY (space_id, order_id) REFERENCES orders(space_id, id) ON DELETE RESTRICT,
  FOREIGN KEY (space_id, order_item_id) REFERENCES order_items(space_id, id) ON DELETE RESTRICT,
  FOREIGN KEY (space_id, refund_id) REFERENCES refunds(space_id, id) ON DELETE RESTRICT,
  FOREIGN KEY (space_id, transfer_id) REFERENCES transfers(space_id, id) ON DELETE RESTRICT,
  FOREIGN KEY (space_id, income_id) REFERENCES incomes(space_id, id) ON DELETE RESTRICT
) STRICT;

CREATE UNIQUE INDEX uq_src_links_payment ON source_record_links(space_id, source_record_id, payment_id) WHERE payment_id IS NOT NULL;
CREATE UNIQUE INDEX uq_src_links_order ON source_record_links(space_id, source_record_id, order_id) WHERE order_id IS NOT NULL;
CREATE UNIQUE INDEX uq_src_links_order_item ON source_record_links(space_id, source_record_id, order_item_id) WHERE order_item_id IS NOT NULL;
CREATE UNIQUE INDEX uq_src_links_refund ON source_record_links(space_id, source_record_id, refund_id) WHERE refund_id IS NOT NULL;
CREATE UNIQUE INDEX uq_src_links_transfer ON source_record_links(space_id, source_record_id, transfer_id) WHERE transfer_id IS NOT NULL;
CREATE UNIQUE INDEX uq_src_links_income ON source_record_links(space_id, source_record_id, income_id) WHERE income_id IS NOT NULL;

CREATE INDEX idx_src_links_source ON source_record_links(space_id, source_record_id);
CREATE INDEX idx_src_links_payment ON source_record_links(space_id, payment_id) WHERE payment_id IS NOT NULL;
CREATE INDEX idx_src_links_order ON source_record_links(space_id, order_id) WHERE order_id IS NOT NULL;
CREATE INDEX idx_src_links_order_item ON source_record_links(space_id, order_item_id) WHERE order_item_id IS NOT NULL;
CREATE INDEX idx_src_links_refund ON source_record_links(space_id, refund_id) WHERE refund_id IS NOT NULL;
CREATE INDEX idx_src_links_transfer ON source_record_links(space_id, transfer_id) WHERE transfer_id IS NOT NULL;
CREATE INDEX idx_src_links_income ON source_record_links(space_id, income_id) WHERE income_id IS NOT NULL;
```

### 3.7 固定资产、资产附件关联与日用消耗品表（T12–T13：`0015` / `0016`）

```sql
-- [Migration: T12 / 0015] 固定资产（复用 M1 支出分类与 incomes.asset_sale_proceeds）与资产附件专用关联表
CREATE TABLE assets (
  id TEXT PRIMARY KEY,
  space_id TEXT NOT NULL REFERENCES spaces(id) ON DELETE RESTRICT,
  order_item_id TEXT,                                    -- NULL 表示无订单补录旧物
  name TEXT NOT NULL,
  category_id TEXT NOT NULL,
  category_direction TEXT NOT NULL DEFAULT 'expense' CHECK (category_direction = 'expense'),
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
  -- 可选关联二手售出回款 Income（硬件约束仅限 income_type = 'asset_sale_proceeds' 且仅 status = 'sold' 时非空）
  disposal_income_id TEXT,
  disposal_income_type TEXT NOT NULL DEFAULT 'asset_sale_proceeds' CHECK (disposal_income_type = 'asset_sale_proceeds'),
  version INTEGER NOT NULL DEFAULT 1 CHECK (version >= 1),
  last_write_token TEXT NOT NULL DEFAULT '',
  note TEXT,
  created_at TEXT NOT NULL CHECK (created_at LIKE '%Z'),
  updated_at TEXT NOT NULL CHECK (updated_at LIKE '%Z'),
  CHECK (
    (status IN ('sold', 'retired', 'returned') AND disposed_on IS NOT NULL) OR
    (status IN ('in_use', 'idle') AND disposed_on IS NULL AND disposal_proceeds_base_cents IS NULL AND disposal_income_id IS NULL)
  ),
  CHECK (disposal_income_id IS NULL OR status = 'sold'),
  UNIQUE (space_id, id),
  FOREIGN KEY (space_id, order_item_id) REFERENCES order_items(space_id, id) ON DELETE RESTRICT,
  FOREIGN KEY (space_id, category_id, category_direction) REFERENCES categories(space_id, id, direction) ON DELETE RESTRICT,
  FOREIGN KEY (space_id, disposal_income_id, disposal_income_type) REFERENCES incomes(space_id, id, income_type) ON DELETE RESTRICT
) STRICT;

CREATE UNIQUE INDEX uq_assets_order_item
  ON assets(space_id, order_item_id)
  WHERE order_item_id IS NOT NULL;
CREATE UNIQUE INDEX uq_assets_disposal_income
  ON assets(space_id, disposal_income_id)
  WHERE disposal_income_id IS NOT NULL;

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

-- [Migration: T13 / 0016] 日用消耗品与库存事件日志
CREATE TABLE consumables (
  id TEXT PRIMARY KEY,
  space_id TEXT NOT NULL REFERENCES spaces(id) ON DELETE RESTRICT,
  name TEXT NOT NULL,
  category_id TEXT NOT NULL,
  category_direction TEXT NOT NULL DEFAULT 'expense' CHECK (category_direction = 'expense'),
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
  FOREIGN KEY (space_id, category_id, category_direction) REFERENCES categories(space_id, id, direction) ON DELETE RESTRICT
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

## 4. D1 原子并发契约、迁移安全策略、关键状态机与计算口径

### 4.1 Cloudflare D1 原子读改写与跨聚合乐观锁契约

Workers D1 binding 拒绝应用层发送 `BEGIN` / `COMMIT` / `ROLLBACK`，仅支持以单条 SQL 或 `db.batch([...])` 原子提交预装语句批（批内任一语句违背约束即整批回滚）。系统强制遵循以下规则：

1. **单一命令原子收敛**：所有跨记录/跨模块写操作（「合并支付分摊重算 + 多腿同步」「退款/孤儿退款回挂 + 资产净成本 + 多报销单超额重算」「跨源补全/银行立减校准」「草稿批次冲突检测 + 清理 + 回滚」「附件 `files` 写入 + ticket 认领 + 配额预占」）必须收敛在**同一应用命令的单次 `db.batch()`** 内；任意首笔财务写入（`payments` / `transfers` / `incomes`）同批置 `spaces.base_currency_locked = 1`。
2. **统一空间写入屏障**：全部空间内写命令在 `db.batch()` 顶部附带 `_batch_guard` 断言 `spaces.status = 'active'` 且调用者在 `space_members` 中具备所需角色。
3. **跨聚合共享版本锁（防写偏）**：
   - `payments.version` + `payments.last_write_token` 作为整个 Payment 家族（`payments` / `payment_legs` / `orders` / `order_items` / `allocation_adjustments`）的共享版本根；脱离父 `Payment` 独立存在的孤儿/候选 `refunds`、独立一级表 `incomes`、原始对账行 `source_records` 与导入批次 `import_batches` 各自维护独立 `version` + `last_write_token`。
   - 当一条命令同时读取并影响多个聚合根（例如 `record_refund`、孤儿退款 `link_orphan_refund`、`adjustFrozenAllocation` 或多源批量 `bank_promo` 校准同时涉及 `payments`、`refunds`、受影响的全部 `reimbursements`、关联 `assets` 或 `consumables`），**必须在同一 `db.batch()` 顶部对每一个被读取的聚合根执行条件 `version + 1` + 写入本次 `attempt_id`，并在 `_batch_guard` 中联合断言全部聚合根的 `last_write_token = :attempt_id`**。任一聚合根被并发修改（如同时发生报销打款、资产处置或人工编辑），整批回滚并在命令层执行最多 3 次重读重算重试（耗尽返回 `409 Conflict`）。

### 4.2 命令级幂等、合并支付勾稽与分摊冻结规则

1. **命令级幂等（`idempotency_records`，剥离敏感短期能力）**：
   - `response_json` **仅保存脱敏的稳定业务结果**（实体 ID、金额、核对状态等），**绝不保存**一次性 `upload_ticket` 原文、`/upload?ticket=...` 链接或 Presigned URL。重放若需补传附件，调用方凭已返回的实体 ID 另行调用 `request_attachment_upload` 签发新票据。
   - **重放权限与命名空间隔离**：命中 `(space_id, scope, idempotency_key)` 时，仍先实时校验当前 `space_members` 权限，并校验 `actor_user_id` 与 `credential_namespace`（`web` / `mcp_oauth` / `pat`）与原记录一致（跨用户或跨凭证命名空间复用返回 `403`）；一致时若 `request_hash` 相同直接返回 `response_json`，不同返回 `409 Conflict`。
   - **首次并发冲突重读**：两路并发首次请求同键竞态时，后到者捕获 `UNIQUE(space_id, scope, idempotency_key)` 冲突后重读已提交的 `idempotency_records`，校验主体与 `request_hash`（一致返回原结果，不一致返 `409`）。
   - **保留期与草稿撤销清理**：默认 7 天滚动过期清理（`expires_at`）；属于某 `draft` `import_batch_id` 的幂等记录在草稿撤销同批一并删除，避免撤销后重新导入返回已删实体。
2. **显式完整 `ON CONFLICT` 契约**：
   - 分类（M1 升级后）：冲突目标为 `ON CONFLICT(space_id, direction, COALESCE(parent_id, ''), name)`（M1 之前基线为 `ON CONFLICT(space_id, COALESCE(parent_id, ''), name)`）。默认分类播种使用 `DO NOTHING`。创建分类传入 `upsert: true` 时更新排序与修改时间，并解除归档。
   - 带外部单号支付：`ON CONFLICT(space_id, COALESCE(channel_account_id, ''), external_payment_no) WHERE external_payment_no IS NOT NULL DO UPDATE SET updated_at = excluded.updated_at RETURNING id`（原地复用 `payment.id`；空渠道查询统一用 `COALESCE(channel_account_id, '') = COALESCE(?, '')`）。
   - 带外部单号收入：`ON CONFLICT(space_id, COALESCE(channel_account_id, ''), external_income_no) WHERE external_income_no IS NOT NULL DO NOTHING`。
   - 原始账单行去重（M2）：`ON CONFLICT(space_id, source_platform, source_row_key) DO NOTHING`。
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
  - 保留原始不可变 `purchase_base_cents`（`NULL` 未知 vs `0` 免费），退款增量累计在 `refunded_base_cents`；二手出售处置（`status = 'sold'`）可直接关联或同步生成 M1 的 `incomes(income_type = 'asset_sale_proceeds')` 并写入 `disposal_income_id`（硬件复合 FK 保证仅指向 `asset_sale_proceeds`），同步维护 `disposal_proceeds_base_cents`；净持有成本 `net_cost_base_cents = max(0, purchase_base_cents - refunded_base_cents - COALESCE(disposal_proceeds_base_cents, 0))`。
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

- **仅 `draft`（及未完结的 `rolling_back`）批次支持物理撤销**：
  - 小批次（`row_count <= 200`）按每条 SQL ≤ 100 绑定参数装入单次 `db.batch()` 一次完成 `draft -> rolled_back`；
  - 大批次（M2 扩至 `row_count <= 50,000`）采用**冲突预检锁定 + 有界分片可续传撤销**：首步在同一 `db.batch()` 内原子复核零冲突并把 `import_batches.status` 由 `draft` 切换为 `rolling_back`（立即阻断新分片上传、人工编辑、附件挂载与 `commit`，彻底消除 TOCTOU），随后按 50–100 行/批分片逆 FK 序删除直至归零并置 `rolled_back`（详见 §4.9）。
- **冲突清单与 FK 完全一致（涵盖 M1/M2/T12/T13 全表）**：
  - 系统分摊重算仅递增 `version`，用户手工编辑同步写入 `manually_edited_at`，据此准确区分系统重算与人工改动；草稿态对既有已提交记录的补全/校准/回挂仅暂存于 `source_records.planned_action_json`，绝不在 `draft` 阶段就地修改历史已提交实体。
  - 撤销前同批先清理指向本批次且**已过期/未使用**的 `upload_tickets` / `asset_upload_tickets`（及其已过期的 `pending` 预占），再原子核查全部阻塞引用：本批次 `payments`/`orders`/`order_items`/`refunds`/`incomes`/`transfers` 任一 `manually_edited_at IS NOT NULL`、跨批次 `orders`、无/异批次子 `order_items`、外部批次 `refunds`（含 `order_item_id` 与 `candidate_order_item_id` 双列）、外部批次 `incomes(linked_order_item_id)`、外部批次 `source_record_links`、`allocation_adjustments`、`reimbursement_items`、`assets`（含 `order_item_id` 与 `disposal_income_id`）、`consumable_logs`、`file_links`、`asset_file_links` 及未过期 `upload_tickets` / `asset_upload_tickets`；命中任一即中止并返回可定位冲突清单。
  - 无冲突时严格按逆 FK 序删除本批次归属行：`source_record_links` → `source_records` → `incomes` → `refunds` → `payment_legs` → `order_items` → `orders` → `payments` → `transfers` → `idempotency_records`，最后置 `import_batches.status = 'rolled_back'`。
- **空间解散与可恢复 GC 队列（含 `finalizing` 排空与迟到写入复扫）**：
  1. 管理员/`owner` 发起解散 → `spaces.status = 'deleting'`（凭借 §2.5 写入屏障与 §2.2 邀请码空间活跃屏障，立刻拦截所有普通写、附件 confirm 发布、分片导入及家庭邀请码核销）。
  2. confirm 阶段 2 的 `CopyObject` 严格绑定短请求超时（`AbortSignal.timeout(15s)` 配合 Workers 请求硬上限）；计算 `drain_after = MAX(put_url_expires_at, confirm_started_at) + grace`（`grace >= 5m`，远大于单次请求超时与重传窗口），并将全部空间 R2 对象键（包含 `staging_r2_key` 与所有已写入的 `final_r2_key`，统一采用 `spaces/{space_id}/` 前缀）入队 `file_gc_jobs`（`uq_file_gc_active_key` 活跃去重）。
  3. GC Worker 通过 `claim_token` + `leased_until` 租约领取到期任务（处理中崩溃超租约可被安全重领；超 `max_attempts` 进入 `dead_letter` 触发告警并支持管理员手工重试），扫描超期 `finalizing` 原子置 `expired` 后幂等清理暂存键与未发布定稿键，且**绝不删除普通运行期处于 `status = 'active'` 的定稿键**。针对 R2 `CopyObject` 源条件检查与目标提交非原子可能引发的极罕见迟到写入：
     - **普通超期 `finalizing` 回收**：首次删除完成后不立即丢弃追踪，自动追加一条带延迟 `not_before_at = now + 15m` 的 `reason = 'verify_delete'` 二次确认删除任务，再次对未发布 `final_r2_key`（前提仍为 `files.status != 'active'`）执行幂等 `DELETE`；
     - **空间解散前缀复扫**：在全部 `pending` / `finalizing` 排空、所有 `file_gc_jobs` 均为 `done` 且超过 `drain_after` 后，**在执行最终 D1 删除前**对 R2 执行一次 `prefix = "spaces/{space_id}/"` 列举复扫；若发现任何迟到对象即继续入队删除并复扫，直至前缀列表为空且超过最大在途窗口。
  4. 前缀复扫确认全空后，按严格逆 FK 序清理数据库（涵盖全部 M1/M2/T12/T13 表）：
     `asset_upload_tickets` → `asset_file_links` → `upload_tickets` → `file_links` → `file_gc_jobs` → `files` → `reimbursement_offset_applications` → `reimbursement_adjustments` → `reimbursement_payouts` → `reimbursement_items` → `reimbursements` → `source_record_links` → `source_records` → `consumable_logs` → `consumables` → `assets` → `allocation_adjustments` → `incomes` → `refunds` → `payment_legs` → `order_items` → `orders` → `payments` → `transfers` → `idempotency_records` → `import_batches` → `beneficiaries` → `categories`（先 `level = 2` 再 `level = 1`）→ `accounts` → `invite_code_redemptions` → `invite_codes`。随后将 `users.default_space_id = :space_id` 的用户回退至其 **Personal Space**，最后删除 `space_members` 和 `spaces`。

### 4.7 D1 SQLite 安全迁移与外键重建协议（`0010` / `0011` 硬约束）

Cloudflare D1（远程 `wrangler d1 migrations apply` 与本地 `workerd` `db.batch([...])`）均在**隐式单事务**内执行单个迁移文件，且拒绝应用层手动发 `BEGIN`/`COMMIT`：

1. **`ALTER TABLE ... ADD COLUMN` 优先原则**：仅追加可空或带常量默认值的标量列、且无需变更 `CHECK` / `NOT NULL` / 复合外键时，一律优先使用无重建的 `ALTER TABLE ... ADD COLUMN`。
2. **必须重建表时的三条致命陷阱（已在真实 `workerd` D1 实测复现）**：
   - **陷阱 A（`PRAGMA foreign_keys = OFF` 失效）**：SQLite 在事务内部无视 `PRAGMA foreign_keys = OFF`；D1 迁移始终在隐式事务中执行，因此该写法直接失效并触发 `FOREIGN KEY constraint failed`。
   - **陷阱 B（`ALTER TABLE old RENAME TO old_bak` 改写子表 FK）**：SQLite 3.26+ 默认 `legacy_alter_table = OFF`，将父表改名会自动把全部子表的 `REFERENCES old` 改写为 `REFERENCES old_bak`，删掉 `old_bak` 后所有子表外键永久损坏。
   - **陷阱 C（`PRAGMA defer_foreign_keys = ON` + `CREATE new -> INSERT -> DROP old -> RENAME new TO old` 在非空库提交爆炸）**：当子表已有引用行时，`DROP TABLE old` 会让 SQLite 把事务级未决外键计数 `nDeferredCons` 累加 `+N`，而后续 `ALTER TABLE new RENAME TO old` 属于纯 DDL、**不会扣减 `nDeferredCons`**，导致事务在提交瞬间仍以 `FOREIGN KEY constraint failed` 整批回滚（即使此时 `PRAGMA foreign_key_check` 为空）！
3. **经实测验证的 D1 6 步安全重建协议**（仅在全库外键均为 `ON DELETE RESTRICT`、零 `ON DELETE CASCADE` / `ON DELETE SET NULL` 前提下安全成立——本仓全部 `0001..0009` 均满足）：
   ```sql
   PRAGMA defer_foreign_keys = ON;
   -- 1) 建无外键临时中转表 _tmp_<t> 并复制存量数据
   CREATE TABLE _tmp_<t> (...) STRICT;
   INSERT INTO _tmp_<t> SELECT ... FROM <t>;
   -- 2) 删除旧表（defer_foreign_keys=ON 挂起子表 RESTRICT 校验并记 +N；无 CASCADE 故零子行丢失）
   DROP TABLE <t>;
   -- 3) 以原表名新建目标 Schema（新 CHECK / 可空性 / 复合 FK）
   CREATE TABLE <t> (...);
   -- 4) 从 _tmp_<t> 显式回灌数据（逐行 INSERT 触发 SQLite 核销全部子表挂起 FK 计数 -N -> 0！）
   INSERT INTO <t> (...) SELECT ... FROM _tmp_<t>;
   -- 5) 清理中转表并重建 <t> 上的全部二级/部分唯一索引
   DROP TABLE _tmp_<t>;
   CREATE INDEX ...;
   ```
   - `src/platform/d1.ts` 的 `applyMigrations` 仅过滤 `PRAGMA foreign_keys = ON`，会原样保留 `PRAGMA defer_foreign_keys = ON` 在 `db.batch()` 顶部执行，并在事务提交后自动复位为 `0`，同时保持 `PRAGMA foreign_keys = 1` 不变；远程 `wrangler d1 migrations apply --remote` 行为一致。
4. **`0010` / `0011` 需重建表与入向外键引用链全量核对**：

| 迁移 | 重建表 | 必须重建原因 | `0001..前序迁移` 中所有入向外键（全为 `ON DELETE RESTRICT`） | 回填 / 特殊注意事项 |
| --- | --- | --- | --- | --- |
| `0010` (M1) | `accounts` | `funding_subtype` CHECK 扩 `investment` | `transfers(from/to)`、`payments(channel/funding)`、`reimbursement_payouts(reimbursed_account)` | 保留全部列与 `UNIQUE(space_id, id, account_kind)` |
| `0010` (M1) | `categories` | 新增 `direction`、同向自引用复合 FK 与 `UNIQUE(space_id, id, direction)` | `categories` 自引用、`order_items(category_id)` | 存量统一回填 `direction = 'expense'`，按 `ORDER BY level ASC, id ASC` 回灌；索引升级为 `uq_categories_space_dir_parent_name` |
| `0010` (M1) | `transfers` | `transfer_type` CHECK 扩理财申购/赎回 | 无入向外键 | 原样回灌并重建 4 个索引 |
| `0010` (M1) | `idempotency_records` | `scope` CHECK 扩 `record_income`、`link_unmatched_refund`、`import_batch_chunk` | 无入向外键 | 原样回灌并重建 2 个索引（沿用 `0008` 先例） |
| `0010` (M1) | `payments` | 放宽 `funding_account_id` 为可空、增 `settlement_role`/`beneficiary_id`/`detail_status`/`promo_unsplit` 及复合 FK | `orders(payment_id)`、`file_links(payment_id)`、`upload_tickets(payment_id)` | 先建 `beneficiaries`；存量 `amount_cents = 0` 的 `funding_account_id` 归一置 `NULL`；紧接建 `payment_legs` 并确定性回填主腿与 `channel_promo` 腿 |
| `0010` (M1) | `order_items` | 增 `beneficiary_id` 复合 FK 与 `category_direction = 'expense'` 复合 FK | `allocation_adjustments`、`refunds`、`reimbursement_items`、`file_links`、`upload_tickets` | 存量回填 `category_direction = 'expense'`、`beneficiary_id = NULL` |
| `0010` (M1) | `refunds` | 放宽 `order_item_id` 为可空、增 `match_status`/`candidate_order_item_id`/通道入账列与独立乐观锁 | 无入向外键 | 存量置 `match_status = 'matched'`；若归属 `import_batches.status = 'draft'` 则保留 `reconcile_status = 'draft_import'`，否则 `'reconciled'`；拆双部分唯一外部单号索引 |
| `0011` (M2) | `import_batches` | 放宽 `row_count <= 50000` CHECK、扩 `status` 与分片计数列 | `idempotency_records`、`transfers`、`payments`、`orders`、`order_items`、`refunds`、`incomes`（共 7 张表） | 存量 `committed`/`rolled_back` 回填 `processed_count = row_count`，`draft` 置 `0` |

5. **强制迁移验收测试点（M1 与 M2 交付必过）**：
   - **空库测试**：从零顺序跑通 `0001..0010`（M1）与 `0001..0011`（M2），并验证新约束正向写入与跨空间/跨方向/越界反例全部按预期拒绝。
   - **非空升级测试（防 FK 爆炸硬门禁）**：在真实本地 `workerd`/Miniflare D1 上先执行 `0001..0009` 并向**上方表格每一张入向子表**写入至少 1 条关联数据（含 `categories` 二级树、`payments` 含 `platform_discount_cents > 0` 与 `amount_cents = 0`、`refunds` 含 `draft` 批次行），随后执行 `0010`（及 M2 跑 `0011`），强制断言：① 迁移零异常提交；② `PRAGMA foreign_key_check` 返回空集；③ `PRAGMA foreign_keys = 1` 且 `PRAGMA defer_foreign_keys = 0`；④ 全部子表行数零丢失且 `payment_legs` 回填准确；⑤ 迁移后向任一子表插入非法父 ID 仍被 `FOREIGN KEY constraint failed` 拦截。
   - **生产变更门禁**：对线上 D1 执行 `wrangler d1 migrations apply --remote` 前必须先执行一次全量 SQL 导出快照备份。

### 4.8 多腿资金支付、收入、亲属卡/受益人与孤儿退款口径（Q1–Q4, Q6–Q7, Q9–Q10）

1. **多腿资金支付与自有资金实付口径（`payment_legs` + `payments`，Q4 & Q7）**：
   - **实付锚定规则**：消费实付金额严格定义为**自有资金实际流出额**，即 `payments.amount_cents = SUM(payment_legs.amount_cents WHERE leg_type = 'funding_account')`、`payments.base_amount_cents = SUM(payment_legs.base_amount_cents WHERE leg_type = 'funding_account')`（天然对齐银行账单实扣）。
   - **单主腿缓存同步规则**：
     - 恰有 **1 条** `funding_account` 腿 → `payments.funding_account_id` 自动同步为该腿的 `funding_account_id`（保持既有单资金账户读/写接口 100% 兼容）；
     - 有 **0 条**（全额由红包/权益卡/医保覆盖的零自费单，或导入缺失资金账户的待补单）或 **≥ 2 条**（混合支付如零钱+零钱通）→ `payments.funding_account_id` 置 `NULL`，查询与统计穿透 `payment_legs`。
   - **零自费与空资金账户准入约束**（`_batch_guard` 与领域层共同校验）：
     - `reconcile_status = 'reconciled'` 时，必须满足：① `payments.amount_cents == SUM(funding_account 腿金额)` 且 `payments.base_amount_cents == SUM(funding_account 腿本位币金额)`；② `amount_cents > 0` 时至少存在 1 条 `funding_account` 腿；③ `amount_cents = 0` 时须存在至少 1 条非自费腿（`channel_promo` / `bank_promo` / `prepaid_benefit` / `third_party_covered`）或全部 `order_items.gross_order_cents = 0`（免费 0 元单）。
     - 处于 `draft_import` 或 `needs_review` 时，允许 `funding_account_id IS NULL` 且暂缺 `funding_account` 腿（如账单支付方式为空），待审核补齐后方可转为 `reconciled`。
   - **非自费优惠腿与 `platform_discount_cents` 防双扣契约**：
     - `payments.platform_discount_cents` 同步缓存全部非自费腿（`channel_promo` + `bank_promo` + `prepaid_benefit` + `third_party_covered`）在支付币下的合计额；既有单资金账户调用方仅传 `platform_discount_cents > 0` 时，后端自动合成 1 条 `channel_promo` 腿；显式传 `payment_legs` 时拒绝与非自费腿之和矛盾的 `platform_discount_cents`。由此既有公式 `expected_payment = convertedOrdersNet - platform_discount_cents + platform_fee_cents` 与 `SUM(order_items.allocated_payment_cents) == payments.amount_cents` 完全守恒、绝不双扣，商品原价（`gross_order_cents`）与非自费抵扣腿（`payment_legs`）同时完整保留可查。
   - **未拆分银行立减标记（`promo_unsplit = 1`）**：渠道账单提示含银行立减但未明示具体立减额时置 `promo_unsplit = 1`（不强行进 `needs_review` 淹没队列）；待银行账单导入命中后按 §4.9 自动扣减 `funding_account` 腿、新增 `bank_promo` 腿、重算未冻结明细并清零 `promo_unsplit = 0`。
   - **按资金账户筛选规则**：`query_ledger` / `get_spending_summary` 传入 `funding_account_id` 时匹配 `payments.funding_account_id = :id OR EXISTS (SELECT 1 FROM payment_legs pl WHERE pl.space_id = payments.space_id AND pl.payment_id = payments.id AND pl.leg_type = 'funding_account' AND pl.funding_account_id = :id)`；对混合多腿支付，按资金账户筛选支出汇总时按该账户资金腿占该笔支付全部资金腿的比例（最大余数法）折算归属额，避免多资金账户筛选之和超过总实付。

2. **亲属卡 / 亲情卡 / 亲友代付、受益人继承与明细完备度（Q2 & Q9）**：
   - 亲属卡/代付交易统一留在付款所在 **Space**，通过 `payments.settlement_role`（`self` / `family_card` / `proxy_pay`）与空间级 `beneficiaries` 标识消费人。
   - **消费人继承公式**：每条明细的有效消费人为 `effective_beneficiary_id = COALESCE(order_items.beneficiary_id, payments.beneficiary_id)`；合单内部分 SKU 归属他人时可在单条 `order_item` 单独覆写。
   - **`detail_status = 'summary_only'` 非淹没队列原则**：付款方导入亲属卡占位摘要行时，建 `payments(settlement_role = 'family_card', beneficiary_id = <家人>, detail_status = 'summary_only', reconcile_status = 'reconciled')` 及 1 条占位 `order` + 1 条占位 `order_item`（默认分类取 `beneficiary.default_category_id`，`is_estimated = 0`），**不强行进入 `needs_review`**；后续导入家人账单或电商账单命中同商户单号时，由 M2 在同一 `payment_id` 上原地补全真实商户名与多条 `order_items` 并置 `detail_status = 'detailed'`，绝不重复建 `Payment` 或双计支出。

3. **外部收入、理财流转与收支结余口径（Q1 & Q6）**：
   - **理财本金 vs 收益严格分流**：投资账户（`accounts.funding_subtype = 'investment'`）与储蓄卡/余额间的本金申购与赎回全部记入 `transfers(transfer_type IN ('investment_purchase', 'investment_redeem'))`，严格不计收支；落袋分红/利息/赎回净收益记入 `incomes(income_type = 'investment_income')`。
   - **`shared_recovery` 不改写原商单成本**：他人 AA/代付回款记入 `incomes(income_type = 'shared_recovery')`，可选填 `linked_order_item_id` 追溯原消费明细，但**不减少原 `order_items.allocated_base_cents`、不触发 `allocation_frozen`、不触发雇主报销超额重算**（避免与商户退款语义混淆）。
   - **`get_spending_summary` 向后兼容与新增口径**：
     - 原有全部支出、分类占比、`fx_gain_loss_base_cents`、两口径报销扣减与 `needs_review` 字段保持向后兼容；
     - 同步返回区间内（按 `received_on` 归期，排除 `draft_import`，受 `exclude_needs_review` 控制）收入汇总：`total_income_base_cents`、按 4 类 `income_type` 拆解（`real_income_base_cents`、`investment_income_base_cents`、`shared_recovery_base_cents`、`asset_sale_proceeds_base_cents`）、收入二级分类占比（`income_by_category`）及 `income_needs_review_count` / `income_needs_review_base_cents`；
     - 新增收支结余字段：`net_balance_base_cents = total_income_base_cents - total_net_expense_base_cents`（并单列 `operating_income_base_cents = real_income_base_cents + investment_income_base_cents` 便于区分经常性收入与闲置变现/AA 回款）；
     - 新增按 `settlement_role` 与 `beneficiary_id`（按 `COALESCE(order_items.beneficiary_id, payments.beneficiary_id)`）的筛选入参与分组汇总 `by_settlement_role` / `by_beneficiary`。

4. **孤儿 / 跨年退款三梯队匹配、回挂状态机与报表口径（Q3 & Q10）**：

```mermaid
stateDiagram-v2
    [*] --> matched: Tier 1 精确单号命中唯一明细
    [*] --> candidate: Tier 2 启发式命中唯一候选 (reconcile_status=needs_review)
    [*] --> unmatched: Tier 2 多候选 / Tier 3 无原单或跨年 (reconcile_status=needs_review)
    candidate --> matched: 人工确认或历史补导精确命中 (link_orphan_refund)
    candidate --> unmatched: 人工驳回错误候选
    unmatched --> matched: 补导历史账单命中或手工回挂 (link_orphan_refund)
    unmatched --> unmatched: 人工确认为永久跨期孤儿 (reconcile_status=reconciled，仍可日后回挂)
```

   - **三梯队自动匹配规则（Q10）**：
     - **Tier 1（精确单号 → `matched`）**：规范化原单号（如支付宝退款单号去除 `_1`/`_2` 后缀匹配 `payments.external_payment_no` / `orders.external_order_no`，或微信同商户单号匹配 `orders.external_order_no`）精确命中同空间已提交订单：若该订单恰有 1 条 `Order Item` 且币种一致、金额 ≤ 剩余可退原币额，自动置 `match_status = 'matched'` 并执行完整 T7/T9/T12/T13 联动；若命中多 SKU 订单且仅 1 条明细剩余可退额等于退款额，降级置 `candidate` 待确认，否则置 `unmatched` + `needs_review` 附候选提示。
     - **Tier 2（启发式唯一候选 → `candidate`）**：同空间、同 `channel_account_id`（若有）、规范化交易对方匹配 `orders.merchant_name`、原单原始状态含退款痕迹（如 `source_records.raw_status` 含“退款”）、同币种且 `refund.amount_cents <= 剩余可退原币额`、`refunded_on >= paid_on`（默认回溯 180 天）。**仅当满足条件的候选 `Order Item` 恰好为 1 条时**才置 `match_status = 'candidate'` + `candidate_order_item_id` 并进待核对确认；命中 ≥ 2 条候选一律不猜测，直接置 `match_status = 'unmatched'` 进待核对。
     - **Tier 3（跨年 / 无原单 → `unmatched`）**：0 候选时直接置 `match_status = 'unmatched'`、`order_item_id = NULL`、`reconcile_status = 'needs_review'`，保留入账账户/通道/外部单号/规范化原单号/交易对方/日期/金额；暂以 `principal_base_cents = base_amount_cents`、`fx_gain_loss_base_cents = 0` 入库。
   - **孤儿回挂（`link_orphan_refund`）原子联动**：手工确认候选/回挂或后续补导历史账单自动命中时，在同一 `db.batch()` 内同时锁住 `refunds.version`、目标 `payments.version`、关联 `reimbursements.version` 及（若已迁移）`assets`/`consumables` 版本，校验原币可退上限，按 §4.3 锚点剩余池累计差值法重算 `principal_base_cents` 与 `fx_gain_loss_base_cents`，置 `match_status = 'matched'`、`order_item_id = :target`、`candidate_order_item_id = NULL`、`reconcile_status = 'reconciled'`，自动冻结 `order_items.allocation_frozen = 1` 并触发多报销单 LIFO 超额与资产/消耗品联动。
   - **报表双口径与可负净支出**：
     - `matched` 退款沿用既有 T8/T9 原单口径（按原 `payment.paid_on` 扣减明细净支出并单列汇差）；
     - `unmatched` 与 `candidate` 退款（排除 `draft_import`；若 `exclude_needs_review = true` 则仅纳入已人工确认 `reconcile_status = 'reconciled'` 的跨期孤儿退款）按 `refunds.refunded_on` 归入当期，单列 `unmatched_refunds_base_cents` 并从总净支出扣减：`total_net_expense_base_cents = item_level_net_expense_base_cents - unmatched_refunds_base_cents`（当月跨年大额退款大于当月消费时，允许 `total_net_expense_base_cents` 为有符号负整数；当查询按 `category_id`/`accounting_type`/`beneficiary_id` 等仅存在于明细层的条件过滤时，`unmatched_refunds_base_cents = 0`）。

### 4.9 多源原始账单对账层、分层权威、人工修改锁与 50,000 行分片导入状态机（Q5, Q8, Q11）

1. **多源原始记录与 N:M 映射（`source_records` + `source_record_links`）**：
   - 所有导入行（含微信/支付宝 `交易关闭`、`已关闭`、`芝麻免押下单`、`解冻` 等非财务噪声行）统一落入 `source_records` 保留完整 `raw_payload_json` 与规范化索引键（`external_trade_no` / `merchant_order_no` / `bank_ref_no`）；噪声行标 `direction = 'neutral'`、`disposition = 'ignored'`（绝不生成财务记录，同时参与 `(space_id, source_platform, source_row_key)` 永久防重）。
   - `source_record_links` 以 6 列显式可空目标 + 恰 1 列非空 CHECK + 复合 FK 支撑全部 N:M 场景：
     - **1 银行合并扣款 ↔ N 支付宝同秒子单**：1 条银行 `source_record` 创建 N 条 `link_role = 'settlement_calibration'` 指向 N 条 `payment_id`；
     - **1 支付 ↔ N 电商 SKU**：1 条或 N 条电商 `source_record` 关联同一 `payment_id` / `order_id` 及各 `order_item_id`；
     - **1 亲属卡占位 ↔ 1 家人消费明细**：付款方行 `link_role = 'primary'` + 家人行 `link_role = 'enrichment'` 共同指向同一 `payment_id`。
2. **分层权威矩阵与人工/冻结锁保护（Q8）**：

| 数据维度 | 分层权威优先级（由高到低） | 允许自动生效前提 | 触发冲突锁条件与处置 |
| --- | --- | --- | --- |
| **商品明细层**（商户名、多 SKU 拆分、商品标题/原价） | `ecommerce`（电商账单） > `consumer_channel`（消费方通道账单） > `payer_channel`（付款方通道账单） > `bank_statement` | 目标 `payments`/`orders`/`order_items` 均满足 `manually_edited_at IS NULL` 且 `allocation_frozen = 0` | 命中任一人工修改或冻结标志：绝不静默覆盖，原行置 `disposition = 'conflict'` + 写 `link_role = 'conflict_target'`，推入待核对队列 |
| **资金实扣 / 立减 / 外币入账层**（实扣额、`bank_promo`、外币 `base_amount_cents`） | `bank_statement`（银行账单） > `payer_channel` / `consumer_channel`（支付通道账单） > `ecommerce`（电商账单） | 目标 `payments` 与其全部 `order_items` 均满足 `manually_edited_at IS NULL` 且 `allocation_frozen = 0`（且银行实扣额 ≤ 原资金腿之和、匹配无歧义） | 若目标已人工修改、存在已冻结明细（实付变动须人工走 T7 `allocation_adjustments`）、或银行实扣大于原额/多组合歧义：一律落 `conflict` 进待核对队列 |

   - **1 银行合并扣款 ↔ N 子单 `bank_promo` 分摊**：当 1 条银行实扣匹配 N 条未锁定且未冻结的通道 `payments` 且 `bank_debit < SUM(pre_funding_legs)` 时，总差额 `total_bank_promo = SUM(pre_funding_legs) - bank_debit` 按既有确定性最大余数法（权重为各子单原资金腿金额，同余按 `payment.id ASC`）分配到 N 条支付的 `bank_promo` 腿，同步重算各子单未冻结 `order_items` 并清除 `promo_unsplit = 0`。
3. **50,000 行本地 CLI 解析、分片上传与可续传 `commit` / `rollback` 状态机（Q11）**：
   - **本地 CLI 预处理**：微信加密 `.xlsx` 解密与支付宝 `GB18030` `.csv` 解码全部在本地 CLI 执行，输出规范化 JSON 分片（每片 50–100 行，单行带确定性 `source_row_key`），通过 PAT 调用 `/api/imports/batches` 建批次与 `/api/imports/batches/:id/chunks` 逐片上传（支持断点续传；单批累计 `row_count <= 50,000`）。
   - 建批次传 `source_platform`、`source_layer`、`filename`，可带 `space_id` 和文件 SHA-256。分片传 `chunk_index` 与 `rows`，每片接受 1–100 行，JSON 上限 512 KiB。规范化行包含 `source_row_key`、`direction`、整数 `amount_cents`，可附 `occurred_on` / `occurred_at`、币种、原单号、商户单号、银行参考号与 `raw_payload`。导入端点仅接受 PAT。Web 会话通过空间路由预览、提交和撤销。
   - **逐批批准的自动化上传（A3）**。客户端预览后固定创建请求体，包含显式 `space_id`、`source_platform`、`source_layer`、`filename`、文件原始字节的 64 位小写十六进制 `source_file_sha256` 和非空数组 `chunk_hashes`。第 i 项是序号 i 的 `rows` 数组摘要，序号从 0 开始。数组摘要与整个创建请求的 `request_hash` 都使用 `computeRequestHash`，递归按 JS 默认排序排列对象键、保留数组顺序、按 JSON.stringify 序列化标量、无额外空白，对 UTF-8 文本取 SHA-256，编码为无填充 base64url。文件留在本地，服务端只校验批准的摘要和实际上传行的一致性。
   - 用户确认后由 Web 会话带 CSRF 调用 `POST /api/tokens`，提交 `name`、`scopes: ["imports:draft"]`、`space_id` 和 `request_hash`，可指定过期时间。D1 的 `import_draft_grants` 将授权与 PAT 关联，每次请求仍检查有效成员关系。变更空间、文件或解析结果须重新批准。通过 `DELETE /api/tokens/:tokenId` 撤权。
   - 草稿 PAT 创建时必传 `Idempotency-Key`（1–128 字符，不含逗号），普通 PAT 可选。每个空间内的 `import_batch_draft` 键校验用户、凭证类型、草稿 PAT ID 与请求摘要。创建批次、登记键、绑定分片清单同批写入。同键重放返回原批次当前状态（201），内容冲突或同一授权另起新键返回 409。创建记录只缓存 ID，随空间保留，回滚后重放不会重建草稿。
   - 上传时必须使用原草稿 PAT 并显式传 `space_id`。序号越界或摘要不匹配拒绝写入。所有提交入口在草稿转入提交前按清单长度检查已接收的不同序号数，缺片返回 `409 import_chunks_missing`。提交和回滚仍须独立授权。兼容旧客户端的普通 PAT 批次没有分片清单，无法判断末片缺失。
   - **双重幂等防重**：分片级由 `idempotency_records(scope = 'import_batch_chunk', idempotency_key = '<batch_id>:<chunk_index>')` 防重放，行级由 `source_records UNIQUE(space_id, source_platform, source_row_key)` 跨分片、跨重叠账期自动去重（仅净新增行计入本批 `row_count`）。
   - **草稿零污染历史原则**：分片写入 `draft` 阶段，仅将**本批全新实体**物化为 `reconcile_status = 'draft_import'`（对全部正式报表不可见）；所有涉及修改既有已提交记录的操作（亲属卡明细补全、银行立减校准、既有孤儿退款回挂、Tier-1 退款挂接既有已提交明细）仅写入 `source_records.planned_action_json` 供整批预览统计，**绝不在 `draft` 阶段改写已提交记录**，确保 `rollback` 绝对安全可逆。
   - **有界可续传 `commit` / `rollback`**：
     - `row_count <= 200` 且无大量跨单校准时，单次调用即可原子完成 `draft -> committed` 或 `draft -> rolled_back`；
     - 大批次（`row_count > 200`，最高 50,000 行）先原子迁入过渡态 `committing` / `rolling_back`（`rolling_back` 进入前通过聚合 SQL 复核零冲突，进入后立即阻断外部编辑/新分片），随后由 CLI 或 Web 持续调用幂等推进接口（每次处理 50–100 行，满足 Cloudflare Workers 10ms CPU 与 D1 100 绑定参数上限，返回 `{ status, processed_count, row_count }`），直至全部处理完毕迁入终态 `committed` / `rolled_back`；`committing` 期间若某既有目标在草稿后被人工修改或冻结，乐观锁校验自动将该 `source_record` 降级为 `disposition = 'conflict'` 进待核对而不中止整批。

---

## 5. 深模块边界与核心测试 Seam 提案

### 5.1 深模块划分

| Module | 核心职责 | Interface 概览 | 依赖分类 |
| --- | --- | --- | --- |
| **Auth & Tenancy Module** | 原子首启、邀请码令牌核销、第三方 OAuth（`state`/`nonce`）、OAuth 2.1（RFC 8707/9728、单向 Refresh 家族、两层 DCR 与安全清理）、PAT、全路径 CSRF 与空间写入屏障 | `resolvePrincipal`, `assertSpaceAccess`, `bootstrapAdmin`, `redeemInvite`, `handleOAuth*`, `managePat`, `manageSpace` | D1 + `ExternalOAuthPort` + `ClockPort` |
| **Ledger Core Module** | 字典初始化（两层账户含 `investment`、双方向二级分类、`beneficiaries`）、脱敏命令幂等、合并支付原地复用、多腿 `payment_legs` 实付锚定、冻结分摊与双下限显式调整、BigInt 比率折算、累计差值退款本金与汇差、三态孤儿退款回挂、四类 `incomes`、多维查询与收支结余汇总 | `manageDictionaries`, `recordPurchase`, `recordRefund`, `recordTransfer`, `recordIncome`, `adjustFrozenAllocation`, `queryLedger`, `getSpendingSummary`, `resolveReviewItem` | D1 + `ClockPort` |
| **Reimbursement Module** | `reimbursement_payouts` 流水、LIFO 超额归属、`reimbursement_adjustments` 复合 FK 冲抵与防环、两口径有效扣减 | `createOrUpdateReimbursement`, `recordPayout`, `recordAdjustment`, `planRefundReimbursementImpact`, `listReimbursements` | D1 + `ClockPort` |
| **Asset & Consumable Module** | 不可变原购入成本 + 合法退款迁移 + 关联 `incomes.asset_sale_proceeds` 处置回款；消耗品单一购入去重、单件在用事件机与退货库存校验 | `manageAsset`, `listAssetsWithMetrics`, `manageConsumable`, `logConsumableEvent` | D1 + `ClockPort` |
| **Attachment Module** | 先写 `pending` `files` 再绑 ticket/PAT 持久目标、配额预占、ETag 条件复制定稿、魔数校验、租约式 `file_gc_jobs` | `createUploadTicket`, `requestPresignedUpload`, `confirmUpload`, `requestPresignedDownload`, `runFileGc`, `listAttachments` | D1 + `ObjectStoragePort` + `ClockPort` |
| **Import & Export Module** | `source_records` + N:M `source_record_links`、≤ 50,000 行分片草稿上传、分层权威补全与 `bank_promo` 校准、三梯队退款匹配、冲突感知可续传 `commit`/`rollback`、全量 JSON+CSV 导出、空间解散编排 | `createImportBatch`, `ingestImportChunk`, `previewImportBatch`, `commitImportBatch`, `rollbackImportBatch`, `resolveSourceConflict`, `exportSpaceData`, `dissolveSpace` | D1 + `ClockPort` |
| **Transport Surfaces** | Hono 路由（`Origin`/Fetch Metadata/CSRF/Rate Limit + Web/Admin/OAuth/MCP，含全部 MCP 工具 `< 1.8KB` Schema 门禁） | `createApp(deps)` → `fetch(Request)` | 组合上述 6 个深模块 |

### 5.2 核心测试 Seam 提案（供 `to-spec` 前确认）

1. **主外部测试 Seam（1 个）**：`createApp(deps).fetch(request)` 运行于 **workerd / Miniflare（Wrangler 本地 D1 binding）**。
   - 真实执行分期迁移前缀（每张 Ticket 必以其累计迁移前缀跑通首个真实写入）与真实 `db.batch()`；
   - **非空库升级迁移 Seam（M1 / M2 必过）**：在真实本地 D1 先跑 `0001..0009` 并向全部入向引用子表写入合成数据，再跑 `0010`（及 `0011`）验收零 FK 报错、`PRAGMA foreign_key_check` 为空、历史 `payment_legs` 回填准确；
   - **MCP Schema 体积回归门禁（M0 必过）**：直接请求 `/mcp` `tools/list`，断言全部注册工具序列化 `inputSchema` 严格 `< 1,800` 字节；
   - 通过单命令外部接口验证并发冲突回滚（邀请码最后名额竞争、Refresh 并发轮换与重用吊销、空间解散与写入竞态、跨聚合乐观锁冲突、孤儿退款并发回挂、多源导入人工锁冲突保护、GC 崩溃重领与重复清理）；所有多源账单测试夹具一律使用虚构脱敏合成数据。
2. **3 个真实外部 Port（领域 Fake + 独立 Adapter 契约测试）**：
   - **`ObjectStoragePort`**：领域测试用内存 Fake；独立 **R2 Adapter 契约测试**针对真实 Cloudflare R2 验收 SigV4、`Content-Length`、`If-None-Match: *`、ETag `CopySourceIfMatch` 与浏览器 CORS。
   - **`ExternalOAuthPort`**：领域测试用可控 Fake IdP；独立 **IdP & MCP 契约测试**验收真实 GitHub/Google 回调（含 OIDC `nonce`）与 MCP RFC 8707/9728 Discovery。
   - **`ClockPort`**：虚拟时钟严格覆盖公历非法日期拒绝、固定毫秒 UTC 比较、DST 跨日边界、令牌/票据过期与默认时区变更语义。
3. **明确拒绝的假 Seam**：不抽 DAO/Repository 接口、不 Mock SQL、不以裸内存 SQLite 替代 D1 binding。

---

## 6. 高内聚 MCP 深工具清单（15 个）与 Schema `< 1.8KB` 精简约束

所有工具通过无状态 Streamable HTTP MCP 暴露，校验 `aud = MCP_RESOURCE_URI`、`scope` 与实时 `space_members`，均接受可选 `space_id`（缺省取默认空间）。

### 6.1 MCP Tool Schema `< 1.8KB` 精简铁律（M0 硬门禁）

为兼容 AGY CLI / Orca 对 MCP 工具的直调加载阈值（避免工具因 `inputSchema` 膨胀被降级为延迟发现），全仓所有已注册及后续新增 MCP 工具必须强制满足：

1. **硬体积上限**：单个工具的 JSON 序列化 `inputSchema` 严格满足 `Buffer.byteLength(JSON.stringify(tool.inputSchema), "utf8") < 1800`（实测 T1–T11 既有工具如 `manage_reimbursement`、`resolve_review_item`、`manage_ledger_dictionaries`、`record_transfer`、`record_purchase`、`query_ledger` 均已超限，由 **M0** 统一先压降至安全水位）。
2. **精简规则（不降低运行时校验强度）**：
   - 将简明操作语义与条件必填规则收敛在工具顶层 `description`（一句话说明各 `action` 意图）；
   - `inputSchema` 内保留顶层 `type`、`properties`、`required`、`additionalProperties: false` 以及顶层参数的类型和枚举，省略逐字段 `description` 和由 TypeScript 处理器强制校验的长度、范围、格式和项数约束。
   - 复杂对象数组用 `{ type: "array", items: { type: "object" } }` 描述，元素字段和条件必填规则写在工具顶层 `description`。运行时继续校验嵌套字段类型、未知键、公历日期、安全整数和跨字段约束。
3. **自动化回归门禁**：M0 在测试套件中固化 `tools/list` Schema 字节数断言测试，任何后续 PR（M1/M2/T12/T13）使任意工具达到 1,800 字节即 CI 失败。

### 6.2 15 个高内聚 MCP 深工具清单

| # | 工具名 | 所需 Scope | 业务意图与核心输入 | 核心输出与副作用 |
| --- | --- | --- | --- | --- |
| 1 | `list_spaces` | `ledger:read` | 查询当前用户有 **Membership** 的全部 **Space** | 返回空间列表（id、类型、名称、角色、本位币、是否锁定、时区、是否默认） |
| 2 | `set_default_space` | `ledger:write` | 切换默认 **Space** | 实时校验成员资格与空间 `active` 后更新 |
| 3 | `manage_ledger_dictionaries` | `ledger:read/write` | 维护两层账户（渠道/资金账户含 `investment`、余额快照）、双方向二级分类（`expense`/`income`）与空间级 **Beneficiary** 字典 | 校验账户种类、同向无环二级分类与受益人默认支出分类，返回最新字典 |
| 4 | `record_purchase` | `ledger:write` | 单笔或合并支付入账（`idempotency_key`、可选 `funding_account_id` 或多腿 `payment_legs[]`、`settlement_role`、`beneficiary_id`、`detail_status`、`promo_unsplit`、外部单号、币种/比率、订单与明细、可选关联资产/消耗品） | 单资金账户向后兼容自动生成主腿；支持多资金源与零自费实付；单批原子完成 Payment 原地复用、未冻结明细最大余数分摊、本位币锁定 |
| 5 | `record_refund` | `ledger:write` | 记全额/部分退款（支持指定 `order_item_id` 直接 `matched`，或省略 `order_item_id` 记 `unmatched`/`candidate` 孤儿退款并保留渠道/入账账户/对方/原单号） | `matched` 走单批跨聚合锁算锚点累计差值本金与汇差、冻结明细并联动报销/资产/消耗品；孤儿/候选态入待核对队列并带独立乐观锁 |
| 6 | `record_transfer` | `ledger:write/read` | 记录或查询同空间内两 **Funding Account** 内部流转（含 `investment_purchase` / `investment_redeem` 理财本金申购赎回，`idempotency_key`） | 命令级幂等写入 `transfers`，严格不计收支 |
| 7 | `query_ledger` | `ledger:read` | 多维检索消费明细、`incomes`、孤儿/候选 `refunds`、待核对项与 M2 `source_records`（支持按 `settlement_role`、`beneficiary_id`、`detail_status` 与穿透 `payment_legs` 的 `funding_account_id` 筛选） | 返回分页结构化流水、腿拆解与消费人继承归属 |
| 8 | `get_spending_summary` | `ledger:read` | 按空间本位币汇总收支（报销扣减口径开关、`exclude_needs_review`、`settlement_role`、`beneficiary_id`、`detail_status`） | 保持既有支出字段兼容；新增 `unmatched_refunds_base_cents`、四类 `incomes` 汇总与收入分类占比、`net_balance_base_cents`、按 `settlement_role`/`beneficiary_id` 分组汇总、单列 `fx_gain_loss_base_cents` |
| 9 | `resolve_review_item` | `ledger:read/write` | 列出待核对队列并处理：修正估算/差额明细、冻结明细显式 `allocation_adjustments`、确认合并支付差额、超额报销处理、孤儿/候选退款回挂（`link_orphan_refund`）或确认跨期孤儿（`confirm_orphan_refund`）、补全无入账账户 `incomes`/无资金账户 `payments`、处置 M2 `source_records` 冲突 | 单批乐观锁校验全部不变量并联动下游重算后更新 `reconcile_status` / `match_status` / `disposition` |
| 10 | `manage_reimbursement` | `ledger:read/write` | 创建/编辑报销单、提交、记入 `reimbursement_payouts`、登记 `reimbursement_adjustments` 或查询 | 强制复合 FK 绑定来源明细、校验防环与余额上限 |
| 11 | `manage_asset` | `ledger:read/write` | 固定资产建档（关联明细或旧物补录）、更新状态（闲置/出售并可选关联 `incomes.asset_sale_proceeds`/报废/退货）与指标查询 | 返回不可变原成本、累计退款、售出回款、保修与日均持有成本 |
| 12 | `manage_consumable` | `ledger:read/write` | 消耗品建档、补货/开封/用完/盘点日志（带 `idempotency_key`）与周期查询 | 单批维护未开封库存、单件在用约束、平均周期与预计耗尽日 |
| 13 | `request_attachment_upload` | `ledger:read/write` | 为指定实体申请短时单次上传票据或列出实体已有活跃附件摘要 | 远程 MCP 返回一次性上传页链接（不含二进制，不入幂等缓存与访问日志） |
| 14 | `manage_import_batch` | `ledger:read/write` | 查询/预览分片导入批次与 `source_records`、推进可续传 `commit` 或冲突感知 `rollback` | 返回预览统计（新增/补全/忽略/冲突/待核对）、可定位冲突清单或推进进度 |
| 15 | `record_income` | `ledger:write/read` | 记录或查询外部收入与非退款回款（`income_type`：`real_income` / `asset_sale_proceeds` / `shared_recovery` / `investment_income`，`idempotency_key`，可选 `destination_account_id` 与 `linked_order_item_id`） | 命令级幂等写入 `incomes`（首次写入锁定本位币）；缺失入账账户自动置 `needs_review`；`shared_recovery` 关联明细不改写原商单成本 |

---

## 7. 极简 Web 看板与附件直传安全时序

### 7.1 极简 Web 看板 5 个页面

1. **收支总览与筛选**：月度/区间本位币净支出、未匹配退款单列冲减、四类外部收入汇总与收支结余、双方向二级分类占比、汇差单列、报销扣减口径切换（`已提交+已打款` / `仅已打款`）、`needs_review` 徽标与排除开关、多腿资金构成展示、按付款人/`settlement_role`/`beneficiary_id`/`detail_status`/账户（穿透 `payment_legs`）/分类/会计类型筛选。
2. **待核对队列**：集中处理分摊差额、估算明细、`candidate`/`unmatched` 孤儿退款（一键确认候选、手工回挂原单或确认永久跨期孤儿）、缺失入账账户的 `incomes` 与缺失资金账户的 `payments`、`draft/submitted` 超额报销告警、已打款 `over_reimbursed` 冲抵提醒、消耗品退货负库存告警、M2 `source_records` 人工修改/冻结锁冲突与 `draft` 导入批次审核。
3. **报销单管理与发票直传**：报销单状态看板、分次打款流水登记、`cash_return` / `next_claim_offset` 冲抵登记及浏览器直传 R2 挂载/预览小票与发票。
4. **资产与消耗品清单**：固定资产保修、原成本/退款调减/日均成本与出售（联动 `asset_sale_proceeds` 回款）/报废/退货登记；消耗品未开封库存、一键「开封/用完」与预计耗尽提醒。
5. **空间与系统设置**：个人/家庭空间管理、成员/角色与邀请码、两层账户（含 `investment`）、双方向二级分类与空间级 **Beneficiary** 字典、PAT 创建与即时吊销、一键导出全量 JSON+CSV、空间解散触发（管理员另见 `/admin` DCR 与 GC dead-letter 运维面板）。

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

## 8. 垂直切片路线图、迁移归属与依赖 DAG（19 个切片）

> **分期迁移与验收铁律**：
> 1. 已合并的 `migrations/0001..0009`（T1–T11）冻结不可修改；每张后续 Ticket 只能创建和访问其**累计迁移前缀**内已存在的表（早期 handler 禁止查询尚未迁移的表）；
> 2. 每张含迁移的 Ticket 必须在真实本地 `workerd` D1 binding 上同时跑通「空库全量迁移写入」与「非空库升级零 FK 报错（§4.7）」。
> 3. **并行分支迁移编号约定**：推荐顺序为 `0010`（M1）→ `0011`（M2）→ `0012..0014`（草稿授权、来源版本和月核）→ `0015`（T12）→ `0016`（T13）。后续按实际合并顺序领取下一个连续迁移编号。

### 8.1 分期迁移归属与跨期联动启用矩阵

> 空间清理需先处理月报版本与草稿授权，再处理批次、PAT 或空间。

| Ticket | 迁移文件 | 增量新增 / 重建表 | 跨期可选联动启用时点 |
| --- | --- | --- | --- |
| **T1–T8**（已合并） | `0001..0007` | 身份、空间、PAT、OAuth 2.1、两层字典、`transfers`、`payments`/`orders`/`order_items`、`allocation_adjustments`、`refunds` | Phase 1 底座、认证、合并支付、锚点退款与基础总览闭环 |
| **T9–T11**（已合并） | `0008..0009` | 报销 5 表、R2 附件 4 表 | Phase 2 垫付报销、R2 直传与待核对队列闭环 |
| **M0** | （无迁移） | （无新表） | 精简全部现有 MCP 工具 Schema 至 `< 1.8KB` 并固化 CI 体积门禁 |
| **M1** | `0010_m1_bill_model_core.sql` | 6 步重建 `accounts`/`categories`/`transfers`/`idempotency_records`/`payments`/`order_items`/`refunds`；新增 `beneficiaries`、`payment_legs`、`incomes` | 启用多腿实付、零自费/可空账户、四类收入、亲属卡/受益人、理财流转、孤儿/候选退款回挂与总览/待核对适配（暂不查 `source_records`/`assets`/`consumables`） |
| **M2** | `0011_m2_multi_source_import.sql` | 6 步重建 `import_batches`（上限 50,000 行）；新增 `source_records`、`source_record_links` | 启用 PAT 分片草稿上传、多源去重与噪声留痕、分层权威渐进补全、`bank_promo` 校准、三梯队退款匹配、人工/冻结锁冲突队列与可续传 `commit`/`rollback` |
| **A3** | `0012_import_draft_grants.sql` | 新增 `import_draft_grants` | [按清单授权草稿上传](../cli/README.md) |
| **A4** | `0013_source_versions.sql` | 扩展 `source_records` | [来源版本和重叠账期](source-versions.md) |
| **A6** | `0014_monthly_reports.sql` | 新增 `monthly_reports` | [月核与跨月修订](monthly.md) |
| **T12** | `0015_t12_assets.sql` | 新增 `assets`、`asset_file_links`、`asset_upload_tickets` | 在 `record_purchase`/`record_refund` 启用资产联动；二手出售直接复用 M1 的 `incomes(income_type = 'asset_sale_proceeds')`；启用资产附件直传 |
| **T13** | `0016_t13_consumables.sql` | 新增 `consumables`、`consumable_logs` | 在 `record_purchase`/`record_refund` 启用消耗品入库与退货库存联动，复用 M1 支出方向 `categories` |
| **T14–T15** | （无迁移） | （无新表） | 接入 M2 交付微信加密 `.xlsx` / 支付宝 `GB18030` `.csv`（T14）及淘宝/京东/银行账单（T15）本地 CLI 解析器与脱敏合成夹具联调 |
| **T16** | （无迁移） | （无新表） | 启用覆盖全部 M1/M2/T12/T13 表的全量 JSON+CSV 导出、完整逆 FK 序空间解散 GC 与 D1/R2 备份恢复演练 |

### 8.2 后续切片依赖 DAG（Phase 2.5 → Phase 3 / Phase 4）

```mermaid
flowchart LR
    T11["T11 已合并 (#13)"] --> M0["M0: MCP Schema < 1.8KB 精简"]
    M0 --> M1["M1: 核心账务模型增强 (0010)"]
    M1 --> M2["M2: 多源对账层与 50k 分片导入 (0011)"]
    M1 --> T12["T12: 固定资产与售出回款联动 (0015, #14)"]
    M1 --> T13["T13: 日用消耗品与周期推算 (0016, #15)"]
    M2 --> T14["T14: 微信/支付宝本地 CLI 导入器 (#16)"]
    T14 --> T15["T15: 淘宝/京东/银行 CLI 与跨源校准 (#17)"]
    M2 --> T16["T16: 全量导出、空间解散与备份恢复 (#18)"]
    T12 --> T16
    T13 --> T16
```

### 8.3 19 个 Tracer-Bullet Ticket 草案（无漏边、无传递冗余边）

#### Phase 1（已合并）：底座、认证、字典、日常记账与总览闭环

1. **T1（已合并，#3）：工程脚手架、健康检查与本地 D1 Binding Seam 底座**
   - **Blocked by**：None
   - **交付行为**：搭建 Cloudflare Workers + Hono + TypeScript + 静态前端骨架与脱敏模板；落地增量迁移 runner、`system_state`、`_batch_guard` 与 `/healthz`；建立 workerd/Miniflare 本地 D1 binding + `ClockPort` Seam 测试套件并实测演示乐观锁并发冲突与整批回滚。
2. **T2（已合并，#4）：管理员首启初始化、邀请码原子核销、第三方 OAuth 登录与 Space-first 多空间底座**
   - **Blocked by**：T1
   - **交付行为**：增量迁移 T2 表；实现带 `BOOTSTRAP_SECRET` 恒定时间校验的原子首启、邀请码 `last_write_token` + 目标空间 `active` `_batch_guard` 原子核销、GitHub/Google OAuth（`state` + OIDC `nonce`）、全路径同源+Fetch Metadata+CSRF Web Session、空间写入屏障与 Web 设置页空间/成员管理。
3. **T3（已合并，#5）：个人 PAT 鉴权与无状态 Streamable HTTP MCP 基础网关**
   - **Blocked by**：T2
   - **交付行为**：增量迁移 `personal_access_tokens`；交付 Web PAT 创建与即时吊销 UI；上线无状态 Streamable HTTP MCP 端点并跑通 `list_spaces` / `set_default_space`。
4. **T4（已合并，#6）：OAuth 2.1（PKCE S256 + RFC 8707 Resource + 单向 Refresh 家族 + D1 DCR）**
   - **Blocked by**：T3
   - **交付行为**：增量迁移 T4 表；实现 RFC 9728/8707 元数据与资源绑定、单向 `parent_token_id` Refresh 原子轮换与复用整族吊销、授权码重放吊销家族、两阶段保留期清理、两层 DCR 防护与 `/api/admin/*` 预注册恢复。
5. **T5（已合并，#7）：两层账户字典、二级分类、导入/幂等基表与内部资金流转**
   - **Blocked by**：T3
   - **交付行为**：增量迁移 T5 表（含前置 `import_batches` 与 `idempotency_records`）；新空间自动初始化默认中文二级分类；交付 `manage_ledger_dictionaries` / `record_transfer` 与 Web 设置页字典管理。
6. **T6（已合并，#8）：单笔可靠入账、多币种整数比率折算与空间时区回填**
   - **Blocked by**：T5
   - **交付行为**：增量迁移 T6 表；交付单笔 `record_purchase`：命令级脱敏幂等、默认 `order_item` 生成、BigInt 整数次级单位比率折算、首笔入账冻结 `base_currency`、严格公历日期与空间时区 `*_on` 回填。
7. **T7（已合并，#9）：合并支付幂等勾稽、分摊冻结重算与明细级退款（锚点累计差值本金 + 汇差）**
   - **Blocked by**：T6
   - **交付行为**：增量迁移 T7 表；交付合并支付原地复用 `payment.id`、未冻结明细稳定最大余数重算、冻结明细双下限审计调整并固化退款计价锚点（`allocation_adjustments`）、`record_refund`（锚点剩余池累计差值防负尾差 + 显式 `fx_gain_loss_base_cents`）。
8. **T8（已合并，#10）：多维流水查询、本位币收支汇总与 Web 收支总览页**
   - **Blocked by**：T7
   - **交付行为**：交付 `query_ledger` / `get_spending_summary` MCP 工具与 Web「收支总览与筛选」页面，完成 Phase 1 端到端闭环。

#### Phase 2（已合并）：垫付报销、R2 附件直传与待核对队列

9. **T9（已合并，#11）：垫付报销拆分、部分打款流水、退款超额冲抵状态机与 Web 报销基础页**
   - **Blocked by**：T8
   - **交付行为**：增量迁移 T9 表；实现 `reimbursement_payouts` 流水、LIFO 超额归属、`reserved`/`applied`/`cancelled` 冲抵与双复合外键绑定、`get_spending_summary` 两口径、`manage_reimbursement` 与 Web 报销管理页。
10. **T10（已合并，#12）：R2 Presigned 附件直传直下、先写后认领、两阶段定稿与租约 GC 闭环**
    - **Blocked by**：T4, T9
    - **交付行为**：增量迁移 T10 表；交付 `ObjectStoragePort` 与真实 R2 契约测试、先写 `pending` 再认领 ticket/PAT 持久目标、两阶段定稿与延迟 `verify_delete` 租约 GC、`request_attachment_upload` 及 Web 发票直传预览。
11. **T11（已合并，#13）：待核对队列闭环（MCP 修正工具 + Web 审核页）**
    - **Blocked by**：T9
    - **交付行为**：交付 `resolve_review_item` MCP 工具与 Web「待核对队列」页面，统一处理分摊差额、估算明细补齐、冻结明细审计调整与超额报销提醒。

#### Phase 2.5（新增）：MCP Schema 精简、核心账务模型增强与多源对账底座

12. **M0：MCP 工具 Schema 精简（全量 `< 1.8KB`）与回归门禁**
    - **Blocked by**：T11（已合并，可立即启动）
    - **交付行为**：按 §6.1 精简现有全部 MCP 工具 `inputSchema`（剔除冗长属性级描述与重复边界元数据，保持 TypeScript 运行时严格校验与 `additionalProperties: false` 零松动），确保 `tools/list` 中每个工具序列化 `inputSchema` 严格 `< 1,800` 字节（兼容 AGY CLI / Orca 全量直调），并落地自动化 Vitest 体积回归门禁。
13. **M1：核心账务模型增强（迁移 `0010`：收入、受益人与亲属卡、多腿资金支付、孤儿退款与理财流转）**
    - **Blocked by**：M0
    - **交付行为**：落地 `0010_m1_bill_model_core.sql`（严格按 §4.7 6 步重建协议重建 7 张表并新增 `beneficiaries`/`payment_legs`/`incomes`、确定性回填历史主腿与 `channel_promo` 腿，双验收空库与全子表非空库升级零 FK 报错）；实现 `investment` 账户与理财本金流转、双方向 `categories`（含默认中文收入二级分类）与 `beneficiaries` 字典管理、`record_income`（支持可空 `destination_account_id` 进 `needs_review` 与 `shared_recovery` 关联明细）、`record_purchase` 多腿 `payment_legs`/零自费实付/亲属卡 `settlement_role`/`detail_status = 'summary_only'`/`promo_unsplit`（保持单资金账户完全兼容）、`record_refund` 孤儿/候选态与 `resolve_review_item` 孤儿回挂（单批跨聚合锁联动 T7/T9）及 `query_ledger`/`get_spending_summary`/Web 总览与待核对页全量适配（全工具遵守 `< 1.8KB` 门禁）。
14. **M2：多源原始账单对账层、分层权威渐进补全与 50,000 行分片导入引擎（迁移 `0011`）**
    - **Blocked by**：M1
    - **交付行为**：落地 `0011_m2_multi_source_import.sql`（6 步重建 `import_batches` 扩至 50,000 行并新增 `source_records`、`source_record_links`，双验收空库与 7 子表非空库升级零 FK 报错）；交付 PAT 50–100 行/片分片草稿上传（`import_batch_chunk` 幂等 + `(space_id, source_platform, source_row_key)` 全局去重 + `ignored` 噪声留痕）、整批草稿预览统计（`draft` 零污染已提交记录）、有界可续传 `commit` 与冲突感知可续传原子 `rollback`；实现 §4.9 分层权威自动补全（亲属卡占位原地补全不重复计支出、银行账单校准 `promo_unsplit` 与 1:N 合并扣款最大余数分摊 `bank_promo`）、人工修改/冻结锁硬保护（落 `conflict` 进待核对）、§4.8 Q10 三梯队退款自动匹配及历史补导自动回挂候选；升级 `manage_import_batch`、`resolve_review_item` 冲突审核与 Web 导入审核页。

#### Phase 3（与 M2/T14 并行）：固定资产与日用消耗品

15. **T12（更新 #14）：固定资产建档、退货/处置、保修、日均持有成本、售出回款联动与资产附件**
    - **Blocked by**：T10（已合并）, M1
    - **交付行为**：增量迁移 `0015_t12_assets.sql`（`assets`、`asset_file_links`、`asset_upload_tickets`，不依赖 M2 `0011`）；实现不可变原购入成本 + `refunded_base_cents` 派生净成本、合法退款状态迁移、出售/报废/退货必填 `disposed_on`、二手售出直接复用 M1 的 `incomes(income_type = 'asset_sale_proceeds')`（硬件复合 FK `disposal_income_id`）、日均持有成本、与 `record_purchase`/`record_refund` 单批联动、资产保修凭证附件直传、`manage_asset`（`< 1.8KB`）与 Web 资产清单页。
16. **T13（更新 #15）：日用消耗品库存、开封/用完日志、购入去重与耗尽周期推算**
    - **Blocked by**：M1
    - **交付行为**：增量迁移 `0016_t13_consumables.sql`（复用 M1 支出方向 `categories`，不依赖 M2 `0011` 或 T12）；实现购入即计日常支出（`uq_consumable_logs_purchase_item` 去重）、未开封库存与单件在用 `open → finish` 硬约束、退货负库存防护与 `needs_review` 提示、平均周期与预计耗尽日推算、`manage_consumable`（`< 1.8KB`）与 Web 消耗品清单页。

#### Phase 4：多源本地 CLI 导入器、全量导出与备份恢复演练

17. **T14（更新 #16）：微信/支付宝历史账单本地 CLI 解析与分片导入器（接入 M2）**
    - **Blocked by**：M2
    - **交付行为**：交付本地 Node/TypeScript CLI 工具（严禁在 Worker 服务端解析），支持微信加密 `.xlsx` 本地解密与支付宝 `GB18030` `.csv` 转码，清洗输出规范化 JSON 分片（50–100 行/片，含确定性 `source_row_key`、噪声行识别、亲属卡/理财/收入/退款字段映射），经 PAT 断点续传对接 M2 分片草稿/预览/确认/回滚接口，并配全脱敏合成微信/支付宝夹具端到端回归测试。
18. **T15（更新 #17）：扩展电商与银行账单本地 CLI 解析器（淘宝 / 京东 / 银行卡账单）与跨源校准联调**
    - **Blocked by**：T14
    - **交付行为**：扩展淘宝/京东（`ecommerce` 层，原地补全合并支付与亲属卡多 SKU 明细）及主流银行账单（`bank_statement` 层，自动校准 `promo_unsplit`、`bank_promo`、外币入账与 1:N 合并扣款）本地 CLI 解析器，配套跨源渐进补全与人工锁冲突脱敏合成回归测试。
19. **T16（更新 #18）：全量数据导出（JSON+CSV）、空间解散 GC 与 D1/R2 备份恢复演练模板**
    - **Blocked by**：M2, T12, T13
    - **交付行为**：交付 Web 设置页一键导出空间全量 JSON+CSV（覆盖全部 M1/M2/T12/T13 新表）、空间解散（`deleting` 写入屏障 + 排空所有 `pending`/`finalizing` 与 `file_gc_jobs` + 删 D1 前 `spaces/{space_id}/` 前缀列举复扫防 CopyObject 迟到写入 + §4.6 最新完整逆 FK 序清理与 `default_space_id` 回退个人空间）、脱敏的 D1 定期 SQL 备份 + R2 原件清单同步脚本、定时工作流模板及可执行的本地恢复演练脚本。
