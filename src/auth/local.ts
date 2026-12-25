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
import { assertLiveWebSession, AuthError, Identity, type WebSession } from "./identity";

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
const encoder = new TextEncoder();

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

async function checkCode(env: LedgerEnv, row: Credentials, code: unknown, now: number) {
  if (typeof code !== "string" || !/^\d{6}$/.test(code) || !row.encrypted_seed) throw invalid();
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
      if (row.last_step !== null && row.last_step >= step) throw invalid();
      return step;
    }
  }
  throw invalid();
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
    this.db.run("UPDATE web_sessions SET revoked_at = ? WHERE user_id = ?", this.clock.nowIso(), userId);
  }

  async login(body: Body, bootstrap: boolean, previous: string | undefined): Promise<string> {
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

    this.throttle(name);

    const row = this.db.get<Credentials>("SELECT * FROM local_credentials WHERE username = ?", name);
    const salt = row?.salt ?? randomToken();
    const hash = await derive(body.password, salt);

    let totpMode: { kind: "none" } | { kind: "disable" } | { kind: "step"; step: number } = { kind: "none" };
    if (row) {
      if (bootstrap) throw new AuthError(409, "bootstrap_closed");
      if (!secretsMatchSync(row.password_hash, hash)) throw invalid();
      if (row.last_step !== null) {
        if (typeof body.code === "string" && TOKEN_PATTERN.test(body.code) && row.recovery_hash &&
            secretsMatchSync(hashTokenSync(body.code), row.recovery_hash)) {
          totpMode = { kind: "disable" };
        } else {
          const step = await checkCode(this.env, row, body.code, this.clock.nowMs());
          totpMode = { kind: "step", step };
        }
      } else if (body.code) {
        throw invalid();
      }
    } else if (!bootstrap && !invite) {
      throw invalid();
    }

    return this.db.tx(() => {
      const token = auth.completeLoginInTx({
        username: name,
        existingUserId: row?.user_id ?? null,
        salt,
        passwordHash: hash,
        bootstrap,
        inviteHash: invite ? hashTokenSync(invite) : null,
        previousToken: previous,
        beforeSession: () => {
          if (!row) return;
          this.assertRevision(row);
          if (totpMode.kind === "disable") {
            this.disableTotpInTx(row.user_id);
          } else if (totpMode.kind === "step") {
            this.db.run(
              "UPDATE local_credentials SET last_step = ?, revision = revision + 1 WHERE user_id = ?",
              totpMode.step,
              row.user_id,
            );
          }
        },
      });
      this.resetThrottleOnSuccessInTx(name);
      return token;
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
      const issued = identity.issueSessionInTx(id);
      this.resetThrottleOnSuccessInTx(row.username);
      return issued;
    });
  }

  async configure(session: WebSession, action: string, body: Body): Promise<{ payload: Record<string, unknown>; token?: string }> {
    const id = session.user.id;
    const row = this.db.get<Credentials>("SELECT * FROM local_credentials WHERE user_id = ?", id);
    if (!row) throw invalid();

    this.throttle(row.username);
    if (action !== "confirm" && !secretsMatchSync(await derive(body.password, row.salt), row.password_hash)) {
      throw invalid();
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
    const step = await checkCode(this.env, row, body.code, now);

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
        this.db.run("UPDATE web_sessions SET revoked_at = ? WHERE user_id = ?", this.clock.nowIso(), id);
        this.resetThrottleOnSuccessInTx(row.username);
        return identity.issueSessionInTx(id).token;
      });
      return { payload: { ok: true }, token };
    }

    if (action === "disable" && row.last_step !== null) {
      this.db.tx(() => {
        assertLiveWebSession(this.db, this.clock, session.id, id, { failure: invalid() });
        this.assertRevision(row);
        this.disableTotpInTx(id);
        this.resetThrottleOnSuccessInTx(row.username);
      });
      return { payload: { ok: true } };
    }

    throw invalid();
  }
}
