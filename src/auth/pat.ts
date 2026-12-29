import { isValidCalendarDate, type ClockPort, type UtcTimestamp } from "../platform/clock";
import type { LedgerDb } from "../platform/sqlite";
import { assertSpaceWrite } from "./spaces";
import { hashTokenSync, randomToken, TOKEN_PATTERN } from "./crypto";
import { assertLiveWebSession, AuthError, type WebSession } from "./identity";

export const ALL_SCOPES = ["ledger:read", "ledger:write"] as const;
export type LedgerScope = (typeof ALL_SCOPES)[number];

export const DRAFT_SCOPE = "imports:draft" as const;
export const INGEST_SCOPE = "imports:ingest" as const;
export type PatScope = LedgerScope | typeof DRAFT_SCOPE | typeof INGEST_SCOPE;

export type CredentialNamespace = "pat" | "mcp_oauth";

export interface Principal {
  readonly userId: string;
  readonly displayName: string;
  readonly defaultSpaceId: string | null;
  readonly credentialNamespace: CredentialNamespace;
  readonly credentialId: string;
  readonly scopes: readonly PatScope[];
  readonly boundSpaceId: string | null;
}

export const PAT_PREFIX = "ldg_pat_";
export const PAT_PATTERN = /^ldg_pat_[A-Za-z0-9_-]{43}$/;
const PAT_DISPLAY_PREFIX_LENGTH = PAT_PREFIX.length + 8;
const LAST_USED_UPDATE_INTERVAL_MS = 60_000;
const MAX_EXPIRES_IN_DAYS = 3650;

export interface PatSummary {
  readonly id: string;
  readonly name: string;
  readonly token_prefix: string;
  readonly scopes: readonly PatScope[];
  readonly bound_space_id: string | null;
  readonly expires_at: UtcTimestamp | null;
  readonly last_used_at: UtcTimestamp | null;
  readonly revoked_at: UtcTimestamp | null;
  readonly created_at: UtcTimestamp;
}

export interface CreatedPat extends PatSummary {
  readonly token: string;
}

interface PatRow {
  id: string;
  name: string;
  token_prefix: string;
  scopes_json: string;
  bound_space_id: string | null;
  expires_at: string | null;
  last_used_at: string | null;
  revoked_at: string | null;
  created_at: string;
}

interface AuthPatRow {
  id: string;
  user_id: string;
  scopes_json: string;
  bound_space_id: string | null;
  last_used_at: string | null;
  display_name: string;
  default_space_id: string | null;
}

function parseScopesJson(raw: string): PatScope[] {
  let parsed: unknown;
  try {
    parsed = JSON.parse(raw);
  } catch {
    return [];
  }
  if (!Array.isArray(parsed)) return [];
  if (parsed.includes(DRAFT_SCOPE)) return parsed.length === 1 ? [DRAFT_SCOPE] : [];
  if (parsed.includes(INGEST_SCOPE)) return parsed.length === 1 ? [INGEST_SCOPE] : [];
  const validSet = new Set<LedgerScope>();
  for (const item of parsed) {
    if (item === "ledger:read" || item === "ledger:write") {
      validSet.add(item);
    }
  }
  return ALL_SCOPES.filter((scope) => validSet.has(scope));
}

function parseRequestedScopes(input: unknown): PatScope[] {
  if (input === undefined) return [...ALL_SCOPES];
  if (!Array.isArray(input) || input.length === 0) {
    throw new AuthError(400, "invalid_pat_scopes");
  }
  if (input.length === 1 && input[0] === DRAFT_SCOPE) return [DRAFT_SCOPE];
  if (input.length === 1 && input[0] === INGEST_SCOPE) return [INGEST_SCOPE];
  const seen = new Set<LedgerScope>();
  for (const item of input) {
    if (item !== "ledger:read" && item !== "ledger:write") {
      throw new AuthError(400, "invalid_pat_scopes");
    }
    seen.add(item);
  }
  return ALL_SCOPES.filter((scope) => seen.has(scope));
}

function parsePatName(input: unknown): string {
  if (typeof input !== "string") throw new AuthError(400, "invalid_pat_name");
  const trimmed = input.trim();
  if (!trimmed || trimmed.length > 120) throw new AuthError(400, "invalid_pat_name");
  return trimmed;
}

function parsePatExpiration(input: Record<string, unknown>, clock: ClockPort): UtcTimestamp | null {
  const hasExpiresAt = input.expires_at !== undefined && input.expires_at !== null;
  const hasExpiresInDays = input.expires_in_days !== undefined && input.expires_in_days !== null;
  if (hasExpiresAt && hasExpiresInDays) {
    throw new AuthError(400, "invalid_pat_expiration");
  }
  const nowIso = clock.nowIso();

  if (hasExpiresInDays) {
    const days = input.expires_in_days;
    if (typeof days !== "number" || !Number.isSafeInteger(days) || days < 1 || days > MAX_EXPIRES_IN_DAYS) {
      throw new AuthError(400, "invalid_pat_expiration");
    }
    return new Date(clock.nowMs() + days * 86_400_000).toISOString();
  }

  if (hasExpiresAt) {
    const raw = input.expires_at;
    if (
      typeof raw !== "string" ||
      !/^\d{4}-\d\d-\d\dT\d\d:\d\d:\d\d\.\d{3}Z$/.test(raw) ||
      !isValidCalendarDate(raw.slice(0, 10)) ||
      !Number.isFinite(Date.parse(raw)) ||
      new Date(raw).toISOString() !== raw ||
      raw <= nowIso
    ) {
      throw new AuthError(400, "invalid_pat_expiration");
    }
    return raw;
  }

  return null;
}

function toPatSummary(row: PatRow): PatSummary {
  return {
    id: row.id,
    name: row.name,
    token_prefix: row.token_prefix,
    scopes: parseScopesJson(row.scopes_json),
    bound_space_id: row.bound_space_id,
    expires_at: row.expires_at,
    last_used_at: row.last_used_at,
    revoked_at: row.revoked_at,
    created_at: row.created_at,
  };
}

export function assertPatActive(
  db: LedgerDb,
  patId: string,
  userId: string,
  nowIso: UtcTimestamp,
  failure = new AuthError(401, "invalid_token"),
): void {
  const row = db.get(
    `SELECT 1 FROM personal_access_tokens p
     JOIN users u ON u.id = p.user_id
     WHERE p.id = ? AND p.user_id = ? AND p.revoked_at IS NULL
       AND (p.expires_at IS NULL OR p.expires_at > ?)`,
    patId,
    userId,
    nowIso,
  );
  if (!row) throw failure;
}

export interface AuthenticatedPat {
  readonly principal: Principal;
  readonly shouldTouchLastUsed: boolean;
}

export function authenticatePat(
  db: LedgerDb,
  clock: ClockPort,
  rawToken: string,
): AuthenticatedPat | null {
  if (!PAT_PATTERN.test(rawToken)) return null;
  const hash = hashTokenSync(rawToken);
  const nowIso = clock.nowIso();
  const row = db.get<AuthPatRow>(
    `SELECT p.id, p.user_id, p.scopes_json, p.bound_space_id, p.last_used_at,
            u.display_name, u.default_space_id
     FROM personal_access_tokens p
     JOIN users u ON u.id = p.user_id
     WHERE p.token_hash = ?
       AND p.revoked_at IS NULL
       AND (p.expires_at IS NULL OR p.expires_at > ?)`,
    hash,
    nowIso,
  );

  if (!row) return null;
  const scopes = parseScopesJson(row.scopes_json);
  if (scopes.length === 0) return null;
  if (scopes.includes(INGEST_SCOPE) && !row.bound_space_id) return null;

  const shouldTouchLastUsed =
    row.last_used_at === null ||
    clock.nowMs() - Date.parse(row.last_used_at) >= LAST_USED_UPDATE_INTERVAL_MS;

  return {
    principal: {
      userId: row.user_id,
      displayName: row.display_name,
      defaultSpaceId: row.default_space_id,
      credentialNamespace: "pat",
      credentialId: row.id,
      scopes,
      boundSpaceId: row.bound_space_id,
    },
    shouldTouchLastUsed,
  };
}

export function touchPatLastUsed(
  db: LedgerDb,
  patId: string,
  nowIso: UtcTimestamp,
): void {
  db.run(
    "UPDATE personal_access_tokens SET last_used_at = ? WHERE id = ? AND revoked_at IS NULL",
    nowIso,
    patId,
  );
}

export class PersonalAccessTokens {
  constructor(
    private readonly db: LedgerDb,
    private readonly clock: ClockPort,
    private readonly session: WebSession,
  ) {}

  private get userId(): string {
    return this.session.user.id;
  }

  list(): PatSummary[] {
    const results = this.db.all<PatRow>(
      `SELECT id, name, token_prefix, scopes_json, bound_space_id, expires_at, last_used_at, revoked_at, created_at
       FROM personal_access_tokens
       WHERE user_id = ?
       ORDER BY created_at DESC, id DESC`,
      this.userId,
    );
    return results.map(toPatSummary);
  }

  create(input: Record<string, unknown>): CreatedPat {
    const name = parsePatName(input.name);
    const scopes = parseRequestedScopes(input.scopes);
    const expiresAt = parsePatExpiration(input, this.clock);
    const id = crypto.randomUUID();

    let boundSpaceId: string | null = null;
    let draftRequestHash: string | null = null;

    if (scopes.includes(DRAFT_SCOPE)) {
      const { space_id, request_hash } = input;
      if (
        typeof space_id !== "string" ||
        !space_id.trim() ||
        space_id.length > 128 ||
        typeof request_hash !== "string" ||
        !TOKEN_PATTERN.test(request_hash)
      ) {
        throw new AuthError(400, "invalid_draft_grant");
      }
      boundSpaceId = space_id.trim();
      draftRequestHash = request_hash;
    } else if (scopes.includes(INGEST_SCOPE)) {
      const { space_id, request_hash } = input;
      if (
        typeof space_id !== "string" ||
        !space_id.trim() ||
        space_id.length > 128 ||
        request_hash !== undefined
      ) {
        throw new AuthError(400, "invalid_ingest_grant");
      }
      boundSpaceId = space_id.trim();
    } else if (input.space_id !== undefined || input.request_hash !== undefined) {
      throw new AuthError(400, "invalid_draft_grant");
    }

    const token = PAT_PREFIX + randomToken();
    const tokenPrefix = token.slice(0, PAT_DISPLAY_PREFIX_LENGTH);
    const tokenHash = hashTokenSync(token);
    const nowIso = this.clock.nowIso();

    this.db.tx(() => {
      assertLiveWebSession(this.db, this.clock, this.session.id, this.userId, { kind: "web" });
      if (boundSpaceId !== null) {
        assertSpaceWrite(
          this.db,
          boundSpaceId,
          this.userId,
          null,
          null,
          new AuthError(403, scopes.includes(DRAFT_SCOPE) ? "draft_grant_forbidden" : "space_access_required"),
        );
      }

      this.db.run(
        `INSERT INTO personal_access_tokens (
           id, user_id, name, token_prefix, token_hash, scopes_json, bound_space_id, expires_at, created_at
         ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)`,
        id,
        this.userId,
        name,
        tokenPrefix,
        tokenHash,
        JSON.stringify(scopes),
        boundSpaceId,
        expiresAt,
        nowIso,
      );

      if (draftRequestHash !== null && boundSpaceId !== null) {
        this.db.run(
          "INSERT INTO import_draft_grants (pat_id, space_id, request_hash) VALUES (?, ?, ?)",
          id,
          boundSpaceId,
          draftRequestHash,
        );
      }
    });

    return {
      id,
      name,
      token,
      token_prefix: tokenPrefix,
      scopes,
      bound_space_id: boundSpaceId,
      expires_at: expiresAt,
      last_used_at: null,
      revoked_at: null,
      created_at: nowIso,
    };
  }

  revoke(id: string): void {
    const existing = this.db.get<{ id: string }>(
      "SELECT id FROM personal_access_tokens WHERE id = ? AND user_id = ?",
      id,
      this.userId,
    );
    if (!existing) throw new AuthError(404, "pat_not_found");

    const nowIso = this.clock.nowIso();
    this.db.tx(() => {
      assertLiveWebSession(this.db, this.clock, this.session.id, this.userId, { kind: "web" });
      const updated = this.db.run(
        "UPDATE personal_access_tokens SET revoked_at = coalesce(revoked_at, ?) WHERE id = ? AND user_id = ?",
        nowIso,
        id,
        this.userId,
      );
      if (updated.changes !== 1) throw new AuthError(404, "pat_not_found");
    });
  }
}
