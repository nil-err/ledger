import type { Hono } from "hono";
import { readReconciliationDay } from "../ledger/monthly";
import { isValidCalendarDate, type ClockPort } from "../platform/clock";
import { hashTokenSync, randomToken } from "./crypto";
import { audited, requireRecentReauth, sessionActor } from "./audit";
import { AuthError, LIVE_WEB_SESSION } from "./identity";
import { input, verifyRequestOrigin, type WebEnv } from "./routes";

const base = "/api/spaces/:spaceId/reconciliation";

export function registerDayRead(app: Hono<WebEnv>, clock: ClockPort) {
  app.get(`${base}/day/:date`, (c) => {
    c.header("Referrer-Policy", "no-referrer");
    if (c.env.RECONCILIATION_DAY_ENABLED !== "true") return c.body(null, 404);
    verifyRequestOrigin(c);
    const { spaceId, date } = c.req.param();
    if (c.req.method !== "GET") return c.body(null, 405);
    if (!isValidCalendarDate(date) || new URL(c.req.url).search) return c.body(null, 400);
    const token = /^Bearer +([^ ]+)$/i.exec(c.req.header("Authorization") ?? "")?.[1];
    if (!token || !/^ldg_day_[A-Za-z0-9_-]{43}$/.test(token) || c.req.header("Cookie")) {
      return c.body(null, 401);
    }
    const result = readReconciliationDay(c.env.DB, spaceId, date, hashTokenSync(token), clock.nowIso());
    return result ? c.json(result) : c.body(null, 401);
  });
  app.use("*", async (c, next) => {
    if (/^Bearer\s+ldg_day_/i.test(c.req.header("Authorization") ?? "")) return c.body(null, 403);
    await next();
  });
}

export function registerDayGrants(app: Hono<WebEnv>, clock: ClockPort) {
  const grants = `${base}/grants` as const;
  app.get(grants, (c) => {
    const session = c.get("session");
    const spaceId = c.req.param("spaceId");
    const now = clock.nowIso();
    const member = c.env.DB.get(
      `SELECT 1 FROM space_members m
       JOIN spaces s ON s.id = m.space_id AND s.status = 'active'
       WHERE m.space_id = ? AND m.user_id = ?
         AND EXISTS (SELECT 1 ${LIVE_WEB_SESSION} AND ws.id = ? AND u.id = m.user_id)`,
      spaceId,
      session.user.id,
      now,
      session.id,
    );
    if (!member) return c.body(null, 403);
    const rows = c.env.DB.all<{
      id: string;
      created_at: string;
      expires_at: string;
      revoked_at: string | null;
      token_prefix: string | null;
    }>(
      `SELECT id, created_at, expires_at, revoked_at, token_prefix
       FROM reconciliation_day_grants
       WHERE space_id = ? AND user_id = ?
       ORDER BY created_at DESC, id DESC`,
      spaceId,
      session.user.id,
    );
    return c.json({
      enabled: c.env.RECONCILIATION_DAY_ENABLED === "true",
      // Legacy rows created before 0006 have no stored prefix and display as `ldg_day_***`.
      grants: rows.map((row) => ({ ...row, token_prefix: row.token_prefix ?? "ldg_day_***" })),
    });
  });
  app.post(grants, async (c) => {
    if (c.env.RECONCILIATION_DAY_ENABLED !== "true") return c.body(null, 404);
    const userAgent = c.req.header("User-Agent") ?? null;
    requireRecentReauth(c.env.DB, clock, c.get("session"), "token_create", { userAgent, targetType: "day_grant" });
    const body = await input(c);
    const days = body.expires_in_days;
    if (
      Object.keys(body).length !== 1 ||
      typeof days !== "number" ||
      !Number.isInteger(days) ||
      days < 1 ||
      days > 30 ||
      new URL(c.req.url).search
    ) {
      throw new AuthError(400, "invalid_day_grant");
    }
    const session = c.get("session");
    const id = crypto.randomUUID();
    const token = "ldg_day_" + randomToken();
    const tokenPrefix = token.slice(0, 16);
    const now = clock.nowIso();
    const expires_at = new Date(Date.parse(now) + days * 86_400_000).toISOString();
    const insert = () =>
      c.env.DB.run(
        `INSERT INTO reconciliation_day_grants
           (id, token_hash, space_id, user_id, created_at, expires_at, token_prefix)
         SELECT ?, ?, m.space_id, m.user_id, ?, ?, ?
         FROM space_members m
         JOIN spaces s ON s.id = m.space_id AND s.status = 'active'
         WHERE m.space_id = ? AND m.user_id = ?
           AND EXISTS (SELECT 1 ${LIVE_WEB_SESSION} AND ws.id = ? AND u.id = m.user_id)`,
        id,
        hashTokenSync(token),
        now,
        expires_at,
        tokenPrefix,
        c.req.param("spaceId"),
        session.user.id,
        now,
        session.id,
      ).changes;
    const result = await audited(
      c.env.DB,
      clock,
      { ...sessionActor(session), event: "token_create", targetType: "day_grant", targetId: id, userAgent },
      () => {
        if (!insert()) throw new AuthError(403, "space_access_required");
        return true;
      },
    ).catch((error: unknown) => {
      if (error instanceof AuthError && error.code === "space_access_required") return false;
      throw error;
    });
    if (!result) return c.body(null, 403);
    return c.json({ id, token, token_prefix: tokenPrefix, expires_at }, 201);
  });
  app.delete(`${grants}/:id`, async (c) => {
    const session = c.get("session");
    const userAgent = c.req.header("User-Agent") ?? null;
    requireRecentReauth(c.env.DB, clock, session, "token_revoke", { userAgent, targetType: "day_grant", targetId: c.req.param("id") });
    const now = clock.nowIso();
    const revoke = () =>
      c.env.DB.run(
        `UPDATE reconciliation_day_grants
         SET revoked_at = coalesce(revoked_at, ?)
         WHERE id = ? AND space_id = ? AND user_id = ?
           AND EXISTS (SELECT 1 ${LIVE_WEB_SESSION} AND ws.id = ? AND u.id = ?)`,
        now,
        c.req.param("id"),
        c.req.param("spaceId"),
        session.user.id,
        now,
        session.id,
        session.user.id,
      );
    const result = await audited(
      c.env.DB,
      clock,
      { ...sessionActor(session), event: "token_revoke", targetType: "day_grant", targetId: c.req.param("id"), userAgent },
      revoke,
    );
    return c.body(null, result.changes ? 204 : 404);
  });
}
