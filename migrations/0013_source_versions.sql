-- Version metadata is owned by the Source Record and rolls back with it.
ALTER TABLE source_records ADD COLUMN source_event_key TEXT;
ALTER TABLE source_records ADD COLUMN source_digest TEXT;
ALTER TABLE source_records ADD COLUMN source_updated_at TEXT;
ALTER TABLE source_records ADD COLUMN revision_json TEXT CHECK (revision_json IS NULL OR json_valid(revision_json));

-- M2 did not require a source account. Preserve original rows and allow old
-- collisions. The ingest path compares their saved input when no digest exists.
UPDATE source_records SET source_event_key = json_array(
  source_layer,
  COALESCE(trim(json_extract(planned_action_json, '$.data.source_account_id')),
           trim(json_extract(planned_action_json, '$.data.channel_account_id')), ''),
  COALESCE(json_extract(planned_action_json, '$.data.direction'), direction),
  COALESCE(CASE WHEN direction = 'refund' THEN trim(json_extract(planned_action_json, '$.data.external_refund_no'))
                WHEN source_layer = 'bank_statement' THEN bank_ref_no
                WHEN source_layer = 'ecommerce' THEN merchant_order_no END,
           external_trade_no, json_array(source_row_key))
);

CREATE UNIQUE INDEX idx_source_event_version
  ON source_records(space_id, source_platform, source_event_key, source_digest);
-- Two racing first observations with different contents must not both post.
CREATE UNIQUE INDEX idx_source_event_root
  ON source_records(space_id, source_platform, source_event_key)
  WHERE revision_json IS NULL AND source_digest IS NOT NULL;

-- Detect a reused transaction number across source accounts before the older
-- account-agnostic payment matcher can link it to a different account.
CREATE INDEX idx_source_event_accounts
  ON source_records(space_id, source_platform, json_remove(source_event_key, '$[1]'));
