-- 0006_unified_auth_sessions.sql
-- 零破坏安全架构收敛迁移：
-- 1. 扩展 web_sessions 支持 Web(7d/14d) + Mobile ldg_app_(30d/90d) 滑动会话、设备元数据与 10 分钟 Reauth 窗
-- 2. 新增 totp_recovery_codes 表支持多组一次性恢复码（完全向后兼容存量 local_credentials.recovery_hash）
-- 3. reconciliation_day_grants 补齐 token_prefix 对齐统一令牌卡片脱敏展示
-- 4. 新增 security_audit_logs 持久化安全操作审计表
-- 保护声明：仅 ALTER TABLE ... ADD COLUMN / CREATE TABLE / CREATE INDEX / 认证表回填 UPDATE，
-- 不执行任何 DROP / RENAME / 表重建，不触碰任何账本业务表（purchases/payments/incomes/transfers/refunds/
-- fixed_assets/consumables/import_batches 等）。

-- 1. 扩展 web_sessions（既有行全部零破坏落为 session_kind = 'web'）
ALTER TABLE web_sessions
  ADD COLUMN session_kind TEXT NOT NULL DEFAULT 'web'
    CHECK (session_kind IN ('web', 'mobile'));

ALTER TABLE web_sessions
  ADD COLUMN platform TEXT
    CHECK (platform IS NULL OR platform IN ('web', 'ios', 'macos'));

ALTER TABLE web_sessions
  ADD COLUMN device_label TEXT
    CHECK (device_label IS NULL OR length(device_label) <= 120);

ALTER TABLE web_sessions
  ADD COLUMN last_seen_at TEXT
    CHECK (last_seen_at IS NULL OR last_seen_at LIKE '%Z');

ALTER TABLE web_sessions
  ADD COLUMN absolute_expires_at TEXT
    CHECK (absolute_expires_at IS NULL OR absolute_expires_at LIKE '%Z');

ALTER TABLE web_sessions
  ADD COLUMN reauthed_at TEXT
    CHECK (reauthed_at IS NULL OR reauthed_at LIKE '%Z');

-- 存量 Web 会话回填 absolute_expires_at = expires_at，确保零踢出平滑过渡（滑动续期永不超过原到期时刻）
UPDATE web_sessions
   SET absolute_expires_at = expires_at,
       platform = COALESCE(platform, 'web')
 WHERE absolute_expires_at IS NULL;

CREATE INDEX idx_web_sessions_user_active
  ON web_sessions(user_id, session_kind, created_at DESC)
  WHERE revoked_at IS NULL;

-- 2. 多组一次性 TOTP 恢复码（与既有 local_credentials.recovery_hash 平滑并存）
CREATE TABLE IF NOT EXISTS totp_recovery_codes (
  id TEXT PRIMARY KEY,
  user_id TEXT NOT NULL REFERENCES users(id) ON DELETE RESTRICT,
  code_hash TEXT NOT NULL UNIQUE,
  used_at TEXT CHECK (used_at IS NULL OR used_at LIKE '%Z'),
  created_at TEXT NOT NULL CHECK (created_at LIKE '%Z')
) STRICT;

CREATE INDEX idx_totp_recovery_user_active
  ON totp_recovery_codes(user_id)
  WHERE used_at IS NULL;

-- 3. 单日对账令牌补齐非敏感展示前缀（存量行保留 NULL，展示为 ldg_day_***）
ALTER TABLE reconciliation_day_grants
  ADD COLUMN token_prefix TEXT
    CHECK (token_prefix IS NULL OR length(token_prefix) <= 32);

-- 4. 持久化安全审计日志（严禁记录明文密码、TOTP 码、恢复码、Cookie、Bearer 或其哈希）
CREATE TABLE IF NOT EXISTS security_audit_logs (
  id TEXT PRIMARY KEY,
  occurred_at TEXT NOT NULL CHECK (occurred_at LIKE '%Z'),
  actor_kind TEXT NOT NULL CHECK (actor_kind IN ('web', 'mobile', 'pat', 'mcp_oauth', 'anonymous')),
  actor_id TEXT,
  session_id TEXT,
  event TEXT NOT NULL,
  target_type TEXT,
  target_id TEXT,
  outcome TEXT NOT NULL CHECK (outcome IN ('ok', 'denied', 'invalid', 'locked', 'error')),
  error_code TEXT,
  user_agent TEXT
) STRICT;

CREATE INDEX idx_security_audit_occurred
  ON security_audit_logs(occurred_at DESC);

CREATE INDEX idx_security_audit_actor
  ON security_audit_logs(actor_id, occurred_at DESC)
  WHERE actor_id IS NOT NULL;
