import { isValidCalendarDate, type ClockPort, type UtcTimestamp } from "../platform/clock";
import { batchGuardStatement } from "../platform/d1";
import { spaceWriteGuard } from "./spaces";
import { hashToken, randomToken, TOKEN_PATTERN } from "./crypto";
import { AuthError, guardedBatch, LIVE_WEB_SESSION, type WebSession } from "./identity";

export const ALL_SCOPES = ["ledger:read", "ledger:write"] as const;
export type LedgerScope = (typeof ALL_SCOPES)[number];

export const DRAFT_SCOPE = "imports:draft";
type PatScope = LedgerScope | typeof DRAFT_SCOPE;

export type CredentialNamespace = "pat" | "mcp_oauth";

export interface Principal {
  readonly userId: string;
  readonly displayName: string;
  readonly defaultSpaceId: string | null;
  readonly credentialNamespace: CredentialNamespace;
  readonly credentialId: string;
  readonly scopes: readonly PatScope[];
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
  expires_at: string | null;
  last_used_at: string | null;
  revoked_at: string | null;
  created_at: string;
}

interface AuthPatRow {
  id: string;
  user_id: string;
  scopes_json: string;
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
    expires_at: row.expires_at,
    last_used_at: row.last_used_at,
    revoked_at: row.revoked_at,
    created_at: row.created_at,
  };
}

export function patWriteGuard(
  db: D1Database,
  patId: string,
  userId: string,
  nowIso: UtcTimestamp,
): D1PreparedStatement {
  return batchGuardStatement(
    db,
    `EXISTS (
      SELECT 1 FROM personal_access_tokens p
      JOIN users u ON u.id = p.user_id
      WHERE p.id = ? AND p.user_id = ? AND p.revoked_at IS NULL
        AND (p.expires_at IS NULL OR p.expires_at > ?)
    )`,
    [patId, userId, nowIso],
  );
}

export interface AuthenticatedPat {
  readonly principal: Principal;
  readonly shouldTouchLastUsed: boolean;
}

export async function authenticatePat(
  db: D1Database,
  clock: ClockPort,
  rawToken: string,
): Promise<AuthenticatedPat | null> {
  if (!PAT_PATTERN.test(rawToken)) return null;
  const hash = await hashToken(rawToken);
  const nowIso = clock.nowIso();
  const row = await db
    .prepare(
      `SELECT p.id, p.user_id, p.scopes_json, p.last_used_at,
              u.display_name, u.default_space_id
       FROM personal_access_tokens p
       JOIN users u ON u.id = p.user_id
       WHERE p.token_hash = ?
         AND p.revoked_at IS NULL
         AND (p.expires_at IS NULL OR p.expires_at > ?)`,
    )
    .bind(hash, nowIso)
    .first<AuthPatRow>();

  if (!row) return null;
  const scopes = parseScopesJson(row.scopes_json);
  if (scopes.length === 0) return null;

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
    },
    shouldTouchLastUsed,
  };
}

export async function touchPatLastUsed(
  db: D1Database,
  patId: string,
  nowIso: UtcTimestamp,
): Promise<void> {
  await db
    .prepare(
      "UPDATE personal_access_tokens SET last_used_at = ? WHERE id = ? AND revoked_at IS NULL",
    )
    .bind(nowIso, patId)
    .run();
}

export class PersonalAccessTokens {
  constructor(
    private readonly db: D1Database,
    private readonly clock: ClockPort,
    private readonly session: WebSession,
  ) {}

  private get userId(): string {
    return this.session.user.id;
  }

  private sessionGuard(): D1PreparedStatement {
    return batchGuardStatement(
      this.db,
      `EXISTS (SELECT 1 ${LIVE_WEB_SESSION} AND ws.id = ? AND u.id = ?)`,
      [this.clock.nowIso(), this.session.id, this.userId],
    );
  }

  async list(): Promise<PatSummary[]> {
    const { results } = await this.db
      .prepare(
        `SELECT id, name, token_prefix, scopes_json, expires_at, last_used_at, revoked_at, created_at
         FROM personal_access_tokens
         WHERE user_id = ?
         ORDER BY created_at DESC, id DESC`,
      )
      .bind(this.userId)
      .all<PatRow>();
    return results.map(toPatSummary);
  }

  async create(input: Record<string, unknown>): Promise<CreatedPat> {
    const name = parsePatName(input.name);
    const scopes = parseRequestedScopes(input.scopes);
    const expiresAt = parsePatExpiration(input, this.clock);
    const id = crypto.randomUUID();
    const grant: D1PreparedStatement[] = [];
    if (scopes.includes(DRAFT_SCOPE)) {
      const { space_id, request_hash } = input;
      if (typeof space_id !== "string" || !space_id.trim() || space_id.length > 128 ||
          typeof request_hash !== "string" || !TOKEN_PATTERN.test(request_hash)) {
        throw new AuthError(400, "invalid_draft_grant");
      }
      grant.push(spaceWriteGuard(this.db, space_id, this.userId),
        this.db.prepare("INSERT INTO import_draft_grants (pat_id, space_id, request_hash) VALUES (?, ?, ?)")
          .bind(id, space_id, request_hash));
    } else if (input.space_id !== undefined || input.request_hash !== undefined) {
      throw new AuthError(400, "invalid_draft_grant");
    }
    const token = PAT_PREFIX + randomToken();
    const tokenPrefix = token.slice(0, PAT_DISPLAY_PREFIX_LENGTH);
    const tokenHash = await hashToken(token);
    const nowIso = this.clock.nowIso();

    await guardedBatch(
      this.db,
      [
        this.sessionGuard(),
        this.db
          .prepare(
            `INSERT INTO personal_access_tokens (
               id, user_id, name, token_prefix, token_hash, scopes_json, expires_at, created_at
             ) VALUES (?, ?, ?, ?, ?, ?, ?, ?)`,
          )
          .bind(id, this.userId, name, tokenPrefix, tokenHash, JSON.stringify(scopes), expiresAt, nowIso),
        ...grant,
      ],
      grant.length ? new AuthError(403, "draft_grant_forbidden") : new AuthError(401, "session_required"),
    );

    return {
      id,
      name,
      token,
      token_prefix: tokenPrefix,
      scopes,
      expires_at: expiresAt,
      last_used_at: null,
      revoked_at: null,
      created_at: nowIso,
    };
  }

  async revoke(id: string): Promise<void> {
    const existing = await this.db
      .prepare("SELECT id FROM personal_access_tokens WHERE id = ? AND user_id = ?")
      .bind(id, this.userId)
      .first<{ id: string }>();
    if (!existing) throw new AuthError(404, "pat_not_found");

    const nowIso = this.clock.nowIso();
    await guardedBatch(
      this.db,
      [
        this.sessionGuard(),
        batchGuardStatement(
          this.db,
          "EXISTS (SELECT 1 FROM personal_access_tokens WHERE id = ? AND user_id = ?)",
          [id, this.userId],
        ),
        this.db
          .prepare(
            "UPDATE personal_access_tokens SET revoked_at = coalesce(revoked_at, ?) WHERE id = ? AND user_id = ?",
          )
          .bind(nowIso, id, this.userId),
      ],
      new AuthError(401, "session_required"),
    );
  }
}
