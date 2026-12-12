import { batchGuardStatement, isBatchGuardConflictError } from "../platform/d1";
import type { ClockPort } from "../platform/clock";
import { buildDefaultCategorySeedStatements, hasCategoriesTable } from "../ledger/default-categories";
import { hashToken, randomToken } from "./crypto";

export class AuthError extends Error {
  constructor(
    readonly status: 400 | 401 | 403 | 404 | 409 | 410 | 412 | 413 | 415 | 422 | 429 | 502 | 503 | 504,
    readonly code: string,
  ) {
    super(code);
  }
}

export const SESSION_LIFETIME = 7 * 24 * 60 * 60;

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
    return await this.db.prepare("SELECT 1 WHERE EXISTS (SELECT 1 FROM system_state) OR EXISTS (SELECT 1 FROM users)")
      .first() !== null;
  }

  async completeLogin(username: string, existing: string | null, salt: string, passwordHash: string,
    bootstrap: boolean, inviteHash: string | null, previousToken: string | undefined,
    statements: D1PreparedStatement[]): Promise<string> {
    const userId = existing ?? crypto.randomUUID();
    const nowIso = this.clock.nowIso();
    if (bootstrap) {
      statements.push(
        batchGuardStatement(this.db, "NOT EXISTS (SELECT 1 FROM system_state) AND NOT EXISTS (SELECT 1 FROM users)"),
        this.db.prepare("INSERT INTO system_state (singleton, initialized_at) VALUES (1, ?)").bind(nowIso),
      );
    } else if (!existing && !inviteHash) {
      throw new AuthError(403, "invite_required");
    }

    // Registered users can join a Household Space with an invitation as well.
    // A registration-only invitation is irrelevant to an existing identity.
    let invite: { id: string; space_id: string | null } | null = null;
    if (inviteHash) {
      invite = await this.db.prepare("SELECT id, space_id FROM invite_codes WHERE code_hash = ?")
        .bind(inviteHash).first<{ id: string; space_id: string | null }>();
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
          VALUES (?, ?, ?, ?, ?)`).bind(userId, username,
            Number(bootstrap), nowIso, nowIso),
        this.db.prepare(`INSERT INTO local_credentials(user_id, username, salt, password_hash)
          VALUES (?, ?, ?, ?)`).bind(userId, username, salt, passwordHash),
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

    const token = await this.appendSession(statements, userId, previousToken);
    try {
      await guardedBatch(this.db, statements, bootstrap
        ? new AuthError(409, "bootstrap_closed")
        : inviteHash ? new AuthError(409, "invite_unavailable") : new AuthError(401, "invalid_credentials"));
    } catch (error) {
      // Another login may have created this username since our lookup.
      if (error instanceof Error && error.message.includes(
        "UNIQUE constraint failed: local_credentials.username")) {
        throw new AuthError(409, "identity_already_registered");
      }
      throw error;
    }
    return token;
  }

  async appendSession(statements: D1PreparedStatement[], userId: string, previousToken?: string) {
    const token = randomToken();
    const [tokenHash, csrfToken, previousHash] = await Promise.all([
      hashToken(token),
      csrfFor(token),
      previousToken ? hashToken(previousToken) : null,
    ]);
    const csrfHash = await hashToken(csrfToken);
    const now = this.clock.now();
    const nowIso = now.toISOString();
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
      u.id, u.display_name, u.is_admin, u.default_space_id ${LIVE_WEB_SESSION} AND ws.token_hash = ? AND EXISTS (SELECT 1 FROM local_credentials WHERE user_id=u.id)`)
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
