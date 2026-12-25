import type { ClockPort } from "../platform/clock";
import { sqliteErrorMessage, type LedgerDb } from "../platform/sqlite";
import { seedDefaultCategoriesInTx } from "../ledger/default-categories";
import { hashTokenSync, randomToken } from "./crypto";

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

export function csrfFor(token: string): string {
  return hashTokenSync("ledger:csrf:" + token);
}

export const LIVE_WEB_SESSION = `FROM web_sessions ws JOIN users u ON u.id = ws.user_id
  WHERE ws.revoked_at IS NULL AND ws.expires_at > ? AND ws.token_version = u.token_version`;

export function assertLiveWebSession(
  db: LedgerDb,
  clock: ClockPort,
  sessionId: string,
  userId: string,
  options: { adminOnly?: boolean; failure?: AuthError } = {},
): void {
  const row = db.get(
    `SELECT 1 ${LIVE_WEB_SESSION} AND ws.id = ? AND u.id = ? ${options.adminOnly ? "AND u.is_admin = 1" : ""}`,
    clock.nowIso(),
    sessionId,
    userId,
  );
  if (!row) {
    throw options.failure ?? new AuthError(401, "session_required");
  }
}

export class Identity {
  constructor(private readonly db: LedgerDb, private readonly clock: ClockPort) {}

  initialized(): boolean {
    return (
      this.db.get(
        "SELECT 1 WHERE EXISTS (SELECT 1 FROM system_state) OR EXISTS (SELECT 1 FROM users)",
      ) !== undefined
    );
  }

  /**
   * Executes login / bootstrap / invite redemption atomically inside the caller's
   * `BEGIN IMMEDIATE` transaction (or opens one if not already active).
   */
  completeLoginInTx(params: {
    username: string;
    existingUserId: string | null;
    salt: string;
    passwordHash: string;
    bootstrap: boolean;
    inviteHash: string | null;
    previousToken: string | undefined;
    beforeSession?: () => void;
  }): string {
    const {
      username,
      existingUserId,
      salt,
      passwordHash,
      bootstrap,
      inviteHash,
      previousToken,
      beforeSession,
    } = params;

    return this.db.tx(() => {
      const userId = existingUserId ?? crypto.randomUUID();
      const nowIso = this.clock.nowIso();

      if (bootstrap) {
        if (this.initialized()) {
          throw new AuthError(409, "bootstrap_closed");
        }
        this.db.run(
          "INSERT INTO system_state (singleton, initialized_at) VALUES (1, ?)",
          nowIso,
        );
      } else if (!existingUserId && !inviteHash) {
        throw new AuthError(403, "invite_required");
      }

      if (beforeSession) beforeSession();

      let invite: { id: string; space_id: string | null; role: string } | undefined;
      if (inviteHash) {
        invite = this.db.get<{ id: string; space_id: string | null; role: string }>(
          "SELECT id, space_id, role FROM invite_codes WHERE code_hash = ?",
          inviteHash,
        );
        if (!invite) throw new AuthError(409, "invite_unavailable");
        if (!existingUserId || invite.space_id !== null) {
          this.claimInviteInTx(invite, userId, nowIso);
        } else {
          invite = undefined;
        }
      }

      if (!existingUserId) {
        const personalSpace = crypto.randomUUID();
        try {
          this.db.run(
            `INSERT INTO users (id, display_name, is_admin, created_at, updated_at)
             VALUES (?, ?, ?, ?, ?)`,
            userId,
            username,
            Number(bootstrap),
            nowIso,
            nowIso,
          );
          this.db.run(
            `INSERT INTO local_credentials(user_id, username, salt, password_hash)
             VALUES (?, ?, ?, ?)`,
            userId,
            username,
            salt,
            passwordHash,
          );
        } catch (error) {
          if (sqliteErrorMessage(error).includes("UNIQUE constraint failed: local_credentials.username")) {
            throw new AuthError(409, "identity_already_registered");
          }
          throw error;
        }

        this.db.run(
          `INSERT INTO spaces (id, kind, name, created_by_user_id, created_at, updated_at)
           VALUES (?, 'personal', '个人空间', ?, ?, ?)`,
          personalSpace,
          userId,
          nowIso,
          nowIso,
        );
        this.db.run(
          `INSERT INTO space_members (space_id, user_id, role, joined_at)
           VALUES (?, ?, 'owner', ?)`,
          personalSpace,
          userId,
          nowIso,
        );
        this.db.run(
          "UPDATE users SET default_space_id = ? WHERE id = ?",
          personalSpace,
          userId,
        );
        seedDefaultCategoriesInTx(this.db, personalSpace, nowIso);
      } else if (bootstrap) {
        throw new AuthError(409, "bootstrap_closed");
      }

      if (invite) {
        if (invite.space_id !== null) {
          this.db.run(
            `INSERT INTO space_members (space_id, user_id, role, joined_at)
             VALUES (?, ?, ?, ?)`,
            invite.space_id,
            userId,
            invite.role,
            nowIso,
          );
        }
        this.db.run(
          `INSERT INTO invite_code_redemptions (invite_code_id, user_id, redeemed_at)
           VALUES (?, ?, ?)`,
          invite.id,
          userId,
          nowIso,
        );
      }

      return this.issueSessionInTx(userId, previousToken).token;
    });
  }

  private claimInviteInTx(
    invite: { id: string; space_id: string | null },
    userId: string,
    nowIso: string,
  ): void {
    if (invite.space_id !== null) {
      const space = this.db.get(
        "SELECT 1 FROM spaces WHERE id = ? AND kind = 'household' AND status = 'active'",
        invite.space_id,
      );
      if (!space) throw new AuthError(409, "invite_unavailable");
      const alreadyMember = this.db.get(
        "SELECT 1 FROM space_members WHERE space_id = ? AND user_id = ?",
        invite.space_id,
        userId,
      );
      if (alreadyMember) throw new AuthError(409, "invite_unavailable");
    }
    const alreadyRedeemed = this.db.get(
      "SELECT 1 FROM invite_code_redemptions WHERE invite_code_id = ? AND user_id = ?",
      invite.id,
      userId,
    );
    if (alreadyRedeemed) throw new AuthError(409, "invite_unavailable");

    const updated = this.db.run(
      `UPDATE invite_codes SET used_count = used_count + 1
       WHERE id = ? AND revoked_at IS NULL AND expires_at > ? AND used_count < max_uses`,
      invite.id,
      nowIso,
    );
    if (updated.changes !== 1) {
      throw new AuthError(409, "invite_unavailable");
    }
  }

  issueSessionInTx(userId: string, previousToken?: string): { token: string; csrfToken: string } {
    const token = randomToken();
    const tokenHash = hashTokenSync(token);
    const csrfToken = csrfFor(token);
    const csrfHash = hashTokenSync(csrfToken);
    const previousHash = previousToken ? hashTokenSync(previousToken) : null;
    const now = this.clock.now();
    const nowIso = now.toISOString();
    const expiresAt = new Date(now.getTime() + SESSION_LIFETIME * 1000).toISOString();

    this.db.run(
      `DELETE FROM web_sessions WHERE id IN (
         SELECT id FROM web_sessions WHERE expires_at <= ? ORDER BY expires_at LIMIT 32
       )`,
      nowIso,
    );
    if (previousHash) {
      this.db.run("DELETE FROM web_sessions WHERE token_hash = ?", previousHash);
    }
    const inserted = this.db.run(
      `INSERT INTO web_sessions (
         id, token_hash, csrf_token_hash, user_id, token_version, expires_at, created_at
       ) SELECT ?, ?, ?, id, token_version, ?, ? FROM users WHERE id = ?`,
      crypto.randomUUID(),
      tokenHash,
      csrfHash,
      expiresAt,
      nowIso,
      userId,
    );
    if (inserted.changes !== 1) {
      throw new AuthError(401, "invalid_credentials");
    }
    return { token, csrfToken };
  }

  /**
   * Atomically increments `users.token_version`, revokes every active Web Session
   * and OAuth refresh family/token belonging to `userId`, and deletes unused OAuth auth codes.
   */
  revokeAllTokensInTx(userId: string, reason: string): void {
    const nowIso = this.clock.nowIso();
    this.db.run(
      "UPDATE users SET token_version = token_version + 1, updated_at = ? WHERE id = ?",
      nowIso,
      userId,
    );
    this.db.run(
      "UPDATE web_sessions SET revoked_at = ? WHERE user_id = ? AND revoked_at IS NULL",
      nowIso,
      userId,
    );
    this.db.run(
      "DELETE FROM oauth_auth_codes WHERE user_id = ? AND used_at IS NULL",
      userId,
    );
    this.db.run(
      `UPDATE oauth_refresh_families SET revoked_at = ?, revoke_reason = ?
       WHERE user_id = ? AND revoked_at IS NULL`,
      nowIso,
      reason,
      userId,
    );
    this.db.run(
      "UPDATE oauth_refresh_tokens SET revoked_at = ? WHERE user_id = ? AND revoked_at IS NULL",
      nowIso,
      userId,
    );
  }

  revokeAllSessions(session: WebSession): void {
    this.db.tx(() => {
      assertLiveWebSession(this.db, this.clock, session.id, session.user.id);
      this.revokeAllTokensInTx(session.user.id, "sessions_revoked");
    });
  }

  session(token: string): WebSession | null {
    const hash = hashTokenSync(token);
    const csrfToken = csrfFor(token);
    const row = this.db.get<User & { session_id: string; csrf_token_hash: string }>(
      `SELECT ws.id AS session_id, ws.csrf_token_hash,
              u.id, u.display_name, u.is_admin, u.default_space_id
       ${LIVE_WEB_SESSION}
         AND ws.token_hash = ?
         AND EXISTS (SELECT 1 FROM local_credentials WHERE user_id = u.id)`,
      this.clock.nowIso(),
      hash,
    );
    if (!row) return null;
    const { session_id: id, csrf_token_hash: csrfHash, ...user } = row;
    return { id, csrfHash, csrfToken, user };
  }

  logout(session: WebSession): void {
    this.db.run("DELETE FROM web_sessions WHERE id = ?", session.id);
  }
}
