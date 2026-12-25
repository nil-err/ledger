import type { LedgerApi } from "./bill-model";
import { centsToYuanInput, formatDateTime, formatMoney, parseYuanToCents } from "./format";
import { dateRangeForPreset, type OverviewSpace } from "./overview";
import { field, node, textInput } from "./ui";
import { formatBankCardTitle, formatMonthlyTotals } from "./ux-helpers";
export { formatBankCardTitle, formatMonthlyTotals };

export const MONTHLY_ERRORS = {
  invalid_monthly_evidence: "请核对来源是否重复、币种和金额是否正确（最多两位小数）。",
  monthly_preview_changed: "账目已变化，请重新预览差异后再确认。",
  monthly_report_unchanged: "与最新已确认版本一致，无需重复保存。",
  import_commit_in_progress: "有账单批次正在提交，请先在导入页完成后再预览。",
  monthly_report_not_found: "未找到该历史版本，请刷新重试。",
};

const LAYERS = {
  payer_channel: "付款方钱包",
  consumer_channel: "消费方钱包",
  ecommerce: "电商账单",
  bank_statement: "银行账单",
};

const PLATFORM_LABELS: Record<string, string> = {
  wechat: "微信",
  alipay: "支付宝",
};

type Identity = {
  source_platform: string;
  source_account_id: string;
  source_layer: keyof typeof LAYERS;
  currency: string;
};
type Control = { count: number; amount_cents: number; reference: string };
type Flow = { debit_cents: number; credit_cents: number };
type Statement = Flow & { opening_cents: number; closing_cents: number; reference: string };
type SourceEvidenceRow = Identity & Control;
type StatementEvidenceRow = Statement & { account_id: string; currency: string };
type EvidenceDraftResponse = {
  space_id: string;
  month: string;
  draft: {
    sources: SourceEvidenceRow[];
    statements: StatementEvidenceRow[];
    updated_at: string;
  } | null;
};

type Report = {
  space_id: string;
  month: string;
  base_currency: string;
  total_net_expense_base_cents: number;
  total_income_base_cents: number;
  wallet_covered: boolean;
  pending: boolean;
  bank_balanced: boolean;
  sources: (Identity & {
    count: number;
    amount_cents: number;
    processed: number;
    processed_cents: number;
    excluded: number;
    excluded_cents: number;
    pending: number;
    pending_cents: number;
    revisions: number;
    conflicts: number;
    control: Control | null;
    covered: boolean;
    difference_cents: number | null;
  })[];
  balances: (Flow & {
    id: string;
    name?: string;
    currency: string;
    funding_subtype: "credit_card" | "debit_card";
    is_archived?: boolean;
    movement_cents: number;
    statement: Statement | null;
    balanced: boolean;
    difference_cents: number | null;
  })[];
  unassigned: (Flow & { account_id: string | null; currency: string })[];
  refunds: {
    id: string;
    order_item_id: string | null;
    paid_on: string | null;
    refunded_on: string;
    principal_base_cents: number;
    match_status: "matched" | "candidate" | "unmatched";
    reconcile_status: string;
  }[];
  source_changes: {
    id: string;
    original_id: string | null;
    import_batch_id: string | null;
    disposition: string;
    disposition_reason: string | null;
  }[];
};

type Version = {
  version: number;
  confirmed_at: string;
  confirmed_by: string;
  confirmed_by_name?: string | null;
  preview_hash: string;
};
type Snapshot = Version & { report: Report };
type Preview = {
  before: Snapshot | null;
  after: Report;
  preview_hash: string;
  expense_delta_base_cents: number | null;
};

function button(label: string, click: () => void, className?: string) {
  const control = node("button", label, className);
  control.type = "button";
  control.onclick = click;
  return control;
}

function errorMessage(error: unknown) {
  return error instanceof Error ? error.message : "读取失败，请重试。";
}

function platformLabel(platform: string) {
  return PLATFORM_LABELS[platform] ?? platform;
}

function statuses(r: Report) {
  return [
    ["钱包覆盖", r.wallet_covered ? "已核齐" : "未核齐", r.wallet_covered],
    ["待核交易", r.pending ? "有待核" : "已清零", !r.pending],
    ["银行凭证", r.bank_balanced ? "已核平" : "未核平", r.bank_balanced],
  ] as const;
}

function reportView(r: Report, title: string, previous?: Report) {
  const view = node("section", undefined, "panel filter-panel");
  const head = node("div", undefined, "bar-header");
  head.append(node("h2", title), node("strong", formatMonthlyTotals(r), "bar-amount"));
  view.append(head);

  const metrics = node("div", undefined, "metric-grid");
  const prior = previous && statuses(previous);
  statuses(r).forEach(([label, value, ok], index) => {
    const card = node("div", undefined, "metric-card flat-card " + (ok ? "metric-primary" : "metric-warn"));
    card.append(node("span", label, "metric-label"), node("strong", value, "metric-value"));
    if (prior) card.append(node("span", `上版：${prior[index]![1]}`, "muted detail"));
    metrics.append(card);
  });
  view.append(metrics);

  // Sources section
  const sourceHeader = node("div", undefined, "section-subhead");
  sourceHeader.append(
    node("h3", "账单来源核对"),
    node("span", r.sources.length ? "差额 = 凭证金额 − 账内金额" : "本月暂无已提交账单来源", "muted detail"),
  );
  view.append(sourceHeader);

  if (r.sources.length) {
    const sources = node("div", undefined, "detail-grid");
    for (const s of r.sources) {
      const box = node("div", undefined, "detail-box");
      const c = s.control;
      box.append(
        node(
          "strong",
          `${platformLabel(s.source_platform)} · ${LAYERS[s.source_layer]} · ${s.source_account_id || "未命名来源"}（${s.currency}）`,
        ),
        node(
          "p",
          `账内首次记录 ${s.count} 笔 · ${formatMoney(s.amount_cents, s.currency)}`,
          "detail",
        ),
        node(
          "p",
          `已入账 ${s.processed} 笔（${formatMoney(s.processed_cents, s.currency)}）· 忽略 ${s.excluded} 笔（${formatMoney(s.excluded_cents, s.currency)}）· 待核 ${s.pending} 笔（${formatMoney(s.pending_cents, s.currency)}）`,
          "muted detail",
        ),
        ...(s.revisions > 0 || s.conflicts > 0
          ? [node("p", `修订 ${s.revisions} 条 · 冲突 ${s.conflicts} 条`, "muted detail")]
          : []),
        node(
          "p",
          c
            ? `凭证「${c.reference}」：${c.count} 笔 · ${formatMoney(c.amount_cents, s.currency)}`
            : "尚未录入该来源的月度凭证",
          "detail",
        ),
        node(
          "strong",
          c
            ? s.covered
              ? "已核齐"
              : `差 ${c.count - s.count} 笔 · ${formatMoney(s.difference_cents ?? 0, s.currency, true)}`
            : "待补凭证",
          s.covered ? "tone-gain" : "tone-loss",
        ),
      );
      sources.append(box);
    }
    view.append(sources);
  }

  // Bank accounts section
  const bankHeader = node("div", undefined, "section-subhead");
  bankHeader.append(
    node("h3", "银行卡余额核对"),
    node(
      "span",
      r.balances.length ? "仅列出活跃银行卡及本月有流水的归档卡" : "暂无需要核对的银行卡",
      "muted detail",
    ),
  );
  view.append(bankHeader);

  if (r.balances.length) {
    const banks = node("div", undefined, "detail-grid");
    for (const a of r.balances) {
      const box = node("div", undefined, "detail-box");
      const s = a.statement;
      box.append(
        node("strong", formatBankCardTitle(a)),
        node(
          "p",
          `账内流出 ${formatMoney(a.debit_cents, a.currency)} · 流入 ${formatMoney(a.credit_cents, a.currency)}`,
          "detail",
        ),
        node(
          "p",
          `账内${a.funding_subtype === "credit_card" ? "欠款" : "余额"}变动 ${formatMoney(a.movement_cents, a.currency, true)}`,
          "muted detail",
        ),
      );
      const old = previous?.balances.find((b) => b.id === a.id && b.currency === a.currency);
      if (old && (old.debit_cents !== a.debit_cents || old.credit_cents !== a.credit_cents)) {
        box.append(
          node(
            "p",
            `较上版变化：流出 ${formatMoney(a.debit_cents - old.debit_cents, a.currency, true)} · 流入 ${formatMoney(a.credit_cents - old.credit_cents, a.currency, true)}`,
            "muted detail",
          ),
        );
      }
      if (s) {
        box.append(
          node(
            "p",
            `凭证「${s.reference}」：期初 ${formatMoney(s.opening_cents, a.currency)} → 期末 ${formatMoney(s.closing_cents, a.currency)}`,
            "detail",
          ),
          node(
            "p",
            `凭证流出 ${formatMoney(s.debit_cents, a.currency)} · 流入 ${formatMoney(s.credit_cents, a.currency)}`,
            "muted detail",
          ),
          node(
            "p",
            `差额：流出 ${formatMoney(s.debit_cents - a.debit_cents, a.currency, true)} · 流入 ${formatMoney(s.credit_cents - a.credit_cents, a.currency, true)} · 余额 ${formatMoney(a.difference_cents ?? 0, a.currency, true)}`,
            "detail",
          ),
        );
      }
      box.append(
        node("strong", a.balanced ? "已核平" : s ? "存在差额，未核平" : "尚未录入银行凭证", a.balanced ? "tone-gain" : "tone-loss"),
      );
      banks.append(box);
    }
    view.append(banks);
  }

  for (const f of r.unassigned) {
    view.append(
      node(
        "p",
        `存在未指认资金账户的流水（${f.currency}）：流出 ${formatMoney(f.debit_cents, f.currency)} · 流入 ${formatMoney(f.credit_cents, f.currency)}，请先在待核对队列补齐账户。`,
        "review-block-hint",
      ),
    );
  }

  // Secondary details: refunds & source changes without raw UUID dumps
  if (r.refunds.length > 0 || r.source_changes.length > 0 || previous) {
    const details = node("details", undefined, "secondary-details");
    details.append(node("summary", `退款明细（${r.refunds.length} 笔）与来源变更（${r.source_changes.length} 条）`));
    const matches = { matched: "已匹配原单", candidate: "候选待核", unmatched: "未匹配原单" };

    if (previous) {
      const priorRefunds = new Map(previous.refunds.map((f) => [f.id, f]));
      let changeCount = 0;
      for (const f of r.refunds) {
        const old = priorRefunds.get(f.id);
        if (!old || old.match_status !== f.match_status || old.order_item_id !== f.order_item_id) {
          changeCount += 1;
          details.append(
            node(
              "p",
              `退款状态变化（${f.refunded_on} · ${formatMoney(f.principal_base_cents, r.base_currency)}）：${old ? matches[old.match_status] : "上版未计入"} → ${matches[f.match_status]}`,
              "detail",
            ),
          );
        }
        priorRefunds.delete(f.id);
      }
      for (const f of priorRefunds.values()) {
        changeCount += 1;
        details.append(
          node("p", `退款（${f.refunded_on} · ${formatMoney(f.principal_base_cents, r.base_currency)}）本版不再计入该月`, "detail"),
        );
      }
      if (changeCount === 0 && r.refunds.length === 0) {
        details.append(node("p", "较上版无退款归属变化。", "muted detail"));
      }
    }

    for (const f of r.refunds) {
      details.append(
        node(
          "p",
          `${matches[f.match_status]} · ${formatMoney(f.principal_base_cents, r.base_currency)} · 入账 ${f.refunded_on}${f.paid_on ? `（原消费 ${f.paid_on}）` : ""}${f.reconcile_status === "needs_review" ? " · 待核" : ""}`,
          "muted detail",
        ),
      );
    }

    if (r.source_changes.length > 0) {
      const dispositionNames: Record<string, string> = {
        pending: "待处理",
        linked: "已关联",
        enriched: "已补全",
        ignored: "已忽略",
        conflict: "冲突",
      };
      for (const s of r.source_changes) {
        const statusText = dispositionNames[s.disposition] ?? s.disposition;
        details.append(
          node(
            "p",
            `来源修订 · ${statusText}${s.disposition_reason ? `（${s.disposition_reason}）` : ""}`,
            "muted detail",
          ),
        );
      }
    }
    view.append(details);
  }

  return view;
}

function evidenceForm(
  report: Report,
  initialDraft: EvidenceDraftResponse["draft"],
  invalidate: () => void,
  onSaveDraft: () => Promise<void>,
) {
  const form = node("form", undefined, "panel filter-panel");
  form.autocomplete = "off";
  let hydrating = false;
  form.oninput = form.onchange = () => {
    if (!hydrating) invalidate();
  };
  const entries = node("div", undefined, "filter-panel");

  function textField(label: string, name: string, value = "", pattern = ".*\\S.*", placeholder = "") {
    const control = textInput(name, value);
    control.required = true;
    control.maxLength = 256;
    control.pattern = pattern;
    if (placeholder) control.placeholder = placeholder;
    return field(label, control);
  }

  function countField(label: string, name: string, value = "") {
    const control = textInput(name, value);
    control.required = true;
    control.inputMode = "numeric";
    control.pattern = "[0-9]+";
    control.placeholder = "如 12";
    control.oninput = () =>
      control.setCustomValidity(Number.isSafeInteger(Number(control.value)) ? "" : "请输入有效非负整数。");
    return field(label, control);
  }

  function yuanField(label: string, name: string, value = "", signed = false) {
    const control = textInput(name, value);
    control.required = true;
    control.inputMode = "decimal";
    control.placeholder = signed ? "如 1200.00 或 -50.00" : "如 120.50";
    control.oninput = () => {
      try {
        parseYuanToCents(control.value, { allowNegative: signed, allowZero: true });
        control.setCustomValidity("");
      } catch (err) {
        control.setCustomValidity(err instanceof Error ? err.message : "金额格式不正确。");
      }
    };
    return field(label, control);
  }

  function addGroup(kind: "sources" | "statements", title: string, fields: HTMLElement[], referenceValue = "") {
    if (!hydrating) invalidate();
    const group = node("fieldset", undefined, "reimb-subbox");
    group.name = kind;
    const row = node("div", undefined, "filter-form");
    row.append(
      ...fields,
      textField("凭证备注 / 编号", "reference", referenceValue, ".*\\S.*", "如 2026-05 账单"),
      button("移除", () => {
        group.remove();
        invalidate();
      }),
    );
    group.append(node("legend", title), row);
    entries.append(group);
    return group;
  }

  function addSource(s?: Partial<Identity & Control>) {
    const layer = node("select");
    layer.name = "source_layer";
    for (const [key, text] of Object.entries(LAYERS)) {
      layer.add(new Option(text, key, false, key === (s?.source_layer ?? "payer_channel")));
    }
    const group = addGroup(
      "sources",
      "账单来源汇总凭证",
      [
        textField("来源平台", "source_platform", s?.source_platform ?? "", ".*\\S.*", "wechat / alipay"),
        field("来源层级", layer),
        textField("来源账户别名", "source_account_id", s?.source_account_id ?? ""),
        textField("币种", "currency", s?.currency ?? report.base_currency, "[A-Z]{3}"),
        countField("总笔数", "count", s?.count !== undefined ? String(s.count) : ""),
        yuanField("总额（元）", "amount_yuan", s?.amount_cents !== undefined ? centsToYuanInput(s.amount_cents) : ""),
      ],
      s?.reference ?? "",
    );
    if (!hydrating) group.querySelector<HTMLInputElement>("input:not([type=hidden])")?.focus();
  }

  function addStatement(
    card: Pick<Report["balances"][number], "id" | "name" | "currency" | "funding_subtype" | "is_archived">,
    prefill?: Partial<Statement>,
  ) {
    const group = addGroup(
      "statements",
      formatBankCardTitle(card),
      [
        textInput("account_id", card.id, "hidden"),
        textInput("currency", card.currency, "hidden"),
        yuanField(
          card.funding_subtype === "credit_card" ? "上期账单（元）" : "期初余额（元）",
          "opening_yuan",
          prefill?.opening_cents !== undefined ? centsToYuanInput(prefill.opening_cents) : "",
          true,
        ),
        yuanField("本期流出（元）", "debit_yuan", prefill?.debit_cents !== undefined ? centsToYuanInput(prefill.debit_cents) : ""),
        yuanField("本期流入（元）", "credit_yuan", prefill?.credit_cents !== undefined ? centsToYuanInput(prefill.credit_cents) : ""),
        yuanField(
          card.funding_subtype === "credit_card" ? "本期应还（元）" : "期末余额（元）",
          "closing_yuan",
          prefill?.closing_cents !== undefined ? centsToYuanInput(prefill.closing_cents) : "",
          true,
        ),
      ],
      prefill?.reference ?? "",
    );
    if (!hydrating) group.querySelector<HTMLInputElement>("input:not([type=hidden])")?.focus();
  }

  const choices = node("div", undefined, "actions");
  choices.append(button("+ 添加自定义来源", () => addSource()));
  for (const s of report.sources) {
    if (!s.source_account_id) continue;
    choices.append(
      button(
        `+ ${platformLabel(s.source_platform)} · ${s.source_account_id}（${s.currency}）`,
        () => addSource(s),
      ),
    );
  }
  for (const a of report.balances) {
    choices.append(button(`+ ${formatBankCardTitle(a)}`, () => addStatement(a)));
  }

  // Pre-fill saved or LetterRoost-ingested evidence draft (displayed in Yuan!)
  const draftNotice = node("p", "", "muted detail");
  if (initialDraft && (initialDraft.sources.length > 0 || initialDraft.statements.length > 0)) {
    hydrating = true;
    try {
      const cardById = new Map(report.balances.map((b) => [b.id, b]));
      for (const src of initialDraft.sources) {
        addSource(src);
      }
      for (const stmt of initialDraft.statements) {
        const card = cardById.get(stmt.account_id);
        if (card) addStatement(card, stmt);
      }
    } finally {
      hydrating = false;
    }
    draftNotice.textContent = `已自动载入预填凭证草稿（更新于 ${formatDateTime(initialDraft.updated_at)}），核对无误可直接确认，修改后请重新预览。`;
  }

  const actions = node("div", undefined, "actions");
  const previewBtn = node("button", "预览差异", "primary");
  previewBtn.type = "submit";
  const saveDraftBtn = button("保存凭证草稿", () => void onSaveDraft());
  actions.append(previewBtn, saveDraftBtn);

  form.append(
    node("h2", "核对外部凭证（元）"),
    node("p", "按银行或钱包月账单填写以「元」为单位的期初、流出、流入与期末金额（信用卡欠款填正数）。", "muted"),
    ...(draftNotice.textContent ? [draftNotice] : []),
    choices,
    entries,
    actions,
  );
  return form;
}

export function readMonthlyEvidenceFromForm(form: HTMLFormElement) {
  const evidence = {
    sources: [] as SourceEvidenceRow[],
    statements: [] as StatementEvidenceRow[],
  };
  for (const group of form.querySelectorAll("fieldset")) {
    const values = new Map<string, string>();
    for (const input of group.querySelectorAll<HTMLInputElement | HTMLSelectElement>("input,select")) {
      values.set(input.name, input.value.trim());
    }
    if (group.name === "sources") {
      evidence.sources.push({
        source_platform: values.get("source_platform") ?? "",
        source_layer: (values.get("source_layer") ?? "payer_channel") as keyof typeof LAYERS,
        source_account_id: values.get("source_account_id") ?? "",
        currency: (values.get("currency") ?? "").toUpperCase(),
        count: Number(values.get("count") ?? "0"),
        amount_cents: parseYuanToCents(values.get("amount_yuan") ?? "", { allowNegative: false, allowZero: true }),
        reference: values.get("reference") ?? "",
      });
    } else if (group.name === "statements") {
      evidence.statements.push({
        account_id: values.get("account_id") ?? "",
        currency: (values.get("currency") ?? "").toUpperCase(),
        opening_cents: parseYuanToCents(values.get("opening_yuan") ?? "", { allowNegative: true, allowZero: true }),
        debit_cents: parseYuanToCents(values.get("debit_yuan") ?? "", { allowNegative: false, allowZero: true }),
        credit_cents: parseYuanToCents(values.get("credit_yuan") ?? "", { allowNegative: false, allowZero: true }),
        closing_cents: parseYuanToCents(values.get("closing_yuan") ?? "", { allowNegative: true, allowZero: true }),
        reference: values.get("reference") ?? "",
      });
    }
  }
  return evidence;
}

function historyPanel(api: LedgerApi, base: string) {
  const panel = node("section", undefined, "panel filter-panel");
  const list = node("ul", undefined, "record-list");
  const snapshot = node("div");
  let request = 0;

  async function load(version?: number) {
    const seq = ++request;
    snapshot.replaceChildren();
    const target = version ? snapshot : list;
    target.replaceChildren(node("p", "读取中…", "muted"));
    try {
      if (version) {
        const saved = await api<Snapshot>(`${base}?version=${version}`);
        if (seq === request) {
          snapshot.replaceChildren(reportView(saved.report, `${saved.report.month} · 已确认 v${saved.version}（只读）`));
        }
        return;
      }
      const { versions } = await api<{ versions: Version[] }>(base);
      if (seq !== request) return;
      list.replaceChildren();
      if (!versions.length) {
        list.append(node("li", "本月暂无已确认版本。", "muted"));
        return;
      }
      for (const item of versions) {
        const li = node("li");
        const main = node("div");
        const confirmer = item.confirmed_by_name?.trim() || "成员";
        main.append(
          node("strong", `v${item.version} · ${formatDateTime(item.confirmed_at)}`),
          node("span", `确认人：${confirmer}`, "muted detail"),
        );
        const techDetails = node("details", undefined, "inline-edit");
        techDetails.append(
          node("summary", "技术摘要"),
          node("code", item.preview_hash, "muted detail"),
        );
        main.append(techDetails);

        const row = node("div", undefined, "row-main");
        row.append(main, button(`查看 v${item.version}`, () => void load(item.version)));
        li.append(row);
        list.append(li);
      }
    } catch (error) {
      if (seq === request) target.replaceChildren(node("p", errorMessage(error), "tone-loss"));
    }
  }

  const head = node("div", undefined, "bar-header");
  head.append(node("h2", "已确认版本"), button("刷新历史版本", () => void load()));
  panel.append(head, list, snapshot);
  void load();
  return { panel, refresh: () => load() };
}

function periodPage(api: LedgerApi, space: OverviewSpace, month: string, inform: (text: string, isError?: boolean) => void) {
  const base = `/api/spaces/${encodeURIComponent(space.id)}/monthly/${month}`;
  const page = node("div", undefined, "overview-results");
  const editor = node("div");
  const result = node("div", undefined, "overview-results");
  result.setAttribute("role", "status");
  const history = historyPanel(api, base);
  page.append(editor, result, history.panel);
  let generation = 0;
  let form: HTMLFormElement | undefined;
  let initialDraftLoaded = false;
  let initialDraft: EvidenceDraftResponse["draft"] = null;

  function invalidate() {
    generation++;
    result.replaceChildren(node("p", "凭证已修改，请重新点击「预览差异」。", "review-block-hint"));
  }

  async function saveDraft() {
    if (!form) return;
    if (!form.reportValidity()) return;
    try {
      const evidence = readMonthlyEvidenceFromForm(form);
      await api(`${base}/evidence-draft`, "POST", evidence);
      inform("本月凭证草稿已保存。");
    } catch (error) {
      inform(errorMessage(error), true);
    }
  }

  async function preview() {
    const seq = ++generation;
    let evidence: { sources?: SourceEvidenceRow[]; statements?: StatementEvidenceRow[] } = {};
    if (form) {
      if (!form.reportValidity()) return;
      try {
        evidence = readMonthlyEvidenceFromForm(form);
      } catch (error) {
        result.replaceChildren(node("p", errorMessage(error), "review-block-hint"));
        return;
      }
    }
    result.replaceChildren(node("p", "正在核算实时账目…", "muted"));
    try {
      if (!initialDraftLoaded) {
        const draftRes = await api<EvidenceDraftResponse>(`${base}/evidence-draft`).catch(() => null);
        if (seq !== generation) return;
        initialDraftLoaded = true;
        initialDraft = draftRes?.draft ?? null;
        if (initialDraft && !form) {
          evidence = {
            sources: initialDraft.sources,
            statements: initialDraft.statements,
          };
        }
      }
      const data = await api<Preview>(`${base}/preview`, "POST", evidence);
      if (seq !== generation) return;
      if (!form) {
        form = evidenceForm(data.after, initialDraft, invalidate, saveDraft);
        editor.replaceChildren(form);
        form.onsubmit = (event) => {
          event.preventDefault();
          void preview();
        };
      }
      const { before, after, preview_hash, expense_delta_base_cents } = data;
      const reviewed = JSON.stringify(readMonthlyEvidenceFromForm(form));
      const summary = node("div", undefined, "panel filter-panel");
      if (before) {
        const detail = node("details");
        detail.append(
          node("summary", `展开对比上版 v${before.version}（${formatMonthlyTotals(before.report)}）`),
          reportView(before.report, `已确认 v${before.version}`),
        );
        summary.append(
          node(
            "strong",
            `较 v${before.version} 净支出变化：${formatMoney(expense_delta_base_cents ?? 0, after.base_currency, true)}`,
          ),
          detail,
        );
      } else {
        summary.append(node("strong", "首次月度核对 · 本月尚未保存已确认版本"));
      }
      summary.append(
        node("p", "确认后会保存一份只读月报快照，用于留档和后续版本对比。", "muted detail"),
      );

      const approval = node("div", undefined, "actions");
      const check = textInput("approve", "", "checkbox");
      const label = node("label", undefined, "checkbox-field");
      label.append(check, `我已核对「${space.name} · ${month}」的凭证与差异`);
      const save = button(
        `确认并保存 v${(before?.version ?? 0) + 1}`,
        async () => {
          if (seq !== generation || !check.checked || !form || !page.isConnected) return;
          if (JSON.stringify(readMonthlyEvidenceFromForm(form)) !== reviewed) return invalidate();
          ++generation;
          form.inert = true;
          result.replaceChildren(node("p", "正在保存月报快照…", "muted"));
          try {
            const saved = await api<Preview & { version: number; confirmed_at: string }>(
              `${base}/confirm`,
              "POST",
              { ...evidence, preview_hash },
            );
            result.replaceChildren(
              reportView(saved.after, `已确认 v${saved.version} · ${formatDateTime(saved.confirmed_at)}`),
            );
            inform(`月度对账 v${saved.version} 已确认保存。`);
          } catch (error) {
            const status = (error as { status?: number })?.status;
            result.replaceChildren(
              node(
                "p",
                status && status < 500
                  ? errorMessage(error)
                  : "确认结果暂不确定，请先刷新下方已确认版本列表检查，避免重复确认。",
                "review-block-hint",
              ),
            );
          } finally {
            form.inert = false;
            if (page.isConnected) void history.refresh();
          }
        },
        "primary",
      );
      save.disabled = true;
      check.onchange = () => {
        save.disabled = !check.checked;
      };
      approval.append(label, save);
      result.replaceChildren(summary, reportView(after, `${month} · 实时预览（未确认）`, before?.report), approval);
    } catch (error) {
      if (seq !== generation) return;
      result.replaceChildren(node("p", errorMessage(error), "review-block-hint"));
      if (!form) result.append(button("重新预览", () => void preview()));
    }
  }

  void preview();
  return page;
}

export function buildMonthlyPage(params: {
  api: LedgerApi;
  selected: OverviewSpace;
  initialMonth: string;
  inform: (text: string, isError?: boolean) => void;
  onMonthChange: (month: string) => void;
  openReview: (month: string) => Promise<void>;
}) {
  const { api, selected, initialMonth, inform, onMonthChange, openReview } = params;
  const page = node("div", undefined, "overview monthly");
  const head = node("div", undefined, "overview-head");
  const titleBlock = node("div");
  titleBlock.append(
    node("h2", "月度对账", "page-title"),
    node("p", `${selected.name} · 本位币 ${selected.base_currency} · 所有金额均以元展示与录入`, "muted detail"),
  );

  const defaultMonth = initialMonth || dateRangeForPreset("this_month", selected.timezone).date_from.slice(0, 7);
  const month = textInput("month", defaultMonth, "month");
  const body = node("div");

  function load() {
    if (/^[1-9]\d{3}-(0[1-9]|1[0-2])$/.test(month.value)) {
      onMonthChange(month.value);
      body.replaceChildren(periodPage(api, selected, month.value, inform));
    } else {
      body.replaceChildren(node("p", "请选择有效月份（YYYY-MM）。", "muted"));
    }
  }
  month.onchange = load;
  month.oninput = () => {
    if (/^[1-9]\d{3}-(0[1-9]|1[0-2])$/.test(month.value)) load();
  };

  const controls = node("div", undefined, "actions");
  controls.append(
    field("账期", month),
    button("查看本月待核", () => {
      if (month.value) void openReview(month.value);
    }),
  );
  head.append(titleBlock, controls);
  page.append(head, body);
  load();
  return page;
}
