import { DEFAULT_SPACE_TIMEZONE, isValidCalendarDate, isValidIanaTimeZone } from "../platform/clock";
import type { ClockPort } from "../platform/clock";
import { batchGuardStatement } from "../platform/d1";
import { buildDefaultCategorySeedStatements, hasCategoriesTable } from "../ledger/default-categories";
import { hashToken, randomToken } from "./crypto";
import { AuthError, guardedBatch, LIVE_WEB_SESSION } from "./identity";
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

export function spaceWriteGuard(db: D1Database, spaceId: string, userId: string,
  role: SpaceRole | null = null, kind: Space["kind"] | null = null): D1PreparedStatement {
  return batchGuardStatement(db, `EXISTS (SELECT 1 ${SPACE_MEMBERSHIP})`,
    [spaceId, userId, role, role, kind, kind]);
}

export async function listActiveSpacesForUser(
  db: D1Database,
  userId: string,
): Promise<{ defaultSpaceId: string | null; spaces: UserSpaceSummary[] }> {
  const { results } = await db
    .prepare(
      `SELECT s.id, s.kind, s.name, s.timezone, s.base_currency,
              s.base_currency_locked, sm.role, u.default_space_id
       FROM space_members sm
       JOIN spaces s ON s.id = sm.space_id
       JOIN users u ON u.id = sm.user_id
       WHERE sm.user_id = ? AND s.status = 'active'
       ORDER BY s.kind DESC, s.created_at, s.id`,
    )
    .bind(userId)
    .all<Space & { default_space_id: string | null }>();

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

export async function setDefaultSpaceForUser(
  db: D1Database,
  clock: ClockPort,
  userId: string,
  spaceId: string,
  credentialGuard: D1PreparedStatement,
): Promise<UserSpaceSummary> {
  const access = await db
    .prepare("SELECT 1 " + SPACE_MEMBERSHIP)
    .bind(spaceId, userId, null, null, null, null)
    .first();
  if (access === null) throw new AuthError(403, "space_access_required");

  const nowIso = clock.nowIso();
  const batchResults = await guardedBatch(
    db,
    [
      credentialGuard,
      spaceWriteGuard(db, spaceId, userId),
      db
        .prepare("UPDATE users SET default_space_id = ?, updated_at = ? WHERE id = ?")
        .bind(spaceId, nowIso, userId),
      db
        .prepare(
          `SELECT s.id, s.kind, s.name, s.timezone, s.base_currency,
                  s.base_currency_locked, sm.role
           FROM spaces s
           JOIN space_members sm ON sm.space_id = s.id
           WHERE s.id = ? AND sm.user_id = ? AND s.status = 'active'`,
        )
        .bind(spaceId, userId),
    ],
    new AuthError(409, "space_access_changed"),
  );

  const row = batchResults[3]?.results[0] as Space | undefined;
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
  if (name === null && timezone === null && currency === null) throw new AuthError(400, "missing_space_settings");
  return { name: name?.trim() ?? null, timezone, currency };
}

function expiration(input: unknown, now: string): string {
  if (typeof input !== "string" || !/^\d{4}-\d\d-\d\dT\d\d:\d\d:\d\d\.\d{3}Z$/.test(input)
      || !isValidCalendarDate(input.slice(0, 10)) || !Number.isFinite(Date.parse(input))
      || new Date(input).toISOString() !== input || input <= now) {
    throw new AuthError(400, "invalid_invite_expiration");
  }
  return input;
}

export class Spaces {
  constructor(private readonly db: D1Database, private readonly clock: ClockPort, private readonly session: WebSession) {}

  private get userId(): string { return this.session.user.id; }

  async list(): Promise<Space[]> {
    const result = await this.db.prepare(`SELECT s.id, s.kind, s.name, s.timezone, s.base_currency,
        s.base_currency_locked, sm.role
      FROM space_members sm JOIN spaces s ON s.id = sm.space_id
      WHERE sm.user_id = ? AND s.status = 'active' ORDER BY s.kind DESC, s.created_at, s.id`).bind(this.userId).all<Space>();
    return result.results;
  }

  async setDefault(id: string) {
    await this.writeSpace(id, null, null, [
      this.db.prepare("UPDATE users SET default_space_id = ?, updated_at = ? WHERE id = ?")
        .bind(id, this.clock.nowIso(), this.userId),
    ]);
  }

  async createHousehold(input: Input): Promise<string> {
    const { name, timezone, currency } = spaceSettings(input, true);
    const id = crypto.randomUUID();
    const now = this.clock.nowIso();
    const seedCategories = await hasCategoriesTable(this.db);
    await guardedBatch(this.db, [
      this.sessionGuard(),
      this.db.prepare(`INSERT INTO spaces (
        id, kind, name, timezone, base_currency, created_by_user_id, created_at, updated_at
      ) VALUES (?, 'household', ?, ?, ?, ?, ?, ?)`).bind(id, name, timezone, currency, this.userId, now, now),
      this.db.prepare(`INSERT INTO space_members (space_id, user_id, role, joined_at) VALUES (?, ?, 'owner', ?)`)
        .bind(id, this.userId, now),
      ...(seedCategories ? await buildDefaultCategorySeedStatements(this.db, id, now) : []),
    ], new AuthError(401, "session_required"));
    return id;
  }

  async updateSettings(id: string, input: Input) {
    const { name, timezone, currency } = spaceSettings(input);
    await this.writeSpace(id, "owner", null, [
      batchGuardStatement(this.db, `EXISTS (SELECT 1 FROM spaces
        WHERE id = ? AND (? IS NULL OR base_currency_locked = 0 OR base_currency = ?))`, [id, currency, currency]),
      this.db.prepare(`UPDATE spaces SET name = coalesce(?, name), timezone = coalesce(?, timezone),
        base_currency = coalesce(?, base_currency), updated_at = ? WHERE id = ?`)
        .bind(name, timezone, currency, this.clock.nowIso(), id),
    ], new AuthError(409, "space_changed_or_currency_locked"));
  }

  async members(id: string) {
    // Check caller and read members in one query so concurrent removal cannot disclose membership data.
    const { results } = await this.db.prepare(`SELECT m.user_id, m.role, m.joined_at, u.display_name
      FROM space_members m JOIN users u ON u.id = m.user_id WHERE m.space_id = ?
        AND EXISTS (SELECT 1 ${SPACE_MEMBERSHIP})
      ORDER BY m.role DESC, m.joined_at, m.user_id`).bind(id, id, this.userId, null, null, "household", "household").all();
    if (!results.length) throw new AuthError(403, "space_access_required");
    return results;
  }

  async editMember(id: string, userId: string, role: SpaceRole | null, selfExit: boolean) {
    const preservesOwner = batchGuardStatement(this.db, `EXISTS (SELECT 1 FROM space_members target
      WHERE target.space_id = ? AND target.user_id = ? AND (
        ? = 'owner' OR target.role = 'member' OR EXISTS (
          SELECT 1 FROM space_members other WHERE other.space_id = target.space_id
            AND other.user_id != target.user_id AND other.role = 'owner'
        )))`, [id, userId, role]);
    const changes = role !== null
      ? [this.db.prepare("UPDATE space_members SET role = ? WHERE space_id = ? AND user_id = ?").bind(role, id, userId)]
      : [
          this.db.prepare(`UPDATE users SET default_space_id = (
            SELECT id FROM spaces WHERE kind = 'personal' AND created_by_user_id = users.id
          ), updated_at = ? WHERE id = ? AND default_space_id = ?`).bind(this.clock.nowIso(), userId, id),
          this.db.prepare("DELETE FROM space_members WHERE space_id = ? AND user_id = ?").bind(id, userId),
        ];
    await this.writeSpace(id, selfExit ? null : "owner", "household", [preservesOwner, ...changes],
      new AuthError(409, "space_changed_or_last_owner"));
  }

  async listInvites(spaceId: string | null) {
    if (spaceId !== null) await this.requireSpace(spaceId, "owner", "household");
    const { results } = await this.db.prepare(`SELECT i.id, i.space_id, i.role, i.max_uses, i.used_count,
      i.expires_at, i.revoked_at, i.created_at FROM invite_codes i WHERE i.space_id IS ?
        AND (${spaceId === null
          ? "EXISTS (SELECT 1 FROM users WHERE id = ? AND is_admin = 1)"
          : `EXISTS (SELECT 1 ${SPACE_MEMBERSHIP})`})
      ORDER BY i.created_at DESC, i.id`).bind(...(spaceId === null
        ? [null, this.userId]
        : [spaceId, spaceId, this.userId, "owner", "owner", "household", "household"])).all();
    return results;
  }

  async issueInvite(spaceId: string | null, input: Input) {
    const role = input.role ?? "member";
    const maxUses = input.max_uses ?? 1;
    if (role !== "member" && (role !== "owner" || spaceId === null)) throw new AuthError(400, "invalid_space_role");
    if (typeof maxUses !== "number" || !Number.isSafeInteger(maxUses) || maxUses < 1) {
      throw new AuthError(400, "invalid_max_uses");
    }
    const id = crypto.randomUUID();
    const code = randomToken();
    const hash = await hashToken(code);
    const now = this.clock.nowIso();
    const expiresAt = expiration(input.expires_at, now);
    await this.writeInvite(spaceId, [
      this.db.prepare(`INSERT INTO invite_codes (
        id, code_hash, space_id, role, max_uses, expires_at, created_by_user_id, created_at
      ) VALUES (?, ?, ?, ?, ?, ?, ?, ?)`).bind(id, hash, spaceId, role, maxUses, expiresAt, this.userId, now),
    ]);
    return { id, code, expires_at: expiresAt };
  }

  async revokeInvite(spaceId: string | null, id: string) {
    await this.writeInvite(spaceId, [
      batchGuardStatement(this.db, "EXISTS (SELECT 1 FROM invite_codes WHERE id = ? AND space_id IS ?)", [id, spaceId]),
      this.db.prepare("UPDATE invite_codes SET revoked_at = coalesce(revoked_at, ?) WHERE id = ? AND space_id IS ?")
        .bind(this.clock.nowIso(), id, spaceId),
    ]);
  }

  private async writeInvite(spaceId: string | null, statements: D1PreparedStatement[]) {
    const failure = new AuthError(409, "invite_or_access_changed");
    if (spaceId !== null) {
      await this.writeSpace(spaceId, "owner", "household", statements, failure);
      return;
    }
    await guardedBatch(this.db, [
      this.sessionGuard(true),
      ...statements,
    ], failure);
  }

  private async requireSpace(id: string, role: SpaceRole | null, kind: Space["kind"] | null) {
    const result = await this.db.prepare("SELECT 1 " + SPACE_MEMBERSHIP)
      .bind(id, this.userId, role, role, kind, kind).first();
    if (result === null) throw new AuthError(403, "space_access_required");
  }

  private async writeSpace(id: string, role: SpaceRole | null, kind: Space["kind"] | null,
    statements: D1PreparedStatement[], failure = new AuthError(409, "space_access_changed")) {
    await this.requireSpace(id, role, kind);
    await guardedBatch(this.db, [
      this.sessionGuard(),
      spaceWriteGuard(this.db, id, this.userId, role, kind),
      ...statements,
    ], failure);
  }

  private sessionGuard(admin = false) {
    return batchGuardStatement(this.db, `EXISTS (SELECT 1 ${LIVE_WEB_SESSION}
      AND ws.id = ? AND u.id = ? ${admin ? "AND u.is_admin = 1" : ""})`,
      [this.clock.nowIso(), this.session.id, this.userId]);
  }
}
