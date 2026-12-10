PRAGMA defer_foreign_keys = ON;

-- [Migration: M2 / 0011] 1. 重建 import_batches：上限扩至 50,000 行 + 分片预览与可续传 commit/rollback 状态机（Q11）
-- 入向外键：idempotency_records、transfers、payments、orders、order_items、refunds、incomes
CREATE TABLE _tmp_import_batches (
  id TEXT PRIMARY KEY,
  space_id TEXT NOT NULL,
  created_by_user_id TEXT NOT NULL,
  source_platform TEXT NOT NULL,
  filename TEXT NOT NULL,
  status TEXT NOT NULL,
  row_count INTEGER NOT NULL,
  needs_review_count INTEGER NOT NULL,
  version INTEGER NOT NULL,
  last_write_token TEXT NOT NULL,
  created_at TEXT NOT NULL,
  committed_at TEXT,
  rolled_back_at TEXT
) STRICT;

INSERT INTO _tmp_import_batches SELECT * FROM import_batches;
DROP TABLE import_batches;

CREATE TABLE import_batches (
  id TEXT PRIMARY KEY,
  space_id TEXT NOT NULL REFERENCES spaces(id) ON DELETE RESTRICT,
  created_by_user_id TEXT NOT NULL REFERENCES users(id) ON DELETE RESTRICT,
  source_platform TEXT NOT NULL CHECK (length(trim(source_platform)) > 0 AND length(source_platform) <= 64),
  source_layer TEXT NOT NULL DEFAULT 'payer_channel' CHECK (
    source_layer IN ('ecommerce', 'consumer_channel', 'payer_channel', 'bank_statement')
  ),
  filename TEXT NOT NULL,
  source_file_sha256 TEXT CHECK (
    source_file_sha256 IS NULL OR
    (length(source_file_sha256) = 64 AND source_file_sha256 NOT GLOB '*[^0-9a-f]*')
  ),
  summary_json TEXT NOT NULL DEFAULT '{}',
  status TEXT NOT NULL CHECK (status IN ('draft', 'committing', 'committed', 'rolling_back', 'rolled_back')),
  row_count INTEGER NOT NULL DEFAULT 0 CHECK (row_count >= 0 AND row_count <= 50000),
  chunk_count INTEGER NOT NULL DEFAULT 0 CHECK (chunk_count >= 0),
  needs_review_count INTEGER NOT NULL DEFAULT 0 CHECK (needs_review_count >= 0),
  ignored_count INTEGER NOT NULL DEFAULT 0 CHECK (ignored_count >= 0),
  conflict_count INTEGER NOT NULL DEFAULT 0 CHECK (conflict_count >= 0),
  enriched_count INTEGER NOT NULL DEFAULT 0 CHECK (enriched_count >= 0),
  processed_count INTEGER NOT NULL DEFAULT 0 CHECK (processed_count >= 0 AND processed_count <= row_count),
  version INTEGER NOT NULL DEFAULT 1 CHECK (version >= 1),
  last_write_token TEXT NOT NULL DEFAULT '',
  created_at TEXT NOT NULL CHECK (created_at LIKE '%Z'),
  committed_at TEXT CHECK (committed_at IS NULL OR committed_at LIKE '%Z'),
  rolled_back_at TEXT CHECK (rolled_back_at IS NULL OR rolled_back_at LIKE '%Z'),
  UNIQUE (space_id, id)
) STRICT;

INSERT INTO import_batches (
  id, space_id, created_by_user_id, source_platform, source_layer, filename,
  status, row_count, chunk_count, needs_review_count, ignored_count, conflict_count, enriched_count, processed_count,
  version, last_write_token, created_at, committed_at, rolled_back_at
)
SELECT
  id, space_id, created_by_user_id, source_platform, 'payer_channel', filename,
  status, row_count, 0, needs_review_count, 0, 0, 0,
  CASE WHEN status IN ('committed', 'rolled_back') THEN row_count ELSE 0 END,
  version, last_write_token, created_at, committed_at, rolled_back_at
FROM _tmp_import_batches;

DROP TABLE _tmp_import_batches;

CREATE INDEX idx_import_batches_space ON import_batches(space_id, status, created_at);

-- [Migration: M2 / 0011] 2. 新增多源原始账单行表 source_records（Q5, Q8, Q11）
CREATE TABLE source_records (
  id TEXT PRIMARY KEY,
  space_id TEXT NOT NULL REFERENCES spaces(id) ON DELETE RESTRICT,
  import_batch_id TEXT,
  source_platform TEXT NOT NULL CHECK (length(trim(source_platform)) > 0 AND length(source_platform) <= 64),
  source_layer TEXT NOT NULL CHECK (
    source_layer IN ('ecommerce', 'consumer_channel', 'payer_channel', 'bank_statement')
  ),
  source_row_key TEXT NOT NULL CHECK (length(trim(source_row_key)) > 0),
  external_trade_no TEXT,
  merchant_order_no TEXT,
  bank_ref_no TEXT,
  occurred_at TEXT CHECK (occurred_at IS NULL OR occurred_at LIKE '%Z'),
  occurred_on TEXT NOT NULL CHECK (occurred_on GLOB '[0-9][0-9][0-9][0-9]-[0-9][0-9]-[0-9][0-9]'),
  direction TEXT NOT NULL CHECK (direction IN ('expense', 'income', 'refund', 'transfer', 'neutral')),
  currency TEXT NOT NULL CHECK (length(currency) = 3),
  amount_cents INTEGER NOT NULL CHECK (amount_cents >= 0 AND amount_cents <= 9007199254740991),
  counterparty_name TEXT,
  raw_status TEXT,
  raw_payload_json TEXT NOT NULL,
  disposition TEXT NOT NULL DEFAULT 'pending' CHECK (
    disposition IN ('pending', 'linked', 'enriched', 'ignored', 'conflict')
  ),
  disposition_reason TEXT,
  planned_action_json TEXT,                              -- 草稿态暂存对已有提交记录的补全/校准/回挂计划，commit 时原子应用
  version INTEGER NOT NULL DEFAULT 1 CHECK (version >= 1),
  last_write_token TEXT NOT NULL DEFAULT '',
  created_at TEXT NOT NULL CHECK (created_at LIKE '%Z'),
  updated_at TEXT NOT NULL CHECK (updated_at LIKE '%Z'),
  UNIQUE (space_id, id),
  UNIQUE (space_id, source_platform, source_row_key),
  FOREIGN KEY (space_id, import_batch_id) REFERENCES import_batches(space_id, id) ON DELETE RESTRICT
) STRICT;

CREATE INDEX idx_source_records_batch ON source_records(space_id, import_batch_id, disposition) WHERE import_batch_id IS NOT NULL;
CREATE INDEX idx_source_records_disposition ON source_records(space_id, disposition, occurred_on);
CREATE INDEX idx_source_records_trade_no ON source_records(space_id, external_trade_no) WHERE external_trade_no IS NOT NULL;
CREATE INDEX idx_source_records_merchant_no ON source_records(space_id, merchant_order_no) WHERE merchant_order_no IS NOT NULL;
CREATE INDEX idx_source_records_bank_ref ON source_records(space_id, bank_ref_no) WHERE bank_ref_no IS NOT NULL;
CREATE INDEX idx_source_records_match_window ON source_records(space_id, occurred_on, amount_cents, direction);

-- [Migration: M2 / 0011] 3. 新增多源原始行 N:M 目标关联表 source_record_links（Q5, Q8，与 file_links 同构）
CREATE TABLE source_record_links (
  id TEXT PRIMARY KEY,
  space_id TEXT NOT NULL REFERENCES spaces(id) ON DELETE RESTRICT,
  source_record_id TEXT NOT NULL,
  link_role TEXT NOT NULL CHECK (
    link_role IN ('primary', 'enrichment', 'settlement_calibration', 'conflict_target')
  ),
  payment_id TEXT,
  order_id TEXT,
  order_item_id TEXT,
  refund_id TEXT,
  transfer_id TEXT,
  income_id TEXT,
  created_at TEXT NOT NULL CHECK (created_at LIKE '%Z'),
  CHECK (
    (payment_id IS NOT NULL) +
    (order_id IS NOT NULL) +
    (order_item_id IS NOT NULL) +
    (refund_id IS NOT NULL) +
    (transfer_id IS NOT NULL) +
    (income_id IS NOT NULL) = 1
  ),
  UNIQUE (space_id, id),
  FOREIGN KEY (space_id, source_record_id) REFERENCES source_records(space_id, id) ON DELETE RESTRICT,
  FOREIGN KEY (space_id, payment_id) REFERENCES payments(space_id, id) ON DELETE RESTRICT,
  FOREIGN KEY (space_id, order_id) REFERENCES orders(space_id, id) ON DELETE RESTRICT,
  FOREIGN KEY (space_id, order_item_id) REFERENCES order_items(space_id, id) ON DELETE RESTRICT,
  FOREIGN KEY (space_id, refund_id) REFERENCES refunds(space_id, id) ON DELETE RESTRICT,
  FOREIGN KEY (space_id, transfer_id) REFERENCES transfers(space_id, id) ON DELETE RESTRICT,
  FOREIGN KEY (space_id, income_id) REFERENCES incomes(space_id, id) ON DELETE RESTRICT
) STRICT;

CREATE UNIQUE INDEX uq_src_links_payment ON source_record_links(space_id, source_record_id, payment_id) WHERE payment_id IS NOT NULL;
CREATE UNIQUE INDEX uq_src_links_order ON source_record_links(space_id, source_record_id, order_id) WHERE order_id IS NOT NULL;
CREATE UNIQUE INDEX uq_src_links_order_item ON source_record_links(space_id, source_record_id, order_item_id) WHERE order_item_id IS NOT NULL;
CREATE UNIQUE INDEX uq_src_links_refund ON source_record_links(space_id, source_record_id, refund_id) WHERE refund_id IS NOT NULL;
CREATE UNIQUE INDEX uq_src_links_transfer ON source_record_links(space_id, source_record_id, transfer_id) WHERE transfer_id IS NOT NULL;
CREATE UNIQUE INDEX uq_src_links_income ON source_record_links(space_id, source_record_id, income_id) WHERE income_id IS NOT NULL;

CREATE INDEX idx_src_links_source ON source_record_links(space_id, source_record_id);
CREATE INDEX idx_src_links_payment ON source_record_links(space_id, payment_id) WHERE payment_id IS NOT NULL;
CREATE INDEX idx_src_links_order ON source_record_links(space_id, order_id) WHERE order_id IS NOT NULL;
CREATE INDEX idx_src_links_order_item ON source_record_links(space_id, order_item_id) WHERE order_item_id IS NOT NULL;
CREATE INDEX idx_src_links_refund ON source_record_links(space_id, refund_id) WHERE refund_id IS NOT NULL;
CREATE INDEX idx_src_links_transfer ON source_record_links(space_id, transfer_id) WHERE transfer_id IS NOT NULL;
CREATE INDEX idx_src_links_income ON source_record_links(space_id, income_id) WHERE income_id IS NOT NULL;
