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

CREATE INDEX idx_oauth_clients_reclaim ON oauth_clients(registration_type, last_used_at, created_at);
CREATE INDEX idx_oauth_auth_codes_client ON oauth_auth_codes(client_id);
CREATE INDEX idx_oauth_auth_codes_family ON oauth_auth_codes(issued_family_id) WHERE issued_family_id IS NOT NULL;
CREATE INDEX idx_oauth_refresh_families_client ON oauth_refresh_families(client_id);
CREATE INDEX idx_oauth_refresh_tokens_family ON oauth_refresh_tokens(family_id);
CREATE INDEX idx_oauth_refresh_tokens_client ON oauth_refresh_tokens(client_id);
