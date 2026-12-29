import { pbkdf2 } from "node:crypto";
import type { LedgerEnv } from "../env";
import type { ClockPort } from "../platform/clock";
import type { LedgerDb } from "../platform/sqlite";
import {
  base64Url,
  decodeBase64Url,
  hashTokenSync,
  randomToken,
  secretsMatchSync,
  TOKEN_PATTERN,
} from "./crypto";
import {
  assertLiveWebSession,
  AuthError,
  Identity,
  summarizeUserAgent,
  type IssuedMobileSession,
  type SessionPlatform,
  type WebSession,
} from "./identity";

interface Credentials {
  username: string;
  user_id: string;
  salt: string;
  password_hash: string;
  revision: number;
  encrypted_seed: string | null;
  recovery_hash: string | null;
  pending_until: number | null;
  pending_session: string | null;
  last_step: number | null;
}
type Body = Record<string, unknown>;
const invalid = () => new AuthError(401, "invalid_credentials");
const totpRequired = () => new AuthError(401, "totp_required", { totp_required: true });
const totpInvalid = () => new AuthError(401, "totp_invalid", { totp_required: true });
const encoder = new TextEncoder();

/** Number of one-time recovery codes generated per TOTP enrollment / reset. */
export const RECOVERY_CODE_COUNT = 8;
const RECOVERY_ALPHABET = "0123456789ABCDEFGHJKMNPQRSTVWXYZ"; // Crockford Base32, 5 bits per char
const RECOVERY_CODE_RE = /^[0-9A-HJKMNP-TV-Z]{12}$/;

/** `XXXX-XXXX-XXXX` (60 bits of CSPRNG entropy). */
function generateRecoveryCode(): string {
  const bytes = crypto.getRandomValues(new Uint8Array(12));
  const chars = [...bytes].map((byte) => RECOVERY_ALPHABET[byte & 31]!).join("");
  return `${chars.slice(0, 4)}-${chars.slice(4, 8)}-${chars.slice(8, 12)}`;
}

function normalizeRecoveryCode(code: string): string | null {
  const normalized = code
    .toUpperCase()
    .replace(/[\s-]/g, "")
    .replace(/O/g, "0")
    .replace(/[IL]/g, "1");
  return RECOVERY_CODE_RE.test(normalized) ? normalized : null;
}

/** Per-user domain-separated SHA-256; plaintext codes are never stored. */
function recoveryCodeHash(userId: string, normalized: string): string {
  return hashTokenSync(`ledger:totp-recovery:v1:${userId}:${normalized}`);
}

type SecondFactor =
  | { kind: "none" }
  | { kind: "step"; step: number }
  | { kind: "legacy_recovery" }
  | { kind: "recovery"; hash: string };

export interface FactorOutcome {
  recoveryCodeUsed: boolean;
  totpDisabledByRecovery: boolean;
}

export interface LoginResult extends FactorOutcome {
  token: string;
  userId: string;
}

export interface MobileLoginResult extends FactorOutcome {
  session: IssuedMobileSession;
  userId: string;
}

const MOBILE_LOGIN_KEYS = new Set(["username", "password", "code", "totp_code", "recovery_code", "platform", "device_label"]);

function parsePlatform(value: unknown): Exclude<SessionPlatform, "web"> {
  if (value !== "ios" && value !== "macos") throw new AuthError(400, "invalid_platform");
  return value;
}

function parseDeviceLabel(value: unknown, platform: Exclude<SessionPlatform, "web">): string {
  if (value === undefined || value === null) return platform === "ios" ? "iOS App" : "macOS App";
  if (typeof value !== "string") throw new AuthError(400, "invalid_device_label");
  const label = value.trim();
  // eslint-disable-next-line no-control-regex
  if (label.length === 0 || label.length > 120 || /[\u0000-\u001f\u007f]/.test(label)) {
    throw new AuthError(400, "invalid_device_label");
  }
  return label;
}

function factorInput(value: unknown): string | undefined {
  if (value === undefined || value === null || value === "") return undefined;
  if (typeof value !== "string") return "\u0000invalid";
  const trimmed = value.trim();
  return trimmed === "" ? undefined : trimmed;
}

export function bootstrapInviteCode(config: Pick<LedgerEnv, "BOOTSTRAP_INVITE_CODE" | "BOOTSTRAP_SECRET">) {
  return config.BOOTSTRAP_INVITE_CODE || config.BOOTSTRAP_SECRET;
}

function derive(password: unknown, salt: string): Promise<string> {
  if (typeof password !== "string" || password.length < 12 || password.length > 256) {
    throw new AuthError(400, "invalid_password");
  }
  return new Promise((resolve, reject) => {
    pbkdf2(password, salt, 600_000, 32, "sha256", (err, bytes) =>
      err ? reject(err) : resolve(base64Url(bytes)),
    );
  });
}

function base32(seed: Uint8Array) {
  let bits = "";
  for (const byte of seed) bits += byte.toString(2).padStart(8, "0");
  return bits.replace(/.{5}/g, (chunk) => "ABCDEFGHIJKLMNOPQRSTUVWXYZ234567"[parseInt(chunk, 2)]!);
}

async function encryptionKey(env: LedgerEnv) {
  const secret = env.TOTP_KEY;
  if (!secret || secret.trim().length < 32 || secret === env.JWT_SIGNING_SECRET || secret === bootstrapInviteCode(env)) {
    throw new AuthError(503, "totp_unavailable");
  }
  const key = await crypto.subtle.digest("SHA-256", encoder.encode(secret));
  return crypto.subtle.importKey("raw", key, "AES-GCM", false, ["encrypt", "decrypt"]);
}

async function checkCode(
  env: LedgerEnv,
  row: Credentials,
  code: unknown,
  now: number,
  failure: () => AuthError = invalid,
) {
  if (typeof code !== "string" || !/^\d{6}$/.test(code) || !row.encrypted_seed) throw failure();
  const packed = decodeBase64Url(row.encrypted_seed);
  const seed = await crypto.subtle.decrypt(
    { name: "AES-GCM", iv: packed.slice(0, 12), additionalData: encoder.encode(row.user_id) },
    await encryptionKey(env),
    packed.slice(12),
  );
  const key = await crypto.subtle.importKey("raw", seed, { name: "HMAC", hash: "SHA-1" }, false, ["sign"]);
  const counter = new DataView(new ArrayBuffer(8));
  const current = Math.floor(now / 30000);
  for (const step of [current, current - 1, current + 1]) {
    counter.setBigUint64(0, BigInt(step));
    const mac = new DataView(await crypto.subtle.sign("HMAC", key, counter.buffer));
    const value = (mac.getUint32(mac.getUint8(19) & 15) & 0x7fffffff) % 1000000;
    if (secretsMatchSync(String(value).padStart(6, "0"), code)) {
      if (row.last_step !== null && row.last_step >= step) throw failure();
      return step;
    }
  }
  throw failure();
}

export class LocalAuth {
  private readonly db: LedgerDb;
  constructor(private readonly env: LedgerEnv, private readonly clock: ClockPort) {
    this.db = env.DB;
  }

  // Reserve attempts before the expensive KDF. Never trust proxy-supplied IPs.
  private throttle(name: string): void {
    const now = this.clock.nowMs();
    const userBucket = hashTokenSync(name);
    this.db.tx(() => {
      this.db.run("DELETE FROM login_limits WHERE expires <= ?", now);
      for (const [bucket, max] of [["*", 60], [userBucket, 10]] as const) {
        const row = this.db.get(
          `INSERT INTO login_limits VALUES (?, ?, 1)
           ON CONFLICT(bucket) DO UPDATE SET attempts = attempts + 1 WHERE attempts < ? RETURNING attempts`,
          bucket,
          now + 60_000,
          max,
        );
        if (!row) throw new AuthError(429, "try_later");
      }
    });
  }

  // Back off the username bucket (and release 1 slot from global bucket) upon successful auth (L-06).
  private resetThrottleOnSuccessInTx(name: string): void {
    const userBucket = hashTokenSync(name);
    this.db.run("DELETE FROM login_limits WHERE bucket = ?", userBucket);
    this.db.run("UPDATE login_limits SET attempts = MAX(0, attempts - 1) WHERE bucket = '*'", );
  }

  private assertRevision(row: Credentials): void {
    const ok = this.db.get(
      "SELECT 1 FROM local_credentials WHERE user_id = ? AND revision = ?",
      row.user_id,
      row.revision,
    );
    if (!ok) throw invalid();
  }

  private disableTotpInTx(userId: string): void {
    this.db.run(
      `UPDATE local_credentials
       SET encrypted_seed = NULL, recovery_hash = NULL, last_step = NULL, revision = revision + 1
       WHERE user_id = ?`,
      userId,
    );
    this.db.run("DELETE FROM totp_recovery_codes WHERE user_id = ?", userId);
    this.db.run(
      "UPDATE web_sessions SET revoked_at = ? WHERE user_id = ? AND revoked_at IS NULL",
      this.clock.nowIso(),
      userId,
    );
  }

  remainingRecoveryCodes(userId: string): number {
    return (
      this.db.value<number>(
        "SELECT count(*) AS n FROM totp_recovery_codes WHERE user_id = ? AND used_at IS NULL",
        "n",
        userId,
      ) ?? 0
    );
  }

  totpEnabled(userId: string): boolean {
    return Boolean(this.db.get("SELECT 1 FROM local_credentials WHERE user_id = ? AND last_step IS NOT NULL", userId));
  }

  /** Replaces every recovery code (multi + legacy single) with a fresh set; returns plaintext once. */
  private regenerateRecoveryCodesInTx(userId: string): string[] {
    const nowIso = this.clock.nowIso();
    this.db.run("DELETE FROM totp_recovery_codes WHERE user_id = ?", userId);
    this.db.run("UPDATE local_credentials SET recovery_hash = NULL WHERE user_id = ?", userId);
    const codes: string[] = [];
    while (codes.length < RECOVERY_CODE_COUNT) {
      const code = generateRecoveryCode();
      if (codes.includes(code)) continue;
      this.db.run(
        "INSERT INTO totp_recovery_codes (id, user_id, code_hash, created_at) VALUES (?, ?, ?, ?)",
        crypto.randomUUID(),
        userId,
        recoveryCodeHash(userId, normalizeRecoveryCode(code)!),
        nowIso,
      );
      codes.push(code);
    }
    return codes;
  }

  /**
   * Zero-enumeration second factor resolution; only ever called after the password matched.
   * Accepts `totp_code`, `recovery_code` or the legacy single `code` field.
   */
  private async secondFactor(row: Credentials, body: Body): Promise<SecondFactor> {
    const totp = factorInput(body.totp_code);
    const recovery = factorInput(body.recovery_code);
    const legacy = factorInput(body.code);
    if (row.last_step === null) {
      if (totp || recovery || legacy) throw invalid();
      return { kind: "none" };
    }
    if (!totp && !recovery && !legacy) throw totpRequired();
    if (totp && recovery) throw new AuthError(400, "invalid_arguments");
    const recoveryCandidate = recovery ?? (!totp && legacy && !/^\d{6}$/.test(legacy) ? legacy : undefined);
    if (recoveryCandidate !== undefined) {
      if (
        TOKEN_PATTERN.test(recoveryCandidate) &&
        row.recovery_hash &&
        secretsMatchSync(hashTokenSync(recoveryCandidate), row.recovery_hash)
      ) {
        return { kind: "legacy_recovery" };
      }
      const normalized = normalizeRecoveryCode(recoveryCandidate);
      if (normalized) {
        const hash = recoveryCodeHash(row.user_id, normalized);
        if (this.db.get("SELECT 1 FROM totp_recovery_codes WHERE user_id = ? AND code_hash = ? AND used_at IS NULL", row.user_id, hash)) {
          return { kind: "recovery", hash };
        }
      }
      throw totpInvalid();
    }
    const step = await checkCode(this.env, row, totp ?? legacy, this.clock.nowMs(), totpInvalid);
    return { kind: "step", step };
  }

  /** Atomically consumes the verified factor (monotonic `last_step` or single recovery code). */
  private applyFactorInTx(row: Credentials, factor: SecondFactor): FactorOutcome {
    this.assertRevision(row);
    if (factor.kind === "legacy_recovery") {
      this.disableTotpInTx(row.user_id);
      return { recoveryCodeUsed: true, totpDisabledByRecovery: true };
    }
    if (factor.kind === "recovery") {
      const used = this.db.run(
        "UPDATE totp_recovery_codes SET used_at = ? WHERE user_id = ? AND code_hash = ? AND used_at IS NULL",
        this.clock.nowIso(),
        row.user_id,
        factor.hash,
      );
      if (used.changes !== 1) throw totpInvalid();
      return { recoveryCodeUsed: true, totpDisabledByRecovery: false };
    }
    if (factor.kind === "step") {
      this.db.run(
        "UPDATE local_credentials SET last_step = ?, revision = revision + 1 WHERE user_id = ?",
        factor.step,
        row.user_id,
      );
    }
    return { recoveryCodeUsed: false, totpDisabledByRecovery: false };
  }

  async login(
    body: Body,
    bootstrap: boolean,
    previous: string | undefined,
    meta: { userAgent?: string | undefined } = {},
  ): Promise<LoginResult> {
    const auth = new Identity(this.db, this.clock);
    const initialized = auth.initialized();
    if (bootstrap) {
      if (initialized) throw new AuthError(409, "bootstrap_closed");
      const code = bootstrapInviteCode(this.env);
      if (!code || code.trim().length < 32 || typeof body.invite_code !== "string" ||
          !secretsMatchSync(code, body.invite_code)) {
        throw new AuthError(403, "invalid_bootstrap_invite_code");
      }
    } else if (!initialized) {
      throw new AuthError(403, "bootstrap_required");
    }

    if (typeof body.username !== "string" || !/^[a-zA-Z0-9._-]{3,64}$/.test(body.username)) {
      throw new AuthError(400, "invalid_username");
    }
    const name = body.username.toLowerCase();
    const invite = bootstrap ? null : body.invite_code ?? null;
    if (invite !== null && (typeof invite !== "string" || !TOKEN_PATTERN.test(invite))) {
      throw new AuthError(400, "invalid_invite_code");
    }

    // 1. throttle -> 2. constant-time KDF (dummy salt for unknown users) -> 3. invalid_credentials
    this.throttle(name);

    const row = this.db.get<Credentials>("SELECT * FROM local_credentials WHERE username = ?", name);
    const salt = row?.salt ?? randomToken();
    const hash = await derive(body.password, salt);

    // 4. second factor strictly after the password matched (totp_required / totp_invalid)
    let factor: SecondFactor = { kind: "none" };
    if (row) {
      if (bootstrap) throw new AuthError(409, "bootstrap_closed");
      if (!secretsMatchSync(row.password_hash, hash)) throw invalid();
      factor = await this.secondFactor(row, body);
    } else if (!bootstrap && !invite) {
      throw invalid();
    }

    // 5. consume factor and issue the session in one BEGIN IMMEDIATE transaction
    let outcome: FactorOutcome = { recoveryCodeUsed: false, totpDisabledByRecovery: false };
    let userId = row?.user_id ?? "";
    const token = this.db.tx(() => {
      const issued = auth.completeLoginInTx({
        username: name,
        existingUserId: row?.user_id ?? null,
        salt,
        passwordHash: hash,
        bootstrap,
        inviteHash: invite ? hashTokenSync(invite) : null,
        previousToken: previous,
        deviceLabel: summarizeUserAgent(meta.userAgent),
        beforeSession: () => {
          if (!row) return;
          outcome = this.applyFactorInTx(row, factor);
        },
      });
      this.resetThrottleOnSuccessInTx(name);
      if (!userId) {
        userId = this.db.value<string>("SELECT user_id FROM local_credentials WHERE username = ?", "user_id", name) ?? "";
      }
      return issued;
    });
    return { token, userId, ...outcome };
  }

  /**
   * Native Apple direct login (`ldg_app_`). Same zero-enumeration order and throttle as Web login,
   * never accepts bootstrap / invite codes and never issues Cookies.
   */
  async mobileLogin(body: Body): Promise<MobileLoginResult> {
    if (Object.keys(body).some((key) => !MOBILE_LOGIN_KEYS.has(key))) {
      throw new AuthError(400, "invalid_arguments");
    }
    const auth = new Identity(this.db, this.clock);
    if (!auth.initialized()) throw new AuthError(403, "bootstrap_required");
    if (typeof body.username !== "string" || !/^[a-zA-Z0-9._-]{3,64}$/.test(body.username)) {
      throw new AuthError(400, "invalid_username");
    }
    const platform = parsePlatform(body.platform);
    const deviceLabel = parseDeviceLabel(body.device_label, platform);
    const name = body.username.toLowerCase();

    this.throttle(name);
    const row = this.db.get<Credentials>("SELECT * FROM local_credentials WHERE username = ?", name);
    const hash = await derive(body.password, row?.salt ?? randomToken());
    if (!row || !secretsMatchSync(row.password_hash, hash)) throw invalid();
    const factor = await this.secondFactor(row, body);

    return this.db.tx(() => {
      const outcome = this.applyFactorInTx(row, factor);
      const session = auth.issueMobileSessionInTx(row.user_id, { platform, deviceLabel });
      this.resetThrottleOnSuccessInTx(name);
      return { session, userId: row.user_id, ...outcome };
    });
  }

  /**
   * `POST /api/auth/reauth`: verifies the current password (shared throttle + constant-time KDF)
   * and opens the 10-minute window on the caller's own session.
   */
  async reauth(session: WebSession, body: Body): Promise<{ reauthExpiresAt: string }> {
    if (Object.keys(body).some((key) => key !== "password")) {
      throw new AuthError(400, "invalid_arguments");
    }
    const row = this.db.get<Credentials>("SELECT * FROM local_credentials WHERE user_id = ?", session.user.id);
    if (!row) throw invalid();
    this.throttle(row.username);
    const hash = await derive(body.password, row.salt);
    if (!secretsMatchSync(hash, row.password_hash)) throw invalid();
    const identity = new Identity(this.db, this.clock);
    return this.db.tx(() => {
      const expires = identity.markReauthenticatedInTx(session);
      this.resetThrottleOnSuccessInTx(row.username);
      return { reauthExpiresAt: expires };
    });
  }

  /**
   * Changes the local password (requiring current password + TOTP code if enabled),
   * increments `users.token_version` to revoke all existing Web sessions & OAuth tokens,
   * and issues a fresh Web session for the caller in one atomic transaction (L-06).
   */
  async changePassword(
    session: WebSession,
    body: Body,
  ): Promise<{ token: string; csrfToken: string }> {
    const allowedKeys = new Set(["current_password", "new_password", "code"]);
    if (Object.keys(body).some((k) => !allowedKeys.has(k))) {
      throw new AuthError(400, "invalid_arguments");
    }
    const id = session.user.id;
    const row = this.db.get<Credentials>("SELECT * FROM local_credentials WHERE user_id = ?", id);
    if (!row) throw invalid();

    this.throttle(row.username);

    const currentHash = await derive(body.current_password, row.salt);
    if (!secretsMatchSync(currentHash, row.password_hash)) {
      throw invalid();
    }

    let nextStep: number | null = null;
    if (row.last_step !== null) {
      nextStep = await checkCode(this.env, row, body.code, this.clock.nowMs());
    } else if (body.code !== undefined && body.code !== null && body.code !== "") {
      throw invalid();
    }

    const newSalt = randomToken();
    const newHash = await derive(body.new_password, newSalt);
    const identity = new Identity(this.db, this.clock);

    return this.db.tx(() => {
      assertLiveWebSession(this.db, this.clock, session.id, id, { failure: invalid() });
      this.assertRevision(row);

      if (nextStep !== null) {
        this.db.run(
          `UPDATE local_credentials
           SET salt = ?, password_hash = ?, last_step = ?, revision = revision + 1
           WHERE user_id = ?`,
          newSalt,
          newHash,
          nextStep,
          id,
        );
      } else {
        this.db.run(
          `UPDATE local_credentials
           SET salt = ?, password_hash = ?, revision = revision + 1
           WHERE user_id = ?`,
          newSalt,
          newHash,
          id,
        );
      }

      identity.revokeAllTokensInTx(id, "password_changed");
      const issued = identity.issueSessionInTx(id, undefined, session.deviceLabel ?? undefined);
      this.resetThrottleOnSuccessInTx(row.username);
      return issued;
    });
  }

  async configure(session: WebSession, action: string, body: Body): Promise<{ payload: Record<string, unknown>; token?: string }> {
    const id = session.user.id;
    const row = this.db.get<Credentials>("SELECT * FROM local_credentials WHERE user_id = ?", id);
    if (!row) throw invalid();

    this.throttle(row.username);
    if (action !== "confirm" && action !== "recovery-codes" &&
        !secretsMatchSync(await derive(body.password, row.salt), row.password_hash)) {
      throw invalid();
    }

    if (action === "recovery-codes") {
      if (row.last_step === null) throw new AuthError(409, "totp_not_enabled");
      const totp = factorInput(body.totp_code) ?? factorInput(body.code);
      const step = await checkCode(this.env, row, totp, this.clock.nowMs(), totpInvalid);
      const codes = this.db.tx(() => {
        assertLiveWebSession(this.db, this.clock, session.id, id, { failure: invalid() });
        this.assertRevision(row);
        this.db.run(
          "UPDATE local_credentials SET last_step = ?, revision = revision + 1 WHERE user_id = ?",
          step,
          id,
        );
        const generated = this.regenerateRecoveryCodesInTx(id);
        this.resetThrottleOnSuccessInTx(row.username);
        return generated;
      });
      return { payload: { recovery_codes: codes, remaining_recovery_codes: codes.length } };
    }

    if (action === "start" && row.last_step === null) {
      const seed = crypto.getRandomValues(new Uint8Array(20));
      const iv = crypto.getRandomValues(new Uint8Array(12));
      const cipher = await crypto.subtle.encrypt(
        { name: "AES-GCM", iv, additionalData: encoder.encode(id) },
        await encryptionKey(this.env),
        seed,
      );
      const recovery = randomToken();
      const packed = base64Url(new Uint8Array([...iv, ...new Uint8Array(cipher)]));
      const recoveryHash = hashTokenSync(recovery);

      this.db.tx(() => {
        assertLiveWebSession(this.db, this.clock, session.id, id, { failure: invalid() });
        this.assertRevision(row);
        this.db.run(
          `UPDATE local_credentials
           SET encrypted_seed = ?, recovery_hash = ?, pending_until = ?, pending_session = ?, revision = revision + 1
           WHERE user_id = ?`,
          packed,
          recoveryHash,
          this.clock.nowMs() + 600_000,
          session.id,
          id,
        );
        this.resetThrottleOnSuccessInTx(row.username);
      });
      return { payload: { uri: `otpauth://totp/Ledger:${row.username}?secret=${base32(seed)}&issuer=Ledger`, recovery } };
    }

    const now = this.clock.nowMs();

    // Disable accepts a TOTP code (`totp_code` / `code`) or a one-time recovery code (`recovery_code`,
    // multi-code table or legacy single `recovery_hash`), so a user who lost the authenticator can still
    // turn TOTP off after signing in with a recovery code. The factor is consumed atomically before disabling.
    if (action === "disable" && row.last_step !== null) {
      const factor = await this.secondFactor(row, body);
      const outcome = this.db.tx(() => {
        assertLiveWebSession(this.db, this.clock, session.id, id, { failure: invalid() });
        const consumed = this.applyFactorInTx(row, factor);
        this.disableTotpInTx(id);
        this.resetThrottleOnSuccessInTx(row.username);
        return consumed;
      });
      return { payload: { ok: true, ...(outcome.recoveryCodeUsed ? { recovery_code_used: true } : {}) } };
    }

    const step = await checkCode(this.env, row, factorInput(body.totp_code) ?? factorInput(body.code), now);

    if (action === "confirm" && row.last_step === null && row.pending_session === session.id &&
        row.pending_until && row.pending_until > now) {
      const identity = new Identity(this.db, this.clock);
      const token = this.db.tx(() => {
        assertLiveWebSession(this.db, this.clock, session.id, id, { failure: invalid() });
        this.assertRevision(row);
        this.db.run(
          `UPDATE local_credentials
           SET last_step = ?, pending_until = NULL, pending_session = NULL, revision = revision + 1
           WHERE user_id = ?`,
          step,
          id,
        );
        this.db.run(
          "UPDATE web_sessions SET revoked_at = ? WHERE user_id = ? AND revoked_at IS NULL",
          this.clock.nowIso(),
          id,
        );
        const recoveryCodes = this.regenerateRecoveryCodesInTx(id);
        // Keep the legacy single recovery code from `start` valid for older Web builds.
        this.db.run("UPDATE local_credentials SET recovery_hash = ? WHERE user_id = ?", row.recovery_hash, id);
        this.resetThrottleOnSuccessInTx(row.username);
        return { token: identity.issueSessionInTx(id, undefined, session.deviceLabel ?? undefined).token, recoveryCodes };
      });
      return {
        payload: { ok: true, recovery_codes: token.recoveryCodes, remaining_recovery_codes: token.recoveryCodes.length },
        token: token.token,
      };
    }

    throw invalid();
  }
}
