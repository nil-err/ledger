import { AuthError, guardedBatch } from "../auth/identity";
import { spaceWriteGuard } from "../auth/spaces";
import { batchGuardStatement } from "../platform/d1";
import { resolveActiveSpace, type ActorContext } from "./dictionaries";
import { computeRequestHash } from "./idempotency";
import { object, requiredText } from "./import-rows";
import { safeSignedMinorUnits as cents } from "./purchase-amounts";
import { getSpendingSummary } from "./queries";

function invalid(): never { throw new AuthError(400, "invalid_monthly_evidence"); }
function amount(value: unknown, signed = false) {
  if (typeof value !== "number" || !Number.isSafeInteger(value) || (!signed && value < 0)) invalid();
  return value;
}
function rows(value: unknown) {
  if (!Array.isArray(value) || value.length > 100) invalid();
  return value.map(object);
}
function period(value: string) {
  if (!/^[1-9]\d{3}-(0[1-9]|1[0-2])$/.test(value)) invalid();
  const last = new Date(Date.UTC(Number(value.slice(0, 4)), Number(value.slice(5)), 0));
  return [value + "-01", last.toISOString().slice(0, 10)] as const;
}

type Source = {
  source_platform: string; source_layer: string; source_account_id: string; currency: string;
  processed: number; excluded: number; pending: number; amount_cents: number; pending_cents: number;
  revisions: number; conflicts: number; processed_cents: number; excluded_cents: number;
};
function sourceKey(s: Pick<Source, "source_platform" | "source_layer" | "source_account_id" | "currency">) {
  return JSON.stringify([s.source_platform, s.source_layer, s.source_account_id, s.currency]);
}

// A revision is another observation of an event. Show its review status without
// adding its principal to the export control total a second time.
const outcome = `CASE WHEN s.disposition='ignored' THEN 'excluded'
      WHEN s.disposition IN ('pending','conflict') OR EXISTS (
        SELECT 1 FROM source_record_links l
        LEFT JOIN payments p ON p.space_id=l.space_id AND p.id=l.payment_id
        LEFT JOIN refunds r ON r.space_id=l.space_id AND r.id=l.refund_id
        LEFT JOIN incomes i ON i.space_id=l.space_id AND i.id=l.income_id
        WHERE l.space_id=s.space_id AND l.source_record_id=s.id AND
          (p.reconcile_status='needs_review' OR r.reconcile_status='needs_review' OR i.reconcile_status='needs_review'
           OR (r.id IS NOT NULL AND r.destination_account_id IS NULL)
           OR EXISTS (
             SELECT 1 FROM orders o JOIN order_items oi ON oi.space_id=o.space_id AND oi.order_id=o.id
             WHERE o.space_id=p.space_id AND o.payment_id=p.id
               AND o.reconcile_status!='draft_import' AND oi.reconcile_status!='draft_import'
               AND (o.reconcile_status='needs_review' OR oi.reconcile_status='needs_review' OR oi.is_estimated=1))))
      THEN 'pending' ELSE 'processed' END`;

const sources = `WITH observations AS (
  SELECT s.*, COALESCE(json_extract(s.source_event_key,'$[1]'),'') AS source_account_id,
    ${outcome} AS outcome
  FROM source_records s LEFT JOIN import_batches b ON b.space_id=s.space_id AND b.id=s.import_batch_id
  WHERE s.space_id=?1 AND s.occurred_on BETWEEN ?2 AND ?3 AND (s.import_batch_id IS NULL OR b.status='committed'))
SELECT source_platform,source_layer,source_account_id,currency,
  SUM(outcome='processed') processed, SUM(outcome='excluded') excluded, SUM(outcome='pending') pending,
  SUM(revision_json IS NOT NULL) revisions, SUM(disposition='conflict') conflicts,
  SUM(CASE WHEN outcome='processed' THEN amount_cents ELSE 0 END) processed_cents,
  SUM(CASE WHEN outcome='excluded' THEN amount_cents ELSE 0 END) excluded_cents,
  SUM(CASE WHEN revision_json IS NULL THEN amount_cents ELSE 0 END) amount_cents,
  SUM(CASE WHEN outcome='pending' THEN amount_cents ELSE 0 END) pending_cents
FROM observations GROUP BY 1,2,3,4 ORDER BY 1,2,3,4`;

function coverage(actual: Source[], evidence: unknown) {
  const groups = new Map(actual.map(s => [sourceKey(s), s]));
  const expected = new Map<string, { count: number; amount_cents: number; reference: string }>();
  for (const item of rows(evidence)) {
    const identity = { source_platform: requiredText(item.source_platform), source_layer: requiredText(item.source_layer),
      source_account_id: requiredText(item.source_account_id), currency: requiredText(item.currency, 3) };
    const key = sourceKey(identity);
    if (expected.has(key) || !/^[A-Z]{3}$/.test(identity.currency) ||
      !["payer_channel", "consumer_channel", "ecommerce", "bank_statement"].includes(identity.source_layer)) invalid();
    expected.set(key, { count: amount(item.count), amount_cents: amount(item.amount_cents), reference: requiredText(item.reference) });
    if (!groups.has(key)) groups.set(key, { ...identity, processed: 0, excluded: 0, pending: 0, revisions: 0,
      amount_cents: 0, pending_cents: 0, processed_cents: 0, excluded_cents: 0, conflicts: 0 });
  }
  return [...groups].map(([key, s]) => {
    const control = expected.get(key);
    const count = s.processed + s.excluded + s.pending - s.revisions;
    const difference_cents = control ? control.amount_cents - amount(s.amount_cents) : null;
    amount(s.pending_cents);
    amount(s.processed_cents);
    amount(s.excluded_cents);
    return { ...s, count, control: control ?? null, difference_cents,
      covered: !!control && control.count === count && difference_cents === 0 };
  });
}

// Cash movements use settlement dates. A matched refund changes the original
// month's expense but only credits the account in the month it was received.
const movements = `WITH transfer_flows AS (
  SELECT from_account_id account_id,currency,-amount_cents delta FROM transfers WHERE space_id=?1 AND transferred_on BETWEEN ?2 AND ?3
  UNION ALL SELECT to_account_id,currency,amount_cents FROM transfers WHERE space_id=?1 AND transferred_on BETWEEN ?2 AND ?3
), flows(account_id,currency,delta) AS (
  SELECT l.funding_account_id,p.currency,-l.amount_cents FROM payments p
    JOIN payment_legs l ON p.space_id=l.space_id AND p.id=l.payment_id
    WHERE p.space_id=?1 AND p.paid_on BETWEEN ?2 AND ?3 AND p.reconcile_status!='draft_import'
      AND l.leg_type='funding_account'
  UNION ALL SELECT NULL,p.currency,COALESCE((SELECT SUM(amount_cents) FROM payment_legs l
      WHERE l.space_id=p.space_id AND l.payment_id=p.id AND l.leg_type='funding_account'),0)-p.amount_cents
    FROM payments p WHERE p.space_id=?1 AND p.paid_on BETWEEN ?2 AND ?3 AND p.reconcile_status!='draft_import'
  UNION ALL SELECT destination_account_id,currency,amount_cents FROM refunds
    WHERE space_id=?1 AND refunded_on BETWEEN ?2 AND ?3 AND reconcile_status!='draft_import'
  UNION ALL SELECT destination_account_id,currency,amount_cents FROM incomes
    WHERE space_id=?1 AND received_on BETWEEN ?2 AND ?3 AND reconcile_status!='draft_import'
  UNION ALL SELECT * FROM transfer_flows
)
SELECT account_id,currency,SUM(MAX(0,-delta)) debit_cents,SUM(MAX(0,delta)) credit_cents
FROM flows WHERE delta!=0 GROUP BY 1,2 ORDER BY 1,2`;

type Flow = { account_id: string | null; currency: string; debit_cents: number; credit_cents: number };
type Account = { id: string; currency: string; funding_subtype: string };
function reconcile(accounts: Account[], flows: Flow[], evidence: unknown, blocked: boolean) {
  const bank = accounts.filter(a => ["credit_card", "debit_card"].includes(a.funding_subtype));
  const statements = new Map<string, { reference: string; opening_cents: number; closing_cents: number;
    debit_cents: number; credit_cents: number }>();
  for (const row of rows(evidence)) {
    const id = requiredText(row.account_id);
    if (statements.has(id) || !bank.some(a => a.id === id && a.currency === row.currency)) invalid();
    statements.set(id, { reference: requiredText(row.reference), opening_cents: amount(row.opening_cents, true),
      closing_cents: amount(row.closing_cents, true), debit_cents: amount(row.debit_cents), credit_cents: amount(row.credit_cents) });
  }
  const unassigned = flows.filter(f => !accounts.some(a => a.id === f.account_id && a.currency === f.currency));
  for (const f of flows) { amount(f.credit_cents); amount(f.debit_cents); }
  const balances = bank.map(a => {
    const flow = flows.find(f => f.account_id === a.id && f.currency === a.currency);
    const debit_cents = flow?.debit_cents ?? 0, credit_cents = flow?.credit_cents ?? 0;
    const movement_cents = a.funding_subtype === "credit_card" ? debit_cents - credit_cents : credit_cents - debit_cents;
    const statement = statements.get(a.id);
    const difference_cents = statement ? cents(BigInt(statement.closing_cents) - BigInt(statement.opening_cents)
      - BigInt(movement_cents)) : null;
    return { ...a, debit_cents, credit_cents, movement_cents, statement: statement ?? null, difference_cents,
      balanced: !!statement && !blocked && !unassigned.length && difference_cents === 0 &&
        statement.debit_cents === debit_cents && statement.credit_cents === credit_cents };
  });
  return { unassigned, balances, bank_balanced: balances.length > 0 && balances.every(a => a.balanced) };
}

// All projections below share this optimistic read barrier. Include late refunds,
// repayments and reimbursement changes even when their posting dates differ.
const roots = [
  ["payments", "paid_on"], ["source_records", "occurred_on"], ["incomes", "received_on"],
  ["transfers", "transferred_on"], ["refunds"], ["reimbursements"], ["import_batches"], ["accounts"],
] as const;
const versions = roots.map(([table, date]) => {
  const fields = table === "accounts" ? "id,currency,funding_subtype,is_archived" : "id,version";
  return `(SELECT json_group_array(json_array(${fields}) ORDER BY id) FROM ${table} WHERE space_id=?1
    ${date ? "AND " + date + " BETWEEN ?2 AND ?3" : ""})`;
});
const barrier = `json_array(${versions.join(",")})`;
const changed = new AuthError(409, "monthly_preview_changed");

type Saved = { version: number; confirmed_by: string; confirmed_at: string; preview_hash: string; snapshot_json: string };
function unpack(row: Saved) {
  const { snapshot_json, ...info } = row;
  return { ...info, report: JSON.parse(snapshot_json) };
}
export async function monthlyHistory(ctx: ActorContext, id: string, month: string, version?: string) {
  period(month);
  const space = await resolveActiveSpace(ctx.db, ctx.userId, id);
  const fields = "version,confirmed_at,confirmed_by,preview_hash";
  if (version !== undefined) {
    if (!/^[1-9]\d{0,8}$/.test(version)) invalid();
    const row = await ctx.db.prepare(`SELECT ${fields},snapshot_json FROM monthly_reports
      WHERE space_id=? AND month=? AND version=?`).bind(space.id, month, Number(version)).first<Saved>();
    if (!row) throw new AuthError(404, "monthly_report_not_found");
    return unpack(row);
  }
  return { versions: (await ctx.db.prepare(`SELECT ${fields} FROM monthly_reports
    WHERE space_id=? AND month=? ORDER BY version DESC`).bind(space.id, month).all()).results };
}

export async function monthlyReport(ctx: ActorContext, id: string, month: string,
  input: Record<string, unknown>, confirm: boolean) {
  const [date_from, date_to] = period(month);
  const { db } = ctx;
  const space = await resolveActiveSpace(db, ctx.userId, id);
  const bind = [space.id, date_from, date_to] as const;
  const previous = await db.prepare(`SELECT * FROM monthly_reports WHERE space_id=? AND month=?
    ORDER BY version DESC LIMIT 1`).bind(space.id, month).first<Saved>();
  const before = previous ? unpack(previous) : null;
  const version = previous?.version ?? 0;
  const readState = () => db.prepare(`SELECT ${barrier} AS state`).bind(...bind).first<string>("state");
  const state = await readState();
  if (await db.prepare("SELECT 1 FROM import_batches WHERE space_id=? AND status='committing' LIMIT 1")
    .bind(space.id).first()) throw new AuthError(409, "import_commit_in_progress");
  const summary = await getSpendingSummary(ctx, { space_id: space.id, date_from, date_to });
  const sourceRows = await db.prepare(sources).bind(...bind).all<Source>();
  const groups = coverage(sourceRows.results, input.sources ?? []);
  const wallets = groups.filter(s => ["payer_channel", "consumer_channel"].includes(s.source_layer));
  const accounts = await db.prepare(`SELECT id,currency,funding_subtype FROM accounts
    WHERE space_id=? AND account_kind='funding_account' ORDER BY id`).bind(space.id).all<Account>();
  const flows = await db.prepare(movements).bind(...bind).all<Flow>();
  const refunds = await db.prepare(`SELECT r.id,r.match_status,r.reconcile_status,r.refunded_on,r.order_item_id,r.principal_base_cents,
      p.id payment_id,p.paid_on FROM refunds r
    LEFT JOIN order_items i ON i.space_id=r.space_id AND i.id=r.order_item_id
    LEFT JOIN orders o ON o.space_id=i.space_id AND o.id=i.order_id
    LEFT JOIN payments p ON p.space_id=o.space_id AND p.id=o.payment_id
    WHERE r.space_id=?1 AND r.reconcile_status!='draft_import'
      AND (r.refunded_on BETWEEN ?2 AND ?3 OR p.paid_on BETWEEN ?2 AND ?3) ORDER BY r.id`).bind(...bind).all();
  const sourceChanges = await db.prepare(`SELECT s.id, s.import_batch_id, s.disposition, s.disposition_reason,
      s.source_digest, json_extract(s.revision_json,'$.before.id') original_id FROM source_records s
    LEFT JOIN import_batches b ON b.space_id=s.space_id AND b.id=s.import_batch_id
    WHERE s.space_id=?1 AND s.occurred_on BETWEEN ?2 AND ?3 AND (s.import_batch_id IS NULL OR b.status='committed')
      AND (s.disposition='conflict' OR s.revision_json IS NOT NULL) ORDER BY s.id`).bind(...bind).all();
  const pending = groups.some(g => g.pending > 0) || !!summary.needs_review_count ||
    !!summary.income_needs_review_count || refunds.results.some(r => r.reconcile_status === "needs_review");
  const bank = reconcile(accounts.results, flows.results, input.statements ?? [], pending);
  const after = {
    space_id: space.id, month, base_currency: summary.base_currency,
    total_net_expense_base_cents: summary.total_net_expense_base_cents,
    total_income_base_cents: summary.total_income_base_cents,
    wallet_covered: wallets.length > 0 && wallets.every(w => w.covered),
    source_changes: sourceChanges.results,
    sources: groups, pending: pending || bank.unassigned.length > 0, refunds: refunds.results,
    ...bank,
  };
  const preview_hash = await computeRequestHash({ version, after, user_id: ctx.userId, state });
  const result = { before, after, preview_hash, expense_delta_base_cents: before
    ? cents(BigInt(after.total_net_expense_base_cents) - BigInt(before.report.total_net_expense_base_cents)) : null };
  if (!confirm) {
    if (await readState() !== state) throw changed;
    return result;
  }
  if (input.preview_hash !== preview_hash) throw changed;
  if (previous && await computeRequestHash(before!.report) === await computeRequestHash(after))
    throw new AuthError(409, "monthly_report_unchanged");
  const confirmed_at = ctx.clock.nowIso();
  await guardedBatch(db, [
    ctx.credentialGuard(), spaceWriteGuard(db, space.id, ctx.userId),
    batchGuardStatement(db, `${barrier}=?4 AND
      (SELECT COALESCE(MAX(version),0) FROM monthly_reports WHERE space_id=?1 AND month=?5)=?6`,
      [...bind, state, month, version]),
    db.prepare(`INSERT INTO monthly_reports(space_id,month,version,confirmed_by,confirmed_at,preview_hash,snapshot_json)
      VALUES(?,?,?,?,?,?,?)`).bind(space.id, month, version + 1, ctx.userId, confirmed_at, preview_hash, JSON.stringify(after)),
  ], changed);
  return { ...result, version: version + 1, confirmed_at };
}

// Use Source Record calendar dates even if a linked Payment settled on another day.
// A month control is evidence only while the observed groups still match it.
// Project flags in SQLite so no source details or report snapshots leave D1.
const dayFlags = `
  WITH day_rows AS (
    SELECT b.status, s.import_batch_id, ${outcome} AS outcome
    FROM source_records s LEFT JOIN import_batches b
      ON b.space_id=s.space_id AND b.id=s.import_batch_id
    WHERE s.space_id=?1 AND s.occurred_on=?2
  ), latest AS (
    SELECT snapshot_json,confirmed_at FROM monthly_reports WHERE space_id=?1 AND month=substr(?2,1,7)
    ORDER BY version DESC LIMIT 1
  ), controls AS (
    SELECT j.value AS item FROM latest, json_each(snapshot_json,'$.sources') j
    WHERE json_extract(snapshot_json,'$.wallet_covered')=1
  ), observed AS (
    SELECT s.source_platform, s.source_layer, json_extract(s.source_event_key,'$[1]') AS account,
      s.currency, count(*) AS n, sum(s.amount_cents) AS total
    FROM source_records s
    WHERE s.space_id=?1 AND s.occurred_on BETWEEN substr(?2,1,7)||'-01' AND substr(?2,1,7)||'-31'
    GROUP BY 1,2,3,4
  )
  SELECT EXISTS(SELECT 1 FROM day_rows) AS seen,
    EXISTS(SELECT 1 FROM day_rows WHERE (status='committed' OR import_batch_id IS NULL) AND outcome='pending') AS pending,
    EXISTS(SELECT 1 FROM day_rows WHERE status='committed')
    AND NOT EXISTS (
      SELECT 1 FROM import_batches b WHERE b.space_id=?1 AND b.status NOT IN ('committed','rolled_back')
    )
    AND NOT EXISTS (
      SELECT 1 FROM source_records s
      LEFT JOIN import_batches b ON b.space_id=s.space_id AND b.id=s.import_batch_id
      LEFT JOIN import_draft_grants g ON g.space_id=s.space_id AND g.batch_id=b.id
      LEFT JOIN import_file_manifests m ON m.space_id=s.space_id AND m.batch_id=b.id
      WHERE s.space_id=?1 AND s.occurred_on BETWEEN substr(?2,1,7)||'-01' AND substr(?2,1,7)||'-31'
        AND (b.status IS NOT 'committed' OR b.processed_count!=b.row_count
          OR b.committed_at IS NULL OR b.committed_at>(SELECT confirmed_at FROM latest)
          OR json_array_length(coalesce(g.chunk_hashes_json,m.chunk_hashes_json)) IS NOT b.chunk_count OR s.revision_json IS NOT NULL)
    )
    AND EXISTS(SELECT 1 FROM controls)
    AND NOT EXISTS(SELECT 1 FROM controls WHERE json_extract(item,'$.covered') IS NOT 1)
    AND NOT EXISTS (
      SELECT source_platform,source_layer,account,currency,n,total FROM observed
      EXCEPT SELECT json_extract(item,'$.source_platform'),json_extract(item,'$.source_layer'),
        json_extract(item,'$.source_account_id'),json_extract(item,'$.currency'),
        json_extract(item,'$.control.count'),json_extract(item,'$.control.amount_cents') FROM controls
    )
    AND (SELECT count(*) FROM observed) =
        (SELECT count(*) FROM controls WHERE json_extract(item,'$.control.count')>0) AS complete
  FROM reconciliation_day_grants g
  JOIN space_members m ON m.space_id=g.space_id AND m.user_id=g.user_id
  JOIN spaces p ON p.id=m.space_id AND p.status='active'
  WHERE g.space_id=?1 AND g.token_hash=?3 AND g.expires_at>?4 AND g.revoked_at IS NULL`;

export async function readReconciliationDay(db: D1Database, spaceId: string, date: string,
  tokenHash: string, now: string) {
  const row = await db.prepare(dayFlags).bind(spaceId, date, tokenHash, now)
    .first<{ seen: number; complete: number; pending: number }>();
  if (!row) return null;
  return {
    date,
    coverage: row.complete ? "complete" : row.seen ? "partial" : "unknown",
    has_pending: row.pending === 1,
  };
}
