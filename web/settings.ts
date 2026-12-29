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

interface DayGrantItem {
  id: string;
  created_at: string;
  expires_at: string;
  revoked_at: string | null;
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
  onSelectSpace(spaceId: string): Promise<void>;
  onSectionChange(section: SettingsSection): void;
  onPasswordChanged(nextCsrfToken: string): void;
  onSessionsRevoked(): Promise<void>;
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

function passwordAndSessionsPanel(totpEnabled: boolean, deps: SettingsUiDeps) {
  const panel = section("密码与登录设备");
  panel.append(
    node(
      "p",
      "修改密码后会立即注销其他设备的 Web 登录会话与 OAuth 授权（当前浏览器保持登录）；个人访问令牌（PAT）与 LifeLog 对账令牌不受影响，如需作废请在下方列表单独吊销。",
      "muted",
    ),
  );

  const currentPw = passwordInput("current_password", "current-password");
  const newPw = passwordInput("new_password", "new-password");
  const confirmPw = passwordInput("confirm_password", "new-password");
  const code = totpCodeInput(true);

  const fields: HTMLElement[] = [
    field("当前密码", currentPw),
    field("新密码（至少 12 位）", newPw),
    field("确认新密码", confirmPw),
    ...(totpEnabled ? [field("动态验证码", code)] : []),
  ];

  const pwForm = formBlock("修改密码", fields, deps.inform, async () => {
    if (newPw.value !== confirmPw.value) {
      throw new Error("两次输入的新密码不一致。");
    }
    if (newPw.value === currentPw.value) {
      throw new Error("新密码不能与当前密码相同。");
    }
    const payload: Record<string, unknown> = {
      current_password: currentPw.value,
      new_password: newPw.value,
      ...(totpEnabled ? { code: code.value.trim() } : {}),
    };
    const res = await deps.api<{ ok: boolean; csrf_token: string }>("/api/web/password", "POST", payload);
    currentPw.value = newPw.value = confirmPw.value = code.value = "";
    deps.onPasswordChanged(res.csrf_token);
    deps.inform("密码已修改，其他设备的 Web 登录会话与 OAuth 授权已失效；PAT 与 LifeLog 对账令牌需在下方单独吊销。");
  });

  const revokeBox = node("div", undefined, "danger-zone");
  const revokeText = node("div");
  revokeText.append(
    node("strong", "注销全部 Web 会话与 OAuth 授权"),
    node(
      "p",
      "将立即注销所有设备的 Web 登录会话与 OAuth 授权（当前浏览器也会退出）；个人访问令牌（PAT）与 LifeLog 对账令牌不受影响，如需作废请在下方列表单独吊销。",
      "muted detail",
    ),
  );
  const revokeBtn = actionBtn(
    "注销全部 Web 会话与 OAuth 授权",
    deps.inform,
    async () => {
      if (
        !window.confirm(
          "确认注销所有设备的 Web 登录会话与 OAuth 授权？当前浏览器将退出登录；个人访问令牌（PAT）与 LifeLog 对账令牌不受影响，如需作废请在下方列表单独吊销。",
        )
      ) {
        return;
      }
      await deps.api("/api/web/sessions/revoke-all", "POST", {});
      await deps.onSessionsRevoked();
    },
    "danger",
  );
  revokeBox.append(revokeText, revokeBtn);

  panel.append(pwForm, revokeBox);
  return panel;
}

function totpPanel(enabled: boolean, deps: SettingsUiDeps) {
  const panel = section("两步验证 · " + (enabled ? "已开启" : "未开启"));
  const password = passwordInput("password", "current-password");
  const code = totpCodeInput(true);
  const fields = [field("当前密码", password), ...(enabled ? [field("动态验证码", code)] : [])];

  panel.append(
    node(
      "p",
      enabled
        ? "关闭后所有浏览器都会退出登录，原恢复码将立即失效。"
        : "使用手机验证器扫码绑定。开启后每次登录和修改密码都需要输入 6 位动态验证码。",
      "muted",
    ),
    formBlock(enabled ? "关闭两步验证" : "开始绑定", fields, deps.inform, async () => {
      if (enabled) {
        await deps.api("/api/web/totp/disable", "POST", { password: password.value, code: code.value });
        location.replace("/");
        return;
      }
      const { uri, recovery } = await deps.api<{ uri: string; recovery: string }>("/api/web/totp/start", "POST", {
        password: password.value,
      });
      password.value = "";
      const qr = qrcode(0, "M");
      qr.addData(uri);
      qr.make();
      const image = node("img");
      image.alt = "请用验证器扫描此二维码";
      image.src = qr.createDataURL(5);
      const saved = textInput("saved", "yes", "checkbox");
      saved.required = true;
      const recoveryText = node("code", recovery, "recovery-code");
      panel.replaceChildren(
        node("h2", "绑定验证器"),
        node("p", "请在 10 分钟内扫码并输入验证码。不要将二维码或恢复码分享给他人。", "muted"),
        image,
        node("p", "请妥善保存下方一次性恢复码，离开此页后无法再次查看："),
        recoveryText,
        formBlock(
          "确认开启",
          [field("我已保存恢复码", saved), field("6 位动态验证码", code)],
          deps.inform,
          async () => {
            await deps.api("/api/web/totp/confirm", "POST", { code: code.value });
            panel.replaceChildren();
            await deps.reload("两步验证已开启。");
          },
        ),
        actionBtn("取消", deps.inform, async () => {
          panel.replaceWith(totpPanel(false, deps));
        }),
      );
    }),
  );
  return panel;
}

function patPanel(
  initialTokens: SettingsPatToken[],
  spaces: readonly SettingsSpace[],
  selectedSpace: SettingsSpace | undefined,
  deps: SettingsUiDeps,
) {
  const spaceNames = new Map(spaces.map((s) => [s.id, s.name]));
  const panel = section("API 访问令牌（PAT）");
  panel.append(
    node(
      "p",
      "供自动化工具（如邮件账单桥接）或 MCP 客户端调用接口。令牌仅在创建时展示一次，吊销后立即失效。",
      "muted",
    ),
  );

  const tokenList = node("ul", undefined, "record-list");
  const generated = node("div", undefined, "generated");
  generated.hidden = true;
  generated.setAttribute("role", "status");
  let revealedTokenId: string | null = null;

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
      scopeHint.textContent = "可通过 MCP 或 API 读写账本（仍不可直接提交导入草稿，正式入账仅限网页端确认）。";
    } else {
      scopeHint.textContent = "供外部工具单次上传指定草稿批次，不可提交正式账。";
    }
  };
  scopeSelect.onchange = syncScopeUi;
  syncScopeUi();

  const expirySelect = node("select");
  expirySelect.name = "expires_in_days";
  for (const [value, label] of [
    ["", "长期有效"],
    ["7", "7 天"],
    ["30", "30 天"],
    ["90", "90 天"],
    ["365", "365 天"],
  ] as const) {
    expirySelect.add(new Option(label, value));
  }

  function clearRevealed() {
    revealedTokenId = null;
    generated.replaceChildren();
    generated.hidden = true;
  }

  function renderList(rows: SettingsPatToken[]) {
    tokenList.replaceChildren();
    if (!rows.length) {
      tokenList.append(node("li", "暂无访问令牌。", "muted"));
      return;
    }
    for (const pat of rows) {
      const row = node("li");
      const summary = node("div");
      const status = pat.revoked_at
        ? "已吊销"
        : pat.expires_at && Date.parse(pat.expires_at) <= Date.now()
          ? "已过期"
          : "生效中";
      const scopeText = pat.scopes.map((s) => SCOPE_LABELS[s] ?? s).join(" + ");
      const boundText = pat.bound_space_id ? `绑定空间：${spaceNames.get(pat.bound_space_id) ?? "已指定空间"}` : "";
      const expiryText = pat.expires_at ? `到期 ${formatDateTime(pat.expires_at)}` : "长期有效";
      const lastUsedText = pat.last_used_at ? `最近使用 ${formatDateTime(pat.last_used_at)}` : "尚未使用";
      summary.append(
        node("strong", `${pat.name} · ${status}`),
        node(
          "span",
          [pat.token_prefix + "…", scopeText, boundText, expiryText, lastUsedText].filter(Boolean).join(" · "),
          "muted detail",
        ),
      );
      row.append(summary);
      if (!pat.revoked_at) {
        row.append(
          actionBtn(
            "吊销",
            deps.inform,
            async () => {
              if (!window.confirm(`吊销令牌「${pat.name}」？吊销令牌后立即失效，使用该令牌的工具将无法访问。`)) return;
              await deps.api("/api/tokens/" + pat.id, "DELETE");
              if (revealedTokenId === pat.id) clearRevealed();
              await refreshList();
              deps.inform("访问令牌已吊销并立即失效。");
            },
            "danger",
          ),
        );
      }
      tokenList.append(row);
    }
  }

  async function refreshList() {
    renderList((await deps.api<{ tokens: SettingsPatToken[] }>("/api/tokens")).tokens);
  }

  panel.append(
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
        revealedTokenId = created.id;
        const value = textInput("new_pat", created.token);
        value.readOnly = true;
        generated.replaceChildren(
          field("新令牌（仅展示一次，离开此页后无法查看）", value),
          actionBtn("复制", deps.inform, async () => {
            value.select();
            if (navigator.clipboard) {
              await navigator.clipboard.writeText(created.token);
              deps.inform("访问令牌已复制。");
            }
          }),
          actionBtn("隐藏", deps.inform, async () => clearRevealed()),
        );
        generated.hidden = false;
        value.focus();
        value.select();
        await refreshList();
        deps.inform("访问令牌已创建，请立即复制保存。");
      },
    ),
    scopeHint,
    generated,
    tokenList,
  );

  renderList(initialTokens);
  return panel;
}

function lifeLogDayGrantPanel(space: SettingsSpace, deps: SettingsUiDeps) {
  const details = node("details", undefined, "panel");
  const summary = node("summary", "LifeLog 单日只读对账令牌（默认关闭，可选）");
  details.append(summary);

  const body = node("div", undefined, "day-grant-body");
  body.append(
    node(
      "p",
      "签发后，外部日历或 LifeLog 仅可查询指定日期「是否已记账 / 是否已核清」，绝不暴露任何金额、分类或商户明细。",
      "muted",
    ),
  );

  const statusRegion = node("div");
  const generated = node("div", undefined, "generated");
  generated.hidden = true;
  generated.setAttribute("role", "status");
  const list = node("ul", undefined, "record-list");
  let loaded = false;
  let revealedId: string | null = null;

  const base = `/api/spaces/${encodeURIComponent(space.id)}/reconciliation/grants`;

  async function refresh() {
    statusRegion.replaceChildren(node("p", "正在读取单日对账令牌状态…", "muted detail"));
    try {
      const data = await deps.api<DayGrantsResponse>(base);
      loaded = true;
      renderState(data);
    } catch (error) {
      statusRegion.replaceChildren(
        node("p", error instanceof Error ? error.message : "读取单日对账令牌状态失败。", "tone-loss"),
      );
    }
  }

  function renderState(data: DayGrantsResponse) {
    statusRegion.replaceChildren();
    if (!data.enabled) {
      statusRegion.append(
        node(
          "p",
          "当前实例未开启单日只读对账接口（需在服务端环境变量中配置 RECONCILIATION_DAY_ENABLED=true）。开启后可在此签发令牌。",
          "review-block-hint",
        ),
      );
    } else {
      const daysInput = textInput("expires_in_days", "30", "number");
      daysInput.min = "1";
      daysInput.max = "30";
      daysInput.required = true;
      statusRegion.append(
        formBlock("签发单日只读令牌", [field("有效期（1–30 天）", daysInput)], deps.inform, async () => {
          const days = Number(daysInput.value);
          const created = await deps.api<{ id: string; token: string; expires_at: string }>(base, "POST", {
            expires_in_days: days,
          });
          revealedId = created.id;
          const value = textInput("new_day_grant", created.token);
          value.readOnly = true;
          generated.replaceChildren(
            field("新单日只读令牌（仅展示一次，离开此页后无法查看）", value),
            actionBtn("复制", deps.inform, async () => {
              value.select();
              if (navigator.clipboard) {
                await navigator.clipboard.writeText(created.token);
                deps.inform("单日只读令牌已复制。");
              }
            }),
            actionBtn("隐藏", deps.inform, async () => {
              revealedId = null;
              generated.replaceChildren();
              generated.hidden = true;
            }),
          );
          generated.hidden = false;
          value.focus();
          value.select();
          await refresh();
          deps.inform("单日只读对账令牌已签发。");
        }),
      );
    }

    list.replaceChildren();
    if (!data.grants.length) {
      list.append(node("li", "当前空间尚未签发单日只读令牌。", "muted"));
    } else {
      for (const grant of data.grants) {
        const li = node("li");
        const status = grant.revoked_at
          ? "已吊销"
          : Date.parse(grant.expires_at) <= Date.now()
            ? "已过期"
            : "生效中";
        const info = node("div");
        info.append(
          node("strong", `单日只读令牌 · ${status}`),
          node(
            "span",
            `签发于 ${formatDateTime(grant.created_at)} · 到期 ${formatDateTime(grant.expires_at)}`,
            "muted detail",
          ),
        );
        li.append(info);
        if (!grant.revoked_at) {
          li.append(
            actionBtn(
              "吊销",
              deps.inform,
              async () => {
                if (!window.confirm("吊销该单日只读对账令牌？吊销令牌后立即失效。")) return;
                await deps.api(`${base}/${encodeURIComponent(grant.id)}`, "DELETE");
                if (revealedId === grant.id) {
                  revealedId = null;
                  generated.replaceChildren();
                  generated.hidden = true;
                }
                await refresh();
                deps.inform("单日只读令牌已吊销。");
              },
              "danger",
            ),
          );
        }
        list.append(li);
      }
    }
  }

  details.addEventListener("toggle", () => {
    if (details.open && !loaded) void refresh();
  });

  body.append(statusRegion, generated, list);
  details.append(body);
  return details;
}

export async function buildSettingsPage(params: {
  user: { id: string; display_name: string; is_admin: boolean };
  totpEnabled: boolean;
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
    ["security", "安全与 API 令牌"],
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
        const pats = await deps.api<{ tokens: SettingsPatToken[] }>("/api/tokens");
        if (seq !== renderSeq) return;
        const panels: HTMLElement[] = [
          passwordAndSessionsPanel(totpEnabled, deps),
          totpPanel(totpEnabled, deps),
          patPanel(pats.tokens, spaces, selectedSpace, deps),
          ...(selectedSpace ? [lifeLogDayGrantPanel(selectedSpace, deps)] : []),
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
