import { AuthError } from "../auth/identity";
import type { LedgerDb, SqlParam } from "../platform/sqlite";
import type { ActiveSpace, ActorContext } from "./dictionaries";
import {
  externalOrderNo,
  insertRow,
  insertSkusInTx,
  integer,
  LAYERS,
  linkSourceRecord,
  merchantKey,
  optionalText,
  readSkus,
  refundOriginal,
  shares,
  total,
  type DraftRow,
  type Plan,
  type SourceRow,
  type Target,
} from "./import-rows";
import { assertPaymentFundingConservedInTx, legTotals, parsePaymentLegs } from "./payment-legs";
import { safeMinorUnits } from "./purchase-amounts";
import { applyImportAllocationAdjustmentInTx, applyImportMatchedRefundInTx } from "./refunds";

type Payment = {
  id: string;
  version: number;
  currency: string;
  amount_cents: number;
  base_amount_cents: number;
  platform_discount_cents: number;
  platform_fee_cents: number;
  detail_status: string;
  funding_account_id: string | null;
  locked: string | null;
  authority: number | null;
  funding: number;
  settled: number;
};
type Order = {
  id: string;
  version: number;
  currency: string;
  external_order_no: string | null;
  allocated_payment_cents: number;
  allocated_base_cents: number;
  order_to_payment_rate_num: number | null;
  order_to_payment_rate_den: number | null;
};
type Item = {
  id: string;
  order_id: string;
  version: number;
  allocated_order_cents: number;
  allocated_payment_cents: number;
  gross_order_cents: number;
  category_id: string;
  allocation_frozen: number;
};
type Leg = { id: string; funding_account_id: string; amount_cents: number; base_amount_cents: number };

const FROZEN_ITEMS = `EXISTS (
  SELECT 1 FROM orders o CROSS JOIN order_items i ON i.space_id = o.space_id AND i.order_id = o.id
  WHERE o.space_id = p.space_id AND o.payment_id = p.id AND i.allocation_frozen = 1
)`;

const LOCK_REASON = `CASE WHEN ${FROZEN_ITEMS} THEN 'allocation_frozen'
  WHEN p.manually_edited_at IS NOT NULL OR EXISTS (
    SELECT 1 FROM orders o WHERE o.space_id = p.space_id AND o.payment_id = p.id AND o.manually_edited_at IS NOT NULL
  ) OR EXISTS (
    SELECT 1 FROM orders o CROSS JOIN order_items i ON i.space_id = o.space_id AND i.order_id = o.id
    WHERE o.space_id = p.space_id AND o.payment_id = p.id AND i.manually_edited_at IS NOT NULL
  ) THEN 'manually_edited' END`;

const PAYMENT_COLUMNS = `p.*, ${LOCK_REASON} AS locked,
  COALESCE((SELECT SUM(l.amount_cents) FROM payment_legs l
    WHERE l.space_id = p.space_id AND l.payment_id = p.id AND l.leg_type = 'funding_account'), 0) AS funding,
  (SELECT MAX(CASE s.source_layer WHEN 'ecommerce' THEN 3 WHEN 'consumer_channel' THEN 2 WHEN 'payer_channel' THEN 1 ELSE 0 END)
    FROM source_record_links l JOIN source_records s ON s.space_id = l.space_id AND s.id = l.source_record_id
    WHERE l.space_id = p.space_id AND l.payment_id = p.id AND l.link_role IN ('primary','enrichment')) AS authority,
  EXISTS (SELECT 1 FROM source_record_links l WHERE l.space_id = p.space_id AND l.payment_id = p.id
    AND l.link_role = 'settlement_calibration') AS settled`;

function bankFunding(row: SourceRow, data: Record<string, unknown>) {
  const account = optionalText(data.funding_account_id);
  const legs = parsePaymentLegs(data.payment_legs);
  if (!legs) return { account, incompatible: false };
  const { fundingAccountId, amount, funding } = legTotals(legs);
  if (funding.length > 1) {
    return { account: null, incompatible: true, splitAccounts: funding.map((leg) => leg.funding_account_id) };
  }
  if (!fundingAccountId || amount !== BigInt(row.amount_cents) || (account && account !== fundingAccountId)) {
    return { account: null, incompatible: true };
  }
  return { account: fundingAccountId, incompatible: false };
}

const PAYMENT_CANDIDATE_LIMIT = 33;

export type PaymentCandidate = Payment & { exact_match: number | null; split_merchants: string | null };

function paymentCandidatesQuery(space: string, source: SourceRow, data: Record<string, unknown>, eventKey: string | null) {
  const funding = source.source_layer === "bank_statement" ? bankFunding(source, data) : null;
  // Resolve identifiers before evaluating locks, authority and legs. Only bank
  // statements can also match by date and funding without an exact identifier.
  const sql = `WITH matching_sources(id) AS (
    SELECT id FROM source_records WHERE space_id = ?4 AND external_trade_no IN (?1, ?2)
    UNION ALL SELECT id FROM source_records WHERE space_id = ?4 AND merchant_order_no IN (?1, ?2)
    UNION ALL SELECT id FROM source_records WHERE space_id = ?4 AND bank_ref_no = ?3
  ), hits(id, exact) AS (
    SELECT id, 1 FROM payments WHERE space_id = ?4 AND external_payment_no IN (?1, ?2, ?3)
    UNION ALL SELECT payment_id, 1 FROM orders WHERE space_id = ?4 AND external_order_no IN (?1, ?2)
    UNION ALL SELECT l.payment_id, 1 FROM matching_sources s CROSS JOIN source_record_links l
      WHERE l.space_id = ?4 AND l.source_record_id = s.id AND l.payment_id IS NOT NULL
        AND l.link_role IN ('primary','enrichment','settlement_calibration')
    UNION ALL SELECT id, 0 FROM payments WHERE (?5 IS NOT NULL OR ?10 IS NOT NULL)
      AND space_id = ?4 AND paid_on = ?6 AND currency = ?7
  ), candidates AS (SELECT id, MAX(exact) AS exact_match FROM hits GROUP BY id)
  SELECT ${PAYMENT_COLUMNS}, c.exact_match,
    CASE WHEN ?10 IS NOT NULL THEN (SELECT json_group_array(o.merchant_name) FROM orders o
      WHERE o.space_id = p.space_id AND o.payment_id = p.id) END AS split_merchants
  FROM candidates c CROSS JOIN payments p
  WHERE p.space_id = ?4 AND p.id = c.id AND p.reconcile_status != 'draft_import'
    AND (?11 != 'payer_channel' OR NOT EXISTS (
      SELECT 1 FROM source_record_links l CROSS JOIN source_records s ON s.space_id = l.space_id AND s.id = l.source_record_id
      WHERE l.space_id = p.space_id AND l.payment_id = p.id AND l.link_role IN ('primary','enrichment')
        AND s.source_layer = ?11 AND (
          (s.source_platform = ?12 AND s.source_event_key IS NOT ?13)
          -- A merchant number can also be copied to orders. Check the payer
          -- behind every hit, including hits reached through that order.
          OR (s.source_platform != ?12 AND (?1 IS NULL OR s.external_trade_no IS NOT ?1)
            AND (?3 IS NULL OR s.bank_ref_no IS NOT ?3))
        )
    ))
    ${data.bank_csv ? `AND (exact_match OR NOT EXISTS (
      SELECT 1 FROM source_record_links l JOIN source_records s ON s.space_id=l.space_id AND s.id=l.source_record_id
      WHERE l.space_id=p.space_id AND l.payment_id=p.id AND l.link_role='primary'
        AND s.source_platform=?12 AND s.source_layer='bank_statement'
        AND json_extract(s.source_event_key,'$[1]')=?14 AND s.bank_ref_no!=?15))` : ""}
    AND (exact_match OR (?5 IS NOT NULL AND p.paid_on = ?6 AND p.currency = ?7 AND NOT settled
      AND ((?8 IS NOT NULL AND substr(p.paid_at, 1, 19) = ?8)
        OR (?8 IS NULL AND (funding = ?9 OR (p.promo_unsplit = 1 AND funding >= ?9)
          OR (p.funding_account_id IS NULL AND EXISTS (SELECT 1 FROM payment_legs leg
            WHERE leg.space_id = p.space_id AND leg.payment_id = p.id AND leg.funding_account_id = ?5
              AND leg.amount_cents = ?9)))))
      AND EXISTS (
      SELECT 1 FROM payment_legs l WHERE l.space_id = p.space_id AND l.payment_id = p.id
        AND l.funding_account_id = ?5
    )) OR (?10 IS NOT NULL AND p.paid_on = ?6 AND p.currency = ?7 AND funding = ?9
      AND (?8 IS NULL OR substr(p.paid_at, 1, 19) = ?8)
      AND EXISTS (SELECT 1 FROM payment_legs l WHERE l.space_id = p.space_id AND l.payment_id = p.id
        AND l.funding_account_id IN (SELECT value FROM json_each(?10)))))
    ORDER BY COALESCE(exact_match, 0) DESC, (?8 IS NULL AND funding = ?9) DESC, p.id
    LIMIT ${funding ? PAYMENT_CANDIDATE_LIMIT + 1 : PAYMENT_CANDIDATE_LIMIT}`;
  const bindings: SqlParam[] = [
    source.external_trade_no,
    source.merchant_order_no,
    data.bank_csv ? null : source.bank_ref_no,
    space,
    funding?.account ?? null,
    source.occurred_on,
    source.currency,
    source.occurred_at?.slice(0, 19) ?? null,
    source.amount_cents,
    funding?.splitAccounts ? JSON.stringify(funding.splitAccounts) : null,
    source.source_layer,
    source.source_platform,
    eventKey,
    ...(data.bank_csv ? [(data.source_account_id ?? null) as SqlParam, source.bank_ref_no] : []),
  ];
  return { sql, bindings };
}

export function matchPaymentCandidates(db: LedgerDb, space: string, row: DraftRow, eventKey: string): PaymentCandidate[] {
  if (row.source.direction !== "expense") return [];
  const { sql, bindings } = paymentCandidatesQuery(space, row.source, row.data, eventKey);
  return db.all<PaymentCandidate>(sql, ...bindings);
}

function bankReviewCandidates(rows: PaymentCandidate[], row: SourceRow) {
  if (!rows[0]?.split_merchants) return rows;
  const merchant = merchantKey(row.counterparty_name);
  return rows.filter((p) =>
    merchant
      ? (JSON.parse(p.split_merchants!) as string[]).some((name) => merchantKey(name) === merchant)
      : Boolean(row.occurred_at),
  );
}

function incompatibleFunding(payments: Payment[], row: SourceRow, data: Record<string, unknown>) {
  const funding = bankFunding(row, data);
  if (funding.incompatible) return true;
  const account = funding.account ?? payments[0]?.funding_account_id;
  return (
    !account ||
    payments.some((p) => p.currency !== row.currency || p.funding !== p.amount_cents || p.funding_account_id !== account)
  );
}

export function planExisting(row: SourceRow, candidates: PaymentCandidate[], data: Record<string, unknown>): Plan | null {
  if (row.source_layer === "bank_statement" && data.bank_csv) {
    const exact = candidates.filter((p) => p.exact_match);
    const hit = exact[0];
    if (!candidates.length && data.bank_csv !== "linked") return null;
    if (
      candidates.length <= PAYMENT_CANDIDATE_LIMIT &&
      exact.length === 1 &&
      hit &&
      !hit.locked &&
      hit.funding === row.amount_cents &&
      !incompatibleFunding(exact, row, data) &&
      (data.bank_csv !== "linked" || data.evidence_target === hit.id)
    ) {
      return { kind: "linked", targets: [{ type: "payment", id: hit.id }], versions: { [hit.id]: hit.version } };
    }
    return { kind: "revision", targets: [], lock: hit?.locked ?? "bank_evidence_conflict" };
  }
  if (!candidates.length) return null;
  if (candidates.length > PAYMENT_CANDIDATE_LIMIT) {
    return { kind: "bank", targets: [], lock: "payment_candidates_truncated" };
  }
  const exact = candidates.filter((p) => p.exact_match);
  const bank = row.source_layer === "bank_statement";
  const rows = exact.length ? exact : bankReviewCandidates(candidates, row);
  const ambiguous = !exact.length || (!bank && exact.length > 1);
  if (!rows.length) return null;
  const targets = rows.map((p): Target => ({ type: "payment", id: p.id }));
  const versions = Object.fromEntries(rows.map((p) => [p.id, p.version]));
  const locked = rows.find((p) => p.locked)?.locked;
  if (!bank && !ambiguous && LAYERS.indexOf(row.source_layer) <= (rows[0]!.authority ?? 1)) {
    return { kind: "linked", targets };
  }
  let lock = ambiguous ? "ambiguous_payment_match" : locked ?? undefined;
  if (bank && !lock) {
    const accountTotal = total(rows.map((p) => p.funding));
    if (rows.some((p) => p.settled)) lock = "payment_already_calibrated";
    else if (incompatibleFunding(rows, row, data)) lock = "incompatible_funding_legs";
    else if (BigInt(row.amount_cents) > accountTotal) lock = "bank_debit_exceeds_funding";
  }
  return { kind: bank ? "bank" : "detail", targets, versions, ...(lock ? { lock } : {}) };
}

export function assertNewBankPaymentInTx(
  db: LedgerDb,
  space: string,
  row: SourceRow,
  data: Record<string, unknown>,
): void {
  const { sql, bindings } = paymentCandidatesQuery(space, row, data, null);
  if (db.get(`SELECT 1 FROM (${sql}) LIMIT 1`, ...bindings)) {
    throw new AuthError(409, "import_batch_changed");
  }
}

export function currentBankPayment(db: LedgerDb, space: string, row: SourceRow, data: Record<string, unknown>) {
  const { sql, bindings } = paymentCandidatesQuery(space, row, data, null);
  return planExisting(row, db.all<PaymentCandidate>(sql, ...bindings), data);
}

function paymentDetails(db: LedgerDb, space: string, id: string) {
  const orders = db.all<Order>("SELECT * FROM orders WHERE space_id = ? AND payment_id = ? ORDER BY id", space, id);
  const items = db.all<Item>(
    `SELECT i.* FROM order_items i JOIN orders o ON o.space_id = i.space_id AND o.id = i.order_id
     WHERE o.space_id = ? AND o.payment_id = ? ORDER BY i.id`,
    space,
    id,
  );
  const legs = db.all<Leg>(
    "SELECT * FROM payment_legs WHERE space_id = ? AND payment_id = ? AND leg_type = 'funding_account' ORDER BY id",
    space,
    id,
  );
  return { orders, items, legs };
}

export function applyEnrichmentInTx(
  db: LedgerDb,
  space: ActiveSpace,
  row: SourceRow,
  plan: Plan,
  data: Record<string, unknown>,
  now: string,
  approval?: {
    ctx: ActorContext;
    paymentVersion: number;
    reason: string;
    allocations?: {
      order: number;
      payment: number;
      base: number;
      itemId: string;
    };
  },
): { targets: Target[]; conflict?: string } {
  const targets = plan.targets;
  const conflict = (reason: string) => ({ targets, conflict: reason });
  const allowFrozen = Boolean(approval?.allocations && plan.kind === "bank" && targets.length === 1);
  const overridesLock = (reason: string) =>
    Boolean(approval) && (reason === "manually_edited" || (reason === "allocation_frozen" && allowFrozen));
  if (plan.lock && !overridesLock(plan.lock)) return conflict(plan.lock);

  let payments: (Payment | undefined)[];
  if (plan.kind === "bank") {
    const { sql, bindings } = paymentCandidatesQuery(space.id, row, data, null);
    const candidates = db.all<PaymentCandidate>(sql, ...bindings);
    if (candidates.length > PAYMENT_CANDIDATE_LIMIT) {
      return { targets: [], conflict: "payment_candidates_truncated" };
    }
    const exact = candidates.filter((p) => p.exact_match);
    if (!exact.length || exact.length !== targets.length || exact.some((p) => !targets.some((t) => t.id === p.id))) {
      return { targets: [], conflict: "ambiguous_payment_match" };
    }
    payments = exact;
  } else {
    payments = targets.map((p) =>
      db.get<Payment>(
        `SELECT ${PAYMENT_COLUMNS} FROM payments p
         WHERE p.space_id = ? AND p.id = ? AND p.reconcile_status != 'draft_import'`,
        space.id,
        p.id,
      ),
    );
  }

  for (const payment of payments) {
    if (!payment) return conflict("payment_missing");
    if (payment.locked && !overridesLock(payment.locked)) return conflict(payment.locked);
    if (payment.version !== (approval && targets.length === 1 ? approval.paymentVersion : plan.versions?.[payment.id])) {
      return conflict("payment_version_changed");
    }
  }
  const current = payments as Payment[];
  const details = current.map((p) => paymentDetails(db, space.id, p.id));

  if (plan.kind === "detail") {
    const payment = current[0]!;
    const { orders, items } = details[0]!;
    const exactOrders = orders.filter(
      (entry) => entry.external_order_no !== null && [row.merchant_order_no, row.external_trade_no].includes(entry.external_order_no),
    );
    const order = orders.length === 1 ? orders[0] : exactOrders.length === 1 ? exactOrders[0] : null;
    const oldItems = items.filter((item) => item.order_id === order?.id);
    if (!order || !oldItems.length || order.currency !== payment.currency) {
      return conflict("ambiguous_order_detail");
    }
    const replacements = readSkus(data, row);
    const referenced = db.get(
      `SELECT 1 FROM order_items i WHERE i.space_id = ? AND i.order_id = ?
       AND (EXISTS (SELECT 1 FROM refunds r WHERE r.space_id = i.space_id AND i.id IN (r.order_item_id,r.candidate_order_item_id))
         OR EXISTS (SELECT 1 FROM reimbursement_items r WHERE r.space_id = i.space_id AND r.order_item_id = i.id)
         OR EXISTS (SELECT 1 FROM incomes r WHERE r.space_id = i.space_id AND r.linked_order_item_id = i.id)
         OR EXISTS (SELECT 1 FROM allocation_adjustments r WHERE r.space_id = i.space_id AND r.order_item_id = i.id)
         OR EXISTS (SELECT 1 FROM consumable_logs r WHERE r.space_id = i.space_id AND r.order_item_id = i.id)
         OR EXISTS (SELECT 1 FROM fixed_assets r WHERE r.space_id = i.space_id AND r.order_item_id = i.id)
         OR EXISTS (SELECT 1 FROM file_links r WHERE r.space_id = i.space_id AND r.order_item_id = i.id)
         OR EXISTS (SELECT 1 FROM upload_tickets r WHERE r.space_id = i.space_id AND r.order_item_id = i.id))`,
      space.id,
      order.id,
    );
    if (referenced) return conflict("order_items_have_dependencies");
    const category = oldItems[0]!.category_id;
    const amounts = { amount_cents: order.allocated_payment_cents, base_amount_cents: order.allocated_base_cents };
    db.run(
      `DELETE FROM source_record_links WHERE space_id = ? AND order_item_id IN
       (SELECT id FROM order_items WHERE space_id = ? AND order_id = ?)`,
      space.id,
      space.id,
      order.id,
    );
    db.run("DELETE FROM order_items WHERE space_id = ? AND order_id = ?", space.id, order.id);
    insertSkusInTx(db, space.id, order.id, replacements, category, amounts, now, row.import_batch_id, "reconciled");
    db.run(
      `UPDATE orders SET merchant_name = COALESCE(?,merchant_name), external_order_no = COALESCE(?,external_order_no),
         subtotal_cents = ?, version = version + 1, updated_at = ? WHERE space_id = ? AND id = ?`,
      row.counterparty_name,
      row.merchant_order_no,
      safeMinorUnits(total(replacements.map((item) => item.gross_order_cents))),
      now,
      space.id,
      order.id,
    );
    db.run(
      "UPDATE payments SET detail_status = 'detailed', version = version + 1, updated_at = ? WHERE space_id = ? AND id = ?",
      now,
      space.id,
      payment.id,
    );
    return {
      targets: [
        ...targets,
        { type: "order", id: order.id },
        ...replacements.map((item): Target => ({ type: "order_item", id: item.id })),
      ],
    };
  }

  if (
    incompatibleFunding(current, row, data) ||
    current.some((p, i) => p.settled || details[i]!.legs.length !== 1 || details[i]!.legs[0]!.funding_account_id !== p.funding_account_id)
  ) {
    return conflict("incompatible_funding_legs");
  }
  const original = total(current.map((p) => p.funding));
  const promo = original - BigInt(row.amount_cents);
  if (promo < 0n) return conflict("bank_debit_exceeds_funding");
  const cuts = shares(safeMinorUnits(promo), current.map((p) => p.funding), current.map((p) => p.id));
  const net = current.map((p, i) => p.funding - cuts[i]!);
  const actual = data.base_amount_cents == null ? null : integer(data.base_amount_cents, 0);
  if (row.currency === space.base_currency && actual !== null && actual !== row.amount_cents) {
    return conflict("invalid_bank_base_amount");
  }
  const actualShares = actual === null ? null : shares(actual, net, current.map((p) => p.id));

  // Pre-validate frozen items before mutating anything.
  for (const [i, payment] of current.entries()) {
    const { orders, items } = details[i]!;
    const amount = net[i]!;
    const base =
      actualShares?.[i] ??
      (payment.currency === space.base_currency
        ? amount
        : payment.amount_cents > 0
          ? safeMinorUnits(
              (BigInt(amount) * BigInt(payment.base_amount_cents) + BigInt(payment.amount_cents) / 2n) /
                BigInt(payment.amount_cents),
            )
          : payment.base_amount_cents);
    const weights = items.map((item) => item.allocated_payment_cents || item.gross_order_cents);
    const ids = items.map((item) => item.id);
    const paymentShares = shares(amount, weights, ids);
    const baseShares = shares(base, weights, ids);
    for (const [index, item] of items.entries()) {
      if (!item.allocation_frozen) continue;
      const order = orders.find((o) => o.id === item.order_id)!;
      const paid = paymentShares[index]!;
      const originalCurrency =
        order.order_to_payment_rate_num && order.order_to_payment_rate_den
          ? safeMinorUnits(
              (BigInt(paid) * BigInt(order.order_to_payment_rate_den) + BigInt(order.order_to_payment_rate_num) / 2n) /
                BigInt(order.order_to_payment_rate_num),
            )
          : paid;
      const confirmed = approval?.allocations;
      if (
        !allowFrozen ||
        !confirmed ||
        confirmed.itemId !== item.id ||
        confirmed.order !== originalCurrency ||
        confirmed.payment !== paid ||
        confirmed.base !== baseShares[index]
      ) {
        return conflict("allocation_frozen");
      }
    }
  }

  for (const [i, payment] of current.entries()) {
    const { orders, items, legs } = details[i]!;
    const cut = cuts[i]!;
    const amount = net[i]!;
    const base =
      actualShares?.[i] ??
      (payment.currency === space.base_currency
        ? amount
        : payment.amount_cents > 0
          ? safeMinorUnits(
              (BigInt(amount) * BigInt(payment.base_amount_cents) + BigInt(payment.amount_cents) / 2n) /
                BigInt(payment.amount_cents),
            )
          : payment.base_amount_cents);
    const legCuts = shares(cut, legs.map((leg) => leg.amount_cents), legs.map((leg) => leg.id));
    const legNet = legs.map((leg, index) => leg.amount_cents - legCuts[index]!);
    const legBase = shares(base, legNet, legs.map((leg) => leg.id));
    const surviving = legs.filter((_leg, index) => legNet[index]! > 0);
    for (const [index, leg] of legs.entries()) {
      if (legNet[index] === 0) {
        db.run("DELETE FROM payment_legs WHERE space_id = ? AND id = ?", space.id, leg.id);
      } else {
        db.run(
          "UPDATE payment_legs SET amount_cents = ?, base_amount_cents = ?, updated_at = ? WHERE space_id = ? AND id = ?",
          legNet[index]!,
          legBase[index]!,
          now,
          space.id,
          leg.id,
        );
      }
    }
    if (cut) {
      insertRow(db, "payment_legs", {
        id: crypto.randomUUID(),
        space_id: space.id,
        payment_id: payment.id,
        leg_type: "bank_promo",
        amount_cents: cut,
        base_amount_cents: payment.currency === space.base_currency ? cut : null,
        created_at: now,
        updated_at: now,
      });
    }
    const actualFx = actual !== null && payment.currency !== space.base_currency;
    const storeRatio = actualFx && amount > 0 && base > 0;
    db.run(
      `UPDATE payments SET amount_cents = ?1, base_amount_cents = ?2, promo_unsplit = 0,
         platform_discount_cents = ?3, funding_account_id = ?4,
         fx_source = CASE WHEN ?5 THEN 'actual_settlement' ELSE fx_source END,
         fx_rate_num = CASE WHEN ?5 THEN ?6 ELSE fx_rate_num END, fx_rate_den = CASE WHEN ?5 THEN ?7 ELSE fx_rate_den END,
         updated_at = ?8, version = version + 1 WHERE space_id = ?9 AND id = ?10`,
      amount,
      base,
      safeMinorUnits(BigInt(payment.platform_discount_cents) + BigInt(cut)),
      surviving.length === 1 ? surviving[0]!.funding_account_id : null,
      Number(actualFx),
      storeRatio ? base : null,
      storeRatio ? amount : null,
      now,
      space.id,
      payment.id,
    );
    const weights = items.map((item) => item.allocated_payment_cents || item.gross_order_cents);
    const ids = items.map((item) => item.id);
    const paymentShares = shares(amount, weights, ids);
    const baseShares = shares(base, weights, ids);
    for (const [index, item] of items.entries()) {
      const order = orders.find((o) => o.id === item.order_id)!;
      const paid = paymentShares[index]!;
      const originalCurrency =
        order.order_to_payment_rate_num && order.order_to_payment_rate_den
          ? safeMinorUnits(
              (BigInt(paid) * BigInt(order.order_to_payment_rate_den) + BigInt(order.order_to_payment_rate_num) / 2n) /
                BigInt(order.order_to_payment_rate_num),
            )
          : paid;
      if (item.allocation_frozen) {
        const confirmed = approval!.allocations!;
        applyImportAllocationAdjustmentInTx(
          approval!.ctx,
          space.id,
          item.id,
          {
            allocated_order_cents: confirmed.order,
            allocated_payment_cents: confirmed.payment,
            allocated_base_cents: confirmed.base,
          },
          approval!.reason,
          now,
        );
      } else {
        db.run(
          `UPDATE order_items SET allocated_payment_cents = ?, allocated_base_cents = ?,
             allocated_order_cents = ?, version = version + 1, updated_at = ? WHERE space_id = ? AND id = ?`,
          paid,
          baseShares[index]!,
          originalCurrency,
          now,
          space.id,
          item.id,
        );
      }
    }
    assertPaymentFundingConservedInTx(db, space.id, payment.id, new AuthError(409, "import_batch_changed"));
    for (const order of orders) {
      db.run(
        `UPDATE orders SET allocated_payment_cents =
           (SELECT COALESCE(SUM(allocated_payment_cents),0) FROM order_items WHERE space_id = ?1 AND order_id = ?2),
           allocated_base_cents =
           (SELECT COALESCE(SUM(allocated_base_cents),0) FROM order_items WHERE space_id = ?1 AND order_id = ?2),
           version = version + 1, updated_at = ?3 WHERE space_id = ?1 AND id = ?2`,
        space.id,
        order.id,
        now,
      );
    }
  }
  return { targets };
}

function sourceScope(row: SourceRow, data: Record<string, unknown>) {
  const account = optionalText(data.source_account_id);
  return account ? JSON.stringify([row.source_platform, row.source_layer, account]) : null;
}

const SOURCE_SCOPE = `CASE WHEN json_extract(origin.planned_action_json, '$.data.source_account_id') IS NOT NULL
  THEN json_array(origin.source_platform, origin.source_layer,
    trim(json_extract(origin.planned_action_json, '$.data.source_account_id'), char(9,10,11,12,13,32))) END`;

export type RefundMatch = {
  source_scope: string | null;
  bank_reference?: string | null;
  bank_account?: string | null;
  id: string;
  channel_account_id: string | null;
  available: number;
  payment_id: string;
  order_id: string;
  external_order_no: string | null;
  external_payment_no: string | null;
  merchant_name: string;
  currency: string;
  remaining: number;
  detail_count: number;
  refund_hint: number;
  duplicate_refund_id: string | null;
};

export function projectRefundItems({ source, data, items }: DraftRow, plan: Plan, index: number) {
  if (plan.kind !== "purchase") return [];
  const amounts = shares(
    source.amount_cents,
    items.map((item) => item.gross_order_cents),
    items.map((_, i) => String(i).padStart(2, "0")),
  );
  return items.map((item, i) => ({
    id: item.id,
    payment_id: plan.targets[0]!.id,
    order_id: plan.targets[1]!.id,
    external_order_no: source.merchant_order_no,
    external_payment_no: source.external_trade_no,
    bank_reference: source.bank_ref_no,
    bank_account: optionalText(data.funding_account_id),
    source_scope: sourceScope(source, data),
    channel_account_id: optionalText(data.channel_account_id),
    merchant_name: source.counterparty_name ?? "账单导入",
    currency: source.currency,
    remaining: amounts[i]!,
    detail_count: items.length,
    duplicate_refund_id: null,
    paid_on: source.occurred_on,
    hint: /退款|refund/i.test(source.raw_status ?? ""),
    index,
  }));
}

export function priorRefundPlansInTx(
  db: LedgerDb,
  space: string,
  batch: string,
  purchases: SourceRow[],
  now: string,
) {
  const dates = new Map<string, string>();
  for (const row of purchases) {
    for (const key of purchaseKeys(row)) {
      if (!dates.has(key) || row.occurred_on < dates.get(key)!) dates.set(key, row.occurred_on);
    }
  }
  const collision = `EXISTS (SELECT 1 FROM refunds r JOIN json_each(?3) k ON k.key = r.original_external_order_no
    WHERE r.space_id = ?1 AND r.import_batch_id = ?2 AND r.id = json_extract(s.planned_action_json,'$.plan.targets[0].id')
      AND r.refunded_on >= k.value)`;
  const planned = `s.space_id = ?1 AND s.import_batch_id = ?2 AND s.direction = 'refund'
    AND json_extract(s.planned_action_json,'$.plan.refund_match.status') = 'matched'`;
  const params: [string, string, string] = [space, batch, JSON.stringify(Object.fromEntries(dates))];
  const groups = db.all<{ item_id: string | null; n: number; cents: number }>(
    `WITH plans AS MATERIALIZED (
      SELECT CASE WHEN ${collision} THEN NULL ELSE json_extract(s.planned_action_json,'$.plan.refund_match.item_id') END AS item_id,
        amount_cents FROM source_records s WHERE ${planned}
    ) SELECT item_id, COUNT(*) AS n, SUM(CASE WHEN item_id IS NOT NULL THEN amount_cents ELSE 0 END) AS cents
      FROM plans GROUP BY item_id`,
    ...params,
  );
  const reserved = new Map<string, number>();
  let withdrawn = 0;
  for (const group of groups) {
    if (group.item_id === null) withdrawn = group.n;
    else reserved.set(group.item_id, group.cents);
  }
  if (withdrawn) {
    db.run(
      `UPDATE source_records AS s SET
         planned_action_json = json_set(json_remove(planned_action_json, '$.plan.refund_match'), '$.plan.needs_review', json('true')),
         version = version + 1, updated_at = ?4 WHERE ${planned} AND ${collision}`,
      ...params,
      now,
    );
  }
  return { reserved, withdrawn };
}

export function previewRefund(
  row: DraftRow,
  index: number,
  rows: RefundMatch[],
  purchases: ReturnType<typeof projectRefundItems>,
  reserved: Map<string, number>,
) {
  const day = row.source.occurred_on;
  const channel = optionalText(row.data.channel_account_id);
  const since = new Date(Date.parse(day) - 180 * 86400000).toISOString().slice(0, 10);
  const projected = purchases
    .filter((p) => p.paid_on <= day)
    .map((p) => ({
      ...p,
      available: Number(p.index < index),
      refund_hint: Number(p.hint && p.paid_on >= since && (!channel || channel === p.channel_account_id)),
    }));
  const match = selectRefundMatch(
    row.source,
    row.data,
    [...rows, ...projected].map((item) => ({
      ...item,
      remaining: item.remaining - (reserved.get(item.id) ?? 0),
    })),
  );
  if (match.matched) {
    const id = match.matched.id;
    reserved.set(id, (reserved.get(id) ?? 0) + row.source.amount_cents);
  }
  return match;
}

// Drive each lookup from wanted(ref). Binary range [ref + "_", ref + "`") treats
// wildcard characters literally. JS checks the final normalized key for equality.
function externalIds(table: "orders" | "payments", field: "external_order_no" | "external_payment_no") {
  return `SELECT id FROM wanted CROSS JOIN ${table} WHERE space_id = ?1 AND ${field} = ref
    UNION SELECT id FROM wanted CROSS JOIN ${table} WHERE space_id = ?1
      AND ${field} >= ref || '_' AND ${field} < ref || char(96)
      AND rtrim(${field}, '0123456789') = ref || '_' AND substr(${field}, -1) != '_'
    UNION SELECT id FROM ${table} WHERE space_id = ?1 AND EXISTS (SELECT 1 FROM wanted)
      AND length(CAST(${field} AS BLOB)) != length(trim(${field}, char(9,10,11,12,13,32)))`;
}

const exactOrders = `${externalIds("orders", "external_order_no")}
  UNION SELECT id FROM orders INDEXED BY idx_orders_payment WHERE space_id = ?1 AND payment_id IN (
    ${externalIds("payments", "external_payment_no")})`;

const bankOrders = `SELECT id FROM orders INDEXED BY idx_orders_payment WHERE space_id = ?1 AND payment_id IN (
  SELECT id FROM payments WHERE space_id = ?1 AND external_payment_no = ?3
  UNION SELECT p.id FROM source_records s CROSS JOIN payments p
    WHERE s.space_id = ?1 AND s.bank_ref_no = ?3 AND p.space_id = ?1
      AND p.idempotency_key = 'import:' || s.id AND p.import_batch_id = s.import_batch_id)`;

// Expand only the targets linked to a refund hint, including unposted draft origins.
const hintedItems = `WITH hints AS MATERIALIZED (
    SELECT id, import_batch_id FROM source_records INDEXED BY idx_source_records_refund_hints WHERE space_id = ?1
      AND (raw_status LIKE '%退款%' OR raw_status LIKE '%refund%')
  ), links AS MATERIALIZED (
    SELECT l.payment_id, l.order_id, l.order_item_id FROM hints h CROSS JOIN source_record_links l
      WHERE l.space_id = ?1 AND l.source_record_id = h.id
  ), hinted_orders AS (
    SELECT order_id FROM links WHERE order_id IS NOT NULL
    UNION SELECT id FROM orders INDEXED BY idx_orders_payment WHERE space_id = ?1 AND payment_id IN (
      SELECT payment_id FROM links WHERE payment_id IS NOT NULL
      UNION SELECT p.id FROM hints h CROSS JOIN payments p WHERE p.space_id = ?1
        AND p.idempotency_key = 'import:' || h.id AND p.import_batch_id = h.import_batch_id
        AND p.reconcile_status = 'draft_import')
  )
  SELECT order_item_id AS id FROM links WHERE order_item_id IS NOT NULL
  UNION SELECT id FROM order_items INDEXED BY idx_order_items_order WHERE space_id = ?1 AND order_id IN hinted_orders`;

function exactRefundKey(item: RefundMatch, original: string, bank: boolean) {
  return bank
    ? item.bank_reference === original || item.external_payment_no === original
    : [item.external_payment_no, item.external_order_no].some((no) => externalOrderNo(no) === original);
}

export function queryRefundMatches(
  db: LedgerDb,
  space: string,
  row: SourceRow,
  data: Record<string, unknown>,
  projectedItems?: string[],
): RefundMatch[] {
  const original = refundOriginal(row, data);
  const channel = optionalText(data.channel_account_id);
  const bank = Boolean(data.bank_csv);
  function lookup(hint: boolean) {
    const items = hint ? hintedItems : `WITH wanted(ref) AS MATERIALIZED (SELECT ?3)
      SELECT id FROM order_items INDEXED BY idx_order_items_order WHERE space_id = ?1 AND order_id IN (${bank ? bankOrders : exactOrders})`;
    return db.all<RefundMatch>(
      `WITH candidates AS MATERIALIZED (${items})
       SELECT i.id, o.id AS order_id, p.id AS payment_id, o.external_order_no, p.channel_account_id,
        ${SOURCE_SCOPE} AS source_scope, origin.bank_ref_no AS bank_reference, p.funding_account_id AS bank_account,
        (i.reconcile_status != 'draft_import' OR ?7 IS NULL OR i.id IN (SELECT value FROM json_each(?7))) AS available,
        p.external_payment_no, o.merchant_name, o.currency, (SELECT COUNT(*) FROM order_items j
          WHERE j.space_id = i.space_id AND j.order_id = o.id) AS detail_count,
        i.allocated_order_cents - COALESCE((SELECT SUM(r.amount_cents) FROM refunds r
          WHERE r.space_id = i.space_id AND r.order_item_id = i.id AND r.reconcile_status != 'draft_import'),0) AS remaining,
        (SELECT r.id FROM refunds r WHERE r.space_id = i.space_id AND r.order_item_id = i.id
          AND r.external_refund_no = ?8 AND r.reconcile_status != 'draft_import') AS duplicate_refund_id,
        ${hint ? 1 : 0} AS refund_hint
        FROM candidates c CROSS JOIN order_items i ON i.space_id = ?1 AND i.id = c.id
        JOIN orders o ON o.space_id = i.space_id AND o.id = i.order_id
        JOIN payments p ON p.space_id = o.space_id AND p.id = o.payment_id
        LEFT JOIN source_records origin ON origin.space_id = p.space_id AND origin.import_batch_id = p.import_batch_id
          AND origin.id = substr(p.idempotency_key, 8) AND p.idempotency_key = 'import:' || origin.id
        WHERE i.space_id = ?1 AND p.paid_on <= ?2
          AND ((i.reconcile_status != 'draft_import' AND o.reconcile_status != 'draft_import' AND p.reconcile_status != 'draft_import')
            OR i.import_batch_id = ?9)
          ${hint ? `AND p.paid_on >= date(?2, '-180 days') AND (?4 IS NULL OR p.channel_account_id = ?4)
            AND o.currency = ?5 AND remaining >= ?6` : ""}`,
      space,
      row.occurred_on,
      original,
      channel,
      row.currency,
      row.amount_cents,
      projectedItems ? JSON.stringify(projectedItems) : null,
      optionalText(data.external_refund_no) ?? row.external_trade_no,
      row.import_batch_id,
    );
  }
  if (original) {
    const exact = lookup(false).filter((item) => exactRefundKey(item, original, bank));
    if (exact.length) return exact;
  }
  return merchantKey(row.counterparty_name) ? lookup(true) : [];
}

function selectRefundMatch(row: SourceRow, data: Record<string, unknown>, rows: RefundMatch[]) {
  const original = refundOriginal(row, data);
  const exact = original
    ? rows.filter((item) => exactRefundKey(item, original, Boolean(data.bank_csv)))
    : [];
  const channel = optionalText(data.channel_account_id);
  const scope = sourceScope(row, data);
  const compatible = (item: RefundMatch) =>
    item.source_scope === scope &&
    (!data.bank_csv || item.bank_account === data.destination_account_id) &&
    (!channel || !item.channel_account_id || item.channel_account_id === channel);
  const eligible = (item: RefundMatch) =>
    item.available && compatible(item) && item.currency === row.currency && item.remaining >= row.amount_cents;
  if (exact.length) {
    const duplicate = exact.find(
      (item) => compatible(item) && item.currency === row.currency && item.duplicate_refund_id,
    )?.duplicate_refund_id;
    if (duplicate) return { duplicate };
    if (exact.length === 1 && exact[0]!.detail_count === 1 && eligible(exact[0]!)) return { matched: exact[0] };
    const candidates = exact.filter((item) => eligible(item) && item.remaining === row.amount_cents);
    if (candidates.length === 1 && new Set(exact.map((item) => item.order_id)).size === 1) {
      return { candidate: candidates[0] };
    }
    return {};
  }
  const merchant = merchantKey(row.counterparty_name);
  const candidates = merchant
    ? rows.filter((item) => eligible(item) && item.refund_hint && merchantKey(item.merchant_name) === merchant)
    : [];
  if (candidates.length !== 1) return {};
  const candidate = candidates[0]!;
  return candidate.duplicate_refund_id ? { duplicate: candidate.duplicate_refund_id } : { candidate };
}

export function matchRefund(
  ctx: ActorContext,
  space: ActiveSpace,
  row: SourceRow,
  data: Record<string, unknown>,
  projectedItems: string[],
  preview: Plan["refund_match"],
) {
  const rows = queryRefundMatches(ctx.db, space.id, row, data, projectedItems);
  const match = selectRefundMatch(row, data, rows);
  if (match.matched && (preview?.status !== "matched" || preview.item_id !== match.matched.id)) {
    return { candidate: match.matched };
  }
  return match;
}

export function postRefundInTx(
  ctx: ActorContext,
  space: ActiveSpace,
  id: string,
  now: string,
  match: ReturnType<typeof matchRefund>,
): { needsReview: boolean; conflictTarget?: Target; reimbursements?: string[] } {
  if (match.duplicate) {
    return { needsReview: false, conflictTarget: { type: "refund", id: match.duplicate } };
  }
  if (match.matched) {
    try {
      const result = applyImportMatchedRefundInTx(ctx, space, id, match.matched.id);
      return {
        needsReview: false,
        reimbursements: result.affected_reimbursements.map(({ id: rid }) => rid),
      };
    } catch (error) {
      if (!(error instanceof AuthError) || error.code !== "external_refund_already_recorded") throw error;
      return { needsReview: false, conflictTarget: { type: "order_item", id: match.matched.id } };
    }
  }
  ctx.db.run(
    `UPDATE refunds SET match_status = ?, candidate_order_item_id = ?,
       reconcile_status = 'needs_review', version = version + 1, updated_at = ?
     WHERE space_id = ? AND id = ?`,
    match.candidate ? "candidate" : "unmatched",
    match.candidate?.id ?? null,
    now,
    space.id,
    id,
  );
  return { needsReview: true };
}

function purchaseKeys(row: SourceRow) {
  return [...new Set([externalOrderNo(row.merchant_order_no), externalOrderNo(row.external_trade_no)])].filter(
    (key): key is string => key !== null,
  );
}

export function historicalAmbiguity(db: LedgerDb, space: string, batch: string, purchases: SourceRow[]) {
  const keys = [...new Set(purchases.flatMap(purchaseKeys))];
  const ambiguousFrom = new Map<string, string>();
  if (!keys.length) return ambiguousFrom;
  const orders = db.all<{ external_order_no: string | null; external_payment_no: string | null; paid_on: string }>(
    `WITH wanted AS MATERIALIZED (
      SELECT value AS ref FROM json_each(?2) WHERE EXISTS (
        SELECT 1 FROM refunds r WHERE r.space_id = ?1 AND r.original_external_order_no = value
          AND r.match_status != 'matched' AND (r.reconcile_status = 'needs_review' OR r.import_batch_id = ?3)
          AND r.manually_edited_at IS NULL)
      )
      SELECT o.external_order_no, p.external_payment_no, p.paid_on
      FROM orders o JOIN payments p ON p.space_id = o.space_id AND p.id = o.payment_id
      WHERE o.space_id = ?1 AND o.id IN (${exactOrders})
        AND (o.reconcile_status != 'draft_import' OR o.import_batch_id = ?3)
        ORDER BY p.paid_on`,
    space,
    JSON.stringify(keys),
    batch,
  );
  const seen = new Set<string>();
  const requested = new Set(keys);
  for (const order of orders) {
    for (const key of new Set([externalOrderNo(order.external_order_no), externalOrderNo(order.external_payment_no)])) {
      if (!key || !requested.has(key)) continue;
      if (seen.has(key) && !ambiguousFrom.has(key)) ambiguousFrom.set(key, order.paid_on);
      seen.add(key);
    }
  }
  return ambiguousFrom;
}

export function proposeHistoricalRefundsInTx(
  db: LedgerDb,
  space: string,
  row: SourceRow,
  plan: Plan,
  now: string,
  ambiguousFrom: Map<string, string>,
  data: Record<string, unknown>,
): void {
  const items = plan.targets.filter((target) => target.type === "order_item");
  for (const key of purchaseKeys(row)) {
    const cutoff = ambiguousFrom.get(key) ?? null;
    if (cutoff) {
      db.run(
        `UPDATE refunds INDEXED BY idx_refunds_orig_order_no SET match_status = 'unmatched', candidate_order_item_id = NULL,
           version = version + 1, updated_at = ? WHERE space_id = ? AND original_external_order_no = ?
           AND match_status = 'candidate' AND reconcile_status = 'needs_review' AND manually_edited_at IS NULL
           AND refunded_on >= ? AND refunded_on >= ?`,
        now,
        space,
        key,
        cutoff,
        row.occurred_on,
      );
    }
    if (items.length !== 1 || (cutoff && cutoff <= row.occurred_on)) continue;
    db.run(
      `UPDATE refunds AS r INDEXED BY idx_refunds_orig_order_no SET match_status = 'candidate', candidate_order_item_id = ?1,
         version = version + 1, updated_at = ?2
       WHERE r.space_id = ?3 AND r.match_status = 'unmatched' AND r.reconcile_status = 'needs_review'
         AND r.manually_edited_at IS NULL AND r.original_external_order_no = ?4
         AND (?5 IS NULL OR r.refunded_on < ?5) AND r.currency = ?6 AND r.refunded_on >= ?7
         AND (r.channel_account_id IS NULL OR ?8 IS NULL OR r.channel_account_id = ?8)
         AND (SELECT ${SOURCE_SCOPE} FROM source_records origin
           WHERE origin.space_id = r.space_id AND origin.import_batch_id = r.import_batch_id
             AND origin.id = substr(r.idempotency_key, 8) AND r.idempotency_key = 'import:' || origin.id) IS ?9
         AND r.amount_cents <= (SELECT allocated_order_cents FROM order_items WHERE space_id = ?3 AND id = ?1)
           - COALESCE((SELECT SUM(amount_cents) FROM refunds WHERE space_id = ?3 AND order_item_id = ?1
             AND reconcile_status != 'draft_import'), 0)`,
      items[0]!.id,
      now,
      space,
      key,
      cutoff,
      row.currency,
      row.occurred_on,
      optionalText(data.channel_account_id),
      sourceScope(row, data),
    );
  }
}

export function linkReconciliationTargetsInTx(
  db: LedgerDb,
  space: string,
  row: SourceRow,
  targets: Target[],
  role: string,
  now: string,
): void {
  for (const target of targets) {
    linkSourceRecord(db, space, row.id, target, role, now);
  }
}
