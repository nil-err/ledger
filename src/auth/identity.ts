import type { ClockPort } from "../platform/clock";
import { sqliteErrorMessage, type LedgerDb } from "../platform/sqlite";
import { seedDefaultCategoriesInTx } from "../ledger/default-categories";
import { hashTokenSync, randomToken } from "./crypto";

export class AuthError extends Error {
  constructor(
    readonly status: 400 | 401 | 403 | 404 | 409 | 410 | 412 | 413 | 415 | 422 | 429 | 502 | 503 | 504,
    readonly code: string,
    readonly details?: Record<string, unknown>,
  ) {
    super(code);
  }
}

/** Web Cookie session idle (sliding) lifetime in seconds: 7 days. */
export const SESSION_LIFETIME = 7 * 24 * 60 * 60;
/** Web Cookie session absolute lifetime in seconds: 14 days (also the Cookie `Max-Age`). */
export const WEB_ABSOLUTE_LIFETIME = 14 * 24 * 60 * 60;
/** Native `ldg_app_` session idle (sliding) lifetime in seconds: 30 days. */
export const MOBILE_SESSION_LIFETIME = 30 * 24 * 60 * 60;
/** Native `ldg_app_` session absolute lifetime in seconds: 90 days (rotation never extends it). */
export const MOBILE_ABSOLUTE_LIFETIME = 90 * 24 * 60 * 60;
/** Throttle for `last_seen_at` / sliding `expires_at` writes. */
export const WEB_SLIDE_INTERVAL_MS = 15 * 60 * 1000;
export const MOBILE_SLIDE_INTERVAL_MS = 6 * 60 * 60 * 1000;
/** High-risk operation re-authentication window. */
export const REAUTH_WINDOW_SECONDS = 600;

export const MOBILE_TOKEN_PREFIX = "ldg_app_";
export const MOBILE_SESSION_PATTERN = /^ldg_app_[A-Za-z0-9_-]{43}$/;

export type InteractiveSessionKind = "web" | "mobile";
export type SessionPlatform = "web" | "ios" | "macos";

interface User {
  id: string;
  display_name: string;
  default_space_id: string | null;
  is_admin: number;
}

/**
 * Human interactive session (Layer 1 Web Cookie or Layer 2 native `ldg_app_` Bearer).
 * Mobile sessions carry empty CSRF material: they can never pass `verifyCsrf`.
 */
export interface WebSession {
  id: string;
  kind: InteractiveSessionKind;
  user: User;
  csrfHash: string;
  csrfToken: string;
  platform: SessionPlatform | null;
  deviceLabel: string | null;
  expiresAt: string;
  absoluteExpiresAt: string | null;
  reauthedAt: string | null;
}

export interface SessionSummary {
  id: string;
  session_kind: InteractiveSessionKind;
  platform: SessionPlatform | null;
  device_label: string | null;
  created_at: string;
  last_seen_at: string | null;
  expires_at: string;
  absolute_expires_at: string | null;
  is_current: boolean;
}

export interface IssuedMobileSession {
  token: string;
  sessionId: string;
  platform: SessionPlatform;
  deviceLabel: string;
  expiresAt: string;
  absoluteExpiresAt: string;
}

export function csrfFor(token: string): string {
  return hashTokenSync("ledger:csrf:" + token);
}

/**
 * Shared liveness predicate for every human interactive session (one `?` = now ISO):
 * not revoked, sliding `expires_at` and `absolute_expires_at` both in the future, and
 * `token_version` still current (password change / revoke-all invalidate instantly).
 */
export const LIVE_INTERACTIVE_SESSION = `FROM web_sessions ws JOIN users u ON u.id = ws.user_id
  WHERE ws.revoked_at IS NULL
    AND min(ws.expires_at, coalesce(ws.absolute_expires_at, ws.expires_at)) > ?
    AND ws.token_version = u.token_version`;

/** Web-only predicate (OAuth consent, day grants, Web Cookie lookup). */
export const LIVE_WEB_SESSION = `${LIVE_INTERACTIVE_SESSION} AND ws.session_kind = 'web'`;

/** Native `ldg_app_`-only predicate. */
export const LIVE_MOBILE_SESSION = `${LIVE_INTERACTIVE_SESSION} AND ws.session_kind = 'mobile'`;

export function assertLiveWebSession(
  db: LedgerDb,
  clock: ClockPort,
  sessionId: string,
  userId: string,
  options: { adminOnly?: boolean; failure?: AuthError; kind?: InteractiveSessionKind } = {},
): void {
  const kind = options.kind === "web" ? "AND ws.session_kind = 'web'" : options.kind === "mobile" ? "AND ws.session_kind = 'mobile'" : "";
  const row = db.get(
    `SELECT 1 ${LIVE_INTERACTIVE_SESSION} ${kind} AND ws.id = ? AND u.id = ? ${options.adminOnly ? "AND u.is_admin = 1" : ""}`,
    clock.nowIso(),
    sessionId,
    userId,
  );
  if (!row) {
    throw options.failure ?? new AuthError(401, "session_required");
  }
}

export function reauthRequired(): AuthError {
  return new AuthError(403, "reauth_required", { reauth_window_seconds: REAUTH_WINDOW_SECONDS });
}

/** Returns the end of the 10-minute re-auth window, or `null` when closed. 600 s inclusive, 601 s denied. */
export function reauthExpiresAt(reauthedAt: string | null | undefined, nowMs: number): string | null {
  if (!reauthedAt) return null;
  const started = Date.parse(reauthedAt);
  if (!Number.isFinite(started) || started > nowMs) return null;
  const end = started + REAUTH_WINDOW_SECONDS * 1000;
  return end >= nowMs ? new Date(end).toISOString() : null;
}

/**
 * High-risk gate: the current live session must have re-entered its password within the last
 * 10 minutes. The window is bound to this session only (never borrowed from another device).
 */
export function assertRecentReauth(db: LedgerDb, clock: ClockPort, session: WebSession): void {
  const row = db.get<{ reauthed_at: string | null }>(
    `SELECT ws.reauthed_at ${LIVE_INTERACTIVE_SESSION} AND ws.id = ? AND u.id = ?`,
    clock.nowIso(),
    session.id,
    session.user.id,
  );
  if (!row) throw new AuthError(401, "session_required");
  if (!reauthExpiresAt(row.reauthed_at, clock.nowMs())) throw reauthRequired();
}

/** Short, PII-free summary of a browser User-Agent for the active device list. */
export function summarizeUserAgent(userAgent: string | undefined | null): string {
  const ua = userAgent ?? "";
  const browser = /Edg\//.test(ua)
    ? "Edge"
    : /Firefox\//.test(ua)
      ? "Firefox"
      : /(Chrome|CriOS)\//.test(ua)
        ? "Chrome"
        : /Safari\//.test(ua)
          ? "Safari"
          : "浏览器";
  const os = /iPhone|iPad|iPod/.test(ua)
    ? "iOS"
    : /Android/.test(ua)
      ? "Android"
      : /Mac OS X|Macintosh/.test(ua)
        ? "macOS"
        : /Windows/.test(ua)
          ? "Windows"
          : /Linux/.test(ua)
            ? "Linux"
            : "";
  return os ? `${browser} · ${os}` : browser === "浏览器" ? "Web 浏览器" : browser;
}

type SessionRow = User & {
  session_id: string;
  csrf_token_hash: string;
  session_kind: InteractiveSessionKind;
  platform: SessionPlatform | null;
  device_label: string | null;
  expires_at: string;
  absolute_expires_at: string | null;
  last_seen_at: string | null;
  reauthed_at: string | null;
};

const SESSION_COLUMNS = `ws.id AS session_id, ws.csrf_token_hash, ws.session_kind, ws.platform, ws.device_label,
  ws.expires_at, ws.absolute_expires_at, ws.last_seen_at, ws.reauthed_at,
  u.id, u.display_name, u.is_admin, u.default_space_id`;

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
    deviceLabel?: string;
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
      deviceLabel,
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

      return this.issueSessionInTx(userId, previousToken, deviceLabel).token;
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

  private pruneExpiredInTx(nowIso: string): void {
    this.db.run(
      `DELETE FROM web_sessions WHERE id IN (
         SELECT id FROM web_sessions WHERE expires_at <= ? ORDER BY expires_at LIMIT 32
       )`,
      nowIso,
    );
  }

  /** Issues a Web Cookie session: 7-day sliding `expires_at`, 14-day `absolute_expires_at`. */
  issueSessionInTx(
    userId: string,
    previousToken?: string,
    deviceLabel?: string,
  ): { token: string; csrfToken: string } {
    const token = randomToken();
    const tokenHash = hashTokenSync(token);
    const csrfToken = csrfFor(token);
    const csrfHash = hashTokenSync(csrfToken);
    const previousHash = previousToken ? hashTokenSync(previousToken) : null;
    const now = this.clock.now();
    const nowIso = now.toISOString();
    const absoluteExpiresAt = new Date(now.getTime() + WEB_ABSOLUTE_LIFETIME * 1000).toISOString();
    const expiresAt = new Date(now.getTime() + SESSION_LIFETIME * 1000).toISOString();

    this.pruneExpiredInTx(nowIso);
    if (previousHash) {
      this.db.run("DELETE FROM web_sessions WHERE token_hash = ? AND session_kind = 'web'", previousHash);
    }
    const inserted = this.db.run(
      `INSERT INTO web_sessions (
         id, token_hash, csrf_token_hash, user_id, token_version, expires_at, created_at,
         session_kind, platform, device_label, last_seen_at, absolute_expires_at
       ) SELECT ?, ?, ?, id, token_version, ?, ?, 'web', 'web', ?, ?, ? FROM users WHERE id = ?`,
      crypto.randomUUID(),
      tokenHash,
      csrfHash,
      expiresAt,
      nowIso,
      (deviceLabel ?? "Web 浏览器").slice(0, 120),
      nowIso,
      absoluteExpiresAt,
      userId,
    );
    if (inserted.changes !== 1) {
      throw new AuthError(401, "invalid_credentials");
    }
    return { token, csrfToken };
  }

  /**
   * Issues a native `ldg_app_` session. When `absoluteExpiresAt` is supplied (rotation) it is
   * inherited verbatim so `expires_at = min(now + 30d, original absolute)` can never pass day 90.
   */
  issueMobileSessionInTx(
    userId: string,
    params: { platform: SessionPlatform; deviceLabel: string; absoluteExpiresAt?: string },
  ): IssuedMobileSession {
    const token = MOBILE_TOKEN_PREFIX + randomToken();
    const nowMs = this.clock.nowMs();
    const nowIso = new Date(nowMs).toISOString();
    const absoluteMs = params.absoluteExpiresAt
      ? Date.parse(params.absoluteExpiresAt)
      : nowMs + MOBILE_ABSOLUTE_LIFETIME * 1000;
    if (!Number.isFinite(absoluteMs) || absoluteMs <= nowMs) {
      throw new AuthError(401, "session_expired", { reason: "expired" });
    }
    const absoluteExpiresAt = new Date(absoluteMs).toISOString();
    const expiresAt = new Date(Math.min(nowMs + MOBILE_SESSION_LIFETIME * 1000, absoluteMs)).toISOString();
    const sessionId = crypto.randomUUID();

    this.pruneExpiredInTx(nowIso);
    const inserted = this.db.run(
      `INSERT INTO web_sessions (
         id, token_hash, csrf_token_hash, user_id, token_version, expires_at, created_at,
         session_kind, platform, device_label, last_seen_at, absolute_expires_at
       ) SELECT ?, ?, '', id, token_version, ?, ?, 'mobile', ?, ?, ?, ? FROM users WHERE id = ?`,
      sessionId,
      hashTokenSync(token),
      expiresAt,
      nowIso,
      params.platform,
      params.deviceLabel,
      nowIso,
      absoluteExpiresAt,
      userId,
    );
    if (inserted.changes !== 1) {
      throw new AuthError(401, "invalid_credentials");
    }
    return {
      token,
      sessionId,
      platform: params.platform,
      deviceLabel: params.deviceLabel,
      expiresAt,
      absoluteExpiresAt,
    };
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

  /**
   * Throttled sliding renewal: only writes when `last_seen_at` is unset or older than the
   * interval, and clamps `expires_at = min(now + idle, absolute_expires_at)`.
   */
  private slide(row: SessionRow, idleSeconds: number, intervalMs: number): SessionRow {
    const nowMs = this.clock.nowMs();
    if (row.last_seen_at !== null && nowMs - Date.parse(row.last_seen_at) < intervalMs) return row;
    const absoluteMs = Date.parse(row.absolute_expires_at ?? row.expires_at);
    const expiresAt = new Date(Math.min(nowMs + idleSeconds * 1000, absoluteMs)).toISOString();
    const nowIso = new Date(nowMs).toISOString();
    this.db.run(
      "UPDATE web_sessions SET last_seen_at = ?, expires_at = ? WHERE id = ? AND revoked_at IS NULL",
      nowIso,
      expiresAt,
      row.session_id,
    );
    return { ...row, last_seen_at: nowIso, expires_at: expiresAt };
  }

  private toSession(row: SessionRow, csrfToken: string): WebSession {
    const {
      session_id: id,
      csrf_token_hash: csrfHash,
      session_kind: kind,
      platform,
      device_label: deviceLabel,
      expires_at: expiresAt,
      absolute_expires_at: absoluteExpiresAt,
      reauthed_at: reauthedAt,
      last_seen_at: _lastSeen,
      ...user
    } = row;
    return { id, kind, csrfHash, csrfToken, user, platform, deviceLabel, expiresAt, absoluteExpiresAt, reauthedAt };
  }

  /** Web Cookie lookup: strictly `session_kind = 'web'`, 15-minute throttled 7d/14d sliding renewal. */
  session(token: string): WebSession | null {
    const hash = hashTokenSync(token);
    const row = this.db.get<SessionRow>(
      `SELECT ${SESSION_COLUMNS}
       ${LIVE_WEB_SESSION}
         AND ws.token_hash = ?
         AND EXISTS (SELECT 1 FROM local_credentials WHERE user_id = u.id)`,
      this.clock.nowIso(),
      hash,
    );
    if (!row) return null;
    return this.toSession(this.slide(row, SESSION_LIFETIME, WEB_SLIDE_INTERVAL_MS), csrfFor(token));
  }

  /** Native `ldg_app_` Bearer lookup: strictly `session_kind = 'mobile'`, 6-hour throttled 30d/90d sliding renewal. */
  mobileSession(token: string): WebSession | null {
    if (!MOBILE_SESSION_PATTERN.test(token)) return null;
    const row = this.db.get<SessionRow>(
      `SELECT ${SESSION_COLUMNS}
       ${LIVE_MOBILE_SESSION}
         AND ws.token_hash = ?
         AND EXISTS (SELECT 1 FROM local_credentials WHERE user_id = u.id)`,
      this.clock.nowIso(),
      hashTokenSync(token),
    );
    if (!row) return null;
    return this.toSession(this.slide(row, MOBILE_SESSION_LIFETIME, MOBILE_SLIDE_INTERVAL_MS), "");
  }

  /** Distinguishes `revoked` from `expired` for a dead native token (never reveals foreign rows). */
  mobileFailureReason(token: string): "revoked" | "expired" {
    if (!MOBILE_SESSION_PATTERN.test(token)) return "expired";
    const row = this.db.get<{ revoked_at: string | null; stale: number }>(
      `SELECT ws.revoked_at, ws.token_version <> u.token_version AS stale
       FROM web_sessions ws JOIN users u ON u.id = ws.user_id
       WHERE ws.token_hash = ? AND ws.session_kind = 'mobile'`,
      hashTokenSync(token),
    );
    return row && (row.revoked_at !== null || row.stale) ? "revoked" : "expired";
  }

  /** Rotates a native token: revokes the old row and inherits platform, label and absolute expiry. */
  refreshMobile(session: WebSession): IssuedMobileSession {
    return this.db.tx(() => {
      const nowIso = this.clock.nowIso();
      const row = this.db.get<{ platform: SessionPlatform | null; device_label: string | null; absolute_expires_at: string | null; expires_at: string }>(
        `SELECT ws.platform, ws.device_label, ws.absolute_expires_at, ws.expires_at
         ${LIVE_MOBILE_SESSION} AND ws.id = ? AND u.id = ?`,
        nowIso,
        session.id,
        session.user.id,
      );
      if (!row) throw new AuthError(401, "session_expired", { reason: "revoked" });
      this.db.run("UPDATE web_sessions SET revoked_at = ? WHERE id = ? AND revoked_at IS NULL", nowIso, session.id);
      return this.issueMobileSessionInTx(session.user.id, {
        platform: row.platform === "macos" ? "macos" : "ios",
        deviceLabel: row.device_label ?? (row.platform === "macos" ? "macOS App" : "iOS App"),
        absoluteExpiresAt: row.absolute_expires_at ?? row.expires_at,
      });
    });
  }

  /** Opens the 10-minute re-auth window on the caller's own live session only. */
  markReauthenticatedInTx(session: WebSession): string {
    const nowIso = this.clock.nowIso();
    assertLiveWebSession(this.db, this.clock, session.id, session.user.id, { kind: session.kind });
    this.db.run("UPDATE web_sessions SET reauthed_at = ? WHERE id = ?", nowIso, session.id);
    return reauthExpiresAt(nowIso, this.clock.nowMs())!;
  }

  currentReauthExpiresAt(session: WebSession): string | null {
    const row = this.db.get<{ reauthed_at: string | null }>(
      "SELECT reauthed_at FROM web_sessions WHERE id = ? AND user_id = ? AND revoked_at IS NULL",
      session.id,
      session.user.id,
    );
    return reauthExpiresAt(row?.reauthed_at, this.clock.nowMs());
  }

  listSessions(session: WebSession): SessionSummary[] {
    const rows = this.db.all<Omit<SessionSummary, "is_current">>(
      `SELECT ws.id, ws.session_kind, ws.platform, ws.device_label, ws.created_at, ws.last_seen_at,
              ws.expires_at, ws.absolute_expires_at
       ${LIVE_INTERACTIVE_SESSION} AND ws.user_id = ?
       ORDER BY ws.created_at DESC, ws.id DESC
       LIMIT 200`,
      this.clock.nowIso(),
      session.user.id,
    );
    return rows.map((row) => ({ ...row, is_current: row.id === session.id }));
  }

  /**
   * Revokes one of the caller's own sessions (`revoked_at = now`, effective on the next request).
   * `mobileOnly` restricts a native caller to native sessions.
   */
  revokeSession(session: WebSession, targetId: string, options: { mobileOnly?: boolean } = {}): void {
    this.db.tx(() => {
      assertLiveWebSession(this.db, this.clock, session.id, session.user.id, { kind: session.kind });
      const updated = this.db.run(
        `UPDATE web_sessions SET revoked_at = ?
         WHERE id = ? AND user_id = ? AND revoked_at IS NULL ${options.mobileOnly ? "AND session_kind = 'mobile'" : ""}`,
        this.clock.nowIso(),
        targetId,
        session.user.id,
      );
      if (updated.changes !== 1) throw new AuthError(404, "session_not_found");
    });
  }

  /** Idempotent native logout: revokes the presented `ldg_app_` row in any state. */
  revokeMobileToken(token: string): string | null {
    if (!MOBILE_SESSION_PATTERN.test(token)) return null;
    const row = this.db.get<{ id: string; user_id: string }>(
      "SELECT id, user_id FROM web_sessions WHERE token_hash = ? AND session_kind = 'mobile'",
      hashTokenSync(token),
    );
    if (!row) return null;
    this.db.run("UPDATE web_sessions SET revoked_at = coalesce(revoked_at, ?) WHERE id = ?", this.clock.nowIso(), row.id);
    return row.user_id;
  }

  logout(session: WebSession): void {
    if (session.kind === "mobile") {
      this.db.run("UPDATE web_sessions SET revoked_at = coalesce(revoked_at, ?) WHERE id = ?", this.clock.nowIso(), session.id);
      return;
    }
    this.db.run("DELETE FROM web_sessions WHERE id = ?", session.id);
  }
}
