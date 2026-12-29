import type { ClockPort } from "../platform/clock";
import type { LedgerDb } from "../platform/sqlite";
import { assertRecentReauth, AuthError, type WebSession } from "./identity";

export type AuditActorKind = "web" | "mobile" | "pat" | "mcp_oauth" | "anonymous";
export type AuditOutcome = "ok" | "denied" | "invalid" | "locked" | "error";

/**
 * One persisted security event. Privacy red line: never pass passwords, TOTP codes, recovery codes,
 * Cookies, Bearer tokens or their hashes into any field.
 */
export interface SecurityEvent {
  actorKind: AuditActorKind;
  actorId?: string | null | undefined;
  sessionId?: string | null | undefined;
  event: string;
  targetType?: string | null | undefined;
  targetId?: string | null | undefined;
  outcome: AuditOutcome;
  errorCode?: string | null | undefined;
  userAgent?: string | null | undefined;
}

export function truncateUtf8(value: string, maxBytes: number): string {
  const bytes = Buffer.from(value, "utf8");
  if (bytes.byteLength <= maxBytes) return value;
  let end = maxBytes;
  // Step back to a UTF-8 character boundary (continuation bytes are 10xxxxxx).
  while (end > 0 && (bytes[end]! & 0xc0) === 0x80) end -= 1;
  return bytes.subarray(0, end).toString("utf8");
}

/** Best-effort append-only write; an audit failure never breaks the user request. */
export function recordSecurityEvent(db: LedgerDb, clock: ClockPort, event: SecurityEvent): void {
  try {
    db.run(
      `INSERT INTO security_audit_logs (
         id, occurred_at, actor_kind, actor_id, session_id, event, target_type, target_id,
         outcome, error_code, user_agent
       ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
      crypto.randomUUID(),
      clock.nowIso(),
      event.actorKind,
      event.actorId ?? null,
      event.sessionId ?? null,
      event.event.slice(0, 64),
      event.targetType ?? null,
      event.targetId ? event.targetId.slice(0, 128) : null,
      event.outcome,
      event.errorCode ? event.errorCode.slice(0, 64) : null,
      event.userAgent ? truncateUtf8(event.userAgent, 256) : null,
    );
  } catch (error) {
    console.error(
      JSON.stringify({
        level: "error",
        event: "security_audit_write_failed",
        audit_event: event.event,
        message: error instanceof Error ? error.message : String(error),
      }),
    );
  }
}

export function outcomeOf(error: unknown): { outcome: AuditOutcome; errorCode: string } {
  if (error instanceof AuthError) {
    if (error.status === 429) return { outcome: "locked", errorCode: error.code };
    if (error.status === 403) return { outcome: "denied", errorCode: error.code };
    if (error.status < 500) return { outcome: "invalid", errorCode: error.code };
    return { outcome: "error", errorCode: error.code };
  }
  return { outcome: "error", errorCode: "internal_error" };
}

export function sessionActor(session: WebSession): Pick<SecurityEvent, "actorKind" | "actorId" | "sessionId"> {
  return { actorKind: session.kind, actorId: session.user.id, sessionId: session.id };
}

type EventBase = Omit<SecurityEvent, "outcome" | "errorCode">;

/** Runs `operation` and persists `ok` or the mapped failure outcome, re-throwing errors unchanged. */
export async function audited<T>(
  db: LedgerDb,
  clock: ClockPort,
  base: EventBase,
  operation: () => T | Promise<T>,
  target?: (result: T) => Pick<SecurityEvent, "actorId" | "sessionId" | "targetType" | "targetId">,
): Promise<T> {
  try {
    const result = await operation();
    recordSecurityEvent(db, clock, { ...base, ...(target ? target(result) : {}), outcome: "ok" });
    return result;
  } catch (error) {
    recordSecurityEvent(db, clock, { ...base, ...outcomeOf(error) });
    throw error;
  }
}

/** 10-minute Reauth gate that also persists the `denied` attempt. */
export function requireRecentReauth(
  db: LedgerDb,
  clock: ClockPort,
  session: WebSession,
  event: string,
  context: { userAgent?: string | null | undefined; targetType?: string | null; targetId?: string | null } = {},
): void {
  try {
    assertRecentReauth(db, clock, session);
  } catch (error) {
    recordSecurityEvent(db, clock, { ...sessionActor(session), event, ...context, ...outcomeOf(error) });
    throw error;
  }
}
