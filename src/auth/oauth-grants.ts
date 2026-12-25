import type { LedgerEnv } from "../env";
import type { ClockPort } from "../platform/clock";
import type { LedgerDb } from "../platform/sqlite";
import { hashTokenSync, randomToken, TOKEN_PATTERN } from "./crypto";
import { AuthError, LIVE_WEB_SESSION, type WebSession } from "./identity";
import { ACCESS_TOKEN_SECONDS, signAccessToken } from "./oauth-access";

const CODE_TTL_MS = 5 * 60_000;
const REFRESH_TTL_MS = 30 * 86_400_000;
const VERIFIER_PATTERN = /^[A-Za-z0-9._~-]{43,128}$/;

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
  code_token_version: number;
  used_at: string | null;
  expires_at: string;
  issued_family_id: string | null;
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
  private readonly db: LedgerDb;

  constructor(private readonly env: LedgerEnv, private readonly clock: ClockPort) {
    this.db = env.DB;
  }

  approve(session: WebSession, request: AuthorizationRequest): string {
    const code = randomToken();
    const codeHash = hashTokenSync(code);
    const now = this.clock.nowMs();
    const nowIso = new Date(now).toISOString();
    const { clientId, redirectUri, resource, challenge, scope } = request;
    const result = this.db.run(
      `INSERT INTO oauth_auth_codes (
         code_hash, client_id, user_id, token_version, redirect_uri, resource, code_challenge, code_challenge_method,
         scope, expires_at, created_at
       ) SELECT ?, ?, u.id, u.token_version, ?, ?, ?, 'S256', ?, ?, ? ${LIVE_WEB_SESSION}
         AND ws.id = ? AND EXISTS (SELECT 1 FROM oauth_clients WHERE client_id = ?)`,
      codeHash,
      clientId,
      redirectUri,
      resource,
      challenge,
      scope,
      new Date(now + CODE_TTL_MS).toISOString(),
      nowIso,
      nowIso,
      session.id,
      clientId,
    );
    if (result.changes !== 1) throw new AuthError(400, "invalid_request");
    return code;
  }

  async exchangeCode(input: {
    clientId: string;
    resource: string;
    code: string;
    verifier: string;
    redirectUri: string;
    scope: string | null;
    issueRefresh: boolean;
  }) {
    const { clientId, resource, code, verifier, redirectUri, scope, issueRefresh } = input;
    if (!TOKEN_PATTERN.test(code) || !VERIFIER_PATTERN.test(verifier)) invalidGrant();
    const hash = hashTokenSync(code);
    const challenge = hashTokenSync(verifier);
    const match = `a.code_hash = ? AND a.client_id = ? AND a.resource = ? AND a.redirect_uri = ?
      AND a.code_challenge_method = 'S256' AND a.code_challenge = ? AND a.scope = COALESCE(?, a.scope)`;
    const bindings = [hash, clientId, resource, redirectUri, challenge, scope] as const;

    const now = this.clock.nowMs();
    const nowIso = new Date(now).toISOString();
    const preRead = this.db.get<StoredCode>(
      `SELECT a.user_id, a.scope, a.token_version AS code_token_version, a.used_at, a.expires_at, a.issued_family_id, u.token_version
       FROM oauth_auth_codes a JOIN users u ON u.id = a.user_id WHERE ${match}`,
      ...bindings,
    );
    if (!preRead) invalidGrant();
    if (preRead.used_at !== null) {
      if (preRead.issued_family_id) {
        this.revokeFamily(preRead.issued_family_id, "authorization_code_replay");
      }
      invalidGrant();
    }
    if (preRead.expires_at <= nowIso || preRead.code_token_version !== preRead.token_version) invalidGrant();

    const grant = await this.prepareGrant(clientId, preRead, now, issueRefresh);

    const outcome = this.db.tx((): "ok" | "replay" | "invalid" => {
      const current = this.db.get<StoredCode>(
        `SELECT a.user_id, a.scope, a.token_version AS code_token_version, a.used_at, a.expires_at, a.issued_family_id, u.token_version
         FROM oauth_auth_codes a JOIN users u ON u.id = a.user_id WHERE ${match}`,
        ...bindings,
      );
      if (!current) return "invalid";
      if (current.used_at !== null) {
        if (current.issued_family_id) {
          this.revokeFamilyInTx(current.issued_family_id, "authorization_code_replay", nowIso);
        }
        return "replay";
      }
      if (
        current.expires_at <= nowIso ||
        current.code_token_version !== current.token_version ||
        current.token_version !== preRead.token_version
      ) {
        return "invalid";
      }

      const familyId = grant.refresh ? crypto.randomUUID() : null;
      if (familyId) {
        this.db.run(
          `INSERT INTO oauth_refresh_families (
             family_id, client_id, user_id, resource, scope, created_at
           ) VALUES (?, ?, ?, ?, ?, ?)`,
          familyId,
          clientId,
          current.user_id,
          resource,
          current.scope,
          nowIso,
        );
      }

      const updated = this.db.run(
        `UPDATE oauth_auth_codes SET used_at = ?, issued_family_id = ?
         WHERE code_hash = ? AND used_at IS NULL`,
        nowIso,
        familyId,
        hash,
      );
      if (updated.changes !== 1) return "invalid";

      if (familyId && grant.refresh) {
        this.insertRefreshInTx(familyId, null, clientId, resource, current, grant.refresh.hash, now);
      }
      this.touchClientInTx(clientId, nowIso);
      return "ok";
    });

    if (outcome !== "ok") invalidGrant();
    return grant.response;
  }

  async rotateRefresh(input: {
    clientId: string;
    resource: string;
    token: string;
    scope: string | null;
  }) {
    const { clientId, resource, token, scope } = input;
    if (!TOKEN_PATTERN.test(token)) invalidGrant();
    const hash = hashTokenSync(token);
    const match = `t.token_hash = ? AND t.client_id = ? AND t.resource = ? AND t.scope = COALESCE(?, t.scope)`;
    const bindings = [hash, clientId, resource, scope] as const;

    const now = this.clock.nowMs();
    const nowIso = new Date(now).toISOString();
    const preRead = this.db.get<StoredRefresh>(
      `SELECT t.id, t.family_id, t.user_id, t.scope,
              t.expires_at, t.consumed_at, t.revoked_at, f.revoked_at AS family_revoked_at, u.token_version
       FROM oauth_refresh_tokens t
       JOIN oauth_refresh_families f ON f.family_id = t.family_id
       JOIN users u ON u.id = t.user_id
       WHERE ${match}`,
      ...bindings,
    );
    if (!preRead) invalidGrant();
    if (preRead.consumed_at !== null) {
      this.revokeFamily(preRead.family_id, "refresh_token_reuse");
      invalidGrant();
    }
    if (preRead.revoked_at !== null || preRead.family_revoked_at !== null || preRead.expires_at <= nowIso) {
      invalidGrant();
    }

    const grant = await this.prepareGrant(clientId, preRead, now, true);

    const outcome = this.db.tx((): "ok" | "replay" | "invalid" => {
      const current = this.db.get<StoredRefresh>(
        `SELECT t.id, t.family_id, t.user_id, t.scope,
                t.expires_at, t.consumed_at, t.revoked_at, f.revoked_at AS family_revoked_at, u.token_version
         FROM oauth_refresh_tokens t
         JOIN oauth_refresh_families f ON f.family_id = t.family_id
         JOIN users u ON u.id = t.user_id
         WHERE ${match}`,
        ...bindings,
      );
      if (!current) return "invalid";
      if (current.consumed_at !== null) {
        this.revokeFamilyInTx(current.family_id, "refresh_token_reuse", nowIso);
        return "replay";
      }
      if (
        current.revoked_at !== null ||
        current.family_revoked_at !== null ||
        current.expires_at <= nowIso ||
        current.token_version !== preRead.token_version
      ) {
        return "invalid";
      }

      const updated = this.db.run(
        `UPDATE oauth_refresh_tokens SET consumed_at = ?
         WHERE id = ? AND consumed_at IS NULL AND revoked_at IS NULL`,
        nowIso,
        current.id,
      );
      if (updated.changes !== 1) return "invalid";

      this.insertRefreshInTx(current.family_id, current.id, clientId, resource, current, grant.refresh!.hash, now);
      this.touchClientInTx(clientId, nowIso);
      return "ok";
    });

    if (outcome !== "ok") invalidGrant();
    return grant.response;
  }

  private revokeFamily(familyId: string, reason: string): void {
    const nowIso = this.clock.nowIso();
    this.db.tx(() => {
      this.revokeFamilyInTx(familyId, reason, nowIso);
    });
  }

  private revokeFamilyInTx(familyId: string, reason: string, nowIso: string): void {
    this.db.run(
      `UPDATE oauth_refresh_families SET revoked_at = ?, revoke_reason = ?
       WHERE family_id = ? AND revoked_at IS NULL`,
      nowIso,
      reason,
      familyId,
    );
    this.db.run(
      `UPDATE oauth_refresh_tokens SET revoked_at = ?
       WHERE family_id = ? AND revoked_at IS NULL`,
      nowIso,
      familyId,
    );
  }

  private insertRefreshInTx(
    familyId: string,
    parentId: string | null,
    clientId: string,
    resource: string,
    grant: StoredGrant,
    hash: string,
    now: number,
  ): void {
    this.db.run(
      `INSERT INTO oauth_refresh_tokens (
         id, family_id, parent_token_id, token_hash, client_id, user_id, resource, scope, expires_at, created_at
       ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
      crypto.randomUUID(),
      familyId,
      parentId,
      hash,
      clientId,
      grant.user_id,
      resource,
      grant.scope,
      new Date(now + REFRESH_TTL_MS).toISOString(),
      new Date(now).toISOString(),
    );
  }

  private touchClientInTx(clientId: string, nowIso: string): void {
    this.db.run(
      `UPDATE oauth_clients SET last_used_at = ? WHERE client_id = ?
       AND (last_used_at IS NULL OR last_used_at < ?)`,
      nowIso,
      clientId,
      nowIso,
    );
  }

  private async prepareGrant(clientId: string, stored: StoredGrant, now: number, issueRefresh: boolean) {
    const rawRefresh = issueRefresh ? randomToken() : null;
    const accessToken = await signAccessToken(this.env, now, {
      sub: stored.user_id,
      cid: clientId,
      scope: stored.scope,
      tv: stored.token_version,
    });
    const refreshHash = rawRefresh ? hashTokenSync(rawRefresh) : null;
    return {
      refresh: refreshHash ? { hash: refreshHash } : null,
      response: {
        access_token: accessToken,
        token_type: "Bearer",
        expires_in: ACCESS_TOKEN_SECONDS,
        scope: stored.scope,
        ...(rawRefresh ? { refresh_token: rawRefresh } : {}),
      },
    };
  }
}
