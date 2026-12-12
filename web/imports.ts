import type { LedgerApi } from "./bill-model";
import { centsToDecimalString } from "./account-payload";

type Batch = {
  chunk_count: number; id: string; filename: string; source_platform: string; status: keyof typeof statusLabels;
  row_count: number; processed_count: number; enriched_count: number; ignored_count: number;
  conflict_count: number; needs_review_count: number; summary_json: string;
};
export type ImportConflict = {
  source_account_id: string | null;
  id: string; version: number; batch_status: string | null; counterparty_name: string | null; source_platform: string;
  source_row_key: string; occurred_on: string; currency: string; amount_cents: number;
  disposition_reason: string | null;
  targets: { payment_id: string | null; payment_version: number | null; payment_amount_cents: number | null;
    frozen_items: { id: string; title: string }[] }[];
};
const statusLabels = {
  draft: "草稿", committing: "提交中", committed: "已提交", rolling_back: "撤销中", rolled_back: "已撤销",
};
const dispositionLabels = {
  pending: "待处理", linked: "已关联", enriched: "已补全", ignored: "已忽略", conflict: "冲突",
};
export const IMPORT_ERRORS: Record<string, string> = {
  import_storage_unavailable: "未配置私有账单存储，请联系管理员。",
  import_original_missing: "缺少账单原件，请重新上传原文件。",
  import_digest_mismatch: "账单原件摘要不一致，请核对原文件。",
  import_chunks_missing: "分片不完整，请用原文件和相同映射续传。",
  import_batch_not_found: "当前空间未找到此批次，请核对空间和批次编号。",
  import_rollback_conflict: "以下关联或人工编辑阻止撤销。",
  adjust_frozen_allocation_required: "冻结金额须经审计调整。请核对拟应用的原币、实付和本位币分摊。",
  payment_version_changed: "支付记录已变化，请刷新后核对。",
  source_conflict_changed: "冲突已发生变化，请刷新后核对。",
  draft_refund_missing: "退款草稿已发生变化。",
  allocation_frozen: "目标明细已冻结，请使用审计调整。",
  manually_edited: "目标记录已被人工修改",
  ambiguous_payment_match: "匹配到多种付款组合",
  incompatible_funding_legs: "付款币种或资金腿不符合校准条件",
  bank_debit_exceeds_funding: "银行实扣超过原资金腿金额",
  payment_already_calibrated: "付款已由银行账单校准",
  order_items_have_dependencies: "现有明细有关联记录",
  non_financial_source_row: "非财务账单行",
};

function el<K extends keyof HTMLElementTagNameMap>(tag: K, text?: string, className?: string) {
  const node = document.createElement(tag);
  if (text) node.textContent = text;
  if (className) node.className = className;
  return node;
}
function button(text: string, click: () => void) {
  const node = el("button", text);
  node.type = "button";
  node.addEventListener("click", click);
  return node;
}
function stats(batch: Batch) {
  const planned = JSON.parse(batch.summary_json).planned_enrichment_count as number | undefined;
  return `总行 ${batch.row_count} · 已处理 ${batch.processed_count} · 已补全 ${batch.enriched_count} ·
    已忽略 ${batch.ignored_count} · 冲突 ${batch.conflict_count} · 待核对 ${batch.needs_review_count}` +
    (batch.status === "draft" && planned ? ` · 预计补全 ${planned}` : "");
}
export async function buildImportsPage(api: LedgerApi, spaces: { id: string; name: string; base_currency: string }[], selected: string,
  switchSpace: (id: string) => Promise<void>, onProgress: () => void) {
  const base = `/api/spaces/${encodeURIComponent(selected)}/import-batches`;
  const page = el("div", undefined, "review-page");
  const head = el("div", undefined, "overview-head");
  const space = el("select");
  space.setAttribute("aria-label", "选择空间");
  for (const entry of spaces) space.add(new Option(entry.name, entry.id, false, entry.id === selected));
  space.addEventListener("change", () => void switchSpace(space.value));
  head.append(el("h2", "导入审核", "page-title"), space);
  const list = el("section", undefined, "panel");
  const detail = el("section", undefined, "panel");
  detail.hidden = true;
  const notices = el("div");
  notices.setAttribute("role", "status");
  const lookup = el("form", undefined, "toolbar");
  const advanced = el("details");
  advanced.append(el("summary", "按批次编号查找（高级）"), lookup);
  const input = el("input");
  input.setAttribute("aria-label", "批次编号");
  input.placeholder = "输入批次编号";
  input.required = true;
  input.size = 38;
  input.addEventListener("input", () => {
    if (!busy && active && input.value.trim() !== active.id) detail.hidden = true;
  });
  const find = el("button", "查看批次");
  find.type = "submit";
  lookup.append(input, find);
  lookup.addEventListener("submit", event => {
    event.preventDefault();
    run(() => openBatch(input.value.trim()));
  });
  const { uploadPanel } = await import("./statement-upload");
  const current = spaces.find(entry => entry.id === selected)!;
  const upload = current.base_currency !== "CNY" ? el("p", "账单文件导入仅支持人民币本位币空间。") :
    await uploadPanel(api, selected, current.name, id => run(async () => {
    listOffset = 0;
    await openBatch(id);
    await batches();
  }));
  upload.addEventListener("change", event => {
    if (event.target instanceof HTMLInputElement && event.target.type === "file") {
      detail.hidden = true;
      active = null;
      input.value = "";
      notices.replaceChildren();
    }
  });
  page.append(head, upload, notices, detail, list, advanced);
  let active: Batch | null = null;
  let busy = false;
  let listOffset = 0;
  let recordOffset = 0;
  let disposition = "";

  function report(error: unknown) {
    const message = error instanceof Error ? error.message : "操作失败。";
    const conflicts = (error as { conflicts?: { type: string; id: string }[] } | null)?.conflicts;
    notices.replaceChildren(el("p", message));
    if (conflicts?.length) {
      const items = el("ul");
      for (const conflict of conflicts) items.append(el("li", `${conflict.type} · ${conflict.id}`));
      notices.append(items);
    }
  }
  function run(task: () => Promise<void>) {
    if (busy) return;
    busy = true;
    upload.inert = true;
    input.disabled = find.disabled = true;
    notices.replaceChildren();
    page.setAttribute("aria-busy", "true");
    void task().catch(report).finally(() => {
      busy = false;
      upload.inert = false;
      input.disabled = find.disabled = false;
      page.setAttribute("aria-busy", "false");
    });
  }
  async function openBatch(id: string) {
    active = null;
    detail.hidden = true;
    detail.replaceChildren();
    if (!/^[\w-]{1,128}$/.test(id)) throw new Error("请填写完整的批次编号。");
    const batch = await api<Batch>(base + "/" + encodeURIComponent(id));
    if (batch.id !== id) throw new Error("批次编号不匹配，请重新核对。");
    active = batch;
    input.value = batch.id;
    recordOffset = 0;
    disposition = "";
    await preview();
    detail.scrollIntoView({ block: "nearest" });
  }
  async function batches() {
    const data = await api<{ batches: Batch[] }>(base + `?limit=25&offset=${listOffset}`);
    list.replaceChildren(el("h3", "导入批次"));
    for (const batch of data.batches) {
      const row = el("div", undefined, "ledger-row");
      const platform = batch.source_platform === "wechat" ? "微信" :
        batch.source_platform === "alipay" ? "支付宝" : batch.source_platform;
      row.append(button(batch.filename, () => run(() => openBatch(batch.id))),
        el("p", `${platform} · ${statusLabels[batch.status]} · ${stats(batch)}`, "muted"));
      list.append(row);
    }
    if (!data.batches.length) list.append(el("p", "这一页暂无导入批次。", "muted"));
    if (listOffset) list.append(button("上一页", () => run(async () => { listOffset -= 25; await batches(); })));
    if (data.batches.length === 25) list.append(button("下一页", () => run(async () => { listOffset += 25; await batches(); })));
  }
  async function preview() {
    if (!active) return;
    const batch = active;
    const url = base + "/" + encodeURIComponent(batch.id);
    const summary = el("p", `${statusLabels[batch.status]} · ${stats(batch)}`);
    const controls = el("div", undefined, "actions");
    const manifest = JSON.parse(batch.summary_json);
    if (manifest.original_size) {
      const link = el("a", "下载原件");
      link.href = url + "/original";
      link.download = "";
      controls.append(link);
    }
    const incomplete = manifest.expected_chunks && (!manifest.original_size || batch.chunk_count !== manifest.expected_chunks);
    if (incomplete) controls.append(el("p", "上传未完成，请重新选择原文件，使用相同映射续传。"));
    for (const action of ["commit", "rollback"] as const) {
      const allowed = batch.status === "draft" || batch.status === (action === "commit" ? "committing" : "rolling_back");
      if (!allowed || (action === "commit" && incomplete)) continue;
      const control = button(action === "commit" ? "确认提交" : "撤销草稿", () => run(async () => {
        const terminal = action === "commit" ? "committed" : "rolled_back";
        control.disabled = true;
        try {
          do {
            active = await api<Batch>(url + "/" + action, "POST", {});
            summary.textContent = `${statusLabels[active.status]} · ${stats(active)}`;
          } while (active.status !== terminal && page.isConnected);
          await batches();
          await preview();
          onProgress();
        } finally {
          control.disabled = false;
        }
      }));
      controls.append(control);
    }
    const filter = el("select");
    filter.setAttribute("aria-label", "按处置状态筛选");
    filter.add(new Option("全部处置状态", ""));
    for (const [value, label] of Object.entries(dispositionLabels)) filter.add(new Option(label, value));
    filter.value = disposition;
    filter.addEventListener("change", () => run(async () => {
      disposition = filter.value;
      recordOffset = 0;
      await preview();
    }));
    const query = new URLSearchParams({ limit: "25", offset: String(recordOffset) });
    if (disposition) query.set("disposition", disposition);
    const result = await api<{ source_records: (ImportConflict & { disposition: keyof typeof dispositionLabels })[]; total_count: number }>(
      url + "/records?" + query,
    );
    const entries = el("ul");
    for (const row of result.source_records) {
      entries.append(el("li", `${row.occurred_on} · ${row.counterparty_name ?? row.source_row_key} ·
        ${centsToDecimalString(row.amount_cents)} ${row.currency} · ${dispositionLabels[row.disposition]}` +
        (row.disposition_reason ? " · " + (IMPORT_ERRORS[row.disposition_reason] ?? row.disposition_reason) : "")));
    }
    if (!result.source_records.length) entries.append(el("li", "暂无符合筛选的账单行。"));
    detail.hidden = false;
    detail.replaceChildren(el("h3", batch.filename), summary, controls, filter, entries);
    if (recordOffset) detail.append(button("上一页", () => run(async () => { recordOffset -= 25; await preview(); })));
    if (recordOffset + 25 < result.total_count) {
      detail.append(button("下一页", () => run(async () => { recordOffset += 25; await preview(); })));
    }
  }
  await batches();
  return page;
}
