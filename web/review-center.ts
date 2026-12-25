import type { LedgerApi } from "./bill-model";
import type { AccountItem } from "./dictionaries";
import { centsToYuanInput, formatDateTime } from "./format";
import type { ReviewQueuePayment, ReviewQueueResponse } from "./review";

interface Rule {
  id: string;
  channel_id: string;
  currency: string;
  account_id: string;
}

const LABELS = {
  fund: "补齐资金账户",
  correct: "更正资金账户",
  remember: "保存建议",
  forget: "移除建议",
  link: "关联退款",
  unlink: "解除退款关联",
  reject: "驳回候选",
  orphan: "确认跨期退款",
  reopen: "重新待核",
};

export interface History {
  space_id: string;
  rules: Rule[];
  events: {
    id: number;
    action: keyof typeof LABELS;
    target_id: string;
    created_at: string;
    details: {
      account?: string;
      previous?: string;
      channel?: string;
      currency: string;
      amount?: number;
      item?: string;
      candidate?: string;
      version?: number;
      event?: number;
      batch?: string;
    };
  }[];
  more: boolean;
}

function el<K extends keyof HTMLElementTagNameMap>(tag: K, text = "", className = "") {
  const element = document.createElement(tag);
  element.textContent = text;
  element.className = className;
  return element;
}

function button(text: string, click: (btn: HTMLButtonElement) => void) {
  const btn = el("button", text);
  btn.type = "button";
  btn.onclick = () => click(btn);
  return btn;
}

function label(text: string, field: HTMLElement) {
  const node = el("label", text);
  node.append(field);
  return node;
}

function select(title: string, options: [string, string][]) {
  const field = el("select");
  for (const [value, text] of [["", title], ...options] as [string, string][]) {
    field.add(new Option(text, value));
  }
  return field;
}

export function reviewFilters(
  data: ReviewQueueResponse,
  apply: (filtered: ReviewQueueResponse, month: string) => void,
  options?: { onMonthChange?: (month: string) => void },
) {
  const bar = el("form", "", "actions");
  const month = el("input");
  month.type = "month";
  const keyword = el("input");
  keyword.type = "search";
  keyword.placeholder = "商户、标题或单号";
  const currency = el("input");
  currency.maxLength = 3;
  currency.placeholder = "如 CNY";
  const ids = new Set([
    ...[...data.payments, ...data.order_items, ...(data.refunds ?? []), ...(data.incomes ?? [])].flatMap(
      (row) => row.source_account_ids ?? [],
    ),
    ...(data.source_conflicts ?? []).flatMap((row) => (row.source_account_id ? [row.source_account_id] : [])),
  ]);
  const source = select(
    "全部来源账户",
    [...ids].sort().map((id) => [id, id]),
  );
  const fromSource = (row: { source_account_ids?: string[] }) =>
    !source.value || row.source_account_ids?.includes(source.value);
  const submit = el("button", "筛选交易");
  bar.append(
    label("账月", month),
    label("币种", currency),
    label("来源账户", source),
    label("关键词", keyword),
    submit,
    button("清空", () => {
      bar.reset();
      options?.onMonthChange?.("");
      apply(data, "");
    }),
  );
  const total = data.counts.source_conflicts ?? 0;
  const loaded = data.source_conflicts?.length ?? 0;
  if (total > loaded) {
    bar.append(
      el(
        "p",
        `多源导入冲突共 ${total} 条，仅加载最近 ${loaded} 条。处理后刷新可继续查看更早记录。`,
        "review-block-hint",
      ),
    );
  }
  bar.onsubmit = (event) => {
    event.preventDefault();
    const nextMonth = month.value.trim();
    options?.onMonthChange?.(nextMonth);
    const matches = (date: string, code: string, ...words: unknown[]) =>
      date.startsWith(nextMonth) &&
      (!currency.value || currency.value.trim().toUpperCase() === code) &&
      words.join(" ").toLowerCase().includes(keyword.value.trim().toLowerCase());
    apply(
      {
        ...data,
        payments: data.payments.filter(
          (p) =>
            fromSource(p) &&
            matches(
              p.paid_on,
              p.currency,
              p.payment_id,
              p.channel_account_name,
              p.external_payment_no,
              p.funding_account_name,
              ...p.items.flatMap((i) => [i.merchant_name, i.title]),
            ),
        ),
        order_items: data.order_items.filter(
          (i) =>
            fromSource(i) &&
            matches(i.paid_on, i.payment_currency, i.payment_id, i.merchant_name, i.title),
        ),
        incomes: (data.incomes ?? []).filter(
          (i) => fromSource(i) && matches(i.received_on, i.currency, i.id, i.title, i.counterparty_name),
        ),
        refunds: (data.refunds ?? []).filter(
          (r) =>
            fromSource(r) &&
            matches(
              r.refunded_on,
              r.currency,
              r.id,
              r.counterparty_name,
              r.original_external_order_no,
              r.external_refund_no,
              r.candidate_title,
              r.candidate_merchant_name,
            ),
        ),
        source_conflicts: (data.source_conflicts ?? []).filter(
          (s) =>
            (!source.value || source.value === s.source_account_id) &&
            matches(s.occurred_on, s.currency, s.source_platform, s.source_row_key, s.counterparty_name),
        ),
      },
      nextMonth,
    );
  };
  return bar;
}

export function reviewCenter(params: {
  payments: ReviewQueuePayment[];
  accounts: AccountItem[];
  history: History;
  api: LedgerApi;
  run: (btn: HTMLButtonElement, task: () => Promise<string>) => Promise<void>;
  inform: (message: string, error?: boolean) => void;
}) {
  const { accounts, history, api, run, inform } = params;
  const base = `/api/spaces/${encodeURIComponent(history.space_id)}/review-queue`;
  const names = new Map(accounts.map((a) => [a.id, a.name]));
  const name = (id: string) => names.get(id) ?? "已删除账户";
  const funding = accounts.filter((a) => !a.is_archived && a.account_kind === "funding_account");
  const picker = (currency?: string) =>
    select(
      "选择资金账户",
      funding.filter((a) => !currency || a.currency === currency).map((a) => [a.id, `${a.name} · ${a.currency}`]),
    );

  function commit(btn: HTMLButtonElement, body: object) {
    void run(btn, async () => {
      await api(base + "/confirm", "POST", body);
      return "已保存，可在下方处理记录中查看或更正。";
    });
  }

  const panel = el("section", "", "panel review-center");
  const pending = params.payments.filter(
    (p) =>
      p.reasons.length === 1 &&
      p.reasons[0] === "missing_funding_account" &&
      p.items.every((i) => i.reconcile_status === "reconciled"),
  );

  if (pending.length) {
    const form = el("div");
    const account = picker();
    const remember = el("input");
    remember.type = "checkbox";
    const diff = el("div");
    diff.setAttribute("aria-live", "polite");
    const checks = pending.map((p) => {
      const check = el("input");
      check.type = "checkbox";
      const rule = history.rules.find((r) => r.channel_id === p.channel_account_id && r.currency === p.currency);
      const description = [
        p.paid_on,
        p.source_account_ids?.join(" / "),
        p.channel_account_name,
        p.items[0]?.merchant_name,
        p.items[0]?.title,
        p.currency + " " + centsToYuanInput(p.amount_cents),
        p.external_payment_no,
      ]
        .filter(Boolean)
        .join(" · ");
      const row = el("label", "", "checkbox-field");
      row.append(check, el("span", description));
      if (rule && funding.some((a) => a.id === rule.account_id && a.currency === p.currency)) {
        row.append(el("strong", "建议 " + name(rule.account_id)));
      }
      form.append(row);
      return { check, p, description };
    });
    form.onchange = () => diff.replaceChildren();

    const preview = button("预览差异", () => {
      diff.replaceChildren();
      const selected = checks.filter((i) => i.check.checked);
      const target = funding.find((a) => a.id === account.value);
      if (
        !target ||
        !selected.length ||
        selected.length > 5 ||
        selected.some((i) => i.p.currency !== target.currency)
      ) {
        diff.append(el("p", "请选择 1–5 笔支付和同币种资金账户。", "review-block-hint"));
        return;
      }
      const channel = selected[0]!.p.channel_account_id;
      if (
        remember.checked &&
        (!channel ||
          selected.some((i) => i.p.channel_account_id !== channel) ||
          history.rules.some((r) => r.channel_id === channel && r.currency === target.currency))
      ) {
        diff.append(el("p", "记住建议需要同支付渠道；若已有建议请先在下方移除。", "review-block-hint"));
        return;
      }
      const body = {
        action: "fund",
        account_id: target.id,
        remember: remember.checked,
        rows: selected.map(({ p }) => ({ id: p.payment_id, version: p.version })),
      };
      for (const { description } of selected) {
        diff.append(el("p", `${description} · 未指认 → ${target.name} · 待核 → 已核对`));
      }
      if (body.remember && channel) {
        diff.append(el("p", `保存建议 · ${name(channel)}（${target.currency}）→ ${target.name}`));
      }
      const confirm = button(`确认 ${selected.length} 笔`, (btn) => commit(btn, body));
      confirm.className = "primary";
      diff.append(confirm);
    });

    const actions = el("div", "", "actions");
    const save = label("记住此渠道与币种的建议账户", remember);
    save.className = "checkbox-field";
    actions.append(label("补齐至", account), save, preview);
    form.append(actions, diff);
    panel.append(
      el("h2", "批量补齐资金账户"),
      el("p", "每次最多勾选 5 笔同币种支付，先预览确认再保存。", "muted detail"),
      form,
    );
  }

  if (history.rules.length > 0 || history.events.length > 0) {
    const details = el("details");
    details.append(el("summary", `账户建议（${history.rules.length}）与处理记录（${history.events.length}）`));
    for (const rule of history.rules) {
      const line = el("div", "", "actions");
      line.append(
        el("span", `${name(rule.channel_id)}（${rule.currency}）→ ${name(rule.account_id)}`),
        button("移除建议", (btn) => commit(btn, { action: "forget", rule_id: rule.id })),
      );
      details.append(line);
    }
    const list = el("div", "", "ledger-list");
    function append(page: History) {
      for (const entry of page.events) {
        const d = entry.details;
        const row = el("article", "", "review-card");
        const summary = [
          formatDateTime(entry.created_at),
          LABELS[entry.action],
          d.amount !== undefined ? `${d.currency} ${centsToYuanInput(d.amount)}` : "",
          d.channel ? name(d.channel) : "",
          d.previous ? `${name(d.previous)} →` : "",
          d.account ? name(d.account) : "",
          d.event ? `更正 #${d.event}` : "",
        ]
          .filter(Boolean)
          .join(" · ");
        row.append(el("p", `#${entry.id} · ${summary}`));
        const actions = el("div", "", "actions");
        if (entry.action === "fund" || entry.action === "correct") {
          const next = picker(d.currency);
          actions.append(
            label("改为资金账户", next),
            button("更正账户", (btn) => {
              if (!next.value || next.value === d.account) return inform("请选择不同的资金账户。", true);
              if (window.confirm(`将该笔支付从「${name(d.account!)}」更正到「${name(next.value)}」？`)) {
                commit(btn, { action: "correct", event_id: entry.id, account_id: next.value });
              }
            }),
          );
        } else if (entry.action === "link" || entry.action === "orphan") {
          const linked = entry.action === "link";
          actions.append(
            button(linked ? "解除关联并重新待核" : "重新放回待核", (btn) => {
              if (
                window.confirm(
                  linked
                    ? "解除关联后退款将重新按退款日计入未匹配冲减，确认继续？"
                    : "将这笔跨期退款重新放回待核队列？",
                )
              ) {
                commit(btn, { action: linked ? "unlink" : "reopen", event_id: entry.id });
              }
            }),
          );
        }
        row.append(actions);
        list.append(row);
      }
      if (page.more) {
        list.append(
          button("加载更早记录", async (btn) => {
            btn.disabled = true;
            try {
              const older = await api<History>(base + "/history?before=" + page.events.at(-1)!.id);
              if (older.space_id !== history.space_id) throw new Error();
              btn.remove();
              append(older);
            } catch {
              btn.disabled = false;
              inform("读取处理记录失败。", true);
            }
          }),
        );
      }
    }
    append(history);
    details.append(list);
    panel.append(details);
  }

  return panel;
}
