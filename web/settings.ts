import qrcode from "qrcode-generator";
import type { LedgerApi } from "./bill-model";
import {
  accountsPanel,
  beneficiariesPanel,
  categoriesPanel,
  transfersPanel,
  type AccountItem,
  type BeneficiaryItem,
  type CategoryDirection,
  type CategoryTreeItem,
  type TransferItem,
} from "./dictionaries";
import { formatDateTime } from "./format";
import type { SettingsSection } from "./router";
import {
  copyToClipboard,
  createPlatformIcon,
  extractSecretFromOtpAuthUri,
  formatTokenPrefixDisplay,
  getReauthRemaining,
  isLegacyDayGrantPrefix,
  LOW_RECOVERY_CODES_THRESHOLD,
  openDangerConfirmModal,
  openOneTimeTokenModal,
  openRecoveryCodesModal,
  platformDisplayLabel,
  resolveDeviceLabel,
  resolveSessionPlatform,
  sortSessions,
  type DayGrantItem,
  type ReauthStateStore,
  type SessionSummary,
} from "./security";
import { createThemeSwitcher } from "./theme";
import { field, node, textInput } from "./ui";

export type SpaceRole = "owner" | "member";
export type PatScope = "imports:draft" | "imports:ingest" | "ledger:read" | "ledger:write";

export interface SettingsSpace {
  id: string;
  kind: "personal" | "household";
  name: string;
  timezone: string;
  base_currency: string;
  base_currency_locked: number;
  role: SpaceRole;
}

export interface SettingsMember {
  user_id: string;
  display_name: string;
  role: SpaceRole;
}

export interface SettingsInvite {
  id: string;
  role: SpaceRole;
  max_uses: number;
  used_count: number;
  expires_at: string;
  revoked_at: string | null;
}

export interface SettingsPatToken {
  id: string;
  name: string;
  token_prefix: string;
  scopes: PatScope[];
  bound_space_id?: string | null;
  expires_at: string | null;
  last_used_at: string | null;
  revoked_at: string | null;
  created_at: string;
}

interface CreatedPatToken extends SettingsPatToken {
  token: string;
}

interface DayGrantsResponse {
  enabled: boolean;
  grants: DayGrantItem[];
}

export interface SettingsUiDeps {
  api: LedgerApi;
  download(path: string): Promise<Blob>;
  inform(text: string, isError?: boolean): void;
  reload(message?: string): Promise<void>;
  requestReauth(): Promise<void>;
  onSelectSpace(spaceId: string): Promise<void>;
  onSectionChange(section: SettingsSection): void;
  onPasswordChanged(nextCsrfToken: string): void;
  onSessionsRevoked(): Promise<void>;
  onTotpDisabled(): Promise<void>;
  buildJoinForm(): HTMLElement;
}

const ROLE_LABEL: Record<SpaceRole, string> = { owner: "所有者", member: "成员" };

const SCOPE_LABELS: Record<PatScope, string> = {
  "imports:ingest": "自动导入草稿",
  "imports:draft": "单批导入草稿",
  "ledger:read": "只读账本",
  "ledger:write": "写入账本",
};

function section(title: string, className = "panel") {
  const el = node("section", undefined, className);
  el.append(node("h2", title));
  return el;
}

function localDateTime(future: Date): string {
  const local = new Date(future.getTime() - future.getTimezoneOffset() * 60_000);
  return local.toISOString().slice(0, 16);
}

function passwordInput(name: string, autocomplete: "current-password" | "new-password") {
  const input = textInput(name, "", "password");
  input.autocomplete = autocomplete;
  input.required = true;
  input.minLength = 12;
  input.maxLength = 256;
  return input;
}

function totpCodeInput(required = true) {
  const input = textInput("code", "", "password");
  input.className = "ds-num";
  input.autocomplete = "one-time-code";
  input.required = required;
  input.inputMode = "numeric";
  if (required) input.pattern = "[0-9]{6}";
  input.placeholder = "6 位动态验证码";
  return input;
}

function appearancePanel() {
  const panel = section("显示与外观");
  const row = node("div", undefined, "appearance-row");
  const info = node("div");
  info.append(
    node("strong", "主题模式"),
    node("p", "支持跟随系统、浅色与柔和炭黑深色模式；设置仅保存在当前浏览器。", "muted detail"),
  );
  row.append(info, createThemeSwitcher({ compact: false, ariaLabel: "选择主题模式" }));
  panel.append(row);
  return panel;
}

async function runButton(button: HTMLButtonElement, inform: SettingsUiDeps["inform"], task: () => Promise<void>) {
  inform("");
  button.disabled = true;
  try {
    await task();
  } catch (error) {
    inform(error instanceof Error ? error.message : "操作失败，请稍后重试。", true);
  } finally {
    button.disabled = false;
  }
}

function actionBtn(label: string, inform: SettingsUiDeps["inform"], task: () => Promise<void>, className?: string) {
  const btn = node("button", label, className);
  btn.type = "button";
  btn.addEventListener("click", () => void runButton(btn, inform, task));
  return btn;
}

function formBlock(
  buttonLabel: string,
  fields: HTMLElement[],
  inform: SettingsUiDeps["inform"],
  run: (values: FormData) => Promise<void>,
) {
  const element = node("form");
  const submit = node("button", buttonLabel, "primary");
  submit.type = "submit";
  element.append(...fields, submit);
  element.addEventListener("submit", (event) => {
    event.preventDefault();
    const body = new FormData(element);
    void runButton(submit, inform, () => run(body));
  });
  return element;
}

function exportPanel(base: string, deps: SettingsUiDeps) {
  const panel = section("数据导出");
  const actions = node("div", undefined, "toolbar");
  const status = node("p", "", "muted");
  status.setAttribute("role", "status");
  const show = (message: string) => { status.textContent = message; };
  for (const [format, label] of [["json", "导出完整 JSON"], ["zip", "导出分表 CSV 压缩包"]] as const) {
    actions.append(actionBtn(label, show, async () => {
      show("正在生成导出文件…");
      const blob = await deps.download(base + "/export/" + format);
      const link = node("a");
      link.href = URL.createObjectURL(blob);
      link.download = "ledger." + format;
      link.click();
      setTimeout(() => URL.revokeObjectURL(link.href), 60_000);
      show("已发起下载，请在浏览器下载列表中查看 " + link.download + "。");
    }));
  }
  panel.append(node("p", "包含当前空间全部账务数据。附件和账单原件仅导出元数据，请妥善保管下载文件。", "muted"), actions, status);
  return panel;
}

const deletionLabels = {
  payments: "支付", orders: "订单", order_items: "消费明细", incomes: "收入", refunds: "退款",
  transfers: "转账", reimbursements: "报销单", files: "附件", import_batches: "导入批次",
  personal_access_tokens: "专属令牌", invite_codes: "邀请码", space_members: "成员关系",
};

function dissolvePanel(base: string, personalId: string, deps: SettingsUiDeps) {
  const panel = section("危险区");
  const path = base + "/dissolve";
  const open = actionBtn("解散家庭空间", deps.inform, async () => {
    const { name, counts } = await deps.api<{ name: string; counts: Record<string, number> }>(path);
    if (!panel.isConnected) return;
    const dialog = node("dialog", undefined, "modal-dialog");
    dialog.setAttribute("aria-label", "确认解散家庭空间");
    const content = node("div", undefined, "modal-form");
    const summary = node("div", undefined, "modal-grid");
    for (const [key, label] of Object.entries(deletionLabels)) {
      summary.append(node("span", label + " · " + counts[key]));
    }
    const input = textInput("confirm_name");
    input.autocomplete = "off";
    const error = node("p", "", "tone-loss");
    error.setAttribute("role", "alert");
    const actions = node("div", undefined, "modal-actions");
    const cancel = node("button", "取消");
    cancel.onclick = () => dialog.close();
    const submit = node("button", "确认永久解散", "danger");
    submit.disabled = true;
    input.oninput = () => { submit.disabled = input.value !== name; };
    dialog.oncancel = event => { if (input.disabled) event.preventDefault(); };
    dialog.onclose = () => dialog.remove();
    submit.onclick = async () => {
      if (input.value !== name) return;
      input.disabled = cancel.disabled = submit.disabled = true;
      try {
        await deps.api(path, "POST", { confirm_name: input.value });
      } catch (cause) {
        error.textContent = cause instanceof Error ? cause.message : "解散失败，请稍后重试。";
        input.disabled = cancel.disabled = submit.disabled = false;
        return;
      }
      dialog.close();
      try {
        await deps.onSelectSpace(personalId);
        deps.inform("家庭空间已解散，已切回个人空间。");
      } catch {
        deps.inform("家庭空间已解散，请刷新页面更新空间列表。", true);
      }
    };
    actions.append(cancel, submit);
    content.append(node("h2", "确认解散家庭空间"), node("p", "以下数据将永久删除，所有成员将失去访问权限。"),
      summary, field("请输入完整空间名称「" + name + "」", input), error, actions);
    dialog.append(content);
    panel.append(dialog);
    dialog.showModal();
  }, "danger");
  panel.append(node("p", "解散后，家庭空间内的账目、附件和导入原件将永久删除。此操作无法撤销。", "muted"), open);
  return panel;
}

function spaceSettingsForm(space: SettingsSpace | undefined, deps: SettingsUiDeps) {
  const name = textInput("name", space?.name ?? "");
  name.required = true;
  name.maxLength = 120;
  name.placeholder = space ? "" : "例如：家庭账本";
  const timezone = textInput("timezone", space?.timezone ?? "Asia/Shanghai");
  timezone.required = true;
  const currency = textInput("base_currency", space?.base_currency ?? "CNY");
  currency.required = true;
  currency.pattern = "[A-Z]{3}";
  currency.maxLength = 3;
  currency.readOnly = space?.base_currency_locked === 1;

  return formBlock(
    space ? "保存空间设置" : "创建家庭空间",
    [
      field("名称", name),
      field("时区", timezone),
      field(currency.readOnly ? "本位币（已有记录，不可修改）" : "本位币", currency),
    ],
    deps.inform,
    async (values) => {
      const settings = Object.fromEntries(values);
      if (space) {
        await deps.api("/api/spaces/" + space.id, "PATCH", settings);
        await deps.reload("空间设置已保存。");
      } else {
        const created = await deps.api<{ id: string }>("/api/spaces", "POST", settings);
        await deps.onSelectSpace(created.id);
        deps.inform("家庭空间已创建。");
      }
    },
  );
}

function membersPanel(space: SettingsSpace, members: SettingsMember[], currentUserId: string, deps: SettingsUiDeps) {
  const panel = section("家庭空间成员");
  const list = node("ul", undefined, "record-list");
  const base = "/api/spaces/" + space.id;
  const ownerCount = members.filter((member) => member.role === "owner").length;

  for (const member of members) {
    const self = member.user_id === currentUserId;
    const protect = member.role === "owner" && ownerCount === 1;
    const row = node("li");
    const person = node("div");
    person.append(
      node("strong", member.display_name + (self ? "（你）" : "")),
      node("span", ROLE_LABEL[member.role], "muted detail"),
    );
    row.append(person);
    if (space.role === "owner" && !protect) {
      const controls = node("div", undefined, "actions");
      const path = base + "/members/" + member.user_id;
      const role: SpaceRole = member.role === "owner" ? "member" : "owner";
      controls.append(
        actionBtn("设为" + ROLE_LABEL[role], deps.inform, async () => {
          await deps.api(path, "PATCH", { role });
          await deps.reload("成员角色已更新。");
        }),
      );
      if (!self) {
        controls.append(
          actionBtn(
            "移除",
            deps.inform,
            async () => {
              if (!window.confirm(`移除成员「${member.display_name}」？`)) return;
              await deps.api(path, "DELETE");
              await deps.reload("成员已移除。");
            },
            "danger",
          ),
        );
      }
      row.append(controls);
    }
    list.append(row);
  }
  panel.append(list);

  if (space.role === "owner" && ownerCount === 1) {
    panel.append(node("p", "退出前请先将另一位成员设为所有者。", "muted detail"));
  } else {
    panel.append(
      actionBtn(
        "退出此空间",
        deps.inform,
        async () => {
          if (!window.confirm(`退出「${space.name}」？退出后需要重新受邀才能访问。`)) return;
          await deps.api(base + "/leave", "POST");
          await deps.reload("已退出该家庭空间。");
        },
        "danger",
      ),
    );
  }
  return panel;
}

function invitePanel(
  title: string,
  path: string,
  invites: SettingsInvite[],
  household: boolean,
  deps: SettingsUiDeps,
) {
  const panel = section(title);
  const inviteList = node("ul", undefined, "record-list");
  const generated = node("div", undefined, "generated");
  generated.hidden = true;
  generated.setAttribute("role", "status");

  const max = textInput("max_uses", "1", "number");
  max.min = "1";
  max.required = true;
  const expires = textInput("expires_at", localDateTime(new Date(Date.now() + 86_400_000)), "datetime-local");
  expires.required = true;
  const role = node("select");
  role.name = "role";
  for (const value of ["member", "owner"] as const) {
    role.add(new Option(ROLE_LABEL[value], value));
  }

  function renderList(rows: SettingsInvite[]) {
    inviteList.replaceChildren();
    if (!rows.length) {
      inviteList.append(node("li", "暂无邀请码。", "muted"));
      return;
    }
    for (const invite of rows) {
      const row = node("li");
      const summary = node("div");
      const status = invite.revoked_at
        ? "已吊销"
        : Date.parse(invite.expires_at) <= Date.now()
          ? "已过期"
          : invite.used_count === invite.max_uses
            ? "已用完"
            : "有效";
      const target = household ? ROLE_LABEL[invite.role] : "新用户注册";
      summary.append(
        node("strong", `${target} · ${status}`),
        node("span", `已用 ${invite.used_count} / ${invite.max_uses} · 到期 ${formatDateTime(invite.expires_at)}`, "muted detail"),
      );
      row.append(summary);
      if (!invite.revoked_at) {
        row.append(
          actionBtn(
            "吊销",
            deps.inform,
            async () => {
              await deps.api(path + "/" + invite.id, "DELETE");
              generated.replaceChildren();
              generated.hidden = true;
              await refreshList();
              deps.inform("邀请码已吊销。");
            },
            "danger",
          ),
        );
      }
      inviteList.append(row);
    }
  }

  async function refreshList() {
    renderList((await deps.api<{ invites: SettingsInvite[] }>(path)).invites);
  }

  panel.append(
    formBlock(
      "生成邀请码",
      [
        field("可使用次数", max),
        field("到期时间", expires),
        ...(household ? [field("加入角色", role)] : []),
      ],
      deps.inform,
      async (data) => {
        const { code } = await deps.api<{ code: string }>(path, "POST", {
          max_uses: Number(data.get("max_uses")),
          expires_at: new Date(String(data.get("expires_at"))).toISOString(),
          role: household ? data.get("role") : "member",
        });
        const value = textInput("new_code", code);
        value.readOnly = true;
        generated.replaceChildren(
          field("新邀请码（离开此页后无法再次查看）", value),
          actionBtn("复制", deps.inform, async () => {
            value.select();
            if (navigator.clipboard) {
              await navigator.clipboard.writeText(code);
              deps.inform("邀请码已复制。");
            }
          }),
        );
        generated.hidden = false;
        value.focus();
        value.select();
        await refreshList();
      },
    ),
    generated,
    inviteList,
  );
  renderList(invites);
  return panel;
}

function reauthStatusBar(reauthStore: ReauthStateStore, deps: SettingsUiDeps) {
  const bar = node("div", undefined, "reauth-status-bar");
  bar.setAttribute("role", "status");

  const pill = node("span", "", "badge reauth-pill");
  const desc = node("span", "", "muted detail");
  const verifyBtn = actionBtn("立即复验", deps.inform, async () => {
    await deps.requestReauth();
    deps.inform("安全复验已通过，10 分钟内有效。");
  });
  verifyBtn.className = "reauth-trigger-btn";

  const left = node("div", undefined, "reauth-status-main");
  left.append(pill, desc);
  bar.append(left, verifyBtn);

  let timer: number | null = null;
  let unsubscribe: (() => void) | null = null;

  const stopTimer = () => {
    if (timer !== null) {
      window.clearInterval(timer);
      timer = null;
    }
  };

  const renderState = () => {
    if (bar.dataset.mounted === "true" && !bar.isConnected) {
      stopTimer();
      unsubscribe?.();
      unsubscribe = null;
      return;
    }
    const status = getReauthRemaining(reauthStore.get());
    if (status.active) {
      bar.classList.add("is-active");
      pill.className = "badge badge-gain reauth-pill ds-num";
      pill.textContent = `安全复验有效 · 剩余 ${status.countdown}`;
      desc.textContent = "10 分钟窗口内执行敏感操作无需重复输入密码。";
      verifyBtn.hidden = true;
      if (timer === null) {
        timer = window.setInterval(renderState, 1000);
      }
    } else {
      stopTimer();
      bar.classList.remove("is-active");
      pill.className = "badge reauth-pill";
      pill.textContent = "未复验";
      desc.textContent = "修改密码、踢出设备、管理两步验证或令牌时将弹窗验证当前密码（10 分钟内有效）。";
      verifyBtn.hidden = false;
    }
  };

  unsubscribe = reauthStore.subscribe(() => renderState());
  renderState();
  queueMicrotask(() => {
    bar.dataset.mounted = "true";
  });
  return bar;
}

function loginAndTotpPanel(
  user: { id: string; display_name: string; is_admin: boolean },
  totpEnabled: boolean,
  initialRemainingCodes: number,
  deps: SettingsUiDeps,
) {
  const panel = section("登录与两步验证");
  let remainingCodes = initialRemainingCodes;

  // --- Sub-block 1: Account & Password ---
  const pwBlock = node("div", undefined, "security-subblock");
  const pwHead = node("div", undefined, "security-subhead");
  pwHead.append(
    node("h3", "账户与密码"),
    node("span", `当前账号：${user.display_name}`, "badge"),
  );
  pwBlock.append(
    pwHead,
    node(
      "p",
      "修改密码后会立即注销其他设备的 Web 登录会话与 OAuth 授权（含移动端会话，当前浏览器保持登录）；个人访问令牌（PAT）与 LifeLog 对账令牌不受影响，如需作废请在下方列表单独吊销。",
      "muted detail",
    ),
  );

  const currentPw = passwordInput("current_password", "current-password");
  const newPw = passwordInput("new_password", "new-password");
  const confirmPw = passwordInput("confirm_password", "new-password");
  const pwTotpCode = totpCodeInput(true);

  const pwFields: HTMLElement[] = [
    field("当前密码", currentPw),
    field("新密码（至少 12 位）", newPw),
    field("确认新密码", confirmPw),
    ...(totpEnabled ? [field("动态验证码", pwTotpCode)] : []),
  ];

  const pwForm = formBlock("修改密码", pwFields, deps.inform, async () => {
    if (newPw.value !== confirmPw.value) {
      throw new Error("两次输入的新密码不一致。");
    }
    if (newPw.value === currentPw.value) {
      throw new Error("新密码不能与当前密码相同。");
    }
    const payload: Record<string, unknown> = {
      current_password: currentPw.value,
      new_password: newPw.value,
      ...(totpEnabled ? { code: pwTotpCode.value.trim() } : {}),
    };
    const res = await deps.api<{ ok: boolean; csrf_token: string }>("/api/web/password", "POST", payload);
    currentPw.value = newPw.value = confirmPw.value = pwTotpCode.value = "";
    deps.onPasswordChanged(res.csrf_token);
    deps.inform("密码已修改，其他设备的 Web 登录会话与 OAuth 授权已失效；PAT 与 LifeLog 对账令牌需在下方单独吊销。");
  });
  pwBlock.append(pwForm);

  // --- Sub-block 2: TOTP & 8 Recovery Codes ---
  const totpBlock = node("div", undefined, "security-subblock");

  function renderTotpContent() {
    totpBlock.replaceChildren();
    const head = node("div", undefined, "security-subhead");
    const badges = node("div", undefined, "badge-row");
    badges.append(node("span", totpEnabled ? "已启用" : "未启用", totpEnabled ? "badge badge-gain" : "badge"));
    if (totpEnabled) {
      const low = remainingCodes <= LOW_RECOVERY_CODES_THRESHOLD;
      badges.append(
        node(
          "span",
          `剩余恢复码 ${remainingCodes} / 8 组`,
          `badge ds-num${low ? " badge-warn" : ""}`,
        ),
      );
    }
    head.append(node("h3", "两步验证（TOTP）"), badges);
    totpBlock.append(head);

    if (!totpEnabled) {
      const startPw = passwordInput("password", "current-password");
      totpBlock.append(
        node(
          "p",
          "使用手机验证器扫码绑定。启用后登录和修改密码需要输入 6 位动态验证码，确认激活后将一次性展示 8 组高熵恢复码。",
          "muted detail",
        ),
        formBlock("启用两步验证", [field("当前密码", startPw)], deps.inform, async () => {
          const { uri } = await deps.api<{ uri: string; recovery?: string }>("/api/web/totp/start", "POST", {
            password: startPw.value,
          });
          startPw.value = "";
          renderEnrollmentStep(uri);
        }),
      );
      return;
    }

    if (remainingCodes <= LOW_RECOVERY_CODES_THRESHOLD) {
      totpBlock.append(
        node(
          "div",
          `剩余恢复码不足（仅剩 ${remainingCodes} 组），建议立即重新生成 8 组一次性恢复码并离线保管。`,
          "inline-callout",
        ),
      );
    } else {
      totpBlock.append(
        node(
          "p",
          "两步验证已保护你的账号登录与密码修改。丢失验证器时可使用一次性恢复码登录并停用。",
          "muted detail",
        ),
      );
    }

    const actionsGrid = node("div", undefined, "security-actions-stack");

    // Regenerate 8 recovery codes
    const regenDet = node("details", undefined, "inline-edit security-action-box");
    const regenCode = totpCodeInput(true);
    regenCode.name = "totp_code";
    regenDet.append(
      node("summary", "重新生成 8 组恢复码"),
      node("p", "生成新的 8 组一次性恢复码后，原有的剩余恢复码将立即作废。", "muted detail"),
      formBlock("重新生成 8 组恢复码", [field("6 位动态验证码", regenCode)], deps.inform, async () => {
        const res = await deps.api<{ recovery_codes: string[]; remaining_recovery_codes: number }>(
          "/api/web/totp/recovery-codes",
          "POST",
          { totp_code: regenCode.value.trim() },
        );
        regenCode.value = "";
        remainingCodes = res.remaining_recovery_codes;
        renderTotpContent();
        openRecoveryCodesModal({
          title: "新的 8 组一次性恢复码",
          subtitle: "原有恢复码已全部作废。请立即复制并妥善保存这 8 组新恢复码。",
          codes: res.recovery_codes,
          inform: deps.inform,
        });
      }),
    );

    // Disable TOTP (supports TOTP code OR recovery code)
    const disableDet = node("details", undefined, "inline-edit security-action-box");
    const disablePw = passwordInput("password", "current-password");
    let useRecovery = false;
    const disableFactor = textInput("totp_code", "", "text");
    disableFactor.className = "ds-num";
    disableFactor.required = true;
    const disableFactorLabel = node("span", "6 位动态验证码", "field-title");
    const disableFactorWrap = node("label");
    disableFactorWrap.append(disableFactorLabel, disableFactor);
    const toggleModeBtn = node("button", "改用一次性恢复码", "ghost-btn");
    toggleModeBtn.type = "button";

    const syncDisableMode = () => {
      if (useRecovery) {
        disableFactor.name = "recovery_code";
        disableFactor.inputMode = "text";
        disableFactor.autocomplete = "off";
        disableFactor.removeAttribute("pattern");
        disableFactor.placeholder = "例如 ABCD-EFGH-JKLM";
        disableFactorLabel.textContent = "一次性恢复码";
        toggleModeBtn.textContent = "改用 6 位动态验证码";
      } else {
        disableFactor.name = "totp_code";
        disableFactor.inputMode = "numeric";
        disableFactor.autocomplete = "one-time-code";
        disableFactor.pattern = "[0-9]{6}";
        disableFactor.placeholder = "6 位动态验证码";
        disableFactorLabel.textContent = "6 位动态验证码";
        toggleModeBtn.textContent = "改用一次性恢复码";
      }
    };
    syncDisableMode();
    toggleModeBtn.addEventListener("click", () => {
      useRecovery = !useRecovery;
      disableFactor.value = "";
      syncDisableMode();
      disableFactor.focus();
    });

    const disableForm = node("form");
    const disableSubmit = node("button", "确认停用两步验证", "danger");
    disableSubmit.type = "submit";
    disableForm.append(field("当前密码", disablePw), disableFactorWrap, toggleModeBtn, disableSubmit);
    disableForm.addEventListener("submit", (event) => {
      event.preventDefault();
      void runButton(disableSubmit, deps.inform, async () => {
        const factorVal = disableFactor.value.trim();
        await deps.api("/api/web/totp/disable", "POST", {
          password: disablePw.value,
          ...(useRecovery ? { recovery_code: factorVal } : { totp_code: factorVal }),
        });
        disablePw.value = disableFactor.value = "";
        await deps.onTotpDisabled();
      });
    });

    disableDet.append(
      node("summary", "停用两步验证"),
      node(
        "p",
        "停用后将立即注销全部设备的登录会话，原有恢复码全部作废（账本数据与 PAT 令牌不受影响）。",
        "muted detail",
      ),
      disableForm,
    );

    actionsGrid.append(regenDet, disableDet);
    totpBlock.append(actionsGrid);
  }

  function renderEnrollmentStep(uri: string) {
    totpBlock.replaceChildren();
    const qr = qrcode(0, "M");
    qr.addData(uri);
    qr.make();
    const image = node("img");
    image.alt = "请用验证器扫描此二维码";
    image.src = qr.createDataURL(5);
    const qrWrap = node("div", undefined, "totp-qr-wrap");
    qrWrap.append(image);

    const secret = extractSecretFromOtpAuthUri(uri);
    const secretRow = node("div", undefined, "totp-secret-row");
    if (secret) {
      const secretCode = node("code", secret, "recovery-code ds-num");
      const copySecretBtn = actionBtn("复制密钥", deps.inform, async () => {
        const ok = await copyToClipboard(secret);
        deps.inform(ok ? "验证器手动密钥已复制。" : "复制失败，请手动选中复制。", !ok);
      });
      secretRow.append(node("span", "无法扫码？手动输入密钥：", "muted detail"), secretCode, copySecretBtn);
    }

    const confirmCode = totpCodeInput(true);
    confirmCode.name = "totp_code";
    const enrollActions = node("div", undefined, "actions");
    enrollActions.append(
      actionBtn("取消绑定", deps.inform, async () => {
        renderTotpContent();
      }),
    );

    totpBlock.append(
      node("h3", "扫码绑定验证器"),
      node("p", "请在 10 分钟内使用验证器扫码，输入 6 位动态验证码完成激活；确认后将一次性展示 8 组恢复码。", "muted detail"),
      qrWrap,
      ...(secret ? [secretRow] : []),
      formBlock("确认启用两步验证", [field("6 位动态验证码", confirmCode)], deps.inform, async () => {
        const res = await deps.api<{ ok: boolean; recovery_codes: string[]; remaining_recovery_codes: number }>(
          "/api/web/totp/confirm",
          "POST",
          { totp_code: confirmCode.value.trim() },
        );
        confirmCode.value = "";
        openRecoveryCodesModal({
          title: "两步验证已开启 · 保存 8 组恢复码",
          subtitle: "其他设备的登录会话已自动退出。请立即复制并离线保存这 8 组一次性恢复码。",
          codes: res.recovery_codes,
          inform: deps.inform,
          onConfirmClose: async () => {
            await deps.reload("两步验证已开启，请妥善保管 8 组一次性恢复码。");
          },
        });
      }),
      enrollActions,
    );
  }

  renderTotpContent();
  panel.append(pwBlock, totpBlock);
  return panel;
}

function activeSessionsPanel(initialSessions: SessionSummary[], deps: SettingsUiDeps) {
  const panel = section("活跃设备与会话");
  let currentSessions = sortSessions(initialSessions);

  const head = node("div", undefined, "security-panel-head");
  const titleGroup = node("div", undefined, "security-subhead");
  const countBadge = node("span", "", "badge ds-num");
  titleGroup.append(node("h2", "活跃设备与会话"), countBadge);

  const revokeAllBtn = node("button", "退出全部设备", "danger");
  revokeAllBtn.type = "button";
  revokeAllBtn.addEventListener("click", () => {
    openDangerConfirmModal({
      title: "确认退出全部设备",
      target: `当前账号下的全部 ${currentSessions.length} 台活跃设备（Web 登录会话与 OAuth 授权及移动端会话）`,
      consequence: "所有设备（包含当前浏览器）将立即退出登录，需要重新输入密码验证。",
      fallback: "个人访问令牌（PAT）与 LifeLog 对账令牌不受影响，账本数据完好保留；如需作废令牌请在下方列表单独吊销。",
      confirmLabel: "确认退出全部设备",
      onConfirm: async () => {
        await deps.api("/api/web/sessions/revoke-all", "POST", {});
        await deps.onSessionsRevoked();
      },
    });
  });

  // Replace the default section h2 with structured header row
  panel.replaceChildren();
  head.append(titleGroup, revokeAllBtn);
  panel.append(
    head,
    node(
      "p",
      "Web 浏览器会话为 7 天滑动有效（绝对上限 14 天）；iOS / macOS 原生客户端会话为 30 天滑动有效（绝对上限 90 天）。",
      "muted detail",
    ),
  );

  const list = node("ul", undefined, "session-list");
  panel.append(list);

  async function refreshSessions() {
    const res = await deps.api<{ sessions: SessionSummary[] }>("/api/web/sessions");
    currentSessions = sortSessions(res.sessions);
    renderList();
  }

  function renderList() {
    countBadge.textContent = `共 ${currentSessions.length} 台`;
    list.replaceChildren();
    if (!currentSessions.length) {
      list.append(node("li", "暂无活跃设备会话。", "muted"));
      return;
    }
    for (const session of currentSessions) {
      const platform = resolveSessionPlatform(session);
      const label = resolveDeviceLabel(session);
      const li = node("li", undefined, `session-row${session.is_current ? " is-current" : ""}`);

      const iconBox = node("div", undefined, "session-platform-icon");
      iconBox.append(createPlatformIcon(platform));

      const main = node("div", undefined, "session-main");
      const topLine = node("div", undefined, "session-title-line");
      topLine.append(
        node("strong", label),
        node("span", platformDisplayLabel(platform), "badge"),
        ...(session.is_current ? [node("span", "当前设备", "badge badge-current")] : []),
      );

      const metaLine = node("div", undefined, "session-meta muted detail ds-num");
      const metaParts = [
        `上次活跃 ${session.last_seen_at ? formatDateTime(session.last_seen_at) : "刚刚"}`,
        `登录于 ${formatDateTime(session.created_at)}`,
        `滑动过期 ${formatDateTime(session.expires_at)}`,
        `绝对上限 ${session.absolute_expires_at ? formatDateTime(session.absolute_expires_at) : "—"}`,
      ];
      metaLine.textContent = metaParts.join(" · ");
      main.append(topLine, metaLine);

      const right = node("div", undefined, "session-actions");
      if (session.is_current) {
        right.append(node("span", "当前会话", "muted detail"));
      } else {
        right.append(
          actionBtn(
            "踢出",
            deps.inform,
            async () => {
              await deps.api(`/api/web/sessions/${encodeURIComponent(session.id)}`, "DELETE");
              await refreshSessions();
              deps.inform(`已踢出设备「${label}」。`);
            },
            "danger",
          ),
        );
      }

      li.append(iconBox, main, right);
      list.append(li);
    }
  }

  renderList();
  return panel;
}

function tokensAndDayGrantsPanel(
  initialTokens: SettingsPatToken[],
  initialDayGrants: DayGrantsResponse | null,
  spaces: readonly SettingsSpace[],
  selectedSpace: SettingsSpace | undefined,
  deps: SettingsUiDeps,
) {
  const spaceNames = new Map(spaces.map((s) => [s.id, s.name]));
  const panel = section("API 令牌与单日对账令牌");
  panel.append(
    node(
      "div",
      "安全红线：机器令牌（PAT / OAuth 2.1）永不可提交账单入账（commit）；正式入账仅允许人工在网页端或原生 App 核对确认。",
      "security-redline-banner",
    ),
  );

  // --- Sub-block A: PAT ---
  const patBlock = node("div", undefined, "security-subblock");
  patBlock.append(
    node("h3", "个人访问令牌（PAT）"),
    node(
      "p",
      "供自动化工具（如邮件账单桥接）或 MCP 客户端调用接口。明文令牌仅在创建时展示一次，吊销后立即失效。",
      "muted detail",
    ),
  );

  const tokenList = node("ul", undefined, "token-card-list");

  const nameInput = textInput("name", "");
  nameInput.required = true;
  nameInput.maxLength = 120;
  nameInput.placeholder = "例如：邮件账单自动导入 / AI 助手";

  const scopeSelect = node("select");
  scopeSelect.name = "scope_mode";
  if (selectedSpace) {
    scopeSelect.add(new Option(`自动化导入草稿（仅限「${selectedSpace.name}」）`, "ingest"));
  }
  scopeSelect.add(new Option("完整读写（ledger:read, ledger:write）", "read_write"));
  scopeSelect.add(new Option("仅读取（ledger:read）", "read_only"));
  if (selectedSpace) {
    scopeSelect.add(new Option("单批受限上传草稿（高级）", "draft"));
  }

  const scopeHint = node("p", "", "muted detail");
  const hash = textInput("request_hash", "");
  hash.placeholder = "输入外部工具预览给出的批次校验值";
  const draftHashField = field("单批校验摘要", hash);

  const syncScopeUi = () => {
    const mode = scopeSelect.value;
    const isDraft = mode === "draft";
    hash.required = isDraft;
    draftHashField.hidden = hash.disabled = !isDraft;
    if (!isDraft) hash.value = "";
    if (mode === "ingest") {
      scopeHint.textContent =
        "仅供自动化导入账单草稿、读取映射和预填月度凭证；严禁提交正式入账或读取账本记录。";
    } else if (mode === "read_only") {
      scopeHint.textContent = "仅可查询账本汇总与明细，不可写入或修改任何数据。";
    } else if (mode === "read_write") {
      scopeHint.textContent = "可通过 MCP 或 API 读写账本（仍不可直接提交导入草稿，正式入账仅限人工确认）。";
    } else {
      scopeHint.textContent = "供外部工具单次上传指定草稿批次，不可提交正式账。";
    }
  };
  scopeSelect.onchange = syncScopeUi;
  syncScopeUi();

  const expirySelect = node("select");
  expirySelect.name = "expires_in_days";
  for (const [value, label] of [
    ["", "永不过期"],
    ["7", "7 天"],
    ["30", "30 天"],
    ["90", "90 天"],
    ["365", "365 天"],
  ] as const) {
    expirySelect.add(new Option(label, value));
  }

  function renderPatList(rows: SettingsPatToken[]) {
    tokenList.replaceChildren();
    if (!rows.length) {
      tokenList.append(node("li", "暂无访问令牌。", "muted"));
      return;
    }
    for (const pat of rows) {
      const li = node("li", undefined, "token-card");
      const body = node("div", undefined, "token-card-body");

      const statusKind = pat.revoked_at
        ? { text: "已吊销", cls: "badge badge-danger" }
        : pat.expires_at && Date.parse(pat.expires_at) <= Date.now()
          ? { text: "已过期", cls: "badge badge-muted" }
          : { text: "生效中", cls: "badge badge-gain" };

      const row1 = node("div", undefined, "token-card-row1");
      row1.append(node("strong", pat.name), node("span", statusKind.text, statusKind.cls));

      const row2 = node("div", undefined, "token-card-row2");
      row2.append(node("code", formatTokenPrefixDisplay(pat.token_prefix), "token-prefix ds-num"));
      for (const scope of pat.scopes) {
        row2.append(node("span", SCOPE_LABELS[scope] ?? scope, "badge badge-info"));
      }
      if (pat.bound_space_id) {
        row2.append(node("span", `空间：${spaceNames.get(pat.bound_space_id) ?? "已指定空间"}`, "badge"));
      }

      const row3 = node(
        "div",
        [
          `创建于 ${formatDateTime(pat.created_at)}`,
          `最后使用 ${pat.last_used_at ? formatDateTime(pat.last_used_at) : "尚未使用"}`,
          `过期日 ${pat.expires_at ? formatDateTime(pat.expires_at) : "永不过期"}`,
        ].join(" · "),
        "muted detail ds-num",
      );

      body.append(row1, row2, row3);
      li.append(body);
      if (!pat.revoked_at) {
        const revokeBtn = node("button", "吊销", "danger");
        revokeBtn.type = "button";
        revokeBtn.addEventListener("click", () => {
          openDangerConfirmModal({
            title: "吊销 API 访问令牌",
            target: `访问令牌「${pat.name}」（${formatTokenPrefixDisplay(pat.token_prefix)}）`,
            consequence: "吊销后立即失效且无法恢复，使用该令牌的外部脚本或 MCP 客户端将立即失去访问权限。",
            fallback: "已有账本数据与其他令牌不受影响，可随时创建新令牌替代。",
            confirmLabel: "确认吊销令牌",
            onConfirm: async () => {
              await deps.api("/api/tokens/" + pat.id, "DELETE");
              await refreshPatList();
              deps.inform(`已吊销访问令牌「${pat.name}」。`);
            },
          });
        });
        li.append(revokeBtn);
      }
      tokenList.append(li);
    }
  }

  async function refreshPatList() {
    renderPatList((await deps.api<{ tokens: SettingsPatToken[] }>("/api/tokens")).tokens);
  }

  patBlock.append(
    formBlock(
      "创建令牌",
      [
        field("令牌名称", nameInput),
        field("权限范围", scopeSelect),
        draftHashField,
        field("有效期", expirySelect),
      ],
      deps.inform,
      async (data) => {
        const scopeMode = String(data.get("scope_mode"));
        const scopes: PatScope[] =
          scopeMode === "ingest"
            ? ["imports:ingest"]
            : scopeMode === "draft"
              ? ["imports:draft"]
              : scopeMode === "read_only"
                ? ["ledger:read"]
                : ["ledger:read", "ledger:write"];
        const daysRaw = String(data.get("expires_in_days") ?? "").trim();
        const payload: Record<string, unknown> = {
          name: String(data.get("name") ?? "").trim(),
          scopes,
          ...(scopeMode === "ingest" && selectedSpace ? { space_id: selectedSpace.id } : {}),
          ...(scopeMode === "draft" && selectedSpace
            ? { space_id: selectedSpace.id, request_hash: hash.value.trim() }
            : {}),
          ...(daysRaw ? { expires_in_days: Number(daysRaw) } : {}),
        };
        const created = await deps.api<CreatedPatToken>("/api/tokens", "POST", payload);
        nameInput.value = "";
        hash.value = "";
        await refreshPatList();
        openOneTimeTokenModal({
          title: "访问令牌已创建",
          tokenName: created.name,
          token: created.token,
          inform: deps.inform,
        });
      },
    ),
    scopeHint,
    tokenList,
  );
  renderPatList(initialTokens);
  panel.append(patBlock);

  // --- Sub-block B: Reconciliation Day Grants (`ldg_day_*` + legacy `ldg_day_***`) ---
  if (selectedSpace) {
    const dayBlock = node("div", undefined, "security-subblock");
    const dayHead = node("div", undefined, "security-subhead");
    const dayStatusBadge = node("span", "", "badge");
    dayHead.append(
      node("h3", "单日只读对账令牌（LifeLog）"),
      node("span", `空间：${selectedSpace.name}`, "badge"),
      dayStatusBadge,
    );
    dayBlock.append(
      dayHead,
      node(
        "p",
        "仅允许外部日历或 LifeLog 查询指定日期「是否已记账 / 是否已核清」，绝不暴露金额、分类或商户明细。",
        "muted detail",
      ),
    );

    const base = `/api/spaces/${encodeURIComponent(selectedSpace.id)}/reconciliation/grants`;
    const formSlot = node("div");
    const grantList = node("ul", undefined, "token-card-list");

    const renderDayState = (data: DayGrantsResponse) => {
      dayStatusBadge.textContent = data.enabled ? "已开启接口" : "未开启接口";
      dayStatusBadge.className = data.enabled ? "badge badge-gain" : "badge badge-muted";

      formSlot.replaceChildren();
      if (!data.enabled) {
        formSlot.append(
          node(
            "p",
            "当前实例未开启单日只读对账接口（需在服务端环境变量中配置 RECONCILIATION_DAY_ENABLED=true）。开启后可在此签发令牌。",
            "muted detail",
          ),
        );
      } else {
        const daysInput = textInput("expires_in_days", "30", "number");
        daysInput.min = "1";
        daysInput.max = "30";
        daysInput.required = true;
        formSlot.append(
          formBlock("签发单日只读令牌", [field("有效期（1–30 天）", daysInput)], deps.inform, async () => {
            const days = Number(daysInput.value);
            const created = await deps.api<{ id: string; token: string; token_prefix: string; expires_at: string }>(
              base,
              "POST",
              { expires_in_days: days },
            );
            await refreshDayGrants();
            openOneTimeTokenModal({
              title: "单日只读对账令牌已签发",
              tokenName: `${selectedSpace.name} · 单日只读对账（${days} 天）`,
              token: created.token,
              inform: deps.inform,
            });
          }),
        );
      }

      grantList.replaceChildren();
      if (!data.grants.length) {
        grantList.append(node("li", "当前空间尚未签发单日只读令牌。", "muted"));
        return;
      }
      for (const grant of data.grants) {
        const li = node("li", undefined, "token-card");
        const body = node("div", undefined, "token-card-body");

        const statusKind = grant.revoked_at
          ? { text: "已吊销", cls: "badge badge-danger" }
          : Date.parse(grant.expires_at) <= Date.now()
            ? { text: "已过期", cls: "badge badge-muted" }
            : { text: "生效中", cls: "badge badge-gain" };

        const legacy = isLegacyDayGrantPrefix(grant.token_prefix);
        const row1 = node("div", undefined, "token-card-row1");
        row1.append(
          node("strong", "单日只读对账令牌"),
          node("span", statusKind.text, statusKind.cls),
          ...(legacy ? [node("span", "旧前缀兼容", "badge badge-muted")] : []),
        );

        const row2 = node("div", undefined, "token-card-row2");
        row2.append(
          node("code", formatTokenPrefixDisplay(grant.token_prefix), "token-prefix ds-num"),
          node("span", "单日只读对账", "badge badge-info"),
        );

        const row3 = node(
          "div",
          `创建于 ${formatDateTime(grant.created_at)} · 过期日 ${formatDateTime(grant.expires_at)}`,
          "muted detail ds-num",
        );

        body.append(row1, row2, row3);
        li.append(body);
        if (!grant.revoked_at) {
          const revokeBtn = node("button", "吊销", "danger");
          revokeBtn.type = "button";
          revokeBtn.addEventListener("click", () => {
            openDangerConfirmModal({
              title: "吊销单日只读对账令牌",
              target: `单日只读对账令牌（${formatTokenPrefixDisplay(grant.token_prefix)}）`,
              consequence: "吊销后立即失效，外部同步任务将无法读取该空间单日核对状态。",
              fallback: "账本数据与其他令牌不受影响。",
              confirmLabel: "确认吊销令牌",
              onConfirm: async () => {
                await deps.api(`${base}/${encodeURIComponent(grant.id)}`, "DELETE");
                await refreshDayGrants();
                deps.inform("单日只读对账令牌已吊销。");
              },
            });
          });
          li.append(revokeBtn);
        }
        grantList.append(li);
      }
    };

    async function refreshDayGrants() {
      const data = await deps.api<DayGrantsResponse>(base);
      renderDayState(data);
    }

    if (initialDayGrants) {
      renderDayState(initialDayGrants);
    } else {
      formSlot.append(node("p", "无法读取单日只读对账令牌状态。", "muted detail"));
    }

    dayBlock.append(formSlot, grantList);
    panel.append(dayBlock);
  }

  return panel;
}

export async function buildSettingsPage(params: {
  user: { id: string; display_name: string; is_admin: boolean };
  totpEnabled: boolean;
  remainingRecoveryCodes: number;
  reauthStore: ReauthStateStore;
  spaces: SettingsSpace[];
  selectedSpace: SettingsSpace | undefined;
  defaultSpaceId: string | null;
  section: SettingsSection;
  categoryDirection: CategoryDirection;
  onCategoryDirectionChange: (direction: CategoryDirection) => void;
  deps: SettingsUiDeps;
}): Promise<HTMLElement> {
  const {
    user,
    totpEnabled,
    remainingRecoveryCodes,
    reauthStore,
    spaces,
    selectedSpace,
    defaultSpaceId,
    categoryDirection,
    onCategoryDirectionChange,
    deps,
  } = params;
  let activeSection: SettingsSection = params.section;

  const page = node("div", undefined, "overview settings-page");
  const head = node("div", undefined, "overview-head");
  const titleBlock = node("div");
  titleBlock.append(
    node("h2", "设置", "page-title"),
    node(
      "p",
      selectedSpace
        ? `当前空间：${selectedSpace.name}（${selectedSpace.kind === "personal" ? "个人" : "家庭"} · ${selectedSpace.base_currency}）`
        : "账号安全与令牌设置",
      "muted detail",
    ),
  );
  head.append(titleBlock);

  const subnav = node("nav", undefined, "subnav");
  subnav.setAttribute("aria-label", "设置分区");
  const body = node("div", undefined, "overview-results");
  page.append(head, subnav, body);

  const subTabs: ReadonlyArray<readonly [SettingsSection, string]> = [
    ["accounts", "基础与账户"],
    ["categories", "分类与成员"],
    ["security", "安全与令牌"],
  ];

  const subButtons = new Map<SettingsSection, HTMLButtonElement>();
  let renderSeq = 0;

  function updateSubnavHighlight() {
    for (const [key, btn] of subButtons) {
      btn.className = key === activeSection ? "subnav-tab active" : "subnav-tab";
      btn.setAttribute("aria-current", key === activeSection ? "page" : "false");
    }
  }

  async function renderSection() {
    const seq = ++renderSeq;
    updateSubnavHighlight();
    body.setAttribute("aria-busy", "true");
    body.replaceChildren(node("p", "正在读取设置…", "muted"));
    const base = selectedSpace ? "/api/spaces/" + selectedSpace.id : "";
    const dictDeps = {
      api: deps.api,
      inform: deps.inform,
      reload: deps.reload,
      formatDateTime,
    };

    try {
      if (activeSection === "accounts") {
        const [accountData, transferData] = selectedSpace
          ? await Promise.all([
              deps.api<{ accounts: AccountItem[] }>(base + "/accounts?include_archived=true"),
              deps.api<{ transfers: TransferItem[] }>(base + "/transfers?limit=20"),
            ])
          : [null, null];
        if (seq !== renderSeq) return;

        const panels: HTMLElement[] = [appearancePanel()];
        if (selectedSpace) {
          const spacePanel = section("当前空间信息");
          const metaRow = node("div", undefined, "space-meta");
          metaRow.append(
            node(
              "p",
              `${selectedSpace.name} · ${ROLE_LABEL[selectedSpace.role]} · 本位币 ${selectedSpace.base_currency} · 时区 ${selectedSpace.timezone}`,
              "muted",
            ),
          );
          if (defaultSpaceId !== selectedSpace.id) {
            metaRow.append(
              actionBtn("设为默认空间", deps.inform, async () => {
                await deps.api(base + "/default", "PUT");
                await deps.reload("已设为默认空间。");
              }),
            );
          }
          spacePanel.append(metaRow);
          if (selectedSpace.role === "owner") spacePanel.append(spaceSettingsForm(selectedSpace, deps));

          const householdTools = node("div", undefined, "space-extras");
          const createDet = node("details", undefined, "inline-edit");
          createDet.append(node("summary", "+ 创建家庭空间"), spaceSettingsForm(undefined, deps));
          const joinDet = node("details", undefined, "inline-edit");
          joinDet.append(node("summary", "使用邀请码加入家庭空间"), deps.buildJoinForm());
          householdTools.append(createDet, joinDet);
          spacePanel.append(householdTools);
          panels.push(spacePanel);
          if (selectedSpace.role === "owner") panels.push(exportPanel(base, deps));
        }

        if (selectedSpace && accountData) {
          panels.push(accountsPanel(selectedSpace, accountData.accounts, dictDeps));
        }
        if (selectedSpace && accountData && transferData) {
          panels.push(transfersPanel(selectedSpace, accountData.accounts, transferData.transfers, dictDeps));
        }
        const personal = spaces.find(space => space.kind === "personal");
        if (selectedSpace?.kind === "household" && selectedSpace.role === "owner" && personal) {
          panels.push(dissolvePanel(base, personal.id, deps));
        }
        body.replaceChildren(...panels);
      } else if (activeSection === "categories") {
        const household = selectedSpace?.kind === "household";
        const owner = selectedSpace?.role === "owner";
        const [categoryData, incomeCategories, beneficiaryData, membersRes, householdInvites, signupInvites] =
          await Promise.all([
            selectedSpace
              ? deps.api<{ tree: CategoryTreeItem[] }>(base + "/categories?direction=expense&include_archived=true")
              : null,
            selectedSpace
              ? deps.api<{ tree: CategoryTreeItem[] }>(base + "/categories?direction=income&include_archived=true")
              : null,
            selectedSpace
              ? deps.api<{ beneficiaries: BeneficiaryItem[] }>(base + "/beneficiaries?include_archived=true")
              : null,
            household ? deps.api<{ members: SettingsMember[] }>(base + "/members") : null,
            household && owner ? deps.api<{ invites: SettingsInvite[] }>(base + "/invites") : null,
            user.is_admin ? deps.api<{ invites: SettingsInvite[] }>("/api/admin/invites") : null,
          ]);
        if (seq !== renderSeq) return;

        const panels: HTMLElement[] = [];
        if (selectedSpace && categoryData && incomeCategories) {
          panels.push(
            categoriesPanel(
              selectedSpace,
              { expense: categoryData.tree, income: incomeCategories.tree },
              categoryDirection,
              onCategoryDirectionChange,
              dictDeps,
            ),
          );
        }
        if (selectedSpace && beneficiaryData && categoryData) {
          panels.push(
            beneficiariesPanel(
              selectedSpace,
              beneficiaryData.beneficiaries,
              membersRes?.members ?? [{ user_id: user.id, display_name: user.display_name }],
              categoryData.tree,
              dictDeps,
            ),
          );
        }
        if (selectedSpace && membersRes) {
          panels.push(membersPanel(selectedSpace, membersRes.members, user.id, deps));
        }
        if (selectedSpace && householdInvites) {
          panels.push(invitePanel("家庭空间邀请码", base + "/invites", householdInvites.invites, true, deps));
        }
        if (signupInvites) {
          panels.push(invitePanel("新用户注册邀请码", "/api/admin/invites", signupInvites.invites, false, deps));
        }
        body.replaceChildren(...panels);
      } else {
        const [sessionsRes, pats, dayGrants] = await Promise.all([
          deps.api<{ sessions: SessionSummary[] }>("/api/web/sessions"),
          deps.api<{ tokens: SettingsPatToken[] }>("/api/tokens"),
          selectedSpace
            ? deps
                .api<DayGrantsResponse>(`/api/spaces/${encodeURIComponent(selectedSpace.id)}/reconciliation/grants`)
                .catch(() => null)
            : Promise.resolve(null),
        ]);
        if (seq !== renderSeq) return;
        const panels: HTMLElement[] = [
          reauthStatusBar(reauthStore, deps),
          loginAndTotpPanel(user, totpEnabled, remainingRecoveryCodes, deps),
          activeSessionsPanel(sessionsRes.sessions, deps),
          tokensAndDayGrantsPanel(pats.tokens, dayGrants, spaces, selectedSpace, deps),
        ];
        body.replaceChildren(...panels);
      }
    } catch (error) {
      if (seq === renderSeq) {
        body.replaceChildren(
          node("p", error instanceof Error ? error.message : "读取设置失败，请刷新重试。", "tone-loss"),
        );
      }
    } finally {
      if (seq === renderSeq) body.setAttribute("aria-busy", "false");
    }
  }

  for (const [key, label] of subTabs) {
    const btn = node("button", label, "subnav-tab");
    btn.type = "button";
    btn.addEventListener("click", () => {
      if (activeSection === key) return;
      activeSection = key;
      deps.onSectionChange(key);
      void renderSection();
    });
    subButtons.set(key, btn);
    subnav.append(btn);
  }

  await renderSection();
  return page;
}
