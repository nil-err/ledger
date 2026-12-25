import type { LedgerApi } from "./bill-model";
import { formatMoney } from "./format";
import { node } from "./ui";

export interface SearchableExpenseItem {
  readonly id: string;
  readonly title: string;
  readonly merchant_name: string;
  readonly paid_on: string;
  readonly order_currency?: string;
  readonly allocated_order_cents?: number;
  readonly refunded_order_cents?: number;
  readonly allocated_base_cents: number;
  readonly refunded_principal_base_cents: number;
  readonly reimbursement_deduction_base_cents?: number;
  readonly net_base_cents: number;
  readonly accounting_type: string;
}

export interface ExpenseSearchPicker {
  readonly element: HTMLElement;
  readonly select: HTMLSelectElement;
  readonly searchInput: HTMLInputElement;
  getSelectedItem(): SearchableExpenseItem | undefined;
  setValue(id: string): void;
}

/**
 * Searchable historical expense picker backed by GET /api/spaces/:spaceId/ledger?record_type=expenses&search=...&limit=500.
 * Eliminates the old 50/200 hard truncation where older expenses could not be found.
 */
export function createExpenseSearchPicker(params: {
  api: LedgerApi;
  spaceId: string;
  baseCurrency: string;
  initialItems: readonly SearchableExpenseItem[];
  placeholder?: string;
  selectedId?: string;
  selectedFallbackLabel?: string;
  formatOption?: (item: SearchableExpenseItem, baseCurrency: string) => string;
  onChange?: (item: SearchableExpenseItem | undefined) => void;
}): ExpenseSearchPicker {
  const {
    api,
    spaceId,
    baseCurrency,
    initialItems,
    placeholder = "请选择消费记录…",
    selectedId = "",
    selectedFallbackLabel,
    onChange,
  } = params;

  const formatOpt =
    params.formatOption ??
    ((item: SearchableExpenseItem, cur: string) => {
      const postRefund = Math.max(0, item.allocated_base_cents - item.refunded_principal_base_cents);
      return `${item.paid_on} · ${item.title}（${item.merchant_name}）· ${formatMoney(postRefund, cur)}`;
    });

  const wrapper = node("div", undefined, "item-search-picker");
  const searchRow = node("div", undefined, "item-search-bar");
  const searchInput = node("input");
  searchInput.type = "search";
  searchInput.placeholder = "搜索历史商品 / 商户关键词";
  searchInput.setAttribute("aria-label", "搜索消费记录");
  const searchBtn = node("button", "搜索");
  searchBtn.type = "button";
  const statusEl = node("span", "", "muted detail");
  searchRow.append(searchInput, searchBtn);

  const select = node("select");
  select.name = "order_item_id";
  select.setAttribute("aria-label", "选择消费记录");

  const itemsById = new Map<string, SearchableExpenseItem>();
  let currentList: SearchableExpenseItem[] = [...initialItems];

  function populate(rows: readonly SearchableExpenseItem[], preserveValue: string) {
    itemsById.clear();
    for (const item of rows) itemsById.set(item.id, item);

    select.replaceChildren();
    select.add(new Option(placeholder, ""));
    for (const item of rows) {
      select.add(new Option(formatOpt(item, baseCurrency), item.id));
    }
    if (preserveValue && !itemsById.has(preserveValue)) {
      select.add(new Option(selectedFallbackLabel ?? "已选消费记录", preserveValue));
    }
    select.value = preserveValue;
  }

  populate(currentList, selectedId);

  let reqSeq = 0;
  async function runSearch() {
    const seq = ++reqSeq;
    const keyword = searchInput.value.trim();
    searchBtn.disabled = true;
    statusEl.textContent = "搜索中…";
    try {
      const qs = new URLSearchParams({
        record_type: "expenses",
        limit: "500",
      });
      if (keyword) qs.set("search", keyword);
      const res = await api<{ items: SearchableExpenseItem[]; total_count: number }>(
        `/api/spaces/${encodeURIComponent(spaceId)}/ledger?${qs.toString()}`,
      );
      if (seq !== reqSeq) return;
      currentList = res.items;
      const keep = select.value;
      populate(currentList, keep);
      statusEl.textContent = keyword
        ? `找到 ${res.total_count} 条匹配记录${res.total_count > res.items.length ? `（已加载前 ${res.items.length} 条）` : ""}`
        : `共 ${res.total_count} 条记录`;
    } catch {
      if (seq !== reqSeq) return;
      statusEl.textContent = "搜索失败，请重试。";
    } finally {
      if (seq === reqSeq) searchBtn.disabled = false;
    }
  }

  searchBtn.addEventListener("click", () => void runSearch());
  searchInput.addEventListener("keydown", (event) => {
    if (event.key === "Enter") {
      event.preventDefault();
      void runSearch();
    }
  });
  select.addEventListener("change", () => {
    onChange?.(itemsById.get(select.value));
  });

  wrapper.append(searchRow, select, statusEl);
  return {
    element: wrapper,
    select,
    searchInput,
    getSelectedItem() {
      return itemsById.get(select.value);
    },
    setValue(id: string) {
      select.value = id;
    },
  };
}
