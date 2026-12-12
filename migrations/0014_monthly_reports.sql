-- Only explicit confirmations append a report. Previous versions remain readable.
CREATE TABLE monthly_reports (
  space_id TEXT NOT NULL REFERENCES spaces(id) ON DELETE RESTRICT,
  month TEXT NOT NULL CHECK (month GLOB '[0-9][0-9][0-9][0-9]-[0-1][0-9]'),
  version INTEGER NOT NULL CHECK (version > 0),
  confirmed_by TEXT NOT NULL REFERENCES users(id) ON DELETE RESTRICT,
  confirmed_at TEXT NOT NULL,
  preview_hash TEXT NOT NULL CHECK (length(preview_hash) = 43),
  snapshot_json TEXT NOT NULL CHECK (json_valid(snapshot_json)),
  PRIMARY KEY (space_id, month, version),
  UNIQUE (space_id, month, preview_hash)
) STRICT;
