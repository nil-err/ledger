PRAGMA foreign_keys = ON;

-- [Migration: T9] 扩展 idempotency_records.scope 支持可重放报销打款流水（无外部表引用 idempotency_records，可安全重建保留历史数据）
CREATE TABLE idempotency_records_new (
  space_id TEXT NOT NULL REFERENCES spaces(id) ON DELETE RESTRICT,
  scope TEXT NOT NULL CHECK (scope IN (
    'record_purchase',
    'record_refund',
    'record_transfer',
    'record_reimbursement_payout',
    'log_consumable_event',
    'import_batch_draft'
  )),
  idempotency_key TEXT NOT NULL,
  actor_user_id TEXT NOT NULL REFERENCES users(id) ON DELETE RESTRICT,
  credential_namespace TEXT NOT NULL CHECK (credential_namespace IN ('web', 'mcp_oauth', 'pat')),
  request_hash TEXT NOT NULL,
  status TEXT NOT NULL DEFAULT 'completed' CHECK (status = 'completed'),
  resource_id TEXT NOT NULL,
  response_json TEXT NOT NULL,
  import_batch_id TEXT,
  created_at TEXT NOT NULL CHECK (created_at LIKE '%Z'),
  expires_at TEXT NOT NULL CHECK (expires_at LIKE '%Z'),
  PRIMARY KEY (space_id, scope, idempotency_key),
  FOREIGN KEY (space_id, import_batch_id) REFERENCES import_batches(space_id, id) ON DELETE RESTRICT
) STRICT;

INSERT INTO idempotency_records_new (
  space_id, scope, idempotency_key, actor_user_id, credential_namespace,
  request_hash, status, resource_id, response_json, import_batch_id, created_at, expires_at
)
SELECT
  space_id, scope, idempotency_key, actor_user_id, credential_namespace,
  request_hash, status, resource_id, response_json, import_batch_id, created_at, expires_at
FROM idempotency_records;

DROP TABLE idempotency_records;
ALTER TABLE idempotency_records_new RENAME TO idempotency_records;

CREATE INDEX idx_idempotency_batch ON idempotency_records(space_id, import_batch_id) WHERE import_batch_id IS NOT NULL;
CREATE INDEX idx_idempotency_expiry ON idempotency_records(expires_at);

-- [Migration: T9] 报销单、报销明细、可重放打款流水、超额调整与下期冲抵应用明细表
CREATE TABLE reimbursements (
  id TEXT PRIMARY KEY,
  space_id TEXT NOT NULL REFERENCES spaces(id) ON DELETE RESTRICT,
  claimant_user_id TEXT NOT NULL REFERENCES users(id) ON DELETE RESTRICT,
  title TEXT NOT NULL,
  status TEXT NOT NULL DEFAULT 'draft' CHECK (status IN ('draft', 'submitted', 'reimbursed', 'over_reimbursed', 'settled')),
  claim_excess_flagged INTEGER NOT NULL DEFAULT 0 CHECK (claim_excess_flagged IN (0, 1)),
  submitted_at TEXT CHECK (submitted_at IS NULL OR submitted_at LIKE '%Z'),
  reimbursed_at TEXT CHECK (reimbursed_at IS NULL OR reimbursed_at LIKE '%Z'),
  over_reimbursed_base_cents INTEGER NOT NULL DEFAULT 0 CHECK (over_reimbursed_base_cents >= 0 AND over_reimbursed_base_cents <= 9007199254740991),
  settled_at TEXT CHECK (settled_at IS NULL OR settled_at LIKE '%Z'),
  version INTEGER NOT NULL DEFAULT 1 CHECK (version >= 1),
  last_write_token TEXT NOT NULL DEFAULT '',
  note TEXT,
  created_at TEXT NOT NULL CHECK (created_at LIKE '%Z'),
  updated_at TEXT NOT NULL CHECK (updated_at LIKE '%Z'),
  UNIQUE (space_id, id)
) STRICT;

CREATE TABLE reimbursement_items (
  id TEXT PRIMARY KEY,
  space_id TEXT NOT NULL REFERENCES spaces(id) ON DELETE RESTRICT,
  reimbursement_id TEXT NOT NULL,
  order_item_id TEXT NOT NULL,
  claimed_base_cents INTEGER NOT NULL CHECK (claimed_base_cents > 0 AND claimed_base_cents <= 9007199254740991),
  -- 总已结报销额（含现金实收 + 下期冲抵信用额）
  reimbursed_base_cents INTEGER NOT NULL DEFAULT 0 CHECK (reimbursed_base_cents >= 0 AND reimbursed_base_cents <= claimed_base_cents),
  over_reimbursed_base_cents INTEGER NOT NULL DEFAULT 0 CHECK (over_reimbursed_base_cents >= 0 AND over_reimbursed_base_cents <= reimbursed_base_cents),
  created_at TEXT NOT NULL CHECK (created_at LIKE '%Z'),
  updated_at TEXT NOT NULL CHECK (updated_at LIKE '%Z'),
  UNIQUE (space_id, id),
  UNIQUE (space_id, reimbursement_id, order_item_id),
  FOREIGN KEY (space_id, reimbursement_id) REFERENCES reimbursements(space_id, id) ON DELETE RESTRICT,
  FOREIGN KEY (space_id, order_item_id) REFERENCES order_items(space_id, id) ON DELETE RESTRICT
) STRICT;

-- 可重放打款事件流水：支持部分/分次打款、区分现金实收与冲抵抵扣，并以 paid_at 作为 LIFO 排序依据
CREATE TABLE reimbursement_payouts (
  id TEXT PRIMARY KEY,
  space_id TEXT NOT NULL REFERENCES spaces(id) ON DELETE RESTRICT,
  reimbursement_id TEXT NOT NULL,
  order_item_id TEXT NOT NULL,
  cash_payout_base_cents INTEGER NOT NULL DEFAULT 0 CHECK (cash_payout_base_cents >= 0 AND cash_payout_base_cents <= 9007199254740991),
  offset_applied_base_cents INTEGER NOT NULL DEFAULT 0 CHECK (offset_applied_base_cents >= 0 AND offset_applied_base_cents <= 9007199254740991),
  total_settled_base_cents INTEGER NOT NULL CHECK (
    total_settled_base_cents > 0 AND
    total_settled_base_cents = cash_payout_base_cents + offset_applied_base_cents AND
    total_settled_base_cents <= 9007199254740991
  ),
  reimbursed_account_id TEXT,
  reimbursed_account_kind TEXT NOT NULL DEFAULT 'funding_account' CHECK (reimbursed_account_kind = 'funding_account'),
  paid_at TEXT NOT NULL CHECK (paid_at LIKE '%Z'),
  paid_on TEXT NOT NULL CHECK (paid_on GLOB '[0-9][0-9][0-9][0-9]-[0-9][0-9]-[0-9][0-9]'),
  note TEXT,
  created_by_user_id TEXT NOT NULL REFERENCES users(id) ON DELETE RESTRICT,
  created_at TEXT NOT NULL CHECK (created_at LIKE '%Z'),
  UNIQUE (space_id, id, reimbursement_id),
  FOREIGN KEY (space_id, reimbursement_id, order_item_id) REFERENCES reimbursement_items(space_id, reimbursement_id, order_item_id) ON DELETE RESTRICT,
  FOREIGN KEY (space_id, reimbursed_account_id, reimbursed_account_kind) REFERENCES accounts(space_id, id, account_kind) ON DELETE RESTRICT
) STRICT;

-- 复合外键直接绑定 reimbursement_items(space_id, reimbursement_id, order_item_id)，杜绝无关报销单挂冲抵
CREATE TABLE reimbursement_adjustments (
  id TEXT PRIMARY KEY,
  space_id TEXT NOT NULL REFERENCES spaces(id) ON DELETE RESTRICT,
  reimbursement_id TEXT NOT NULL,
  order_item_id TEXT NOT NULL,
  adjustment_type TEXT NOT NULL CHECK (adjustment_type IN ('cash_return', 'next_claim_offset')),
  status TEXT NOT NULL CHECK (status IN ('reserved', 'applied', 'cancelled')),
  amount_base_cents INTEGER NOT NULL CHECK (amount_base_cents > 0 AND amount_base_cents <= 9007199254740991),
  offset_target_reimbursement_id TEXT,
  settled_on TEXT NOT NULL CHECK (settled_on GLOB '[0-9][0-9][0-9][0-9]-[0-9][0-9]-[0-9][0-9]'),
  note TEXT,
  created_by_user_id TEXT NOT NULL REFERENCES users(id) ON DELETE RESTRICT,
  created_at TEXT NOT NULL CHECK (created_at LIKE '%Z'),
  CHECK (
    (adjustment_type = 'cash_return' AND status = 'applied' AND offset_target_reimbursement_id IS NULL) OR
    (adjustment_type = 'next_claim_offset' AND offset_target_reimbursement_id IS NOT NULL AND offset_target_reimbursement_id != reimbursement_id)
  ),
  UNIQUE (space_id, id, offset_target_reimbursement_id),
  FOREIGN KEY (space_id, reimbursement_id, order_item_id) REFERENCES reimbursement_items(space_id, reimbursement_id, order_item_id) ON DELETE RESTRICT,
  FOREIGN KEY (space_id, offset_target_reimbursement_id) REFERENCES reimbursements(space_id, id) ON DELETE RESTRICT
) STRICT;

-- 下期冲抵应用明细表：通过 target_reimbursement_id 双复合外键物理锁死来源冲抵的目标报销单与目标打款属于同一报销单
CREATE TABLE reimbursement_offset_applications (
  id TEXT PRIMARY KEY,
  space_id TEXT NOT NULL REFERENCES spaces(id) ON DELETE RESTRICT,
  adjustment_id TEXT NOT NULL,
  payout_id TEXT NOT NULL,
  target_reimbursement_id TEXT NOT NULL,
  applied_base_cents INTEGER NOT NULL CHECK (applied_base_cents > 0 AND applied_base_cents <= 9007199254740991),
  created_at TEXT NOT NULL CHECK (created_at LIKE '%Z'),
  UNIQUE (space_id, adjustment_id, payout_id),
  FOREIGN KEY (space_id, adjustment_id, target_reimbursement_id) REFERENCES reimbursement_adjustments(space_id, id, offset_target_reimbursement_id) ON DELETE RESTRICT,
  FOREIGN KEY (space_id, payout_id, target_reimbursement_id) REFERENCES reimbursement_payouts(space_id, id, reimbursement_id) ON DELETE RESTRICT
) STRICT;

CREATE INDEX idx_reimbursements_space_status ON reimbursements(space_id, status, claim_excess_flagged);
CREATE INDEX idx_reimb_items_order_item ON reimbursement_items(space_id, order_item_id);
CREATE INDEX idx_reimb_payouts_item_paid ON reimbursement_payouts(space_id, order_item_id, paid_at);
CREATE INDEX idx_reimb_payouts_reimb ON reimbursement_payouts(space_id, reimbursement_id, order_item_id);
CREATE INDEX idx_reimb_adj_reimb_item ON reimbursement_adjustments(space_id, reimbursement_id, order_item_id);
CREATE INDEX idx_reimb_adj_target ON reimbursement_adjustments(space_id, offset_target_reimbursement_id) WHERE offset_target_reimbursement_id IS NOT NULL;
CREATE INDEX idx_reimb_offset_app_payout ON reimbursement_offset_applications(space_id, payout_id);
