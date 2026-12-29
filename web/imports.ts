import type { LedgerApi } from "./bill-model";
import { mailSource } from "../src/letterroost-url";
import { formatMoney } from "./format";
import { node } from "./ui";

type Batch = {
  chunk_count: number;
  id: string;
  filename: string;
  source_platform: string;
  status: keyof typeof STATUS_LABELS;
  row_count: number;
  processed_count: number;
  enriched_count: number;
  ignored_count: number;
  conflict_count: number;
  needs_review_count: number;
  summary_json: string;
};

export type ImportConflict = {
  source_account_id: string | null;
  id: string;
  version: number;
  batch_status: string | null;
  counterparty_name: string | null;
  source_platform: string;
  source_row_key: string;
  occurred_on: string;
  currency: string;
  amount_cents: number;
  disposition_reason: string | null;
  targets: {
    payment_id: string | null;
    payment_version: number | null;
    payment_amount_cents: number | null;
    frozen_items: { id: string; title: string }[];
  }[];
};

const STATUS_LABELS = {
  draft: "草稿",
  committing: "提交中",
  committed: "已提交",
  rolling_back: "撤销中",
  rolled_back: "已撤销",
};

const DISPOSITION_LABELS = {
  pending: "待处理",
  linked: "已关联",
  enriched: "已补全",
  ignored: "已忽略",
  conflict: "待核 / 冲突",
};

export const IMPORT_ERRORS: Record<string, string> = {
  import_storage_unavailable: "服务端尚未开启原件存储，请联系管理员。",
  import_original_missing: "缺少账单原件，请重新上传原文件。",
  import_digest_mismatch: "账单原件校验不一致，请核对原文件。",
  import_chunks_missing: "分片不完整，请使用原文件和相同映射重试。",
  import_batch_not_found: "当前空间未找到此批次，请核对批次编号。",
  import_rollback_conflict: "以下关联或人工编辑阻止撤销。",
  adjust_frozen_allocation_required: "该明细已冻结分摊，请填写调整后的金额与原因。",
  payment_version_changed: "支付记录已变化，请刷新后核对。",
  source_conflict_changed: "冲突状态已变化，请刷新后核对。",
  draft_refund_missing: "退款草稿已发生变化。",
  allocation_frozen: "目标明细已冻结，需进行分摊调整。",
  manually_edited: "目标记录已被人工修改",
  ambiguous_payment_match: "匹配到多笔相似付款",
  incompatible_funding_legs: "付款币种或资金组成不匹配",
  bank_debit_exceeds_funding: "银行实扣超过原资金金额",
  payment_already_calibrated: "付款已由银行账单校准",
  order_items_have_dependencies: "现有明细有关联记录",
  non_financial_source_row: "非收支账单行",
  transfer_mapping: "边界流转待核",
  unknown_direction: "方向待核",
};

function button(text: string, click: () => void, className?: string) {
  const el = node("button", text, className);
  el.type = "button";
  el.addEventListener("click", click);
  return el;
}

function statsText(batch: Batch) {
  let planned: number | undefined;
  try {
    planned = (JSON.parse(batch.summary_json) as { planned_enrichment_count?: number }).planned_enrichment_count;
  } catch {
    planned = undefined;
  }
  const parts = [
    `共 ${batch.row_count} 行`,
    `已处理 ${batch.processed_count}`,
    ...(batch.enriched_count ? [`补全 ${batch.enriched_count}`] : []),
    ...(batch.ignored_count ? [`忽略 ${batch.ignored_count}`] : []),
    ...(batch.conflict_count ? [`待核/冲突 ${batch.conflict_count}`] : []),
    ...(batch.needs_review_count ? [`待核对 ${batch.needs_review_count}`] : []),
    ...(batch.status === "draft" && planned ? [`预计补全 ${planned}`] : []),
  ];
  return parts.join(" · ");
}

function statusBadgeClass(status: Batch["status"]): string {
  if (status === "committed") return "badge badge-gain";
  if (status === "draft" || status === "committing") return "badge badge-warn";
  return "badge badge-muted";
}

export async function buildImportsPage(params: {
  api: LedgerApi;
  selectedSpace: { id: string; name: string; base_currency: string };
  initialBatchId?: string;
  onBatchOpen?: (batchId: string) => void;
  onProgress: () => void;
  inform: (text: string, isError?: boolean) => void;
}) {
  const { api, selectedSpace, initialBatchId = "", onBatchOpen, onProgress, inform } = params;
  const base = `/api/spaces/${encodeURIComponent(selectedSpace.id)}/import-batches`;
  const page = node("div", undefined, "review-page");

  const head = node("div", undefined, "overview-head");
  const titleBlock = node("div");
  titleBlock.append(
    node("h2", "账单导入与审核", "page-title"),
    node("p", `${selectedSpace.name} · 先传草稿核对，点击「确认提交」后才计入正式账本`, "muted detail"),
  );
  head.append(titleBlock);

  const list = node("section", undefined, "panel");
  const detail = node("section", undefined, "panel");
  detail.hidden = true;
  const notices = node("div");
  notices.setAttribute("role", "status");

  const lookup = node("form", undefined, "toolbar");
  const advanced = node("details", undefined, "secondary-details");
  advanced.append(node("summary", "按批次编号查找（高级）"), lookup);
  const input = node("input");
  input.setAttribute("aria-label", "批次编号");
  input.placeholder = "输入批次编号";
  input.required = true;
  input.size = 38;
  input.addEventListener("input", () => {
    if (!busy && active && input.value.trim() !== active.id) detail.hidden = true;
  });
  const find = node("button", "查看批次");
  find.type = "submit";
  lookup.append(input, find);
  lookup.addEventListener("submit", (event) => {
    event.preventDefault();
    run(() => openBatch(input.value.trim()));
  });

  const { uploadPanel } = await import("./statement-upload");
  const upload = await uploadPanel({
    api,
    space: selectedSpace,
    opened: (id) =>
      run(async () => {
        listOffset = 0;
        await openBatch(id);
        await batches();
      }),
    onStatus: inform,
  });
  upload.addEventListener("change", (event) => {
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
    const message = error instanceof Error ? error.message : "操作失败，请重试。";
    const conflicts = (error as { conflicts?: { type: string; id: string }[] } | null)?.conflicts;
    notices.replaceChildren(node("p", message, "review-block-hint"));
    if (conflicts?.length) {
      const items = node("ul", undefined, "record-list");
      for (const conflict of conflicts) items.append(node("li", `${conflict.type} · ${conflict.id}`));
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
    void task()
      .catch(report)
      .finally(() => {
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
    onBatchOpen?.(batch.id);
    await preview();
    detail.scrollIntoView({ block: "nearest" });
  }

  async function batches() {
    const data = await api<{ batches: Batch[] }>(base + `?limit=25&offset=${listOffset}`);
    const listHead = node("div", undefined, "bar-header");
    listHead.append(node("h3", "导入历史"), node("span", `本页 ${data.batches.length} 批`, "muted detail"));
    const ul = node("ul", undefined, "record-list");

    if (!data.batches.length) {
      ul.append(node("li", "暂无导入批次，请先在上方上传一份账单。", "muted"));
    } else {
      for (const batch of data.batches) {
        const li = node("li");
        const platform =
          batch.source_platform === "wechat"
            ? "微信"
            : batch.source_platform === "alipay"
              ? "支付宝"
              : batch.source_platform;
        const left = node("div");
        const titleLine = node("div", undefined, "ledger-title-line");
        titleLine.append(
          node("strong", batch.filename),
          node("span", STATUS_LABELS[batch.status], statusBadgeClass(batch.status)),
        );
        left.append(titleLine, node("span", `${platform} · ${statsText(batch)}`, "muted detail"));
        const openBtn = button(active?.id === batch.id ? "当前已展开" : "查看详情", () =>
          run(() => openBatch(batch.id)),
        );
        li.append(left, openBtn);
        ul.append(li);
      }
    }

    list.replaceChildren(listHead, ul);
    if (listOffset || data.batches.length === 25) {
      const pager = node("div", undefined, "actions");
      if (listOffset) {
        pager.append(
          button("上一页", () =>
            run(async () => {
              listOffset -= 25;
              await batches();
            }),
          ),
        );
      }
      if (data.batches.length === 25) {
        pager.append(
          button("下一页", () =>
            run(async () => {
              listOffset += 25;
              await batches();
            }),
          ),
        );
      }
      list.append(pager);
    }
  }

  async function preview() {
    if (!active) return;
    const batch = active;
    const url = base + "/" + encodeURIComponent(batch.id);
    const summary = node("p", `${STATUS_LABELS[batch.status]} · ${statsText(batch)}`, "muted detail");
    const controls = node("div", undefined, "actions");
    const manifest = JSON.parse(batch.summary_json) as { original_size?: number; expected_chunks?: number };

    if (manifest.original_size) {
      const link = node("a", "下载原件", "button-link");
      link.href = url + "/original";
      link.download = "";
      controls.append(link);
    }

    const incomplete = Boolean(
      manifest.expected_chunks !== undefined && (!manifest.original_size || batch.chunk_count !== manifest.expected_chunks),
    );
    if (incomplete) {
      controls.append(node("p", "上传未完成，请重新选择原文件并使用相同映射续传。", "review-block-hint"));
    }

    for (const act of ["commit", "rollback"] as const) {
      const allowed = batch.status === "draft" || batch.status === (act === "commit" ? "committing" : "rolling_back");
      if (!allowed || (act === "commit" && (incomplete || manifest.expected_chunks === 0))) continue;
      const control = button(
        act === "commit" ? "确认提交正式入账" : "撤销草稿",
        () => {
          if (act === "rollback" && !window.confirm("撤销草稿后将清空本批未提交内容，确认继续？")) return;
          run(async () => {
            const terminal = act === "commit" ? "committed" : "rolled_back";
            control.disabled = true;
            try {
              do {
                active = await api<Batch>(url + "/" + act, "POST", act === "commit" ? { batch_size: 250 } : {});
                summary.textContent = `${STATUS_LABELS[active.status]} · ${statsText(active)}`;
              } while (active.status !== terminal && page.isConnected);
              await batches();
              await preview();
              onProgress();
              inform(act === "commit" ? "批次已确认提交并计入正式账本。" : "草稿批次已撤销。");
            } finally {
              control.disabled = false;
            }
          });
        },
        act === "commit" ? "primary" : "danger",
      );
      controls.append(control);
    }

    const filter = node("select");
    filter.setAttribute("aria-label", "按状态筛选账单行");
    filter.add(new Option("全部状态", ""));
    for (const [value, label] of Object.entries(DISPOSITION_LABELS)) {
      filter.add(new Option(label, value));
    }
    filter.value = disposition;
    filter.addEventListener("change", () =>
      run(async () => {
        disposition = filter.value;
        recordOffset = 0;
        await preview();
      }),
    );

    const query = new URLSearchParams({ limit: "25", offset: String(recordOffset) });
    if (disposition) query.set("disposition", disposition);
    const result = await api<{
      source_records: (ImportConflict & { disposition: keyof typeof DISPOSITION_LABELS; raw_payload_json: string })[];
      letterroost_base_url?: string;
      total_count: number;
    }>(url + "/records?" + query);

    const entries = node("ul", undefined, "record-list");
    if (!result.source_records.length) {
      entries.append(node("li", "暂无符合筛选条件的账单行。", "muted"));
    } else {
      for (const row of result.source_records) {
        const li = node("li");
        const left = node("div");
        const reasonText = row.disposition_reason ? IMPORT_ERRORS[row.disposition_reason] ?? row.disposition_reason : "";
        left.append(
          node("strong", `${row.occurred_on} · ${row.counterparty_name ?? "未命名商户"}`),
          node(
            "span",
            `${DISPOSITION_LABELS[row.disposition]}${reasonText ? ` · ${reasonText}` : ""}`,
            "muted detail",
          ),
        );
        const mail = mailSource(row.raw_payload_json, result.letterroost_base_url);
        if (mail) {
          const source = node("div", "来源邮件 · " + mail.title, "muted detail");
          if (mail.href) {
            const link = node("a", "下载原邮件");
            link.href = mail.href;
            link.target = "_blank";
            link.rel = "noopener noreferrer";
            source.append(" · ", link);
          }
          left.append(source);
        }
        const amt = node("strong", formatMoney(row.amount_cents, row.currency), "bar-amount");
        li.append(left, amt);
        entries.append(li);
      }
    }

    const detailHead = node("div", undefined, "bar-header");
    detailHead.append(node("h3", batch.filename), filter);

    detail.hidden = false;
    detail.replaceChildren(
      detailHead,
      summary,
      ...(batch.status === "draft" && manifest.expected_chunks === 0
        ? [node("p", "本批仅保存账单原件，请下载核对。没有可提交的账单行。", "muted detail")]
        : batch.status === "draft"
        ? [node("p", "确认提交后，本批有效账单行将计入正式账本；边界待核行可在待核对队列逐项确认或忽略。", "muted detail")]
        : []),
      controls,
      entries,
    );

    if (recordOffset || recordOffset + 25 < result.total_count) {
      const pager = node("div", undefined, "actions");
      if (recordOffset) {
        pager.append(
          button("上一页", () =>
            run(async () => {
              recordOffset -= 25;
              await preview();
            }),
          ),
        );
      }
      if (recordOffset + 25 < result.total_count) {
        pager.append(
          button("下一页", () =>
            run(async () => {
              recordOffset += 25;
              await preview();
            }),
          ),
        );
      }
      detail.append(pager);
    }
  }

  await batches();
  if (initialBatchId) {
    void openBatch(initialBatchId).catch(() => {
      // Ignore stale batch IDs from URL history gracefully.
    });
  }
  return page;
}
