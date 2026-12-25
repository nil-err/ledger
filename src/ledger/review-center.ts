import { AuthError } from "../auth/identity";
import { assertSpaceWrite } from "../auth/spaces";
import type { LedgerDb } from "../platform/sqlite";
import { assertKeys, readText } from "./bill-model";
import { resolveActiveSpace, type ActorContext } from "./dictionaries";
import {
  assertFundingAccountsActiveInTx,
  assertPaymentFundingConservedInTx,
  insertPaymentLegsInTx,
} from "./payment-legs";
import { reviewOrphanRefund } from "./refunds";
import { posted, recordDecisionInTx } from "./review-decisions";
import { buildPaymentBalanceMetrics, loadPaymentOrdersAndItems, type ReviewQueueResult } from "./review-queue";

const conflict = () => new AuthError(409, "review_write_conflict");
function positive(n: unknown): number {
  if (typeof n !== "number" || !Number.isSafeInteger(n) || n < 1) {
    throw new AuthError(400, "invalid_expected_version");
  }
  return n;
}

export function reviewHistory(ctx: ActorContext, spaceId: string, before?: string) {
  const { db, userId } = ctx;
  resolveActiveSpace(db, userId, spaceId);
  const rules = db.all<Record<string, unknown>>(
    `SELECT id, channel_id, currency, account_id FROM review_account_rules
     WHERE space_id = ? AND user_id = ? ORDER BY channel_id, currency`,
    spaceId,
    userId,
  );
  const events = db.all<Record<string, unknown>>(
    `SELECT id, action, target_id, details, created_at FROM review_decisions
     WHERE space_id = ? AND user_id = ? AND id < ? ORDER BY id DESC LIMIT 31`,
    spaceId,
    userId,
    before === undefined ? Number.MAX_SAFE_INTEGER : positive(Number(before)),
  );
  return {
    space_id: spaceId,
    rules,
    more: events.length > 30,
    events: events.slice(0, 30).map((row) => ({ ...row, details: JSON.parse(String(row.details)) })),
  };
}

export function refundTarget(ctx: ActorContext, spaceId: string, id: unknown) {
  resolveActiveSpace(ctx.db, ctx.userId, spaceId);
  const row = ctx.db.get<Record<string, unknown>>(
    `SELECT i.id, i.title, o.merchant_name, o.currency, p.paid_on, p.version AS payment_version,
      i.allocated_order_cents - COALESCE((SELECT SUM(r.amount_cents) FROM refunds r
        WHERE r.space_id = i.space_id AND r.order_item_id = i.id AND r.reconcile_status != 'draft_import'), 0) AS remaining_cents
     FROM order_items i JOIN orders o ON o.space_id = i.space_id AND o.id = i.order_id
     JOIN payments p ON p.space_id = o.space_id AND p.id = o.payment_id
     WHERE i.space_id = ? AND i.id = ? AND ${posted("i")} AND ${posted("o")} AND ${posted("p")}`,
    spaceId,
    readText(id, "order_item_id"),
  );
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

function applyFundingInTx(ctx: ActorContext, space: string, body: Record<string, unknown>): void {
  assertKeys(body, ["action", "rows", "account_id", "remember"]);
  const { db, userId } = ctx;
  const account = readText(body.account_id, "funding_account_id");
  if (!Array.isArray(body.rows) || !body.rows.length || body.rows.length > 5 || typeof body.remember !== "boolean") {
    throw new AuthError(400, "invalid_arguments");
  }
  const expected = new Map<string, number>();
  for (const row of body.rows) {
    if (!row || typeof row !== "object") throw new AuthError(400, "invalid_arguments");
    assertKeys(row, ["id", "version"]);
    expected.set(readText((row as Record<string, unknown>).id, "payment_id"), positive((row as Record<string, unknown>).version));
  }
  if (expected.size !== body.rows.length) throw new AuthError(400, "invalid_arguments");
  const ids = [...expected.keys()];

  assertFundingAccountsActiveInTx(db, space, [account], conflict());
  const accountRow = db.get<{ currency: string }>(
    "SELECT currency FROM accounts WHERE space_id = ? AND id = ?",
    space,
    account,
  );
  if (!accountRow) throw conflict();

  const results = db.all<Payment>(
    `SELECT id, version, channel_account_id, currency, amount_cents, base_amount_cents,
            platform_discount_cents, platform_fee_cents
     FROM payments WHERE space_id = ? AND id IN (${ids.map(() => "?").join(",")})`,
    space,
    ...ids,
  );
  if (results.length !== ids.length) throw conflict();

  const { ordersByPayment, itemsByPayment } = loadPaymentOrdersAndItems(db, space, ids);
  const now = ctx.clock.nowIso();
  const batch = crypto.randomUUID();

  for (const p of results) {
    const orders = ordersByPayment.get(p.id) ?? [];
    const items = itemsByPayment.get(p.id) ?? [];
    if (!items.length || !orders.length) throw conflict();
    const metrics = buildPaymentBalanceMetrics(p, orders, items);
    if (
      expected.get(p.id) !== p.version ||
      metrics.hasAllocationMismatch ||
      metrics.estimatedItemCount ||
      metrics.frozenItemCount ||
      !p.amount_cents ||
      accountRow.currency !== p.currency
    ) {
      throw conflict();
    }
    const eligible = db.get(
      `SELECT 1 FROM payments p WHERE p.space_id = ? AND p.id = ? AND p.version = ?
        AND p.promo_unsplit = 0 AND p.reconcile_status = 'needs_review' AND p.manually_edited_at IS NULL AND p.funding_account_id IS NULL
        AND ${posted("p")}
        AND NOT EXISTS (SELECT 1 FROM payment_legs l WHERE l.space_id = p.space_id AND l.payment_id = p.id AND l.leg_type = 'funding_account')
        AND (SELECT COUNT(*) FROM payment_legs l WHERE l.space_id = p.space_id AND l.payment_id = p.id) < 50
        AND NOT EXISTS (SELECT 1 FROM orders o LEFT JOIN order_items i ON i.space_id = o.space_id AND i.order_id = o.id
          WHERE o.space_id = p.space_id AND o.payment_id = p.id AND (i.id IS NULL OR NOT (${posted("o")} AND ${posted("i")})
          OR i.reconcile_status != 'reconciled' OR o.reconcile_status != 'reconciled'
          OR o.manually_edited_at IS NOT NULL OR i.manually_edited_at IS NOT NULL OR i.allocation_frozen OR i.is_estimated))`,
      space,
      p.id,
      p.version,
    );
    if (!eligible) throw conflict();

    db.run(
      `UPDATE payments SET funding_account_id = ?, reconcile_status = 'reconciled', version = version + 1,
         manually_edited_at = ?, updated_at = ?
       WHERE space_id = ? AND id = ? AND version = ?`,
      account,
      now,
      now,
      space,
      p.id,
      p.version,
    );
    insertPaymentLegsInTx(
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
    );
    assertPaymentFundingConservedInTx(db, space, p.id, conflict());
    recordDecisionInTx(ctx, space, "fund", p.id, {
      batch,
      version: p.version + 1,
      account,
      amount: p.amount_cents,
      currency: p.currency,
    });
  }

  if (body.remember) {
    const { channel_account_id: channel, currency } = results[0]!;
    if (!channel || results.some((p) => p.channel_account_id !== channel || p.currency !== currency)) {
      throw conflict();
    }
    const channelOk = db.get(
      `SELECT 1 FROM accounts WHERE space_id = ? AND id = ? AND account_kind = 'payment_channel' AND is_archived = 0`,
      space,
      channel,
    );
    const existsRule = db.get(
      `SELECT 1 FROM review_account_rules WHERE space_id = ? AND user_id = ? AND channel_id = ? AND currency = ?`,
      space,
      userId,
      channel,
      currency,
    );
    if (!channelOk || existsRule) throw conflict();
    const id = crypto.randomUUID();
    db.run(
      `INSERT INTO review_account_rules(id, space_id, user_id, channel_id, currency, account_id)
       VALUES (?, ?, ?, ?, ?, ?)`,
      id,
      space,
      userId,
      channel,
      currency,
      account,
    );
    recordDecisionInTx(ctx, space, "remember", id, { channel, currency, account });
  }
}

interface HistoryRow {
  action: string;
  target_id: string;
  details: string;
}

function applyCorrectionInTx(ctx: ActorContext, space: string, body: Record<string, unknown>): void {
  const { db, userId } = ctx;
  const now = ctx.clock.nowIso();
  if (body.action === "forget") {
    assertKeys(body, ["action", "rule_id"]);
    const id = readText(body.rule_id, "rule_id");
    const rule = db.get<Record<string, unknown>>(
      `SELECT channel_id AS channel, currency, account_id AS account
       FROM review_account_rules WHERE space_id = ? AND user_id = ? AND id = ?`,
      space,
      userId,
      id,
    );
    if (!rule) throw conflict();
    const res = db.run(
      "DELETE FROM review_account_rules WHERE space_id = ? AND user_id = ? AND id = ?",
      space,
      userId,
      id,
    );
    if (res.changes !== 1) throw conflict();
    recordDecisionInTx(ctx, space, "forget", id, rule);
    return;
  }

  assertKeys(body, body.action === "correct" ? ["action", "event_id", "account_id"] : ["action", "event_id"]);
  const event = positive(body.event_id);
  const row = db.get<HistoryRow>(
    "SELECT action, target_id, details FROM review_decisions WHERE space_id = ? AND user_id = ? AND id = ?",
    space,
    userId,
    event,
  );
  if (!row) throw conflict();
  const id = row.target_id;
  const d = JSON.parse(row.details) as Record<string, unknown>;

  if (body.action === "correct" && (row.action === "fund" || row.action === "correct")) {
    const account = readText(body.account_id, "funding_account_id");
    if (account === d.account) throw conflict();
    assertFundingAccountsActiveInTx(db, space, [account], conflict());
    const currencyOk = db.get(
      "SELECT 1 FROM accounts WHERE space_id = ? AND id = ? AND currency = ?",
      space,
      account,
      String(d.currency),
    );
    if (!currencyOk) throw conflict();

    const payRes = db.run(
      `UPDATE payments SET funding_account_id = ?, version = version + 1, updated_at = ?, manually_edited_at = ?
       WHERE space_id = ? AND id = ? AND version = ? AND funding_account_id = ? AND reconcile_status = 'reconciled'`,
      account,
      now,
      now,
      space,
      id,
      Number(d.version),
      String(d.account),
    );
    if (payRes.changes !== 1) throw conflict();
    db.run(
      `UPDATE payment_legs SET funding_account_id = ?, updated_at = ?
       WHERE space_id = ? AND payment_id = ? AND funding_account_id = ? AND amount_cents = ?`,
      account,
      now,
      space,
      id,
      String(d.account),
      Number(d.amount),
    );
    assertPaymentFundingConservedInTx(db, space, id, conflict());
    recordDecisionInTx(ctx, space, "correct", id, {
      ...d,
      event,
      previous: d.account,
      account,
      version: Number(d.version) + 1,
    });
    return;
  }

  if (body.action === "reopen" && row.action === "orphan") {
    const res = db.run(
      `UPDATE refunds SET reconcile_status = 'needs_review', version = version + 1, updated_at = ?, manually_edited_at = ?
       WHERE space_id = ? AND id = ? AND version = ? AND match_status = 'unmatched' AND reconcile_status = 'reconciled'`,
      now,
      now,
      space,
      id,
      Number(d.version),
    );
    if (res.changes !== 1) throw conflict();
    recordDecisionInTx(ctx, space, "reopen", id, { ...d, event, version: Number(d.version) + 1 });
    return;
  }

  if (body.action !== "unlink" || row.action !== "link") throw conflict();

  const refundEligible = db.get(
    `SELECT 1 FROM refunds r WHERE r.space_id = ? AND r.id = ? AND ${posted("r")}
     AND NOT EXISTS (SELECT 1 FROM refunds other WHERE other.space_id = r.space_id AND other.order_item_id IS NULL
       AND other.external_refund_no = r.external_refund_no AND other.channel_account_id IS r.channel_account_id)`,
    space,
    id,
  );
  const itemEligible = db.get(
    `SELECT 1 FROM order_items i JOIN orders o ON o.space_id = i.space_id AND o.id = i.order_id
     WHERE i.space_id = ? AND i.id = ? AND o.payment_id = ? AND i.accounting_type = 'daily_expense'
       AND ${posted("i")} AND ${posted("o")}
       AND NOT EXISTS (SELECT 1 FROM reimbursement_items WHERE space_id = ? AND order_item_id = ? AND is_active = 1)`,
    space,
    String(d.item),
    String(d.payment),
    space,
    String(d.item),
  );
  if (!refundEligible || !itemEligible) throw conflict();

  const payRes = db.run(
    `UPDATE payments SET version = version + 1, updated_at = ?, manually_edited_at = ?
     WHERE space_id = ? AND id = ? AND version = ? AND reconcile_status != 'draft_import'`,
    now,
    now,
    space,
    String(d.payment),
    Number(d.paymentVersion),
  );
  const refRes = db.run(
    `UPDATE refunds SET match_status = 'unmatched', reconcile_status = 'needs_review', order_item_id = NULL,
       principal_base_cents = base_amount_cents, fx_gain_loss_base_cents = 0, version = version + 1, updated_at = ?, manually_edited_at = ?
     WHERE space_id = ? AND id = ? AND version = ? AND match_status = 'matched' AND order_item_id = ? AND reconcile_status = 'reconciled'`,
    now,
    now,
    space,
    id,
    Number(d.version),
    String(d.item),
  );
  if (payRes.changes !== 1 || refRes.changes !== 1) throw conflict();
  recordDecisionInTx(ctx, space, "unlink", id, {
    ...d,
    event,
    version: Number(d.version) + 1,
    paymentVersion: Number(d.paymentVersion) + 1,
  });
}

export function applyReview(ctx: ActorContext, spaceId: string, body: Record<string, unknown>) {
  const { db, userId } = ctx;
  const space = resolveActiveSpace(db, userId, spaceId);
  const { action, ...fields } = body;
  if (action === "link_orphan_refund" || action === "reject_refund_candidate" || action === "confirm_orphan_refund") {
    positive(fields.expected_version);
    const { expected_payment_version, ...input } = fields;
    if (action !== "link_orphan_refund" && expected_payment_version !== undefined) {
      throw new AuthError(400, "invalid_arguments");
    }
    if (action === "link_orphan_refund") readText(input.order_item_id, "order_item_id");
    const paymentVersion = action === "link_orphan_refund" ? positive(expected_payment_version) : null;
    return reviewOrphanRefund(ctx, space.id, action, input, { paymentVersion });
  }
  if (action !== "fund" && action !== "correct" && action !== "unlink" && action !== "reopen" && action !== "forget") {
    throw new AuthError(400, "invalid_action");
  }
  db.tx(() => {
    ctx.assertCredential();
    assertSpaceWrite(db, space.id, userId);
    if (action === "fund") applyFundingInTx(ctx, space.id, body);
    else applyCorrectionInTx(ctx, space.id, body);
  });
  return { space_id: space.id, action };
}

export function reviewSources(db: LedgerDb, queue: ReviewQueueResult) {
  const ids = {
    payment: [...new Set([...queue.payments, ...queue.order_items].map((p) => p.payment_id))],
    refund: queue.refunds?.map((r) => r.id) ?? [],
    income: queue.incomes?.map((i) => i.id) ?? [],
  };
  const entries = Object.entries(ids).filter(([, values]) => values.length);
  if (!entries.length) return queue;
  const targets = entries.map(
    ([kind], index) =>
      `SELECT '${kind}' kind, ${kind}_id target, source_record_id FROM source_record_links
       WHERE space_id = ?1 AND link_role != 'conflict_target' AND ${kind}_id IN (SELECT value FROM json_each(?${index + 2}))`,
  );
  const rows = db.all<{ kind: string; target: string; account: string }>(
    `WITH targets AS (${targets.join(" UNION ALL ")})
     SELECT DISTINCT t.kind, t.target, json_extract(s.source_event_key, '$[1]') account
     FROM targets t JOIN source_records s ON s.id = t.source_record_id AND s.space_id = ?1
     LEFT JOIN import_batches b ON b.id = s.import_batch_id AND b.space_id = s.space_id
     WHERE (s.import_batch_id IS NULL OR b.status = 'committed') AND account != ''
     ORDER BY account`,
    queue.space_id,
    ...entries.map(([, values]) => JSON.stringify(values)),
  );
  const sources = new Map<string, string[]>();
  for (const { kind, target, account } of rows) {
    const key = kind + "/" + target;
    const list = sources.get(key) ?? [];
    list.push(account);
    sources.set(key, list);
  }
  const decorate = <T extends object>(row: T, key: string) => ({ ...row, source_account_ids: sources.get(key) ?? [] });
  return {
    ...queue,
    payments: queue.payments.map((p) => decorate(p, "payment/" + p.payment_id)),
    order_items: queue.order_items.map((i) => decorate(i, "payment/" + i.payment_id)),
    refunds: queue.refunds?.map((r) => decorate(r, "refund/" + r.id)),
    incomes: queue.incomes?.map((i) => decorate(i, "income/" + i.id)),
  };
}
