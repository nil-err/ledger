import { hashTokenSync } from "../auth/crypto";
import { AuthError } from "../auth/identity";
import type { ClockPort } from "../platform/clock";
import type { LedgerDb } from "../platform/sqlite";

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

export function parseIdempotencyKey(value: unknown, maxLength = 128): string {
  if (typeof value !== "string") {
    throw new AuthError(400, "invalid_idempotency_key");
  }
  const trimmed = value.trim();
  if (!trimmed || trimmed.length > maxLength) {
    throw new AuthError(400, "invalid_idempotency_key");
  }
  return trimmed;
}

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

export function computeRequestHashSync(payload: unknown): string {
  return hashTokenSync(canonicalJsonStringify(payload));
}

export async function computeRequestHash(payload: unknown): Promise<string> {
  return computeRequestHashSync(payload);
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
  readonly db: LedgerDb;
  readonly clock: ClockPort;
  readonly spaceId: string;
  readonly scope: IdempotencyScope;
  readonly idempotencyKey: string;
  readonly actorUserId: string;
  readonly credentialNamespace: IdempotencyCredentialNamespace;
  readonly canonicalPayload: unknown;
  readonly importBatchId?: string | null;
  verifyAccess(): void;
  run(): { resourceId: string; result: TResult };
}

export interface IdempotentCommandResult<TResult> {
  readonly replayed: boolean;
  readonly resourceId: string;
  readonly result: TResult;
}

/**
 * Executes a write command with sanitized idempotency inside a single synchronous
 * `BEGIN IMMEDIATE` transaction — eliminating race conditions and retry loops.
 */
export function executeIdempotentCommand<TResult>(
  options: ExecuteIdempotentCommandOptions<TResult>,
): IdempotentCommandResult<TResult> {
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

  const requestHash = computeRequestHashSync(canonicalPayload);
  const nowMs = clock.nowMs();
  const nowIso = clock.nowIso();

  return db.tx(() => {
    options.verifyAccess();

    const existing = db.get<IdempotencyRow>(
      `SELECT actor_user_id, credential_namespace, request_hash, resource_id, response_json, expires_at
       FROM idempotency_records
       WHERE space_id = ? AND scope = ? AND idempotency_key = ?`,
      spaceId,
      scope,
      idempotencyKey,
    );

    if (existing && existing.expires_at > nowIso) {
      return evaluateStoredRecord<TResult>(existing, actorUserId, credentialNamespace, requestHash);
    }

    if (existing) {
      db.run(
        `DELETE FROM idempotency_records
         WHERE space_id = ? AND scope = ? AND idempotency_key = ? AND expires_at <= ?`,
        spaceId,
        scope,
        idempotencyKey,
        nowIso,
      );
    }

    db.run(
      `DELETE FROM idempotency_records
       WHERE rowid IN (
         SELECT rowid FROM idempotency_records WHERE expires_at <= ? ORDER BY expires_at LIMIT 32
       )`,
      nowIso,
    );

    const { resourceId, result } = options.run();
    const serializedResponse = serializeSanitizedIdempotencyResponse(result);
    const expiresAt =
      scope === "import_batch_draft"
        ? "9999-12-31T23:59:59.999Z"
        : new Date(nowMs + IDEMPOTENCY_TTL_MS).toISOString();

    db.run(
      `INSERT INTO idempotency_records (
         space_id, scope, idempotency_key, actor_user_id, credential_namespace,
         request_hash, status, resource_id, response_json, import_batch_id, created_at, expires_at
       ) VALUES (?, ?, ?, ?, ?, ?, 'completed', ?, ?, ?, ?, ?)`,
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

    return {
      replayed: false,
      resourceId,
      result,
    };
  });
}
