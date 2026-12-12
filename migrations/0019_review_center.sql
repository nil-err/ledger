-- Web review decisions are historical snapshots, independent of later dictionary edits.
CREATE TABLE review_decisions (
  id INTEGER PRIMARY KEY,
  space_id TEXT NOT NULL REFERENCES spaces(id) ON DELETE CASCADE,
  user_id TEXT NOT NULL REFERENCES users(id) ON DELETE RESTRICT,
  action TEXT NOT NULL CHECK (action IN ('fund','correct','remember','forget','link','unlink','reject','orphan','reopen')),
  target_id TEXT NOT NULL,
  details TEXT NOT NULL CHECK (json_valid(details)),
  created_at TEXT NOT NULL
) STRICT;
CREATE INDEX idx_review_decisions_actor ON review_decisions(space_id,user_id,id DESC);

CREATE TABLE review_account_rules (
  id TEXT PRIMARY KEY,
  space_id TEXT NOT NULL REFERENCES spaces(id) ON DELETE CASCADE,
  user_id TEXT NOT NULL REFERENCES users(id) ON DELETE CASCADE,
  channel_id TEXT NOT NULL,
  channel_kind TEXT NOT NULL DEFAULT 'payment_channel' CHECK (channel_kind='payment_channel'),
  currency TEXT NOT NULL,
  account_id TEXT NOT NULL,
  account_kind TEXT NOT NULL DEFAULT 'funding_account' CHECK (account_kind='funding_account'),
  UNIQUE(space_id,user_id,channel_id,currency),
  FOREIGN KEY(space_id,channel_id,channel_kind) REFERENCES accounts(space_id,id,account_kind) ON DELETE CASCADE,
  FOREIGN KEY(space_id,account_id,account_kind) REFERENCES accounts(space_id,id,account_kind) ON DELETE CASCADE
) STRICT;
