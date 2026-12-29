export type SessionKind = "web" | "mobile";
export type SessionPlatform = "web" | "ios" | "macos";

export interface SessionSummary {
  id: string;
  session_kind: SessionKind;
  platform: SessionPlatform | null;
  device_label: string | null;
  created_at: string;
  last_seen_at: string | null;
  expires_at: string;
  absolute_expires_at: string | null;
  is_current: boolean;
}

export interface ReauthResponse {
  reauthed: true;
  reauth_expires_at: string;
  reauth_window_seconds: number;
}

export interface WebLoginResponse {
  ok: true;
  recovery_code_used?: boolean;
  remaining_recovery_codes?: number;
  totp_disabled_by_recovery?: boolean;
}

export interface DayGrantItem {
  id: string;
  created_at: string;
  expires_at: string;
  revoked_at: string | null;
  token_prefix: string;
}

export type LoginStep = "password" | "totp";
export type SecondFactorMode = "totp" | "recovery";

export interface LoginFlowState {
  step: LoginStep;
  mode: SecondFactorMode;
}

export const REAUTH_CANCELLED_CODE = "reauth_cancelled";
export const LOW_RECOVERY_CODES_THRESHOLD = 2;

export function extractErrorCode(payload: unknown): string {
  if (!payload || typeof payload !== "object") return "";
  const record = payload as Record<string, unknown>;
  if (typeof record.code === "string" && record.code) return record.code;
  if (typeof record.error === "string" && record.error) return record.error;
  return "";
}

export function extractErrorDetails(payload: unknown): Record<string, unknown> | undefined {
  if (!payload || typeof payload !== "object") return undefined;
  const details = (payload as Record<string, unknown>).details;
  if (details && typeof details === "object" && !Array.isArray(details)) {
    return details as Record<string, unknown>;
  }
  return undefined;
}

export function isReauthRequiredResponse(status: number, payload: unknown): boolean {
  return status === 403 && extractErrorCode(payload) === "reauth_required";
}

export function extractRetryAfterSeconds(
  headers: Pick<Headers, "get"> | null | undefined,
  payload: unknown,
  fallbackSeconds = 60,
  nowMs = Date.now(),
): number {
  const details = extractErrorDetails(payload);
  const fromDetails = details?.retry_after_seconds;
  if (typeof fromDetails === "number" && Number.isFinite(fromDetails) && fromDetails > 0) {
    return Math.max(1, Math.ceil(fromDetails));
  }
  const headerVal = headers?.get("Retry-After")?.trim();
  if (headerVal) {
    if (/^\d+$/.test(headerVal)) {
      const parsed = Number(headerVal);
      if (Number.isFinite(parsed) && parsed > 0) return parsed;
    } else {
      const targetMs = Date.parse(headerVal);
      if (Number.isFinite(targetMs)) {
        const diff = Math.ceil((targetMs - nowMs) / 1000);
        if (diff > 0) return diff;
      }
    }
  }
  return Math.max(1, Math.ceil(fallbackSeconds));
}

export function formatCountdownMmSs(remainingMs: number): string {
  const totalSeconds = Math.max(0, Math.ceil(remainingMs / 1000));
  const mins = Math.floor(totalSeconds / 60);
  const secs = totalSeconds % 60;
  return `${String(mins).padStart(2, "0")}:${String(secs).padStart(2, "0")}`;
}

export function getReauthRemaining(
  expiresAt: string | null,
  nowMs = Date.now(),
): { active: boolean; remainingMs: number; countdown: string } {
  if (!expiresAt) return { active: false, remainingMs: 0, countdown: "00:00" };
  const targetMs = Date.parse(expiresAt);
  if (!Number.isFinite(targetMs) || targetMs <= nowMs) {
    return { active: false, remainingMs: 0, countdown: "00:00" };
  }
  const remainingMs = targetMs - nowMs;
  return { active: true, remainingMs, countdown: formatCountdownMmSs(remainingMs) };
}

export class ReauthStateStore {
  private expiresAt: string | null = null;
  private readonly listeners = new Set<(expiresAt: string | null) => void>();

  get(): string | null {
    return this.expiresAt;
  }

  set(next: string | null): void {
    this.expiresAt = next;
    for (const listener of this.listeners) {
      listener(next);
    }
  }

  subscribe(listener: (expiresAt: string | null) => void): () => void {
    this.listeners.add(listener);
    return () => {
      this.listeners.delete(listener);
    };
  }
}

/**
 * Coordinates single-flight Reauth prompting and strictly single-replay execution when any
 * protected API responds with `403 reauth_required`.
 */
export class ReauthCoordinator {
  private pendingReauth: Promise<string> | null = null;

  constructor(private readonly promptReauth: () => Promise<string>) {}

  async run<T>(
    path: string,
    execute: () => Promise<T>,
    isReauthError: (error: unknown) => boolean,
  ): Promise<T> {
    try {
      return await execute();
    } catch (error) {
      if (path === "/api/auth/reauth" || !isReauthError(error)) {
        throw error;
      }
      await this.ensureReauth();
      // Replay the original request at most once to prevent infinite loops.
      return execute();
    }
  }

  requestReauth(): Promise<string> {
    return this.ensureReauth();
  }

  private ensureReauth(): Promise<string> {
    if (!this.pendingReauth) {
      this.pendingReauth = this.promptReauth().finally(() => {
        this.pendingReauth = null;
      });
    }
    return this.pendingReauth;
  }
}

export function createInitialLoginFlowState(): LoginFlowState {
  return { step: "password", mode: "totp" };
}

export function buildLoginPayload(params: {
  username: string;
  password: string;
  inviteCode: string | null;
  state: LoginFlowState;
  factorValue: string;
}): Record<string, unknown> {
  const payload: Record<string, unknown> = {
    username: params.username,
    password: params.password,
    invite_code: params.inviteCode || null,
  };
  if (params.state.step === "totp") {
    const trimmed = params.factorValue.trim();
    if (params.state.mode === "recovery") {
      payload.recovery_code = trimmed;
    } else {
      payload.totp_code = trimmed;
    }
  }
  return payload;
}

export function nextLoginStateOnError(
  current: LoginFlowState,
  status: number,
  code: string,
): { state: LoginFlowState; clearFactor: boolean; focusFactor: boolean; message?: string } {
  if (status === 401 && code === "totp_required") {
    return {
      state: { step: "totp", mode: current.mode },
      clearFactor: false,
      focusFactor: true,
      message: "该账号已开启两步验证，请输入 6 位动态验证码或切换一次性恢复码。",
    };
  }
  if (status === 401 && code === "totp_invalid") {
    return {
      state: { step: "totp", mode: current.mode },
      clearFactor: true,
      focusFactor: true,
      message:
        current.mode === "recovery"
          ? "一次性恢复码无效或已使用，请核对后重试。"
          : "动态验证码无效或已过期，请等待下一组后重试。",
    };
  }
  return { state: current, clearFactor: false, focusFactor: false };
}

export function formatRecoveryLoginNotice(response: WebLoginResponse | undefined): string | undefined {
  if (!response?.recovery_code_used) return undefined;
  if (response.totp_disabled_by_recovery) {
    return "已使用旧版一次性恢复码登录，两步验证已关闭，请立即重新绑定验证器。";
  }
  const remaining = typeof response.remaining_recovery_codes === "number" ? response.remaining_recovery_codes : 0;
  if (remaining <= LOW_RECOVERY_CODES_THRESHOLD) {
    return `已使用一次性恢复码登录，当前仅剩 ${remaining} 组恢复码，建议立即前往安全中心重新生成。`;
  }
  return `已使用一次性恢复码登录，当前剩余 ${remaining} 组恢复码（两步验证保持开启）。`;
}

export function resolveSessionPlatform(session: Pick<SessionSummary, "platform" | "session_kind">): SessionPlatform {
  if (session.platform === "ios" || session.platform === "macos" || session.platform === "web") {
    return session.platform;
  }
  return session.session_kind === "mobile" ? "ios" : "web";
}

export function platformDisplayLabel(platform: SessionPlatform): string {
  if (platform === "ios") return "iOS";
  if (platform === "macos") return "macOS";
  return "Web";
}

export function resolveDeviceLabel(session: Pick<SessionSummary, "device_label" | "platform" | "session_kind">): string {
  const label = session.device_label?.trim();
  if (label) return label;
  const platform = resolveSessionPlatform(session);
  if (platform === "ios") return "iOS App";
  if (platform === "macos") return "macOS App";
  return "Web 浏览器";
}

export function sortSessions(sessions: readonly SessionSummary[]): SessionSummary[] {
  return [...sessions].sort((a, b) => {
    const aTime = Date.parse(a.last_seen_at ?? a.created_at) || 0;
    const bTime = Date.parse(b.last_seen_at ?? b.created_at) || 0;
    if (aTime !== bTime) return bTime - aTime;
    if (a.is_current !== b.is_current) return a.is_current ? -1 : 1;
    return b.id.localeCompare(a.id);
  });
}

export function isLegacyDayGrantPrefix(prefix: string): boolean {
  return prefix.endsWith("***");
}

export function formatTokenPrefixDisplay(prefix: string): string {
  if (!prefix) return "ldg_***";
  return prefix.endsWith("***") ? prefix : `${prefix}…`;
}

export function extractSecretFromOtpAuthUri(uri: string): string | null {
  try {
    const parsed = new URL(uri);
    const secret = parsed.searchParams.get("secret")?.trim();
    return secret || null;
  } catch {
    return null;
  }
}

export function createRecoveryModalController(deps: {
  isConfirmed: () => boolean;
  onUnconfirmedCancel: () => void;
  closeAndRemove: () => void;
  onDone?: () => Promise<void> | void;
  onError: (error: unknown) => void;
}) {
  let closed = false;
  const finish = (): boolean => {
    if (closed || !deps.isConfirmed()) return false;
    closed = true;
    deps.closeAndRemove();
    if (deps.onDone) {
      void Promise.resolve(deps.onDone()).catch(deps.onError);
    }
    return true;
  };
  return {
    handleCancel(event: { preventDefault(): void }): boolean {
      event.preventDefault();
      if (!deps.isConfirmed()) {
        deps.onUnconfirmedCancel();
        return false;
      }
      return finish();
    },
    handleDone(): boolean {
      return finish();
    },
  };
}
