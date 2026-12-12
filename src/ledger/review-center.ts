import { AuthError, guardedBatch } from "../auth/identity";
import { spaceWriteGuard } from "../auth/spaces";
import { batchGuardStatement as guard } from "../platform/d1";
import { assertKeys, readText } from "./bill-model";
import { resolveActiveSpace, type ActorContext } from "./dictionaries";
import { fundingAccountsGuard, insertPaymentLegs, paymentFundingGuard } from "./payment-legs";
import { reviewOrphanRefund } from "./refunds";
import { decision, posted } from "./review-decisions";
import { buildPaymentBalanceMetrics, loadPaymentOrdersAndItems } from "./review-queue";

const conflict = () => new AuthError(409, "review_write_conflict");
function positive(n: unknown) {
  if (typeof n !== "number" || !Number.isSafeInteger(n) || n < 1) throw new AuthError(400, "invalid_expected_version");
  return n;
}

export async function reviewHistory(ctx: ActorContext, spaceId: string, before?: string) {
  const { db, userId } = ctx;
  await resolveActiveSpace(db, userId, spaceId);
  const [rules, events] = await db.batch<Record<string, unknown>>([
    db
      .prepare(
        `SELECT id,channel_id,currency,account_id FROM review_account_rules
      WHERE space_id=? AND user_id=? ORDER BY channel_id,currency`,
      )
      .bind(spaceId, userId),
    db
      .prepare(
        `SELECT id,action,target_id,details,created_at FROM review_decisions
      WHERE space_id=? AND user_id=? AND id<? ORDER BY id DESC LIMIT 31`,
      )
      .bind(spaceId, userId, before === undefined ? Number.MAX_SAFE_INTEGER : positive(Number(before))),
  ]);
  return {
    space_id: spaceId,
    rules: rules!.results,
    more: events!.results.length > 30,
    events: events!.results.slice(0, 30).map((row) => ({ ...row, details: JSON.parse(String(row.details)) })),
  };
}

export async function refundTarget(ctx: ActorContext, spaceId: string, id: unknown) {
  await resolveActiveSpace(ctx.db, ctx.userId, spaceId);
  const row = await ctx.db
    .prepare(
      `SELECT i.id,i.title,o.merchant_name,o.currency,p.paid_on,p.version AS payment_version,
      i.allocated_order_cents - COALESCE((SELECT SUM(r.amount_cents) FROM refunds r
        WHERE r.space_id=i.space_id AND r.order_item_id=i.id AND r.reconcile_status!='draft_import'),0) AS remaining_cents
    FROM order_items i JOIN orders o ON o.space_id=i.space_id AND o.id=i.order_id
    JOIN payments p ON p.space_id=o.space_id AND p.id=o.payment_id
    WHERE i.space_id=? AND i.id=? AND ${posted("i")} AND ${posted("o")} AND ${posted("p")}`,
    )
    .bind(spaceId, readText(id, "order_item_id"))
    .first();
  if (!row) throw new AuthError(404, "order_item_not_found");
  return { space_id: spaceId, ...row };
}

interface Payment {
  id: string;
  version: number;
  channel_account_id: string | null;
  currency: string;
  amount_cents: number;
  base_amount_cents: number;
  platform_discount_cents: number;
  platform_fee_cents: number;
}

async function planFunding(ctx: ActorContext, space: string, body: Record<string, unknown>) {
  assertKeys(body, ["action", "rows", "account_id", "remember"]);
  const { db, userId } = ctx;
  const account = readText(body.account_id, "funding_account_id");
  if (!Array.isArray(body.rows) || !body.rows.length || body.rows.length > 5 || typeof body.remember !== "boolean")
    throw new AuthError(400, "invalid_arguments");
  const expected = new Map<string, number>();
  for (const row of body.rows) {
    if (!row || typeof row !== "object") throw new AuthError(400, "invalid_arguments");
    assertKeys(row, ["id", "version"]);
    expected.set(readText(row.id, "payment_id"), positive(row.version));
  }
  if (expected.size !== body.rows.length) throw new AuthError(400, "invalid_arguments");
  const ids = [...expected.keys()];
  const { results } = await db
    .prepare(
      `SELECT id,version,channel_account_id,currency,amount_cents,base_amount_cents,
      platform_discount_cents,platform_fee_cents FROM payments WHERE space_id=? AND id IN (${ids.map(() => "?")})`,
    )
    .bind(space, ...ids)
    .all<Payment>();
  if (results.length !== ids.length) throw conflict();
  const { ordersByPayment, itemsByPayment } = await loadPaymentOrdersAndItems(db, space, ids, true);
  const now = ctx.clock.nowIso();
  const batch = crypto.randomUUID();
  const statements = [fundingAccountsGuard(db, space, [account])];
  for (const p of results) {
    const items = itemsByPayment.get(p.id) ?? [];
    if (!items.length || !ordersByPayment.get(p.id)?.length) throw conflict();
    const metrics = buildPaymentBalanceMetrics(p, ordersByPayment.get(p.id) ?? [], items);
    if (
      expected.get(p.id) !== p.version ||
      metrics.hasAllocationMismatch ||
      metrics.estimatedItemCount ||
      metrics.frozenItemCount ||
      !p.amount_cents
    )
      throw conflict();
    statements.push(
      guard(
        db,
        `EXISTS (SELECT 1 FROM payments p WHERE p.space_id=? AND p.id=? AND p.version=?
        AND p.promo_unsplit=0 AND p.reconcile_status='needs_review' AND p.manually_edited_at IS NULL AND p.funding_account_id IS NULL
        AND ${posted("p")} AND EXISTS (SELECT 1 FROM accounts a WHERE a.space_id=p.space_id AND a.id=? AND a.currency=p.currency)
        AND NOT EXISTS (SELECT 1 FROM payment_legs l WHERE l.space_id=p.space_id AND l.payment_id=p.id AND l.leg_type='funding_account')
        AND (SELECT COUNT(*) FROM payment_legs l WHERE l.space_id=p.space_id AND l.payment_id=p.id)<50
        AND NOT EXISTS (SELECT 1 FROM orders o LEFT JOIN order_items i ON i.space_id=o.space_id AND i.order_id=o.id
          WHERE o.space_id=p.space_id AND o.payment_id=p.id AND (i.id IS NULL OR NOT (${posted("o")} AND ${posted("i")})
          OR i.reconcile_status!='reconciled' OR o.reconcile_status!='reconciled'
          OR o.manually_edited_at IS NOT NULL OR i.manually_edited_at IS NOT NULL OR i.allocation_frozen OR i.is_estimated)))`,
        [space, p.id, p.version, account],
      ),
      db
        .prepare(
          `UPDATE payments SET funding_account_id=?,reconcile_status='reconciled',version=version+1,
        last_write_token=?,manually_edited_at=?,updated_at=? WHERE space_id=? AND id=? AND version=?`,
        )
        .bind(account, batch, now, now, space, p.id, p.version),
      guard(db, "EXISTS (SELECT 1 FROM payments WHERE space_id=? AND id=? AND last_write_token=?)", [
        space,
        p.id,
        batch,
      ]),
      ...insertPaymentLegs(
        db,
        space,
        p.id,
        [
          {
            leg_type: "funding_account",
            funding_account_id: account,
            amount_cents: p.amount_cents,
            base_amount_cents: p.base_amount_cents,
            label: null,
          },
        ],
        now,
      ),
      paymentFundingGuard(db, space, p.id),
      decision(ctx, space, "fund", p.id, {
        batch,
        version: p.version + 1,
        account,
        amount: p.amount_cents,
        currency: p.currency,
      }),
    );
  }
  if (body.remember) {
    const { channel_account_id: channel, currency } = results[0]!;
    if (!channel || results.some((p) => p.channel_account_id !== channel || p.currency !== currency)) throw conflict();
    const id = crypto.randomUUID();
    statements.push(
      guard(
        db,
        `EXISTS (SELECT 1 FROM accounts WHERE space_id=? AND id=? AND account_kind='payment_channel' AND is_archived=0)
        AND NOT EXISTS (SELECT 1 FROM review_account_rules WHERE space_id=? AND user_id=? AND channel_id=? AND currency=?)`,
        [space, channel, space, userId, channel, currency],
      ),
      db
        .prepare(
          `INSERT INTO review_account_rules(id,space_id,user_id,channel_id,currency,account_id)
        VALUES (?,?,?,?,?,?)`,
        )
        .bind(id, space, userId, channel, currency, account),
      decision(ctx, space, "remember", id, { channel, currency, account }),
    );
  }
  return statements;
}

interface HistoryRow {
  action: string;
  target_id: string;
  details: string;
}

async function planCorrection(ctx: ActorContext, space: string, body: Record<string, unknown>) {
  const { db, userId } = ctx;
  const now = ctx.clock.nowIso();
  const token = crypto.randomUUID();
  if (body.action === "forget") {
    assertKeys(body, ["action", "rule_id"]);
    const id = readText(body.rule_id, "rule_id");
    const rule = await db
      .prepare(
        `SELECT channel_id AS channel,currency,account_id AS account
      FROM review_account_rules WHERE space_id=? AND user_id=? AND id=?`,
      )
      .bind(space, userId, id)
      .first();
    if (!rule) throw conflict();
    return [
      db.prepare("DELETE FROM review_account_rules WHERE space_id=? AND user_id=? AND id=?").bind(space, userId, id),
      guard(db, "changes()=1"),
      decision(ctx, space, "forget", id, rule),
    ];
  }
  assertKeys(body, body.action === "correct" ? ["action", "event_id", "account_id"] : ["action", "event_id"]);
  const event = positive(body.event_id);
  const row = await db
    .prepare("SELECT action,target_id,details FROM review_decisions WHERE space_id=? AND user_id=? AND id=?")
    .bind(space, userId, event)
    .first<HistoryRow>();
  if (!row) throw conflict();
  const id = row.target_id;
  const d = JSON.parse(row.details);
  if (body.action === "correct" && (row.action === "fund" || row.action === "correct")) {
    const account = readText(body.account_id, "funding_account_id");
    if (account === d.account) throw conflict();
    return [
      fundingAccountsGuard(db, space, [account]),
      guard(db, `EXISTS (SELECT 1 FROM accounts WHERE space_id=? AND id=? AND currency=?)`, [
        space,
        account,
        d.currency,
      ]),
      db
        .prepare(
          `UPDATE payments SET funding_account_id=?,version=version+1,last_write_token=?,updated_at=?,manually_edited_at=?
        WHERE space_id=? AND id=? AND version=? AND funding_account_id=? AND reconcile_status='reconciled'`,
        )
        .bind(account, token, now, now, space, id, d.version, d.account),
      guard(db, "EXISTS (SELECT 1 FROM payments WHERE space_id=? AND id=? AND last_write_token=?)", [space, id, token]),
      db
        .prepare(
          `UPDATE payment_legs SET funding_account_id=?,updated_at=? WHERE space_id=? AND payment_id=?
        AND funding_account_id=? AND amount_cents=?`,
        )
        .bind(account, now, space, id, d.account, d.amount),
      paymentFundingGuard(db, space, id),
      decision(ctx, space, "correct", id, { ...d, event, previous: d.account, account, version: d.version + 1 }),
    ];
  }
  if (body.action === "reopen" && row.action === "orphan") {
    return [
      db
        .prepare(
          `UPDATE refunds SET reconcile_status='needs_review',version=version+1,last_write_token=?,updated_at=?,manually_edited_at=?
        WHERE space_id=? AND id=? AND version=? AND match_status='unmatched' AND reconcile_status='reconciled'`,
        )
        .bind(token, now, now, space, id, d.version),
      guard(db, "EXISTS (SELECT 1 FROM refunds WHERE space_id=? AND id=? AND last_write_token=?)", [space, id, token]),
      decision(ctx, space, "reopen", id, { ...d, event, version: d.version + 1 }),
    ];
  }
  if (body.action !== "unlink" || row.action !== "link") throw conflict();
  // Keep the allocation frozen. Never roll back a later adjustment or a dependent claim.
  return [
    guard(
      db,
      `EXISTS (SELECT 1 FROM refunds r WHERE r.space_id=? AND r.id=? AND ${posted("r")}
      AND NOT EXISTS (SELECT 1 FROM refunds other WHERE other.space_id=r.space_id AND other.order_item_id IS NULL
        AND other.external_refund_no=r.external_refund_no AND other.channel_account_id IS r.channel_account_id))`,
      [space, id],
    ),
    guard(
      db,
      `NOT EXISTS (SELECT 1 FROM reimbursement_items WHERE space_id=? AND order_item_id=?)
      AND EXISTS (SELECT 1 FROM order_items i JOIN orders o ON o.space_id=i.space_id AND o.id=i.order_id
      WHERE i.space_id=? AND i.id=? AND o.payment_id=? AND i.accounting_type='daily_expense'
        AND ${posted("i")} AND ${posted("o")})`,
      [space, d.item, space, d.item, d.payment],
    ),
    db
      .prepare(
        `UPDATE payments SET version=version+1,last_write_token=?,updated_at=?,manually_edited_at=?
      WHERE space_id=? AND id=? AND version=? AND reconcile_status!='draft_import'`,
      )
      .bind(token, now, now, space, d.payment, d.paymentVersion),
    db
      .prepare(
        `UPDATE refunds SET match_status='unmatched',reconcile_status='needs_review',order_item_id=NULL,
      principal_base_cents=base_amount_cents,fx_gain_loss_base_cents=0,version=version+1,last_write_token=?,updated_at=?,manually_edited_at=?
      WHERE space_id=? AND id=? AND version=? AND match_status='matched' AND order_item_id=? AND reconcile_status='reconciled'`,
      )
      .bind(token, now, now, space, id, d.version, d.item),
    guard(
      db,
      `EXISTS (SELECT 1 FROM payments WHERE space_id=? AND id=? AND last_write_token=?)
      AND EXISTS (SELECT 1 FROM refunds WHERE space_id=? AND id=? AND last_write_token=?)`,
      [space, d.payment, token, space, id, token],
    ),
    decision(ctx, space, "unlink", id, { ...d, event, version: d.version + 1, paymentVersion: d.paymentVersion + 1 }),
  ];
}

export async function applyReview(ctx: ActorContext, spaceId: string, body: Record<string, unknown>) {
  const { db, userId } = ctx;
  const space = await resolveActiveSpace(db, userId, spaceId);
  const { action, ...fields } = body;
  if (action === "link_orphan_refund" || action === "reject_refund_candidate" || action === "confirm_orphan_refund") {
    positive(fields.expected_version);
    const { expected_payment_version, ...input } = fields;
    if (action !== "link_orphan_refund" && expected_payment_version !== undefined)
      throw new AuthError(400, "invalid_arguments");
    if (action === "link_orphan_refund") readText(input.order_item_id, "order_item_id");
    const paymentVersion = action === "link_orphan_refund" ? positive(expected_payment_version) : null;
    return reviewOrphanRefund(ctx, space.id, action, input, { paymentVersion });
  }
  if (action !== "fund" && action !== "correct" && action !== "unlink" && action !== "reopen" && action !== "forget")
    throw new AuthError(400, "invalid_action");
  const statements =
    action === "fund" ? await planFunding(ctx, space.id, body) : await planCorrection(ctx, space.id, body);
  await guardedBatch(db, [ctx.credentialGuard(), spaceWriteGuard(db, space.id, userId), ...statements], conflict());
  return { space_id: space.id, action };
}

// Only decorate the Web queue. A payment can have evidence from multiple
// statements, and a conflict target is not an established association.
export async function reviewSources(db: D1Database, queue: import("./review-queue").ReviewQueueResult) {
  const ids = {
    payment: [...new Set([...queue.payments, ...queue.order_items].map(p => p.payment_id))],
    refund: queue.refunds?.map(r => r.id) ?? [],
    income: queue.incomes?.map(i => i.id) ?? [],
  };
  const entries = Object.entries(ids).filter(([, values]) => values.length);
  if (!entries.length) return queue;
  const targets = entries.map(([kind], index) =>
    `SELECT '${kind}' kind, ${kind}_id target, source_record_id FROM source_record_links
     WHERE space_id=?1 AND link_role!='conflict_target' AND ${kind}_id IN (SELECT value FROM json_each(?${index + 2}))`);
  const rows = await db.prepare(`WITH targets AS (${targets.join(" UNION ALL ")})
    SELECT DISTINCT t.kind,t.target,json_extract(s.source_event_key,'$[1]') account
    FROM targets t JOIN source_records s ON s.id=t.source_record_id AND s.space_id=?1
    LEFT JOIN import_batches b ON b.id=s.import_batch_id AND b.space_id=s.space_id
    WHERE (s.import_batch_id IS NULL OR b.status='committed') AND account!=''
    ORDER BY account`).bind(queue.space_id, ...entries.map(([, values]) => JSON.stringify(values)))
    .all<{ kind: string; target: string; account: string }>();
  const sources = new Map<string, string[]>();
  for (const {kind, target, account} of rows.results) {
    const key = kind + "/" + target;
    const list = sources.get(key) ?? [];
    list.push(account);
    sources.set(key, list);
  }
  const decorate = <T extends object>(row: T, key: string) =>
    ({...row, source_account_ids: sources.get(key) ?? []});
  return {
    ...queue,
    payments: queue.payments.map(p => decorate(p, "payment/" + p.payment_id)),
    order_items: queue.order_items.map(i => decorate(i, "payment/" + i.payment_id)),
    refunds: queue.refunds?.map(r => decorate(r, "refund/" + r.id)),
    incomes: queue.incomes?.map(i => decorate(i, "income/" + i.id)),
  };
}
