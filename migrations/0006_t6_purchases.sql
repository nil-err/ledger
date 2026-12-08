PRAGMA foreign_keys = ON;

-- [Migration: T6] 支付、订单、订单明细
CREATE TABLE payments (
  id TEXT PRIMARY KEY,
  space_id TEXT NOT NULL REFERENCES spaces(id) ON DELETE RESTRICT,
  channel_account_id TEXT,
  channel_account_kind TEXT NOT NULL DEFAULT 'payment_channel' CHECK (channel_account_kind = 'payment_channel'),
  funding_account_id TEXT NOT NULL,
  funding_account_kind TEXT NOT NULL DEFAULT 'funding_account' CHECK (funding_account_kind = 'funding_account'),
  payer_user_id TEXT REFERENCES users(id) ON DELETE RESTRICT,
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
  version INTEGER NOT NULL DEFAULT 1 CHECK (version >= 1),  -- Payment 聚合根共享锁版本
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
  FOREIGN KEY (space_id, import_batch_id) REFERENCES import_batches(space_id, id) ON DELETE RESTRICT
) STRICT;

CREATE UNIQUE INDEX uq_payments_external_no
  ON payments(space_id, COALESCE(channel_account_id, ''), external_payment_no)
  WHERE external_payment_no IS NOT NULL;

CREATE TABLE orders (
  id TEXT PRIMARY KEY,
  space_id TEXT NOT NULL REFERENCES spaces(id) ON DELETE RESTRICT,
  payment_id TEXT NOT NULL,
  merchant_name TEXT NOT NULL,
  external_order_no TEXT,
  currency TEXT NOT NULL CHECK (length(currency) = 3),
  order_to_payment_rate_num INTEGER CHECK (order_to_payment_rate_num IS NULL OR (order_to_payment_rate_num BETWEEN 1 AND 9007199254740991)),
  order_to_payment_rate_den INTEGER CHECK (order_to_payment_rate_den IS NULL OR (order_to_payment_rate_den BETWEEN 1 AND 9007199254740991)),
  subtotal_cents INTEGER NOT NULL CHECK (subtotal_cents >= 0 AND subtotal_cents <= 9007199254740991),
  order_discount_cents INTEGER NOT NULL DEFAULT 0 CHECK (order_discount_cents >= 0 AND order_discount_cents <= 9007199254740991),
  shipping_cents INTEGER NOT NULL DEFAULT 0 CHECK (shipping_cents >= 0 AND shipping_cents <= 9007199254740991),
  allocated_payment_cents INTEGER NOT NULL CHECK (allocated_payment_cents >= 0 AND allocated_payment_cents <= 9007199254740991),
  allocated_base_cents INTEGER NOT NULL CHECK (allocated_base_cents >= 0 AND allocated_base_cents <= 9007199254740991),
  ordered_on TEXT NOT NULL CHECK (ordered_on GLOB '[0-9][0-9][0-9][0-9]-[0-9][0-9]-[0-9][0-9]'),
  reconcile_status TEXT NOT NULL DEFAULT 'reconciled' CHECK (reconcile_status IN ('reconciled', 'needs_review', 'draft_import')),
  import_batch_id TEXT,
  version INTEGER NOT NULL DEFAULT 1 CHECK (version >= 1),
  manually_edited_at TEXT CHECK (manually_edited_at IS NULL OR manually_edited_at LIKE '%Z'),
  note TEXT,
  created_at TEXT NOT NULL CHECK (created_at LIKE '%Z'),
  updated_at TEXT NOT NULL CHECK (updated_at LIKE '%Z'),
  CHECK ((order_to_payment_rate_num IS NULL) = (order_to_payment_rate_den IS NULL)),
  UNIQUE (space_id, id),
  FOREIGN KEY (space_id, payment_id) REFERENCES payments(space_id, id) ON DELETE RESTRICT,
  FOREIGN KEY (space_id, import_batch_id) REFERENCES import_batches(space_id, id) ON DELETE RESTRICT
) STRICT;

CREATE UNIQUE INDEX uq_orders_external_no
  ON orders(space_id, payment_id, external_order_no)
  WHERE external_order_no IS NOT NULL;

CREATE TABLE order_items (
  id TEXT PRIMARY KEY,
  space_id TEXT NOT NULL REFERENCES spaces(id) ON DELETE RESTRICT,
  order_id TEXT NOT NULL,
  title TEXT NOT NULL,
  category_id TEXT NOT NULL,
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
  -- 显式更正已退款明细时固化历史累计退款锚点，后续退款仅对锚点后剩余池做累计差值舍入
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
  FOREIGN KEY (space_id, category_id) REFERENCES categories(space_id, id) ON DELETE RESTRICT,
  FOREIGN KEY (space_id, import_batch_id) REFERENCES import_batches(space_id, id) ON DELETE RESTRICT
) STRICT;

CREATE INDEX idx_payments_space_on ON payments(space_id, paid_on);
CREATE INDEX idx_payments_reconcile ON payments(space_id, reconcile_status);
CREATE INDEX idx_payments_channel ON payments(space_id, channel_account_id) WHERE channel_account_id IS NOT NULL;
CREATE INDEX idx_payments_funding ON payments(space_id, funding_account_id);
CREATE INDEX idx_payments_batch ON payments(space_id, import_batch_id) WHERE import_batch_id IS NOT NULL;
CREATE INDEX idx_orders_payment ON orders(space_id, payment_id);
CREATE INDEX idx_orders_batch ON orders(space_id, import_batch_id) WHERE import_batch_id IS NOT NULL;
CREATE INDEX idx_order_items_order ON order_items(space_id, order_id);
CREATE INDEX idx_order_items_category ON order_items(space_id, category_id);
CREATE INDEX idx_order_items_reporting ON order_items(space_id, reconcile_status, accounting_type, category_id);
CREATE INDEX idx_order_items_batch ON order_items(space_id, import_batch_id) WHERE import_batch_id IS NOT NULL;
CREATE INDEX idx_payments_payer ON payments(payer_user_id) WHERE payer_user_id IS NOT NULL;
CREATE INDEX idx_payments_creator ON payments(created_by_user_id);
