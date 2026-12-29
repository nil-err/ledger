// Non-sensitive operational state for the bridge. Everything here is a counter,
// a timestamp or a fixed reason code. Mail subjects, amounts, bodies, senders,
// message IDs and tokens must never be passed in; the public API only accepts
// fixed vocabularies and the opaque delivery event ID (never exposed in output).

export const alertThresholds = {
  /** Oldest failed delivery still waiting for a successful replay. */
  backlogSeconds: 30 * 60,
  /** Alert when consecutive deliveries failed with 401/403 reaches this many. */
  authFailures: 3,
  /** Alert when consecutive failed deliveries is strictly greater than this. */
  deliveryFailures: 3,
};
export type Thresholds = typeof alertThresholds;
export type AlertCode = "backlog_stale" | "auth_failures" | "delivery_failures";
export type Outcome = "created" | "duplicate";

// A failed delivery is dropped from the backlog after this long. LetterRoost stops retrying eventually,
// so an abandoned event must not alarm forever. The drop is counted in `pending_abandoned`.
const pendingTtlMs = 24 * 3600 * 1000;
const pendingCap = 1000;

export type Status = ReturnType<ReturnType<typeof createMonitor>["snapshot"]>;

type Options = {
  now?: () => number;
  thresholds?: Partial<Thresholds>;
  /** Called once when an alert starts firing or clears. Defaults to a one-line JSON log. */
  onAlert?: (code: AlertCode, state: "firing" | "cleared") => void;
};

export function evaluateAlerts(
  s: { oldest_pending_age_seconds: number | null; consecutive_auth_failures: number; consecutive_delivery_failures: number },
  t: Thresholds = alertThresholds,
): AlertCode[] {
  const alerts: AlertCode[] = [];
  if (s.oldest_pending_age_seconds !== null && s.oldest_pending_age_seconds > t.backlogSeconds) alerts.push("backlog_stale");
  if (s.consecutive_auth_failures >= t.authFailures) alerts.push("auth_failures");
  if (s.consecutive_delivery_failures > t.deliveryFailures) alerts.push("delivery_failures");
  return alerts;
}

export function createMonitor(options: Options = {}) {
  const now = options.now ?? Date.now;
  const thresholds: Thresholds = { ...alertThresholds, ...options.thresholds };
  const onAlert = options.onAlert ?? ((alert: AlertCode, state: string) =>
    console.error(JSON.stringify({ stage: "monitor", category: "alert", alert, state })));
  const startedAt = now();
  const iso = (ms: number | null) => ms === null ? null : new Date(ms).toISOString();

  let lastSuccess: number | null = null, lastWebhook: number | null = null, lastSignatureFailure: number | null = null;
  let signatureFailures = 0, duplicateSkips = 0, draftsCreated = 0, downstreamErrors = 0, abandoned = 0, dropped = 0;
  let consecutiveAuth = 0, consecutiveDelivery = 0, succeeded = 0, failed = 0;
  let lastAuthStage: string | null = null;
  const filtered: Record<string, number> = {};
  const errorsByStage: Record<string, number> = {};
  const pending = new Map<string, number>();
  let firing = new Set<AlertCode>();

  function prune() {
    for (const [id, since] of pending) {
      if (now() - since <= pendingTtlMs) break; // insertion order is age order
      pending.delete(id);
      abandoned++;
    }
  }

  function oldestPendingSeconds() {
    prune();
    const first = pending.values().next();
    return first.done ? null : Math.max(0, Math.floor((now() - first.value) / 1000));
  }

  function refresh() {
    const current = new Set(evaluateAlerts({
      oldest_pending_age_seconds: oldestPendingSeconds(), consecutive_auth_failures: consecutiveAuth,
      consecutive_delivery_failures: consecutiveDelivery,
    }, thresholds));
    for (const code of current) if (!firing.has(code)) onAlert(code, "firing");
    for (const code of firing) if (!current.has(code)) onAlert(code, "cleared");
    firing = current;
    return [...current];
  }

  return {
    /** A request passed signature verification. Quiet mailboxes never reach this, so silence is not an alert. */
    received() { lastWebhook = now(); },
    signatureFailed() { signatureFailures++; lastSignatureFailure = now(); },
    filtered(reason: string) { filtered[reason] = (filtered[reason] ?? 0) + 1; },
    staged(outcome: Outcome) { if (outcome === "created") draftsCreated++; else duplicateSkips++; },
    /** One original or summary failed. `upstream_status` is only used to remember which stage saw 401/403. */
    unitFailed(stage: string, upstreamStatus?: number) {
      downstreamErrors++;
      errorsByStage[stage] = (errorsByStage[stage] ?? 0) + 1;
      if (upstreamStatus === 401 || upstreamStatus === 403) lastAuthStage = stage;
    },
    /** One routed delivery ended. `auth` means at least one unit hit 401/403 from LetterRoost or Ledger. */
    finished(eventId: string, ok: boolean, auth = false) {
      if (ok) {
        succeeded++;
        lastSuccess = now();
        consecutiveDelivery = 0;
        consecutiveAuth = 0;
        pending.delete(eventId);
      } else {
        failed++;
        consecutiveDelivery++;
        if (auth) consecutiveAuth++;
        if (!pending.has(eventId)) {
          if (pending.size >= pendingCap) dropped++;
          else pending.set(eventId, now());
        }
      }
      refresh();
    },
    snapshot() {
      const alerts = refresh();
      return {
        schema: "bridge-status/v1" as const,
        bridge: "ledger-letterroost",
        kind: "webhook" as const,
        generated_at: iso(now()),
        started_at: iso(startedAt),
        status: alerts.length ? "alert" as const : "ok" as const,
        alerts,
        last_success_at: iso(lastSuccess),
        last_webhook_at: iso(lastWebhook),
        last_signature_failure_at: iso(lastSignatureFailure),
        oldest_pending_age_seconds: oldestPendingSeconds(),
        pending_count: pending.size,
        pending_abandoned: abandoned,
        pending_dropped: dropped,
        signature_failures: signatureFailures,
        consecutive_auth_failures: consecutiveAuth,
        consecutive_delivery_failures: consecutiveDelivery,
        last_auth_failure_stage: lastAuthStage,
        filtered_counts: { ...filtered },
        duplicate_skips: duplicateSkips,
        downstream_errors: downstreamErrors,
        downstream_errors_by_stage: { ...errorsByStage },
        drafts_created: draftsCreated,
        deliveries: { succeeded, failed },
        thresholds: { ...thresholds },
      };
    },
  };
}
export type Monitor = ReturnType<typeof createMonitor>;
