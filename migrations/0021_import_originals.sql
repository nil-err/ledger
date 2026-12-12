-- Session and regular PAT uploads have no import_draft_grants row.
-- Keep their immutable manifest off the paginated batch list.
CREATE TABLE import_file_manifests (
  space_id TEXT NOT NULL,
  batch_id TEXT NOT NULL,
  chunk_hashes_json TEXT NOT NULL CHECK (
    json_type(chunk_hashes_json) = 'array' AND json_array_length(chunk_hashes_json) > 0
  ),
  PRIMARY KEY (space_id, batch_id),
  FOREIGN KEY (space_id, batch_id) REFERENCES import_batches(space_id, id) ON DELETE RESTRICT
) STRICT;
