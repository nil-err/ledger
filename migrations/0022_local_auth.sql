CREATE TABLE local_credentials (
  user_id TEXT PRIMARY KEY REFERENCES users(id),
  username TEXT NOT NULL UNIQUE,
  salt TEXT NOT NULL,
  password_hash TEXT NOT NULL,
  revision INTEGER NOT NULL DEFAULT 0,
  encrypted_seed TEXT,
  recovery_hash TEXT,
  pending_until INTEGER,
  pending_session TEXT,
  last_step INTEGER
) STRICT;

CREATE TABLE login_limits (
  bucket TEXT PRIMARY KEY,
  expires INTEGER NOT NULL,
  attempts INTEGER NOT NULL
) STRICT;
