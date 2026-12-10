import { spaceWriteGuard } from "../auth/spaces";
import { AuthError, guardedBatch } from "../auth/identity";
import { batchGuardStatement, isBatchGuardConflictError } from "../platform/d1";
import { GC_MAX_ATTEMPTS, PENDING_GC_GRACE_SECONDS } from "./attachments";
import { resolveActiveSpace, type ActiveSpace, type ActorContext } from "./dictionaries";
import { computeRequestHash, serializeSanitizedIdempotencyResponse } from "./idempotency";
import {
  date, DISPOSITIONS, insert, integer, LAYERS, normalizeRow, object, optionalText, postTransfer, requiredText,
  draftEntity, type Disposition, type DraftRow, type Layer, type Plan, type SourceRow,
} from "./import-rows";
import {
  matchPaymentQuery, matchRefund, planExisting, postRefund, prepareEnrichment, proposeHistoricalRefunds, reconciliationLinks,
  refundMatchQuery, selectRefundMatch,
} from "./import-reconcile";

const MAX_ROWS = 50_000;
const STATE_CONFLICT = new AuthError(409, "import_batch_changed");
const MISSING = new AuthError(404, "import_batch_not_found");
type BatchStatus = "draft" | "committing" | "committed" | "rolling_back" | "rolled_back";
type Batch = {
  id: string; source_platform: string; source_layer: Layer; status: BatchStatus; version: number; row_count: number;
  processed_count: number; summary_json: string;
};
type ActionData = { plan: Plan; data: Record<string, unknown> };
type RollbackConflict = { type: string; id: string };
export class ImportRollbackConflict extends AuthError {
  constructor(readonly conflicts: RollbackConflict[]) { super(409, "import_rollback_conflict"); }
}
const importFields = {
  action: { type: "string", enum: ["list", "preview", "list_records", "commit", "rollback"] },
  space_id: { type: "string" },
  batch_id: { type: "string" },
  batch_size: { type: "integer" },
  disposition: { type: "string", enum: DISPOSITIONS },
  limit: { type: "integer" },
  offset: { type: "integer" },
};
export const importBatchInputSchema = {
  type: "object", properties: importFields, required: ["action"], additionalProperties: false,
} as const;

export async function hasImportReconcileSchema(db: D1Database) {
  return Boolean(await db.prepare("SELECT 1 FROM sqlite_master WHERE type = 'table' AND name = 'source_records'").first());
}
async function importSpace(ctx: ActorContext, id: unknown) {
  const space = await resolveActiveSpace(ctx.db, ctx.userId, id);
  if (!await hasImportReconcileSchema(ctx.db)) throw new AuthError(404, "import_schema_unavailable");
  return space;
}
function writeGuards(ctx: ActorContext, space: ActiveSpace) {
  return [ctx.credentialGuard(), spaceWriteGuard(ctx.db, space.id, ctx.userId),
    batchGuardStatement(ctx.db, "EXISTS (SELECT 1 FROM spaces WHERE id = ? AND base_currency = ? AND timezone = ?)",
      [space.id, space.base_currency, space.timezone])];
}
function batchGuard(db: D1Database, space: string, batch: Batch) {
  return batchGuardStatement(db, "EXISTS (SELECT 1 FROM import_batches WHERE space_id = ? AND id = ? AND version = ?)",
    [space, batch.id, batch.version]);
}
async function requireBatch(db: D1Database, space: string, id: unknown) {
  const found = await db.prepare("SELECT * FROM import_batches WHERE space_id = ? AND id = ?")
    .bind(space, requiredText(id)).first<Batch>();
  if (!found) throw MISSING;
  return found;
}
function assertKeys(input: Record<string, unknown>, allowed: string[]) {
  if (Object.keys(input).some((key) => !allowed.includes(key))) throw new AuthError(400, "invalid_arguments");
}

export async function createImportBatch(ctx: ActorContext, args: Record<string, unknown>) {
  assertKeys(args, ["space_id", "source_platform", "source_layer", "filename", "source_file_sha256"]);
  const space = await importSpace(ctx, args.space_id);
  const layer = requiredText(args.source_layer) as Layer;
  if (!LAYERS.includes(layer)) throw new AuthError(400, "invalid_source_layer");
  const hash = optionalText(args.source_file_sha256);
  if (hash !== null && !/^[0-9a-f]{64}$/.test(hash)) throw new AuthError(400, "invalid_source_file_sha256");
  const id = crypto.randomUUID();
  await guardedBatch(ctx.db, [...writeGuards(ctx, space), insert(ctx.db, "import_batches", {
    id, space_id: space.id, created_by_user_id: ctx.userId, source_layer: layer,
    source_platform: requiredText(args.source_platform, 64), filename: requiredText(args.filename), source_file_sha256: hash,
    status: "draft", created_at: ctx.clock.nowIso(),
  })], STATE_CONFLICT);
  return requireBatch(ctx.db, space.id, id);
}

function isRetryableWrite(error: unknown) {
  return error === STATE_CONFLICT || isBatchGuardConflictError(error) ||
    /UNIQUE constraint failed: source_records\.space_id/.test(String(error));
}

export async function ingestImportChunk(ctx: ActorContext, batchId: string, args: Record<string, unknown>) {
  assertKeys(args, ["space_id", "chunk_index", "rows"]);
  const space = await importSpace(ctx, args.space_id);
  const index = integer(args.chunk_index, 0);
  const values = args.rows;
  if (!Array.isArray(values) || values.length < 1 || values.length > 100) throw new AuthError(400, "invalid_chunk_size");
  const { db } = ctx;
  const key = batchId + ":" + index;
  const hash = await computeRequestHash(values);

  for (let attempt = 0; attempt < 3; attempt++) {
    const batch = await requireBatch(db, space.id, batchId);
    const replay = await db.prepare(`SELECT actor_user_id, request_hash, response_json FROM idempotency_records
      WHERE space_id = ? AND scope = 'import_batch_chunk' AND idempotency_key = ?`)
      .bind(space.id, key).first<{ actor_user_id: string; request_hash: string; response_json: string }>();
    if (replay) {
      if (replay.actor_user_id !== ctx.userId) throw new AuthError(403, "idempotency_forbidden");
      if (replay.request_hash !== hash) throw new AuthError(409, "idempotency_conflict");
      return { ...JSON.parse(replay.response_json), idempotent_replay: true };
    }
    if (batch.status !== "draft") throw new AuthError(409, "import_batch_not_draft");
    const now = ctx.clock.nowIso();
    const seen = new Set<string>();
    const rows: DraftRow[] = [];
    for (const value of values) {
      const normalized = normalizeRow(value, batch, space, now);
      if (!seen.has(normalized.source.source_row_key)) rows.push(normalized);
      seen.add(normalized.source.source_row_key);
    }
    const existing = await db.prepare(`SELECT source_row_key FROM source_records WHERE space_id = ? AND source_platform = ?
      AND source_row_key IN (SELECT value FROM json_each(?))`)
      .bind(space.id, batch.source_platform, JSON.stringify([...seen])).all<{ source_row_key: string }>();
    const duplicate = new Set(existing.results.map((entry) => entry.source_row_key));
    const incoming = rows.filter(({ source }) => !duplicate.has(source.source_row_key));
    if (batch.row_count + incoming.length > MAX_ROWS) throw new AuthError(409, "import_row_limit");
    const categories = new Map((await db.prepare(`SELECT direction, MIN(id) AS id FROM categories
      WHERE space_id = ? AND level = 2 AND is_archived = 0 GROUP BY direction`).bind(space.id)
      .all<{ direction: string; id: string }>()).results.map((category) => [category.direction, category.id]));
    const matches = incoming.map((row) => matchPaymentQuery(db, space.id, row));
    const refundQueries = incoming.filter((row) => row.source.direction === "refund")
      .map((row) => refundMatchQuery(db, space.id, row.source, row.data));
    const queries = [...matches.flatMap((query) => query ? [query] : []), ...refundQueries];
    const matchesOut = queries.length ? await db.batch(queries) : [];
    const statements = [...writeGuards(ctx, space), batchGuard(db, space.id, batch)];
    let matchedIndex = 0;
    let refundIndex = queries.length - refundQueries.length;
    let plannedRefundMatches = 0;
    let ignored = 0;
    let conflicts = 0;
    let review = 0;
    let planned = 0;
    for (const [i, row] of incoming.entries()) {
      const { source, data } = row;
      const candidates = matches[i] ? matchesOut[matchedIndex++]!.results as Parameters<typeof planExisting>[1] : [];
      const reconcile = planExisting(source, candidates);
      const { plan, statements: entities } = reconcile ? { plan: reconcile, statements: [] } : draftEntity(ctx, space, row, categories, now);
      if (plan.kind === "refund") {
        const match = selectRefundMatch(source, data, matchesOut[refundIndex++]!.results as Parameters<typeof selectRefundMatch>[2]);
        if (match.matched) {
          plannedRefundMatches++;
          plan.needs_review = false;
          plan.refund_match = { status: "matched", item_id: match.matched.id };
        } else if (match.candidate) {
          plan.refund_match = { status: "candidate", item_id: match.candidate.id };
        }
      }
      const disposition = plan.lock ? "conflict" : source.disposition;
      ignored += Number(disposition === "ignored");
      conflicts += Number(disposition === "conflict");
      review += Number(Boolean(plan.needs_review));
      planned += Number(!plan.lock && (plan.kind === "bank" || plan.kind === "detail"));
      statements.push(insert(db, "source_records", {
        ...source, space_id: space.id, disposition, disposition_reason: plan.lock ?? source.disposition_reason,
        planned_action_json: JSON.stringify({ plan, data }), created_at: now, updated_at: now,
      }), ...entities);
      if (plan.lock) statements.push(...reconciliationLinks(db, space.id, source, plan.targets, "conflict_target", now));
    }
    const summary = JSON.parse(batch.summary_json);
    const result = { batch_id: batch.id, chunk_index: index, accepted_count: incoming.length,
      deduped_count: values.length - incoming.length, row_count: batch.row_count + incoming.length };
    statements.push(
      db.prepare(`UPDATE import_batches SET row_count = ?, chunk_count = chunk_count + 1,
        ignored_count = ignored_count + ?, conflict_count = conflict_count + ?, needs_review_count = needs_review_count + ?,
        summary_json = ?, version = version + 1 WHERE space_id = ? AND id = ?`)
        .bind(result.row_count, ignored, conflicts, review, JSON.stringify({
          ...summary, planned_enrichment_count: (summary.planned_enrichment_count ?? 0) + planned,
          planned_refund_match_count: (summary.planned_refund_match_count ?? 0) + plannedRefundMatches,
        }), space.id, batch.id),
      insert(db, "idempotency_records", {
        space_id: space.id, scope: "import_batch_chunk", idempotency_key: key, actor_user_id: ctx.userId,
        credential_namespace: ctx.credentialNamespace, request_hash: hash, status: "completed", resource_id: batch.id,
        response_json: serializeSanitizedIdempotencyResponse(result), import_batch_id: batch.id, created_at: now,
        expires_at: "9999-12-31T23:59:59.999Z",
      }),
    );
    try {
      await db.batch(statements);
      return { ...result, idempotent_replay: false };
    } catch (error) {
      if (isRetryableWrite(error)) continue;
      if (/constraint failed/i.test(String(error))) throw new AuthError(400, "invalid_import_row");
      throw error;
    }
  }
  throw STATE_CONFLICT;
}

function actionData(row: SourceRow): ActionData {
  return JSON.parse(row.planned_action_json!) as ActionData;
}
async function planPost(ctx: ActorContext, space: ActiveSpace, row: SourceRow, now: string,
  match: Awaited<ReturnType<typeof matchRefund>>, projectedItems: string[],
) {
  const { db } = ctx;
  const { plan, data } = actionData(row);
  let disposition: Disposition = "linked";
  let reason: string | null = null;
  let needsReview = Boolean(plan.needs_review);
  const statements: D1PreparedStatement[] = [];
  const target = plan.targets[0];
  let reimbursements: string[] | undefined;
  if (plan.kind === "ignored") return { statements, disposition: "ignored" as const, needsReview: false, reason: row.disposition_reason };
  if (plan.kind === "bank" || plan.kind === "detail") {
    const proposed = await prepareEnrichment(db, space, row, plan, data, now);
    disposition = proposed.conflict ? "conflict" : "enriched";
    reason = proposed.conflict ?? null;
    statements.push(...proposed.statements, ...reconciliationLinks(db, space.id, row, proposed.targets,
      proposed.conflict ? "conflict_target" : plan.kind === "bank" ? "settlement_calibration" : "enrichment", now));
    return { statements, disposition, reason, needsReview: false };
  }
  if (plan.kind === "transfer") {
    const transfer = { type: "transfer", id: crypto.randomUUID() } as const;
    statements.push(...postTransfer(ctx, space, row, data, transfer.id, now),
      ...reconciliationLinks(db, space.id, row, [transfer], "primary", now));
  } else {
    if (plan.kind === "refund") {
      const refund = await postRefund(ctx, space, target!.id, now, match, projectedItems);
      if (refund.conflictTarget) {
        return {
          statements: reconciliationLinks(db, space.id, row, [refund.conflictTarget], "conflict_target", now),
          disposition: "conflict" as const, reason: "external_refund_already_recorded", needsReview: false,
        };
      }
      statements.push(...refund.statements);
      needsReview = refund.needsReview;
      reimbursements = refund.reimbursements;
    }
    if (plan.kind === "income" || plan.kind === "purchase") {
      for (const entity of plan.targets) {
        const table = entity.type + "s";
        statements.push(db.prepare(`UPDATE ${table} SET reconcile_status = ?, version = version + 1, updated_at = ?
          WHERE space_id = ? AND id = ? AND reconcile_status = 'draft_import'`)
          .bind(needsReview && entity.type !== "order" && entity.type !== "order_item" ? "needs_review" : "reconciled",
            now, space.id, entity.id));
      }
    }
    statements.push(...reconciliationLinks(db, space.id, row, plan.targets, "primary", now));
    if (plan.kind === "purchase") statements.push(...proposeHistoricalRefunds(db, space.id, row, plan, now));
  }
  return { statements, disposition, reason, needsReview, reimbursements };
}

async function commit(ctx: ActorContext, space: ActiveSpace, original: Batch, size: number) {
  const { db } = ctx;
  for (let attempt = 0; attempt < 3; attempt++) {
    const batch = attempt ? await requireBatch(db, space.id, original.id) : original;
    if (batch.status === "committed") return batch;
    if (batch.status !== "draft" && batch.status !== "committing") throw new AuthError(409, "import_batch_not_committable");
    const summary = JSON.parse(batch.summary_json);
    const selection = await db.prepare(`SELECT rowid AS seq, * FROM source_records NOT INDEXED
      WHERE space_id = ? AND import_batch_id = ? AND rowid > ? ORDER BY rowid LIMIT ?`)
      .bind(space.id, batch.id, summary.commit_cursor ?? 0, size).all<SourceRow>();
    const now = ctx.clock.nowIso();
    let conflicts = 0;
    let enriched = 0;
    let review = 0;
    let count = 0;
    let cursor = summary.commit_cursor ?? 0;
    let financial = false;
    const statements = [...writeGuards(ctx, space), batchGuard(db, space.id, batch)];
    const plannedPayments = new Set<string>();
    const projected = new Set<string>();
    const reimbursed = new Set<string>();
    for (const row of selection.results) {
      const { plan, data } = actionData(row);
      const existingAction = plan.kind === "detail" || plan.kind === "bank";
      const projectedItems = [...projected];
      const match = plan.kind === "refund" ? await matchRefund(ctx, space, row, data, projectedItems) : {};
      // Replan a second mutation of the same Payment against its next committed version.
      if (existingAction && plan.targets.some((p) => plannedPayments.has(p.id))) break;
      if (match.matched && plannedPayments.has(match.matched.payment_id)) break;
      if (existingAction) plan.targets.forEach((p) => plannedPayments.add(p.id));
      if (match.matched) plannedPayments.add(match.matched.payment_id);
      if (plan.kind === "purchase") for (const item of plan.targets.filter((target) => target.type === "order_item")) {
        projected.add(item.id);
      }
      const post = await planPost(ctx, space, row, now, match, projectedItems);
      if (post.reimbursements?.some((id) => reimbursed.has(id))) break;
      post.reimbursements?.forEach((id) => reimbursed.add(id));
      conflicts += Number(post.disposition === "conflict") - Number(row.disposition === "conflict");
      enriched += Number(post.disposition === "enriched");
      review += Number(post.needsReview) - Number(Boolean(plan.needs_review));
      count++;
      cursor = row.seq;
      financial ||= ["purchase", "income", "transfer", "refund"].includes(plan.kind) || post.disposition === "enriched";
      statements.push(...post.statements,
        db.prepare(`UPDATE source_records SET disposition = ?, disposition_reason = ?, version = version + 1,
          updated_at = ? WHERE space_id = ? AND id = ?`).bind(post.disposition, post.reason, now, space.id, row.id));
    }
    const processed = batch.processed_count + count;
    // A pre-M2 draft can have business rows without corresponding Source Records.
    const legacy = !count && batch.status === "draft" && batch.row_count > 0 && !summary.commit_cursor;
    if (legacy) {
      for (const table of ["payments", "orders", "order_items", "refunds", "incomes"]) {
        const reviewCondition = table === "refunds" ? "match_status != 'matched'" :
          table === "payments" ? "funding_account_id IS NULL AND amount_cents > 0" :
          table === "incomes" ? "destination_account_id IS NULL" : "0";
        statements.push(db.prepare(`UPDATE ${table} SET reconcile_status = CASE WHEN ${reviewCondition}
          THEN 'needs_review' ELSE 'reconciled' END, version = version + 1, updated_at = ?
          WHERE space_id = ? AND import_batch_id = ? AND reconcile_status = 'draft_import'`).bind(now, space.id, batch.id));
      }
      financial = true;
    }
    const done = legacy || processed === batch.row_count;
    if (financial) statements.push(db.prepare(`UPDATE spaces SET base_currency_locked = 1, updated_at = ?
      WHERE id = ? AND base_currency_locked = 0`).bind(now, space.id));
    statements.push(db.prepare(`UPDATE import_batches SET status = ?, processed_count = ?,
      conflict_count = conflict_count + ?, enriched_count = enriched_count + ?, needs_review_count = needs_review_count + ?,
      summary_json = ?, committed_at = ?, version = version + 1 WHERE space_id = ? AND id = ?`)
      .bind(done ? "committed" : "committing", legacy ? batch.row_count : processed, conflicts, enriched, review,
        JSON.stringify({ ...summary, commit_cursor: cursor }), done ? now : null, space.id, batch.id));
    try {
      await db.batch(statements);
      return requireBatch(db, space.id, batch.id);
    } catch (error) {
      if (isRetryableWrite(error) || /FOREIGN KEY constraint failed|UNIQUE constraint failed: refunds\.space_id, refunds\.order_item_id, refunds\.external_refund_no/.test(String(error))) continue;
      throw error;
    }
  }
  throw STATE_CONFLICT;
}

const BUSINESS = ["incomes", "refunds", "order_items", "orders", "payments", "transfers"] as const;
const TARGET_COLUMNS = ["income", "refund", "order_item", "order", "payment", "transfer"] as const;

function referencesBatch(alias: string, targets: readonly string[]) {
  return targets.map((target) => `${alias}.${target}_id IN
    (SELECT id FROM ${target}s WHERE space_id = ?1 AND import_batch_id = ?2)`).join(" OR ");
}

function planImportAttachmentCleanup(db: D1Database, space: string, batch: string, now: string) {
  const targets = referencesBatch("r", ["order_item", "order", "payment"]);
  const expiredPending = `f.space_id = ?1 AND f.status = 'pending' AND f.put_url_expires_at <= ?3
    AND EXISTS (SELECT 1 FROM upload_tickets r WHERE r.space_id = f.space_id AND r.claimed_file_id = f.id AND (${targets}))`;
  return [
    // Queue the staging key before removing the ticket, and allow any in-flight PUT to finish before GC.
    db.prepare(`INSERT INTO file_gc_jobs (id, space_id, file_id, r2_key, reason, not_before_at, max_attempts, created_at, updated_at)
      SELECT lower(hex(randomblob(16))), f.space_id, f.id, f.staging_r2_key, 'pending_expired',
        MAX(?3, strftime('%Y-%m-%dT%H:%M:%fZ', f.put_url_expires_at, ?4)), ?5, ?3, ?3
      FROM files f WHERE ${expiredPending}
      ON CONFLICT(r2_key) WHERE status IN ('queued', 'processing') DO NOTHING`)
      .bind(space, batch, now, `+${PENDING_GC_GRACE_SECONDS} seconds`, GC_MAX_ATTEMPTS),
    db.prepare(`UPDATE files AS f SET status = 'expired', version = version + 1, last_write_token = ?4
      WHERE ${expiredPending}`).bind(space, batch, now, crypto.randomUUID()),
    db.prepare(`DELETE FROM upload_tickets AS r WHERE r.space_id = ?1 AND (${targets})
      AND ((r.claimed_file_id IS NULL AND r.expires_at <= ?3 AND r.used_at IS NULL)
        OR EXISTS (SELECT 1 FROM files f WHERE f.space_id = r.space_id AND f.id = r.claimed_file_id
          AND f.status IN ('expired', 'deleting', 'deleted')))`).bind(space, batch, now),
  ];
}

function rollbackChecks() {
  const sameSpace = "r.space_id = ?1";
  const external = "r.import_batch_id IS NOT ?2";
  const itemParent = "SELECT id FROM order_items WHERE space_id = ?1 AND import_batch_id = ?2";
  const sourceParent = "SELECT id FROM source_records WHERE space_id = ?1 AND import_batch_id = ?2";
  const ownRef = (table: string, where: string) => `SELECT '${table}' AS type, r.id FROM ${table} r WHERE ${sameSpace} AND (${where})`;
  return [
    ...BUSINESS.map((table) => ownRef(table, "r.import_batch_id = ?2 AND r.manually_edited_at IS NOT NULL")),
    ownRef("orders", `${external} AND (${referencesBatch("r", ["payment"])})`),
    ownRef("order_items", `${external} AND (${referencesBatch("r", ["order"])})`),
    ownRef("refunds", `${external} AND (r.order_item_id IN (${itemParent}) OR r.candidate_order_item_id IN (${itemParent}))`),
    ownRef("incomes", `${external} AND r.linked_order_item_id IN (${itemParent})`),
    ownRef("source_record_links", `r.source_record_id NOT IN (${sourceParent}) AND (${referencesBatch("r", TARGET_COLUMNS)})`),
    ...["allocation_adjustments", "reimbursement_items"].map((table) => ownRef(table, `r.order_item_id IN (${itemParent})`)),
    ...["file_links", "upload_tickets"].map((table) => ownRef(table, referencesBatch("r", ["order_item", "order", "payment"]))),
  ];
}

async function rollback(ctx: ActorContext, space: ActiveSpace, batch: Batch, size: number) {
  if (batch.status === "rolled_back") return batch;
  if (batch.status !== "draft" && batch.status !== "rolling_back") throw new AuthError(409, "import_batch_not_rollbackable");
  const { db } = ctx;
  const now = ctx.clock.nowIso();
  const bindings = [space.id, batch.id] as const;
  const checks = rollbackChecks();
  const statements = [...writeGuards(ctx, space), batchGuard(db, space.id, batch)];
  if (batch.status === "draft") statements.push(...planImportAttachmentCleanup(db, ...bindings, now));
  const conflictStart = statements.length;
  if (batch.status === "draft") statements.push(
    ...checks.map((check) => db.prepare(`${check} ORDER BY r.id LIMIT 100`).bind(...bindings)),
    db.prepare(`UPDATE import_batches SET status = 'rolling_back' WHERE space_id = ?1 AND id = ?2
      AND ${checks.map((check) => `NOT EXISTS (${check})`).join(" AND ")}`).bind(...bindings),
  );
  const running = "EXISTS (SELECT 1 FROM import_batches WHERE space_id = ?1 AND id = ?2 AND status = 'rolling_back')";
  const owned = "space_id = ?1 AND import_batch_id = ?2";
  const phases = [
    ["source_record_links", `space_id = ?1 AND source_record_id IN (SELECT id FROM source_records WHERE ${owned})`],
    ["source_records", owned],
    ["incomes", owned],
    ["refunds", owned],
    ["payment_legs", `space_id = ?1 AND payment_id IN (SELECT id FROM payments WHERE ${owned})`],
    ["order_items", owned], ["orders", owned], ["payments", owned], ["transfers", owned], ["idempotency_records", owned],
  ] as const;
  const cleared: string[] = [];
  for (const [table, where] of phases) {
    statements.push(db.prepare(`DELETE FROM ${table} WHERE rowid IN (SELECT rowid FROM ${table} WHERE ${where}
      AND ${running}${cleared.map((sql) => " AND " + sql).join("")} ORDER BY rowid LIMIT ?3)`).bind(...bindings, size));
    if (table === "source_records") statements.push(db.prepare(`UPDATE import_batches
      SET processed_count = MIN(row_count, processed_count + changes())
      WHERE space_id = ?1 AND id = ?2 AND status = 'rolling_back'`).bind(...bindings));
    cleared.push(`NOT EXISTS (SELECT 1 FROM ${table} WHERE ${where})`);
  }
  statements.push(db.prepare(`UPDATE import_batches SET
     status = CASE WHEN ${cleared.join(" AND ")} THEN 'rolled_back' ELSE 'rolling_back' END,
     rolled_back_at = CASE WHEN ${cleared.join(" AND ")} THEN ?3 END,
     processed_count = CASE WHEN ${cleared.join(" AND ")} THEN row_count ELSE processed_count END,
     version = version + 1 WHERE space_id = ?1 AND id = ?2 AND status = 'rolling_back'`).bind(...bindings, now));
  const result = await guardedBatch(db, statements, STATE_CONFLICT);
  const conflicts = batch.status === "draft"
    ? result.slice(conflictStart, conflictStart + checks.length).flatMap((entry) => entry.results as RollbackConflict[]).slice(0, 100) : [];
  if (conflicts.length) throw new ImportRollbackConflict(conflicts);
  return requireBatch(db, space.id, batch.id);
}

export async function listSourceRecords(ctx: ActorContext, space: ActiveSpace, args: Record<string, unknown>) {
  const limit = integer(args.limit ?? 50, 1, 100);
  const offset = integer(args.offset ?? 0, 0);
  const disposition = optionalText(args.disposition);
  if (disposition && !DISPOSITIONS.includes(disposition as Disposition)) throw new AuthError(400, "invalid_disposition");
  const from = args.date_from === undefined ? null : date(args.date_from);
  const to = args.date_to === undefined ? null : date(args.date_to);
  if (from && to && from > to) throw new AuthError(400, "invalid_date_range");
  const filters = `WHERE s.space_id = ?1 AND (?2 IS NULL OR s.import_batch_id = ?2)
    AND (?3 IS NULL OR s.disposition = ?3) AND (?4 IS NULL OR s.occurred_on >= ?4)
    ${args.reviewable_only === true ? "AND (s.import_batch_id IS NULL OR EXISTS (SELECT 1 FROM import_batches b WHERE b.space_id = s.space_id AND b.id = s.import_batch_id AND b.status IN ('draft','committing','committed')))" : ""}
    AND (?5 IS NULL OR s.occurred_on <= ?5) AND (?6 IS NULL OR
      instr(lower(COALESCE(s.counterparty_name,'') || ' ' || COALESCE(s.external_trade_no,'') || ' ' || s.source_row_key), lower(?6)) > 0)`;
  const bindings = [space.id, optionalText(args.batch_id), disposition, from, to, optionalText(args.search)];
  const [records, count] = await ctx.db.batch<Record<string, unknown>>([
    ctx.db.prepare(`SELECT s.id, s.import_batch_id, s.source_platform, s.source_layer, s.source_row_key, s.currency, s.amount_cents,
      s.external_trade_no, s.merchant_order_no, s.bank_ref_no, s.occurred_on, s.occurred_at, s.direction, s.raw_status,
      s.counterparty_name, s.raw_payload_json, s.disposition, s.disposition_reason, s.version,
      (SELECT b.status FROM import_batches b WHERE b.space_id = s.space_id AND b.id = s.import_batch_id) AS batch_status,
      (SELECT json_group_array(json_object('role', l.link_role, 'payment_id', l.payment_id, 'order_id', l.order_id,
        'order_item_id', l.order_item_id, 'refund_id', l.refund_id, 'transfer_id', l.transfer_id, 'income_id', l.income_id,
        'payment_version', p.version, 'payment_amount_cents', p.amount_cents,
        'frozen_items', json((SELECT json_group_array(json_object('id', i.id, 'title', i.title))
          FROM order_items i JOIN orders o ON o.space_id = i.space_id AND o.id = i.order_id
          WHERE o.space_id = p.space_id AND o.payment_id = p.id AND i.allocation_frozen = 1))))
        FROM source_record_links l LEFT JOIN payments p ON p.space_id = l.space_id AND p.id = l.payment_id
        WHERE l.space_id = s.space_id AND l.source_record_id = s.id) AS targets_json
      FROM source_records s ${filters} ORDER BY s.occurred_on DESC, s.id LIMIT ?7 OFFSET ?8`).bind(...bindings, limit, offset),
    ctx.db.prepare(`SELECT COUNT(*) AS count FROM source_records s ${filters}`).bind(...bindings),
  ]);
  return { space_id: space.id, limit, offset, total_count: Number(count!.results[0]!.count),
    source_records: records!.results.map(({ targets_json, ...record }) => ({
      ...record, targets: JSON.parse(String(targets_json)) as Record<string, unknown>[],
    })) };
}

export async function manageImportBatch(ctx: ActorContext, args: Record<string, unknown>) {
  assertKeys(args, Object.keys(importFields));
  const space = await importSpace(ctx, args.space_id);
  const { db } = ctx;
  if (args.action === "list") {
    const limit = integer(args.limit ?? 50, 1, 100);
    const offset = integer(args.offset ?? 0, 0);
    const batches = await db.prepare("SELECT * FROM import_batches WHERE space_id = ? ORDER BY created_at DESC, id LIMIT ? OFFSET ?")
      .bind(space.id, limit, offset).all<Batch>();
    return { space_id: space.id, batches: batches.results, limit, offset };
  }
  const batch = await requireBatch(db, space.id, args.batch_id);
  switch (args.action) {
    case "preview": return batch;
    case "list_records": return listSourceRecords(ctx, space, args);
    case "commit": return commit(ctx, space, batch, integer(args.batch_size ?? 50, 1, 100));
    case "rollback": return rollback(ctx, space, batch, integer(args.batch_size ?? 50, 1, 100));
    default: throw new AuthError(400, "invalid_action");
  }
}

export async function resolveSourceConflict(ctx: ActorContext, args: Record<string, unknown>) {
  assertKeys(args, ["action", "space_id", "source_record_id", "resolution", "expected_version", "expected_payment_version", "reason",
    "order_item_id", "allocated_order_cents", "allocated_payment_cents", "allocated_base_cents"]);
  const space = await importSpace(ctx, args.space_id);
  const { db } = ctx;
  const recordId = requiredText(args.source_record_id);
  const version = integer(args.expected_version, 1);
  const row = await db.prepare(`SELECT s.* FROM source_records s JOIN import_batches b ON b.space_id = s.space_id
    AND b.id = s.import_batch_id WHERE s.space_id = ? AND s.id = ? AND b.status = 'committed'`)
    .bind(space.id, recordId).first<SourceRow>();
  if (!row) throw new AuthError(404, "source_record_not_found");
  if (row.disposition !== "conflict" || row.version !== version) throw new AuthError(409, "source_conflict_changed");
  const now = ctx.clock.nowIso();
  const guards = [...writeGuards(ctx, space),
    batchGuardStatement(db, "EXISTS (SELECT 1 FROM source_records WHERE space_id = ? AND id = ? AND version = ? AND disposition = 'conflict')",
      [space.id, recordId, version])];
  const resolution = args.resolution;
  if (resolution !== "keep_existing" && resolution !== "apply_incoming") throw new AuthError(400, "invalid_resolution");
  const reason = optionalText(args.reason, 500);
  const apply = resolution === "apply_incoming";
  const result = { action: "resolve_source_conflict" as const, source_record_id: recordId,
    disposition: apply ? "enriched" : "ignored", version: version + 1 };
  if (apply) {
    const { plan, data } = actionData(row);
    if (plan.kind !== "detail" && plan.kind !== "bank") throw new AuthError(409, "source_conflict_not_applicable");
    if (!reason) throw new AuthError(400, "reason_required");
    const expectedPaymentVersion = integer(args.expected_payment_version, 1);
    const allocations = args.order_item_id === undefined ? undefined : {
      itemId: requiredText(args.order_item_id), order: integer(args.allocated_order_cents, 0),
      payment: integer(args.allocated_payment_cents, 0), base: integer(args.allocated_base_cents, 0),
    };
    const proposal = await prepareEnrichment(db, space, row, plan, data, now, {
      ctx, paymentVersion: expectedPaymentVersion, reason, ...(allocations ? { allocations } : {}),
    });
    if (proposal.conflict) throw new AuthError(409, proposal.conflict === "allocation_frozen"
      ? "adjust_frozen_allocation_required" : proposal.conflict);
    guards.push(...proposal.statements, ...reconciliationLinks(db, space.id, row, proposal.targets,
      plan.kind === "bank" ? "settlement_calibration" : "enrichment", now));
  }
  await guardedBatch(db, [...guards,
    db.prepare(`UPDATE source_records SET disposition = ?, disposition_reason = ?, version = version + 1, updated_at = ?
      WHERE space_id = ? AND id = ?`).bind(result.disposition, reason ?? "kept_existing", now, space.id, recordId),
    db.prepare(`UPDATE import_batches SET conflict_count = conflict_count - 1, enriched_count = enriched_count + ?,
      ignored_count = ignored_count + ?, version = version + 1 WHERE space_id = ? AND id = ?`)
      .bind(Number(apply), Number(!apply), space.id, row.import_batch_id),
  ], STATE_CONFLICT);
  return result;
}
