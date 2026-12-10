import { paymentFundingGuard } from "./payment-legs";
import { AuthError } from "../auth/identity";
import { batchGuardStatement } from "../platform/d1";
import { type ActiveSpace, type ActorContext } from "./dictionaries";
import {
  externalOrderNo, insert, LAYERS, link, merchantKey, optionalText, readSkus, shares, skuInserts, total,
  integer, type DraftRow, type Plan, type SourceRow, type Target,
} from "./import-rows";
import { safeMinorUnits } from "./purchase-amounts";
import { planImportAllocationAdjustment, planImportMatchedRefund } from "./refunds";

type Payment = {
  id: string; version: number; currency: string; amount_cents: number; base_amount_cents: number;
  platform_discount_cents: number; platform_fee_cents: number; detail_status: string; paid_at: string; promo_unsplit: number;
  locked: string | null; authority: number | null; funding: number; settled: number;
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

export function matchPaymentQuery(db: D1Database, space: string, row: DraftRow) {
  const { source, data } = row;
  if (source.direction !== "expense") return null;
  const funding = source.source_layer === "bank_statement" ? optionalText(data.funding_account_id) : null;
  return db.prepare(`SELECT ${PAYMENT_COLUMNS}, (
    p.external_payment_no IN (?1, ?2, ?3) OR EXISTS (
      SELECT 1 FROM orders o WHERE o.space_id = p.space_id AND o.payment_id = p.id AND o.external_order_no IN (?1, ?2)
    ) OR EXISTS (
      SELECT 1 FROM source_record_links l JOIN source_records s ON s.space_id = l.space_id AND s.id = l.source_record_id
      WHERE l.space_id = p.space_id AND l.payment_id = p.id AND l.link_role IN ('primary','enrichment','settlement_calibration')
      AND (s.bank_ref_no = ?3 OR s.external_trade_no IN (?1, ?2) OR s.merchant_order_no IN (?1, ?2))
    )
  ) AS exact_match FROM payments p WHERE p.space_id = ?4 AND p.reconcile_status != 'draft_import'
    AND (exact_match OR (?5 IS NOT NULL AND p.paid_on = ?6 AND p.currency = ?7 AND NOT settled
      AND ((?8 IS NOT NULL AND substr(p.paid_at, 1, 19) = ?8)
        OR (?8 IS NULL AND (funding = ?9 OR (p.promo_unsplit = 1 AND funding >= ?9))))
      AND EXISTS (
      SELECT 1 FROM payment_legs l WHERE l.space_id = p.space_id AND l.payment_id = p.id
        AND l.funding_account_id = ?5
    ))) ORDER BY COALESCE(exact_match, 0) DESC, (?8 IS NULL AND funding = ?9) DESC, p.id LIMIT 33`)
    .bind(source.external_trade_no, source.merchant_order_no, source.bank_ref_no, space, funding, source.occurred_on,
      source.currency, source.occurred_at?.slice(0, 19) ?? null, source.amount_cents);
}

function bankWindow(rows: Payment[], row: SourceRow): { rows: Payment[]; ambiguous: boolean } {
  rows = rows.filter((p) => !p.settled && p.currency === row.currency);
  if (!row.occurred_at) {
    const equal = rows.filter((p) => p.funding === row.amount_cents);
    const matches = equal.length ? equal : rows.filter((p) => p.promo_unsplit === 1 && row.amount_cents <= p.funding);
    return { rows: matches.length === 1 ? matches : [], ambiguous: false };
  }
  const second = row.occurred_at.slice(0, 19);
  rows = rows.filter((p) => p.paid_at.slice(0, 19) === second);
  if (rows.length <= 1) return { rows, ambiguous: false };
  const amounts = rows.map((p) => BigInt(p.funding));
  const debit = BigInt(row.amount_cents);
  // The bounded exact-subset search stops as soon as it detects ambiguity.
  if (rows.length > 12) return { rows, ambiguous: true };
  const matches: Payment[][] = [];
  function visit(index: number, remaining: bigint, subset: Payment[]) {
    if (matches.length >= 2 || remaining < 0n) return;
    if (remaining === 0n && subset.length) { matches.push(subset); return; }
    if (index === rows.length) return;
    visit(index + 1, remaining, subset);
    if (amounts[index]! > 0n) visit(index + 1, remaining - amounts[index]!, [...subset, rows[index]!]);
  }
  visit(0, debit, []);
  if (matches.length === 1) return { rows: matches[0]!, ambiguous: false };
  return { rows, ambiguous: matches.length > 1 };
}

export function planExisting(row: SourceRow, candidates: (Payment & { exact_match: number | null })[]): Plan | null {
  if (!candidates.length) return null;
  const exact = candidates.filter((p) => p.exact_match);
  const bank = row.source_layer === "bank_statement";
  const selected = exact.length ? { rows: exact, ambiguous: !bank && exact.length > 1 } : bankWindow(candidates, row);
  const { rows, ambiguous } = selected;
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
    else if (rows.some((p) => p.currency !== row.currency || p.funding !== p.amount_cents)) lock = "incompatible_funding_legs";
    else if (BigInt(row.amount_cents) > accountTotal) lock = "bank_debit_exceeds_funding";
  }
  return { kind: bank ? "bank" : "detail", targets, versions, ...(lock ? { lock } : {}) };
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
  const payments = (await db.batch(targets.map((p) => db.prepare(`SELECT ${PAYMENT_COLUMNS} FROM payments p
    WHERE p.space_id = ? AND p.id = ? AND p.reconcile_status != 'draft_import'`).bind(space.id, p.id))))
    .map((result) => result.results[0] as Payment | undefined);
  for (const payment of payments) {
    if (!payment) return conflict("payment_missing");
    if (payment.locked && !overridesLock(payment.locked)) return conflict(payment.locked);
    if (payment.version !== (approval && targets.length === 1 ? approval.paymentVersion : plan.versions?.[payment.id])) {
      return conflict("payment_version_changed");
    }
  }
  const current = payments as Payment[];
  const guards = current.map((p) => paymentGuard(db, space.id, p, !!approval, allowFrozen && p.locked === "allocation_frozen"));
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

  if (current.some((p) => p.settled || p.currency !== row.currency || p.funding !== p.amount_cents)) {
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

type RefundMatch = { id: string; payment_id: string; order_id: string; external_order_no: string | null;
  external_payment_no: string | null; merchant_name: string; currency: string; remaining: number;
  detail_count: number; refund_hint: number; duplicate_refund_id: string | null };
export function refundMatchQuery(
  db: D1Database, space: string, row: SourceRow, data: Record<string, unknown>, projectedItems: string[] = [],
) {
  const original = externalOrderNo(optionalText(data.original_external_order_no) ?? row.merchant_order_no);
  const channel = optionalText(data.channel_account_id);
  return db.prepare(`SELECT i.id, o.id AS order_id, p.id AS payment_id, o.external_order_no,
    p.external_payment_no, o.merchant_name, o.currency, (SELECT COUNT(*) FROM order_items j
      WHERE j.space_id = i.space_id AND j.order_id = o.id) AS detail_count,
    i.allocated_order_cents - COALESCE((SELECT SUM(r.amount_cents) FROM refunds r
      WHERE r.space_id = i.space_id AND r.order_item_id = i.id AND r.reconcile_status != 'draft_import'),0) AS remaining,
    (SELECT r.id FROM refunds r WHERE r.space_id = i.space_id AND r.order_item_id = i.id
      AND r.external_refund_no = ?8 AND r.reconcile_status != 'draft_import') AS duplicate_refund_id,
    EXISTS (SELECT 1 FROM source_record_links l JOIN source_records s ON s.space_id = l.space_id AND s.id = l.source_record_id
      WHERE s.space_id = i.space_id AND (l.payment_id = p.id OR l.order_id = o.id OR l.order_item_id = i.id)
      AND (s.raw_status LIKE '%退款%' OR s.raw_status LIKE '%refund%')) AS refund_hint
    FROM order_items i JOIN orders o ON o.space_id = i.space_id AND o.id = i.order_id
    JOIN payments p ON p.space_id = o.space_id AND p.id = o.payment_id
    WHERE i.space_id = ?1 AND p.paid_on <= ?2
      AND ((i.reconcile_status != 'draft_import' AND o.reconcile_status != 'draft_import' AND p.reconcile_status != 'draft_import')
        OR i.id IN (SELECT value FROM json_each(?7)))
      AND ((?3 IS NOT NULL AND (o.external_order_no = ?3 OR p.external_payment_no = ?3
        OR o.external_order_no GLOB ?3 || '_[0-9]*' OR p.external_payment_no GLOB ?3 || '_[0-9]*'))
        OR (p.paid_on >= date(?2, '-180 days') AND (?4 IS NULL OR p.channel_account_id = ?4)
          AND refund_hint AND o.currency = ?5 AND remaining >= ?6))`)
    .bind(space, row.occurred_on, original, channel, row.currency, row.amount_cents, JSON.stringify(projectedItems),
      optionalText(data.external_refund_no) ?? row.external_trade_no);
}

export function selectRefundMatch(row: SourceRow, data: Record<string, unknown>, rows: RefundMatch[]) {
  const original = externalOrderNo(optionalText(data.original_external_order_no) ?? row.merchant_order_no);
  const exact = original ? rows.filter((item) =>
    [item.external_payment_no, item.external_order_no].some((no) => externalOrderNo(no) === original)) : [];
  const eligible = (item: RefundMatch) => item.currency === row.currency && item.remaining >= row.amount_cents;
  if (exact.length) {
    const duplicate = exact.find((item) => item.currency === row.currency && item.duplicate_refund_id)?.duplicate_refund_id;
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
  projectedItems: string[],
) {
  const rows = await refundMatchQuery(ctx.db, space.id, row, data, projectedItems).all<RefundMatch>();
  return selectRefundMatch(row, data, rows.results);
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

export function proposeHistoricalRefunds(db: D1Database, space: string, row: SourceRow, plan: Plan, now: string) {
  const items = plan.targets.filter((target) => target.type === "order_item");
  const refs = [externalOrderNo(row.merchant_order_no), externalOrderNo(row.external_trade_no)];
  if (items.length !== 1 || !refs.some(Boolean)) return [];
  return [db.prepare(`UPDATE refunds AS r SET match_status = 'candidate', candidate_order_item_id = ?1,
    reconcile_status = 'needs_review', version = version + 1, updated_at = ?2
    WHERE r.space_id = ?3 AND r.match_status = 'unmatched' AND r.reconcile_status != 'draft_import'
      AND r.manually_edited_at IS NULL AND r.original_external_order_no IN (?4, ?5)
      AND r.currency = ?6 AND r.refunded_on >= ?7
      AND r.amount_cents <= (SELECT allocated_order_cents FROM order_items WHERE space_id = ?3 AND id = ?1)
        - COALESCE((SELECT SUM(amount_cents) FROM refunds WHERE space_id = ?3 AND order_item_id = ?1
          AND reconcile_status != 'draft_import'), 0)`)
    .bind(items[0]!.id, now, space, ...refs, row.currency, row.occurred_on)];
}

export function reconciliationLinks(db: D1Database, space: string, row: SourceRow, targets: Target[], role: string, now: string) {
  return targets.map((target) => link(db, space, row.id, target, role, now));
}
