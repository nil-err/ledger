import type { Hono } from "hono";
import { readReconciliationDay } from "../ledger/monthly";
import { isValidCalendarDate, type ClockPort } from "../platform/clock";
import { hashToken, randomToken } from "./crypto";
import { AuthError, LIVE_WEB_SESSION } from "./identity";
import { input, verifyRequestOrigin, type WebEnv } from "./routes";

const base = "/api/spaces/:spaceId/reconciliation";

// Register the single Bearer route before the Web-only /api/spaces/* guard.
// It always terminates the request, including when disabled.
export function registerDayRead(app: Hono<WebEnv>, clock: ClockPort) {
  app.get(`${base}/day/:date`, async (c) => {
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
    const result = await readReconciliationDay(c.env.DB, spaceId, date, await hashToken(token), clock.nowIso());
    return result ? c.json(result) : c.body(null, 401);
  });
  app.use("*", async (c, next) => {
    if (/^Bearer\s+ldg_day_/i.test(c.req.header("Authorization") ?? "")) return c.body(null, 403);
    await next();
  });
}

// Both actions inherit same-origin, live session and CSRF checks. Keep revocation
// available when reads and issuance are switched off.
export function registerDayGrants(app: Hono<WebEnv>, clock: ClockPort) {
  const grants = `${base}/grants` as const;
  app.post(grants, async (c) => {
    if (c.env.RECONCILIATION_DAY_ENABLED !== "true") return c.body(null, 404);
    const body = await input(c);
    const days = body.expires_in_days;
    if (Object.keys(body).length !== 1 || typeof days !== "number" ||
        !Number.isInteger(days) || days < 1 || days > 30 || new URL(c.req.url).search) {
      throw new AuthError(400, "invalid_day_grant");
    }
    const session = c.get("session");
    const id = crypto.randomUUID();
    const token = "ldg_day_" + randomToken();
    const now = clock.nowIso();
    const expires_at = new Date(Date.parse(now) + days * 86_400_000).toISOString();
    const result = await c.env.DB.prepare(`INSERT INTO reconciliation_day_grants
      (id,token_hash,space_id,user_id,created_at,expires_at)
      SELECT ?,?,m.space_id,m.user_id,?,? FROM space_members m
      JOIN spaces s ON s.id=m.space_id AND s.status='active'
      WHERE m.space_id=? AND m.user_id=? AND EXISTS
        (SELECT 1 ${LIVE_WEB_SESSION} AND ws.id=? AND u.id=m.user_id)`)
      .bind(id, await hashToken(token), now, expires_at, c.req.param("spaceId"), session.user.id, now, session.id).run();
    if (!result.meta.changes) return c.body(null, 403);
    return c.json({ id, token, expires_at }, 201);
  });
  app.delete(`${grants}/:id`, async (c) => {
    const session = c.get("session");
    const now = clock.nowIso();
    const result = await c.env.DB.prepare(`UPDATE reconciliation_day_grants
      SET revoked_at=coalesce(revoked_at,?) WHERE id=? AND space_id=? AND user_id=?
      AND EXISTS (SELECT 1 ${LIVE_WEB_SESSION} AND ws.id=? AND u.id=?)`)
      .bind(now, c.req.param("id"), c.req.param("spaceId"), session.user.id, now, session.id, session.user.id).run();
    return c.body(null, result.meta.changes ? 204 : 404);
  });
}
