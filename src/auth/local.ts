import { pbkdf2 } from "node:crypto";
import type { LedgerEnv } from "../env";
import type { ClockPort } from "../platform/clock";
import { batchGuardStatement } from "../platform/d1";
import { base64Url, decodeBase64Url, hashToken, randomToken, secretsMatch, TOKEN_PATTERN } from "./crypto";
import { AuthError, guardedBatch, Identity, LIVE_WEB_SESSION, type WebSession } from "./identity";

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
    pbkdf2(password, salt, 600_000, 32, "sha256", (err, bytes) => err ? reject(err) : resolve(base64Url(bytes)));
  });
}

function base32(seed: Uint8Array) {
  let bits = "";
  for (const byte of seed) bits += byte.toString(2).padStart(8, "0");
  return bits.replace(/.{5}/g, chunk => "ABCDEFGHIJKLMNOPQRSTUVWXYZ234567"[parseInt(chunk, 2)]!);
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
  const seed = await crypto.subtle.decrypt({
    name: "AES-GCM", iv: packed.slice(0, 12), additionalData: encoder.encode(row.user_id),
  }, await encryptionKey(env), packed.slice(12));
  const key = await crypto.subtle.importKey("raw", seed, { name: "HMAC", hash: "SHA-1" }, false, ["sign"]);
  const counter = new DataView(new ArrayBuffer(8));
  const current = Math.floor(now / 30000);
  for (const step of [current, current - 1, current + 1]) {
    counter.setBigUint64(0, BigInt(step));
    const mac = new DataView(await crypto.subtle.sign("HMAC", key, counter.buffer));
    const value = (mac.getUint32(mac.getUint8(19) & 15) & 0x7fffffff) % 1000000;
    if (await secretsMatch(String(value).padStart(6, "0"), code)) {
      if (row.last_step !== null && row.last_step >= step) throw invalid();
      return step;
    }
  }
  throw invalid();
}

export class LocalAuth {
  private db: D1Database;
  constructor(private env: LedgerEnv, private clock: ClockPort) { this.db = env.DB; }

  // Reserve attempts before the expensive KDF. Never trust proxy-supplied IPs.
  private async throttle(name: string) {
    const now = this.clock.nowMs();
    await this.db.prepare("DELETE FROM login_limits WHERE expires <= ?").bind(now).run();
    for (const [bucket, max] of [["*", 60], [await hashToken(name), 10]] as const) {
      const result = await this.db.prepare(`INSERT INTO login_limits VALUES (?, ?, 1)
        ON CONFLICT(bucket) DO UPDATE SET attempts=attempts+1 WHERE attempts < ? RETURNING attempts`)
        .bind(bucket, now + 60000, max).first();
      if (!result) throw new AuthError(429, "try_later");
    }
  }

  private guard(row: Credentials) {
    return batchGuardStatement(this.db, "EXISTS (SELECT 1 FROM local_credentials WHERE user_id=? AND revision=?)",
      [row.user_id, row.revision]);
  }

  private disable(id: string) {
    return [
      this.db.prepare(`UPDATE local_credentials SET encrypted_seed=NULL, recovery_hash=NULL,
        last_step=NULL, revision=revision+1 WHERE user_id=?`).bind(id),
      this.db.prepare("UPDATE web_sessions SET revoked_at=? WHERE user_id=?").bind(this.clock.nowIso(), id),
    ];
  }

  async login(body: Body, bootstrap: boolean, previous: string | undefined) {
    const auth = new Identity(this.db, this.clock);
    const initialized = await auth.initialized();
    if (bootstrap) {
      if (initialized) throw new AuthError(409, "bootstrap_closed");
      const code = bootstrapInviteCode(this.env);
      if (!code || code.trim().length < 32 || typeof body.invite_code !== "string" ||
          !await secretsMatch(code, body.invite_code)) throw new AuthError(403, "invalid_bootstrap_invite_code");
    } else if (!initialized) throw new AuthError(403, "bootstrap_required");
    if (typeof body.username !== "string" || !/^[a-zA-Z0-9._-]{3,64}$/.test(body.username)) {
      throw new AuthError(400, "invalid_username");
    }
    const name = body.username.toLowerCase();
    const invite = bootstrap ? null : body.invite_code ?? null;
    if (invite !== null && (typeof invite !== "string" || !TOKEN_PATTERN.test(invite))) {
      throw new AuthError(400, "invalid_invite_code");
    }
    await this.throttle(name);
    const row = await this.db.prepare("SELECT * FROM local_credentials WHERE username=?").bind(name).first<Credentials>();
    const salt = row?.salt ?? randomToken();
    const hash = await derive(body.password, salt);
    const checks: D1PreparedStatement[] = [];
    if (row) {
      if (bootstrap) throw new AuthError(409, "bootstrap_closed");
      if (!await secretsMatch(row.password_hash, hash)) throw invalid();
      checks.push(this.guard(row));
      if (row.last_step !== null) {
        if (typeof body.code === "string" && TOKEN_PATTERN.test(body.code) && row.recovery_hash &&
            await secretsMatch(await hashToken(body.code), row.recovery_hash)) {
          checks.push(...this.disable(row.user_id));
        } else {
          const step = await checkCode(this.env, row, body.code, this.clock.nowMs());
          checks.push(this.db.prepare("UPDATE local_credentials SET last_step=?, revision=revision+1 WHERE user_id=?")
            .bind(step, row.user_id));
        }
      } else if (body.code) throw invalid();
    } else if (!bootstrap && !invite) throw invalid();
    return auth.completeLogin(name, row?.user_id ?? null, salt, hash, bootstrap,
      invite ? await hashToken(invite) : null, previous, checks);
  }

  async configure(session: WebSession, action: string, body: Body) {
    const id = session.user.id;
    const row = await this.db.prepare("SELECT * FROM local_credentials WHERE user_id=?").bind(id).first<Credentials>();
    if (!row) throw invalid();
    await this.throttle(row.username);
    if (action !== "confirm" && !await secretsMatch(await derive(body.password, row.salt), row.password_hash)) throw invalid();
    const checks = [this.guard(row), batchGuardStatement(this.db,
      `EXISTS (SELECT 1 ${LIVE_WEB_SESSION} AND ws.id=?)`, [this.clock.nowIso(), session.id])];
    if (action === "start" && row.last_step === null) {
      const seed = crypto.getRandomValues(new Uint8Array(20));
      const iv = crypto.getRandomValues(new Uint8Array(12));
      const cipher = await crypto.subtle.encrypt({ name: "AES-GCM", iv, additionalData: encoder.encode(id) },
        await encryptionKey(this.env), seed);
      const recovery = randomToken();
      checks.push(this.db.prepare(`UPDATE local_credentials SET encrypted_seed=?, recovery_hash=?,
        pending_until=?, pending_session=?, revision=revision+1 WHERE user_id=?`)
        .bind(base64Url(new Uint8Array([...iv, ...new Uint8Array(cipher)])), await hashToken(recovery),
          this.clock.nowMs() + 600000, session.id, id));
      await guardedBatch(this.db, checks, invalid());
      return { payload: { uri: `otpauth://totp/Ledger:${row.username}?secret=${base32(seed)}&issuer=Ledger`, recovery } };
    }
    const now = this.clock.nowMs();
    const step = await checkCode(this.env, row, body.code, now);
    let token: string | undefined;
    if (action === "confirm" && row.last_step === null && row.pending_session === session.id &&
        row.pending_until && row.pending_until > now) {
      checks.push(this.db.prepare(`UPDATE local_credentials SET last_step=?, pending_until=NULL,
        pending_session=NULL, revision=revision+1 WHERE user_id=?`).bind(step, id),
        this.db.prepare("UPDATE web_sessions SET revoked_at=? WHERE user_id=?")
          .bind(this.clock.nowIso(), id));
      token = await new Identity(this.db, this.clock).appendSession(checks, id);
    } else if (action === "disable" && row.last_step !== null) {
      checks.push(...this.disable(id));
    } else throw invalid();
    await guardedBatch(this.db, checks, invalid());
    return { payload: { ok: true }, token };
  }
}
