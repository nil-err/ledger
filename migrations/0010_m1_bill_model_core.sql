PRAGMA defer_foreign_keys = ON;

-- [Migration: M1 / 0010] 1. 重建 accounts：funding_subtype 扩展 'investment'（Q6）
-- 入向外键：transfers(from/to)、payments(channel/funding)、reimbursement_payouts(reimbursed_account)
CREATE TABLE _tmp_accounts (
  id TEXT PRIMARY KEY,
  space_id TEXT NOT NULL,
  name TEXT NOT NULL,
  account_kind TEXT NOT NULL,
  funding_subtype TEXT,
  currency TEXT NOT NULL,
  billing_day INTEGER,
  due_day INTEGER,
  balance_snapshot_cents INTEGER,
  balance_snapshot_at TEXT,
  is_archived INTEGER NOT NULL,
  created_at TEXT NOT NULL,
  updated_at TEXT NOT NULL
) STRICT;

INSERT INTO _tmp_accounts
SELECT id, space_id, name, account_kind, funding_subtype, currency, billing_day, due_day,
       balance_snapshot_cents, balance_snapshot_at, is_archived, created_at, updated_at
FROM accounts;

DROP TABLE accounts;

CREATE TABLE accounts (
  id TEXT PRIMARY KEY,
  space_id TEXT NOT NULL REFERENCES spaces(id) ON DELETE RESTRICT,
  name TEXT NOT NULL,
  account_kind TEXT NOT NULL CHECK (account_kind IN ('payment_channel', 'funding_account')),
  funding_subtype TEXT,
  currency TEXT NOT NULL DEFAULT 'CNY' CHECK (length(currency) = 3),
  billing_day INTEGER CHECK (billing_day IS NULL OR (billing_day BETWEEN 1 AND 31)),
  due_day INTEGER CHECK (due_day IS NULL OR (due_day BETWEEN 1 AND 31)),
  balance_snapshot_cents INTEGER CHECK (
    balance_snapshot_cents IS NULL OR
    (balance_snapshot_cents BETWEEN -9007199254740991 AND 9007199254740991)
  ),
  balance_snapshot_at TEXT CHECK (balance_snapshot_at IS NULL OR balance_snapshot_at LIKE '%Z'),
  is_archived INTEGER NOT NULL DEFAULT 0 CHECK (is_archived IN (0, 1)),
  created_at TEXT NOT NULL CHECK (created_at LIKE '%Z'),
  updated_at TEXT NOT NULL CHECK (updated_at LIKE '%Z'),
  CHECK (
    (account_kind = 'payment_channel'
      AND funding_subtype IS NULL
      AND billing_day IS NULL
      AND due_day IS NULL
      AND balance_snapshot_cents IS NULL
      AND balance_snapshot_at IS NULL) OR
    (account_kind = 'funding_account'
      AND funding_subtype IS NOT NULL
      AND funding_subtype IN ('debit_card', 'credit_card', 'cash', 'stored_value', 'investment', 'other')
      AND (funding_subtype = 'credit_card' OR (billing_day IS NULL AND due_day IS NULL)))
  ),
  CHECK ((balance_snapshot_cents IS NULL) = (balance_snapshot_at IS NULL)),
  UNIQUE (space_id, id, account_kind),
  UNIQUE (space_id, account_kind, name)
) STRICT;

INSERT INTO accounts
SELECT id, space_id, name, account_kind, funding_subtype, currency, billing_day, due_day,
       balance_snapshot_cents, balance_snapshot_at, is_archived, created_at, updated_at
FROM _tmp_accounts;

DROP TABLE _tmp_accounts;

CREATE INDEX idx_accounts_space_kind ON accounts(space_id, account_kind, is_archived, name);

-- [Migration: M1 / 0010] 2. 重建 categories：增加 direction ('expense'/'income') 与同向自引用复合外键（Q1）
-- 入向外键：categories 自引用、order_items(category_id)
CREATE TABLE _tmp_categories (
  id TEXT PRIMARY KEY,
  space_id TEXT NOT NULL,
  level INTEGER NOT NULL,
  parent_id TEXT,
  parent_level INTEGER NOT NULL,
  name TEXT NOT NULL,
  sort_order INTEGER NOT NULL,
  is_archived INTEGER NOT NULL,
  created_at TEXT NOT NULL,
  updated_at TEXT NOT NULL
) STRICT;

INSERT INTO _tmp_categories
SELECT id, space_id, level, parent_id, parent_level, name, sort_order, is_archived, created_at, updated_at
FROM categories;

DROP TABLE categories;

CREATE TABLE categories (
  id TEXT PRIMARY KEY,
  space_id TEXT NOT NULL REFERENCES spaces(id) ON DELETE RESTRICT,
  direction TEXT NOT NULL DEFAULT 'expense' CHECK (direction IN ('expense', 'income')),
  level INTEGER NOT NULL CHECK (level IN (1, 2)),
  parent_id TEXT,
  parent_level INTEGER NOT NULL DEFAULT 1 CHECK (parent_level = 1),
  name TEXT NOT NULL,
  sort_order INTEGER NOT NULL DEFAULT 0,
  is_archived INTEGER NOT NULL DEFAULT 0 CHECK (is_archived IN (0, 1)),
  created_at TEXT NOT NULL CHECK (created_at LIKE '%Z'),
  updated_at TEXT NOT NULL CHECK (updated_at LIKE '%Z'),
  CHECK (
    (level = 1 AND parent_id IS NULL) OR
    (level = 2 AND parent_id IS NOT NULL AND parent_id != id)
  ),
  UNIQUE (space_id, id),
  UNIQUE (space_id, id, level),
  UNIQUE (space_id, id, direction),
  UNIQUE (space_id, id, level, direction),
  FOREIGN KEY (space_id, parent_id, parent_level, direction)
    REFERENCES categories(space_id, id, level, direction) ON DELETE RESTRICT
) STRICT;

INSERT INTO categories (
  id, space_id, direction, level, parent_id, parent_level, name, sort_order, is_archived, created_at, updated_at
)
SELECT id, space_id, 'expense', level, parent_id, parent_level, name, sort_order, is_archived, created_at, updated_at
FROM _tmp_categories
ORDER BY level ASC, id ASC;

DROP TABLE _tmp_categories;

-- 同空间内允许支出树与收入树各自存在同名分类（如"其他"/"红包"）
CREATE UNIQUE INDEX uq_categories_space_dir_parent_name
  ON categories(space_id, direction, COALESCE(parent_id, ''), name);
CREATE INDEX idx_categories_parent ON categories(space_id, parent_id);
CREATE INDEX idx_categories_space_dir ON categories(space_id, direction, is_archived, sort_order);

-- [Migration: M1 / 0010] 3. 重建 transfers：扩展 investment_purchase / investment_redeem（Q6，零入向外键）
CREATE TABLE _tmp_transfers (
  id TEXT PRIMARY KEY,
  space_id TEXT NOT NULL,
  from_account_id TEXT NOT NULL,
  to_account_id TEXT NOT NULL,
  funding_account_kind TEXT NOT NULL,
  transfer_type TEXT NOT NULL,
  currency TEXT NOT NULL,
  amount_cents INTEGER NOT NULL,
  base_amount_cents INTEGER NOT NULL,
  fx_rate_num INTEGER,
  fx_rate_den INTEGER,
  fx_source TEXT,
  transferred_on TEXT NOT NULL,
  idempotency_key TEXT NOT NULL,
  import_batch_id TEXT,
  version INTEGER NOT NULL,
  manually_edited_at TEXT,
  note TEXT,
  created_by_user_id TEXT NOT NULL,
  created_at TEXT NOT NULL,
  updated_at TEXT NOT NULL
) STRICT;

INSERT INTO _tmp_transfers SELECT * FROM transfers;
DROP TABLE transfers;

CREATE TABLE transfers (
  id TEXT PRIMARY KEY,
  space_id TEXT NOT NULL REFERENCES spaces(id) ON DELETE RESTRICT,
  from_account_id TEXT NOT NULL,
  to_account_id TEXT NOT NULL,
  funding_account_kind TEXT NOT NULL DEFAULT 'funding_account' CHECK (funding_account_kind = 'funding_account'),
  transfer_type TEXT NOT NULL CHECK (
    transfer_type IN ('bank_transfer', 'credit_repayment', 'top_up', 'withdrawal', 'investment_purchase', 'investment_redeem', 'other')
  ),
  currency TEXT NOT NULL CHECK (length(currency) = 3),
  amount_cents INTEGER NOT NULL CHECK (amount_cents > 0 AND amount_cents <= 9007199254740991),
  base_amount_cents INTEGER NOT NULL CHECK (base_amount_cents > 0 AND base_amount_cents <= 9007199254740991),
  fx_rate_num INTEGER CHECK (fx_rate_num IS NULL OR (fx_rate_num BETWEEN 1 AND 9007199254740991)),
  fx_rate_den INTEGER CHECK (fx_rate_den IS NULL OR (fx_rate_den BETWEEN 1 AND 9007199254740991)),
  fx_source TEXT CHECK (fx_source IS NULL OR fx_source IN ('same_currency', 'actual_settlement', 'manual_ratio')),
  transferred_on TEXT NOT NULL CHECK (transferred_on GLOB '[0-9][0-9][0-9][0-9]-[0-9][0-9]-[0-9][0-9]'),
  idempotency_key TEXT NOT NULL,
  import_batch_id TEXT,
  version INTEGER NOT NULL DEFAULT 1 CHECK (version >= 1),
  manually_edited_at TEXT CHECK (manually_edited_at IS NULL OR manually_edited_at LIKE '%Z'),
  note TEXT,
  created_by_user_id TEXT NOT NULL REFERENCES users(id) ON DELETE RESTRICT,
  created_at TEXT NOT NULL CHECK (created_at LIKE '%Z'),
  updated_at TEXT NOT NULL CHECK (updated_at LIKE '%Z'),
  CHECK (from_account_id != to_account_id),
  CHECK ((fx_rate_num IS NULL) = (fx_rate_den IS NULL)),
  UNIQUE (space_id, id),
  UNIQUE (space_id, idempotency_key),
  FOREIGN KEY (space_id, from_account_id, funding_account_kind) REFERENCES accounts(space_id, id, account_kind) ON DELETE RESTRICT,
  FOREIGN KEY (space_id, to_account_id, funding_account_kind) REFERENCES accounts(space_id, id, account_kind) ON DELETE RESTRICT,
  FOREIGN KEY (space_id, import_batch_id) REFERENCES import_batches(space_id, id) ON DELETE RESTRICT
) STRICT;

INSERT INTO transfers SELECT * FROM _tmp_transfers;
DROP TABLE _tmp_transfers;

CREATE INDEX idx_transfers_space_on ON transfers(space_id, transferred_on);
CREATE INDEX idx_transfers_from_acct ON transfers(space_id, from_account_id);
CREATE INDEX idx_transfers_to_acct ON transfers(space_id, to_account_id);
CREATE INDEX idx_transfers_batch ON transfers(space_id, import_batch_id) WHERE import_batch_id IS NOT NULL;

-- [Migration: M1 / 0010] 4. 重建 idempotency_records：扩展 record_income、link_unmatched_refund 与 import_batch_chunk（零入向外键）
CREATE TABLE _tmp_idempotency_records (
  space_id TEXT NOT NULL,
  scope TEXT NOT NULL,
  idempotency_key TEXT NOT NULL,
  actor_user_id TEXT NOT NULL,
  credential_namespace TEXT NOT NULL,
  request_hash TEXT NOT NULL,
  status TEXT NOT NULL,
  resource_id TEXT NOT NULL,
  response_json TEXT NOT NULL,
  import_batch_id TEXT,
  created_at TEXT NOT NULL,
  expires_at TEXT NOT NULL
) STRICT;

INSERT INTO _tmp_idempotency_records SELECT * FROM idempotency_records;
DROP TABLE idempotency_records;

CREATE TABLE idempotency_records (
  space_id TEXT NOT NULL REFERENCES spaces(id) ON DELETE RESTRICT,
  scope TEXT NOT NULL CHECK (scope IN (
    'record_purchase',
    'record_refund',
    'record_transfer',
    'record_income',
    'link_unmatched_refund',
    'record_reimbursement_payout',
    'log_consumable_event',
    'import_batch_draft',
    'import_batch_chunk'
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

INSERT INTO idempotency_records SELECT * FROM _tmp_idempotency_records;
DROP TABLE _tmp_idempotency_records;

CREATE INDEX idx_idempotency_batch ON idempotency_records(space_id, import_batch_id) WHERE import_batch_id IS NOT NULL;
CREATE INDEX idx_idempotency_expiry ON idempotency_records(expires_at);

-- [Migration: M1 / 0010] 5. 新增空间级消费人/受益人字典 beneficiaries（Q9）
CREATE TABLE beneficiaries (
  id TEXT PRIMARY KEY,
  space_id TEXT NOT NULL REFERENCES spaces(id) ON DELETE RESTRICT,
  name TEXT NOT NULL CHECK (length(trim(name)) > 0),
  linked_user_id TEXT REFERENCES users(id) ON DELETE RESTRICT,
  default_category_id TEXT,
  default_category_direction TEXT NOT NULL DEFAULT 'expense' CHECK (default_category_direction = 'expense'),
  is_archived INTEGER NOT NULL DEFAULT 0 CHECK (is_archived IN (0, 1)),
  created_at TEXT NOT NULL CHECK (created_at LIKE '%Z'),
  updated_at TEXT NOT NULL CHECK (updated_at LIKE '%Z'),
  UNIQUE (space_id, id),
  UNIQUE (space_id, name),
  FOREIGN KEY (space_id, default_category_id, default_category_direction)
    REFERENCES categories(space_id, id, direction) ON DELETE RESTRICT
) STRICT;

CREATE UNIQUE INDEX uq_beneficiaries_space_user
  ON beneficiaries(space_id, linked_user_id)
  WHERE linked_user_id IS NOT NULL;
CREATE INDEX idx_beneficiaries_space ON beneficiaries(space_id, is_archived, name);

-- [Migration: M1 / 0010] 6. 重建 payments：funding_account_id 可空 + 亲属卡/明细完备度/立减未拆标记（Q2, Q4, Q7, Q9）
-- 入向外键：orders(payment_id)、file_links(payment_id)、upload_tickets(payment_id)
CREATE TABLE _tmp_payments (
  id TEXT PRIMARY KEY,
  space_id TEXT NOT NULL,
  channel_account_id TEXT,
  channel_account_kind TEXT NOT NULL,
  funding_account_id TEXT NOT NULL,
  funding_account_kind TEXT NOT NULL,
  payer_user_id TEXT,
  external_payment_no TEXT,
  idempotency_key TEXT NOT NULL,
  currency TEXT NOT NULL,
  amount_cents INTEGER NOT NULL,
  base_amount_cents INTEGER NOT NULL,
  fx_rate_num INTEGER,
  fx_rate_den INTEGER,
  fx_source TEXT NOT NULL,
  platform_discount_cents INTEGER NOT NULL,
  platform_fee_cents INTEGER NOT NULL,
  paid_at TEXT NOT NULL,
  paid_on TEXT NOT NULL,
  reconcile_status TEXT NOT NULL,
  reconcile_note TEXT,
  import_batch_id TEXT,
  version INTEGER NOT NULL,
  last_write_token TEXT NOT NULL,
  manually_edited_at TEXT,
  created_by_user_id TEXT NOT NULL,
  created_at TEXT NOT NULL,
  updated_at TEXT NOT NULL
) STRICT;

INSERT INTO _tmp_payments SELECT * FROM payments;
DROP TABLE payments;

CREATE TABLE payments (
  id TEXT PRIMARY KEY,
  space_id TEXT NOT NULL REFERENCES spaces(id) ON DELETE RESTRICT,
  channel_account_id TEXT,
  channel_account_kind TEXT NOT NULL DEFAULT 'payment_channel' CHECK (channel_account_kind = 'payment_channel'),
  -- 单主腿冗余缓存：恰有 1 条 funding_account 腿时非空；0 条（零自费或待补资金账户）或 >=2 条（混合支付）时置 NULL
  funding_account_id TEXT,
  funding_account_kind TEXT NOT NULL DEFAULT 'funding_account' CHECK (funding_account_kind = 'funding_account'),
  payer_user_id TEXT REFERENCES users(id) ON DELETE RESTRICT,
  settlement_role TEXT NOT NULL DEFAULT 'self' CHECK (settlement_role IN ('self', 'family_card', 'proxy_pay')),
  beneficiary_id TEXT,
  detail_status TEXT NOT NULL DEFAULT 'detailed' CHECK (detail_status IN ('detailed', 'summary_only')),
  promo_unsplit INTEGER NOT NULL DEFAULT 0 CHECK (promo_unsplit IN (0, 1)),
  external_payment_no TEXT,
  idempotency_key TEXT NOT NULL,
  currency TEXT NOT NULL CHECK (length(currency) = 3),
  amount_cents INTEGER NOT NULL CHECK (amount_cents >= 0 AND amount_cents <= 9007199254740991),
  base_amount_cents INTEGER NOT NULL CHECK (base_amount_cents >= 0 AND base_amount_cents <= 9007199254740991),
  fx_rate_num INTEGER CHECK (fx_rate_num IS NULL OR (fx_rate_num BETWEEN 1 AND 9007199254740991)),
  fx_rate_den INTEGER CHECK (fx_rate_den IS NULL OR (fx_rate_den BETWEEN 1 AND 9007199254740991)),
  fx_source TEXT NOT NULL CHECK (fx_source IN ('same_currency', 'actual_settlement', 'manual_ratio')),
  platform_discount_cents INTEGER NOT NULL DEFAULT 0 CHECK (platform_discount_cents >= 0 AND platform_discount_cents <= 9007199254740991),
  platform_fee_cents INTEGER NOT NULL DEFAULT 0 CHECK (platform_fee_cents >= 0 AND platform_fee_cents <= 9007199254740991),
  paid_at TEXT NOT NULL CHECK (paid_at LIKE '%Z'),
  paid_on TEXT NOT NULL CHECK (paid_on GLOB '[0-9][0-9][0-9][0-9]-[0-9][0-9]-[0-9][0-9]'),
  reconcile_status TEXT NOT NULL DEFAULT 'reconciled' CHECK (reconcile_status IN ('reconciled', 'needs_review', 'draft_import')),
  reconcile_note TEXT,
  import_batch_id TEXT,
  version INTEGER NOT NULL DEFAULT 1 CHECK (version >= 1),
  last_write_token TEXT NOT NULL DEFAULT '',
  manually_edited_at TEXT CHECK (manually_edited_at IS NULL OR manually_edited_at LIKE '%Z'),
  created_by_user_id TEXT NOT NULL REFERENCES users(id) ON DELETE RESTRICT,
  created_at TEXT NOT NULL CHECK (created_at LIKE '%Z'),
  updated_at TEXT NOT NULL CHECK (updated_at LIKE '%Z'),
  CHECK ((fx_rate_num IS NULL) = (fx_rate_den IS NULL)),
  UNIQUE (space_id, id),
  UNIQUE (space_id, idempotency_key),
  FOREIGN KEY (space_id, channel_account_id, channel_account_kind) REFERENCES accounts(space_id, id, account_kind) ON DELETE RESTRICT,
  FOREIGN KEY (space_id, funding_account_id, funding_account_kind) REFERENCES accounts(space_id, id, account_kind) ON DELETE RESTRICT,
  FOREIGN KEY (space_id, beneficiary_id) REFERENCES beneficiaries(space_id, id) ON DELETE RESTRICT,
  FOREIGN KEY (space_id, import_batch_id) REFERENCES import_batches(space_id, id) ON DELETE RESTRICT
) STRICT;

INSERT INTO payments (
  id, space_id, channel_account_id, channel_account_kind, funding_account_id, funding_account_kind,
  payer_user_id, settlement_role, beneficiary_id, detail_status, promo_unsplit,
  external_payment_no, idempotency_key, currency, amount_cents, base_amount_cents,
  fx_rate_num, fx_rate_den, fx_source, platform_discount_cents, platform_fee_cents,
  paid_at, paid_on, reconcile_status, reconcile_note, import_batch_id,
  version, last_write_token, manually_edited_at, created_by_user_id, created_at, updated_at
)
SELECT
  id, space_id, channel_account_id, channel_account_kind,
  CASE WHEN amount_cents > 0 THEN funding_account_id ELSE NULL END,
  funding_account_kind,
  payer_user_id, 'self', NULL, 'detailed', 0,
  external_payment_no, idempotency_key, currency, amount_cents, base_amount_cents,
  fx_rate_num, fx_rate_den, fx_source, platform_discount_cents, platform_fee_cents,
  paid_at, paid_on, reconcile_status, reconcile_note, import_batch_id,
  version, last_write_token, manually_edited_at, created_by_user_id, created_at, updated_at
FROM _tmp_payments;

DROP TABLE _tmp_payments;

CREATE UNIQUE INDEX uq_payments_external_no
  ON payments(space_id, COALESCE(channel_account_id, ''), external_payment_no)
  WHERE external_payment_no IS NOT NULL;
CREATE INDEX idx_payments_space_on ON payments(space_id, paid_on);
CREATE INDEX idx_payments_reconcile ON payments(space_id, reconcile_status);
CREATE INDEX idx_payments_channel ON payments(space_id, channel_account_id) WHERE channel_account_id IS NOT NULL;
CREATE INDEX idx_payments_funding ON payments(space_id, funding_account_id) WHERE funding_account_id IS NOT NULL;
CREATE INDEX idx_payments_batch ON payments(space_id, import_batch_id) WHERE import_batch_id IS NOT NULL;
CREATE INDEX idx_payments_payer ON payments(payer_user_id) WHERE payer_user_id IS NOT NULL;
CREATE INDEX idx_payments_creator ON payments(created_by_user_id);
CREATE INDEX idx_payments_beneficiary ON payments(space_id, beneficiary_id) WHERE beneficiary_id IS NOT NULL;
CREATE INDEX idx_payments_role_detail ON payments(space_id, settlement_role, detail_status, paid_on);

-- [Migration: M1 / 0010] 7. 新增多资金源与非自费优惠构成子表 payment_legs（Q4, Q7）并回填历史主腿/渠道优惠腿
CREATE TABLE payment_legs (
  id TEXT PRIMARY KEY,
  space_id TEXT NOT NULL REFERENCES spaces(id) ON DELETE RESTRICT,
  payment_id TEXT NOT NULL,
  leg_type TEXT NOT NULL CHECK (
    leg_type IN ('funding_account', 'channel_promo', 'bank_promo', 'prepaid_benefit', 'third_party_covered')
  ),
  funding_account_id TEXT,
  funding_account_kind TEXT NOT NULL DEFAULT 'funding_account' CHECK (funding_account_kind = 'funding_account'),
  amount_cents INTEGER NOT NULL CHECK (amount_cents > 0 AND amount_cents <= 9007199254740991),
  base_amount_cents INTEGER CHECK (
    base_amount_cents IS NULL OR (base_amount_cents >= 0 AND base_amount_cents <= 9007199254740991)
  ),
  label TEXT,
  sort_order INTEGER NOT NULL DEFAULT 0,
  created_at TEXT NOT NULL CHECK (created_at LIKE '%Z'),
  updated_at TEXT NOT NULL CHECK (updated_at LIKE '%Z'),
  CHECK (
    (leg_type = 'funding_account' AND funding_account_id IS NOT NULL AND base_amount_cents IS NOT NULL) OR
    (leg_type != 'funding_account' AND funding_account_id IS NULL)
  ),
  UNIQUE (space_id, id),
  FOREIGN KEY (space_id, payment_id) REFERENCES payments(space_id, id) ON DELETE RESTRICT,
  FOREIGN KEY (space_id, funding_account_id, funding_account_kind) REFERENCES accounts(space_id, id, account_kind) ON DELETE RESTRICT
) STRICT;

-- 同一支付下同一资金账户至多存在一条 funding_account 腿；非资金腿允许叠加多条优惠/权益
CREATE UNIQUE INDEX uq_payment_legs_funding_acct
  ON payment_legs(space_id, payment_id, funding_account_id)
  WHERE leg_type = 'funding_account' AND funding_account_id IS NOT NULL;
CREATE INDEX idx_payment_legs_payment ON payment_legs(space_id, payment_id, sort_order);
CREATE INDEX idx_payment_legs_funding ON payment_legs(space_id, funding_account_id) WHERE funding_account_id IS NOT NULL;

INSERT INTO payment_legs (
  id, space_id, payment_id, leg_type, funding_account_id, funding_account_kind,
  amount_cents, base_amount_cents, label, sort_order, created_at, updated_at
)
SELECT
  'mig0010_fund_' || p.id, p.space_id, p.id, 'funding_account', p.funding_account_id, 'funding_account',
  p.amount_cents, p.base_amount_cents, NULL, 0, p.created_at, p.updated_at
FROM payments p
WHERE p.funding_account_id IS NOT NULL AND p.amount_cents > 0;

INSERT INTO payment_legs (
  id, space_id, payment_id, leg_type, funding_account_id, funding_account_kind,
  amount_cents, base_amount_cents, label, sort_order, created_at, updated_at
)
SELECT
  'mig0010_promo_' || p.id, p.space_id, p.id, 'channel_promo', NULL, 'funding_account',
  p.platform_discount_cents,
  CASE WHEN p.currency = s.base_currency THEN p.platform_discount_cents ELSE NULL END,
  NULL, 1, p.created_at, p.updated_at
FROM payments p
JOIN spaces s ON s.id = p.space_id
WHERE p.platform_discount_cents > 0;

-- [Migration: M1 / 0010] 8. 重建 order_items：增加 beneficiary_id 与支出方向分类复合外键（Q1, Q9）
-- 入向外键：allocation_adjustments、refunds、reimbursement_items、file_links、upload_tickets
CREATE TABLE _tmp_order_items (
  id TEXT PRIMARY KEY,
  space_id TEXT NOT NULL,
  order_id TEXT NOT NULL,
  title TEXT NOT NULL,
  category_id TEXT NOT NULL,
  accounting_type TEXT NOT NULL,
  quantity INTEGER NOT NULL,
  gross_order_cents INTEGER NOT NULL,
  allocated_discount_cents INTEGER NOT NULL,
  allocated_shipping_cents INTEGER NOT NULL,
  allocated_order_cents INTEGER NOT NULL,
  allocated_payment_cents INTEGER NOT NULL,
  allocated_base_cents INTEGER NOT NULL,
  refund_basis_anchor_order_cents INTEGER NOT NULL,
  refund_basis_anchor_base_cents INTEGER NOT NULL,
  allocation_frozen INTEGER NOT NULL,
  is_estimated INTEGER NOT NULL,
  reconcile_status TEXT NOT NULL,
  import_batch_id TEXT,
  version INTEGER NOT NULL,
  manually_edited_at TEXT,
  note TEXT,
  created_at TEXT NOT NULL,
  updated_at TEXT NOT NULL
) STRICT;

INSERT INTO _tmp_order_items SELECT * FROM order_items;
DROP TABLE order_items;

CREATE TABLE order_items (
  id TEXT PRIMARY KEY,
  space_id TEXT NOT NULL REFERENCES spaces(id) ON DELETE RESTRICT,
  order_id TEXT NOT NULL,
  title TEXT NOT NULL,
  category_id TEXT NOT NULL,
  category_direction TEXT NOT NULL DEFAULT 'expense' CHECK (category_direction = 'expense'),
  beneficiary_id TEXT,                                   -- 为空时继承父 payments.beneficiary_id
  accounting_type TEXT NOT NULL CHECK (
    accounting_type IN ('daily_expense', 'asset_purchase', 'consumable_purchase', 'reimbursable_advance')
  ),
  quantity INTEGER NOT NULL DEFAULT 1 CHECK (quantity >= 1 AND quantity <= 1000000),
  gross_order_cents INTEGER NOT NULL CHECK (gross_order_cents >= 0 AND gross_order_cents <= 9007199254740991),
  allocated_discount_cents INTEGER NOT NULL DEFAULT 0 CHECK (allocated_discount_cents >= 0 AND allocated_discount_cents <= 9007199254740991),
  allocated_shipping_cents INTEGER NOT NULL DEFAULT 0 CHECK (allocated_shipping_cents >= 0 AND allocated_shipping_cents <= 9007199254740991),
  allocated_order_cents INTEGER NOT NULL CHECK (allocated_order_cents >= 0 AND allocated_order_cents <= 9007199254740991),
  allocated_payment_cents INTEGER NOT NULL CHECK (allocated_payment_cents >= 0 AND allocated_payment_cents <= 9007199254740991),
  allocated_base_cents INTEGER NOT NULL CHECK (allocated_base_cents >= 0 AND allocated_base_cents <= 9007199254740991),
  refund_basis_anchor_order_cents INTEGER NOT NULL DEFAULT 0 CHECK (
    refund_basis_anchor_order_cents >= 0 AND refund_basis_anchor_order_cents <= allocated_order_cents
  ),
  refund_basis_anchor_base_cents INTEGER NOT NULL DEFAULT 0 CHECK (
    refund_basis_anchor_base_cents >= 0 AND refund_basis_anchor_base_cents <= allocated_base_cents
  ),
  allocation_frozen INTEGER NOT NULL DEFAULT 0 CHECK (allocation_frozen IN (0, 1)),
  is_estimated INTEGER NOT NULL DEFAULT 0 CHECK (is_estimated IN (0, 1)),
  reconcile_status TEXT NOT NULL DEFAULT 'reconciled' CHECK (reconcile_status IN ('reconciled', 'needs_review', 'draft_import')),
  import_batch_id TEXT,
  version INTEGER NOT NULL DEFAULT 1 CHECK (version >= 1),
  manually_edited_at TEXT CHECK (manually_edited_at IS NULL OR manually_edited_at LIKE '%Z'),
  note TEXT,
  created_at TEXT NOT NULL CHECK (created_at LIKE '%Z'),
  updated_at TEXT NOT NULL CHECK (updated_at LIKE '%Z'),
  UNIQUE (space_id, id),
  FOREIGN KEY (space_id, order_id) REFERENCES orders(space_id, id) ON DELETE RESTRICT,
  FOREIGN KEY (space_id, category_id, category_direction) REFERENCES categories(space_id, id, direction) ON DELETE RESTRICT,
  FOREIGN KEY (space_id, beneficiary_id) REFERENCES beneficiaries(space_id, id) ON DELETE RESTRICT,
  FOREIGN KEY (space_id, import_batch_id) REFERENCES import_batches(space_id, id) ON DELETE RESTRICT
) STRICT;

INSERT INTO order_items (
  id, space_id, order_id, title, category_id, category_direction, beneficiary_id,
  accounting_type, quantity, gross_order_cents, allocated_discount_cents, allocated_shipping_cents,
  allocated_order_cents, allocated_payment_cents, allocated_base_cents,
  refund_basis_anchor_order_cents, refund_basis_anchor_base_cents,
  allocation_frozen, is_estimated, reconcile_status, import_batch_id,
  version, manually_edited_at, note, created_at, updated_at
)
SELECT
  id, space_id, order_id, title, category_id, 'expense', NULL,
  accounting_type, quantity, gross_order_cents, allocated_discount_cents, allocated_shipping_cents,
  allocated_order_cents, allocated_payment_cents, allocated_base_cents,
  refund_basis_anchor_order_cents, refund_basis_anchor_base_cents,
  allocation_frozen, is_estimated, reconcile_status, import_batch_id,
  version, manually_edited_at, note, created_at, updated_at
FROM _tmp_order_items;

DROP TABLE _tmp_order_items;

CREATE INDEX idx_order_items_order ON order_items(space_id, order_id);
CREATE INDEX idx_order_items_category ON order_items(space_id, category_id);
CREATE INDEX idx_order_items_reporting ON order_items(space_id, reconcile_status, accounting_type, category_id);
CREATE INDEX idx_order_items_batch ON order_items(space_id, import_batch_id) WHERE import_batch_id IS NOT NULL;
CREATE INDEX idx_order_items_beneficiary ON order_items(space_id, beneficiary_id) WHERE beneficiary_id IS NOT NULL;

-- [Migration: M1 / 0010] 9. 重建 refunds：支持 matched/candidate/unmatched 三态、可空 order_item_id 与独立乐观锁（Q3, Q10，零入向外键）
CREATE TABLE _tmp_refunds (
  id TEXT PRIMARY KEY,
  space_id TEXT NOT NULL,
  order_item_id TEXT NOT NULL,
  currency TEXT NOT NULL,
  amount_cents INTEGER NOT NULL,
  principal_base_cents INTEGER NOT NULL,
  base_amount_cents INTEGER NOT NULL,
  fx_gain_loss_base_cents INTEGER NOT NULL,
  fx_rate_num INTEGER,
  fx_rate_den INTEGER,
  fx_source TEXT NOT NULL,
  refunded_on TEXT NOT NULL,
  external_refund_no TEXT,
  idempotency_key TEXT NOT NULL,
  import_batch_id TEXT,
  note TEXT,
  created_by_user_id TEXT NOT NULL,
  created_at TEXT NOT NULL
) STRICT;

INSERT INTO _tmp_refunds SELECT * FROM refunds;
DROP TABLE refunds;

CREATE TABLE refunds (
  id TEXT PRIMARY KEY,
  space_id TEXT NOT NULL REFERENCES spaces(id) ON DELETE RESTRICT,
  match_status TEXT NOT NULL DEFAULT 'matched' CHECK (match_status IN ('matched', 'candidate', 'unmatched')),
  order_item_id TEXT,                                    -- matched 时必填，candidate/unmatched 时必须 NULL
  candidate_order_item_id TEXT,                          -- 仅 candidate（唯一启发式命中）时非空，供待核对一键确认
  channel_account_id TEXT,
  channel_account_kind TEXT NOT NULL DEFAULT 'payment_channel' CHECK (channel_account_kind = 'payment_channel'),
  destination_account_id TEXT,                           -- 退款实际入账资金账户（可空）
  destination_account_kind TEXT NOT NULL DEFAULT 'funding_account' CHECK (destination_account_kind = 'funding_account'),
  counterparty_name TEXT,
  original_external_order_no TEXT,                       -- 规范化原单号（如去 _1 后缀），供后续补导历史账单自动回挂
  currency TEXT NOT NULL CHECK (length(currency) = 3),
  amount_cents INTEGER NOT NULL CHECK (amount_cents > 0 AND amount_cents <= 9007199254740991),
  principal_base_cents INTEGER NOT NULL CHECK (principal_base_cents >= 0 AND principal_base_cents <= 9007199254740991),
  base_amount_cents INTEGER NOT NULL CHECK (base_amount_cents >= 0 AND base_amount_cents <= 9007199254740991),
  fx_gain_loss_base_cents INTEGER NOT NULL DEFAULT 0 CHECK (
    fx_gain_loss_base_cents = base_amount_cents - principal_base_cents AND
    fx_gain_loss_base_cents BETWEEN -9007199254740991 AND 9007199254740991
  ),
  fx_rate_num INTEGER CHECK (fx_rate_num IS NULL OR (fx_rate_num BETWEEN 1 AND 9007199254740991)),
  fx_rate_den INTEGER CHECK (fx_rate_den IS NULL OR (fx_rate_den BETWEEN 1 AND 9007199254740991)),
  fx_source TEXT NOT NULL CHECK (fx_source IN ('same_currency', 'actual_settlement', 'manual_ratio')),
  refunded_on TEXT NOT NULL CHECK (refunded_on GLOB '[0-9][0-9][0-9][0-9]-[0-9][0-9]-[0-9][0-9]'),
  external_refund_no TEXT,
  reconcile_status TEXT NOT NULL DEFAULT 'reconciled' CHECK (reconcile_status IN ('reconciled', 'needs_review', 'draft_import')),
  reconcile_note TEXT,
  idempotency_key TEXT NOT NULL,
  import_batch_id TEXT,
  version INTEGER NOT NULL DEFAULT 1 CHECK (version >= 1),
  last_write_token TEXT NOT NULL DEFAULT '',
  manually_edited_at TEXT CHECK (manually_edited_at IS NULL OR manually_edited_at LIKE '%Z'),
  note TEXT,
  created_by_user_id TEXT NOT NULL REFERENCES users(id) ON DELETE RESTRICT,
  created_at TEXT NOT NULL CHECK (created_at LIKE '%Z'),
  updated_at TEXT NOT NULL CHECK (updated_at LIKE '%Z'),
  CHECK ((fx_rate_num IS NULL) = (fx_rate_den IS NULL)),
  CHECK (
    (match_status = 'matched' AND order_item_id IS NOT NULL AND candidate_order_item_id IS NULL) OR
    (match_status = 'candidate' AND order_item_id IS NULL AND candidate_order_item_id IS NOT NULL AND reconcile_status != 'reconciled') OR
    (match_status = 'unmatched' AND order_item_id IS NULL AND candidate_order_item_id IS NULL)
  ),
  UNIQUE (space_id, id),
  UNIQUE (space_id, idempotency_key),
  FOREIGN KEY (space_id, order_item_id) REFERENCES order_items(space_id, id) ON DELETE RESTRICT,
  FOREIGN KEY (space_id, candidate_order_item_id) REFERENCES order_items(space_id, id) ON DELETE RESTRICT,
  FOREIGN KEY (space_id, channel_account_id, channel_account_kind) REFERENCES accounts(space_id, id, account_kind) ON DELETE RESTRICT,
  FOREIGN KEY (space_id, destination_account_id, destination_account_kind) REFERENCES accounts(space_id, id, account_kind) ON DELETE RESTRICT,
  FOREIGN KEY (space_id, import_batch_id) REFERENCES import_batches(space_id, id) ON DELETE RESTRICT
) STRICT;

INSERT INTO refunds (
  id, space_id, match_status, order_item_id, candidate_order_item_id,
  channel_account_id, channel_account_kind, destination_account_id, destination_account_kind,
  counterparty_name, original_external_order_no,
  currency, amount_cents, principal_base_cents, base_amount_cents, fx_gain_loss_base_cents,
  fx_rate_num, fx_rate_den, fx_source, refunded_on, external_refund_no,
  reconcile_status, reconcile_note, idempotency_key, import_batch_id,
  version, last_write_token, manually_edited_at, note, created_by_user_id, created_at, updated_at
)
SELECT
  id, space_id, 'matched', order_item_id, NULL,
  NULL, 'payment_channel', NULL, 'funding_account',
  NULL, NULL,
  currency, amount_cents, principal_base_cents, base_amount_cents, fx_gain_loss_base_cents,
  fx_rate_num, fx_rate_den, fx_source, refunded_on, external_refund_no,
  CASE
    WHEN EXISTS (
      SELECT 1 FROM import_batches ib
      WHERE ib.space_id = _tmp_refunds.space_id
        AND ib.id = _tmp_refunds.import_batch_id
        AND ib.status = 'draft'
    ) THEN 'draft_import'
    ELSE 'reconciled'
  END,
  NULL, idempotency_key, import_batch_id,
  1, '', NULL, note, created_by_user_id, created_at, created_at
FROM _tmp_refunds;

DROP TABLE _tmp_refunds;

-- 分离已匹配与孤儿态外部退款单号唯一索引，规避 SQLite NULL != NULL 导致孤儿退款重复入库
CREATE UNIQUE INDEX uq_refunds_matched_external_no
  ON refunds(space_id, order_item_id, external_refund_no)
  WHERE order_item_id IS NOT NULL AND external_refund_no IS NOT NULL;
CREATE UNIQUE INDEX uq_refunds_unmatched_external_no
  ON refunds(space_id, COALESCE(channel_account_id, ''), external_refund_no)
  WHERE order_item_id IS NULL AND external_refund_no IS NOT NULL;
CREATE INDEX idx_refunds_item ON refunds(space_id, order_item_id) WHERE order_item_id IS NOT NULL;
CREATE INDEX idx_refunds_candidate ON refunds(space_id, candidate_order_item_id) WHERE candidate_order_item_id IS NOT NULL;
CREATE INDEX idx_refunds_match_review ON refunds(space_id, match_status, reconcile_status, refunded_on);
CREATE INDEX idx_refunds_orig_order_no ON refunds(space_id, original_external_order_no) WHERE original_external_order_no IS NOT NULL;
CREATE INDEX idx_refunds_space_on ON refunds(space_id, refunded_on);
CREATE INDEX idx_refunds_batch ON refunds(space_id, import_batch_id) WHERE import_batch_id IS NOT NULL;
CREATE INDEX idx_refunds_creator ON refunds(created_by_user_id);

-- [Migration: M1 / 0010] 10. 新增一级收入与非退款回款表 incomes（Q1, Q6, Q7）
CREATE TABLE incomes (
  id TEXT PRIMARY KEY,
  space_id TEXT NOT NULL REFERENCES spaces(id) ON DELETE RESTRICT,
  income_type TEXT NOT NULL CHECK (
    income_type IN ('real_income', 'asset_sale_proceeds', 'shared_recovery', 'investment_income')
  ),
  category_id TEXT NOT NULL,
  category_direction TEXT NOT NULL DEFAULT 'income' CHECK (category_direction = 'income'),
  channel_account_id TEXT,
  channel_account_kind TEXT NOT NULL DEFAULT 'payment_channel' CHECK (channel_account_kind = 'payment_channel'),
  -- 导入缺失入账账户时允许为空，但硬件约束必须处于 needs_review 或 draft_import
  destination_account_id TEXT,
  destination_account_kind TEXT NOT NULL DEFAULT 'funding_account' CHECK (destination_account_kind = 'funding_account'),
  recipient_user_id TEXT REFERENCES users(id) ON DELETE RESTRICT,
  beneficiary_id TEXT,
  counterparty_name TEXT NOT NULL CHECK (length(trim(counterparty_name)) > 0),
  title TEXT NOT NULL CHECK (length(trim(title)) > 0),
  linked_order_item_id TEXT,                             -- 仅 shared_recovery 可选关联原支出 Order Item
  currency TEXT NOT NULL CHECK (length(currency) = 3),
  amount_cents INTEGER NOT NULL CHECK (amount_cents > 0 AND amount_cents <= 9007199254740991),
  base_amount_cents INTEGER NOT NULL CHECK (base_amount_cents >= 0 AND base_amount_cents <= 9007199254740991),
  fx_rate_num INTEGER CHECK (fx_rate_num IS NULL OR (fx_rate_num BETWEEN 1 AND 9007199254740991)),
  fx_rate_den INTEGER CHECK (fx_rate_den IS NULL OR (fx_rate_den BETWEEN 1 AND 9007199254740991)),
  fx_source TEXT NOT NULL CHECK (fx_source IN ('same_currency', 'actual_settlement', 'manual_ratio')),
  received_at TEXT NOT NULL CHECK (received_at LIKE '%Z'),
  received_on TEXT NOT NULL CHECK (received_on GLOB '[0-9][0-9][0-9][0-9]-[0-9][0-9]-[0-9][0-9]'),
  external_income_no TEXT,
  reconcile_status TEXT NOT NULL DEFAULT 'reconciled' CHECK (reconcile_status IN ('reconciled', 'needs_review', 'draft_import')),
  reconcile_note TEXT,
  idempotency_key TEXT NOT NULL,
  import_batch_id TEXT,
  version INTEGER NOT NULL DEFAULT 1 CHECK (version >= 1),
  last_write_token TEXT NOT NULL DEFAULT '',
  manually_edited_at TEXT CHECK (manually_edited_at IS NULL OR manually_edited_at LIKE '%Z'),
  note TEXT,
  created_by_user_id TEXT NOT NULL REFERENCES users(id) ON DELETE RESTRICT,
  created_at TEXT NOT NULL CHECK (created_at LIKE '%Z'),
  updated_at TEXT NOT NULL CHECK (updated_at LIKE '%Z'),
  CHECK ((fx_rate_num IS NULL) = (fx_rate_den IS NULL)),
  CHECK (linked_order_item_id IS NULL OR income_type = 'shared_recovery'),
  CHECK (reconcile_status != 'reconciled' OR destination_account_id IS NOT NULL),
  UNIQUE (space_id, id),
  UNIQUE (space_id, id, income_type),                    -- 供 T12 assets.disposal_income_id 硬约束指向 asset_sale_proceeds
  UNIQUE (space_id, idempotency_key),
  FOREIGN KEY (space_id, category_id, category_direction) REFERENCES categories(space_id, id, direction) ON DELETE RESTRICT,
  FOREIGN KEY (space_id, channel_account_id, channel_account_kind) REFERENCES accounts(space_id, id, account_kind) ON DELETE RESTRICT,
  FOREIGN KEY (space_id, destination_account_id, destination_account_kind) REFERENCES accounts(space_id, id, account_kind) ON DELETE RESTRICT,
  FOREIGN KEY (space_id, beneficiary_id) REFERENCES beneficiaries(space_id, id) ON DELETE RESTRICT,
  FOREIGN KEY (space_id, linked_order_item_id) REFERENCES order_items(space_id, id) ON DELETE RESTRICT,
  FOREIGN KEY (space_id, import_batch_id) REFERENCES import_batches(space_id, id) ON DELETE RESTRICT
) STRICT;

CREATE UNIQUE INDEX uq_incomes_external_no
  ON incomes(space_id, COALESCE(channel_account_id, ''), external_income_no)
  WHERE external_income_no IS NOT NULL;
CREATE INDEX idx_incomes_space_on ON incomes(space_id, received_on);
CREATE INDEX idx_incomes_reporting ON incomes(space_id, reconcile_status, income_type, category_id, received_on);
CREATE INDEX idx_incomes_dest_acct ON incomes(space_id, destination_account_id) WHERE destination_account_id IS NOT NULL;
CREATE INDEX idx_incomes_linked_item ON incomes(space_id, linked_order_item_id) WHERE linked_order_item_id IS NOT NULL;
CREATE INDEX idx_incomes_batch ON incomes(space_id, import_batch_id) WHERE import_batch_id IS NOT NULL;
CREATE INDEX idx_incomes_beneficiary ON incomes(space_id, beneficiary_id) WHERE beneficiary_id IS NOT NULL;
CREATE INDEX idx_incomes_recipient ON incomes(recipient_user_id) WHERE recipient_user_id IS NOT NULL;
