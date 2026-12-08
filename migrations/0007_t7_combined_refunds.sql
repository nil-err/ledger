PRAGMA foreign_keys = ON;

-- [Migration: T7] 冻结明细显式审计调整与明细级退款（无冗余 payment_id，严格沿 order_item -> order -> payment 父链推导）
CREATE TABLE allocation_adjustments (
  id TEXT PRIMARY KEY,
  space_id TEXT NOT NULL REFERENCES spaces(id) ON DELETE RESTRICT,
  order_item_id TEXT NOT NULL,
  old_allocated_order_cents INTEGER NOT NULL CHECK (old_allocated_order_cents >= 0 AND old_allocated_order_cents <= 9007199254740991),
  new_allocated_order_cents INTEGER NOT NULL CHECK (new_allocated_order_cents >= 0 AND new_allocated_order_cents <= 9007199254740991),
  old_allocated_payment_cents INTEGER NOT NULL CHECK (old_allocated_payment_cents >= 0 AND old_allocated_payment_cents <= 9007199254740991),
  new_allocated_payment_cents INTEGER NOT NULL CHECK (new_allocated_payment_cents >= 0 AND new_allocated_payment_cents <= 9007199254740991),
  old_allocated_base_cents INTEGER NOT NULL CHECK (old_allocated_base_cents >= 0 AND old_allocated_base_cents <= 9007199254740991),
  new_allocated_base_cents INTEGER NOT NULL CHECK (new_allocated_base_cents >= 0 AND new_allocated_base_cents <= 9007199254740991),
  refund_basis_anchor_order_cents INTEGER NOT NULL DEFAULT 0 CHECK (
    refund_basis_anchor_order_cents >= 0 AND refund_basis_anchor_order_cents <= new_allocated_order_cents
  ),
  refund_basis_anchor_base_cents INTEGER NOT NULL DEFAULT 0 CHECK (
    refund_basis_anchor_base_cents >= 0 AND refund_basis_anchor_base_cents <= new_allocated_base_cents
  ),
  reason TEXT NOT NULL CHECK (length(trim(reason)) > 0),
  adjusted_by_user_id TEXT NOT NULL REFERENCES users(id) ON DELETE RESTRICT,
  created_at TEXT NOT NULL CHECK (created_at LIKE '%Z'),
  UNIQUE (space_id, id),
  FOREIGN KEY (space_id, order_item_id) REFERENCES order_items(space_id, id) ON DELETE RESTRICT
) STRICT;

CREATE TABLE refunds (
  id TEXT PRIMARY KEY,
  space_id TEXT NOT NULL REFERENCES spaces(id) ON DELETE RESTRICT,
  order_item_id TEXT NOT NULL,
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
  idempotency_key TEXT NOT NULL,
  import_batch_id TEXT,
  note TEXT,
  created_by_user_id TEXT NOT NULL REFERENCES users(id) ON DELETE RESTRICT,
  created_at TEXT NOT NULL CHECK (created_at LIKE '%Z'),
  CHECK ((fx_rate_num IS NULL) = (fx_rate_den IS NULL)),
  UNIQUE (space_id, id),
  UNIQUE (space_id, idempotency_key),
  FOREIGN KEY (space_id, order_item_id) REFERENCES order_items(space_id, id) ON DELETE RESTRICT,
  FOREIGN KEY (space_id, import_batch_id) REFERENCES import_batches(space_id, id) ON DELETE RESTRICT
) STRICT;

CREATE UNIQUE INDEX uq_refunds_external_no
  ON refunds(space_id, order_item_id, external_refund_no)
  WHERE external_refund_no IS NOT NULL;

CREATE INDEX idx_alloc_adj_item ON allocation_adjustments(space_id, order_item_id);
CREATE INDEX idx_alloc_adj_user ON allocation_adjustments(adjusted_by_user_id);
CREATE INDEX idx_refunds_item ON refunds(space_id, order_item_id);
CREATE INDEX idx_refunds_space_on ON refunds(space_id, refunded_on);
CREATE INDEX idx_refunds_batch ON refunds(space_id, import_batch_id) WHERE import_batch_id IS NOT NULL;
CREATE INDEX idx_refunds_creator ON refunds(created_by_user_id);
