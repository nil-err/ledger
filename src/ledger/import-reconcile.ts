import { legTotals, parsePaymentLegs, paymentFundingGuard } from "./payment-legs";
import { AuthError } from "../auth/identity";
import { batchGuardStatement } from "../platform/d1";
import { type ActiveSpace, type ActorContext } from "./dictionaries";
import {
  externalOrderNo, insert, LAYERS, link, merchantKey, optionalText, readSkus, shares, skuInserts, total,
  integer, refundOriginal, type DraftRow, type Plan, type SourceRow, type Target,
} from "./import-rows";
import { safeMinorUnits } from "./purchase-amounts";
import { planImportAllocationAdjustment, planImportMatchedRefund } from "./refunds";

type Payment = {
  id: string; version: number; currency: string; amount_cents: number; base_amount_cents: number;
  platform_discount_cents: number; platform_fee_cents: number; detail_status: string;
  funding_account_id: string | null; locked: string | null; authority: number | null; funding: number; settled: number;
};
type Order = {
  id: string; version: number; currency: string; external_order_no: string | null;
  allocated_payment_cents: number; allocated_base_cents: number;
  order_to_payment_rate_num: number | null; order_to_payment_rate_den: number | null;
};
type Item = { id: string; order_id: string; version: number; allocated_order_cents: number; allocated_payment_cents: number;
  gross_order_cents: number; category_id: string; allocation_frozen: number };
type Leg = { id: string; funding_account_id: string; amount_cents: number; base_amount_cents: number };

const FROZEN_ITEMS = `EXISTS (
  SELECT 1 FROM order_items i JOIN orders o ON o.space_id = i.space_id AND o.id = i.order_id
  WHERE o.space_id = p.space_id AND o.payment_id = p.id AND i.allocation_frozen = 1
)`;

const LOCK_REASON = `CASE WHEN ${FROZEN_ITEMS} THEN 'allocation_frozen'
  WHEN p.manually_edited_at IS NOT NULL OR EXISTS (
    SELECT 1 FROM orders o WHERE o.space_id = p.space_id AND o.payment_id = p.id AND o.manually_edited_at IS NOT NULL
  ) OR EXISTS (
    SELECT 1 FROM order_items i JOIN orders o ON o.space_id = i.space_id AND o.id = i.order_id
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
  // Only a single funding leg covering the debit can settle an existing payment.
  // An explicit split must never fall back to the original payment's account.
  const { fundingAccountId, amount, funding } = legTotals(legs);
  if (funding.length > 1) {
    // A split is evidence for duplicate review, never for automatic calibration.
    return { account: null, incompatible: true, splitAccounts: funding.map(leg => leg.funding_account_id) };
  }
  if (!fundingAccountId || amount !== BigInt(row.amount_cents) || (account && account !== fundingAccountId)) {
    return { account: null, incompatible: true };
  }
  return { account: fundingAccountId, incompatible: false };
}

const PAYMENT_CANDIDATE_LIMIT = 33;

export function matchPaymentQuery(db: D1Database, space: string, row: DraftRow, eventKey: string) {
  if (row.source.direction !== "expense") return null;
  const { sql, bindings } = paymentCandidates(space, row.source, row.data, eventKey);
  return db.prepare(sql).bind(...bindings);
}

function paymentCandidates(space: string, source: SourceRow, data: Record<string, unknown>, eventKey: string | null) {
  const funding = source.source_layer === "bank_statement" ? bankFunding(source, data) : null;
  const sql = `SELECT ${PAYMENT_COLUMNS},
    CASE WHEN ?10 IS NOT NULL THEN (SELECT json_group_array(o.merchant_name) FROM orders o
      WHERE o.space_id = p.space_id AND o.payment_id = p.id) END AS split_merchants, (
    p.external_payment_no IN (?1, ?2, ?3) OR EXISTS (
      SELECT 1 FROM orders o WHERE o.space_id = p.space_id AND o.payment_id = p.id AND o.external_order_no IN (?1, ?2)
    ) OR EXISTS (
      SELECT 1 FROM source_record_links l JOIN source_records s ON s.space_id = l.space_id AND s.id = l.source_record_id
      WHERE l.space_id = p.space_id AND l.payment_id = p.id AND l.link_role IN ('primary','enrichment','settlement_calibration')
      AND (s.bank_ref_no = ?3 OR s.external_trade_no IN (?1, ?2) OR s.merchant_order_no IN (?1, ?2))
    )
  ) AS exact_match FROM payments p WHERE p.space_id = ?4 AND p.reconcile_status != 'draft_import'
    -- Within one payer feed, a merchant number cannot override distinct event identities.
    AND (?11 != 'payer_channel' OR NOT EXISTS (
      SELECT 1 FROM source_record_links l JOIN source_records s ON s.space_id = l.space_id AND s.id = l.source_record_id
      WHERE l.space_id = p.space_id AND l.payment_id = p.id AND l.link_role IN ('primary','enrichment')
        AND s.source_layer = ?11 AND s.source_platform = ?12 AND s.source_event_key IS NOT ?13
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
  const bindings = [source.external_trade_no, source.merchant_order_no, data.bank_csv ? null : source.bank_ref_no, space, funding?.account ?? null,
      source.occurred_on, source.currency, source.occurred_at?.slice(0, 19) ?? null, source.amount_cents,
      funding?.splitAccounts ? JSON.stringify(funding.splitAccounts) : null,
      source.source_layer, source.source_platform, eventKey, ...(data.bank_csv ? [data.source_account_id, source.bank_ref_no] : [])];
  return { sql, bindings };
}

type PaymentCandidate = Payment & { exact_match: number | null; split_merchants: string | null };

// Without a common identifier, even a unique time/amount match can only
// suggest a duplicate. Keep the existing split-merchant eligibility filter.
function bankReviewCandidates(rows: PaymentCandidate[], row: SourceRow) {
  if (!rows[0]?.split_merchants) return rows;
  const merchant = merchantKey(row.counterparty_name);
  return rows.filter(p => merchant
    ? (JSON.parse(p.split_merchants!) as string[]).some(name => merchantKey(name) === merchant)
    : Boolean(row.occurred_at));
}

function incompatibleFunding(payments: Payment[], row: SourceRow, data: Record<string, unknown>) {
  const funding = bankFunding(row, data);
  if (funding.incompatible) return true;
  const account = funding.account ?? payments[0]?.funding_account_id;
  return !account || payments.some(p => p.currency !== row.currency || p.funding !== p.amount_cents ||
    p.funding_account_id !== account);
}

export function planExisting(row: SourceRow, candidates: PaymentCandidate[], data: Record<string, unknown>): Plan | null {
  if (row.source_layer === "bank_statement" && data.bank_csv) {
    // The CSV adapter never authorizes calibration, even for an exact match.
    const exact = candidates.filter(p => p.exact_match);
    const hit = exact[0];
    if (!candidates.length && data.bank_csv !== "linked") return null;
    if (candidates.length <= PAYMENT_CANDIDATE_LIMIT && exact.length === 1 && hit && !hit.locked &&
        hit.funding === row.amount_cents && !incompatibleFunding(exact, row, data) &&
        (data.bank_csv !== "linked" || data.evidence_target === hit.id)) {
      return { kind: "linked", targets: [{ type: "payment", id: hit.id }], versions: { [hit.id]: hit.version } };
    }
    return { kind: "revision", targets: [], lock: hit?.locked ?? "bank_evidence_conflict" };
  }
  if (!candidates.length) return null;
  // Check overflow before selecting exact matches or filtering merchants.
  // A partial set must never be used as the basis for allocating a promotion.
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

export function newBankPaymentGuard(db: D1Database, space: string, row: SourceRow, data: Record<string, unknown>) {
  const { sql, bindings } = paymentCandidates(space, row, data, null);
  return batchGuardStatement(db, `NOT EXISTS (${sql})`, bindings);
}

export async function currentBankPayment(db: D1Database, space: string, row: SourceRow, data: Record<string, unknown>) {
  const { sql, bindings } = paymentCandidates(space, row, data, null);
  return planExisting(row, (await db.prepare(sql).bind(...bindings).all<PaymentCandidate>()).results, data);
}

function paymentGuard(db: D1Database, space: string, payment: Payment, force: boolean, auditFrozen: boolean) {
  return batchGuardStatement(db, `EXISTS (SELECT 1 FROM payments p WHERE p.space_id = ? AND p.id = ?
    AND p.version = ? AND p.reconcile_status != 'draft_import' ${auditFrozen ? "" : force ? `AND NOT ${FROZEN_ITEMS}` : `AND (${LOCK_REASON}) IS NULL`})`,
    [space, payment.id, payment.version]);
}

async function paymentDetails(db: D1Database, space: string, id: string) {
  const [orders, items, legs] = await db.batch([
    db.prepare("SELECT * FROM orders WHERE space_id = ? AND payment_id = ? ORDER BY id").bind(space, id),
    db.prepare(`SELECT i.* FROM order_items i JOIN orders o ON o.space_id = i.space_id AND o.id = i.order_id
      WHERE o.space_id = ? AND o.payment_id = ? ORDER BY i.id`).bind(space, id),
    db.prepare(`SELECT * FROM payment_legs WHERE space_id = ? AND payment_id = ? AND leg_type = 'funding_account' ORDER BY id`).bind(space, id),
  ]);
  return { orders: orders!.results as Order[], items: items!.results as Item[], legs: legs!.results as Leg[] };
}

export async function prepareEnrichment(
  db: D1Database, space: ActiveSpace, row: SourceRow, plan: Plan, data: Record<string, unknown>, now: string,
  approval?: { ctx: ActorContext; paymentVersion: number; reason: string; allocations?: {
    order: number; payment: number; base: number; itemId: string;
  } },
): Promise<{ statements: D1PreparedStatement[]; targets: Target[]; conflict?: string }> {
  const targets = plan.targets;
  const conflict = (reason: string) => ({ statements: [], targets, conflict: reason });
  const allowFrozen = Boolean(approval?.allocations && plan.kind === "bank" && targets.length === 1);
  const overridesLock = (reason: string) => Boolean(approval) &&
    (reason === "manually_edited" || (reason === "allocation_frozen" && allowFrozen));
  if (plan.lock && !overridesLock(plan.lock)) return conflict(plan.lock);
  const guards: D1PreparedStatement[] = [];
  let payments: (Payment | undefined)[];
  if (plan.kind === "bank") {
    // A new payment can join a group without changing any planned version.
    // Recheck old drafts too, then guard the same set inside the write batch.
    const { sql, bindings } = paymentCandidates(space.id, row, data, null);
    const candidates = (await db.prepare(sql).bind(...bindings).all<PaymentCandidate>()).results;
    if (candidates.length > PAYMENT_CANDIDATE_LIMIT) {
      return { statements: [], targets: [], conflict: "payment_candidates_truncated" };
    }
    const exact = candidates.filter(p => p.exact_match);
    if (!exact.length || exact.length !== targets.length || exact.some(p => !targets.some(t => t.id === p.id))) {
      return { statements: [], targets: [], conflict: "ambiguous_payment_match" };
    }
    payments = exact;
    guards.push(batchGuardStatement(db, `(SELECT COUNT(*) <= ${PAYMENT_CANDIDATE_LIMIT}
      AND json_group_array(id ORDER BY id) FILTER (WHERE exact_match) = ?14 FROM (${sql}))`,
      [...bindings, JSON.stringify(exact.map(p => p.id).sort())]));
  } else {
    payments = (await db.batch(targets.map((p) => db.prepare(`SELECT ${PAYMENT_COLUMNS} FROM payments p
      WHERE p.space_id = ? AND p.id = ? AND p.reconcile_status != 'draft_import'`).bind(space.id, p.id))))
      .map((result) => result.results[0] as Payment | undefined);
  }
  for (const payment of payments) {
    if (!payment) return conflict("payment_missing");
    if (payment.locked && !overridesLock(payment.locked)) return conflict(payment.locked);
    if (payment.version !== (approval && targets.length === 1 ? approval.paymentVersion : plan.versions?.[payment.id])) {
      return conflict("payment_version_changed");
    }
  }
  const current = payments as Payment[];
  guards.push(...current.map((p) => paymentGuard(db, space.id, p, !!approval, allowFrozen && p.locked === "allocation_frozen")));
  const details = await Promise.all(current.map((p) => paymentDetails(db, space.id, p.id)));
  for (const [index, { orders, items }] of details.entries()) {
    const id = current[index]!.id;
    guards.push(batchGuardStatement(db, `?3 = (SELECT json_group_array(json_array(id, version)) FROM (
      SELECT id, version FROM orders WHERE space_id = ?1 AND payment_id = ?2 ORDER BY id
    )) AND ?4 = (SELECT json_group_array(json_array(id, version, allocation_frozen)) FROM (
      SELECT i.id, i.version, i.allocation_frozen FROM order_items i JOIN orders o ON o.space_id = i.space_id AND o.id = i.order_id
      WHERE o.space_id = ?1 AND o.payment_id = ?2 ORDER BY i.id
    ))`, [space.id, id, JSON.stringify(orders.map((order) => [order.id, order.version])),
      JSON.stringify(items.map((item) => [item.id, item.version, item.allocation_frozen]))]));
  }
  if (plan.kind === "detail") {
    const payment = current[0]!;
    const { orders, items } = details[0]!;
    const exactOrders = orders.filter((entry) => entry.external_order_no !== null &&
      [row.merchant_order_no, row.external_trade_no].includes(entry.external_order_no));
    const order = orders.length === 1 ? orders[0] : exactOrders.length === 1 ? exactOrders[0] : null;
    const oldItems = items.filter((item) => item.order_id === order?.id);
    if (!order || !oldItems.length || order.currency !== payment.currency) {
      return conflict("ambiguous_order_detail");
    }
    const replacements = readSkus(data, row);
    const referenced = await db.prepare(`SELECT 1 FROM order_items i WHERE i.space_id = ? AND i.order_id = ?
      AND (EXISTS (SELECT 1 FROM refunds r WHERE r.space_id = i.space_id AND i.id IN (r.order_item_id,r.candidate_order_item_id))
        OR EXISTS (SELECT 1 FROM reimbursement_items r WHERE r.space_id = i.space_id AND r.order_item_id = i.id)
        OR EXISTS (SELECT 1 FROM incomes r WHERE r.space_id = i.space_id AND r.linked_order_item_id = i.id)
        OR EXISTS (SELECT 1 FROM allocation_adjustments r WHERE r.space_id = i.space_id AND r.order_item_id = i.id)
        OR EXISTS (SELECT 1 FROM file_links r WHERE r.space_id = i.space_id AND r.order_item_id = i.id)
        OR EXISTS (SELECT 1 FROM upload_tickets r WHERE r.space_id = i.space_id AND r.order_item_id = i.id))`)
      .bind(space.id, order.id).first();
    if (referenced) return conflict("order_items_have_dependencies");
    const category = oldItems[0]!.category_id;
    const amounts = { amount_cents: order.allocated_payment_cents, base_amount_cents: order.allocated_base_cents };
    return { targets: [...targets, { type: "order", id: order.id },
      ...replacements.map((item): Target => ({ type: "order_item", id: item.id }))], statements: [
      ...guards,
      db.prepare(`DELETE FROM source_record_links WHERE space_id = ? AND order_item_id IN
        (SELECT id FROM order_items WHERE space_id = ? AND order_id = ?)`).bind(space.id, space.id, order.id),
      db.prepare("DELETE FROM order_items WHERE space_id = ? AND order_id = ?").bind(space.id, order.id),
      ...skuInserts(db, space.id, order.id, replacements, category, amounts, now, row.import_batch_id, "reconciled"),
      db.prepare(`UPDATE orders SET merchant_name = COALESCE(?,merchant_name), external_order_no = COALESCE(?,external_order_no),
        subtotal_cents = ?, version = version + 1, updated_at = ? WHERE space_id = ? AND id = ?`)
        .bind(row.counterparty_name, row.merchant_order_no, safeMinorUnits(total(replacements.map((item) => item.gross_order_cents))),
          now, space.id, order.id),
      db.prepare(`UPDATE payments SET detail_status = 'detailed', version = version + 1, updated_at = ?
        WHERE space_id = ? AND id = ?`).bind(now, space.id, payment.id),
    ] };
  }

  if (incompatibleFunding(current, row, data) || current.some((p, i) => p.settled ||
    details[i]!.legs.length !== 1 || details[i]!.legs[0]!.funding_account_id !== p.funding_account_id)) {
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
  const statements = [...guards];
  for (const [i, payment] of current.entries()) {
    const { orders, items, legs } = details[i]!;
    const cut = cuts[i]!;
    const amount = net[i]!;
    const base = actualShares?.[i] ?? (payment.currency === space.base_currency ? amount :
      payment.amount_cents > 0 ? safeMinorUnits((BigInt(amount) * BigInt(payment.base_amount_cents) +
        BigInt(payment.amount_cents) / 2n) / BigInt(payment.amount_cents)) : payment.base_amount_cents);
    const legCuts = shares(cut, legs.map((leg) => leg.amount_cents), legs.map((leg) => leg.id));
    const legNet = legs.map((leg, index) => leg.amount_cents - legCuts[index]!);
    const legBase = shares(base, legNet, legs.map((leg) => leg.id));
    const surviving = legs.filter((_leg, index) => legNet[index]! > 0);
    for (const [index, leg] of legs.entries()) {
      statements.push(legNet[index] === 0
        ? db.prepare("DELETE FROM payment_legs WHERE space_id = ? AND id = ?").bind(space.id, leg.id)
        : db.prepare(`UPDATE payment_legs SET amount_cents = ?, base_amount_cents = ?, updated_at = ? WHERE space_id = ? AND id = ?`)
          .bind(legNet[index], legBase[index], now, space.id, leg.id));
    }
    if (cut) statements.push(insert(db, "payment_legs", { id: crypto.randomUUID(), space_id: space.id,
      payment_id: payment.id, leg_type: "bank_promo", amount_cents: cut, base_amount_cents: payment.currency === space.base_currency ? cut : null,
      created_at: now, updated_at: now }));
    const actualFx = actual !== null && payment.currency !== space.base_currency;
    const storeRatio = actualFx && amount > 0 && base > 0;
    statements.push(db.prepare(`UPDATE payments SET amount_cents = ?1, base_amount_cents = ?2, promo_unsplit = 0,
      platform_discount_cents = ?3, funding_account_id = ?4,
      fx_source = CASE WHEN ?5 THEN 'actual_settlement' ELSE fx_source END,
      fx_rate_num = CASE WHEN ?5 THEN ?6 ELSE fx_rate_num END, fx_rate_den = CASE WHEN ?5 THEN ?7 ELSE fx_rate_den END,
      updated_at = ?8, version = version + 1 WHERE space_id = ?9 AND id = ?10`)
      .bind(amount, base, safeMinorUnits(BigInt(payment.platform_discount_cents) + BigInt(cut)),
        surviving.length === 1 ? surviving[0]!.funding_account_id : null, Number(actualFx),
        storeRatio ? base : null, storeRatio ? amount : null, now, space.id, payment.id));
    const weights = items.map((item) => item.allocated_payment_cents || item.gross_order_cents);
    const ids = items.map((item) => item.id);
    const paymentShares = shares(amount, weights, ids);
    const baseShares = shares(base, weights, ids);
    for (const [index, item] of items.entries()) {
      const order = orders.find((o) => o.id === item.order_id)!;
      const paid = paymentShares[index]!;
      const originalCurrency = order.order_to_payment_rate_num && order.order_to_payment_rate_den
        ? safeMinorUnits((BigInt(paid) * BigInt(order.order_to_payment_rate_den) +
          BigInt(order.order_to_payment_rate_num) / 2n) / BigInt(order.order_to_payment_rate_num)) : paid;
      if (item.allocation_frozen) {
        const confirmed = approval?.allocations;
        if (!allowFrozen || !confirmed || confirmed.itemId !== item.id || confirmed.order !== originalCurrency ||
          confirmed.payment !== paid || confirmed.base !== baseShares[index]) return conflict("allocation_frozen");
        statements.push(...await planImportAllocationAdjustment(approval!.ctx, space.id, item.id, {
          allocated_order_cents: confirmed.order, allocated_payment_cents: confirmed.payment, allocated_base_cents: confirmed.base,
        }, approval!.reason, now));
      } else {
        statements.push(db.prepare(`UPDATE order_items SET allocated_payment_cents = ?, allocated_base_cents = ?,
          allocated_order_cents = ?, version = version + 1, updated_at = ? WHERE space_id = ? AND id = ?`)
          .bind(paid, baseShares[index], originalCurrency, now, space.id, item.id));
      }
    }
    statements.push(paymentFundingGuard(db, space.id, payment.id));
    for (const order of orders) {
      statements.push(db.prepare(`UPDATE orders SET allocated_payment_cents =
        (SELECT COALESCE(SUM(allocated_payment_cents),0) FROM order_items WHERE space_id = ?1 AND order_id = ?2),
        allocated_base_cents =
        (SELECT COALESCE(SUM(allocated_base_cents),0) FROM order_items WHERE space_id = ?1 AND order_id = ?2),
        version = version + 1, updated_at = ?3 WHERE space_id = ?1 AND id = ?2`).bind(space.id, order.id, now));
    }
  }
  return { targets, statements };
}

// The source of the original purchase is authoritative. Later linked or
// conflicting observations with the same number cannot confer ownership.
function sourceScope(row: SourceRow, data: Record<string, unknown>) {
  const account = optionalText(data.source_account_id);
  return account ? JSON.stringify([row.source_platform, row.source_layer, account]) : null;
}

const SOURCE_SCOPE = `CASE WHEN json_extract(origin.planned_action_json, '$.data.source_account_id') IS NOT NULL
  THEN json_array(origin.source_platform, origin.source_layer,
    trim(json_extract(origin.planned_action_json, '$.data.source_account_id'), char(9,10,11,12,13,32))) END`;

type RefundMatch = {
  source_scope: string | null; bank_reference?: string | null; bank_account?: string | null;
  id: string; channel_account_id: string | null; available: number; payment_id: string; order_id: string;
  external_order_no: string | null;
  external_payment_no: string | null; merchant_name: string; currency: string; remaining: number;
  detail_count: number; refund_hint: number; duplicate_refund_id: string | null;
};

// Draft purchases in this chunk do not yet exist in D1. Use the same allocation
// and order identifiers as skuInserts, including all siblings for uniqueness.
export function projectRefundItems({ source, data, items }: DraftRow, plan: Plan, index: number) {
  if (plan.kind !== "purchase") return [];
  const amounts = shares(source.amount_cents, items.map(item => item.gross_order_cents),
    items.map((_, i) => String(i).padStart(2, "0")));
  return items.map((item, i) => ({
    id: item.id, payment_id: plan.targets[0]!.id, order_id: plan.targets[1]!.id,
    external_order_no: source.merchant_order_no, external_payment_no: source.external_trade_no,
    bank_reference: source.bank_ref_no, bank_account: optionalText(data.funding_account_id),
    source_scope: sourceScope(source, data), channel_account_id: optionalText(data.channel_account_id),
    merchant_name: source.counterparty_name ?? "账单导入",
    currency: source.currency, remaining: amounts[i]!, detail_count: items.length, duplicate_refund_id: null,
    paid_on: source.occurred_on, hint: /退款|refund/i.test(source.raw_status ?? ""), index,
  }));
}

// A later chunk may introduce a second original for a previously planned
// refund. Release the reservation before projecting more refunds in this chunk.
export async function priorRefundPlans(db: D1Database, space: string, batch: string, purchases: SourceRow[], now: string) {
  const dates = new Map<string, string>();
  for (const row of purchases) for (const key of purchaseKeys(row)) {
    if (!dates.has(key) || row.occurred_on < dates.get(key)!) dates.set(key, row.occurred_on);
  }
  const collision = `EXISTS (SELECT 1 FROM refunds r JOIN json_each(?3) k ON k.key = r.original_external_order_no
    WHERE r.space_id = ?1 AND r.import_batch_id = ?2 AND r.id = json_extract(s.planned_action_json,'$.plan.targets[0].id')
      AND r.refunded_on >= k.value)`;
  const planned = `s.space_id = ?1 AND s.import_batch_id = ?2 AND s.direction = 'refund'
    AND json_extract(s.planned_action_json,'$.plan.refund_match.status') = 'matched'`;
  const params = [space, batch, JSON.stringify(Object.fromEntries(dates))];
  const groups = await db.prepare(`WITH plans AS MATERIALIZED (
    SELECT CASE WHEN ${collision} THEN NULL ELSE json_extract(s.planned_action_json,'$.plan.refund_match.item_id') END AS item_id,
      amount_cents FROM source_records s WHERE ${planned}
  ) SELECT item_id, COUNT(*) AS n, SUM(CASE WHEN item_id IS NOT NULL THEN amount_cents ELSE 0 END) AS cents
    FROM plans GROUP BY item_id`)
    .bind(...params).all<{ item_id: string | null; n: number; cents: number }>();
  const reserved = new Map<string, number>();
  let withdrawn = 0;
  for (const group of groups.results) {
    if (group.item_id === null) withdrawn = group.n;
    else reserved.set(group.item_id, group.cents);
  }
  const statements = withdrawn ? [db.prepare(`UPDATE source_records AS s SET
    planned_action_json = json_set(json_remove(planned_action_json, '$.plan.refund_match'), '$.plan.needs_review', json('true')),
    version = version + 1, updated_at = ?4 WHERE ${planned} AND ${collision}`).bind(...params, now)] : [];
  return { reserved, withdrawn, statements };
}

export function previewRefund(row: DraftRow, index: number, rows: RefundMatch[],
  purchases: ReturnType<typeof projectRefundItems>, reserved: Map<string, number>) {
  const day = row.source.occurred_on;
  const channel = optionalText(row.data.channel_account_id);
  const since = new Date(Date.parse(day) - 180 * 86400000).toISOString().slice(0, 10);
  const projected = purchases.filter(p => p.paid_on <= day).map(p => ({
    ...p, available: Number(p.index < index),
    refund_hint: Number(p.hint && p.paid_on >= since && (!channel || channel === p.channel_account_id)),
  }));
  const match = selectRefundMatch(row.source, row.data, [...rows, ...projected].map(item => ({
    ...item, remaining: item.remaining - (reserved.get(item.id) ?? 0),
  })));
  if (match.matched) {
    const id = match.matched.id;
    reserved.set(id, (reserved.get(id) ?? 0) + row.source.amount_cents);
  }
  return match;
}

// SQLite cannot perform NFKC. Both directions retain a superset for JS to verify.
function originalKeyPredicate(key: "?3" | "k.ref") {
  return `o.external_order_no = ${key} OR p.external_payment_no = ${key}
        -- UTF-8 byte count differs from trimmed character count for non-ASCII or padded keys.
        -- Keep these for externalOrderNo's NFKC + trim before deciding uniqueness.
        OR length(CAST(o.external_order_no AS BLOB)) != length(trim(o.external_order_no, char(9,10,11,12,13,32)))
        OR length(CAST(p.external_payment_no AS BLOB)) != length(trim(p.external_payment_no, char(9,10,11,12,13,32)))
        OR (rtrim(o.external_order_no, '0123456789') = ${key} || '_' AND substr(o.external_order_no, -1) != '_')
        OR (rtrim(p.external_payment_no, '0123456789') = ${key} || '_' AND substr(p.external_payment_no, -1) != '_')`;
}

export function refundMatchQuery(
  db: D1Database, space: string, row: SourceRow, data: Record<string, unknown>, projectedItems?: string[],
) {
  const original = refundOriginal(row, data);
  const channel = optionalText(data.channel_account_id);
  return db.prepare(`SELECT i.id, o.id AS order_id, p.id AS payment_id, o.external_order_no, p.channel_account_id,
    ${SOURCE_SCOPE} AS source_scope, origin.bank_ref_no AS bank_reference, p.funding_account_id AS bank_account,
    (i.reconcile_status != 'draft_import' OR ?7 IS NULL OR i.id IN (SELECT value FROM json_each(?7))) AS available,
    p.external_payment_no, o.merchant_name, o.currency, (SELECT COUNT(*) FROM order_items j
      WHERE j.space_id = i.space_id AND j.order_id = o.id) AS detail_count,
    i.allocated_order_cents - COALESCE((SELECT SUM(r.amount_cents) FROM refunds r
      WHERE r.space_id = i.space_id AND r.order_item_id = i.id AND r.reconcile_status != 'draft_import'),0) AS remaining,
    (SELECT r.id FROM refunds r WHERE r.space_id = i.space_id AND r.order_item_id = i.id
      AND r.external_refund_no = ?8 AND r.reconcile_status != 'draft_import') AS duplicate_refund_id,
    (p.paid_on >= date(?2, '-180 days') AND (?4 IS NULL OR p.channel_account_id = ?4)
      AND (EXISTS (SELECT 1 FROM source_record_links l JOIN source_records s ON s.space_id = l.space_id AND s.id = l.source_record_id
      WHERE s.space_id = i.space_id AND (l.payment_id = p.id OR l.order_id = o.id OR l.order_item_id = i.id)
      AND (s.raw_status LIKE '%退款%' OR s.raw_status LIKE '%refund%'))
      OR (p.reconcile_status = 'draft_import' AND
        (origin.raw_status LIKE '%退款%' OR origin.raw_status LIKE '%refund%')))) AS refund_hint
    FROM order_items i JOIN orders o ON o.space_id = i.space_id AND o.id = i.order_id
    JOIN payments p ON p.space_id = o.space_id AND p.id = o.payment_id
    LEFT JOIN source_records origin ON origin.space_id = p.space_id AND origin.import_batch_id = p.import_batch_id
      AND origin.id = substr(p.idempotency_key, 8) AND p.idempotency_key = 'import:' || origin.id
    WHERE i.space_id = ?1 AND p.paid_on <= ?2
      AND ((i.reconcile_status != 'draft_import' AND o.reconcile_status != 'draft_import' AND p.reconcile_status != 'draft_import')
        OR i.import_batch_id = ?9)
      AND ((?3 IS NOT NULL AND (${originalKeyPredicate('?3')} ${data.bank_csv ? "OR origin.bank_ref_no = ?3" : ""}))
        OR (o.currency = ?5 AND remaining >= ?6 AND refund_hint))`)
    .bind(space, row.occurred_on, original, channel, row.currency, row.amount_cents, projectedItems ? JSON.stringify(projectedItems) : null,
      optionalText(data.external_refund_no) ?? row.external_trade_no, row.import_batch_id);
}

function selectRefundMatch(row: SourceRow, data: Record<string, unknown>, rows: RefundMatch[]) {
  const original = refundOriginal(row, data);
  const exact = original ? rows.filter((item) => data.bank_csv
    ? item.bank_reference === original || item.external_payment_no === original
    : [item.external_payment_no, item.external_order_no].some((no) => externalOrderNo(no) === original)) : [];
  const channel = optionalText(data.channel_account_id);
  const scope = sourceScope(row, data);
  const compatible = (item: RefundMatch) => item.source_scope === scope &&
    (!data.bank_csv || item.bank_account === data.destination_account_id) &&
    (!channel || !item.channel_account_id || item.channel_account_id === channel);
  const eligible = (item: RefundMatch) => item.available && compatible(item) && item.currency === row.currency && item.remaining >= row.amount_cents;
  if (exact.length) {
    const duplicate = exact.find((item) => compatible(item) && item.currency === row.currency && item.duplicate_refund_id)?.duplicate_refund_id;
    if (duplicate) return { duplicate };
    if (exact.length === 1 && exact[0]!.detail_count === 1 && eligible(exact[0]!)) return { matched: exact[0] };
    const candidates = exact.filter((item) => eligible(item) && item.remaining === row.amount_cents);
    if (candidates.length === 1 && new Set(exact.map((item) => item.order_id)).size === 1) return { candidate: candidates[0] };
    return {};
  }
  const merchant = merchantKey(row.counterparty_name);
  const candidates = merchant ? rows.filter((item) => eligible(item) && item.refund_hint &&
    merchantKey(item.merchant_name) === merchant) : [];
  if (candidates.length !== 1) return {};
  const candidate = candidates[0]!;
  return candidate.duplicate_refund_id ? { duplicate: candidate.duplicate_refund_id } : { candidate };
}

export async function matchRefund(ctx: ActorContext, space: ActiveSpace, row: SourceRow, data: Record<string, unknown>,
  projectedItems: string[], preview: Plan["refund_match"],
) {
  const rows = await refundMatchQuery(ctx.db, space.id, row, data, projectedItems).all<RefundMatch>();
  const match = selectRefundMatch(row, data, rows.results);
  // Recheck at commit. A new exact match was not approved in the preview.
  if (match.matched && (preview?.status !== "matched" || preview.item_id !== match.matched.id)) {
    return { candidate: match.matched };
  }
  return match;
}

export async function postRefund(ctx: ActorContext, space: ActiveSpace, id: string, now: string,
  match: Awaited<ReturnType<typeof matchRefund>>, projectedItems: string[]) {
  if (match.duplicate) {
    return { statements: [], needsReview: false, conflictTarget: { type: "refund", id: match.duplicate } as const };
  }
  if (match.matched) {
    try {
      const plan = await planImportMatchedRefund(ctx, space, id, match.matched.id, projectedItems.includes(match.matched.id));
      return { statements: plan.statements, needsReview: false, reimbursements: plan.result.affected_reimbursements.map(({ id }) => id) };
    } catch (error) {
      if (!(error instanceof AuthError) || error.code !== "external_refund_already_recorded") throw error;
      return { statements: [], needsReview: false, conflictTarget: { type: "order_item", id: match.matched.id } as const };
    }
  }
  return { statements: [ctx.db.prepare(`UPDATE refunds SET match_status = ?, candidate_order_item_id = ?,
    reconcile_status = 'needs_review', version = version + 1, updated_at = ? WHERE space_id = ? AND id = ?`)
    .bind(match.candidate ? "candidate" : "unmatched", match.candidate?.id ?? null, now, space.id, id)], needsReview: true };
}

function purchaseKeys(row: SourceRow) {
  return [...new Set([externalOrderNo(row.merchant_order_no), externalOrderNo(row.external_trade_no)])]
    .filter((key): key is string => key !== null);
}

// Check at most two keys per purchase in this commit step. Later purchases in
// this batch can disqualify a candidate, but cannot be posted ahead of rowid.
export async function historicalAmbiguity(db: D1Database, space: string, batch: string, purchases: SourceRow[]) {
  const keys = [...new Set(purchases.flatMap(purchaseKeys))];
  const ambiguousFrom = new Map<string, string>();
  if (!keys.length) return ambiguousFrom;
  const orders = await db.prepare(`WITH wanted AS MATERIALIZED (
    SELECT value AS ref FROM json_each(?1) WHERE EXISTS (
      SELECT 1 FROM refunds r WHERE r.space_id = ?2 AND r.original_external_order_no = value
        AND r.match_status != 'matched' AND (r.reconcile_status = 'needs_review' OR r.import_batch_id = ?3)
        AND r.manually_edited_at IS NULL)
    )
    SELECT o.external_order_no, p.external_payment_no, p.paid_on
    FROM orders o JOIN payments p ON p.space_id = o.space_id AND p.id = o.payment_id
    WHERE EXISTS (SELECT 1 FROM wanted) AND o.space_id = ?2
      AND (o.reconcile_status != 'draft_import' OR o.import_batch_id = ?3)
      AND EXISTS (SELECT 1 FROM wanted k WHERE ${originalKeyPredicate("k.ref")}) ORDER BY p.paid_on`)
    .bind(JSON.stringify(keys), space, batch)
    .all<{ external_order_no: string | null; external_payment_no: string | null; paid_on: string }>();
  const seen = new Set<string>();
  const requested = new Set(keys);
  for (const order of orders.results) {
    for (const key of new Set([externalOrderNo(order.external_order_no), externalOrderNo(order.external_payment_no)])) {
      if (!key || !requested.has(key)) continue;
      if (seen.has(key) && !ambiguousFrom.has(key)) ambiguousFrom.set(key, order.paid_on);
      seen.add(key);
    }
  }
  return ambiguousFrom;
}

export function proposeHistoricalRefunds(db: D1Database, space: string, row: SourceRow, plan: Plan, now: string,
  ambiguousFrom: Map<string, string>, data: Record<string, unknown>) {
  const items = plan.targets.filter((target) => target.type === "order_item");
  const statements: D1PreparedStatement[] = [];
  for (const key of purchaseKeys(row)) {
    const cutoff = ambiguousFrom.get(key) ?? null;
    if (cutoff) statements.push(db.prepare(`UPDATE refunds SET match_status = 'unmatched', candidate_order_item_id = NULL,
      version = version + 1, updated_at = ? WHERE space_id = ? AND original_external_order_no = ?
      AND match_status = 'candidate' AND reconcile_status = 'needs_review' AND manually_edited_at IS NULL
      AND refunded_on >= ? AND refunded_on >= ?`).bind(now, space, key, cutoff, row.occurred_on));
    if (items.length !== 1 || (cutoff && cutoff <= row.occurred_on)) continue;
    statements.push(db.prepare(`UPDATE refunds AS r SET match_status = 'candidate', candidate_order_item_id = ?1,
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
            AND reconcile_status != 'draft_import'), 0)`)
      .bind(items[0]!.id, now, space, key, cutoff, row.currency, row.occurred_on, optionalText(data.channel_account_id), sourceScope(row, data)));
  }
  return statements;
}

export function reconciliationLinks(db: D1Database, space: string, row: SourceRow, targets: Target[], role: string, now: string) {
  return targets.map((target) => link(db, space, row.id, target, role, now));
}
