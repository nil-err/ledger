import { AuthError } from "../auth/identity";
import type { LedgerDb } from "../platform/sqlite";
import { computeRequestHashSync } from "./idempotency";
import { optionalText, type DraftRow, type Plan, type SourceRow } from "./import-rows";

type Snapshot = Pick<SourceRow, "id" | "import_batch_id" | "amount_cents" | "currency" | "raw_status"> & {
  source_event_key: string;
  source_digest: string | null;
  source_updated_at: string | null;
};
type Stored = Snapshot & {
  batch_status: string | null;
  direction: string;
  unscoped: string;
  legacy_data: string | null;
};
export type Incoming = DraftRow & {
  metadata: {
    source_event_key: string;
    source_digest: string;
    source_updated_at: string | null;
    revision_json: string | null;
  };
  review?: Plan;
};

function digest(data: Record<string, unknown>): string {
  // File position and observation time are not changes to a transaction.
  // Local linking hints affect approval, but do not revise a bank transaction.
  const { source_row_key, source_updated_at, ...content } = data;
  if (content.bank_csv === "linked") {
    content.bank_csv = "new";
    delete content.evidence_target;
  }
  return computeRequestHashSync(content);
}

function updatedAt(data: Record<string, unknown>): string | null {
  const value = optionalText(data.source_updated_at);
  if (!value) return null;
  if (!/T.*(?:Z|[+-]\d{2}:\d{2})$/.test(value) || !Number.isFinite(Date.parse(value))) {
    throw new AuthError(400, "invalid_source_updated_at");
  }
  return new Date(value).toISOString();
}

function describe({ source, data }: DraftRow) {
  const account = optionalText(data.source_account_id ?? data.channel_account_id) ?? "";
  const event = data.direction ?? source.direction;
  // A refund's merchant order identifies its parent, never the refund itself.
  const preferred =
    event === "refund"
      ? optionalText(data.external_refund_no)
      : source.source_layer === "bank_statement"
        ? source.bank_ref_no
        : source.source_layer === "ecommerce"
          ? source.merchant_order_no
          : null;
  const number = preferred ?? source.external_trade_no;
  const key = JSON.stringify([source.source_layer, account, event, number ?? [source.source_row_key]]);
  const unscoped = JSON.stringify([source.source_layer, event, number ?? [source.source_row_key]]);
  return { key, unscoped, number, hash: digest(data), time: updatedAt(data) };
}

function difference(base: Snapshot, source: Snapshot, latest: Snapshot) {
  const late = Boolean(
    latest.source_updated_at && source.source_updated_at && source.source_updated_at < latest.source_updated_at,
  );
  const reason =
    base.amount_cents !== source.amount_cents || base.currency !== source.currency
      ? "source_amount_conflict"
      : late
        ? "late_source_version"
        : base.raw_status !== source.raw_status
          ? "source_status_changed"
          : "source_content_changed";
  const fields = (row: Snapshot) => ({
    id: row.id,
    batch_id: row.import_batch_id,
    digest: row.source_digest,
    updated_at: row.source_updated_at,
    raw_status: row.raw_status,
    amount_cents: row.amount_cents,
    currency: row.currency,
  });
  return { reason, late, before: fields(base), after: fields(source), latest_record_id: latest.id };
}

export function classifySourceRows(
  db: LedgerDb,
  space: string,
  platform: string,
  rows: DraftRow[],
): Incoming[] {
  const versions = rows.map(describe);
  const keys = rows.map(({ source }) => source.source_row_key);
  const existing = db.all<Stored>(
    `SELECT s.id, s.import_batch_id, s.amount_cents, s.currency, s.raw_status, s.source_event_key,
        s.source_digest, s.source_updated_at, s.direction, b.status AS batch_status,
        json_remove(s.source_event_key, '$[1]') AS unscoped,
        CASE WHEN s.source_digest IS NULL THEN json_extract(s.planned_action_json, '$.data') END AS legacy_data
      FROM source_records s LEFT JOIN import_batches b ON b.space_id = s.space_id AND b.id = s.import_batch_id
      WHERE s.space_id = ? AND s.source_platform = ?
        AND json_remove(s.source_event_key, '$[1]') IN (SELECT value FROM json_each(?)) ORDER BY s.rowid`,
    space,
    platform,
    JSON.stringify(versions.map((v) => v.unscoped)),
  );
  const collisions = db.all<{ source_row_key: string }>(
    `SELECT source_row_key FROM source_records WHERE space_id = ? AND source_platform = ?
     AND source_row_key IN (SELECT value FROM json_each(?))`,
    space,
    platform,
    JSON.stringify(keys),
  );
  const used = new Set(collisions.map((r) => r.source_row_key));
  const accounts = new Set<string>();
  const requested = new Set(versions.map((v) => v.key));
  const reversibleNoise = new Set<string>();
  const events = new Map<string, { base: Snapshot; latest: Snapshot; seen: Set<string> }>();
  for (const record of existing) {
    accounts.add(record.unscoped);
    if (!requested.has(record.source_event_key)) continue;
    if (record.batch_status && record.batch_status !== "committed" && record.import_batch_id !== rows[0]!.source.import_batch_id) {
      if (record.direction !== "neutral") throw new AuthError(409, "source_event_in_progress");
      reversibleNoise.add(record.source_event_key);
    }
    if (record.legacy_data) record.source_digest = digest(JSON.parse(record.legacy_data));
    const key = record.source_event_key;
    const history = events.get(key) ?? { base: record, latest: record, seen: new Set<string>() };
    if (record.source_digest) history.seen.add(record.source_digest);
    if ((record.source_updated_at ?? "") > (history.latest.source_updated_at ?? "")) history.latest = record;
    events.set(key, history);
  }

  const incoming: Incoming[] = [];
  for (const [index, row] of rows.entries()) {
    const { source, data } = row;
    const { key, hash, time, number, unscoped } = versions[index]!;
    const history = events.get(key);
    if (history?.seen.has(hash)) continue;
    if (reversibleNoise.has(key)) throw new AuthError(409, "source_event_in_progress");
    const metadata = { source_event_key: key, source_digest: hash, source_updated_at: time };
    const snapshot: Snapshot = {
      ...metadata,
      id: source.id,
      import_batch_id: source.import_batch_id,
      raw_status: source.raw_status,
      currency: source.currency,
      amount_cents: source.amount_cents,
    };
    const revision = history ? difference(history.base, snapshot, history.latest) : null;
    let lock = revision?.reason;
    if (!history) {
      if (source.direction === "neutral" && data.needs_review === true) {
        lock = source.disposition_reason ?? "needs_review";
      } else if (source.direction !== "neutral") {
        if (!number) lock = "missing_source_identifier";
        else if (accounts.has(unscoped)) lock = "source_account_conflict";
      }
    }
    accounts.add(unscoped);
    if (history) {
      history.seen.add(hash);
      if ((time ?? "") > (history.latest.source_updated_at ?? "")) history.latest = snapshot;
    } else {
      events.set(key, { base: snapshot, latest: snapshot, seen: new Set([hash]) });
    }
    if (used.has(source.source_row_key)) source.source_row_key = "version:" + source.id;
    used.add(source.source_row_key);
    incoming.push({
      ...row,
      metadata: { ...metadata, revision_json: revision ? JSON.stringify(revision) : null },
      ...(lock ? { review: { kind: "revision", lock, targets: [] } satisfies Plan } : {}),
    });
  }
  return incoming;
}
