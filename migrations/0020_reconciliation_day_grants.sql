-- A grant cannot survive leaving and rejoining the Space.
CREATE TABLE reconciliation_day_grants (
  id TEXT PRIMARY KEY,
  token_hash TEXT NOT NULL UNIQUE CHECK (length(token_hash) = 43),
  space_id TEXT NOT NULL,
  user_id TEXT NOT NULL,
  created_at TEXT NOT NULL,
  expires_at TEXT NOT NULL CHECK (expires_at > created_at),
  revoked_at TEXT,
  FOREIGN KEY (space_id, user_id) REFERENCES space_members(space_id, user_id) ON DELETE CASCADE
) STRICT;
CREATE INDEX idx_day_grants_member ON reconciliation_day_grants(space_id, user_id);
