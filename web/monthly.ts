import type { LedgerApi } from "./bill-model";
import { dateRangeForPreset, type OverviewSpace } from "./overview";
import { field, node, textInput } from "./ui";

export const MONTHLY_ERRORS = {
  invalid_monthly_evidence: "请核对来源是否重复、凭证币种和金额是否正确。每类最多 100 份。",
  monthly_preview_changed: "预览已过期。请重新预览并检查差异。",
  monthly_report_unchanged: "与最新版本一致，未追加版本。",
  import_commit_in_progress: "有导入批次正在提交。请在导入审核中完成提交后重新预览。",
  monthly_report_not_found: "找不到该版本，请刷新历史版本。",
};

const layers = {
  payer_channel: "付款方钱包", consumer_channel: "消费方钱包", ecommerce: "电商", bank_statement: "银行账单",
};
type Identity = {
  source_platform: string; source_account_id: string; source_layer: keyof typeof layers; currency: string;
};
type Control = { count: number; amount_cents: number; reference: string };
type Flow = { debit_cents: number; credit_cents: number };
type Statement = Flow & { opening_cents: number; closing_cents: number; reference: string };
type Report = {
  space_id: string; month: string; base_currency: string;
  total_net_expense_base_cents: number; total_income_base_cents: number;
  wallet_covered: boolean; pending: boolean; bank_balanced: boolean;
  sources: (Identity & {
    count: number; amount_cents: number; processed: number; processed_cents: number;
    excluded: number; excluded_cents: number; pending: number; pending_cents: number;
    revisions: number; conflicts: number; control: Control | null; covered: boolean; difference_cents: number | null;
  })[];
  balances: (Flow & {
    id: string; name?: string; currency: string; funding_subtype: "credit_card" | "debit_card"; is_archived?: boolean;
    movement_cents: number; statement: Statement | null; balanced: boolean; difference_cents: number | null;
  })[];
  unassigned: (Flow & { account_id: string | null; currency: string })[];
  refunds: { id: string; order_item_id: string | null; paid_on: string | null; refunded_on: string; principal_base_cents: number;
    match_status: "matched" | "candidate" | "unmatched"; reconcile_status: string }[];
  source_changes: { id: string; original_id: string | null; import_batch_id: string | null;
    disposition: string; disposition_reason: string | null }[];
};
type Version = { version: number; confirmed_at: string; confirmed_by: string; confirmed_by_name?: string | null; preview_hash: string };
type Snapshot = Version & { report: Report };
type Preview = { before: Snapshot | null; after: Report; preview_hash: string; expense_delta_base_cents: number | null };

function button(label: string, click: () => void) {
  const control = node("button", label);
  control.type = "button";
  control.onclick = click;
  return control;
}

function message(error: unknown) {
  return error instanceof Error ? error.message : "读取失败，请重试。";
}

function cardName(a: Report["balances"][number]) {
  return `${a.funding_subtype === "credit_card" ? "信用卡" : "储蓄卡"} · ${a.name || a.id} · ${a.currency}${a.is_archived ? "（已归档）" : ""}`;
}

function totals(r: Report) {
  return `${r.base_currency} · 净支出 ${r.total_net_expense_base_cents} 分 · 收入 ${r.total_income_base_cents} 分`;
}

function statuses(r: Report) {
  return [
    ["钱包覆盖", r.wallet_covered ? "已核齐" : "未核齐", r.wallet_covered],
    ["交易待核", r.pending ? "有待核" : "无待核", !r.pending],
    ["银行凭证", r.bank_balanced ? "已核平" : "未核平", r.bank_balanced],
  ] as const;
}

function reportView(r: Report, title: string, previous?: Report) {
  const view = node("section", undefined, "panel filter-panel");
  view.append(node("h2", title), node("strong", totals(r)));
  const metrics = node("div", undefined, "metric-grid");
  const prior = previous && statuses(previous);
  statuses(r).forEach(([label, value, ok], index) => {
    const card = node("div", undefined, "detail-box " + (ok ? "metric-primary" : "metric-warn"));
    card.append(node("span", label, "metric-label"), node("strong", value, "metric-value"));
    if (prior) card.append(node("span", "上版 · " + prior[index]![1], "muted"));
    metrics.append(card);
  });
  view.append(metrics);
  const sources = node("div", undefined, "detail-grid");
  for (const s of r.sources) {
    const box = node("div", undefined, "detail-box");
    const c = s.control;
    box.append(node("strong", `${s.source_platform} · ${layers[s.source_layer]} · ${s.source_account_id || "账户缺失"} · ${s.currency}`),
      node("p", `已处理 ${s.processed} 笔 / ${s.processed_cents} 分`),
      node("p", `明确排除 ${s.excluded} 笔 / ${s.excluded_cents} 分`),
      node("p", `待核 ${s.pending} 笔 / ${s.pending_cents} 分 · 修订 ${s.revisions} · 冲突 ${s.conflicts}`),
      node("p", `账内首次记录 ${s.count} 笔 / ${s.amount_cents} 分`),
      node("p", c ? `凭证 ${c.reference} · ${c.count} 笔 / ${c.amount_cents} 分` : "缺来源凭证"),
      node("strong", c ? `${s.covered ? "相符" : "不符"} · 差 ${c.count - s.count} 笔 / ${s.difference_cents} 分` : "差额未知",
        s.covered ? "tone-gain" : "tone-loss"));
    sources.append(box);
  }
  view.append(node("strong", "来源核对"), node("p", r.sources.length
    ? "状态含修订。控制总额仅计首次记录，含明确排除。差额为凭证减账内。" : "本月暂无来源。", "muted"), sources);
  const banks = node("div", undefined, "detail-grid");
  for (const a of r.balances) {
    const box = node("div", undefined, "detail-box");
    const s = a.statement;
    box.append(node("strong", cardName(a)), node("p", `账内流出 ${a.debit_cents} 分 · 流入 ${a.credit_cents} 分`),
      node("p", `账内${a.funding_subtype === "credit_card" ? "负债" : "余额"}变动 ${a.movement_cents} 分`));
    const old = previous?.balances.find(b => b.id === a.id && b.currency === a.currency);
    if (old && (old.debit_cents !== a.debit_cents || old.credit_cents !== a.credit_cents)) {
      box.append(node("p", `较上版流出变化 ${a.debit_cents - old.debit_cents} 分 · 流入变化 ${a.credit_cents - old.credit_cents} 分`));
    }
    if (s) box.append(node("p", `凭证 ${s.reference} · 期初 ${s.opening_cents} 分 → 期末 ${s.closing_cents} 分`),
      node("p", `凭证流出 ${s.debit_cents} 分 · 流入 ${s.credit_cents} 分`),
      node("p", `流出差 ${s.debit_cents - a.debit_cents} 分 · 流入差 ${s.credit_cents - a.credit_cents} 分 · 余额差 ${a.difference_cents} 分`));
    box.append(node("strong", a.balanced ? "已核平" : s ? "未核平" : "缺银行凭证 · 未核平",
      a.balanced ? "tone-gain" : "tone-loss"));
    banks.append(box);
  }
  view.append(node("strong", "银行账户"), node("p", r.balances.length
    ? "含已归档卡。余额差为期末减期初再减账内变动。发生额不符、有待核或未指认资金时不能核平。"
    : "暂无登记的银行卡。", "muted"), banks);
  for (const f of r.unassigned) view.append(node("p",
    `未指认资金 · ${f.account_id ?? "账户缺失"} · ${f.currency} · 流出 ${f.debit_cents} 分 · 流入 ${f.credit_cents} 分`, "review-block-hint"));
  const details = node("details");
  details.append(node("summary", `退款 ${r.refunds.length} 笔 · 来源变化 ${r.source_changes.length} 条`));
  const matches = { matched: "已匹配", candidate: "候选", unmatched: "未匹配" };
  if (previous) {
    const priorRefunds = new Map(previous.refunds.map(f => [f.id, f]));
    for (const f of r.refunds) {
      const old = priorRefunds.get(f.id);
      if (!old || old.match_status !== f.match_status || old.order_item_id !== f.order_item_id) {
        view.append(node("p", `退款 ${f.id} · ${old ? matches[old.match_status] : "上版未列入"} → ${matches[f.match_status]} · 原单明细 ${f.order_item_id ?? "无"}`));
      }
      priorRefunds.delete(f.id);
    }
    for (const f of priorRefunds.values()) view.append(node("p", `退款 ${f.id} · 本版不再计入该月`));
  }
  for (const f of r.refunds) details.append(node("p",
    `${matches[f.match_status]}退款 ${f.id} · ${f.principal_base_cents} 分 ${r.base_currency} · 原单 ${f.paid_on ?? "未知"} · 入账 ${f.refunded_on}${f.reconcile_status === "needs_review" ? " · 待核" : ""}`));
  for (const s of r.source_changes) details.append(node("p",
    `批次 ${s.import_batch_id ?? "—"} · 记录 ${s.id} · 原记录 ${s.original_id ?? "—"} · ${s.disposition} ${s.disposition_reason ?? ""}`));
  view.append(details);
  return view;
}

function evidenceForm(report: Report, invalidate: () => void) {
  const form = node("form", undefined, "panel filter-panel");
  form.autocomplete = "off";
  form.oninput = form.onchange = invalidate;
  const entries = node("div", undefined, "filter-panel");
  function input(label: string, name: string, value = "", pattern = ".*\\S.*") {
    const control = textInput(name, value);
    control.required = true;
    control.maxLength = 256;
    control.pattern = pattern;
    return field(label, control);
  }
  function integer(label: string, name: string, signed = false) {
    const wrapper = input(label, name, "", signed ? "-?[0-9]+" : "[0-9]+");
    const control = wrapper.querySelector("input")!;
    if (!signed) control.inputMode = "numeric";
    control.oninput = () => control.setCustomValidity(Number.isSafeInteger(Number(control.value)) ? "" : "请输入安全范围内的整数。");
    return wrapper;
  }
  function add(kind: "sources" | "statements", title: string, fields: HTMLElement[]) {
    invalidate();
    const group = node("fieldset", undefined, "reimb-subbox");
    group.name = kind;
    const row = node("div", undefined, "filter-form");
    row.append(...fields, input("凭证索引", "reference"), button("移除", () => { group.remove(); invalidate(); }));
    group.append(node("legend", title), row);
    entries.append(group);
    row.querySelector<HTMLInputElement>("input:not([type=hidden])")?.focus();
  }
  function source(s?: Identity) {
    const layer = node("select");
    layer.name = "source_layer";
    for (const [key, text] of Object.entries(layers)) layer.add(new Option(text, key, false, key === s?.source_layer));
    add("sources", "来源汇总", [
      input("来源平台", "source_platform", s?.source_platform), field("层级", layer),
      input("来源账户", "source_account_id", s?.source_account_id),
      input("币种", "currency", s?.currency ?? report.base_currency, "[A-Z]{3}"),
      integer("总笔数", "count"), integer("总额（分）", "amount_cents"),
    ]);
  }
  const choices = node("div", undefined, "actions");
  choices.append(button("添加其他来源", () => source()));
  for (const s of report.sources) if (s.source_account_id) choices.append(button(
    `＋ ${s.source_platform} · ${layers[s.source_layer]} · ${s.source_account_id} · ${s.currency}`, () => source(s)));
  for (const a of report.balances) choices.append(button("＋ " + cardName(a), () => add("statements", cardName(a), [
    textInput("account_id", a.id, "hidden"), textInput("currency", a.currency, "hidden"),
    integer("期初（分）", "opening_cents", true), integer("流出（分）", "debit_cents"),
    integer("流入（分）", "credit_cents"), integer("期末（分）", "closing_cents", true),
  ])));
  if (report.sources.some(s => !s.source_account_id)) {
    choices.append(node("p", "来源账户缺失，无法为该组匹配凭证。", "review-block-hint"));
  }
  form.append(node("h2", "录入独立凭证"), node("p",
    "选择下方来源或银行卡，按本月凭证手填整数分和索引。来源总额按各方向绝对值相加，信用卡欠款填正数。请勿用账内金额代填。", "muted"),
    node("p", "请补齐未导入的预期来源。未声明且无记录的账户无法发现。核齐只表示笔数与总额一致。", "muted"),
    choices, entries, node("button", "预览差异", "primary"));
  return form;
}

function readEvidence(form: HTMLFormElement) {
  const evidence = { sources: [] as object[], statements: [] as object[] };
  for (const group of form.querySelectorAll("fieldset")) {
    const row: Record<string, string | number> = {};
    for (const input of group.querySelectorAll<HTMLInputElement | HTMLSelectElement>("input,select")) {
      const { name, value } = input;
      row[name] = name === "count" || name.endsWith("_cents") ? Number(value) : value.trim();
    }
    evidence[group.name as keyof typeof evidence].push(row);
  }
  return evidence;
}

function historyPanel(api: LedgerApi, base: string) {
  const panel = node("section", undefined, "panel filter-panel");
  const list = node("div", undefined, "ledger-list");
  const snapshot = node("div");
  let request = 0;
  async function load(version?: number) {
    const seq = ++request;
    snapshot.replaceChildren();
    const target = version ? snapshot : list;
    target.replaceChildren(node("p", "读取中…"));
    try {
      if (version) {
        const saved = await api<Snapshot>(base + "?version=" + version);
        if (seq === request) snapshot.replaceChildren(reportView(saved.report, `${saved.report.month} · 已确认 v${saved.version}（只读）`));
        return;
      }
      const { versions } = await api<{ versions: Version[] }>(base);
      if (seq !== request) return;
      list.replaceChildren();
      if (!versions.length) list.append(node("p", "本月暂无已确认版本。", "muted"));
      for (const item of versions) {
        const row = node("div", undefined, "actions");
        row.append(button("查看 v" + item.version, () => void load(item.version)),
          node("span", `${item.confirmed_at} · 确认人 ${item.confirmed_by_name || item.confirmed_by}`), node("small", "摘要 " + item.preview_hash, "muted"));
        list.append(row);
      }
    } catch (error) {
      if (seq === request) target.replaceChildren(node("p", message(error), "tone-loss"));
    }
  }
  const head = node("div", undefined, "overview-head");
  head.append(node("h2", "已确认版本"), button("刷新历史版本", () => void load()));
  panel.append(head, list, snapshot);
  void load();
  return { panel, refresh: () => load() };
}

function periodPage(api: LedgerApi, space: OverviewSpace, month: string) {
  const base = `/api/spaces/${encodeURIComponent(space.id)}/monthly/${month}`;
  const page = node("div", undefined, "overview-results");
  const editor = node("div");
  const result = node("div", undefined, "overview-results");
  result.setAttribute("role", "status");
  const history = historyPanel(api, base);
  page.append(editor, result, history.panel);
  let generation = 0;
  let form: HTMLFormElement | undefined;

  function invalidate() {
    generation++;
    result.replaceChildren(node("p", "凭证已修改，请重新预览。", "review-block-hint"));
  }
  async function preview() {
    const seq = ++generation;
    const evidence = form ? readEvidence(form) : {};
    result.replaceChildren(node("p", "正在读取实时账目…"));
    try {
      const data = await api<Preview>(base + "/preview", "POST", evidence);
      if (seq !== generation) return;
      if (!form) {
        form = evidenceForm(data.after, invalidate);
        editor.replaceChildren(form);
        form.onsubmit = event => { event.preventDefault(); void preview(); };
      }
      const { before, after, preview_hash, expense_delta_base_cents } = data;
      const reviewed = JSON.stringify(readEvidence(form));
      const summary = node("div", undefined, "panel filter-panel");
      if (before) {
        const detail = node("details");
        detail.append(node("summary", `上版 v${before.version} · ${totals(before.report)}`),
          reportView(before.report, "上次已确认结果"));
        summary.append(node("strong", `较 v${before.version} 净支出变化 ${expense_delta_base_cents} 分 ${after.base_currency}`), detail);
      } else summary.append(node("strong", "首次预览 · 本月尚未确认"));
      summary.append(node("p", "实时净支出会随原单退款变化。确认只追加本次快照，保留缺证和待核状态。", "muted"));
      const approval = node("div", undefined, "actions");
      const check = textInput("approve", "", "checkbox");
      const label = node("label", undefined, "checkbox-field");
      label.append(check, `我已核对 ${space.name} · ${month} 的凭证和差异`);
      const save = button("确认并保存 v" + ((before?.version ?? 0) + 1), async () => {
        if (seq !== generation || !check.checked || !form || !page.isConnected) return;
        if (JSON.stringify(readEvidence(form)) !== reviewed) return invalidate();
        ++generation;
        form.inert = true;
        result.replaceChildren(node("p", "正在确认…"));
        try {
          const saved = await api<Preview & { version: number; confirmed_at: string }>(
            base + "/confirm", "POST", { ...evidence, preview_hash });
          result.replaceChildren(reportView(saved.after, `已确认 v${saved.version} · ${saved.confirmed_at}`));
        } catch (error) {
          const status = (error as { status?: number })?.status;
          result.replaceChildren(node("p", status && status < 500 ? message(error)
            : `确认结果未知。请先在历史版本查找摘要 ${preview_hash}，避免重复确认。`, "review-block-hint"));
        } finally {
          form.inert = false;
          if (page.isConnected) void history.refresh();
        }
      });
      save.className = "primary";
      save.disabled = true;
      check.onchange = () => { save.disabled = !check.checked; };
      approval.append(label, save);
      result.replaceChildren(summary, reportView(after, `${month} · 实时预览（未确认）`, before?.report), approval);
    } catch (error) {
      if (seq !== generation) return;
      result.replaceChildren(node("p", message(error), "review-block-hint"));
      if (!form) result.append(button("重新预览", () => void preview()));
    }
  }
  void preview();
  return page;
}

export function buildMonthlyPage(api: LedgerApi, spaces: OverviewSpace[], selected: OverviewSpace,
  switchSpace: (id: string) => Promise<void>, initialMonth: string, openReview: (month: string) => Promise<void>) {
  const page = node("div", undefined, "overview monthly");
  const head = node("div", undefined, "overview-head");
  const space = node("select");
  for (const s of spaces) space.add(new Option(s.name, s.id, false, s.id === selected.id));
  const month = textInput("month", initialMonth || dateRangeForPreset("this_month", selected.timezone).date_from.slice(0, 7), "month");
  const body = node("div");
  function load() {
    body.replaceChildren(/^[1-9]\d{3}-(0[1-9]|1[0-2])$/.test(month.value)
      ? periodPage(api, selected, month.value) : node("p", "请选择有效月份。"));
  }
  month.oninput = load;
  async function changeSpace() {
    body.replaceChildren();
    month.disabled = space.disabled = true;
    try {
      await switchSpace(space.value);
    } catch (error) {
      body.replaceChildren(node("p", message(error)), button("重试", changeSpace));
    }
  }
  space.onchange = changeSpace;
  head.append(node("h2", "月度对账", "page-title"), field("空间", space), field("账期 · " + selected.timezone, month));
  head.append(button("查看本月待核", () => { if (month.value) void openReview(month.value); }));
  page.append(head, body);
  load();
  return page;
}
