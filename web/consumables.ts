import type { Consumable, manageConsumable } from "../src/ledger/consumables";
import { idempotencyKeyForSubmission, type LedgerApi } from "./bill-model";
import { field, node, textInput } from "./ui";

type List = Extract<ReturnType<typeof manageConsumable>, { consumables: unknown }>;
type Detail = Extract<ReturnType<typeof manageConsumable>, { logs: unknown }>;
const labels = {
  purchase: "采购入库",
  restock: "补录库存",
  open: "开封",
  finish: "用完",
  return: "退货扣减",
  shortfall: "退货库存不足，未扣减",
  archive: "归档",
  restore: "恢复",
  calibrate: "人工校准",
};
function numberInput(name: string, value = 1, min = 0) {
  const input = textInput(name, String(value), "number");
  input.min = String(min);
  input.required = true;
  return input;
}
function picker(optional: boolean) {
  const select = node("select");
  select.name = "consumable_id";
  if (optional) select.add(new Option("暂不关联", ""));
  select.add(new Option("+ 新建品目", "new"));
  const name = textInput("new_consumable_name");
  name.placeholder = "新消耗品名称";
  const box = node("div", undefined, "stock-fields");
  const nameField = field("新建品目", name);
  box.append(field("关联消耗品", select), nameField);
  const sync = () => {
    nameField.hidden = select.value !== "new";
    name.required = !nameField.hidden;
  };
  select.onchange = sync;
  sync();
  return {
    box,
    load(rows: Consumable[]) {
      for (const row of rows) if (row.status === "active") select.add(new Option(row.name, row.id));
    },
    value() {
      if (select.value === "new") return { new_consumable_name: name.value.trim() };
      return select.value ? { consumable_id: select.value } : {};
    },
  };
}
export function consumableChoice(
  type: HTMLSelectElement,
  api: LedgerApi,
  base: string,
  review?: HTMLDetailsElement,
) {
  const choice = picker(true);
  const quantity = numberInput("quantity", 1, 1);
  if (!review) choice.box.append(field("购买数量", quantity));
  let loaded = false;
  const sync = () => {
    choice.box.hidden = type.value !== "consumable_purchase";
    for (const control of choice.box.querySelectorAll("input,select"))
      (control as HTMLInputElement).disabled = choice.box.hidden;
    if (!choice.box.hidden && (!review || review.open) && !loaded) {
      loaded = true;
      void api<List>(base + "/consumables")
        .then((data) => choice.load(data.consumables))
        .catch(() => {
          loaded = false;
          choice.box.append(node("small", "品目加载失败，可稍后认领。"));
        });
    }
  };
  review?.addEventListener("toggle", sync);
  type.addEventListener("change", sync);
  sync();
  const key = idempotencyKeyForSubmission();
  return {
    box: choice.box,
    value() {
      if (choice.box.hidden) return {};
      const target = choice.value();
      if (!review) return { ...target, quantity: quantity.valueAsNumber };
      return Object.keys(target).length ? { ...target, idempotency_key: key(target) } : {};
    },
  };
}

export async function buildConsumables(
  space: { id: string },
  deps: { api: LedgerApi; inform: (text: string, error?: boolean) => void },
) {
  const path = "/api/spaces/" + space.id + "/consumables";
  const load = () => deps.api<List>(path + "?status=all");
  let data = await load();
  const page = node("section", undefined, "asset-page");
  const filter = node("select");
  filter.setAttribute("aria-label", "消耗品状态");
  for (const [key, label] of Object.entries({
    active: "活跃",
    low: "低库存",
    archived: "已归档",
    all: "全部",
  }))
    filter.add(new Option(label, key));
  const head = node("div", undefined, "bar-header");
  const add = node("button", "+ 新建消耗品", "primary");
  head.append(node("h2", "消耗品", "page-title"), filter, add);
  const metrics = node("div", undefined, "metric-grid");
  const pending = node("details", undefined, "panel asset-row");
  const list = node("div", undefined, "stock-list");
  page.append(head, metrics, pending, list);
  function submit(
    label: string,
    payload: () => Record<string, unknown>,
    form?: HTMLFormElement,
    modalActions?: HTMLDivElement,
  ) {
    const button = node("button", label, "primary");
    const key = idempotencyKeyForSubmission();
    const error = node("p", undefined, "modal-error");
    error.hidden = true;
    async function run(e: Event) {
      e.preventDefault();
      if (button.disabled) return;
      button.disabled = true;
      try {
        const body = payload();
        await deps.api(path, "POST", { ...body, idempotency_key: key(body) });
        form?.closest("dialog")?.close();
        if (body.action === "restore" || body.action === "create" || body.action === "claim")
          filter.value = "active";
        try {
          data = await load();
          render();
        } catch {
          deps.inform("已保存，请刷新查看库存。", true);
        }
      } catch (err) {
        button.disabled = false;
        const message = err instanceof Error ? err.message : "操作失败";
        if (form) {
          error.textContent = message;
          error.hidden = false;
        } else deps.inform(message, true);
      }
    }
    if (form) {
      form.onsubmit = run;
      if (modalActions) {
        modalActions.append(button);
        form.append(error, modalActions);
      } else {
        form.append(error, button);
      }
    } else button.onclick = run;
    return button;
  }
  function modal(title: string) {
    const dialog = node("dialog", undefined, "modal-dialog");
    const form = node("form", undefined, "modal-form");
    const actions = node("div", undefined, "modal-actions");
    const cancel = node("button", "取消");
    cancel.type = "button";
    cancel.onclick = () => dialog.close();
    actions.append(cancel);
    form.append(node("h2", title));
    dialog.append(form);
    page.append(dialog);
    dialog.onclose = () => dialog.remove();
    dialog.addEventListener("click", (event) => {
      if (event.target === dialog) dialog.close();
    });
    dialog.showModal();
    return { form, actions };
  }
  add.onclick = () => {
    const { form, actions } = modal("新建消耗品");
    const name = textInput("name");
    name.required = true;
    const stock = numberInput("unopened_stock", 0),
      threshold = numberInput("low_stock_threshold");
    const unit = textInput("unit_label"),
      category = textInput("category"),
      notes = textInput("notes");
    const grid = node("div", undefined, "modal-grid");
    grid.append(
      field("初始未开封库存", stock),
      field("单位", unit),
      field("低库存阈值", threshold),
      field("分类", category),
    );
    form.append(field("名称", name), grid, field("备注", notes));
    submit(
      "保存",
      () => ({
        action: "create",
        name: name.value,
        unopened_stock: stock.valueAsNumber,
        low_stock_threshold: threshold.valueAsNumber,
        unit_label: unit.value || null,
        category: category.value || null,
        notes: notes.value || null,
      }),
      form,
      actions,
    );
    name.focus();
  };
  function card(row: Consumable) {
    const item = node("article", undefined, "panel asset-row");
    const title = node("div", undefined, "bar-header");
    title.append(
      node("h3", row.name),
      node(
        "span",
        "未开封 " + row.unopened_stock + " " + (row.unit_label ?? "件"),
        row.low_stock ? "badge badge-warn ds-num" : "badge ds-num",
      ),
    );
    item.append(title);
    if (row.low_stock) item.append(node("strong", "低库存 · 待补货", "badge badge-warn consumable-low-badge"));
    const facts = node("dl", undefined, "asset-facts consumable-facts");
    const fact = (label: string, value: string, valueClass = "ds-num") => {
      const box = node("div");
      box.append(node("dt", label, "metric-label"), node("dd", value, valueClass));
      facts.append(box);
    };
    fact("开封日", row.opened_on ?? "暂无在用件");
    fact("平均周期", row.average_days === null ? "暂无历史周期" : row.average_days + " 天");
    const days = row.remaining_days;
    const finishClass =
      days === null
        ? "ds-num"
        : days < 0
          ? "ds-num tone-loss"
          : days <= 7
            ? "ds-num tone-warn"
            : "ds-num";
    fact(
      "预计用完日",
      days === null
        ? "—"
        : row.expected_finish_on + " · " + (days < 0 ? "已超 " + -days + " 天" : "剩 " + days + " 天"),
      finishClass,
    );
    item.append(facts);
    const actions = node("div", undefined, "actions");
    const command = (action: string) => ({ action, consumable_id: row.id });
    function adjust(calibrate: boolean) {
      const button = node("button", calibrate ? "校准库存" : "+ 补录未开封库存");
      button.onclick = () => {
        const { form, actions: modalActions } = modal(row.name + " · " + button.textContent);
        const quantity = numberInput(
          calibrate ? "unopened_stock" : "quantity",
          calibrate ? row.unopened_stock : 1,
          calibrate ? 0 : 1,
        );
        form.append(field(calibrate ? "实际未开封库存" : "补录数量", quantity));
        submit(
          "确认",
          () => ({
            ...command(calibrate ? "calibrate" : "restock"),
            [quantity.name]: quantity.valueAsNumber,
          }),
          form,
          modalActions,
        );
        quantity.focus();
      };
      return button;
    }
    if (row.needs_calibration)
      item.append(node("p", "整件退货时库存不足，未扣减。请人工校准未开封库存。", "review-banner"));
    if (row.status === "active") {
      const open = submit("开封一件", () => command("open"));
      open.disabled = !!row.opened_on || !row.unopened_stock;
      const finish = submit("已用完", () => command("finish"));
      finish.disabled = !row.opened_on;
      actions.append(open, finish, adjust(false));
      if (!row.unopened_stock) item.append(node("small", "未开封库存为 0，补录后才能开封。", "muted"));
      if (row.needs_calibration) actions.append(adjust(true));
    } else actions.append(submit("恢复启用", () => command("restore")));
    const details = node("details", undefined, "consumable-details");
    details.append(node("summary", "详情与历史日志"));
    const meta = [row.category, "低库存阈值 " + row.low_stock_threshold, row.notes]
      .filter(Boolean)
      .join(" · ");
    details.append(node("p", meta, "muted detail ds-num"));
    function addControls() {
      const controls = node("div", undefined, "actions");
      controls.append(submit("停用归档", () => command("archive")));
      if (data.unclaimed.length) {
        const orders = node("select");
        orders.setAttribute("aria-label", "待认领采购");
        for (const p of data.unclaimed)
          orders.add(new Option(p.paid_on + " " + p.title + " × " + p.quantity, p.order_item_id));
        controls.append(
          orders,
          submit("认领入库", () => ({ ...command("claim"), order_item_id: orders.value })),
        );
      }
      details.insertBefore(controls, logs);
    }
    const logs = node("div", undefined, "consumable-logs");
    details.append(logs);
    let loading = false;
    details.ontoggle = async () => {
      if (!details.open || logs.childElementCount || loading) return;
      if (row.status === "active" && !details.querySelector(".actions")) addControls();
      loading = true;
      logs.replaceChildren();
      try {
        const result = await deps.api<Detail>(path, "POST", command("get"));
        if (!result.logs.length) {
          logs.append(node("p", "暂无日志", "muted detail"));
        } else {
          const ul = node("ul", undefined, "consumable-log-list");
          for (const l of result.logs) {
            const li = node("li", undefined, "consumable-log-row");
            const main = node("span", undefined, "consumable-log-main");
            main.append(
              node("span", l.occurred_on, "consumable-log-date ds-num"),
              node("span", labels[l.event], "consumable-log-event"),
            );
            li.append(main);
            if (l.stock_delta) {
              const deltaText = (l.stock_delta > 0 ? "+" : "") + l.stock_delta;
              li.append(
                node(
                  "span",
                  deltaText,
                  "consumable-log-delta ds-num " + (l.stock_delta > 0 ? "tone-gain" : "tone-loss"),
                ),
              );
            }
            ul.append(li);
          }
          logs.append(ul);
        }
      } catch {
        logs.append(node("p", "读取失败，请重新展开。", "tone-loss detail"));
      } finally {
        loading = false;
      }
    };
    item.append(actions, details);
    return item;
  }
  function render() {
    metrics.replaceChildren();
    const s = data.summary;
    const metricEntries: ReadonlyArray<readonly [string, number, boolean]> = [
      ["在用件数", s.in_use, false],
      ["7 天内预计用完（含已超期）", s.due_soon, s.due_soon > 0],
      ["低库存待补货", s.low_stock, s.low_stock > 0],
      ["待认领采购", s.unclaimed, s.unclaimed > 0],
    ];
    for (const [label, count, warn] of metricEntries) {
      const box = node("div", undefined, warn ? "panel metric-card metric-warn" : "panel metric-card");
      box.append(node("span", label, "metric-label"), node("strong", String(count), "metric-value"));
      metrics.append(box);
    }
    pending.hidden = !s.unclaimed;
    pending.replaceChildren(node("summary", "待认领的消耗品采购 · " + s.unclaimed));
    if (s.unclaimed) {
      const form = node("form", undefined, "stock-fields");
      const orders = node("select");
      for (const p of data.unclaimed) {
        orders.add(
          new Option(
            p.paid_on + " · " + p.merchant_name + " · " + p.title + " × " + p.quantity,
            p.order_item_id,
          ),
        );
      }
      const choice = picker(false);
      choice.load(data.consumables);
      form.append(field("待认领采购", orders), choice.box);
      submit("认领入库", () => ({ action: "claim", order_item_id: orders.value, ...choice.value() }), form);
      pending.append(form);
    }
    const rows = data.consumables.filter(
      (r) => filter.value === "all" || filter.value === r.status || (filter.value === "low" && r.low_stock),
    );
    list.replaceChildren(...rows.map(card));
    if (!rows.length) list.append(node("p", "暂无符合条件的消耗品。", "panel muted"));
  }
  filter.onchange = render;
  render();
  return page;
}
