import { TOKEN_PATTERN } from "../auth/crypto";
import { AuthError } from "../auth/identity";
import { assertSpaceWrite } from "../auth/spaces";
import {
  deleteObjectIfUnreferenced,
  MAX_IMPORT_ORIGINAL_BYTES,
  sha256Hex,
  type FileObjectStore,
} from "../platform/object-store";
import { sqliteErrorMessage, type LedgerDb } from "../platform/sqlite";
import {
  applyEvidenceLinkInTx,
  assertNewBankEntryInTx,
  bankEvidence,
  planBankRows,
  walletCredit,
} from "./bank-evidence";
import { resolveActiveSpace, type ActiveSpace, type ActorContext } from "./dictionaries";
import {
  computeRequestHashSync,
  executeIdempotentCommand,
  parseIdempotencyKey,
  serializeSanitizedIdempotencyResponse,
} from "./idempotency";
import {
  applyEnrichmentInTx,
  assertNewBankPaymentInTx,
  currentBankPayment,
  historicalAmbiguity,
  linkReconciliationTargetsInTx,
  matchPaymentCandidates,
  matchRefund,
  planExisting,
  postRefundInTx,
  previewRefund,
  priorRefundPlansInTx,
  projectRefundItems,
  proposeHistoricalRefundsInTx,
  queryRefundMatches,
} from "./import-reconcile";
import {
  date,
  DISPOSITIONS,
  draftEntityInTx,
  insertRow,
  integer,
  LAYERS,
  normalizeRow,
  optionalText,
  postTransferInTx,
  requiredText,
  type Disposition,
  type Layer,
  type Plan,
  type SourceRow,
} from "./import-rows";
import { classifySourceRows } from "./import-versions";

const MAX_ROWS = 50_000;
const STATE_CONFLICT = new AuthError(409, "import_batch_changed");
const MISSING = new AuthError(404, "import_batch_not_found");
type BatchStatus = "draft" | "committing" | "committed" | "rolling_back" | "rolled_back";
type Batch = {
  id: string;
  filename: string;
  created_by_user_id: string;
  source_file_sha256: string | null;
  source_platform: string;
  source_layer: Layer;
  status: BatchStatus;
  version: number;
  row_count: number;
  processed_count: number;
  chunk_count: number;
  summary_json: string;
};
type ActionData = { plan: Plan; data: Record<string, unknown> };
type RollbackConflict = { type: string; id: string };
export class ImportRollbackConflict extends AuthError {
  constructor(readonly conflicts: RollbackConflict[]) {
    super(409, "import_rollback_conflict");
  }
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
  type: "object",
  properties: importFields,
  required: ["action"],
  additionalProperties: false,
} as const;

export const mcpImportBatchInputSchema = {
  type: "object",
  properties: {
    ...importFields,
    action: { type: "string", enum: ["list", "preview", "list_records", "rollback"] },
  },
  required: ["action"],
  additionalProperties: false,
} as const;

function assertWriteInTx(ctx: ActorContext, space: ActiveSpace): void {
  ctx.assertCredential();
  assertSpaceWrite(ctx.db, space.id, ctx.userId);
  const ok = ctx.db.get(
    "SELECT 1 FROM spaces WHERE id = ? AND base_currency = ? AND timezone = ?",
    space.id,
    space.base_currency,
    space.timezone,
  );
  if (!ok) throw STATE_CONFLICT;
}

function requireBatch(db: LedgerDb, space: string, id: unknown): Batch {
  const found = db.get<Batch>("SELECT * FROM import_batches WHERE space_id = ? AND id = ?", space, requiredText(id));
  if (!found) throw MISSING;
  return found;
}

function assertKeys(input: Record<string, unknown>, allowed: string[]): void {
  if (Object.keys(input).some((key) => !allowed.includes(key))) throw new AuthError(400, "invalid_arguments");
}

export function createImportBatch(
  ctx: ActorContext,
  args: Record<string, unknown>,
  draftPatId: string | null,
  keyHeader: string | undefined,
  ingest = false,
): Batch {
  assertKeys(args, [
    "space_id",
    "source_platform",
    "source_layer",
    "filename",
    "source_file_sha256",
    "chunk_hashes",
    ...(args.source_layer === "bank_statement" ? ["origin"] : []),
  ]);
  const space = resolveActiveSpace(ctx.db, ctx.userId, args.space_id);
  const layer = requiredText(args.source_layer) as Layer;
  if (!LAYERS.includes(layer)) throw new AuthError(400, "invalid_source_layer");
  const hash = optionalText(args.source_file_sha256);
  if (hash !== null && !/^[0-9a-f]{64}$/.test(hash)) throw new AuthError(400, "invalid_source_file_sha256");
  const { db } = ctx;
  const id = crypto.randomUUID();
  const hashes = args.chunk_hashes;
  const file = !!hash || !!draftPatId || ctx.credentialNamespace === "web" || hashes !== undefined;
  if (
    file &&
    (!hash ||
      !Array.isArray(hashes) ||
      (!hashes.length && !ingest) ||
      hashes.length > MAX_ROWS ||
      hashes.some((value) => typeof value !== "string" || !TOKEN_PATTERN.test(value)))
  ) {
    throw new AuthError(400, "invalid_draft_manifest");
  }
  const platform = requiredText(args.source_platform, 64);
  const filename = requiredText(args.filename);

  const insertBatchInTx = () => {
    insertRow(db, "import_batches", {
      ...(Array.isArray(hashes) ? { summary_json: JSON.stringify({ expected_chunks: hashes.length }) } : {}),
      id,
      space_id: space.id,
      created_by_user_id: ctx.userId,
      source_layer: layer,
      source_platform: platform,
      filename,
      source_file_sha256: hash,
      status: "draft",
      created_at: ctx.clock.nowIso(),
    });
  };

  if (!file && keyHeader === undefined) {
    db.tx(() => {
      assertWriteInTx(ctx, space);
      insertBatchInTx();
    });
    return requireBatch(db, space.id, id);
  }

  const key = parseIdempotencyKey(keyHeader, ingest ? 288 : 128);
  if (key.includes(",")) throw new AuthError(400, "invalid_idempotency_key");
  const requestHash = computeRequestHashSync({ ...args, space_id: space.id });

  const result = executeIdempotentCommand({
    db,
    clock: ctx.clock,
    spaceId: space.id,
    actorUserId: ctx.userId,
    credentialNamespace: ctx.credentialNamespace,
    scope: "import_batch_draft",
    idempotencyKey: key,
    canonicalPayload: { draftPatId, requestHash },
    verifyAccess: () => assertWriteInTx(ctx, space),
    run: () => {
      if (draftPatId) {
        const grant = db.get<{ request_hash: string; batch_id: string | null }>(
          "SELECT request_hash, batch_id FROM import_draft_grants WHERE pat_id = ? AND space_id = ?",
          draftPatId,
          space.id,
        );
        if (!grant) throw new AuthError(403, "draft_grant_forbidden");
        if (grant.request_hash !== requestHash) throw new AuthError(409, "idempotency_conflict");
        if (grant.batch_id !== null) throw STATE_CONFLICT;
      }
      insertBatchInTx();
      if (draftPatId) {
        db.run(
          "UPDATE import_draft_grants SET batch_id = ?, chunk_hashes_json = ? WHERE pat_id = ?",
          id,
          JSON.stringify(hashes),
          draftPatId,
        );
      } else if (file && Array.isArray(hashes) && hashes.length) {
        insertRow(db, "import_file_manifests", {
          space_id: space.id,
          batch_id: id,
          chunk_hashes_json: JSON.stringify(hashes),
        });
      }
      return { resourceId: id, result: { id } };
    },
  });
  return requireBatch(db, space.id, result.resourceId);
}

export async function importOriginal(
  ctx: ActorContext,
  store: FileObjectStore | undefined,
  spaceId: string,
  batchId: string,
  upload?: { request: Request; draftPatId: string | null },
): Promise<Response> {
  const space = resolveActiveSpace(ctx.db, ctx.userId, requiredText(spaceId));
  const batch = requireBatch(ctx.db, space.id, batchId);
  const summary = JSON.parse(batch.summary_json) as { expected_chunks?: number; original_size?: number };
  // Zero is an explicit original-only draft. It never accepts rows.
  if (summary.expected_chunks === undefined || !batch.source_file_sha256) throw new AuthError(404, "import_original_missing");
  if (!store) throw new AuthError(503, "import_storage_unavailable");

  if (upload) {
    const grant = ctx.db.value<string>(
      "SELECT pat_id FROM import_draft_grants WHERE space_id = ? AND batch_id = ?",
      "pat_id",
      space.id,
      batch.id,
    );
    if ((grant ?? null) !== upload.draftPatId || batch.created_by_user_id !== ctx.userId) {
      throw new AuthError(403, "draft_grant_forbidden");
    }
    if (batch.status !== "draft") throw new AuthError(409, "import_batch_not_draft");
    if (upload.request.headers.get("Content-Type") !== "application/octet-stream") {
      throw new AuthError(415, "invalid_original_type");
    }
    const bytes = new Uint8Array(await upload.request.arrayBuffer());
    if (!bytes.byteLength || bytes.byteLength > MAX_IMPORT_ORIGINAL_BYTES) {
      throw new AuthError(413, "invalid_original_size");
    }
    if (sha256Hex(bytes) !== batch.source_file_sha256) throw new AuthError(409, "import_digest_mismatch");

    store.put(bytes, batch.source_file_sha256);
    try {
      ctx.db.tx(() => {
        assertWriteInTx(ctx, space);
        const live = requireBatch(ctx.db, space.id, batch.id);
        if (live.version !== batch.version || live.status !== "draft") throw STATE_CONFLICT;
        const liveSummary = JSON.parse(live.summary_json) as { original_size?: number };
        if (liveSummary.original_size !== undefined && liveSummary.original_size !== null) {
          if (liveSummary.original_size !== bytes.byteLength) throw STATE_CONFLICT;
          return;
        }
        ctx.db.run(
          `UPDATE import_batches SET summary_json = json_set(summary_json,'$.original_size',?),
             version = version + 1 WHERE space_id = ? AND id = ?`,
          bytes.byteLength,
          space.id,
          batch.id,
        );
      });
    } catch (error) {
      // L-10: Clean up newly stored object if DB transaction failed and no other active record references it.
      deleteObjectIfUnreferenced(ctx.db, store, batch.source_file_sha256);
      throw error;
    }
    return new Response(null, { status: 204 });
  }

  if (!summary.original_size) throw new AuthError(404, "import_original_missing");
  const bytes = store.read(batch.source_file_sha256);
  if (!bytes) throw new AuthError(404, "import_original_missing");
  if (bytes.byteLength !== summary.original_size || sha256Hex(bytes) !== batch.source_file_sha256) {
    throw new AuthError(409, "import_digest_mismatch");
  }
  const suffix = /\.(zip|csv|xlsx|pdf)$/i.exec(batch.filename)?.[1]?.toLowerCase() ?? "bin";
  return new Response(Buffer.from(bytes), {
    headers: {
      "Content-Type": "application/octet-stream",
      "X-Content-Type-Options": "nosniff",
      "Content-Disposition": `attachment; filename="statement.${suffix}"`,
      "Cache-Control": "private, no-store",
      "X-Content-SHA256": batch.source_file_sha256,
    },
  });
}

function requireOriginal(store: FileObjectStore | undefined, batch: Batch, size: number | undefined) {
  if (!size || !batch.source_file_sha256 || store?.stat(batch.source_file_sha256)?.sizeBytes !== size)
    throw new AuthError(409, "import_original_missing");
}

export function ingestImportChunk(
  ctx: ActorContext,
  batchId: string,
  args: Record<string, unknown>,
  draftPatId: string | null,
  store?: FileObjectStore,
) {
  if (batchId !== batchId.trim()) throw MISSING;
  assertKeys(args, ["space_id", "chunk_index", "rows"]);
  const space = resolveActiveSpace(ctx.db, ctx.userId, args.space_id);
  const index = integer(args.chunk_index, 0, draftPatId ? MAX_ROWS - 1 : Number.MAX_SAFE_INTEGER);
  const values = args.rows;
  if (!Array.isArray(values) || values.length < 1 || values.length > 100) {
    throw new AuthError(400, "invalid_chunk_size");
  }
  const pending: unknown[] = [...values];
  while (pending.length) {
    const item = pending.pop();
    if (!item || typeof item !== "object") continue;
    for (const [key, value] of Object.entries(item)) {
      if (/^(?:(?:xlsx|zip|office|file|decrypt)[_-]?)?(?:password|passphrase)$/i.test(key)) {
        throw new AuthError(400, "invalid_arguments");
      }
      if (value && typeof value === "object") pending.push(value);
    }
  }
  const { db } = ctx;
  const key = batchId + ":" + index;
  const hash = computeRequestHashSync(values);

  try {
    return db.tx(() => {
      assertWriteInTx(ctx, space);
      const grant = db.get<{ pat_id: string; expected: string | null }>(
        `SELECT pat_id, json_extract(chunk_hashes_json, '$[' || ? || ']') AS expected
         FROM import_draft_grants WHERE space_id = ? AND batch_id = ?`,
        String(index),
        space.id,
        batchId,
      );
      if ((grant?.pat_id ?? null) !== draftPatId) throw new AuthError(403, "draft_grant_forbidden");
      if (grant && grant.expected !== hash) throw new AuthError(409, "idempotency_conflict");

      const batch = requireBatch(db, space.id, batchId);
      const manifest = JSON.parse(batch.summary_json) as {
        expected_chunks?: number;
        original_size?: number;
        planned_enrichment_count?: number;
        planned_refund_match_count?: number;
      };
      if (manifest.expected_chunks !== undefined) {
        if (batch.created_by_user_id !== ctx.userId) throw new AuthError(403, "draft_grant_forbidden");
        requireOriginal(store, batch, manifest.original_size);
        if (!grant) {
          if (index >= manifest.expected_chunks) throw new AuthError(409, "idempotency_conflict");
          const expected = db.value<string>(
            `SELECT json_extract(chunk_hashes_json, '$[' || ? || ']') AS expected
             FROM import_file_manifests WHERE space_id = ? AND batch_id = ?`,
            "expected",
            String(index),
            space.id,
            batchId,
          );
          if (expected !== hash) throw new AuthError(409, "idempotency_conflict");
        }
      }

      const replay = db.get<{ actor_user_id: string; request_hash: string; response_json: string }>(
        `SELECT actor_user_id, request_hash, response_json FROM idempotency_records
         WHERE space_id = ? AND scope = 'import_batch_chunk' AND idempotency_key = ?`,
        space.id,
        key,
      );
      if (replay) {
        if (replay.actor_user_id !== ctx.userId) throw new AuthError(403, "idempotency_forbidden");
        if (replay.request_hash !== hash) throw new AuthError(409, "idempotency_conflict");
        return { ...(JSON.parse(replay.response_json) as Record<string, unknown>), idempotent_replay: true };
      }
      if (batch.status !== "draft") throw new AuthError(409, "import_batch_not_draft");

      const now = ctx.clock.nowIso();
      const incoming = classifySourceRows(
        db,
        space.id,
        batch.source_platform,
        values.map((value) => normalizeRow(value, batch, space, now)),
      );
      if (batch.row_count + incoming.length > MAX_ROWS) throw new AuthError(409, "import_row_limit");
      const categories = new Map(
        db
          .all<{ direction: string; id: string }>(
            `SELECT direction, MIN(id) AS id FROM categories
             WHERE space_id = ? AND level = 2 AND is_archived = 0 GROUP BY direction`,
            space.id,
          )
          .map((category) => [category.direction, category.id]),
      );
      planBankRows(db, space, incoming, !!grant || !!manifest.expected_chunks);

      // Query refund matches BEFORE inserting new draft entities from this chunk so projection matches pre-chunk DB state.
      const preRefundMatches = new Map<number, ReturnType<typeof queryRefundMatches>>();
      const plans: Plan[] = [];
      let plannedRefundMatches = 0;
      let ignored = 0;
      let conflicts = 0;
      let review = 0;
      let planned = 0;

      for (const [i, row] of incoming.entries()) {
        if (!row.review && row.source.direction === "refund") {
          preRefundMatches.set(i, queryRefundMatches(db, space.id, row.source, row.data));
        }
      }

      for (const row of incoming) {
        const { source, data } = row;
        const candidates = row.review ? [] : matchPaymentCandidates(db, space.id, row, row.metadata.source_event_key);
        const reconcile = row.review ?? planExisting(source, candidates, data);
        const plan = reconcile ?? draftEntityInTx(ctx, space, row, categories, now);
        plans.push(plan);
      }

      const purchases = preRefundMatches.size
        ? incoming.flatMap((row, i) => projectRefundItems(row, plans[i]!, i))
        : [];
      const previous = manifest.planned_refund_match_count
        ? priorRefundPlansInTx(
            db,
            space.id,
            batch.id,
            incoming.flatMap(({ source }, i) => (plans[i]!.kind === "purchase" ? [source] : [])),
            now,
          )
        : null;
      const reserved = previous?.reserved ?? new Map<string, number>();
      if (previous) {
        plannedRefundMatches -= previous.withdrawn;
        review += previous.withdrawn;
      }

      for (const [i, row] of incoming.entries()) {
        const { source, data } = row;
        const plan = plans[i]!;
        if (plan.kind === "refund") {
          const match = previewRefund(row, i, preRefundMatches.get(i) ?? [], purchases, reserved);
          if (match.matched) {
            plannedRefundMatches += 1;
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
        insertRow(db, "source_records", {
          ...source,
          ...row.metadata,
          space_id: space.id,
          disposition,
          disposition_reason: plan.lock ?? source.disposition_reason,
          planned_action_json: JSON.stringify({ plan, data }),
          created_at: now,
          updated_at: now,
        });
        if (plan.lock) {
          linkReconciliationTargetsInTx(db, space.id, source, plan.targets, "conflict_target", now);
        }
      }

      const result = {
        batch_id: batch.id,
        chunk_index: index,
        accepted_count: incoming.length,
        deduped_count: values.length - incoming.length,
        row_count: batch.row_count + incoming.length,
      };
      db.run(
        `UPDATE import_batches SET row_count = ?, chunk_count = chunk_count + 1,
           ignored_count = ignored_count + ?, conflict_count = conflict_count + ?, needs_review_count = needs_review_count + ?,
           summary_json = ?, version = version + 1 WHERE space_id = ? AND id = ?`,
        result.row_count,
        ignored,
        conflicts,
        review,
        JSON.stringify({
          ...manifest,
          planned_enrichment_count: (manifest.planned_enrichment_count ?? 0) + planned,
          planned_refund_match_count: (manifest.planned_refund_match_count ?? 0) + plannedRefundMatches,
        }),
        space.id,
        batch.id,
      );
      insertRow(db, "idempotency_records", {
        space_id: space.id,
        scope: "import_batch_chunk",
        idempotency_key: key,
        actor_user_id: ctx.userId,
        credential_namespace: ctx.credentialNamespace,
        request_hash: hash,
        status: "completed",
        resource_id: batch.id,
        response_json: serializeSanitizedIdempotencyResponse(result),
        import_batch_id: batch.id,
        created_at: now,
        expires_at: "9999-12-31T23:59:59.999Z",
      });
      return { ...result, idempotent_replay: false };
    });
  } catch (error) {
    if (error instanceof AuthError) throw error;
    if (/constraint failed/i.test(sqliteErrorMessage(error))) throw new AuthError(400, "invalid_import_row");
    throw error;
  }
}

function actionData(row: SourceRow): ActionData {
  return JSON.parse(row.planned_action_json!) as ActionData;
}

function applyPostInTx(
  ctx: ActorContext,
  space: ActiveSpace,
  row: SourceRow,
  now: string,
  match: ReturnType<typeof matchRefund>,
  ambiguousFrom: Map<string, string>,
): { disposition: Disposition; reason: string | null; needsReview: boolean } {
  const { db } = ctx;
  const { plan, data } = actionData(row);
  let disposition: Disposition = "linked";
  let reason: string | null = null;
  let needsReview = Boolean(plan.needs_review);
  const target = plan.targets[0];
  const reverse = walletCredit(row);

  if (reverse && (plan.kind === "income" || plan.kind === "refund")) {
    if (bankEvidence(db, space, row, data)) {
      db.run(
        `DELETE FROM ${plan.kind}s WHERE space_id=? AND id=? AND import_batch_id=?
         AND reconcile_status='draft_import' AND idempotency_key=?`,
        space.id,
        target!.id,
        row.import_batch_id,
        "import:" + row.id,
      );
      return { disposition: "conflict", needsReview: false, reason: "bank_evidence_changed" };
    }
    assertNewBankEntryInTx(db, space, row, data);
  }
  if (data.bank_csv && plan.kind === "purchase") {
    assertNewBankPaymentInTx(db, space.id, row, data);
  } else if (data.bank_csv && ["transfer", "refund", "income"].includes(plan.kind)) {
    assertNewBankEntryInTx(db, space, row, data);
  }
  if ((data.bank_csv || reverse) && plan.kind === "linked") {
    const current =
      row.direction === "expense"
        ? currentBankPayment(db, space.id, row, data)
        : bankEvidence(db, space, row, data);
    const hit = current?.targets[0];
    const version = hit && current?.versions?.[hit.id];
    if (
      !hit ||
      version === undefined ||
      (data.bank_csv !== "counterpart" && (target?.id !== hit.id || version !== plan.versions?.[hit.id]))
    ) {
      return { disposition: "conflict", needsReview: false, reason: "bank_evidence_changed" };
    }
    applyEvidenceLinkInTx(db, space, row, hit, version, now, data);
    return { disposition, reason, needsReview };
  }
  if (plan.kind === "revision") {
    return { disposition: "conflict", needsReview: false, reason: row.disposition_reason };
  }
  if (plan.kind === "ignored") {
    return { disposition: "ignored", needsReview: false, reason: row.disposition_reason };
  }
  if (plan.kind === "bank" || plan.kind === "detail") {
    const proposed = applyEnrichmentInTx(db, space, row, plan, data, now);
    disposition = proposed.conflict ? "conflict" : "enriched";
    reason = proposed.conflict ?? null;
    linkReconciliationTargetsInTx(
      db,
      space.id,
      row,
      proposed.targets,
      proposed.conflict ? "conflict_target" : plan.kind === "bank" ? "settlement_calibration" : "enrichment",
      now,
    );
    return { disposition, reason, needsReview: false };
  }
  if (plan.kind === "transfer") {
    const transfer = { type: "transfer", id: crypto.randomUUID() } as const;
    postTransferInTx(ctx, space, row, data, transfer.id, now);
    linkReconciliationTargetsInTx(db, space.id, row, [transfer], "primary", now);
    return { disposition, reason, needsReview };
  }
  if (plan.kind === "refund") {
    const refund = postRefundInTx(ctx, space, target!.id, now, match);
    if (refund.conflictTarget) {
      linkReconciliationTargetsInTx(db, space.id, row, [refund.conflictTarget], "conflict_target", now);
      return { disposition: "conflict", reason: "external_refund_already_recorded", needsReview: false };
    }
    needsReview = refund.needsReview;
  }
  if (plan.kind === "income" || plan.kind === "purchase") {
    for (const entity of plan.targets) {
      const table = entity.type + "s";
      db.run(
        `UPDATE ${table} SET reconcile_status = ?, version = version + 1, updated_at = ?
         WHERE space_id = ? AND id = ? AND reconcile_status = 'draft_import'`,
        needsReview && entity.type !== "order" && entity.type !== "order_item" ? "needs_review" : "reconciled",
        now,
        space.id,
        entity.id,
      );
    }
  }
  linkReconciliationTargetsInTx(db, space.id, row, plan.targets, "primary", now);
  if (plan.kind === "purchase") {
    proposeHistoricalRefundsInTx(db, space.id, row, plan, now, ambiguousFrom, data);
  }
  return { disposition, reason, needsReview };
}

function commit(ctx: ActorContext, space: ActiveSpace, batchId: string, size: number, store?: FileObjectStore): Batch {
  const { db } = ctx;
  return db.tx(() => {
    assertWriteInTx(ctx, space);
    const batch = requireBatch(db, space.id, batchId);
    if (batch.status === "committed") return batch;
    if (batch.status !== "draft" && batch.status !== "committing") {
      throw new AuthError(409, "import_batch_not_committable");
    }
    const summary = JSON.parse(batch.summary_json) as {
      expected_chunks?: number;
      original_size?: number;
      commit_cursor?: number;
    };
    if (summary.expected_chunks) requireOriginal(store, batch, summary.original_size);
    if (batch.status === "draft") {
      if (summary.expected_chunks === 0) throw new AuthError(409, "import_batch_not_committable");
      if (summary.expected_chunks && batch.chunk_count !== summary.expected_chunks) {
        throw new AuthError(409, "import_chunks_missing");
      }
      const expected = db.value<number>(
        `SELECT json_array_length(chunk_hashes_json) AS n
         FROM import_draft_grants WHERE space_id = ? AND batch_id = ?`,
        "n",
        space.id,
        batch.id,
      );
      if (expected !== undefined && expected !== null && batch.chunk_count !== expected) {
        throw new AuthError(409, "import_chunks_missing");
      }
    }

    const selection = db.all<SourceRow>(
      `SELECT rowid AS seq, * FROM source_records
       WHERE space_id = ? AND import_batch_id = ? AND rowid > ? ORDER BY rowid LIMIT ?`,
      space.id,
      batch.id,
      summary.commit_cursor ?? 0,
      size,
    );
    const now = ctx.clock.nowIso();
    let conflicts = 0;
    let enriched = 0;
    let review = 0;
    let count = 0;
    let cursor = summary.commit_cursor ?? 0;
    let financial = false;
    const projected: string[] = [];
    const ambiguousFrom = historicalAmbiguity(
      db,
      space.id,
      batch.id,
      selection.filter((row) => row.direction === "expense" && actionData(row).plan.kind === "purchase"),
    );

    for (const row of selection) {
      const { plan, data } = actionData(row);
      const match = plan.kind === "refund" ? matchRefund(ctx, space, row, data, projected, plan.refund_match) : {};
      if (plan.kind === "purchase") {
        for (const item of plan.targets.filter((target) => target.type === "order_item")) {
          projected.push(item.id);
        }
      }
      const post = applyPostInTx(ctx, space, row, now, match, ambiguousFrom);
      conflicts += Number(post.disposition === "conflict") - Number(row.disposition === "conflict");
      enriched += Number(post.disposition === "enriched");
      review += Number(post.needsReview) - Number(Boolean(plan.needs_review));
      count += 1;
      cursor = row.seq!;
      financial ||= ["purchase", "income", "transfer", "refund"].includes(plan.kind) || post.disposition === "enriched";
      db.run(
        `UPDATE source_records SET disposition = ?, disposition_reason = ?, version = version + 1,
           updated_at = ? WHERE space_id = ? AND id = ?`,
        post.disposition,
        post.reason,
        now,
        space.id,
        row.id,
      );
    }

    const processed = batch.processed_count + count;
    const legacy = !count && batch.status === "draft" && batch.row_count > 0 && !summary.commit_cursor;
    if (legacy) {
      for (const table of ["payments", "orders", "order_items", "refunds", "incomes"]) {
        const reviewCondition =
          table === "refunds"
            ? "match_status != 'matched'"
            : table === "payments"
              ? "funding_account_id IS NULL AND amount_cents > 0"
              : table === "incomes"
                ? "destination_account_id IS NULL"
                : "0";
        db.run(
          `UPDATE ${table} SET reconcile_status = CASE WHEN ${reviewCondition}
             THEN 'needs_review' ELSE 'reconciled' END, version = version + 1, updated_at = ?
           WHERE space_id = ? AND import_batch_id = ? AND reconcile_status = 'draft_import'`,
          now,
          space.id,
          batch.id,
        );
      }
      financial = true;
    }
    const done = legacy || processed === batch.row_count;
    if (financial) {
      db.run(
        "UPDATE spaces SET base_currency_locked = 1, updated_at = ? WHERE id = ? AND base_currency_locked = 0",
        now,
        space.id,
      );
    }
    db.run(
      `UPDATE import_batches SET status = ?, processed_count = ?,
         conflict_count = conflict_count + ?, enriched_count = enriched_count + ?, needs_review_count = needs_review_count + ?,
         summary_json = ?, committed_at = ?, version = version + 1 WHERE space_id = ? AND id = ?`,
      done ? "committed" : "committing",
      legacy ? batch.row_count : processed,
      conflicts,
      enriched,
      review,
      JSON.stringify({ ...summary, commit_cursor: cursor }),
      done ? now : null,
      space.id,
      batch.id,
    );
    return requireBatch(db, space.id, batch.id);
  });
}

const BUSINESS = ["incomes", "refunds", "order_items", "orders", "payments", "transfers"] as const;
const TARGET_COLUMNS = ["income", "refund", "order_item", "order", "payment", "transfer"] as const;

function referencesBatch(alias: string, targets: readonly string[]) {
  return targets
    .map((target) => `${alias}.${target}_id IN (SELECT id FROM ${target}s WHERE space_id = ?1 AND import_batch_id = ?2)`)
    .join(" OR ");
}

function rollbackChecks() {
  const sameSpace = "r.space_id = ?1";
  const external = "r.import_batch_id IS NOT ?2";
  const itemParent = "SELECT id FROM order_items WHERE space_id = ?1 AND import_batch_id = ?2";
  const sourceParent = "SELECT id FROM source_records WHERE space_id = ?1 AND import_batch_id = ?2";
  const ownRef = (table: string, where: string) =>
    `SELECT '${table}' AS type, r.id FROM ${table} r WHERE ${sameSpace} AND (${where})`;
  return [
    ...BUSINESS.map((table) => ownRef(table, "r.import_batch_id = ?2 AND r.manually_edited_at IS NOT NULL")),
    ownRef("orders", `${external} AND (${referencesBatch("r", ["payment"])})`),
    ownRef("order_items", `${external} AND (${referencesBatch("r", ["order"])})`),
    ownRef("refunds", `${external} AND (r.order_item_id IN (${itemParent}) OR r.candidate_order_item_id IN (${itemParent}))`),
    ownRef("incomes", `${external} AND r.linked_order_item_id IN (${itemParent})`),
    ownRef("source_record_links", `r.source_record_id NOT IN (${sourceParent}) AND (${referencesBatch("r", TARGET_COLUMNS)})`),
    ...["allocation_adjustments", "reimbursement_items"].map((table) => ownRef(table, `r.order_item_id IN (${itemParent})`)),
    ownRef("consumable_logs", `r.order_item_id IN (${itemParent}) OR r.order_item_id IN
      (SELECT order_item_id FROM refunds WHERE space_id = ?1 AND import_batch_id = ?2)`),
    ownRef("fixed_assets", `r.order_item_id IN (${itemParent}) OR r.order_item_id IN
      (SELECT order_item_id FROM refunds WHERE space_id = ?1 AND import_batch_id = ?2)`),
    ownRef("file_links", referencesBatch("r", ["order_item", "order", "payment"])),
    ownRef("upload_tickets", `r.used_at IS NULL AND (${referencesBatch("r", ["order_item", "order", "payment"])})`),
  ];
}

function rollback(
  ctx: ActorContext,
  space: ActiveSpace,
  batchId: string,
  size: number,
  store?: FileObjectStore,
): Batch {
  const { db } = ctx;
  const now = ctx.clock.nowIso();
  const updated = db.tx(() => {
    assertWriteInTx(ctx, space);
    const batch = requireBatch(db, space.id, batchId);
    if (batch.status === "rolled_back") return batch;
    if (batch.status !== "draft" && batch.status !== "rolling_back") {
      throw new AuthError(409, "import_batch_not_rollbackable");
    }

    if (batch.status === "draft") {
      // Remove expired unused upload tickets referencing this draft batch.
      const targets = referencesBatch("r", ["order_item", "order", "payment"]);
      db.run(
        `DELETE FROM upload_tickets AS r
         WHERE r.space_id = ?1 AND (${targets}) AND r.used_at IS NULL AND r.expires_at <= ?3`,
        space.id,
        batch.id,
        now,
      );

      const conflicts: RollbackConflict[] = [];
      for (const check of rollbackChecks()) {
        const rows = db.all<RollbackConflict>(`${check} ORDER BY r.id LIMIT 100`, space.id, batch.id);
        conflicts.push(...rows);
        if (conflicts.length >= 100) break;
      }
      if (conflicts.length > 0) {
        throw new ImportRollbackConflict(conflicts.slice(0, 100));
      }
      // Once no active file_links or live unused tickets remain, drop used upload_tickets referencing this batch
      // so the child payments/orders/order_items can be deleted cleanly without violating FK constraints.
      db.run(
        `DELETE FROM upload_tickets AS r
         WHERE r.space_id = ?1 AND (${targets}) AND r.used_at IS NOT NULL`,
        space.id,
        batch.id,
      );

      db.run(
        "UPDATE import_batches SET status = 'rolling_back' WHERE space_id = ?1 AND id = ?2",
        space.id,
        batch.id,
      );
    }

    const owned = "space_id = ?1 AND import_batch_id = ?2";
    const phases = [
      ["source_record_links", `space_id = ?1 AND source_record_id IN (SELECT id FROM source_records WHERE ${owned})`],
      ["source_records", owned],
      ["incomes", owned],
      ["refunds", owned],
      ["payment_legs", `space_id = ?1 AND payment_id IN (SELECT id FROM payments WHERE ${owned})`],
      ["order_items", owned],
      ["orders", owned],
      ["payments", owned],
      ["transfers", owned],
      ["idempotency_records", owned],
    ] as const;

    let allCleared = true;
    for (const [table, where] of phases) {
      const del = db.run(
        `DELETE FROM ${table} WHERE rowid IN (SELECT rowid FROM ${table} WHERE ${where} ORDER BY rowid LIMIT ?3)`,
        space.id,
        batch.id,
        size,
      );
      if (table === "source_records" && del.changes > 0) {
        db.run(
          `UPDATE import_batches
           SET processed_count = MIN(row_count, processed_count + ?)
           WHERE space_id = ? AND id = ? AND status = 'rolling_back'`,
          del.changes,
          space.id,
          batch.id,
        );
      }
      const remaining = db.get(`SELECT 1 FROM ${table} WHERE ${where} LIMIT 1`, space.id, batch.id);
      if (remaining) {
        allCleared = false;
        break;
      }
    }

    db.run(
      `UPDATE import_batches SET
         status = CASE WHEN ?3 THEN 'rolled_back' ELSE 'rolling_back' END,
         rolled_back_at = CASE WHEN ?3 THEN ?4 ELSE rolled_back_at END,
         processed_count = CASE WHEN ?3 THEN row_count ELSE processed_count END,
         summary_json = CASE WHEN ?3 THEN json_remove(summary_json, '$.original_size') ELSE summary_json END,
         version = version + 1
       WHERE space_id = ?1 AND id = ?2 AND status = 'rolling_back'`,
      space.id,
      batch.id,
      allCleared ? 1 : 0,
      now,
    );
    return requireBatch(db, space.id, batch.id);
  });

  // L-10: Immediately remove unreferenced original file once batch is rolled_back.
  if (updated.status === "rolled_back" && updated.source_file_sha256 && store) {
    deleteObjectIfUnreferenced(db, store, updated.source_file_sha256);
  }
  return updated;
}

export function listSourceRecords(ctx: ActorContext, space: ActiveSpace, args: Record<string, unknown>) {
  const limit = integer(args.limit ?? 50, 1, 100);
  const offset = integer(args.offset ?? 0, 0);
  const disposition = optionalText(args.disposition);
  if (disposition && !DISPOSITIONS.includes(disposition as Disposition)) {
    throw new AuthError(400, "invalid_disposition");
  }
  const from = args.date_from === undefined ? null : date(args.date_from);
  const to = args.date_to === undefined ? null : date(args.date_to);
  if (from && to && from > to) throw new AuthError(400, "invalid_date_range");
  const filters = `WHERE s.space_id = ?1 AND (?2 IS NULL OR s.import_batch_id = ?2)
    AND (?3 IS NULL OR s.disposition = ?3) AND (?4 IS NULL OR s.occurred_on >= ?4)
    ${
      args.reviewable_only === true
        ? "AND (s.import_batch_id IS NULL OR EXISTS (SELECT 1 FROM import_batches b WHERE b.space_id = s.space_id AND b.id = s.import_batch_id AND b.status IN ('draft','committing','committed')))"
        : ""
    }
    AND (?5 IS NULL OR s.occurred_on <= ?5) AND (?6 IS NULL OR
      instr(lower(COALESCE(s.counterparty_name,'') || ' ' || COALESCE(s.external_trade_no,'') || ' ' ||
        COALESCE(json_extract(s.planned_action_json, '$.data.source_row_key'), s.source_row_key)), lower(?6)) > 0)`;
  const bindings = [space.id, optionalText(args.batch_id), disposition, from, to, optionalText(args.search)] as const;
  const records = ctx.db.all<Record<string, unknown>>(
    `SELECT s.id, s.import_batch_id, s.source_platform, s.source_layer,
      COALESCE(json_extract(s.planned_action_json, '$.data.source_row_key'), s.source_row_key) AS source_row_key,
      json_extract(s.source_event_key, '$[1]') AS source_account_id, s.source_digest, s.source_updated_at, s.revision_json,
      s.currency, s.amount_cents,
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
      FROM source_records s ${filters} ORDER BY s.occurred_on DESC, s.id LIMIT ?7 OFFSET ?8`,
    ...bindings,
    limit,
    offset,
  );
  const count = ctx.db.value<number>(`SELECT COUNT(*) AS count FROM source_records s ${filters}`, "count", ...bindings) ?? 0;
  return {
    space_id: space.id,
    limit,
    offset,
    total_count: count,
    source_records: records.map(({ targets_json, revision_json, ...record }) => ({
      ...record,
      revision: revision_json ? JSON.parse(String(revision_json)) : null,
      targets: JSON.parse(String(targets_json)) as Record<string, unknown>[],
    })),
  };
}

export function manageImportBatch(
  ctx: ActorContext,
  args: Record<string, unknown>,
  store?: FileObjectStore,
) {
  assertKeys(args, Object.keys(importFields));
  const space = resolveActiveSpace(ctx.db, ctx.userId, args.space_id);
  const { db } = ctx;
  if (args.action === "list") {
    const limit = integer(args.limit ?? 50, 1, 100);
    const offset = integer(args.offset ?? 0, 0);
    const batches = db.all<Batch>(
      "SELECT * FROM import_batches WHERE space_id = ? ORDER BY created_at DESC, id LIMIT ? OFFSET ?",
      space.id,
      limit,
      offset,
    );
    return { space_id: space.id, batches, limit, offset };
  }
  const batch = requireBatch(db, space.id, args.batch_id);
  switch (args.action) {
    case "preview":
      return batch;
    case "list_records":
      return listSourceRecords(ctx, space, args);
    case "commit":
      if (ctx.credentialNamespace !== "web") {
        throw new AuthError(403, "web_session_required");
      }
      return commit(ctx, space, batch.id, integer(args.batch_size ?? 50, 1, 300), store);
    case "rollback":
      return rollback(ctx, space, batch.id, integer(args.batch_size ?? 50, 1, 100), store);
    default:
      throw new AuthError(400, "invalid_action");
  }
}

export function resolveSourceConflict(ctx: ActorContext, args: Record<string, unknown>) {
  assertKeys(args, [
    "action",
    "space_id",
    "source_record_id",
    "resolution",
    "expected_version",
    "expected_payment_version",
    "reason",
    "order_item_id",
    "allocated_order_cents",
    "allocated_payment_cents",
    "allocated_base_cents",
  ]);
  const space = resolveActiveSpace(ctx.db, ctx.userId, args.space_id);
  const { db } = ctx;
  const recordId = requiredText(args.source_record_id);
  const version = integer(args.expected_version, 1);
  const resolution = args.resolution;
  if (resolution !== "keep_existing" && resolution !== "apply_incoming") {
    throw new AuthError(400, "invalid_resolution");
  }
  const reason = optionalText(args.reason, 500);
  const apply = resolution === "apply_incoming";

  return db.tx(() => {
    assertWriteInTx(ctx, space);
    const row = db.get<SourceRow>(
      `SELECT s.* FROM source_records s JOIN import_batches b ON b.space_id = s.space_id
       AND b.id = s.import_batch_id WHERE s.space_id = ? AND s.id = ? AND b.status = 'committed'`,
      space.id,
      recordId,
    );
    if (!row) throw new AuthError(404, "source_record_not_found");
    if (row.disposition !== "conflict" || row.version !== version) {
      throw new AuthError(409, "source_conflict_changed");
    }
    const now = ctx.clock.nowIso();
    const result = {
      action: "resolve_source_conflict" as const,
      source_record_id: recordId,
      disposition: apply ? "enriched" : "ignored",
      version: version + 1,
    };

    if (apply) {
      const { plan, data } = actionData(row);
      if (plan.kind !== "detail" && plan.kind !== "bank") {
        throw new AuthError(409, "source_conflict_not_applicable");
      }
      if (!reason) throw new AuthError(400, "reason_required");
      const expectedPaymentVersion = integer(args.expected_payment_version, 1);
      const allocations =
        args.order_item_id === undefined
          ? undefined
          : {
              itemId: requiredText(args.order_item_id),
              order: integer(args.allocated_order_cents, 0),
              payment: integer(args.allocated_payment_cents, 0),
              base: integer(args.allocated_base_cents, 0),
            };
      const proposal = applyEnrichmentInTx(db, space, row, plan, data, now, {
        ctx,
        paymentVersion: expectedPaymentVersion,
        reason,
        ...(allocations ? { allocations } : {}),
      });
      if (proposal.conflict) {
        throw new AuthError(
          409,
          proposal.conflict === "allocation_frozen" ? "adjust_frozen_allocation_required" : proposal.conflict,
        );
      }
      linkReconciliationTargetsInTx(
        db,
        space.id,
        row,
        proposal.targets,
        plan.kind === "bank" ? "settlement_calibration" : "enrichment",
        now,
      );
    }

    db.run(
      `UPDATE source_records SET disposition = ?, disposition_reason = ?, version = version + 1, updated_at = ?
       WHERE space_id = ? AND id = ?`,
      result.disposition,
      reason ?? "kept_existing",
      now,
      space.id,
      recordId,
    );
    db.run(
      `UPDATE import_batches SET conflict_count = conflict_count - 1, enriched_count = enriched_count + ?,
         ignored_count = ignored_count + ?, version = version + 1 WHERE space_id = ? AND id = ?`,
      Number(apply),
      Number(!apply),
      space.id,
      row.import_batch_id,
    );
    return result;
  });
}
