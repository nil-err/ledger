import { createHmac } from "node:crypto";
import { describe, expect, it } from "vitest";
import {
  buildLoginPayload,
  createInitialLoginFlowState,
  createRecoveryModalController,
  extractErrorCode,
  extractRetryAfterSeconds,
  extractSecretFromOtpAuthUri,
  formatCountdownMmSs,
  formatRecoveryLoginNotice,
  formatTokenPrefixDisplay,
  getReauthRemaining,
  isLegacyDayGrantPrefix,
  isReauthRequiredResponse,
  nextLoginStateOnError,
  platformDisplayLabel,
  REAUTH_CANCELLED_CODE,
  ReauthCoordinator,
  ReauthStateStore,
  resolveDeviceLabel,
  resolveSessionPlatform,
  sortSessions,
  type SessionSummary,
} from "../web/security-logic";
import { createTestSeam } from "./helpers/seam";

function generateTotp(secretBase32: string, nowMs: number, stepDelta = 0): string {
  const alphabet = "ABCDEFGHIJKLMNOPQRSTUVWXYZ234567";
  let bits = "";
  for (const ch of secretBase32) {
    const idx = alphabet.indexOf(ch);
    if (idx < 0) throw new Error(`invalid base32 char: ${ch}`);
    bits += idx.toString(2).padStart(5, "0");
  }
  const bytes: number[] = [];
  for (let i = 0; i + 8 <= bits.length; i += 8) {
    bytes.push(parseInt(bits.slice(i, i + 8), 2));
  }
  const counter = Buffer.alloc(8);
  counter.writeBigUInt64BE(BigInt(Math.floor(nowMs / 30_000) + stepDelta));
  const mac = createHmac("sha1", Buffer.from(bytes)).update(counter).digest();
  const offset = mac[19]! & 0x0f;
  const code = (mac.readUInt32BE(offset) & 0x7fffffff) % 1_000_000;
  return String(code).padStart(6, "0");
}

describe("web/security — 403 reauth_required interceptor & single-replay state machine", () => {
  it("recognizes 403 reauth_required via either code or error field", () => {
    expect(isReauthRequiredResponse(403, { code: "reauth_required" })).toBe(true);
    expect(isReauthRequiredResponse(403, { error: "reauth_required" })).toBe(true);
    expect(isReauthRequiredResponse(403, { error: "reauth_required", code: "reauth_required" })).toBe(true);
    expect(isReauthRequiredResponse(401, { code: "reauth_required" })).toBe(false);
    expect(isReauthRequiredResponse(403, { code: "credential_not_allowed" })).toBe(false);
    expect(extractErrorCode({ code: "totp_required", error: "legacy" })).toBe("totp_required");
    expect(extractErrorCode({ error: "try_later" })).toBe("try_later");
    expect(extractErrorCode(null)).toBe("");
  });

  it("prompts reauth once, updates state, and replays the original request exactly once", async () => {
    const store = new ReauthStateStore();
    const observed: Array<string | null> = [];
    store.subscribe((val) => observed.push(val));

    let promptCalls = 0;
    const coordinator = new ReauthCoordinator(async () => {
      promptCalls += 1;
      const expiresAt = "2026-12-30T04:10:00.000Z";
      store.set(expiresAt);
      return expiresAt;
    });

    let attempts = 0;
    const result = await coordinator.run(
      "/api/tokens",
      async () => {
        attempts += 1;
        if (attempts === 1) throw { status: 403, code: "reauth_required" };
        return { id: "tok_1", ok: true };
      },
      (err) => typeof err === "object" && err !== null && (err as { code?: string }).code === "reauth_required",
    );

    expect(result).toEqual({ id: "tok_1", ok: true });
    expect(promptCalls).toBe(1);
    expect(attempts).toBe(2);
    expect(store.get()).toBe("2026-12-30T04:10:00.000Z");
    expect(observed).toEqual(["2026-12-30T04:10:00.000Z"]);
  });

  it("prevents infinite replay when the replayed request still returns 403 reauth_required", async () => {
    let promptCalls = 0;
    const coordinator = new ReauthCoordinator(async () => {
      promptCalls += 1;
      return "2026-12-30T04:10:00.000Z";
    });

    let attempts = 0;
    await expect(
      coordinator.run(
        "/api/tokens",
        async () => {
          attempts += 1;
          throw { status: 403, code: "reauth_required" };
        },
        (err) => typeof err === "object" && err !== null && (err as { code?: string }).code === "reauth_required",
      ),
    ).rejects.toEqual({ status: 403, code: "reauth_required" });

    expect(promptCalls).toBe(1);
    expect(attempts).toBe(2);
  });

  it("rejects cleanly without replaying when the user cancels the reauth modal", async () => {
    const coordinator = new ReauthCoordinator(async () => {
      throw Object.assign(new Error("已取消密码复验。"), { status: 403, code: REAUTH_CANCELLED_CODE });
    });

    let attempts = 0;
    await expect(
      coordinator.run(
        "/api/web/sessions/ses_2",
        async () => {
          attempts += 1;
          throw { status: 403, code: "reauth_required" };
        },
        (err) => typeof err === "object" && err !== null && (err as { code?: string }).code === "reauth_required",
      ),
    ).rejects.toMatchObject({ code: REAUTH_CANCELLED_CODE });

    expect(attempts).toBe(1);
  });

  it("deduplicates concurrent 403 reauth_required responses into a single prompt and never intercepts /api/auth/reauth", async () => {
    let promptCalls = 0;
    let releasePrompt!: (value: string) => void;
    const coordinator = new ReauthCoordinator(
      () =>
        new Promise<string>((resolve) => {
          promptCalls += 1;
          releasePrompt = resolve;
        }),
    );

    const isReauth = (err: unknown) =>
      typeof err === "object" && err !== null && (err as { code?: string }).code === "reauth_required";

    let aCalls = 0;
    let bCalls = 0;
    const reqA = coordinator.run(
      "/api/tokens",
      async () => {
        aCalls += 1;
        if (aCalls === 1) throw { status: 403, code: "reauth_required" };
        return "A";
      },
      isReauth,
    );
    const reqB = coordinator.run(
      "/api/web/sessions/ses_other",
      async () => {
        bCalls += 1;
        if (bCalls === 1) throw { status: 403, code: "reauth_required" };
        return "B";
      },
      isReauth,
    );

    await Promise.resolve();
    expect(promptCalls).toBe(1);
    releasePrompt("2026-12-30T04:10:00.000Z");

    expect(await Promise.all([reqA, reqB])).toEqual(["A", "B"]);
    expect(aCalls).toBe(2);
    expect(bCalls).toBe(2);

    // Never intercept /api/auth/reauth itself
    await expect(
      coordinator.run(
        "/api/auth/reauth",
        async () => {
          throw { status: 403, code: "reauth_required" };
        },
        isReauth,
      ),
    ).rejects.toEqual({ status: 403, code: "reauth_required" });
    expect(promptCalls).toBe(1);
  });

  it("parses 429 retry-after seconds and formats MM:SS countdowns accurately", () => {
    expect(extractRetryAfterSeconds(null, { details: { retry_after_seconds: 42 } })).toBe(42);
    expect(extractRetryAfterSeconds(new Headers({ "Retry-After": "35" }), {})).toBe(35);
    const now = Date.parse("2026-12-30T04:00:00.000Z");
    expect(
      extractRetryAfterSeconds(new Headers({ "Retry-After": "Wed, 30 Dec 2026 04:00:25 GMT" }), {}, 60, now),
    ).toBe(25);
    expect(extractRetryAfterSeconds(null, {}, 60)).toBe(60);

    expect(formatCountdownMmSs(598_000)).toBe("09:58");
    expect(formatCountdownMmSs(59_001)).toBe("01:00");
    expect(formatCountdownMmSs(0)).toBe("00:00");
    expect(formatCountdownMmSs(-1000)).toBe("00:00");

    expect(getReauthRemaining("2026-12-30T04:08:42.000Z", now)).toEqual({
      active: true,
      remainingMs: 522_000,
      countdown: "08:42",
    });
    expect(getReauthRemaining("2026-12-30T03:59:59.000Z", now)).toEqual({
      active: false,
      remainingMs: 0,
      countdown: "00:00",
    });
    expect(getReauthRemaining(null, now)).toEqual({ active: false, remainingMs: 0, countdown: "00:00" });
  });
});

describe("web/security — adaptive 401 totp_required login flow & recovery code notices", () => {
  it("expands 2FA step on 401 totp_required, switches totp/recovery payloads, and clears factor on 401 totp_invalid", () => {
    const initial = createInitialLoginFlowState();
    expect(initial).toEqual({ step: "password", mode: "totp" });

    // Step 1: password-only login omits totp_code and recovery_code
    expect(
      buildLoginPayload({
        username: "demo-user",
        password: "synthetic-password-1234",
        inviteCode: null,
        state: initial,
        factorValue: "",
      }),
    ).toEqual({
      username: "demo-user",
      password: "synthetic-password-1234",
      invite_code: null,
    });

    // Server replies 401 totp_required -> stay on login page, expand TOTP input without clearing credentials
    const expanded = nextLoginStateOnError(initial, 401, "totp_required");
    expect(expanded.state).toEqual({ step: "totp", mode: "totp" });
    expect(expanded.clearFactor).toBe(false);
    expect(expanded.focusFactor).toBe(true);

    // Step 2a: submit 6-digit TOTP code
    expect(
      buildLoginPayload({
        username: "demo-user",
        password: "synthetic-password-1234",
        inviteCode: null,
        state: expanded.state,
        factorValue: " 123456 ",
      }),
    ).toEqual({
      username: "demo-user",
      password: "synthetic-password-1234",
      invite_code: null,
      totp_code: "123456",
    });

    // Wrong code -> 401 totp_invalid clears only the factor input and keeps 2FA step open
    const invalidTotp = nextLoginStateOnError(expanded.state, 401, "totp_invalid");
    expect(invalidTotp.state).toEqual({ step: "totp", mode: "totp" });
    expect(invalidTotp.clearFactor).toBe(true);
    expect(invalidTotp.focusFactor).toBe(true);
    expect(invalidTotp.message).toContain("动态验证码无效");

    // Step 2b: switch to recovery code mode
    const recoveryState = { step: "totp" as const, mode: "recovery" as const };
    expect(
      buildLoginPayload({
        username: "demo-user",
        password: "synthetic-password-1234",
        inviteCode: null,
        state: recoveryState,
        factorValue: "ABCD-EFGH-JKLM",
      }),
    ).toEqual({
      username: "demo-user",
      password: "synthetic-password-1234",
      invite_code: null,
      recovery_code: "ABCD-EFGH-JKLM",
    });

    const invalidRecovery = nextLoginStateOnError(recoveryState, 401, "totp_invalid");
    expect(invalidRecovery.clearFactor).toBe(true);
    expect(invalidRecovery.message).toContain("一次性恢复码无效");
  });

  it("formats recovery login notices for normal count, low count (<=2), and legacy single recovery disable", () => {
    expect(formatRecoveryLoginNotice({ ok: true })).toBeUndefined();
    expect(
      formatRecoveryLoginNotice({ ok: true, recovery_code_used: true, remaining_recovery_codes: 7 }),
    ).toContain("剩余 7 组恢复码");
    expect(
      formatRecoveryLoginNotice({ ok: true, recovery_code_used: true, remaining_recovery_codes: 2 }),
    ).toContain("仅剩 2 组恢复码");
    expect(
      formatRecoveryLoginNotice({
        ok: true,
        recovery_code_used: true,
        remaining_recovery_codes: 0,
        totp_disabled_by_recovery: true,
      }),
    ).toContain("两步验证已关闭");
  });
});

describe("web/security — session sorting, platform/device metadata & token prefix display", () => {
  it("sorts active sessions by last_seen_at/created_at desc and resolves platform labels cleanly", () => {
    const sessions: SessionSummary[] = [
      {
        id: "ses_old",
        session_kind: "web",
        platform: "web",
        device_label: "Safari · macOS",
        created_at: "2026-12-20T01:00:00.000Z",
        last_seen_at: "2026-12-28T10:00:00.000Z",
        expires_at: "2027-01-04T10:00:00.000Z",
        absolute_expires_at: "2027-01-03T01:00:00.000Z",
        is_current: false,
      },
      {
        id: "ses_ios",
        session_kind: "mobile",
        platform: "ios",
        device_label: "iPhone Demo (iOS 18)",
        created_at: "2026-12-25T08:00:00.000Z",
        last_seen_at: "2026-12-30T03:30:00.000Z",
        expires_at: "2027-01-29T03:30:00.000Z",
        absolute_expires_at: "2027-03-25T08:00:00.000Z",
        is_current: false,
      },
      {
        id: "ses_current",
        session_kind: "web",
        platform: null,
        device_label: null,
        created_at: "2026-12-30T03:30:00.000Z",
        last_seen_at: "2026-12-30T03:30:00.000Z",
        expires_at: "2027-01-06T03:30:00.000Z",
        absolute_expires_at: "2027-01-13T03:30:00.000Z",
        is_current: true,
      },
    ];

    const sorted = sortSessions(sessions);
    expect(sorted.map((s) => s.id)).toEqual(["ses_current", "ses_ios", "ses_old"]);

    expect(resolveSessionPlatform(sessions[1]!)).toBe("ios");
    expect(platformDisplayLabel("ios")).toBe("iOS");
    expect(platformDisplayLabel("macos")).toBe("macOS");
    expect(platformDisplayLabel("web")).toBe("Web");
    expect(resolveSessionPlatform({ platform: null, session_kind: "mobile" })).toBe("ios");
    expect(resolveDeviceLabel({ device_label: null, platform: "macos", session_kind: "mobile" })).toBe("macOS App");
    expect(resolveDeviceLabel({ device_label: "  Chrome · Linux  ", platform: "web", session_kind: "web" })).toBe(
      "Chrome · Linux",
    );

    expect(formatTokenPrefixDisplay("ldg_pat_12345678")).toBe("ldg_pat_12345678…");
    expect(formatTokenPrefixDisplay("ldg_day_abcdefgh")).toBe("ldg_day_abcdefgh…");
    expect(formatTokenPrefixDisplay("ldg_day_***")).toBe("ldg_day_***");
    expect(isLegacyDayGrantPrefix("ldg_day_***")).toBe(true);
    expect(isLegacyDayGrantPrefix("ldg_day_abcdefgh")).toBe(false);
    expect(
      extractSecretFromOtpAuthUri("otpauth://totp/Ledger:demo?secret=JBSWY3DPEHPK3PXP&issuer=Ledger"),
    ).toBe("JBSWY3DPEHPK3PXP");
  });

  it("blocks Esc before confirmation and runs DOM cleanup + onDone/reload exactly once when Esc is pressed after checking saved", () => {
    let confirmed = false;
    let unconfirmedPrompts = 0;
    let domCleanups = 0;
    let reloadCalls = 0;
    let prevented = 0;

    const controller = createRecoveryModalController({
      isConfirmed: () => confirmed,
      onUnconfirmedCancel: () => {
        unconfirmedPrompts += 1;
      },
      closeAndRemove: () => {
        domCleanups += 1;
      },
      onDone: () => {
        reloadCalls += 1;
      },
      onError: () => {},
    });

    const escEvent = () => ({
      preventDefault() {
        prevented += 1;
      },
    });

    // Unchecked + Esc: prevents native close, keeps dialog open, does not clean up or reload
    expect(controller.handleCancel(escEvent())).toBe(false);
    expect(prevented).toBe(1);
    expect(unconfirmedPrompts).toBe(1);
    expect(domCleanups).toBe(0);
    expect(reloadCalls).toBe(0);

    // Checked + Esc: still prevents native close, executes single DOM cleanup + onDone/reload
    confirmed = true;
    expect(controller.handleCancel(escEvent())).toBe(true);
    expect(prevented).toBe(2);
    expect(domCleanups).toBe(1);
    expect(reloadCalls).toBe(1);

    // Subsequent Esc or Done click never re-runs cleanup or onDone
    expect(controller.handleCancel(escEvent())).toBe(false);
    expect(controller.handleDone()).toBe(false);
    expect(prevented).toBe(3);
    expect(domCleanups).toBe(1);
    expect(reloadCalls).toBe(1);
  });
});

describe("web/security — real backend seam integration (Reauth replay, TOTP 8 recovery codes, active sessions single-kick)", () => {
  it("completes 403 reauth_required -> auto-replay, active session single-kick, TOTP enrollment/recovery login, and recovery-code disable", async () => {
    const origin = "https://ledger.example.com";
    const bootstrap = crypto.randomUUID();
    const password = "synthetic-web-sec-password-1234";
    const seam = await createTestSeam({
      initialTime: "2026-12-30T03:00:00.000Z",
      autoReauth: false,
      envOverrides: {
        PUBLIC_ORIGIN: origin,
        BOOTSTRAP_SECRET: bootstrap,
        JWT_SIGNING_SECRET: "demo-web-sec-jwt-secret-0123456789abcdef",
        TOTP_KEY: "0123456789abcdef0123456789abcdef0123456789",
        RECONCILIATION_DAY_ENABLED: "true",
      },
    });
    const postHeaders = {
      "Content-Type": "application/json",
      Origin: origin,
      "Sec-Fetch-Site": "same-origin",
      "User-Agent": "Mozilla/5.0 (Macintosh; Intel Mac OS X 10_15_7) Chrome/131.0.0.0 Safari/537.36",
    };

    const extractCookie = (res: Response) =>
      res.headers.getSetCookie().find((c) => c.includes("ledger_session="))!.split(";")[0]!;

    // 1. Bootstrap admin
    const bootRes = await seam.fetch("/api/auth/bootstrap", {
      method: "POST",
      headers: postHeaders,
      body: JSON.stringify({ username: "demo-sec", password, invite_code: bootstrap }),
    });
    expect(bootRes.status).toBe(200);
    let cookie = extractCookie(bootRes);
    let me = await (await seam.fetch("/api/web/me", { headers: { Cookie: cookie } })).json<{
      csrf_token: string;
      totp_enabled: boolean;
      remaining_recovery_codes: number;
      reauth_expires_at: string | null;
      default_space_id: string;
    }>();
    expect(me.totp_enabled).toBe(false);
    expect(me.reauth_expires_at).toBeNull();

    // 2. Also sign in a native iOS session so active sessions has >= 2 devices
    const mobileLogin = await seam.fetch("/api/mobile/auth/login", {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({
        username: "demo-sec",
        password,
        platform: "ios",
        device_label: "iPhone Demo 16",
      }),
    });
    expect(mobileLogin.status).toBe(200);
    const mobileData = await mobileLogin.json<{ session_id: string }>();

    // Wire a ReauthCoordinator against the real backend endpoints (without any pre-reauth!)
    const reauthStore = new ReauthStateStore();
    let reauthPrompts = 0;
    const rawJson = async <T>(path: string, method = "GET", body?: object): Promise<T> => {
      const res = await seam.fetch(path, {
        method,
        headers: {
          ...postHeaders,
          Cookie: cookie,
          ...(method !== "GET" ? { "X-CSRF-Token": me.csrf_token } : {}),
        },
        ...(body !== undefined ? { body: JSON.stringify(body) } : {}),
      });
      const nextCookie = res.headers.getSetCookie().find((c) => c.includes("ledger_session="));
      if (nextCookie) cookie = nextCookie.split(";")[0]!;
      if (!res.ok) {
        const errBody = await res.json().catch(() => ({}));
        throw Object.assign(new Error(extractErrorCode(errBody)), { status: res.status, code: extractErrorCode(errBody) });
      }
      return res.status === 204 ? (undefined as T) : ((await res.json()) as T);
    };

    const coordinator = new ReauthCoordinator(async () => {
      reauthPrompts += 1;
      const res = await rawJson<{ reauthed: true; reauth_expires_at: string }>("/api/auth/reauth", "POST", {
        password,
      });
      reauthStore.set(res.reauth_expires_at);
      return res.reauth_expires_at;
    });
    const api = <T>(path: string, method = "GET", body?: object) =>
      coordinator.run(
        path,
        () => rawJson<T>(path, method, body),
        (err) =>
          typeof err === "object" &&
          err !== null &&
          (err as { status?: number; code?: string }).status === 403 &&
          (err as { code?: string }).code === "reauth_required",
      );

    // 3. List active sessions -> both Web and iOS appear; kick iOS -> triggers 403 reauth_required -> auto-reauth -> replays DELETE!
    const beforeKick = await api<{ sessions: SessionSummary[] }>("/api/web/sessions");
    expect(beforeKick.sessions).toHaveLength(2);
    expect(beforeKick.sessions.some((s) => s.platform === "ios" && s.device_label === "iPhone Demo 16")).toBe(true);
    expect(beforeKick.sessions.some((s) => s.is_current && s.platform === "web")).toBe(true);

    await api(`/api/web/sessions/${mobileData.session_id}`, "DELETE");
    expect(reauthPrompts).toBe(1);
    expect(reauthStore.get()).toBeTruthy();

    const afterKick = await api<{ sessions: SessionSummary[] }>("/api/web/sessions");
    expect(afterKick.sessions).toHaveLength(1);
    expect(afterKick.sessions[0]!.is_current).toBe(true);

    // 4. Within 10-minute window, creating a PAT and a day grant succeeds WITHOUT a second reauth prompt
    const createdPat = await api<{ id: string; token_prefix: string }>("/api/tokens", "POST", {
      name: "自动化对账脚本",
      scopes: ["ledger:read"],
    });
    expect(createdPat.token_prefix).toMatch(/^ldg_pat_/);
    const createdDay = await api<{ id: string; token_prefix: string }>(
      `/api/spaces/${me.default_space_id}/reconciliation/grants`,
      "POST",
      { expires_in_days: 7 },
    );
    expect(createdDay.token_prefix).toMatch(/^ldg_day_/);
    expect(reauthPrompts).toBe(1);

    // 5. Enable TOTP -> confirm returns 8 recovery codes -> refresh me
    const startRes = await api<{ uri: string }>("/api/web/totp/start", "POST", { password });
    const secret = extractSecretFromOtpAuthUri(startRes.uri)!;
    expect(secret).toBeTruthy();
    const confirmRes = await api<{ ok: boolean; recovery_codes: string[]; remaining_recovery_codes: number }>(
      "/api/web/totp/confirm",
      "POST",
      { totp_code: generateTotp(secret, seam.clock.nowMs()) },
    );
    expect(confirmRes.recovery_codes).toHaveLength(8);
    expect(confirmRes.remaining_recovery_codes).toBe(8);

    // Confirm rotates session cookie, so refresh me for fresh csrf_token
    me = await api<typeof me>("/api/web/me");
    expect(me.totp_enabled).toBe(true);
    expect(me.remaining_recovery_codes).toBe(8);

    // 6. Test adaptive Web login flow: password only -> 401 totp_required -> wrong code -> 401 totp_invalid -> recovery code -> 200 with 7 remaining!
    const step1 = await seam.fetch("/api/auth/login", {
      method: "POST",
      headers: postHeaders,
      body: JSON.stringify(
        buildLoginPayload({
          username: "demo-sec",
          password,
          inviteCode: null,
          state: createInitialLoginFlowState(),
          factorValue: "",
        }),
      ),
    });
    expect(step1.status).toBe(401);
    const step1Body = await step1.json<{ code: string }>();
    expect(step1Body.code).toBe("totp_required");

    const expanded = nextLoginStateOnError(createInitialLoginFlowState(), step1.status, step1Body.code);
    const stepBad = await seam.fetch("/api/auth/login", {
      method: "POST",
      headers: postHeaders,
      body: JSON.stringify(
        buildLoginPayload({
          username: "demo-sec",
          password,
          inviteCode: null,
          state: expanded.state,
          factorValue: "000000",
        }),
      ),
    });
    expect(stepBad.status).toBe(401);
    expect((await stepBad.json<{ code: string }>()).code).toBe("totp_invalid");

    const stepRecovery = await seam.fetch("/api/auth/login", {
      method: "POST",
      headers: postHeaders,
      body: JSON.stringify(
        buildLoginPayload({
          username: "demo-sec",
          password,
          inviteCode: null,
          state: { step: "totp", mode: "recovery" },
          factorValue: confirmRes.recovery_codes[0]!,
        }),
      ),
    });
    expect(stepRecovery.status).toBe(200);
    const recLoginBody = await stepRecovery.json<{
      ok: true;
      recovery_code_used: boolean;
      remaining_recovery_codes: number;
    }>();
    expect(recLoginBody.recovery_code_used).toBe(true);
    expect(recLoginBody.remaining_recovery_codes).toBe(7);
    expect(formatRecoveryLoginNotice(recLoginBody)).toContain("剩余 7 组恢复码");

    // 7. Using the newly signed-in session (which has no reauth yet), disable TOTP via another recovery code -> auto-reauth + disable succeeds!
    cookie = extractCookie(stepRecovery);
    me = await api<typeof me>("/api/web/me");
    expect(me.remaining_recovery_codes).toBe(7);
    const disableRes = await api<{ ok: boolean; recovery_code_used?: boolean }>("/api/web/totp/disable", "POST", {
      password,
      recovery_code: confirmRes.recovery_codes[1]!,
    });
    expect(disableRes.ok).toBe(true);
    expect(disableRes.recovery_code_used).toBe(true);
    expect(reauthPrompts).toBe(2);
  });
});
