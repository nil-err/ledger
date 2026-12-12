import { node, field, textInput } from "./ui";
import { buildMonthlyPage, MONTHLY_ERRORS } from "./monthly";
import { buildImportsPage, IMPORT_ERRORS } from "./imports";
import { ATTACHMENT_ERRORS } from "./attachments";
import {
  accountsPanel,
  beneficiariesPanel,
  categoriesPanel,
  DICTIONARY_ERRORS,
  transfersPanel,
  type AccountItem,
  type BeneficiaryItem,
  type CategoryDirection,
  type CategoryTreeItem,
  type TransferItem,
} from "./dictionaries";
import {
  buildOverviewPage,
  createDefaultOverviewFilters,
  OVERVIEW_ERRORS,
  type OverviewFilterState,
} from "./overview";
import {
  buildReimbursementsPage,
  REIMBURSEMENT_ERRORS,
  type OrderItemCandidate,
} from "./reimbursements";
import { buildReviewPage, REVIEW_ERRORS, type ReviewQueueResponse } from "./review";

interface Space {
  id: string;
  kind: "personal" | "household";
  name: string;
  timezone: string;
  base_currency: string;
  base_currency_locked: number;
  role: Role;
}

type Role = "owner" | "member";
type Provider = "github" | "google";
type Scope = "imports:draft" | "ledger:read" | "ledger:write";
interface Member { user_id: string; display_name: string; role: Role }
interface Invite {
  id: string;
  role: Role;
  max_uses: number;
  used_count: number;
  expires_at: string;
  revoked_at: string | null;
}
interface PatToken {
  id: string;
  name: string;
  token_prefix: string;
  scopes: Scope[];
  expires_at: string | null;
  last_used_at: string | null;
  revoked_at: string | null;
  created_at: string;
}
interface CreatedPatToken extends PatToken {
  token: string;
}
interface Me {
  user: { id: string; display_name: string; is_admin: boolean };
  default_space_id: string | null;
  csrf_token: string;
  spaces: Space[];
}
interface AuthOptions { initialized: boolean; bootstrap_available: boolean; providers: Provider[] }

const content = document.querySelector<HTMLElement>("#content")!;
const nav = document.querySelector<HTMLElement>("#nav")!;
const account = document.querySelector<HTMLElement>("#account")!;
const notice = document.querySelector<HTMLElement>("#notice")!;
const roleLabel: Record<Role, string> = { owner: "所有者", member: "成员" };
const providerLabel: Record<Provider, string> = { github: "GitHub", google: "Google" };
const errors = new Map(Object.entries({
  invalid_bootstrap_secret: "引导密钥无效。请核对部署配置后重试。",
  bootstrap_closed: "管理员已经初始化。请返回后登录。",
  bootstrap_disabled: "管理员引导已停用。",
  bootstrap_required: "请先初始化管理员。",
  invite_required: "首次注册需要邀请码。",
  invite_unavailable: "邀请码不可用。请向签发者核对或索取新码。",
  invalid_invite_code: "邀请码格式有误。请粘贴完整的内容。",
  oauth_provider_disabled: "此登录方式已停用，请选择其他登录方式。",
  oauth_login_cancelled: "已取消登录，可以重新开始。",
  oauth_provider_error: "无法完成第三方登录。请稍后重试。",
  invalid_oauth_state: "登录请求已失效。请从设置页重新开始。",
  invalid_oauth_nonce: "无法验证本次登录。请重新开始。",
  identity_already_registered: "此身份已注册，请直接登录。",
  invalid_timezone: "请输入有效的 IANA 时区名称，例如 Asia/Shanghai。",
  invalid_base_currency: "本位币使用三个大写字母，例如 CNY。",
  invalid_space_name: "请输入 1–120 个字符的空间名称。",
  invalid_invite_expiration: "到期时间必须晚于当前时间。",
  invalid_max_uses: "使用上限必须为正整数。",
  session_required: "会话已失效。请刷新页面并重新登录。",
  space_access_required: "当前空间不可用，或你缺少操作权限。",
  space_access_changed: "空间或成员权限已变化。请刷新页面。",
  space_changed_or_last_owner: "无法修改此成员。家庭空间必须保留至少一位所有者。",
  space_changed_or_currency_locked: "空间状态已变化或本位币已锁定。请刷新后重试。",
  invite_or_access_changed: "邀请码或成员权限已变化。请刷新后重试。",
  invalid_pat_name: "请输入 1–120 个字符的令牌名称。",
  invalid_pat_scopes: "请选择有效的令牌权限范围。",
  invalid_pat_expiration: "令牌过期时间无效或早于当前时间。",
  pat_not_found: "未找到该个人访问令牌。",
  credential_not_allowed: "此接口仅允许通过网页会话访问。",
  ...DICTIONARY_ERRORS,
  ...OVERVIEW_ERRORS,
  ...REIMBURSEMENT_ERRORS,
  ...ATTACHMENT_ERRORS,
  ...REVIEW_ERRORS,
  ...IMPORT_ERRORS,
  ...MONTHLY_ERRORS,
}));
const dateTime = new Intl.DateTimeFormat("zh-CN", { dateStyle: "medium", timeStyle: "short" });

class ApiError extends Error {
  constructor(readonly status: number, readonly code: string, readonly conflicts?: { type: string; id: string }[]) {
    super(errors.get(code) ?? "操作失败，请刷新页面或稍后重试。");
  }
}

type ActiveTab = "overview" | "imports" | "monthly" | "review" | "reimbursements" | "settings";

let me: Me | null = null;
let selectedId: string | null = null;
let activeTab: ActiveTab = "overview";
let reviewPeriod: { space: string; month: string } | null = null;
let reviewBadgeCount: number | null = null;
let reviewBadgeSeq = 0;
const categoryDirectionBySpace = new Map<string, CategoryDirection>();
const overviewFiltersBySpace = new Map<string, OverviewFilterState>();

async function api<T>(path: string, method = "GET", body?: object, idempotencyKey?: string): Promise<T> {
  const headers = new Headers({ Accept: "application/json" });
  if (body !== undefined) headers.set("Content-Type", "application/json");
  if (idempotencyKey) headers.set("Idempotency-Key", idempotencyKey);
  if (method !== "GET" && me) headers.set("X-CSRF-Token", me.csrf_token);
  const response = await fetch(path, { method, headers, ...(body === undefined ? {} : { body: JSON.stringify(body) }) });
  if (!response.ok) {
    const result = await response.json().catch(() => ({}));
    throw new ApiError(response.status, result.error ?? "", result.conflicts);
  }
  return response.status === 204 ? undefined as T : response.json();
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

function form(buttonLabel: string, fields: HTMLElement[], run: (values: FormData) => Promise<void>) {
  const element = node("form");
  const submit = node("button", buttonLabel, "primary");
  submit.type = "submit";
  element.append(...fields, submit);
  element.addEventListener("submit", (event) => {
    event.preventDefault();
    const body = new FormData(element);
    void act(submit, () => run(body));
  });
  return element;
}

function section(title: string, className = "") {
  const element = node("section", undefined, className);
  element.append(node("h2", title));
  return element;
}

function signIn(options: AuthOptions, joining = false) {
  const setup = !options.initialized;
  const panel = section(joining ? "加入家庭空间" : setup ? "初始化管理员" : "登录 Ledger", joining ? "panel" : "panel sign-in");
  if (setup && !options.bootstrap_available) {
    panel.append(node("p", "请由部署者配置引导密钥，再刷新此页。"));
    return panel;
  }
  if (!options.providers.length) {
    panel.append(node("p", "请由部署者启用 GitHub 或 Google 登录。"));
    return panel;
  }

  const provider = node("select");
  provider.name = "provider";
  for (const value of options.providers) {
    const option = node("option", providerLabel[value]);
    option.value = value;
    provider.append(option);
  }
  const credential = textInput(setup ? "secret" : "invite_code", "", "password");
  credential.autocomplete = "off";
  credential.required = setup || joining;
  const credentialLabel = setup ? "部署引导密钥" : joining ? "家庭空间邀请码" : "邀请码（首次注册时填写）";
  panel.append(form(setup ? "初始化并登录" : joining ? "验证身份并加入" : "继续登录", [
    field("登录方式", provider),
    field(credentialLabel, credential),
  ], async (values) => {
    const raw = String(values.get(credential.name));
    const { authorization_url } = await api<{ authorization_url: string }>(
      setup ? "/api/auth/bootstrap" : "/api/auth/login", "POST",
      { provider: values.get("provider"), [credential.name]: setup ? raw : raw.trim() || null },
    );
    credential.value = "";
    window.location.assign(authorization_url);
  }));
  return panel;
}

function spaceForm(space?: Space) {
  const name = textInput("name", space?.name ?? "");
  name.required = true;
  name.maxLength = 120;
  const timezone = textInput("timezone", space?.timezone ?? "Asia/Shanghai");
  timezone.required = true;
  const currency = textInput("base_currency", space?.base_currency ?? "CNY");
  currency.required = true;
  currency.pattern = "[A-Z]{3}";
  currency.maxLength = 3;
  currency.readOnly = space?.base_currency_locked === 1;
  return form(space ? "保存空间设置" : "创建家庭空间", [
    field("名称", name),
    field("时区（IANA）", timezone),
    field(currency.readOnly ? "本位币（已锁定）" : "本位币", currency),
  ], async (values) => {
    const settings = Object.fromEntries(values);
    if (space) {
      await api("/api/spaces/" + space.id, "PATCH", settings);
      await reload("空间设置已保存。");
    } else {
      const created = await api<{ id: string }>("/api/spaces", "POST", settings);
      selectedId = created.id;
      await reload("家庭空间已创建。");
    }
  });
}

function membersPanel(space: Space, members: Member[]) {
  const panel = section("成员", "panel");
  const list = node("ul", undefined, "record-list");
  const base = "/api/spaces/" + space.id;
  const ownerCount = members.filter((member) => member.role === "owner").length;
  for (const member of members) {
    const self = member.user_id === me?.user.id;
    const protect = member.role === "owner" && ownerCount === 1;
    const row = node("li");
    const person = node("div");
    person.append(node("strong", member.display_name + (self ? "（你）" : "")),
      node("span", roleLabel[member.role], "muted detail"));
    row.append(person);
    if (space.role === "owner" && !protect) {
      const controls = node("div", undefined, "actions");
      const path = base + "/members/" + member.user_id;
      const role = member.role === "owner" ? "member" : "owner";
      controls.append(action("设为" + roleLabel[role], async () => {
        await api(path, "PATCH", { role });
        await reload("成员角色已更新。");
      }));
      if (!self) controls.append(action("移除", async () => {
        if (!window.confirm("移除成员「" + member.display_name + "」？")) return;
        await api(path, "DELETE");
        await reload("成员已移除。");
      }, "danger"));
      row.append(controls);
    }
    list.append(row);
  }
  panel.append(list);
  if (space.role === "owner" && ownerCount === 1) {
    panel.append(node("p", "退出前，请先将另一位成员设为所有者。", "muted"));
  } else {
    panel.append(action("退出此空间", async () => {
      if (!window.confirm("退出「" + space.name + "」？")) return;
      await api(base + "/leave", "POST");
      await reload("已退出空间。");
    }, "danger"));
  }
  return panel;
}

function localDateTime(future: Date): string {
  const local = new Date(future.getTime() - future.getTimezoneOffset() * 60_000);
  return local.toISOString().slice(0, 16);
}

function invitePanel(title: string, path: string, invites: Invite[], household: boolean) {
  const panel = section(title, "panel");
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
    const option = node("option", roleLabel[value]);
    option.value = value;
    role.append(option);
  }

  function renderList(rows: Invite[]) {
    inviteList.replaceChildren();
    if (!rows.length) inviteList.append(node("li", "暂无邀请码", "muted"));
    for (const invite of rows) {
      const row = node("li");
      const summary = node("div");
      const status = invite.revoked_at ? "已吊销" : Date.parse(invite.expires_at) <= Date.now() ? "已过期"
        : invite.used_count === invite.max_uses ? "已用尽" : "可使用";
      const target = household ? roleLabel[invite.role] : "注册";
      summary.append(node("strong", target + " · " + status),
        node("span", `已用 ${invite.used_count} / ${invite.max_uses} · 到期 ${dateTime.format(new Date(invite.expires_at))}`, "muted detail"));
      row.append(summary);
      if (!invite.revoked_at) row.append(action("吊销", async () => {
        await api(path + "/" + invite.id, "DELETE");
        generated.replaceChildren();
        generated.hidden = true;
        await refreshList();
        inform("邀请码已吊销。");
      }, "danger"));
      inviteList.append(row);
    }
  }

  async function refreshList() {
    renderList((await api<{ invites: Invite[] }>(path)).invites);
  }

  panel.append(form("生成邀请码", [
    field("可使用次数", max),
    field("到期时间（本机时区）", expires),
    ...(household ? [field("加入角色", role)] : []),
  ], async (data) => {
    const { code } = await api<{ code: string }>(path, "POST", {
      max_uses: Number(data.get("max_uses")),
      expires_at: new Date(String(data.get("expires_at"))).toISOString(),
      role: household ? data.get("role") : "member",
    });
    const value = textInput("new_code", code);
    value.readOnly = true;
    generated.replaceChildren(field("新邀请码（离开此页后无法查看）", value), action("复制", async () => {
      value.select();
      if (navigator.clipboard) {
        await navigator.clipboard.writeText(code);
        inform("邀请码已复制。");
      }
    }));
    generated.hidden = false;
    value.focus();
    value.select();
    await refreshList();
  }), generated, inviteList);
  renderList(invites);
  return panel;
}

function patPanel(initialTokens: PatToken[], spaceId?: string) {
  const panel = section("个人访问令牌（PAT）", "panel");
  panel.append(node("p", "用于本地 CLI、脚本或快捷指令通过 Bearer Token 访问无状态 MCP 网关（POST /mcp）。令牌仅绑定当前用户身份，每次调用实时校验空间成员资格。", "muted"));

  const tokenList = node("ul", undefined, "record-list");
  const generated = node("div", undefined, "generated");
  generated.hidden = true;
  generated.setAttribute("role", "status");
  let revealedTokenId: string | null = null;

  const nameInput = textInput("name", "");
  nameInput.required = true;
  nameInput.maxLength = 120;
  nameInput.placeholder = "例如：本地 CLI / 快捷指令";

  const scopeSelect = node("select");
  scopeSelect.name = "scope_mode";
  for (const [value, label] of [
    ["read_write", "读写（ledger:read, ledger:write）"],
    ["read_only", "仅读取（ledger:read）"],
  ] as const) {
    const option = node("option", label);
    option.value = value;
    scopeSelect.append(option);
  }

  const hash = textInput("request_hash", "");
  const approval = field("逐批批准 · " + location.origin + " · 空间 " + spaceId + " · 填入本次预览的 request_hash", hash);
  approval.hidden = true;
  hash.disabled = true;
  if (spaceId) scopeSelect.add(new Option("仅上传本批草稿（imports:draft）", "draft"));
  scopeSelect.onchange = () => {
    hash.required = scopeSelect.value === "draft";
    approval.hidden = hash.disabled = !hash.required;
    hash.value = "";
  };

  const expirySelect = node("select");
  expirySelect.name = "expires_in_days";
  for (const [value, label] of [
    ["", "长期有效（不过期）"],
    ["7", "7 天"],
    ["30", "30 天"],
    ["90", "90 天"],
    ["365", "365 天"],
  ] as const) {
    const option = node("option", label);
    option.value = value;
    expirySelect.append(option);
  }

  function clearRevealed() {
    revealedTokenId = null;
    generated.replaceChildren();
    generated.hidden = true;
  }

  function renderList(rows: PatToken[]) {
    tokenList.replaceChildren();
    if (!rows.length) tokenList.append(node("li", "暂无个人访问令牌", "muted"));
    for (const pat of rows) {
      const row = node("li");
      const summary = node("div");
      const status = pat.revoked_at
        ? "已吊销"
        : pat.expires_at && Date.parse(pat.expires_at) <= Date.now()
          ? "已过期"
          : "生效中";
      const expiryText = pat.expires_at ? `到期 ${dateTime.format(new Date(pat.expires_at))}` : "长期有效";
      const lastUsedText = pat.last_used_at ? `最近使用 ${dateTime.format(new Date(pat.last_used_at))}` : "尚未使用";
      summary.append(
        node("strong", `${pat.name} · ${status}`),
        node("span", `${pat.token_prefix}… · ${pat.scopes.join(" / ")} · ${expiryText} · ${lastUsedText}`, "muted detail"),
      );
      row.append(summary);
      if (!pat.revoked_at) {
        row.append(action("吊销", async () => {
          if (!window.confirm(`吊销个人访问令牌「${pat.name}」？吊销后下一次请求将立即失效。`)) return;
          await api("/api/tokens/" + pat.id, "DELETE");
          if (revealedTokenId === pat.id) clearRevealed();
          await refreshList();
          inform("个人访问令牌已吊销。");
        }, "danger"));
      }
      tokenList.append(row);
    }
  }

  async function refreshList() {
    renderList((await api<{ tokens: PatToken[] }>("/api/tokens")).tokens);
  }

  panel.append(form("创建令牌", [
    field("令牌名称", nameInput),
    field("权限范围", scopeSelect), approval,
    field("有效期", expirySelect),
  ], async (data) => {
    const scopeMode = String(data.get("scope_mode"));
    const scopes: Scope[] = scopeMode === "draft" ? ["imports:draft"] : scopeMode === "read_only" ? ["ledger:read"] : ["ledger:read", "ledger:write"];
    const daysRaw = String(data.get("expires_in_days") ?? "").trim();
    const payload: Record<string, unknown> = {
      name: String(data.get("name") ?? "").trim(),
      scopes,
      ...(scopeMode === "draft" ? { space_id: spaceId, request_hash: hash.value.trim() } : {}),
      ...(daysRaw ? { expires_in_days: Number(daysRaw) } : {}),
    };
    const created = await api<CreatedPatToken>("/api/tokens", "POST", payload);
    nameInput.value = "";
    hash.value = "";
    revealedTokenId = created.id;
    const value = textInput("new_pat", created.token);
    value.readOnly = true;
    generated.replaceChildren(
      field("新个人访问令牌（仅展示一次，离开此页后无法查看）", value),
      action("复制", async () => {
        value.select();
        if (navigator.clipboard) {
          await navigator.clipboard.writeText(created.token);
          inform("个人访问令牌已复制。");
        }
      }),
      action("隐藏", async () => {
        clearRevealed();
      }),
    );
    generated.hidden = false;
    value.focus();
    value.select();
    await refreshList();
    inform("个人访问令牌已创建。请立即保存明文。");
  }), generated, tokenList);

  renderList(initialTokens);
  return panel;
}

function renderHeaderChrome(view: Me) {
  nav.replaceChildren(
    ...([
      ["overview", "收支总览"],
      ["review", "待核对队列"],
      ["imports", "导入审核"],
      ["monthly", "月度对账"],
      ["reimbursements", "报销管理"],
      ["settings", "设置"],
    ] as const).map(([tab, label]) => {
      const btn = action(label, async () => {
        if (activeTab === tab) return;
        reviewPeriod = null;
        activeTab = tab;
        await reload();
      }, tab === activeTab ? "nav-tab active" : "nav-tab");
      if (tab === "review" && reviewBadgeCount !== null && reviewBadgeCount > 0) {
        const badge = node("span", String(reviewBadgeCount), "nav-badge");
        badge.setAttribute("aria-label", `${reviewBadgeCount} 项待处理`);
        btn.append(badge);
      }
      btn.setAttribute("aria-current", tab === activeTab ? "page" : "false");
      return btn;
    }),
  );

  account.replaceChildren(node("span", view.user.display_name), action("退出登录", async () => {
    await api("/api/web/logout", "POST");
    me = null;
    selectedId = null;
    activeTab = "overview";
    reviewPeriod = null;
    reviewBadgeCount = null;
    overviewFiltersBySpace.clear();
    categoryDirectionBySpace.clear();
    await reload("已退出登录。");
  }));
}

function syncReviewBadge(view: Me, spaceId: string | null) {
  const seq = ++reviewBadgeSeq;
  if (!spaceId) {
    reviewBadgeCount = null;
    renderHeaderChrome(view);
    return;
  }
  void api<ReviewQueueResponse>(`/api/spaces/${spaceId}/review-queue`)
    .then((data) => {
      if (seq !== reviewBadgeSeq || !me || selectedId !== spaceId) return;
      reviewBadgeCount = data.total_count;
      renderHeaderChrome(me);
    })
    .catch(() => {
      // Keep the current badge state if the background count refresh fails.
    });
}

async function renderOverview(view: Me) {
  const selected = view.spaces.find((space) => space.id === selectedId)
    ?? view.spaces.find((space) => space.id === view.default_space_id) ?? view.spaces[0];
  selectedId = selected?.id ?? null;

  renderHeaderChrome(view);
  syncReviewBadge(view, selected?.id ?? null);

  if (!selected) {
    content.replaceChildren(
      node("h2", "收支总览与筛选", "page-title"),
      node("p", "当前账号暂无可用空间。", "muted"),
    );
    return;
  }

  const base = "/api/spaces/" + selected.id;
  const household = selected.kind === "household";
  const [membersRes, accountData, categoryData, incomeCategories, beneficiaryData] = await Promise.all([
    household ? api<{ members: Member[] }>(base + "/members") : null,
    api<{ accounts: AccountItem[] }>(base + "/accounts?include_archived=true"),
    api<{ tree: CategoryTreeItem[] }>(base + "/categories?direction=expense&include_archived=true"),
    api<{ tree: CategoryTreeItem[] }>(base + "/categories?direction=income&include_archived=true"),
    api<{ beneficiaries: BeneficiaryItem[] }>(base + "/beneficiaries?include_archived=true"),
  ]);

  let filters = overviewFiltersBySpace.get(selected.id);
  if (!filters) {
    filters = createDefaultOverviewFilters(selected.timezone);
    overviewFiltersBySpace.set(selected.id, filters);
  }

  const page = await buildOverviewPage({
    spaces: view.spaces,
    selectedSpace: selected,
    defaultSpaceId: view.default_space_id,
    members: membersRes?.members ?? [],
    accounts: accountData.accounts,
    categoryTree: categoryData.tree,
    incomeCategoryTree: incomeCategories.tree,
    beneficiaries: beneficiaryData.beneficiaries,
    filters,
    deps: {
      api,
      inform,
      onSelectSpace: async (spaceId: string) => {
        selectedId = spaceId;
        await reload();
      },
      onReviewQueueChanged: () => syncReviewBadge(view, selected.id),
      onOpenReviewQueue: async () => {
        activeTab = "review";
        await reload();
      },
    },
  });
  if (me === view && activeTab === "overview") content.replaceChildren(page);
}

async function renderImports(view: Me) {
  const selected = view.spaces.find((space) => space.id === selectedId)
    ?? view.spaces.find((space) => space.id === view.default_space_id) ?? view.spaces[0];
  selectedId = selected?.id ?? null;
  renderHeaderChrome(view);
  if (!selected) {
    content.replaceChildren(node("p", "当前账号暂无可用空间。", "muted"));
    return;
  }
  const page = await buildImportsPage(api, view.spaces, selected.id, async (id) => {
    selectedId = id;
    await reload();
  }, () => { syncReviewBadge(view, selected.id); });
  if (me === view && activeTab === "imports") content.replaceChildren(page);
}

async function renderReview(view: Me) {
  const selected = view.spaces.find((space) => space.id === selectedId)
    ?? view.spaces.find((space) => space.id === view.default_space_id) ?? view.spaces[0];
  selectedId = selected?.id ?? null;

  renderHeaderChrome(view);

  if (!selected) {
    content.replaceChildren(
      node("h2", "待核对队列", "page-title"),
      node("p", "当前账号暂无可用空间。", "muted"),
    );
    return;
  }

  const base = "/api/spaces/" + selected.id;
  const [categoryData, incomeCategories, accountData, beneficiaryData] = await Promise.all([
    api<{ tree: CategoryTreeItem[] }>(base + "/categories?direction=expense&include_archived=true"),
    api<{ tree: CategoryTreeItem[] }>(base + "/categories?direction=income&include_archived=true"),
    api<{ accounts: AccountItem[] }>(base + "/accounts?include_archived=true"),
    api<{ beneficiaries: BeneficiaryItem[] }>(base + "/beneficiaries?include_archived=true"),
  ]);

  const current = () => me === view && activeTab === "review" && selectedId === selected.id;
  if (!current()) return;
  const page = await buildReviewPage({
    spaces: view.spaces,
    selectedSpace: selected,
    defaultSpaceId: view.default_space_id,
    categoryTree: categoryData.tree,
    incomeCategoryTree: incomeCategories.tree,
    accounts: accountData.accounts,
    beneficiaries: beneficiaryData.beneficiaries,
    deps: {
      api: <T>(path: string, method?: string, body?: object, key?: string) => {
        if (!current()) throw new Error("空间已切换，请刷新。");
        return api<T>(path, method, body, key).catch((error: unknown) => {
          if (current() && error instanceof ApiError && [401, 403].includes(error.status)) content.replaceChildren();
          throw error;
        });
      },
      inform: (text, error) => { if (current()) inform(text, error); },
      onSelectSpace: async (spaceId: string) => {
        content.replaceChildren();
        selectedId = spaceId;
        await reload();
      },
      month: reviewPeriod?.space === selected.id ? reviewPeriod.month : "",
      onOpenMonthly: async month => {
        if (!current()) return;
        reviewPeriod = { space: selected.id, month };
        activeTab = "monthly";
        await reload();
      },
      onOpenReimbursements: async () => {
        activeTab = "reimbursements";
        await reload();
      },
      onReviewCountChange: (totalCount: number) => {
        if (!current()) return;
        reviewBadgeSeq += 1;
        reviewBadgeCount = totalCount;
        if (me) renderHeaderChrome(me);
      },
    },
  });
  if (current()) content.replaceChildren(page);
}

async function renderReimbursements(view: Me) {
  const selected = view.spaces.find((space) => space.id === selectedId)
    ?? view.spaces.find((space) => space.id === view.default_space_id) ?? view.spaces[0];
  selectedId = selected?.id ?? null;

  renderHeaderChrome(view);
  syncReviewBadge(view, selected?.id ?? null);

  if (!selected) {
    content.replaceChildren(
      node("h2", "报销单管理", "page-title"),
      node("p", "当前账号暂无可用空间。", "muted"),
    );
    return;
  }

  const base = "/api/spaces/" + selected.id;
  const household = selected.kind === "household";
  const [membersRes, accountData, ledgerData] = await Promise.all([
    household ? api<{ members: Member[] }>(base + "/members") : null,
    api<{ accounts: AccountItem[] }>(base + "/accounts?include_archived=false"),
    api<{ items: OrderItemCandidate[] }>(base + "/ledger?limit=200"),
  ]);

  const page = await buildReimbursementsPage({
    spaces: view.spaces,
    selectedSpace: selected,
    defaultSpaceId: view.default_space_id,
    currentUserId: view.user.id,
    members: membersRes?.members ?? [],
    accounts: accountData.accounts,
    orderItemCandidates: ledgerData.items,
    deps: {
      api,
      inform,
      onSelectSpace: async (spaceId: string) => {
        selectedId = spaceId;
        await reload();
      },
    },
  });
  if (me === view && activeTab === "reimbursements") content.replaceChildren(page);
}

async function renderSettings(view: Me, join: AuthOptions) {
  const selected = view.spaces.find((space) => space.id === selectedId)
    ?? view.spaces.find((space) => space.id === view.default_space_id) ?? view.spaces[0];
  selectedId = selected?.id ?? null;
  const base = selected ? "/api/spaces/" + selected.id : "";
  const household = selected?.kind === "household";
  const owner = selected?.role === "owner";
  const [members, householdInvites, signupInvites, pats, accountData, categoryData, incomeCategories, beneficiaryData, transferData] = await Promise.all([
    household ? api<{ members: Member[] }>(base + "/members") : null,
    household && owner ? api<{ invites: Invite[] }>(base + "/invites") : null,
    view.user.is_admin ? api<{ invites: Invite[] }>("/api/admin/invites") : null,
    api<{ tokens: PatToken[] }>("/api/tokens"),
    selected ? api<{ accounts: AccountItem[] }>(base + "/accounts?include_archived=true") : null,
    selected ? api<{ tree: CategoryTreeItem[] }>(base + "/categories?direction=expense&include_archived=true") : null,
    selected ? api<{ tree: CategoryTreeItem[] }>(base + "/categories?direction=income&include_archived=true") : null,
    selected ? api<{ beneficiaries: BeneficiaryItem[] }>(base + "/beneficiaries?include_archived=true") : null,
    selected ? api<{ transfers: TransferItem[] }>(base + "/transfers?limit=20") : null,
  ]);

  renderHeaderChrome(view);
  syncReviewBadge(view, selected?.id ?? null);

  const layout = node("div", undefined, "settings");
  const sidebar = section("我的空间", "sidebar");
  const spaceList = node("ul", undefined, "space-list");
  for (const space of view.spaces) {
    const li = node("li");
    const button = action(space.name, async () => {
      selectedId = space.id;
      await reload();
    });
    button.setAttribute("aria-current", space.id === selectedId ? "true" : "false");
    button.append(node("span", (space.kind === "personal" ? "个人" : "家庭")
      + (space.id === view.default_space_id ? " · 默认" : ""), "detail"));
    li.append(button);
    spaceList.append(li);
  }
  const create = node("details");
  create.append(node("summary", "创建家庭空间"), spaceForm());
  const redeem = node("details");
  redeem.append(node("summary", "使用家庭空间邀请码"), signIn(join, true));
  sidebar.append(spaceList, create, redeem);

  const column = node("div", undefined, "space-detail");
  if (selected) {
    const details = section(selected.name, "panel");
    const heading = node("div", undefined, "space-meta");
    heading.append(node("p", `${roleLabel[selected.role]} · ${selected.base_currency} · ${selected.timezone}`, "muted"));
    if (view.default_space_id !== selected.id) heading.append(action("设为默认空间", async () => {
      await api(base + "/default", "PUT");
      await reload("默认空间已切换。");
    }));
    details.append(heading);
    if (owner) details.append(spaceForm(selected));
    column.append(details);
    if (members) column.append(membersPanel(selected, members.members));
    if (householdInvites) column.append(invitePanel("家庭空间邀请码", base + "/invites", householdInvites.invites, true));
    const dictDeps = {
      api,
      inform,
      reload,
      formatDateTime: (iso: string) => dateTime.format(new Date(iso)),
    };
    if (accountData) column.append(accountsPanel(selected, accountData.accounts, dictDeps));
    if (categoryData && incomeCategories && beneficiaryData) {
      const direction = categoryDirectionBySpace.get(selected.id) ?? "expense";
      column.append(
        categoriesPanel(selected, { expense: categoryData.tree, income: incomeCategories.tree },
          direction, (value) => categoryDirectionBySpace.set(selected.id, value), dictDeps),
        beneficiariesPanel(selected, beneficiaryData.beneficiaries,
          members?.members ?? [{ user_id: view.user.id, display_name: view.user.display_name }],
          categoryData.tree, dictDeps),
      );
    }
    if (accountData && transferData) {
      column.append(transfersPanel(selected, accountData.accounts, transferData.transfers, dictDeps));
    }
  }
  if (signupInvites) column.append(invitePanel("注册邀请码", "/api/admin/invites", signupInvites.invites, false));
  column.append(patPanel(pats.tokens, selected?.id));
  layout.append(sidebar, column);
  if (me === view && activeTab === "settings") content.replaceChildren(node("h2", "空间与成员设置", "page-title"), layout);
}

let reloadSeq = 0;
async function reload(message?: string) {
  const seq = ++reloadSeq;
  content.setAttribute("aria-busy", "true");
  try {
    const [options, session] = await Promise.all([
      api<AuthOptions>("/api/auth/options"),
      api<Me>("/api/web/me").catch((error) => {
        if (error instanceof ApiError && error.status === 401) return null;
        throw error;
      }),
    ]);
    if (seq !== reloadSeq) return;
    me = session;
    if (me) {
      if (activeTab === "overview") {
        await renderOverview(me);
      } else if (activeTab === "monthly") {
        const selected = me.spaces.find(space => space.id === (selectedId ?? me?.default_space_id)) ?? me.spaces[0];
        selectedId = selected?.id ?? null;
        renderHeaderChrome(me);
        syncReviewBadge(me, selectedId);
        content.replaceChildren(selected ? buildMonthlyPage(api, me.spaces, selected, async id => {
          selectedId = id;
          await reload();
        }, reviewPeriod?.space === selected.id ? reviewPeriod.month : "", async month => {
          reviewPeriod = { space: selected.id, month };
          activeTab = "review";
          await reload();
        }) : node("p", "当前账号暂无可用空间。", "muted"));
      } else if (activeTab === "imports") {
        await renderImports(me);
      } else if (activeTab === "review") {
        await renderReview(me);
      } else if (activeTab === "reimbursements") {
        await renderReimbursements(me);
      } else {
        await renderSettings(me, options);
      }
    } else {
      nav.replaceChildren();
      account.replaceChildren();
      content.replaceChildren(signIn(options));
    }
    if (seq === reloadSeq && message) inform(message);
  } catch (error) {
    if (seq === reloadSeq) throw error;
  } finally {
    if (seq === reloadSeq) content.setAttribute("aria-busy", "false");
  }
}

const url = new URL(window.location.href);
const loginError = url.searchParams.get("login_error");
if (loginError) {
  window.history.replaceState({}, "", "/");
  inform(new ApiError(400, loginError).message, true);
}
void reload().catch((error) => {
  content.replaceChildren(action("重试", () => reload()));
  inform(error instanceof ApiError ? error.message : "无法读取设置，请稍后重试。", true);
});
const health = document.querySelector<HTMLElement>("#health-text")!;
void api<{ status: string }>("/healthz")
  .then(() => { health.textContent = "服务正常"; })
  .catch(() => { health.textContent = "服务暂不可用"; });
