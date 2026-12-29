import { buildConsumables } from "./consumables";
import { buildAssets } from "./fixed-assets";
import { ATTACHMENT_ERRORS } from "./attachments";
import {
  DICTIONARY_ERRORS,
  type AccountItem,
  type BeneficiaryItem,
  type CategoryDirection,
  type CategoryTreeItem,
} from "./dictionaries";
import { buildImportsPage, IMPORT_ERRORS } from "./imports";
import { buildMonthlyPage, MONTHLY_ERRORS } from "./monthly";
import {
  buildOverviewPage,
  createDefaultOverviewFilters,
  OVERVIEW_ERRORS,
  type OverviewFilterState,
} from "./overview";
import { openQuickRecordModal, type QuickRecordTab } from "./quick-record";
import {
  buildReimbursementsPage,
  REIMBURSEMENT_ERRORS,
  type OrderItemCandidate,
} from "./reimbursements";
import { buildReviewPage, REVIEW_ERRORS } from "./review";
import {
  formatRouteUrl,
  parseRoute,
  type ActiveTab,
  type AppRoute,
  type OverviewQueryRoute,
  type ReviewSection,
  type SettingsSection,
} from "./router";
import {
  buildLoginPayload,
  createInitialLoginFlowState,
  extractErrorCode,
  extractErrorDetails,
  extractRetryAfterSeconds,
  formatCountdownMmSs,
  formatRecoveryLoginNotice,
  nextLoginStateOnError,
  openReauthModal,
  REAUTH_CANCELLED_CODE,
  ReauthCoordinator,
  ReauthStateStore,
  type LoginFlowState,
  type ReauthResponse,
  type WebLoginResponse,
} from "./security";
import { buildSettingsPage, type SettingsMember, type SettingsSpace } from "./settings";
import { createThemeSwitcher, initTheme } from "./theme";
import { field, node, textInput } from "./ui";

interface Me {
  totp_enabled: boolean;
  remaining_recovery_codes: number;
  reauth_expires_at: string | null;
  damaged_objects: number;
  user: { id: string; display_name: string; is_admin: boolean };
  default_space_id: string | null;
  csrf_token: string;
  session?: {
    id: string;
    session_kind: "web" | "mobile";
    platform: "web" | "ios" | "macos" | null;
    device_label: string | null;
    expires_at: string;
    absolute_expires_at: string | null;
  };
  spaces: SettingsSpace[];
}
interface AuthOptions {
  initialized: boolean;
  bootstrap_available: boolean;
  authenticated?: boolean;
}

const content = document.querySelector<HTMLElement>("#content")!;
const nav = document.querySelector<HTMLElement>("#nav")!;
const account = document.querySelector<HTMLElement>("#account")!;
const notice = document.querySelector<HTMLElement>("#notice")!;

const errors = new Map(
  Object.entries({
    invalid_bootstrap_invite_code: "首次注册邀请码不正确，请核对后重试。",
    invalid_username: "用户名应为 3–64 位英文字母、数字、点、下划线或短横线。",
    invalid_password: "密码长度应为 12–256 位。",
    invalid_credentials: "用户名或密码不正确，请核对后重试。",
    try_later: "尝试次数过多，请等待倒计时结束后再试。",
    rate_limited: "尝试次数过多，请等待倒计时结束后再试。",
    totp_required: "该账号已开启两步验证，请输入 6 位动态验证码或一次性恢复码。",
    totp_invalid: "动态验证码或恢复码无效、已过期或已使用，请重试。",
    totp_not_enabled: "当前账号尚未开启两步验证。",
    totp_unavailable: "验证器服务暂不可用，请联系管理员。",
    reauth_required: "此敏感操作需要先验证当前密码（10 分钟内有效）。",
    reauth_cancelled: "已取消密码复验。",
    session_expired: "登录已失效，请重新登录。",
    session_not_found: "未找到该登录会话，可能已退出或失效。",
    bootstrap_closed: "管理员已完成初始化，请直接登录。",
    bootstrap_disabled: "管理员初始化引导已停用。",
    bootstrap_required: "请先完成首次管理员注册。",
    invite_required: "注册需要邀请码。",
    invite_unavailable: "邀请码无效或已过期，请向签发者核对。",
    invalid_invite_code: "邀请码格式有误，请粘贴完整内容。",
    identity_already_registered: "该账号已注册，请直接登录。",
    invalid_timezone: "请输入有效的 IANA 时区，例如 Asia/Shanghai。",
    invalid_base_currency: "本位币需为三个大写字母，例如 CNY。",
    import_committing: "有账单正在提交，请在提交完成后再解散。",
    space_name_mismatch: "空间名称不匹配，请刷新后重试。",
    invalid_space_name: "请输入 1–120 个字符的空间名称。",
    invalid_invite_expiration: "到期时间必须晚于当前时间。",
    invalid_max_uses: "使用次数必须为正整数。",
    session_required: "登录已失效，请重新登录。",
    space_access_required: "当前空间不可用，或缺少操作权限。",
    space_access_changed: "空间权限已变化，请刷新页面。",
    space_changed_or_last_owner: "家庭空间必须保留至少一位所有者。",
    space_changed_or_currency_locked: "空间状态已变化或本位币已锁定，请刷新后重试。",
    invite_or_access_changed: "邀请码或权限已变化，请刷新后重试。",
    invalid_pat_name: "请输入 1–120 个字符的令牌名称。",
    invalid_pat_scopes: "请选择有效的令牌权限范围。",
    invalid_pat_expiration: "令牌有效期无效。",
    invalid_ingest_grant: "导入草稿令牌必须绑定当前空间。",
    invalid_draft_grant: "单批草稿令牌参数无效，请核对摘要。",
    draft_grant_forbidden: "无权为该空间签发导入令牌。",
    invalid_day_grant: "单日只读令牌有效期须为 1–30 天整数。",
    pat_not_found: "未找到该访问令牌。",
    credential_not_allowed: "此操作仅支持在网页端执行。",
    web_session_required: "确认正式入账仅允许在网页端操作。",
    invalid_mapping_profile: "映射配置无效，且不能包含密码或凭据字段。",
    import_mapping_not_found: "未找到该映射方案。",
    invalid_arguments: "提交的参数有误，请检查后重试。",
    purchase_amount_required: "请填写消费金额。",
    ...DICTIONARY_ERRORS,
    ...OVERVIEW_ERRORS,
    ...REIMBURSEMENT_ERRORS,
    ...ATTACHMENT_ERRORS,
    ...REVIEW_ERRORS,
    ...IMPORT_ERRORS,
    ...MONTHLY_ERRORS,
    invalid_disposed_on: "请填写处置日期，且不能早于购入日期。",
    asset_sale_category_required: "请先在设置中启用「闲置变现」或「二手出售」收入分类。",
    asset_already_disposed: "资产已处置，请刷新查看最新记录。",
    consumable_out_of_stock: "未开封库存为 0，请先补录。",
    consumable_already_open: "已有在用件，请先标记用完。",
    consumable_not_open: "暂无在用件。",
    invalid_consumable_date: "日期不能早于开封日或上次用完日。",
    invalid_consumable_status: "品目状态已变更，请刷新。",
    consumable_purchase_unavailable: "明细已入库或不符合认领条件，请刷新。",
    consumable_not_found: "请确认品目存在且已启用。",
    invalid_stock: "请输入有效库存数量。",
    fixed_asset_not_found: "当前空间中未找到该资产。",
  }),
);

class ApiError extends Error {
  constructor(
    readonly status: number,
    readonly code: string,
    readonly conflicts?: { type: string; id: string }[],
    readonly details?: Record<string, unknown>,
    readonly retryAfterSeconds?: number,
  ) {
    super(errors.get(code) ?? "操作失败，请刷新页面或稍后重试。");
  }
}

let me: Me | null = null;
let route: AppRoute = parseRoute(location.pathname, location.search);
let reviewBadgeCount: number | null = null;
let reviewBadgeSeq = 0;
const categoryDirectionBySpace = new Map<string, CategoryDirection>();
const overviewFiltersBySpace = new Map<string, OverviewFilterState>();
const reauthStore = new ReauthStateStore();

function updateUrl(next: AppRoute, mode: "push" | "replace") {
  route = next;
  const target = formatRouteUrl(next);
  const current = location.pathname + location.search;
  if (target === current) return;
  if (mode === "push") history.pushState(null, "", target);
  else history.replaceState(null, "", target);
}

function patchRoute(partial: Partial<AppRoute>, mode: "push" | "replace" = "replace") {
  updateUrl({ ...route, ...partial }, mode);
}

async function rawRequest(path: string, method: string, body?: object, idempotencyKey?: string) {
  const headers = new Headers({ Accept: "application/json" });
  if (body !== undefined && !(body instanceof FormData)) {
    headers.set("Content-Type", body instanceof File ? "application/octet-stream" : "application/json");
  }
  if (idempotencyKey) headers.set("Idempotency-Key", idempotencyKey);
  if (method !== "GET" && me) headers.set("X-CSRF-Token", me.csrf_token);
  const response = await fetch(path, {
    method,
    headers,
    redirect: "error",
    ...(body === undefined ? {} : { body: body instanceof File || body instanceof FormData ? body : JSON.stringify(body) }),
  });
  if (!response.ok) {
    const result = await response.json().catch(() => ({}));
    const code = extractErrorCode(result);
    const details = extractErrorDetails(result);
    const retryAfterSeconds = response.status === 429 ? extractRetryAfterSeconds(response.headers, result) : undefined;
    throw new ApiError(response.status, code, result.conflicts, details, retryAfterSeconds);
  }
  return response;
}

const reauthCoordinator = new ReauthCoordinator(() =>
  openReauthModal({
    submitReauth: async (password) => {
      const response = await rawRequest("/api/auth/reauth", "POST", { password });
      const data = (await response.json()) as ReauthResponse;
      reauthStore.set(data.reauth_expires_at);
      if (me) me.reauth_expires_at = data.reauth_expires_at;
      return data;
    },
    createCancelError: () => new ApiError(403, REAUTH_CANCELLED_CODE),
    classifyError: (error) => {
      if (error instanceof ApiError) {
        return {
          message: error.message,
          isRateLimited: error.status === 429,
          ...(error.retryAfterSeconds !== undefined ? { retryAfterSeconds: error.retryAfterSeconds } : {}),
          isSessionExpired: error.status === 401 && (error.code === "session_required" || error.code === "session_expired"),
        };
      }
      return { message: "无法连接服务，请稍后重试。", isRateLimited: false, isSessionExpired: false };
    },
  }),
);

async function request(path: string, method: string, body?: object, idempotencyKey?: string) {
  return reauthCoordinator.run(
    path,
    () => rawRequest(path, method, body, idempotencyKey),
    (error) => error instanceof ApiError && error.status === 403 && error.code === "reauth_required",
  );
}

async function api<T>(path: string, method = "GET", body?: object, idempotencyKey?: string): Promise<T> {
  const response = await request(path, method, body, idempotencyKey);
  return response.status === 204 ? (undefined as T) : response.json();
}

function inform(text: string, isError = false) {
  notice.textContent = text;
  notice.dataset.error = String(isError);
}

async function act(control: HTMLButtonElement, task: () => Promise<void>) {
  inform("");
  control.disabled = true;
  try {
    await task();
  } catch (error) {
    inform(error instanceof ApiError ? error.message : "无法连接服务，请稍后重试。", true);
  } finally {
    control.disabled = false;
  }
}

function action(label: string, task: () => Promise<void>, className?: string) {
  const button = node("button", label, className);
  button.type = "button";
  button.addEventListener("click", () => void act(button, task));
  return button;
}

function section(title: string, className = "") {
  const element = node("section", undefined, className);
  element.append(node("h2", title));
  return element;
}

function passwordInput(creating = false) {
  const input = textInput("password", "", "password");
  input.autocomplete = creating ? "new-password" : "current-password";
  input.required = true;
  input.minLength = 12;
  input.maxLength = 256;
  return input;
}

function signIn(options: AuthOptions, joining = false, register = false) {
  const setup = !options.initialized;
  const creating = setup || register;
  const panel = section(
    joining ? "加入家庭空间" : setup ? "首次注册管理员" : register ? "受邀注册" : "登录 Ledger",
    joining ? "panel" : "panel sign-in",
  );
  if (setup && !options.bootstrap_available) {
    panel.append(node("p", "账本尚未启用首次注册引导码，请联系部署者配置后刷新。"));
    return panel;
  }
  if (creating) {
    panel.append(
      node(
        "p",
        setup
          ? "输入部署时设置的首次注册邀请码即可完成初始化，系统会自动为你建立个人空间。"
          : "请输入管理员或家庭空间所有者提供的邀请码。",
        "muted",
      ),
    );
  }
  const username = textInput("username", joining ? me!.user.display_name : "");
  username.required = true;
  username.autocomplete = "username";
  username.readOnly = joining;
  username.pattern = "[a-zA-Z0-9._\\-]{3,64}";
  if (creating) username.placeholder = "3–64 位字母、数字、点、下划线或短横线";

  const password = passwordInput(creating);
  const invite = textInput("invite_code", "", "password");
  invite.required = true;
  invite.autocomplete = "off";

  const fields: HTMLElement[] = [
    field("用户名", username),
    field(creating ? "密码（至少 12 位）" : "密码", password),
  ];
  if (setup) fields.unshift(field("首次注册邀请码", invite));
  if (creating) {
    const confirm = passwordInput(true);
    confirm.name = "confirmation";
    fields.push(field("确认密码", confirm));
  }

  let flowState: LoginFlowState = createInitialLoginFlowState();
  const factorBox = node("div", undefined, "login-factor-box");
  factorBox.hidden = true;
  const factorLabelText = node("span", "6 位动态验证码", "field-title");
  const factorInput = textInput("totp_code", "", "text");
  factorInput.className = "ds-num";
  factorInput.autocomplete = "one-time-code";
  factorInput.inputMode = "numeric";
  factorInput.placeholder = "输入验证器中的 6 位数字";

  const factorHead = node("div", undefined, "login-factor-head");
  const factorTitle = node("strong", "两步验证");
  const switchFactorBtn = node("button", "使用恢复码", "ghost-btn");
  switchFactorBtn.type = "button";
  factorHead.append(factorTitle, switchFactorBtn);

  const factorHint = node("p", "停留在当前页面，已填写的用户名和密码无需重新输入。", "muted detail");
  const factorFieldWrap = node("label");
  factorFieldWrap.append(factorLabelText, factorInput);
  factorBox.append(factorHead, factorFieldWrap, factorHint);

  const syncFactorUi = () => {
    const expanded = !creating && flowState.step === "totp";
    factorBox.hidden = !expanded;
    factorInput.required = expanded;
    if (flowState.mode === "recovery") {
      factorInput.name = "recovery_code";
      factorInput.inputMode = "text";
      factorInput.autocomplete = "off";
      factorInput.removeAttribute("pattern");
      factorInput.placeholder = "例如 ABCD-EFGH-JKLM";
      factorLabelText.textContent = "一次性恢复码";
      switchFactorBtn.textContent = "改用 6 位动态验证码";
      factorHint.textContent = "使用一次性恢复码登录后，该组恢复码将立即作废，两步验证仍保持开启。";
    } else {
      factorInput.name = "totp_code";
      factorInput.inputMode = "numeric";
      factorInput.autocomplete = "one-time-code";
      factorInput.pattern = "[0-9]{6}";
      factorInput.placeholder = "输入验证器中的 6 位数字";
      factorLabelText.textContent = "6 位动态验证码";
      switchFactorBtn.textContent = "使用恢复码";
      factorHint.textContent = "停留在当前页面，已填写的用户名和密码无需重新输入。";
    }
  };

  if (!creating) {
    switchFactorBtn.addEventListener("click", () => {
      flowState = { step: "totp", mode: flowState.mode === "totp" ? "recovery" : "totp" };
      factorInput.value = "";
      syncFactorUi();
      factorInput.focus();
    });
    username.addEventListener("input", () => {
      if (flowState.step === "totp") {
        flowState = createInitialLoginFlowState();
        factorInput.value = "";
        syncFactorUi();
      }
    });
    fields.push(factorBox);
  }
  if (register || joining) fields.push(field("邀请码", invite));

  const cooldownHint = node("p", "", "reauth-countdown ds-num");
  cooldownHint.setAttribute("role", "status");
  cooldownHint.hidden = true;

  const submitLabel = setup ? "创建并进入账本" : register ? "注册并登录" : joining ? "验证身份并加入" : "登录";
  const formEl = node("form");
  const submitBtn = node("button", submitLabel, "primary");
  submitBtn.type = "submit";
  formEl.append(...fields, cooldownHint, submitBtn);

  let cooldownTimer: number | null = null;
  let cooldownUntil = 0;
  const startCooldown = (seconds: number) => {
    if (cooldownTimer !== null) window.clearInterval(cooldownTimer);
    cooldownUntil = Date.now() + seconds * 1000;
    const tick = () => {
      if (!formEl.isConnected) {
        if (cooldownTimer !== null) window.clearInterval(cooldownTimer);
        cooldownTimer = null;
        return;
      }
      const remaining = cooldownUntil - Date.now();
      if (remaining <= 0) {
        if (cooldownTimer !== null) window.clearInterval(cooldownTimer);
        cooldownTimer = null;
        cooldownUntil = 0;
        cooldownHint.hidden = true;
        cooldownHint.textContent = "";
        submitBtn.disabled = false;
        return;
      }
      submitBtn.disabled = true;
      cooldownHint.hidden = false;
      cooldownHint.textContent = `尝试次数过多，请等待 ${formatCountdownMmSs(remaining)} 后重试。`;
    };
    tick();
    cooldownTimer = window.setInterval(tick, 1000);
  };

  formEl.addEventListener("submit", (event) => {
    event.preventDefault();
    if (cooldownUntil > Date.now()) return;
    const values = new FormData(formEl);
    inform("");
    submitBtn.disabled = true;
    void (async () => {
      try {
        if (creating && password.value !== values.get("confirmation")) {
          inform("两次输入的密码不一致。", true);
          return;
        }
        const payload = buildLoginPayload({
          username: username.value,
          password: password.value,
          inviteCode: (setup ? invite.value : invite.value.trim()) || null,
          state: creating ? createInitialLoginFlowState() : flowState,
          factorValue: factorInput.value,
        });
        const response = await api<WebLoginResponse>(
          setup ? "/api/auth/bootstrap" : "/api/auth/login",
          "POST",
          payload,
        );
        password.value = factorInput.value = invite.value = "";
        const recoveryNotice = formatRecoveryLoginNotice(response);
        if (joining || response?.recovery_code_used) {
          patchRoute(
            { tab: "settings", settingsSection: response?.recovery_code_used ? "security" : "accounts" },
            "push",
          );
        } else if (setup || register) {
          // 60-second first-run loop: always land on Overview Onboarding Card after bootstrap/registration!
          patchRoute({ tab: "overview", month: "", batchId: "", overview: {} }, "push");
        }
        await reload(recoveryNotice);
      } catch (error) {
        if (error instanceof ApiError) {
          if (error.status === 429) {
            startCooldown(error.retryAfterSeconds ?? 60);
            inform(error.message, true);
            return;
          }
          if (!creating) {
            const transition = nextLoginStateOnError(flowState, error.status, error.code);
            if (transition.state.step !== flowState.step || transition.clearFactor || transition.message) {
              flowState = transition.state;
              if (transition.clearFactor) factorInput.value = "";
              syncFactorUi();
              if (transition.focusFactor) factorInput.focus();
              inform(transition.message ?? error.message, error.code !== "totp_required");
              return;
            }
          }
          inform(error.message, true);
        } else {
          inform("无法连接服务，请稍后重试。", true);
        }
      } finally {
        if (cooldownUntil <= Date.now()) submitBtn.disabled = false;
      }
    })();
  });

  panel.append(formEl);
  if (!setup && !joining) {
    panel.append(
      action(
        register ? "返回登录" : "使用邀请码注册",
        async () => {
          inform("");
          panel.replaceWith(signIn(options, false, !register));
        },
        "switch-auth",
      ),
    );
  }
  return panel;
}

function resolveSelectedSpace(view: Me): SettingsSpace | undefined {
  const matched =
    view.spaces.find((s) => s.id === route.spaceId) ??
    view.spaces.find((s) => s.id === view.default_space_id) ??
    view.spaces[0];
  if (matched && route.spaceId !== matched.id) {
    patchRoute({ spaceId: matched.id }, "replace");
  }
  return matched;
}

function renderHeaderChrome(view: Me, selected: SettingsSpace | undefined) {
  const primaryTabs: ReadonlyArray<readonly [ActiveTab, string]> = [
    ["overview", "总览"],
    ["imports", "导入"],
    ["review", "待核对"],
    ["monthly", "月度对账"],
  ];
  const secondaryTabs: ReadonlyArray<readonly [ActiveTab, string]> = [
    ["reimbursements", "报销"],
    ["assets", "资产"],
    ["consumables", "消耗品"],
    ["settings", "设置"],
  ];

  const makeTab = ([tab, label]: readonly [ActiveTab, string], secondary = false) => {
    const active = route.tab === tab;
    const btn = action(
      label,
      async () => {
        if (route.tab === tab) return;
        patchRoute(
          {
            tab,
            ...(tab !== "monthly" && tab !== "review" ? { month: "" } : {}),
            ...(tab !== "imports" ? { batchId: "" } : {}),
          },
          "push",
        );
        await reload();
      },
      `nav-tab${secondary ? " nav-tab-secondary" : ""}${active ? " active" : ""}`,
    );
    if (tab === "review" && reviewBadgeCount !== null && reviewBadgeCount > 0) {
      const badge = node("span", String(reviewBadgeCount), "nav-badge");
      badge.setAttribute("aria-label", `${reviewBadgeCount} 项待处理`);
      btn.append(badge);
    }
    btn.setAttribute("aria-current", active ? "page" : "false");
    return btn;
  };

  const divider = node("span", "", "nav-divider");
  divider.setAttribute("aria-hidden", "true");
  nav.replaceChildren(
    ...primaryTabs.map((t) => makeTab(t, false)),
    divider,
    ...secondaryTabs.map((t) => makeTab(t, true)),
  );

  // Unified topbar right zone: Space Switcher + Global "+ 记一笔" + User + Logout
  const rightControls: HTMLElement[] = [];

  if (view.spaces.length > 0 && selected) {
    const spaceSelect = node("select", undefined, "space-select-top");
    spaceSelect.id = "space-switcher";
    spaceSelect.setAttribute("aria-label", "当前空间");
    for (const s of view.spaces) {
      const tag = s.kind === "household" ? "家庭" : "个人";
      const suffix = view.spaces.length > 1 ? `（${tag}${s.id === view.default_space_id ? "·默认" : ""}）` : "";
      spaceSelect.add(new Option(`${s.name}${suffix}`, s.id, false, s.id === selected.id));
    }
    spaceSelect.addEventListener("change", () => {
      patchRoute({ spaceId: spaceSelect.value, batchId: "" }, "push");
      void reload();
    });
    rightControls.push(spaceSelect);

    const quickAdd = node("button", "+ 记一笔", "primary quick-add-btn");
    quickAdd.type = "button";
    quickAdd.addEventListener("click", () => {
      openQuickRecordModal({
        api,
        space: selected,
        onRecorded: async (msg) => {
          syncReviewBadge(view, selected.id);
          await reload(msg);
        },
      });
    });
    rightControls.push(quickAdd);
  }

  rightControls.push(
    createThemeSwitcher({ compact: true }),
    node("span", view.user.display_name, "user-name"),
    action("退出登录", async () => {
      await api("/api/web/logout", "POST");
      me = null;
      reauthStore.set(null);
      reviewBadgeCount = null;
      overviewFiltersBySpace.clear();
      categoryDirectionBySpace.clear();
      updateUrl(parseRoute("/", ""), "replace");
      await reload("已退出登录。");
    }),
  );

  account.replaceChildren(...rightControls);
}

function syncReviewBadge(view: Me, spaceId: string | null) {
  const seq = ++reviewBadgeSeq;
  if (!spaceId) {
    reviewBadgeCount = null;
    renderHeaderChrome(view, undefined);
    return;
  }
  void api<{ total_count: number }>(`/api/spaces/${spaceId}/review-queue/count`)
    .then((data) => {
      if (seq !== reviewBadgeSeq || !me || route.spaceId !== spaceId) return;
      reviewBadgeCount = data.total_count;
      const selected = view.spaces.find((s) => s.id === spaceId);
      renderHeaderChrome(me, selected);
    })
    .catch(() => {
      // Keep current badge count if lightweight refresh fails.
    });
}

async function renderOverview(view: Me, selected: SettingsSpace | undefined) {
  renderHeaderChrome(view, selected);
  syncReviewBadge(view, selected?.id ?? null);

  if (!selected) {
    content.replaceChildren(node("h2", "收支总览", "page-title"), node("p", "当前账号暂无可用空间。", "muted"));
    return;
  }

  const base = "/api/spaces/" + selected.id;
  const household = selected.kind === "household";
  const [membersRes, accountData, categoryData, beneficiaryData] = await Promise.all([
    household ? api<{ members: SettingsMember[] }>(base + "/members") : null,
    api<{ accounts: AccountItem[] }>(base + "/accounts?include_archived=true"),
    api<{ tree: CategoryTreeItem[] }>(base + "/categories?direction=expense&include_archived=true"),
    api<{ beneficiaries: BeneficiaryItem[] }>(base + "/beneficiaries?include_archived=true"),
  ]);

  const filters = createDefaultOverviewFilters(selected.timezone, route.overview);
  overviewFiltersBySpace.set(selected.id, filters);

  const page = await buildOverviewPage({
    selectedSpace: selected,
    members: membersRes?.members ?? [],
    accounts: accountData.accounts,
    categoryTree: categoryData.tree,
    beneficiaries: beneficiaryData.beneficiaries,
    filters,
    deps: {
      api,
      inform,
      onReloadPage: async (msg) => {
        await reload(msg);
      },
      onOpenQuickRecord: (tab?: QuickRecordTab) => {
        openQuickRecordModal({
          api,
          space: selected,
          ...(tab ? { initialTab: tab } : {}),
          onRecorded: async (msg) => {
            syncReviewBadge(view, selected.id);
            await reload(msg);
          },
        });
      },
      onOpenImports: async () => {
        patchRoute({ tab: "imports" }, "push");
        await reload();
      },
      onReviewQueueChanged: () => syncReviewBadge(view, selected.id),
      onOpenReviewQueue: async () => {
        patchRoute({ tab: "review" }, "push");
        await reload();
      },
      onFiltersChange: (nextOverview: OverviewQueryRoute) => {
        patchRoute({ overview: nextOverview }, "replace");
      },
    },
  });
  if (me === view && route.tab === "overview") content.replaceChildren(page);
}

async function renderImports(view: Me, selected: SettingsSpace | undefined) {
  renderHeaderChrome(view, selected);
  syncReviewBadge(view, selected?.id ?? null);
  if (!selected) {
    content.replaceChildren(node("p", "当前账号暂无可用空间。", "muted"));
    return;
  }
  const page = await buildImportsPage({
    api,
    selectedSpace: selected,
    initialBatchId: route.batchId,
    onBatchOpen: (batchId) => patchRoute({ batchId }, "replace"),
    onProgress: () => syncReviewBadge(view, selected.id),
    inform,
  });
  if (me === view && route.tab === "imports") content.replaceChildren(page);
}

async function renderReview(view: Me, selected: SettingsSpace | undefined) {
  renderHeaderChrome(view, selected);
  if (!selected) {
    content.replaceChildren(node("h2", "待核对", "page-title"), node("p", "当前账号暂无可用空间。", "muted"));
    return;
  }

  const base = "/api/spaces/" + selected.id;
  const [categoryData, incomeCategories, accountData, beneficiaryData] = await Promise.all([
    api<{ tree: CategoryTreeItem[] }>(base + "/categories?direction=expense&include_archived=true"),
    api<{ tree: CategoryTreeItem[] }>(base + "/categories?direction=income&include_archived=true"),
    api<{ accounts: AccountItem[] }>(base + "/accounts?include_archived=true"),
    api<{ beneficiaries: BeneficiaryItem[] }>(base + "/beneficiaries?include_archived=true"),
  ]);

  const current = () => me === view && route.tab === "review" && route.spaceId === selected.id;
  if (!current()) return;

  const page = await buildReviewPage({
    selectedSpace: selected,
    categoryTree: categoryData.tree,
    incomeCategoryTree: incomeCategories.tree,
    accounts: accountData.accounts,
    beneficiaries: beneficiaryData.beneficiaries,
    deps: {
      api: <T>(path: string, method?: string, body?: object, key?: string) => {
        if (!current()) throw new Error("空间已切换，请刷新。");
        return api<T>(path, method, body, key).catch((error: unknown) => {
          if (
            current() &&
            error instanceof ApiError &&
            [401, 403].includes(error.status) &&
            error.code !== "reauth_required" &&
            error.code !== REAUTH_CANCELLED_CODE
          ) {
            content.replaceChildren();
          }
          throw error;
        });
      },
      inform: (text, error) => {
        if (current()) inform(text, error);
      },
      month: route.month,
      onMonthChange: (month: string) => {
        if (current()) patchRoute({ month }, "replace");
      },
      initialSection: route.reviewSection,
      onSectionChange: (section: ReviewSection) => {
        if (current()) patchRoute({ reviewSection: section }, "replace");
      },
      onOpenMonthly: async (month) => {
        if (!current()) return;
        patchRoute({ tab: "monthly", month }, "push");
        await reload();
      },
      onOpenReimbursements: async () => {
        patchRoute({ tab: "reimbursements" }, "push");
        await reload();
      },
      onReviewCountChange: (totalCount: number) => {
        if (!current()) return;
        reviewBadgeSeq += 1;
        reviewBadgeCount = totalCount;
        if (me) renderHeaderChrome(me, selected);
      },
    },
  });
  if (current()) content.replaceChildren(page);
}

async function renderMonthly(view: Me, selected: SettingsSpace | undefined) {
  renderHeaderChrome(view, selected);
  syncReviewBadge(view, selected?.id ?? null);
  if (!selected) {
    content.replaceChildren(node("p", "当前账号暂无可用空间。", "muted"));
    return;
  }
  const page = buildMonthlyPage({
    api,
    selected,
    initialMonth: route.month,
    inform,
    onMonthChange: (month) => patchRoute({ month }, "replace"),
    openReview: async (month) => {
      patchRoute({ tab: "review", month }, "push");
      await reload();
    },
  });
  if (me === view && route.tab === "monthly") content.replaceChildren(page);
}

async function renderReimbursements(view: Me, selected: SettingsSpace | undefined) {
  renderHeaderChrome(view, selected);
  syncReviewBadge(view, selected?.id ?? null);

  if (!selected) {
    content.replaceChildren(node("h2", "报销管理", "page-title"), node("p", "当前账号暂无可用空间。", "muted"));
    return;
  }

  const base = "/api/spaces/" + selected.id;
  const household = selected.kind === "household";
  const [membersRes, accountData, ledgerData] = await Promise.all([
    household ? api<{ members: SettingsMember[] }>(base + "/members") : null,
    api<{ accounts: AccountItem[] }>(base + "/accounts?include_archived=false"),
    api<{ items: OrderItemCandidate[] }>(base + "/ledger?record_type=expenses&limit=500"),
  ]);

  const page = await buildReimbursementsPage({
    selectedSpace: selected,
    currentUserId: view.user.id,
    members: membersRes?.members ?? [],
    accounts: accountData.accounts,
    orderItemCandidates: ledgerData.items,
    initialStatus: route.reimbStatus,
    deps: {
      api,
      inform,
      onStatusChange: (status) => patchRoute({ reimbStatus: status }, "replace"),
    },
  });
  if (me === view && route.tab === "reimbursements") content.replaceChildren(page);
}

async function renderSettings(view: Me, selected: SettingsSpace | undefined, options: AuthOptions) {
  renderHeaderChrome(view, selected);
  syncReviewBadge(view, selected?.id ?? null);

  const page = await buildSettingsPage({
    user: view.user,
    totpEnabled: view.totp_enabled,
    remainingRecoveryCodes: view.remaining_recovery_codes,
    reauthStore,
    spaces: view.spaces,
    selectedSpace: selected,
    defaultSpaceId: view.default_space_id,
    section: route.settingsSection,
    categoryDirection: (selected && categoryDirectionBySpace.get(selected.id)) || "expense",
    onCategoryDirectionChange: (dir) => {
      if (selected) categoryDirectionBySpace.set(selected.id, dir);
    },
    deps: {
      api,
      inform,
      reload,
      requestReauth: async () => {
        await reauthCoordinator.requestReauth();
      },
      download: async (path) => (await request(path, "POST")).blob(),
      onSelectSpace: async (spaceId) => {
        patchRoute({ spaceId }, "push");
        await reload();
      },
      onSectionChange: (sec: SettingsSection) => {
        patchRoute({ settingsSection: sec }, "push");
      },
      onPasswordChanged: (nextCsrfToken) => {
        if (me) {
          me.csrf_token = nextCsrfToken;
          me.reauth_expires_at = null;
        }
        reauthStore.set(null);
      },
      onSessionsRevoked: async () => {
        me = null;
        reauthStore.set(null);
        reviewBadgeCount = null;
        overviewFiltersBySpace.clear();
        updateUrl(parseRoute("/", ""), "replace");
        await reload("已注销所有设备的 Web 登录会话与 OAuth 授权，请重新登录（已签发的 PAT 与 LifeLog 对账令牌不受影响）。");
      },
      onTotpDisabled: async () => {
        me = null;
        reauthStore.set(null);
        reviewBadgeCount = null;
        overviewFiltersBySpace.clear();
        updateUrl(parseRoute("/", ""), "replace");
        await reload("两步验证已停用，所有设备的 Web 登录会话与 OAuth 授权已失效，请重新登录。");
      },
      buildJoinForm: () => signIn(options, true),
    },
  });
  if (view.damaged_objects) {
    page.prepend(node("p", `最近一次检查发现 ${view.damaged_objects} 个附件或账单原件缺失或大小异常，请检查备份。`, "review-banner"));
  }
  if (me === view && route.tab === "settings") content.replaceChildren(page);
}

let reloadSeq = 0;
async function reload(message?: string) {
  const seq = ++reloadSeq;
  content.setAttribute("aria-busy", "true");
  try {
    const options = await api<AuthOptions>("/api/auth/options");
    if (seq !== reloadSeq) return;
    const session = options.authenticated
      ? await api<Me>("/api/web/me").catch((error) => {
          if (error instanceof ApiError && error.status === 401) return null;
          throw error;
        })
      : null;
    if (seq !== reloadSeq) return;
    me = session;
    reauthStore.set(me?.reauth_expires_at ?? null);
    if (me) {
      const selected = resolveSelectedSpace(me);
      if (route.tab === "overview") {
        await renderOverview(me, selected);
      } else if (route.tab === "monthly") {
        await renderMonthly(me, selected);
      } else if (route.tab === "imports") {
        await renderImports(me, selected);
      } else if (route.tab === "review") {
        await renderReview(me, selected);
      } else if (route.tab === "assets" || route.tab === "consumables") {
        renderHeaderChrome(me, selected);
        syncReviewBadge(me, selected?.id ?? null);
        const page = selected ? await (route.tab === "assets" ? buildAssets : buildConsumables)(selected, { api, inform }) : node("p", "当前账号暂无可用空间。");
        if (seq === reloadSeq) content.replaceChildren(page);
      } else if (route.tab === "reimbursements") {
        await renderReimbursements(me, selected);
      } else {
        await renderSettings(me, selected, options);
      }
    } else {
      nav.replaceChildren();
      account.replaceChildren(createThemeSwitcher({ compact: true }));
      content.replaceChildren(signIn(options));
    }
    if (seq === reloadSeq && message) inform(message);
  } catch (error) {
    if (seq === reloadSeq) throw error;
  } finally {
    if (seq === reloadSeq) content.setAttribute("aria-busy", "false");
  }
}

initTheme();

window.addEventListener("popstate", () => {
  route = parseRoute(location.pathname, location.search);
  void reload();
});

void reload().catch((error) => {
  content.replaceChildren(action("重试", () => reload()));
  inform(error instanceof ApiError ? error.message : "无法读取数据，请稍后重试。", true);
});

const health = document.querySelector<HTMLElement>("#health-text")!;
void api<{ status: string }>("/healthz")
  .then(() => {
    health.textContent = "服务运行正常";
  })
  .catch(() => {
    health.textContent = "服务连接异常";
  });
