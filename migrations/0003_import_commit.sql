CREATE INDEX idx_source_records_cursor ON source_records(space_id, import_batch_id)
  WHERE import_batch_id IS NOT NULL;

-- Keys that may change under JS NFKC / trim cannot be found by binary prefix alone.
CREATE INDEX idx_orders_untrimmed ON orders(space_id, id)
  WHERE length(CAST(external_order_no AS BLOB)) != length(trim(external_order_no, char(9,10,11,12,13,32)));
CREATE INDEX idx_payments_untrimmed ON payments(space_id, id)
  WHERE length(CAST(external_payment_no AS BLOB)) != length(trim(external_payment_no, char(9,10,11,12,13,32)));

CREATE INDEX idx_source_records_refund_hints ON source_records(space_id, id, import_batch_id)
  WHERE raw_status LIKE '%退款%' OR raw_status LIKE '%refund%';
