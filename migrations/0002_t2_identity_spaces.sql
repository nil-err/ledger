PRAGMA foreign_keys = ON;

CREATE TABLE users (
  id TEXT PRIMARY KEY,
  display_name TEXT NOT NULL,
  is_admin INTEGER NOT NULL DEFAULT 0 CHECK (is_admin IN (0, 1)),
  default_space_id TEXT,                                 -- 首启/注册同批回填已拥有的 Membership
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
  created_at TEXT NOT NULL CHECK (created_at LIKE '%Z'),
  CHECK (max_uses <= 9007199254740991),
  CHECK (space_id IS NOT NULL OR role = 'member')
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
  created_at TEXT NOT NULL CHECK (created_at LIKE '%Z'),
  CHECK ((provider = 'google') = (nonce_hash IS NOT NULL)),
  CHECK ((used_at IS NULL) = (used_attempt_id IS NULL)),
  CHECK (bootstrap = 0 OR invite_code_hash IS NULL)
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

CREATE INDEX idx_users_default_space ON users(default_space_id);
CREATE INDEX idx_user_identities_user ON user_identities(user_id);
CREATE INDEX idx_spaces_created_by ON spaces(created_by_user_id);
CREATE UNIQUE INDEX uq_personal_space_per_user ON spaces(created_by_user_id) WHERE kind = 'personal';
CREATE INDEX idx_space_members_user ON space_members(user_id, space_id);
CREATE INDEX idx_space_members_role ON space_members(space_id, role);
CREATE INDEX idx_invite_codes_space ON invite_codes(space_id, created_at);
CREATE INDEX idx_invite_codes_created_by ON invite_codes(created_by_user_id);
CREATE INDEX idx_invite_redemptions_user ON invite_code_redemptions(user_id);
CREATE INDEX idx_login_states_expires ON oauth_login_states(expires_at);
CREATE INDEX idx_web_sessions_user ON web_sessions(user_id);
CREATE INDEX idx_web_sessions_expires ON web_sessions(expires_at);
