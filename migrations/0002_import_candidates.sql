-- Existing uniqueness constraints include a channel or payment before the external number.
CREATE INDEX idx_payments_external_lookup ON payments(space_id, external_payment_no)
  WHERE external_payment_no IS NOT NULL;
CREATE INDEX idx_orders_external_lookup ON orders(space_id, external_order_no, payment_id)
  WHERE external_order_no IS NOT NULL;
