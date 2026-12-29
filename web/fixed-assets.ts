import type { FixedAsset, manageFixedAsset } from "../src/ledger/fixed-assets";
import { createAttachmentSection, type AttachmentUiDeps } from "./attachments";
import type { AccountItem } from "./dictionaries";
import { formatMoney, parseOptionalYuanToCents } from "./format";
import { field, node, textInput } from "./ui";

const labels = { active: "在用", idle: "闲置", sold: "已售出", scrapped: "已报废", returned: "已退货" };
type AssetList = Extract<ReturnType<typeof manageFixedAsset>, { assets: unknown }>;

function statuses(options: string[]) {
  const select = node("select");
  select.name = "status";
  for (const [key, label] of Object.entries(labels)) if (options.includes(key)) select.add(new Option(label, key));
  return select;
}

export function assetChoice(type: HTMLSelectElement) {
  const checkbox = textInput("create_fixed_asset", "yes", "checkbox");
  checkbox.checked = true;
  const label = node("label", undefined, "checkbox-field");
  label.append(checkbox, "自动建档，可在「资产」页查看和补充保修");
  const sync = () => {
    label.hidden = type.value !== "asset_purchase";
  };
  type.addEventListener("change", sync);
  sync();
  return { label, checkbox };
}

export async function buildAssets(space: { id: string; base_currency: string }, deps: AttachmentUiDeps) {
  const base = "/api/spaces/" + space.id;
  const path = base + "/fixed-assets";
  const page = node("section", undefined, "asset-page");
  const money = (amount: number | null) =>
    amount === null ? "成本未知" : formatMoney(amount, space.base_currency);
  const filter = statuses(Object.keys(labels));
  filter.setAttribute("aria-label", "资产状态");
  filter.add(new Option("全部", ""), 0);
  filter.value = "";
  const [initial, { accounts }] = await Promise.all([
    deps.api<AssetList>(path),
    deps.api<{ accounts: AccountItem[] }>(base + "/accounts?include_archived=false"),
  ]);
  let data = initial;
  const head = node("div", undefined, "bar-header");
  const add = node("button", "+ 补录旧物", "primary");
  add.onclick = () => edit();
  head.append(node("h2", "固定资产", "page-title"), add);
  const metrics = node("div", undefined, "metric-grid");
  const tools = node("div", undefined, "bar-header");
  const count = node("strong", undefined, "ds-num");
  tools.append(count, filter);
  const list = node("div", undefined, "asset-list");
  page.append(head, metrics, tools, list);

  function modal(title: string, submit: string, build: (form: HTMLFormElement) => () => object) {
    const dialog = node("dialog", undefined, "modal-dialog");
    const form = node("form", undefined, "modal-form");
    form.append(node("h2", title));
    const payload = build(form);
    const error = node("div", undefined, "modal-error");
    error.hidden = true;
    const actions = node("div", undefined, "modal-actions");
    const cancel = node("button", "取消");
    cancel.type = "button";
    cancel.onclick = () => dialog.close();
    const save = node("button", submit, "primary");
    actions.append(cancel, save);
    form.append(error, actions);
    dialog.append(form);
    page.append(dialog);
    dialog.onclose = () => dialog.remove();
    form.onsubmit = async (event) => {
      event.preventDefault();
      save.disabled = true;
      try {
        const { asset } = await deps.api<{ asset: FixedAsset }>(path, "POST", payload());
        dialog.close();
        if (filter.value && filter.value !== asset.status) filter.value = "";
        try {
          data = await deps.api<AssetList>(path);
          render(asset.id);
        } catch {
          deps.inform("已保存，请刷新查看最新资产。", true);
        }
      } catch (e) {
        error.hidden = false;
        error.textContent = e instanceof Error ? e.message : "保存失败，请重试。";
        save.disabled = false;
      }
    };
    dialog.showModal();
  }

  function edit(asset?: FixedAsset) {
    modal(asset ? "编辑资产" : "补录旧物", "保存资产", (form) => {
      const name = textInput("name", asset?.name);
      name.required = true;
      name.maxLength = 200;
      const category = textInput("category", asset?.category ?? "");
      const notes = textInput("notes", asset?.notes ?? "");
      const purchased = textInput("purchased_on", data.today, "date");
      purchased.required = true;
      const cost = textInput("original_cost");
      cost.inputMode = "decimal";
      cost.placeholder = "留空表示成本未知，赠品请填 0";
      const warranty = textInput("warranty_until", asset?.warranty_until ?? "", "date");
      const state = statuses(["active", "idle"]);
      state.value = asset?.status ?? "active";
      form.append(field("名称", name));
      if (!asset)
        form.append(field("购入日期", purchased), field("原购入成本（" + space.base_currency + "）", cost));
      const grid = node("div", undefined, "modal-grid");
      grid.append(field("分类", category), field("保修截止日", warranty));
      form.append(grid);
      if (!asset?.disposed_on) form.append(field("状态", state));
      form.append(field("备注", notes));
      return () => ({
        ...(asset
          ? { action: "update", fixed_asset_id: asset.id }
          : {
              action: "create",
              original_cost_cents: parseOptionalYuanToCents(cost.value),
              purchased_on: purchased.value,
            }),
        name: name.value,
        category: category.value.trim() || null,
        notes: notes.value.trim() || null,
        warranty_until: warranty.value || null,
        ...(!asset?.disposed_on ? { status: state.value } : {}),
      });
    });
  }

  function dispose(asset: FixedAsset) {
    modal("标记处置 · " + asset.name, "确认处置", (form) => {
      const state = statuses(["sold", "scrapped", "returned"]);
      const date = textInput("disposed_on", data.today, "date");
      date.min = asset.purchased_on;
      date.required = true;
      const proceeds = textInput("proceeds");
      proceeds.inputMode = "decimal";
      const record = textInput("record_income", "yes", "checkbox");
      const check = node("label", undefined, "checkbox-field");
      check.append(record, "同时记一笔闲置变现收入");
      const account = node("select");
      account.name = "destination_account_id";
      account.add(new Option("请选择收款账户", ""));
      for (const a of accounts)
        if (a.account_kind === "funding_account" && a.currency === space.base_currency)
          account.add(new Option(a.name, a.id));
      if (account.options.length === 1) {
        record.disabled = true;
        check.append("（请先在设置中添加本币资金账户）");
      }
      const destination = field("收款账户", account);
      const sale = node("div", undefined, "modal-form");
      sale.append(field("回款金额（" + space.base_currency + "）", proceeds), check, destination);
      function sync() {
        sale.hidden = state.value !== "sold";
        destination.hidden = !record.checked;
        account.required = record.checked && !sale.hidden;
      }
      state.onchange = record.onchange = sync;
      sync();
      form.append(
        field("处置方式", state),
        field("处置日期", date),
        sale,
        node("small", "确认后持有天数将定格，处置状态无法撤销。", "muted"),
      );
      return () => {
        const common = {
          action: "dispose",
          fixed_asset_id: asset.id,
          status: state.value,
          disposed_on: date.value,
        };
        if (state.value !== "sold") return common;
        const value = parseOptionalYuanToCents(proceeds.value) ?? 0;
        if (record.checked && !value) throw new Error("记收入时请填写大于零的回款金额。");
        return {
          ...common,
          disposal_proceeds_cents: value,
          ...(record.checked ? { record_income: true, destination_account_id: account.value } : {}),
        };
      };
    });
  }

  function row(a: FixedAsset, open: boolean) {
    const card = node("details", undefined, "panel asset-row");
    const summary = node("summary");
    const title = node("strong", a.name);
    const warranty = a.warranty_days_remaining;
    const badge =
      warranty === null
        ? "未填保修"
        : warranty < 0
          ? "已过保 " + -warranty + " 天"
          : (warranty <= 30 ? "30 天内到期" : "保修中") + " · 剩 " + warranty + " 天";
    summary.append(
      title,
      node("span", labels[a.status], "badge badge-asset"),
      node("span", badge, a.warranty_status === "expiring" ? "badge badge-warn ds-num" : "badge ds-num"),
      node("span", a.daily_cost_cents === null ? "成本未知" : money(a.daily_cost_cents) + " / 天", "asset-daily"),
    );
    card.append(summary);
    card.ontoggle = () => {
      if (!card.open || card.childElementCount > 1) return;
      const actions = node("div", undefined, "actions");
      const editBtn = node("button", "编辑资产");
      editBtn.onclick = () => edit(a);
      actions.append(editBtn);
      if (!a.disposed_on) {
        const disposeBtn = node("button", "标记处置");
        disposeBtn.onclick = () => dispose(a);
        actions.append(disposeBtn);
      }
      const detail = node("dl", undefined, "asset-facts");
      function fact(label: string, value: string) {
        const item = node("div");
        item.append(node("dt", label, "metric-label"), node("dd", value, "ds-num"));
        detail.append(item);
      }
      fact("购入日期", a.purchased_on);
      fact("分类", a.category ?? "未分类");
      fact("保修截止日", a.warranty_until ?? "未填保修");
      fact("持有天数", a.holding_days + " 天");
      fact("原购入成本", money(a.original_cost_cents));
      fact("累计退款", money(a.refunded_cents));
      fact("净成本", money(a.net_cost_cents));
      fact("日均持有成本", money(a.daily_cost_cents));
      if (a.disposed_on) fact("处置日期", a.disposed_on);
      if (a.status === "sold")
        fact("售出回款", money(a.disposal_proceeds_cents) + (a.disposal_income_id ? " · 已记收入" : ""));
      card.append(
        detail,
        node(
          "p",
          a.order_id ? "关联订单 · " + a.merchant_name + " · " + a.order_id : "未关联订单",
          "muted detail",
        ),
      );
      if (a.notes) card.append(node("p", a.notes));
      const attachments = createAttachmentSection({
        spaceId: space.id,
        title: "发票与保修卡 · 可拖入或选择文件",
        targets: [{ targetType: "fixed_asset", targetId: a.id, label: a.name }],
        deps,
      });
      card.append(actions, attachments.element);
      void attachments.ensureLoaded();
    };
    card.open = open;
    return card;
  }

  function render(id?: string) {
    const s = data.summary;
    metrics.replaceChildren();
    function metric(label: string, value: string, caption: string, warn = false) {
      const box = node("div", undefined, "panel metric-card" + (warn ? " metric-warn" : ""));
      box.append(
        node("span", label, "metric-label"),
        node("strong", value, "metric-value"),
        node("small", caption, "muted"),
      );
      metrics.append(box);
    }
    metric("在用资产", s.active_count + " 件", "截至 " + data.today);
    metric("总净投入", money(s.net_cost_cents), "在用及闲置 · " + s.unknown_count + " 件成本未知");
    metric("在用合计日均成本", money(s.daily_cost_cents), "仅统计已知成本");
    metric("30 天内保修到期", s.expiring_count + " 件", "在用及闲置", s.expiring_count > 0);
    const assets = data.assets.filter((a) => !filter.value || a.status === filter.value);
    count.textContent = "资产清单 · " + assets.length + " 件";
    list.replaceChildren(...assets.map((a) => row(a, a.id === id)));
    if (!assets.length)
      list.append(
        node(
          "p",
          filter.value ? "此状态下暂无资产。" : "暂无资产。可补录旧物，或在「记一笔」中选择固定资产购置。",
          "panel muted",
        ),
      );
  }
  filter.onchange = () => render();
  render();
  return page;
}
