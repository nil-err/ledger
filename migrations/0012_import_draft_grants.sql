-- One Web-approved upload per draft-only PAT. Keep the binding after rollback.
CREATE TABLE import_draft_grants (
  pat_id TEXT PRIMARY KEY REFERENCES personal_access_tokens(id) ON DELETE RESTRICT,
  space_id TEXT NOT NULL REFERENCES spaces(id) ON DELETE RESTRICT,
  request_hash TEXT NOT NULL CHECK (length(request_hash) = 43),
  batch_id TEXT UNIQUE,
  chunk_hashes_json TEXT,
  CHECK ((batch_id IS NULL AND chunk_hashes_json IS NULL) OR
         (batch_id IS NOT NULL AND chunk_hashes_json IS NOT NULL AND
          json_type(chunk_hashes_json) = 'array' AND json_array_length(chunk_hashes_json) > 0)),
  FOREIGN KEY (space_id, batch_id) REFERENCES import_batches(space_id, id) ON DELETE RESTRICT
) STRICT;
CREATE INDEX idx_import_draft_grants_space ON import_draft_grants(space_id);
