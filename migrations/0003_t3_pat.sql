PRAGMA foreign_keys = ON;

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

CREATE INDEX idx_pat_user ON personal_access_tokens(user_id, created_at);
