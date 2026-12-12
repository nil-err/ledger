import { hashToken } from "../auth/crypto";
import { AuthError, guardedBatch } from "../auth/identity";
import type { ClockPort } from "../platform/clock";

export type IdempotencyScope =
  | "record_purchase"
  | "record_refund"
  | "record_transfer"
  | "record_income"
  | "link_unmatched_refund"
  | "import_batch_chunk"
  | "record_reimbursement_payout"
  | "log_consumable_event"
  | "import_batch_draft";

export type IdempotencyCredentialNamespace = "web" | "mcp_oauth" | "pat";

export const IDEMPOTENCY_TTL_MS = 7 * 24 * 60 * 60 * 1000;

interface IdempotencyRow {
  actor_user_id: string;
  credential_namespace: IdempotencyCredentialNamespace;
  request_hash: string;
  resource_id: string;
  response_json: string;
  expires_at: string;
}

const FORBIDDEN_CACHED_RESPONSE_KEYS = new Set([
  "note",
  "reconcile_note",
  "upload_ticket",
  "upload_url",
  "presigned_url",
  "download_url",
  "token",
  "csrf_token",
  "access_token",
  "refresh_token",
]);

function assertSanitizedIdempotencyPayload(value: unknown, path = "$"): void {
  if (value === null || typeof value !== "object") return;
  if (Array.isArray(value)) {
    for (let i = 0; i < value.length; i += 1) {
      assertSanitizedIdempotencyPayload(value[i], `${path}[${i}]`);
    }
    return;
  }
  for (const [key, nested] of Object.entries(value as Record<string, unknown>)) {
    if (FORBIDDEN_CACHED_RESPONSE_KEYS.has(key)) {
      throw new Error(`Refusing to persist unsanitized field "${path}.${key}" in idempotency_records`);
    }
    assertSanitizedIdempotencyPayload(nested, `${path}.${key}`);
  }
}

export function serializeSanitizedIdempotencyResponse(value: unknown): string {
  assertSanitizedIdempotencyPayload(value);
  return JSON.stringify(value);
}

export function parseIdempotencyKey(value: unknown): string {
  if (typeof value !== "string") {
    throw new AuthError(400, "invalid_idempotency_key");
  }
  const trimmed = value.trim();
  if (!trimmed || trimmed.length > 128) {
    throw new AuthError(400, "invalid_idempotency_key");
  }
  return trimmed;
}

/**
 * Deterministic canonical JSON serialization with recursively sorted object keys
 * so semantically identical payloads hash identically regardless of key order.
 */
export function canonicalJsonStringify(value: unknown): string {
  if (value === null || typeof value !== "object") {
    return JSON.stringify(value);
  }
  if (Array.isArray(value)) {
    return `[${value.map((item) => (item === undefined ? "null" : canonicalJsonStringify(item))).join(",")}]`;
  }
  const record = value as Record<string, unknown>;
  const keys = Object.keys(record)
    .filter((key) => record[key] !== undefined)
    .sort();
  return `{${keys.map((key) => `${JSON.stringify(key)}:${canonicalJsonStringify(record[key])}`).join(",")}}`;
}

export async function computeRequestHash(payload: unknown): Promise<string> {
  return hashToken(canonicalJsonStringify(payload));
}

function errorMessageOf(error: unknown): string {
  if (error instanceof Error) {
    return error.cause instanceof Error ? `${error.message} | ${error.cause.message}` : error.message;
  }
  return String(error);
}

function isIdempotencyUniqueError(error: unknown): boolean {
  const msg = errorMessageOf(error);
  if (!msg.includes("UNIQUE constraint failed")) return false;
  return (
    msg.includes("idempotency_records") ||
    msg.includes("idempotency_key")
  );
}

function evaluateStoredRecord<TResult>(
  row: IdempotencyRow,
  actorUserId: string,
  credentialNamespace: IdempotencyCredentialNamespace,
  requestHash: string,
): { replayed: true; resourceId: string; result: TResult } {
  if (row.actor_user_id !== actorUserId || row.credential_namespace !== credentialNamespace) {
    throw new AuthError(403, "idempotency_forbidden");
  }
  if (row.request_hash !== requestHash) {
    throw new AuthError(409, "idempotency_conflict");
  }
  return {
    replayed: true,
    resourceId: row.resource_id,
    result: JSON.parse(row.response_json) as TResult,
  };
}

export interface ExecuteIdempotentCommandOptions<TResult> {
  readonly db: D1Database;
  readonly clock: ClockPort;
  readonly spaceId: string;
  readonly scope: IdempotencyScope;
  readonly idempotencyKey: string;
  readonly actorUserId: string;
  readonly credentialNamespace: IdempotencyCredentialNamespace;
  readonly canonicalPayload: unknown;
  readonly importBatchId?: string | null;
  /**
   * Real-time Membership & active Space verification executed before any replay or write.
   */
  verifyAccess(): Promise<void>;
  /**
   * Builds the domain write statements and sanitized stable business result to commit
   * atomically alongside the `idempotency_records` row in a single `db.batch()`.
   */
  prepareCommit(helpers: {
    insertIdempotencyStatement: (resourceId: string, sanitizedResult: TResult) => D1PreparedStatement;
    pruneExpiredIdempotencyStatement: D1PreparedStatement;
  }): Promise<{
    resourceId: string;
    result: TResult;
    statements: D1PreparedStatement[];
    guardFailure: AuthError;
  }>;
}

export interface IdempotentCommandResult<TResult> {
  readonly replayed: boolean;
  readonly resourceId: string;
  readonly result: TResult;
}

/**
 * Reusable command-level sanitized idempotency engine (architecture §4.2):
 * 1. Always verifies live Space Membership before returning any replayed result.
 * 2. Isolates keys by `(space_id, scope, idempotency_key)` + `actor_user_id` + `credential_namespace`.
 * 3. Commits domain writes + sanitized `idempotency_records` in one atomic `db.batch()`.
 * 4. On first-time concurrent key collision (`UNIQUE`), re-reads the committed record and either
 *    replays matching payload results or returns `409 Conflict` / `403 Forbidden`.
 */
export async function executeIdempotentCommand<TResult>(
  options: ExecuteIdempotentCommandOptions<TResult>,
): Promise<IdempotentCommandResult<TResult>> {
  const {
    db,
    clock,
    spaceId,
    scope,
    idempotencyKey,
    actorUserId,
    credentialNamespace,
    canonicalPayload,
    importBatchId = null,
  } = options;

  await options.verifyAccess();

  const requestHash = await computeRequestHash(canonicalPayload);
  const nowMs = clock.nowMs();
  const nowIso = clock.nowIso();

  const existing = await db
    .prepare(
      `SELECT actor_user_id, credential_namespace, request_hash, resource_id, response_json, expires_at
       FROM idempotency_records
       WHERE space_id = ? AND scope = ? AND idempotency_key = ?`,
    )
    .bind(spaceId, scope, idempotencyKey)
    .first<IdempotencyRow>();

  if (existing && existing.expires_at > nowIso) {
    return evaluateStoredRecord<TResult>(existing, actorUserId, credentialNamespace, requestHash);
  }

  // A lost create response must never open another batch, even after rollback.
  const expiresAt = scope === "import_batch_draft" ? "9999-12-31T23:59:59.999Z"
    : new Date(nowMs + IDEMPOTENCY_TTL_MS).toISOString();

  const pruneExpiredIdempotencyStatement = db
    .prepare(
      `DELETE FROM idempotency_records
       WHERE rowid IN (
         SELECT rowid FROM idempotency_records WHERE expires_at <= ? ORDER BY expires_at LIMIT 32
       )`,
    )
    .bind(nowIso);

  const deleteOwnExpiredStatement = existing
    ? db
        .prepare(
          `DELETE FROM idempotency_records
           WHERE space_id = ? AND scope = ? AND idempotency_key = ? AND expires_at <= ?`,
        )
        .bind(spaceId, scope, idempotencyKey, nowIso)
    : null;

  const insertIdempotencyStatement = (resourceId: string, sanitizedResult: TResult): D1PreparedStatement => {
    const serializedResponse = serializeSanitizedIdempotencyResponse(sanitizedResult);
    return db
      .prepare(
        `INSERT INTO idempotency_records (
           space_id, scope, idempotency_key, actor_user_id, credential_namespace,
           request_hash, status, resource_id, response_json, import_batch_id, created_at, expires_at
         ) VALUES (?, ?, ?, ?, ?, ?, 'completed', ?, ?, ?, ?, ?)`,
      )
      .bind(
        spaceId,
        scope,
        idempotencyKey,
        actorUserId,
        credentialNamespace,
        requestHash,
        resourceId,
        serializedResponse,
        importBatchId,
        nowIso,
        expiresAt,
      );
  };

  const commit = await options.prepareCommit({
    insertIdempotencyStatement,
    pruneExpiredIdempotencyStatement,
  });

  const batchStatements = deleteOwnExpiredStatement
    ? [deleteOwnExpiredStatement, ...commit.statements]
    : commit.statements;

  try {
    await guardedBatch(db, batchStatements, commit.guardFailure);
    return {
      replayed: false,
      resourceId: commit.resourceId,
      result: commit.result,
    };
  } catch (error) {
    if (!isIdempotencyUniqueError(error)) {
      throw error;
    }

    // First-time concurrent collision: re-read the committed record and verify actor, namespace, and payload digest.
    const committed = await db
      .prepare(
        `SELECT actor_user_id, credential_namespace, request_hash, resource_id, response_json, expires_at
         FROM idempotency_records
         WHERE space_id = ? AND scope = ? AND idempotency_key = ?`,
      )
      .bind(spaceId, scope, idempotencyKey)
      .first<IdempotencyRow>();

    if (!committed || committed.expires_at <= nowIso) {
      throw new AuthError(409, "idempotency_conflict");
    }

    return evaluateStoredRecord<TResult>(committed, actorUserId, credentialNamespace, requestHash);
  }
}
