import { DEFAULT_SPACE_TIMEZONE, isValidCalendarDate, isValidIanaTimeZone } from "../platform/clock";
import type { ClockPort } from "../platform/clock";
import type { LedgerDb } from "../platform/sqlite";
import { seedDefaultCategoriesInTx } from "../ledger/default-categories";
import { hashTokenSync, randomToken } from "./crypto";
import { assertLiveWebSession, AuthError } from "./identity";
import type { WebSession } from "./identity";

export type SpaceRole = "owner" | "member";
type Input = Record<string, unknown>;

export interface Space {
  id: string;
  kind: "personal" | "household";
  name: string;
  timezone: string;
  base_currency: string;
  base_currency_locked: number;
  role: SpaceRole;
}

export interface UserSpaceSummary {
  space_id: string;
  name: string;
  kind: "personal" | "household";
  role: SpaceRole;
  base_currency: string;
  base_currency_locked: boolean;
  timezone: string;
  is_default: boolean;
}

const SPACE_MEMBERSHIP = `FROM spaces s JOIN space_members sm ON sm.space_id = s.id
  WHERE s.id = ? AND sm.user_id = ? AND s.status = 'active'
    AND (? IS NULL OR sm.role = ?) AND (? IS NULL OR s.kind = ?)`;

export function assertSpaceWrite(
  db: LedgerDb,
  spaceId: string,
  userId: string,
  role: SpaceRole | null = null,
  kind: Space["kind"] | null = null,
  failure = new AuthError(409, "space_access_changed"),
): void {
  const row = db.get(`SELECT 1 ${SPACE_MEMBERSHIP}`, spaceId, userId, role, role, kind, kind);
  if (!row) throw failure;
}

export function listActiveSpacesForUser(
  db: LedgerDb,
  userId: string,
): { defaultSpaceId: string | null; spaces: UserSpaceSummary[] } {
  const results = db.all<Space & { default_space_id: string | null }>(
    `SELECT s.id, s.kind, s.name, s.timezone, s.base_currency,
            s.base_currency_locked, sm.role, u.default_space_id
     FROM space_members sm
     JOIN spaces s ON s.id = sm.space_id
     JOIN users u ON u.id = sm.user_id
     WHERE sm.user_id = ? AND s.status = 'active'
     ORDER BY s.kind DESC, s.created_at, s.id`,
    userId,
  );

  const rawDefault = results[0]?.default_space_id ?? null;
  const activeDefault = results.some((row) => row.id === rawDefault) ? rawDefault : null;
  const spaces: UserSpaceSummary[] = results.map((row) => ({
    space_id: row.id,
    name: row.name,
    kind: row.kind,
    role: row.role,
    base_currency: row.base_currency,
    base_currency_locked: row.base_currency_locked === 1,
    timezone: row.timezone,
    is_default: row.id === activeDefault,
  }));

  return { defaultSpaceId: activeDefault, spaces };
}

export function setDefaultSpaceForUser(
  db: LedgerDb,
  clock: ClockPort,
  userId: string,
  spaceId: string,
  assertCredential: () => void,
): UserSpaceSummary {
  const access = db.get(`SELECT 1 ${SPACE_MEMBERSHIP}`, spaceId, userId, null, null, null, null);
  if (!access) throw new AuthError(403, "space_access_required");

  return db.tx(() => {
    assertCredential();
    assertSpaceWrite(db, spaceId, userId);
    const nowIso = clock.nowIso();
    db.run("UPDATE users SET default_space_id = ?, updated_at = ? WHERE id = ?", spaceId, nowIso, userId);
    const row = db.get<Space>(
      `SELECT s.id, s.kind, s.name, s.timezone, s.base_currency,
              s.base_currency_locked, sm.role
       FROM spaces s
       JOIN space_members sm ON sm.space_id = s.id
       WHERE s.id = ? AND sm.user_id = ? AND s.status = 'active'`,
      spaceId,
      userId,
    );
    if (!row) throw new AuthError(409, "space_access_changed");
    return {
      space_id: row.id,
      name: row.name,
      kind: row.kind,
      role: row.role,
      base_currency: row.base_currency,
      base_currency_locked: row.base_currency_locked === 1,
      timezone: row.timezone,
      is_default: true,
    };
  });
}

function spaceSettings(input: Input, create = false) {
  const name = input.name ?? (create ? "" : null);
  const timezone = input.timezone ?? (create ? DEFAULT_SPACE_TIMEZONE : null);
  const currency = input.base_currency ?? (create ? "CNY" : null);
  if (name !== null && (typeof name !== "string" || !name.trim() || name.trim().length > 120)) {
    throw new AuthError(400, "invalid_space_name");
  }
  if (timezone !== null && (typeof timezone !== "string" || !isValidIanaTimeZone(timezone))) {
    throw new AuthError(400, "invalid_timezone");
  }
  if (currency !== null && (typeof currency !== "string" || !/^[A-Z]{3}$/.test(currency))) {
    throw new AuthError(400, "invalid_base_currency");
  }
  if (name === null && timezone === null && currency === null) {
    throw new AuthError(400, "missing_space_settings");
  }
  return { name: name?.trim() ?? null, timezone, currency };
}

function expiration(input: unknown, now: string): string {
  if (
    typeof input !== "string" ||
    !/^\d{4}-\d\d-\d\dT\d\d:\d\d:\d\d\.\d{3}Z$/.test(input) ||
    !isValidCalendarDate(input.slice(0, 10)) ||
    !Number.isFinite(Date.parse(input)) ||
    new Date(input).toISOString() !== input ||
    input <= now
  ) {
    throw new AuthError(400, "invalid_invite_expiration");
  }
  return input;
}

export class Spaces {
  constructor(
    private readonly db: LedgerDb,
    private readonly clock: ClockPort,
    private readonly session: WebSession,
  ) {}

  private get userId(): string {
    return this.session.user.id;
  }

  list(): Space[] {
    return this.db.all<Space>(
      `SELECT s.id, s.kind, s.name, s.timezone, s.base_currency,
              s.base_currency_locked, sm.role
       FROM space_members sm JOIN spaces s ON s.id = sm.space_id
       WHERE sm.user_id = ? AND s.status = 'active'
       ORDER BY s.kind DESC, s.created_at, s.id`,
      this.userId,
    );
  }

  setDefault(id: string): void {
    this.requireSpace(id, null, null);
    this.db.tx(() => {
      assertLiveWebSession(this.db, this.clock, this.session.id, this.userId, {
        failure: new AuthError(409, "space_access_changed"),
      });
      assertSpaceWrite(this.db, id, this.userId);
      this.db.run(
        "UPDATE users SET default_space_id = ?, updated_at = ? WHERE id = ?",
        id,
        this.clock.nowIso(),
        this.userId,
      );
    });
  }

  createHousehold(input: Input): string {
    const { name, timezone, currency } = spaceSettings(input, true);
    const id = crypto.randomUUID();
    const now = this.clock.nowIso();
    this.db.tx(() => {
      assertLiveWebSession(this.db, this.clock, this.session.id, this.userId);
      this.db.run(
        `INSERT INTO spaces (
           id, kind, name, timezone, base_currency, created_by_user_id, created_at, updated_at
         ) VALUES (?, 'household', ?, ?, ?, ?, ?, ?)`,
        id,
        name!,
        timezone!,
        currency!,
        this.userId,
        now,
        now,
      );
      this.db.run(
        "INSERT INTO space_members (space_id, user_id, role, joined_at) VALUES (?, ?, 'owner', ?)",
        id,
        this.userId,
        now,
      );
      seedDefaultCategoriesInTx(this.db, id, now);
    });
    return id;
  }

  updateSettings(id: string, input: Input): void {
    const { name, timezone, currency } = spaceSettings(input);
    this.requireSpace(id, "owner", null);
    const failure = new AuthError(409, "space_changed_or_currency_locked");
    this.db.tx(() => {
      assertLiveWebSession(this.db, this.clock, this.session.id, this.userId, { failure });
      assertSpaceWrite(this.db, id, this.userId, "owner", null, failure);
      const ok = this.db.get(
        `SELECT 1 FROM spaces
         WHERE id = ? AND (? IS NULL OR base_currency_locked = 0 OR base_currency = ?)`,
        id,
        currency,
        currency,
      );
      if (!ok) throw failure;
      this.db.run(
        `UPDATE spaces
         SET name = coalesce(?, name), timezone = coalesce(?, timezone),
             base_currency = coalesce(?, base_currency), updated_at = ?
         WHERE id = ?`,
        name,
        timezone,
        currency,
        this.clock.nowIso(),
        id,
      );
    });
  }

  members(id: string) {
    const results = this.db.all(
      `SELECT m.user_id, m.role, m.joined_at, u.display_name
       FROM space_members m JOIN users u ON u.id = m.user_id
       WHERE m.space_id = ?
         AND EXISTS (SELECT 1 ${SPACE_MEMBERSHIP})
       ORDER BY m.role DESC, m.joined_at, m.user_id`,
      id,
      id,
      this.userId,
      null,
      null,
      "household",
      "household",
    );
    if (!results.length) throw new AuthError(403, "space_access_required");
    return results;
  }

  editMember(id: string, userId: string, role: SpaceRole | null, selfExit: boolean): void {
    const callerRole = selfExit ? null : "owner";
    this.requireSpace(id, callerRole, "household");
    const failure = new AuthError(409, "space_changed_or_last_owner");
    this.db.tx(() => {
      assertLiveWebSession(this.db, this.clock, this.session.id, this.userId, { failure });
      assertSpaceWrite(this.db, id, this.userId, callerRole, "household", failure);
      const preservesOwner = this.db.get(
        `SELECT 1 FROM space_members target
         WHERE target.space_id = ? AND target.user_id = ? AND (
           ? = 'owner' OR target.role = 'member' OR EXISTS (
             SELECT 1 FROM space_members other
             WHERE other.space_id = target.space_id
               AND other.user_id != target.user_id AND other.role = 'owner'
           )
         )`,
        id,
        userId,
        role,
      );
      if (!preservesOwner) throw failure;

      if (role !== null) {
        this.db.run(
          "UPDATE space_members SET role = ? WHERE space_id = ? AND user_id = ?",
          role,
          id,
          userId,
        );
      } else {
        this.db.run(
          `UPDATE users SET default_space_id = (
             SELECT id FROM spaces WHERE kind = 'personal' AND created_by_user_id = users.id
           ), updated_at = ?
           WHERE id = ? AND default_space_id = ?`,
          this.clock.nowIso(),
          userId,
          id,
        );
        this.db.run(
          "DELETE FROM space_members WHERE space_id = ? AND user_id = ?",
          id,
          userId,
        );
      }
    });
  }

  listInvites(spaceId: string | null) {
    if (spaceId !== null) this.requireSpace(spaceId, "owner", "household");
    if (spaceId === null) {
      return this.db.all(
        `SELECT i.id, i.space_id, i.role, i.max_uses, i.used_count,
                i.expires_at, i.revoked_at, i.created_at
         FROM invite_codes i
         WHERE i.space_id IS NULL
           AND EXISTS (SELECT 1 FROM users WHERE id = ? AND is_admin = 1)
         ORDER BY i.created_at DESC, i.id`,
        this.userId,
      );
    }
    return this.db.all(
      `SELECT i.id, i.space_id, i.role, i.max_uses, i.used_count,
              i.expires_at, i.revoked_at, i.created_at
       FROM invite_codes i
       WHERE i.space_id = ?
         AND EXISTS (SELECT 1 ${SPACE_MEMBERSHIP})
       ORDER BY i.created_at DESC, i.id`,
      spaceId,
      spaceId,
      this.userId,
      "owner",
      "owner",
      "household",
      "household",
    );
  }

  issueInvite(spaceId: string | null, input: Input) {
    const role = input.role ?? "member";
    const maxUses = input.max_uses ?? 1;
    if (role !== "member" && (role !== "owner" || spaceId === null)) {
      throw new AuthError(400, "invalid_space_role");
    }
    if (typeof maxUses !== "number" || !Number.isSafeInteger(maxUses) || maxUses < 1) {
      throw new AuthError(400, "invalid_max_uses");
    }
    const id = crypto.randomUUID();
    const code = randomToken();
    const hash = hashTokenSync(code);
    const now = this.clock.nowIso();
    const expiresAt = expiration(input.expires_at, now);

    this.writeInvite(spaceId, () => {
      this.db.run(
        `INSERT INTO invite_codes (
           id, code_hash, space_id, role, max_uses, expires_at, created_by_user_id, created_at
         ) VALUES (?, ?, ?, ?, ?, ?, ?, ?)`,
        id,
        hash,
        spaceId,
        role,
        maxUses,
        expiresAt,
        this.userId,
        now,
      );
    });
    return { id, code, expires_at: expiresAt };
  }

  revokeInvite(spaceId: string | null, id: string): void {
    this.writeInvite(spaceId, () => {
      const exists = this.db.get(
        "SELECT 1 FROM invite_codes WHERE id = ? AND space_id IS ?",
        id,
        spaceId,
      );
      if (!exists) throw new AuthError(409, "invite_or_access_changed");
      this.db.run(
        "UPDATE invite_codes SET revoked_at = coalesce(revoked_at, ?) WHERE id = ? AND space_id IS ?",
        this.clock.nowIso(),
        id,
        spaceId,
      );
    });
  }

  private writeInvite(spaceId: string | null, work: () => void): void {
    const failure = new AuthError(409, "invite_or_access_changed");
    if (spaceId !== null) this.requireSpace(spaceId, "owner", "household");
    this.db.tx(() => {
      assertLiveWebSession(this.db, this.clock, this.session.id, this.userId, {
        adminOnly: spaceId === null,
        failure,
      });
      if (spaceId !== null) {
        assertSpaceWrite(this.db, spaceId, this.userId, "owner", "household", failure);
      }
      work();
    });
  }

  private requireSpace(id: string, role: SpaceRole | null, kind: Space["kind"] | null): void {
    const result = this.db.get(`SELECT 1 ${SPACE_MEMBERSHIP}`, id, this.userId, role, role, kind, kind);
    if (!result) throw new AuthError(403, "space_access_required");
  }
}
