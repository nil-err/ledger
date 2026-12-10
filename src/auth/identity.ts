import { batchGuardStatement, isBatchGuardConflictError } from "../platform/d1";
import type { ClockPort } from "../platform/clock";
import { buildDefaultCategorySeedStatements, hasCategoriesTable } from "../ledger/default-categories";
import { hashToken, randomToken, secretsMatch } from "./crypto";
import type { ExternalIdentity, OAuthProvider } from "./external-oauth";

export class AuthError extends Error {
  constructor(
    readonly status: 400 | 401 | 403 | 404 | 409 | 410 | 412 | 413 | 415 | 422 | 502 | 503 | 504,
    readonly code: string,
  ) {
    super(code);
  }
}

export const LOGIN_LIFETIME = 10 * 60;
export const SESSION_LIFETIME = 7 * 24 * 60 * 60;

interface LoginState {
  nonce_hash: string | null;
  pkce_verifier: string;
  invite_code_hash: string | null;
  bootstrap: number;
}

interface User {
  id: string;
  display_name: string;
  default_space_id: string | null;
  is_admin: number;
}

export interface WebSession {
  id: string;
  user: User;
  csrfHash: string;
  csrfToken: string;
}

function csrfFor(token: string): Promise<string> {
  // Derive a separate value so reloading the settings page can recover the token
  // from the HttpOnly session cookie without storing either credential in plaintext.
  return hashToken("ledger:csrf:" + token);
}

export const LIVE_WEB_SESSION = `FROM web_sessions ws JOIN users u ON u.id = ws.user_id
  WHERE ws.revoked_at IS NULL AND ws.expires_at > ? AND ws.token_version = u.token_version`;

export async function guardedBatch(
  db: D1Database,
  statements: D1PreparedStatement[],
  failure: AuthError,
): Promise<D1Result[]> {
  try {
    return await db.batch(statements);
  } catch (error) {
    if (isBatchGuardConflictError(error)) throw failure;
    throw error;
  }
}

export class Identity {
  constructor(private readonly db: D1Database, private readonly clock: ClockPort) {}

  async initialized(): Promise<boolean> {
    return await this.db.prepare("SELECT 1 FROM system_state WHERE singleton = 1").first() !== null;
  }

  async storeLogin(input: {
    provider: OAuthProvider;
    state: string;
    binding: string;
    nonce: string | null;
    verifier: string;
    inviteCode: string | null;
    bootstrap: boolean;
  }): Promise<void> {
    const [stateHash, bindingHash, nonceHash, inviteHash] = await Promise.all([
      hashToken(input.state),
      hashToken(input.binding),
      input.nonce === null ? null : hashToken(input.nonce),
      input.inviteCode === null ? null : hashToken(input.inviteCode),
    ]);
    const now = this.clock.now();
    const expires = new Date(now.getTime() + LOGIN_LIFETIME * 1000).toISOString();
    await this.db.batch([
      this.db.prepare(`DELETE FROM oauth_login_states WHERE state_hash IN (
        SELECT state_hash FROM oauth_login_states WHERE expires_at <= ? ORDER BY expires_at LIMIT 32)`)
        .bind(now.toISOString()),
      this.db.prepare(`INSERT INTO oauth_login_states (
        state_hash, provider, nonce_hash, pkce_verifier, cookie_binding_hash,
        invite_code_hash, bootstrap, expires_at, created_at
      ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)`).bind(stateHash, input.provider, nonceHash,
        input.verifier, bindingHash, inviteHash, Number(input.bootstrap), expires, now.toISOString()),
    ]);
  }

  async consumeLogin(provider: OAuthProvider, state: string, binding: string): Promise<LoginState> {
    const [hash, bindingHash] = await Promise.all([hashToken(state), hashToken(binding)]);
    const now = this.clock.nowIso();
    const attempt = crypto.randomUUID();
    let results: D1Result[];
    try {
      results = await this.db.batch([
        this.db.prepare(`UPDATE oauth_login_states SET used_at = ?, used_attempt_id = ?
          WHERE state_hash = ? AND cookie_binding_hash = ? AND provider = ?
            AND expires_at > ? AND used_at IS NULL`).bind(now, attempt, hash, bindingHash, provider, now),
        batchGuardStatement(this.db, `EXISTS (
          SELECT 1 FROM oauth_login_states WHERE state_hash = ? AND used_attempt_id = ?)`, [hash, attempt]),
        this.db.prepare(`SELECT nonce_hash, pkce_verifier, invite_code_hash, bootstrap
          FROM oauth_login_states WHERE state_hash = ?`).bind(hash),
        this.db.prepare("DELETE FROM oauth_login_states WHERE state_hash = ?").bind(hash),
      ]);
    } catch (error) {
      if (isBatchGuardConflictError(error)) throw new AuthError(400, "invalid_oauth_state");
      throw error;
    }

    // The guard makes the result row mandatory.
    return results[2]!.results[0] as LoginState;
  }

  async completeLogin(provider: OAuthProvider, identity: ExternalIdentity, state: LoginState,
    previousToken: string | undefined): Promise<string> {
    if (provider === "google" && (!state.nonce_hash || !identity.nonce
        || !await secretsMatch(state.nonce_hash, await hashToken(identity.nonce)))) {
      throw new AuthError(400, "invalid_oauth_nonce");
    }
    if (!identity.subject || identity.subject.length > 255) throw new AuthError(502, "oauth_provider_error");

    const existing = await this.db.prepare(`SELECT user_id FROM user_identities
      WHERE provider = ? AND provider_subject = ?`).bind(provider, identity.subject).first<string>("user_id");
    const userId = existing ?? crypto.randomUUID();
    const token = randomToken();
    const [tokenHash, csrfToken, previousHash] = await Promise.all([
      hashToken(token),
      csrfFor(token),
      previousToken ? hashToken(previousToken) : null,
    ]);
    const csrfHash = await hashToken(csrfToken);
    const now = this.clock.now();
    const nowIso = now.toISOString();
    const bootstrap = state.bootstrap === 1;
    const statements: D1PreparedStatement[] = [];

    if (bootstrap) {
      statements.push(
        batchGuardStatement(this.db, "NOT EXISTS (SELECT 1 FROM system_state WHERE singleton = 1)"),
        this.db.prepare("INSERT INTO system_state (singleton, initialized_at) VALUES (1, ?)").bind(nowIso),
      );
    } else if (!existing && !state.invite_code_hash) {
      throw new AuthError(403, "invite_required");
    }

    // Registered users can join a Household Space with an invitation as well.
    // A registration-only invitation is irrelevant to an existing identity.
    let invite: { id: string; space_id: string | null } | null = null;
    if (state.invite_code_hash) {
      invite = await this.db.prepare("SELECT id, space_id FROM invite_codes WHERE code_hash = ?")
        .bind(state.invite_code_hash).first<{ id: string; space_id: string | null }>();
      if (!invite) throw new AuthError(409, "invite_unavailable");
      if (!existing || invite.space_id !== null) {
        statements.push(...this.claimInvite(invite.id, userId, nowIso));
      } else {
        invite = null;
      }
    }

    if (!existing) {
      const personalSpace = crypto.randomUUID();
      const seedCategories = await hasCategoriesTable(this.db);
      statements.push(
        this.db.prepare(`INSERT INTO users (id, display_name, is_admin, created_at, updated_at)
          VALUES (?, ?, ?, ?, ?)`).bind(userId, identity.displayName.trim().slice(0, 120) || "Ledger 用户",
            Number(bootstrap), nowIso, nowIso),
        this.db.prepare(`INSERT INTO user_identities (id, user_id, provider, provider_subject, created_at)
          VALUES (?, ?, ?, ?, ?)`).bind(crypto.randomUUID(), userId, provider, identity.subject, nowIso),
        this.db.prepare(`INSERT INTO spaces (id, kind, name, created_by_user_id, created_at, updated_at)
          VALUES (?, 'personal', '个人空间', ?, ?, ?)`).bind(personalSpace, userId, nowIso, nowIso),
        this.db.prepare(`INSERT INTO space_members (space_id, user_id, role, joined_at)
          VALUES (?, ?, 'owner', ?)`).bind(personalSpace, userId, nowIso),
        this.db.prepare("UPDATE users SET default_space_id = ? WHERE id = ?").bind(personalSpace, userId),
        ...(seedCategories ? await buildDefaultCategorySeedStatements(this.db, personalSpace, nowIso) : []),
      );
    } else if (bootstrap) {
      throw new AuthError(409, "bootstrap_closed");
    }

    if (invite) {
      statements.push(
        this.db.prepare(`INSERT INTO space_members (space_id, user_id, role, joined_at)
          SELECT space_id, ?, role, ? FROM invite_codes WHERE id = ? AND space_id IS NOT NULL`)
          .bind(userId, nowIso, invite.id),
        this.db.prepare(`INSERT INTO invite_code_redemptions (invite_code_id, user_id, redeemed_at)
          VALUES (?, ?, ?)`).bind(invite.id, userId, nowIso),
      );
    }

    const expiresAt = new Date(now.getTime() + SESSION_LIFETIME * 1000).toISOString();
    statements.push(
      this.db.prepare(`DELETE FROM web_sessions WHERE id IN (
        SELECT id FROM web_sessions WHERE expires_at <= ? ORDER BY expires_at LIMIT 32)`).bind(nowIso),
      this.db.prepare("DELETE FROM web_sessions WHERE token_hash = ?").bind(previousHash),
      this.db.prepare(`INSERT INTO web_sessions (
        id, token_hash, csrf_token_hash, user_id, token_version, expires_at, created_at
      ) SELECT ?, ?, ?, id, token_version, ?, ? FROM users WHERE id = ?`)
        .bind(crypto.randomUUID(), tokenHash, csrfHash, expiresAt, nowIso, userId),
    );

    try {
      await guardedBatch(this.db, statements, bootstrap
        ? new AuthError(409, "bootstrap_closed")
        : new AuthError(409, "invite_unavailable"));
    } catch (error) {
      // Another login may have created this provider identity since our lookup.
      if (error instanceof Error && error.message.includes(
        "UNIQUE constraint failed: user_identities.provider, user_identities.provider_subject")) {
        throw new AuthError(409, "identity_already_registered");
      }
      throw error;
    }
    return token;
  }

  private claimInvite(id: string, userId: string, now: string): D1PreparedStatement[] {
    const attempt = crypto.randomUUID();
    return [
      this.db.prepare(`UPDATE invite_codes SET used_count = used_count + 1, last_write_token = ?
        WHERE id = ? AND revoked_at IS NULL AND expires_at > ? AND used_count < max_uses`).bind(attempt, id, now),
      batchGuardStatement(this.db, `EXISTS (
        SELECT 1 FROM invite_codes ic LEFT JOIN spaces s ON s.id = ic.space_id
        WHERE ic.id = ? AND ic.last_write_token = ?
          AND (ic.space_id IS NULL OR (s.kind = 'household' AND s.status = 'active'))
          AND NOT EXISTS (SELECT 1 FROM space_members sm WHERE sm.space_id = ic.space_id AND sm.user_id = ?)
          AND NOT EXISTS (SELECT 1 FROM invite_code_redemptions r WHERE r.invite_code_id = ic.id AND r.user_id = ?)
      )`, [id, attempt, userId, userId]),
    ];
  }

  async session(token: string): Promise<WebSession | null> {
    const [hash, csrfToken] = await Promise.all([hashToken(token), csrfFor(token)]);
    const row = await this.db.prepare(`SELECT ws.id AS session_id, ws.csrf_token_hash,
      u.id, u.display_name, u.is_admin, u.default_space_id ${LIVE_WEB_SESSION} AND ws.token_hash = ?`)
      .bind(this.clock.nowIso(), hash)
      .first<User & { session_id: string; csrf_token_hash: string }>();
    if (!row) return null;
    const { session_id: id, csrf_token_hash: csrfHash, ...user } = row;
    return { id, csrfHash, csrfToken, user };
  }

  async logout(session: WebSession): Promise<void> {
    await this.db.prepare("DELETE FROM web_sessions WHERE id = ?").bind(session.id).run();
  }
}
