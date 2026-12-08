import type { LedgerEnv } from "../env";
import type { ClockPort } from "../platform/clock";
import { batchGuardStatement, isBatchGuardConflictError } from "../platform/d1";
import { hashToken, randomToken, TOKEN_PATTERN } from "./crypto";
import { AuthError, LIVE_WEB_SESSION, type WebSession } from "./identity";
import { ACCESS_TOKEN_SECONDS, signAccessToken } from "./oauth-access";

const CODE_TTL_MS = 5 * 60_000;
const REFRESH_TTL_MS = 30 * 86_400_000;
const VERIFIER_PATTERN = /^[A-Za-z0-9._~-]{43,128}$/;
const CURRENT_USER = "EXISTS (SELECT 1 FROM users WHERE id = ? AND token_version = ?)";

export interface AuthorizationRequest {
  clientId: string;
  redirectUri: string;
  resource: string;
  challenge: string;
  scope: string;
}

interface StoredGrant {
  user_id: string;
  token_version: number;
  scope: string;
}

interface StoredCode extends StoredGrant {
  used_at: string | null;
  expires_at: string;
}

interface StoredRefresh extends StoredGrant {
  id: string;
  family_id: string;
  consumed_at: string | null;
  expires_at: string;
  revoked_at: string | null;
  family_revoked_at: string | null;
}

function invalidGrant(): never {
  throw new AuthError(400, "invalid_grant");
}

export class OAuthGrants {
  private readonly db: D1Database;

  constructor(private readonly env: LedgerEnv, private readonly clock: ClockPort) {
    this.db = env.DB;
  }

  async approve(session: WebSession, request: AuthorizationRequest): Promise<string> {
    const code = randomToken();
    const codeHash = await hashToken(code);
    const now = this.clock.nowMs();
    const nowIso = new Date(now).toISOString();
    const { clientId, redirectUri, resource, challenge, scope } = request;
    const result = await this.db.prepare(`INSERT INTO oauth_auth_codes (
      code_hash, client_id, user_id, redirect_uri, resource, code_challenge, code_challenge_method,
      scope, expires_at, created_at
    ) SELECT ?, ?, u.id, ?, ?, ?, 'S256', ?, ?, ? ${LIVE_WEB_SESSION}
      AND ws.id = ? AND EXISTS (SELECT 1 FROM oauth_clients WHERE client_id = ?)`)
      .bind(codeHash, clientId, redirectUri, resource, challenge, scope, new Date(now + CODE_TTL_MS).toISOString(),
        nowIso, nowIso, session.id, clientId).run();
    if (result.meta.changes !== 1) throw new AuthError(400, "invalid_request");
    return code;
  }

  async exchangeCode(input: {
    clientId: string; resource: string; code: string; verifier: string; redirectUri: string;
    scope: string | null; issueRefresh: boolean;
  }) {
    const { clientId, resource, code, verifier, redirectUri, scope, issueRefresh } = input;
    if (!TOKEN_PATTERN.test(code) || !VERIFIER_PATTERN.test(verifier)) invalidGrant();
    const [hash, challenge] = await Promise.all([hashToken(code), hashToken(verifier)]);
    const match = `a.code_hash = ? AND a.client_id = ? AND a.resource = ? AND a.redirect_uri = ?
      AND a.code_challenge_method = 'S256' AND a.code_challenge = ? AND a.scope = COALESCE(?, a.scope)`;
    const bindings = [hash, clientId, resource, redirectUri, challenge, scope];
    const now = this.clock.nowMs();
    const nowIso = new Date(now).toISOString();
    const stored = await this.db.prepare(`SELECT a.user_id, a.scope, a.used_at, a.expires_at, u.token_version
      FROM oauth_auth_codes a JOIN users u ON u.id = a.user_id WHERE ${match}`)
      .bind(...bindings).first<StoredCode>();
    if (!stored) invalidGrant();

    const replay = async () => {
      await this.revokeFamily(`SELECT a.issued_family_id FROM oauth_auth_codes a WHERE ${match}
        AND a.used_at IS NOT NULL`, bindings, "authorization_code_replay");
      return invalidGrant();
    };
    if (stored.used_at !== null) return replay();
    if (stored.expires_at <= nowIso) invalidGrant();

    const grant = await this.prepareGrant(clientId, stored, now, issueRefresh);
    const attempt = crypto.randomUUID();
    const familyId = grant.refresh ? crypto.randomUUID() : null;
    const statements = familyId ? [
      this.db.prepare(`INSERT INTO oauth_refresh_families (
        family_id, client_id, user_id, resource, scope, created_at
      ) VALUES (?, ?, ?, ?, ?, ?)`).bind(familyId, clientId, stored.user_id, resource, stored.scope, nowIso),
    ] : [];
    statements.push(
      this.db.prepare(`UPDATE oauth_auth_codes AS a SET used_at = ?, used_attempt_id = ?, issued_family_id = ?
        WHERE ${match} AND a.used_at IS NULL AND a.expires_at > ? AND a.user_id = ? AND a.scope = ?
          AND ${CURRENT_USER}`).bind(nowIso, attempt, familyId, ...bindings, nowIso,
        stored.user_id, stored.scope, stored.user_id, stored.token_version),
      batchGuardStatement(this.db,
        "EXISTS (SELECT 1 FROM oauth_auth_codes WHERE code_hash = ? AND used_attempt_id = ?)", [hash, attempt]),
    );
    if (familyId && grant.refresh) {
      statements.push(this.insertRefresh(familyId, null, clientId, resource, stored, grant.refresh.hash, now));
    }
    statements.push(this.touchClient(clientId, nowIso));
    try {
      await this.db.batch(statements);
    } catch (error) {
      if (isBatchGuardConflictError(error)) return replay();
      throw error;
    }
    return grant.response;
  }

  async rotateRefresh(input: { clientId: string; resource: string; token: string; scope: string | null }) {
    const { clientId, resource, token, scope } = input;
    if (!TOKEN_PATTERN.test(token)) invalidGrant();
    const hash = await hashToken(token);
    const match = `t.token_hash = ? AND t.client_id = ? AND t.resource = ? AND t.scope = COALESCE(?, t.scope)`;
    const bindings = [hash, clientId, resource, scope];
    const now = this.clock.nowMs();
    const nowIso = new Date(now).toISOString();
    const stored = await this.db.prepare(`SELECT t.id, t.family_id, t.user_id, t.scope,
      t.expires_at, t.consumed_at, t.revoked_at, f.revoked_at AS family_revoked_at, u.token_version
      FROM oauth_refresh_tokens t JOIN oauth_refresh_families f ON f.family_id = t.family_id
      JOIN users u ON u.id = t.user_id WHERE ${match}`).bind(...bindings).first<StoredRefresh>();
    if (!stored) invalidGrant();

    const replay = async () => {
      await this.revokeFamily(`SELECT t.family_id FROM oauth_refresh_tokens t WHERE ${match}
        AND t.consumed_at IS NOT NULL`, bindings, "refresh_token_reuse");
      return invalidGrant();
    };
    if (stored.consumed_at !== null) return replay();
    if (stored.revoked_at !== null || stored.family_revoked_at !== null || stored.expires_at <= nowIso) invalidGrant();

    const grant = await this.prepareGrant(clientId, stored, now, true);
    const attempt = crypto.randomUUID();
    try {
      await this.db.batch([
        this.db.prepare(`UPDATE oauth_refresh_tokens AS t SET consumed_at = ?, last_write_token = ?
          WHERE t.id = ? AND t.family_id = ? AND ${match} AND t.user_id = ? AND t.scope = ?
            AND t.consumed_at IS NULL AND t.revoked_at IS NULL AND t.expires_at > ? AND ${CURRENT_USER}`)
          .bind(nowIso, attempt, stored.id, stored.family_id, ...bindings, stored.user_id, stored.scope,
            nowIso, stored.user_id, stored.token_version),
        batchGuardStatement(this.db, `EXISTS (
          SELECT 1 FROM oauth_refresh_tokens t JOIN oauth_refresh_families f ON f.family_id = t.family_id
          WHERE t.id = ? AND t.last_write_token = ? AND f.client_id = t.client_id AND f.resource = t.resource
            AND f.scope = t.scope AND f.user_id = t.user_id AND f.revoked_at IS NULL
        )`, [stored.id, attempt]),
        this.insertRefresh(stored.family_id, stored.id, clientId, resource, stored, grant.refresh!.hash, now),
        this.touchClient(clientId, nowIso),
      ]);
    } catch (error) {
      if (isBatchGuardConflictError(error)) return replay();
      throw error;
    }
    return grant.response;
  }

  private async revokeFamily(selector: string, bindings: readonly unknown[], reason: string) {
    const now = this.clock.nowIso();
    await this.db.batch([
      this.db.prepare(`UPDATE oauth_refresh_families SET revoked_at = ?, revoke_reason = ?
        WHERE family_id = (${selector}) AND revoked_at IS NULL`).bind(now, reason, ...bindings),
      this.db.prepare(`UPDATE oauth_refresh_tokens SET revoked_at = ? WHERE family_id = (${selector})
        AND revoked_at IS NULL`).bind(now, ...bindings),
    ]);
  }

  private insertRefresh(
    familyId: string, parentId: string | null, clientId: string, resource: string,
    grant: StoredGrant, hash: string, now: number,
  ) {
    return this.db.prepare(`INSERT INTO oauth_refresh_tokens (
      id, family_id, parent_token_id, token_hash, client_id, user_id, resource, scope, expires_at, created_at
    ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`).bind(crypto.randomUUID(), familyId, parentId, hash, clientId,
      grant.user_id, resource, grant.scope, new Date(now + REFRESH_TTL_MS).toISOString(), new Date(now).toISOString());
  }

  private touchClient(clientId: string, now: string) {
    return this.db.prepare(`UPDATE oauth_clients SET last_used_at = ? WHERE client_id = ?
      AND (last_used_at IS NULL OR last_used_at < ?)`).bind(now, clientId, now);
  }

  private async prepareGrant(clientId: string, stored: StoredGrant, now: number, issueRefresh: boolean) {
    // Prepare cryptographic outputs before consuming a one-time credential.
    const rawRefresh = issueRefresh ? randomToken() : null;
    const [accessToken, refreshHash] = await Promise.all([
      signAccessToken(this.env, now, { sub: stored.user_id, cid: clientId, scope: stored.scope, tv: stored.token_version }),
      rawRefresh ? hashToken(rawRefresh) : null,
    ]);
    return {
      refresh: refreshHash ? { hash: refreshHash } : null,
      response: {
        access_token: accessToken, token_type: "Bearer", expires_in: ACCESS_TOKEN_SECONDS, scope: stored.scope,
        ...(rawRefresh ? { refresh_token: rawRefresh } : {}),
      },
    };
  }
}
