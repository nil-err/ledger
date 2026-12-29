import { hasCredentialKey } from "../src/mapping-keys";
import { createPresetAccounts, openCreateAccountModal, PRESET_ACCOUNTS } from "./account-modal";
import { activeAccountOptions, beneficiaryOptions, type LedgerApi } from "./bill-model";
import type { AccountItem, BeneficiaryItem } from "./dictionaries";
import { centsToYuanInput, formatMoney, parseYuanToCents } from "./format";
import { ImportError, maxInput } from "../statements/archive";
import { bankTable, uploadPlan, type Mapping as Bank } from "../statements/bank/statement";
import { digest, draft, requestHash, sendDraft, type FilePlan } from "../statements/batches";
import { mapRecords, mapping, prepareFile, type Mapping } from "../statements/statement";
import { field, formatBytes, node, textInput } from "./ui";
import {
  filterWalletFundingAccounts,
  pickLatestProfile,
  resolveBankFormFx,
  resolveWalletProfileSelection,
  saveMergedImportMapping,
  type MergePresentKeys,
  type PersistedWalletMapping,
  type SavedImportMappingProfile,
} from "./ux-helpers";
export {
  extractWalletSavedMapping,
  pickLatestProfile,
  type PersistedWalletMapping,
  type SavedImportMappingProfile,
} from "./ux-helpers";

export interface PersistedBankMapping {
  readonly kind: "bank";
  readonly currency?: string;
  readonly columns?: Record<string, string>;
  readonly accounts?: Record<string, { source_account_id: string; funding_account_id: string; debit: "out" | "in" }>;
  readonly events?: Record<string, string>;
}

type Choice = { label: string; value: string };
const choices = (labels: Record<string, string>) =>
  Object.entries(labels).map(([value, label]) => ({ value, label }));

function select(options: Choice[], placeholder = "请选择") {
  const el = node("select");
  if (placeholder) el.add(new Option(placeholder, ""));
  for (const { label, value } of options) el.add(new Option(label, value));
  return el;
}

function line(parent: HTMLElement, fields: Record<string, HTMLInputElement | HTMLSelectElement>) {
  const row = node("div", undefined, "toolbar");
  for (const [label, input] of Object.entries(fields)) {
    input.setAttribute("aria-label", label);
    row.append(field(label, input));
  }
  parent.append(row);
}

function required(input: HTMLInputElement | HTMLSelectElement) {
  const value = input.value.trim();
  if (!value) {
    input.focus();
    throw new ImportError("请填写" + (input.labels?.[0]?.firstChild?.textContent ?? "必填项"));
  }
  return value;
}

function alias(name: string) {
  const input = textInput(name);
  input.placeholder = "跨月沿用的别名，如日常钱包";
  input.maxLength = 128;
  return input;
}

const DIRECTIONS = { expense: "支出", income: "收入", refund: "退款", neutral: "忽略" };
const ROUTES = {
  top_up: "充值",
  withdrawal: "提现",
  credit_repayment: "信用卡还款",
  investment_purchase: "理财申购",
  investment_redeem: "理财赎回",
  bank_transfer: "银行转账",
};
const REASON_LABELS: Record<string, string> = {
  missing_account: "待补资金账户",
  missing_destination: "待补入账账户",
  transfer_mapping: "流转待核（不阻塞）",
  unknown_direction: "方向待核（不阻塞）",
  unsplit_payment: "组合支付待核",
  conflicting_rules: "映射冲突",
  invalid_period: "账期不符",
  unknown_event: "交易类型待核",
  missing_fx_conversion: "缺少本位币实结或备用汇率",
  invalid_fx_amount: "本位币折算金额无效",
  fx_mismatch: "双侧本位币折算金额不一致",
  shared_conflict: "共同编号配对冲突",
  missing_counterpart: "缺少还款对端流水",
};

type Wallet = Awaited<ReturnType<typeof prepareFile>>;

interface PreviewResult {
  readonly plan: FilePlan | undefined;
  readonly stats: {
    readonly total: number;
    readonly ready: number;
    readonly missingAccount: number;
    readonly held: number;
    readonly footerIgnored?: number;
    readonly balanceNote?: string;
  };
  readonly currency: string;
  readonly details: PreviewRow[];
  readonly errors: { line: number; reason: string }[];
  readonly persistProfile?: {
    readonly source_platform: string;
    readonly source_account_id: string;
    readonly mapping: Record<string, unknown>;
    readonly presentKeys?: MergePresentKeys;
  };
  readonly exportConfig?: Record<string, unknown>;
}

type PreviewRow = {
  line: number;
  reason?: string | undefined;
  held?: boolean | undefined;
  review?: string[] | undefined;
  row: {
    raw_payload: Record<string, string>;
    amount_cents?: number | undefined;
    currency?: string | undefined;
    direction?: string | undefined;
    occurred_at?: string | undefined;
    occurred_on?: string | undefined;
    counterparty_name?: string | undefined;
    title?: string | undefined;
  };
};

function walletPreview(
  mapped: Wallet,
  space: string,
  config: Mapping,
  presentKeys?: MergePresentKeys,
): PreviewResult {
  const held = mapped.review.filter((r) => r.held).length;
  const missingAccount = mapped.review.length - held;
  const ready = Math.max(0, mapped.details.length - mapped.review.length);
  const persistMapping: PersistedWalletMapping = {
    kind: "wallet",
    ...(config.channel_account_id ? { channel_account_id: config.channel_account_id } : {}),
    ...(config.accounts && Object.keys(config.accounts).length > 0 ? { accounts: config.accounts } : {}),
    ...(config.beneficiaries && Object.keys(config.beneficiaries).length > 0
      ? { beneficiaries: config.beneficiaries }
      : {}),
  };
  return {
    errors: mapped.errors,
    plan: mapped.rows.length && !mapped.error_count ? draft(mapped, location.origin, space) : undefined,
    currency: "CNY",
    stats: {
      total: mapped.records.length,
      ready,
      missingAccount,
      held,
      ...(mapped.truncated_footer_lines > 0 ? { footerIgnored: mapped.truncated_footer_lines } : {}),
    },
    details: mapped.details,
    ...(config.source_account_id
      ? {
          persistProfile: {
            source_platform: mapped.platform,
            source_account_id: config.source_account_id,
            mapping: persistMapping as unknown as Record<string, unknown>,
            ...(presentKeys ? { presentKeys } : {}),
          },
        }
      : {}),
    exportConfig: config as unknown as Record<string, unknown>,
  };
}

function bankPreview(bytes: Uint8Array, map: Bank, persistProfile?: PreviewResult["persistProfile"]): PreviewResult {
  const { upload, summary, entries } = uploadPlan(bytes, map, location.origin);
  const issueCount = summary.review.length;
  const balanceNote = summary.balances
    .map(
      (b) =>
        `${b.source_account_id}：差额 ${b.difference_cents == null ? "未知" : formatMoney(b.difference_cents, map.currency)}` +
        (b.issues.length ? `（${b.issues.join("、")}）` : "（已平）"),
    )
    .join(" · ");
  return {
    errors: summary.errors,
    plan: upload,
    currency: map.currency,
    stats: {
      total: summary.total,
      ready: Math.max(0, summary.total - summary.error_count - issueCount - summary.duplicates),
      missingAccount: 0,
      held: issueCount,
      balanceNote,
    },
    details: entries,
    ...(persistProfile ? { persistProfile } : {}),
    exportConfig: map as unknown as Record<string, unknown>,
  };
}

function renderPreviewTable(result: PreviewResult): HTMLElement {
  const wrap = node("div", undefined, "upload-preview-wrap");

  // Summary metric strip
  const metrics = node("div", undefined, "metric-grid");
  const addCard = (label: string, value: string, cls = "metric-card flat-card") => {
    const card = node("div", undefined, cls);
    card.append(node("span", label, "metric-label"), node("strong", value, "metric-value"));
    metrics.append(card);
  };
  addCard("账单总行数", `${result.stats.total} 行`, "metric-card flat-card metric-primary");
  addCard("可直接入账", `${result.stats.ready} 行`);
  if (result.stats.missingAccount > 0) {
    addCard("待补资金账户", `${result.stats.missingAccount} 行`, "metric-card flat-card metric-warn");
  }
  addCard(
    "边界待核",
    `${result.stats.held} 行`,
    result.stats.held > 0 ? "metric-card flat-card metric-warn" : "metric-card flat-card",
  );
  wrap.append(metrics);
  if (result.errors.length) {
    const errors = node("details");
    errors.append(node("summary", `解析异常 ${result.errors.length} 行，请修正后再上传`),
      node("pre", result.errors.map(e => `第 ${e.line} 行：${e.reason}`).join("\n")));
    wrap.append(errors);
  }

  if (result.stats.footerIgnored && result.stats.footerIgnored > 0) {
    wrap.append(
      node("p", `已自动忽略账单末尾 ${result.stats.footerIgnored} 行统计/说明行。`, "muted detail"),
    );
  }
  if (result.stats.balanceNote) {
    wrap.append(node("p", `银行平衡校验：${result.stats.balanceNote}`, "detail"));
  }

  // Structured table preview (NO raw JSON.stringify dump!)
  const tableWrap = node("div", undefined, "table-scroll");
  const table = node("table", undefined, "preview-table");
  const thead = node("thead");
  const headRow = node("tr");
  for (const col of ["行号", "时间", "方向", "对方 / 商品", "金额", "状态与说明"]) {
    headRow.append(node("th", col));
  }
  thead.append(headRow);
  const tbody = node("tbody");
  table.append(thead, tbody);
  tableWrap.append(table);

  const pager = node("div", undefined, "pager");
  const pageInfo = node("span", "", "muted detail");
  const prevBtn = node("button", "上 20 行");
  prevBtn.type = "button";
  const nextBtn = node("button", "下 20 行");
  nextBtn.type = "button";
  const pagerBtns = node("div", undefined, "actions");
  pagerBtns.append(prevBtn, nextBtn);
  pager.append(pageInfo, pagerBtns);

  const dirLabels: Record<string, string> = { ...DIRECTIONS, transfer: "内部流转" };
  let start = 0;

  function renderSlice() {
    tbody.replaceChildren();
    const slice = result.details.slice(start, start + 20);
    for (const item of slice) {
      const raw = item.row.raw_payload;
      const tr = node("tr");
      const time = item.row.occurred_on ?? raw["交易时间"] ?? item.row.occurred_at?.slice(0, 10) ?? "—";
      const dir = item.held ? "待核" : (dirLabels[item.row.direction ?? ""] ?? "待核");
      const subject =
        [item.row.counterparty_name ?? raw["交易对方"], item.row.title ?? raw["商品"] ?? raw["商品说明"]]
          .filter(Boolean)
          .join(" · ") || "—";
      const amt =
        item.row.amount_cents === undefined
          ? "—"
          : formatMoney(item.row.amount_cents, item.row.currency ?? result.currency);
      const issues = (item.review ?? (item.reason ? [item.reason] : [])).map((r) => REASON_LABELS[r] ?? r);

      tr.append(
        node("td", String(item.line), "num-cell"),
        node("td", time, "num-cell"),
        node("td", dir),
        node("td", subject),
        node("td", amt, "num-cell"),
      );

      const statusCell = node("td");
      if (issues.length) {
        statusCell.append(node("span", issues.join("、"), "badge badge-warn"));
      } else {
        statusCell.append(node("span", "正常", "badge badge-gain"));
      }
      const rawToggle = node("details", undefined, "raw-field-toggle");
      rawToggle.append(node("summary", "原始字段"));
      const kvList = node("dl", undefined, "raw-kv-list");
      for (const [k, v] of Object.entries(raw)) {
        if (!v) continue;
        kvList.append(node("dt", k), node("dd", v));
      }
      rawToggle.append(kvList);
      statusCell.append(rawToggle);
      tr.append(statusCell);
      tbody.append(tr);
    }

    const from = result.details.length ? start + 1 : 0;
    const to = Math.min(start + 20, result.details.length);
    pageInfo.textContent = `显示第 ${from}–${to} 行，共 ${result.details.length} 行`;
    prevBtn.disabled = start === 0;
    nextBtn.disabled = start + 20 >= result.details.length;
  }

  prevBtn.onclick = () => {
    start = Math.max(0, start - 20);
    renderSlice();
  };
  nextBtn.onclick = () => {
    start += 20;
    renderSlice();
  };

  renderSlice();
  wrap.append(tableWrap);
  if (result.details.length > 20) wrap.append(pager);
  return wrap;
}

export async function uploadPanel(params: {
  api: LedgerApi;
  space: { id: string; name: string; base_currency: string };
  opened: (id: string) => void;
  onStatus?: (msg: string, isError?: boolean) => void;
}) {
  const { api, space, opened, onStatus } = params;
  const base = "/api/spaces/" + encodeURIComponent(space.id);
  const path = base + "/import-batches";

  const [{ accounts: initialAccounts }, { beneficiaries }, mappingLoad] = await Promise.all([
    api<{ accounts: AccountItem[] }>(base + "/accounts?include_archived=false"),
    api<{ beneficiaries: BeneficiaryItem[] }>(base + "/beneficiaries?include_archived=false"),
    api<{ profiles: SavedImportMappingProfile[] }>(base + "/import-mappings")
      .then((res) => ({ ok: true as const, profiles: res.profiles }))
      .catch(() => ({ ok: false as const, profiles: [] as SavedImportMappingProfile[] })),
  ]);

  let accounts = [...initialAccounts];
  let savedProfilesLoaded = mappingLoad.ok;
  let savedProfiles = [...mappingLoad.profiles];

  const walletFundingSelects = new Set<HTMLSelectElement>();
  const bankFundingSelects = new Set<HTMLSelectElement>();
  const channelSelects = new Set<HTMLSelectElement>();

  function syncNewAccountIntoSelects(created: AccountItem) {
    const label = `${created.name}（${created.currency}）`;
    const addTo = (targets: Set<HTMLSelectElement>) => {
      for (const el of targets) {
        if (![...el.options].some((o) => o.value === created.id)) {
          el.add(new Option(label, created.id));
        }
      }
    };
    if (created.account_kind === "payment_channel") {
      addTo(channelSelects);
      return;
    }
    if (created.currency === "CNY") {
      addTo(walletFundingSelects);
    }
    if (created.funding_subtype === "debit_card" || created.funding_subtype === "credit_card") {
      addTo(bankFundingSelects);
    }
  }

  const panel = node("section", undefined, "panel statement-upload");
  const zeroAccountBanner = node("div", undefined, "review-banner");
  const controls = node("fieldset");
  const mappingFields = node("div", undefined, "mapping-fields-region");
  const view = node("div", undefined, "upload-preview-region");
  const status = node("p", "", "muted detail");
  status.setAttribute("role", "status");

  function renderZeroAccountBanner() {
    const activeFunding = accounts.filter((a) => !a.is_archived && a.account_kind === "funding_account");
    if (activeFunding.length > 0) {
      zeroAccountBanner.hidden = true;
      zeroAccountBanner.replaceChildren();
      return;
    }
    zeroAccountBanner.hidden = false;
    const textWrap = node("div");
    textWrap.append(
      node("strong", "当前空间还没有资金账户"),
      node("span", "现在就地建好常用账户，账单读取后就能直接映射，无需离开导入页。", "detail muted"),
    );
    const actions = node("div", undefined, "actions");
    const presetBtn = node("button", "一键预置常用账户", "primary");
    presetBtn.type = "button";
    presetBtn.addEventListener("click", async () => {
      presetBtn.disabled = true;
      try {
        const res = await createPresetAccounts({
          api,
          spaceId: space.id,
          baseCurrency: space.base_currency,
          existingAccounts: accounts,
          selectedKeys: PRESET_ACCOUNTS.map((p) => p.key),
        });
        for (const acct of res.created) {
          accounts.push(acct);
          syncNewAccountIntoSelects(acct);
        }
        renderZeroAccountBanner();
        const msg = `已预置 ${res.created.length} 个常用账户与支付渠道，可直接映射账单。`;
        onStatus?.(msg);
      } catch (err) {
        const msg = err instanceof Error ? err.message : "预置账户失败，请重试。";
        onStatus?.(msg, true);
      } finally {
        presetBtn.disabled = false;
      }
    });

    const addOneBtn = node("button", "+ 新建账户");
    addOneBtn.type = "button";
    addOneBtn.addEventListener("click", () => {
      openCreateAccountModal({
        api,
        spaceId: space.id,
        baseCurrency: space.base_currency,
        onCreated: (created) => {
          accounts.push(created);
          syncNewAccountIntoSelects(created);
          renderZeroAccountBanner();
          onStatus?.(`账户「${created.name}」已创建并加入下方下拉列表。`);
        },
      });
    });

    actions.append(presetBtn, addOneBtn);
    zeroAccountBanner.replaceChildren(textWrap, actions);
  }
  renderZeroAccountBanner();

  const headRow = node("div", undefined, "bar-header");
  const headText = node("div");
  headText.append(
    node("h3", "导入账单"),
    node("p", "支持微信 XLSX、支付宝 CSV、银行 CSV（多币种）与 ZIP 压缩包（最大 32 MiB）。密码仅在本地浏览器解密。", "muted detail"),
  );
  const quickAddAccountBtn = node("button", "+ 新建账户");
  quickAddAccountBtn.type = "button";
  quickAddAccountBtn.addEventListener("click", () => {
    openCreateAccountModal({
      api,
      spaceId: space.id,
      baseCurrency: space.base_currency,
      onCreated: (created) => {
        accounts.push(created);
        syncNewAccountIntoSelects(created);
        renderZeroAccountBanner();
        onStatus?.(`账户「${created.name}」已创建，可直接在当前页面选择。`);
      },
    });
  });
  headRow.append(headText, quickAddAccountBtn);

  const type = select(choices({ wallet: "微信 / 支付宝", bank: "银行 CSV" }), "");
  const file = textInput("statement", "", "file");
  file.accept = ".xlsx,.csv,.zip";
  const configFile = textInput("statement-mapping", "", "file");
  configFile.accept = ".json";
  const zip = textInput("", "", "password");
  const xlsx = textInput("", "", "password");
  zip.autocomplete = xlsx.autocomplete = "off";

  const autoSaveCheck = textInput("auto_save_mapping", "1", "checkbox");
  autoSaveCheck.checked = true;
  const autoSaveWrap = node("label", undefined, "checkbox-field");
  autoSaveWrap.append(autoSaveCheck, document.createTextNode("自动保存映射方案，下次导同类账单免重复选择"));

  const readBtn = node("button", "读取文件");
  readBtn.type = "button";
  const previewBtn = node("button", "预览映射", "primary");
  previewBtn.type = "button";
  const saveMappingBtn = node("button", "保存映射");
  saveMappingBtn.type = "button";
  const approveBtn = node("button", "确认上传原件和草稿", "primary");
  approveBtn.type = "button";

  const actionRow = node("div", undefined, "actions");
  actionRow.append(readBtn, previewBtn, saveMappingBtn, approveBtn);

  line(controls, { "账单类型": type, "账单文件": file, "ZIP 密码（可选）": zip, "工作簿密码（可选）": xlsx });

  const advanced = node("details", undefined, "secondary-details");
  advanced.append(node("summary", "高级：手动导入 / 导出映射 JSON"));
  const exportBtn = node("button", "导出当前映射 JSON");
  exportBtn.type = "button";
  line(advanced, { "导入本地映射 JSON（可选）": configFile });
  advanced.append(exportBtn);

  controls.append(advanced, mappingFields, autoSaveWrap, actionRow, view);
  panel.append(headRow, zeroAccountBanner, controls, status);

  let reviewFn: (() => PreviewResult) | undefined;
  let lastPreview: PreviewResult | undefined;
  let plan: FilePlan | undefined;

  function invalidate() {
    plan = undefined;
    lastPreview = undefined;
    approveBtn.hidden = true;
    view.replaceChildren();
  }

  function reset() {
    invalidate();
    reviewFn = undefined;
    walletFundingSelects.clear();
    bankFundingSelects.clear();
    channelSelects.clear();
    mappingFields.replaceChildren();
    previewBtn.hidden = true;
    saveMappingBtn.hidden = true;
    autoSaveWrap.hidden = true;
    zip.value = xlsx.value = "";
  }
  reset();

  async function persistMappingProfile(
    profile: NonNullable<PreviewResult["persistProfile"]>,
    silent = false,
  ): Promise<{ saved: boolean; warning?: string }> {
    const outcome = await saveMergedImportMapping({
      profilesLoaded: savedProfilesLoaded,
      cachedProfiles: savedProfiles,
      profile,
      loadProfiles: async () =>
        (await api<{ profiles: SavedImportMappingProfile[] }>(base + "/import-mappings")).profiles,
      putProfile: async (body) =>
        (await api<{ profile: SavedImportMappingProfile }>(base + "/import-mappings", "PUT", body)).profile,
    });
    savedProfilesLoaded = outcome.profilesLoaded;
    savedProfiles = outcome.profiles;
    if (!outcome.saved) {
      const warning = outcome.warning ?? "未能读取远端历史映射，已跳过保存以避免覆盖原有配置。";
      status.textContent = warning;
      onStatus?.(warning, true);
      return { saved: false, warning };
    }
    if (!silent && outcome.savedProfile) {
      const msg = `映射方案「${outcome.savedProfile.source_account_id}」已保存，下次导入会自动套用。`;
      status.textContent = msg;
      onStatus?.(msg);
    }
    return { saved: true };
  }

  function buildWalletFields(bill: Wallet): () => PreviewResult {
    const cnyFunding = filterWalletFundingAccounts(accounts);
    const funding = activeAccountOptions(cnyFunding, "funding_account");
    const channels = activeAccountOptions(accounts, "payment_channel");

    const platformProfiles = savedProfiles
      .filter((p) => p.source_platform === bill.platform)
      .sort((a, b) => (a.updated_at < b.updated_at ? 1 : a.updated_at > b.updated_at ? -1 : 0));

    const channel = select(channels, "暂不指定");
    channelSelects.add(channel);
    const source = alias("wallet-source");
    const wx = bill.platform === "wechat";

    const sectionTitle = node("div", undefined, "bar-header");
    sectionTitle.append(
      node("h4", `${wx ? "微信" : "支付宝"}账单 · ${bill.period.first} 至 ${bill.period.last}`),
    );
    mappingFields.append(sectionTitle);
    if (cnyFunding.length === 0 && accounts.some((a) => !a.is_archived && a.account_kind === "funding_account")) {
      mappingFields.append(
        node(
          "p",
          "微信/支付宝账单仅支持人民币（CNY）资金账户；当前空间尚无 CNY 资金账户，可点击右上角「+ 新建账户」创建。",
          "review-block-hint",
        ),
      );
    }

    const savedBanner = node("p", "", "muted detail");
    const methods = new Map<string, HTMLSelectElement>();
    const beneficiarySelects = new Map<string, HTMLSelectElement>();
    const heldActionSelects: HTMLSelectElement[] = [];
    const rules: ((config: Mapping) => void)[] = [];

    // Profile picker when saved mappings exist for this platform
    if (platformProfiles.length > 0) {
      const profileSelect = select(
        platformProfiles.map((p) => ({ value: p.source_account_id, label: `已保存：${p.source_account_id}` })),
        "不使用预设，手动填写",
      );
      line(mappingFields, { "套用已保存映射": profileSelect });
      mappingFields.append(savedBanner);

      const applySaved = (aliasKey: string) => {
        const matched = platformProfiles.find((p) => p.source_account_id === aliasKey);
        const activeFundingIds = new Set(filterWalletFundingAccounts(accounts).map((a) => a.id));
        const activeChannelIds = new Set(
          accounts.filter((a) => !a.is_archived && a.account_kind === "payment_channel").map((a) => a.id),
        );
        const activeBeneficiaryIds = new Set(beneficiaries.filter((b) => !b.is_archived).map((b) => b.id));
        const snapshot = resolveWalletProfileSelection({
          profile: matched,
          methodKeys: [...methods.keys()],
          beneficiaryKeys: [...beneficiarySelects.keys()],
          activeFundingIds,
          activeChannelIds,
          activeBeneficiaryIds,
        });
        source.value = snapshot.source_account_id;
        channel.value = snapshot.channel_account_id;
        for (const [methodName, el] of methods) {
          el.value = snapshot.accounts[methodName] ?? "";
        }
        for (const [personName, el] of beneficiarySelects) {
          el.value = snapshot.beneficiaries[personName] ?? "";
        }
        savedBanner.textContent = matched
          ? `当前映射为「${matched.source_account_id}」（匹配 ${snapshot.matchedCount} 项）。请核对来源账户，可在上方下拉框切换。`
          : "";
        invalidate();
      };

      profileSelect.addEventListener("change", () => applySaved(profileSelect.value));
      // Defer auto-apply until method selects are constructed below
      queueMicrotask(() => {
        const latest = pickLatestProfile(platformProfiles, bill.platform);
        if (latest) {
          profileSelect.value = latest.source_account_id;
          applySaved(latest.source_account_id);
        }
      });
    } else {
      // Auto-suggest payment channel if matching preset exists
      const defaultChannel = accounts.find(
        (a) =>
          !a.is_archived &&
          a.account_kind === "payment_channel" &&
          (wx ? /微信/.test(a.name) : /支付宝/.test(a.name)),
      );
      if (defaultChannel) channel.value = defaultChannel.id;
    }

    line(mappingFields, { "来源账户别名": source, "支付渠道": channel });

    let heldContainer: HTMLDivElement | null = null;
    for (const { line: number, row, reason } of bill.details) {
      const raw = row.raw_payload;
      const method = (raw[wx ? "支付方式" : "收/付款方式"] ?? "").trim().replace(/^\/$/, "");
      for (const part of [method, ...method.split(/[&＆+＋\n]/)]) {
        const key = part.trim().replace(/\s*[¥￥](?:\d+|\d{1,3}(?:,\d{3})+)(?:\.\d+)?$/, "");
        if (!key || methods.has(key) || (part === method && /[&＆+＋\n]/.test(part)) || /立减|红包|优惠|券/.test(key)) {
          continue;
        }
        const acctSelect = select(funding, "暂不指定（稍后待核）");
        walletFundingSelects.add(acctSelect);
        methods.set(key, acctSelect);
        line(mappingFields, { [`资金账户 · ${key}`]: acctSelect });
      }
      const person = (raw["交易对方"] ?? "").trim();
      if ("settlement_role" in row && person && !beneficiarySelects.has(person)) {
        const target = select(beneficiaryOptions(beneficiaries), "暂不指定");
        beneficiarySelects.set(person, target);
        line(mappingFields, { [`消费人 · ${person}`]: target });
      }
      if (reason !== "transfer_mapping" && reason !== "unknown_direction") continue;
      if (!heldContainer) {
        heldContainer = node("div", undefined, "held-rows-box");
        const heldHead = node("div", undefined, "bar-header");
        heldHead.append(
          node("strong", "边界流水处理（默认随批入库待核，不阻塞整份账单）"),
        );
        const ignoreAllBtn = node("button", "一键忽略全部边界行");
        ignoreAllBtn.type = "button";
        ignoreAllBtn.addEventListener("click", () => {
          for (const sel of heldActionSelects) {
            sel.value = "neutral";
            sel.dispatchEvent(new Event("change", { bubbles: true }));
          }
        });
        heldHead.append(ignoreAllBtn);
        heldContainer.append(heldHead);
        mappingFields.append(heldContainer);
      }

      const trade = (raw[wx ? "交易单号" : "交易订单号"] ?? "").trim();
      const rowKey = trade || row.source_row_key;
      const actionOptions =
        reason === "transfer_mapping"
          ? choices({ neutral: "忽略此行", ...ROUTES })
          : choices({ ...DIRECTIONS, ...ROUTES });
      const actionSelect = select(actionOptions, "入库待核（不阻塞）");
      heldActionSelects.push(actionSelect);
      const fromSelect = select(funding);
      const toSelect = select(funding);
      walletFundingSelects.add(fromSelect);
      walletFundingSelects.add(toSelect);

      const fromWrap = field("流转转出", fromSelect);
      const toWrap = field("流转转入", toSelect);
      const syncRouteVisibility = () => {
        const isRoute = Object.hasOwn(ROUTES, actionSelect.value);
        fromWrap.hidden = !isRoute;
        toWrap.hidden = !isRoute;
      };
      actionSelect.addEventListener("change", syncRouteVisibility);
      syncRouteVisibility();

      const itemBox = node("div", undefined, "held-row-item");
      itemBox.append(
        node(
          "p",
          `第 ${number} 行 · ${raw["交易时间"] ?? ""} · ${raw[wx ? "商品" : "商品说明"] ?? raw["交易对方"] ?? ""} · ${formatMoney(row.amount_cents, "CNY")}`,
          "detail",
        ),
      );
      const rowControls = node("div", undefined, "toolbar");
      actionSelect.setAttribute("aria-label", "处理方式");
      rowControls.append(field("处理方式", actionSelect), fromWrap, toWrap);
      itemBox.append(rowControls);
      heldContainer.append(itemBox);

      rules.push((config) => {
        if (!actionSelect.value) return;
        if (Object.hasOwn(DIRECTIONS, actionSelect.value)) {
          config.decisions![rowKey] = actionSelect.value as keyof typeof DIRECTIONS;
        } else {
          config.routes!.push({
            type: actionSelect.value as keyof typeof ROUTES,
            method,
            from: required(fromSelect),
            to: required(toSelect),
            trade: rowKey,
          });
        }
      });
    }

    return () => {
      const selected = (options: Map<string, HTMLSelectElement>) =>
        Object.fromEntries([...options].filter(([, el]) => el.value).map(([name, el]) => [name, el.value]));
      const config: Mapping = {
        source_account_id: required(source),
        accounts: selected(methods),
        beneficiaries: selected(beneficiarySelects),
        routes: [],
        decisions: Object.create(null),
        ...(channel.value ? { channel_account_id: channel.value } : {}),
      };
      for (const apply of rules) apply(config);
      const mapped = mapRecords(bill.platform, bill.original, bill.records, mapping(config), bill.truncated_footer_lines);
      return walletPreview({ ...mapped, extension: bill.extension }, space.id, config, {
        channelPresent: true,
        accounts: [...methods.keys()],
        beneficiaries: [...beneficiarySelects.keys()],
      });
    };
  }

  function buildBankFields(bytes: Uint8Array): () => PreviewResult {
    const { header, records } = bankTable(bytes);
    const bankProfiles = savedProfiles.filter(
      (p) => p.mapping.kind === "bank" || (p.source_platform !== "wechat" && p.source_platform !== "alipay"),
    );

    const platform = alias("bank-source");
    platform.placeholder = "例如：cmb / icbc / bank_demo";
    const month = textInput("bank-month", "", "month");
    const currencyInput = textInput("bank-currency", space.base_currency);
    currencyInput.maxLength = 3;
    currencyInput.pattern = "[A-Za-z]{3}";
    const fxRateInput = textInput("bank-fx-rate", "");
    fxRateInput.inputMode = "decimal";
    fxRateInput.placeholder = `1 外币 = ? ${space.base_currency}（如 7.25）`;
    const fxRateWrap = field(`结算 / 备用汇率（折合 ${space.base_currency}，实结列为空的行使用此汇率）`, fxRateInput);
    const syncFxVisibility = () => {
      const cur = currencyInput.value.trim().toUpperCase();
      fxRateWrap.hidden = !cur || cur === space.base_currency;
    };
    currencyInput.addEventListener("input", syncFxVisibility);

    const labels = {
      date: "日期",
      account: "账户",
      debit: "借方",
      credit: "贷方",
      reference: "流水号",
      event: "交易类型",
      balance: "余额",
      currency: "币种",
      base_amount: "本位币实结",
      shared: "共同编号",
      original: "原单号",
      peer: "对端",
    };
    const requiredColumns = ["date", "account", "debit", "credit", "reference", "event"];
    const columnsDiv = node("div");
    const detailsDiv = node("div");

    let activeSavedBank: PersistedBankMapping | null = null;
    const savedBanner = node("p", "", "muted detail");

    if (bankProfiles.length > 0) {
      const profileSelect = select(
        bankProfiles.map((p) => ({
          value: `${p.source_platform}::${p.source_account_id}`,
          label: `已保存：${p.source_platform} / ${p.source_account_id}`,
        })),
        "不使用预设，手动配置",
      );
      line(mappingFields, { "套用已保存银行映射": profileSelect });
      mappingFields.append(savedBanner);

      profileSelect.addEventListener("change", () => {
        const hit = bankProfiles.find((p) => `${p.source_platform}::${p.source_account_id}` === profileSelect.value);
        // Reset previous profile fields before applying the selected profile.
        platform.value = "";
        currencyInput.value = space.base_currency;
        fxRateInput.value = "";
        for (const { key, input } of selectors) {
          const labelText = labels[key as keyof typeof labels];
          input.value = header.find((name) => name === key || name === labelText) ?? "";
        }
        if (!hit) {
          activeSavedBank = null;
          savedBanner.textContent = "";
          syncFxVisibility();
          update();
          invalidate();
          return;
        }
        const saved = hit.mapping as unknown as PersistedBankMapping;
        activeSavedBank = saved;
        platform.value = hit.source_platform;
        if (saved.currency) currencyInput.value = saved.currency;
        if (saved.columns) {
          for (const { key, input } of selectors) {
            const colName = saved.columns[key];
            if (colName && header.includes(colName)) input.value = colName;
          }
        }
        syncFxVisibility();
        update();
        savedBanner.textContent = `已套用银行映射「${hit.source_platform}」，请填写本期账期与期初/期末余额。`;
        invalidate();
      });
    }

    const headerRow = node("div", undefined, "toolbar");
    headerRow.append(field("银行名称", platform), field("账期", month), field("账单币种", currencyInput), fxRateWrap);
    mappingFields.append(headerRow, columnsDiv, detailsDiv);
    syncFxVisibility();

    const selectors = Object.entries(labels).map(([key, label]) => {
      const input = select(
        header.map((value) => ({ label: value, value })),
        requiredColumns.includes(key) ? "请选择" : "可选",
      );
      input.value = header.find((name) => name === key || name === label) ?? "";
      line(columnsDiv, { [label + "列"]: input });
      return { key, input };
    });

    const rules: ((map: Bank, savedAccounts: Record<string, { source_account_id: string; funding_account_id: string; debit: "out" | "in" }>, savedEvents: Record<string, string>) => void)[] = [];

    function update() {
      rules.length = 0;
      bankFundingSelects.clear();
      detailsDiv.replaceChildren();
      const cards = accounts.filter((a) => !a.is_archived && ["debit_card", "credit_card"].includes(a.funding_subtype ?? ""));
      const values = (key: string) => {
        const i = header.indexOf(selectors.find((item) => item.key === key)!.input.value);
        return i < 0 ? new Set<string>() : new Set(records.map((row) => row[i]?.trim()).filter(Boolean) as string[]);
      };

      for (const value of values("account")) {
        const accountSelect = select(activeAccountOptions(cards, "funding_account"));
        bankFundingSelects.add(accountSelect);
        const source = alias("bank-alias");
        const debit = select(choices({ out: "流出", in: "流入" }), "");
        const start = textInput("opening");
        const end = textInput("closing");
        start.inputMode = end.inputMode = "decimal";

        const preset = activeSavedBank?.accounts?.[value];
        if (preset) {
          if (cards.some((c) => c.id === preset.funding_account_id)) accountSelect.value = preset.funding_account_id;
          source.value = preset.source_account_id;
          debit.value = preset.debit;
        }
        accountSelect.addEventListener("change", () => {
          const card = cards.find((c) => c.id === accountSelect.value);
          if (card) {
            currencyInput.value = card.currency;
            syncFxVisibility();
          }
        });

        detailsDiv.append(node("h4", "银行账单账户 · " + value));
        line(detailsDiv, {
          "对应银行卡": accountSelect,
          "来源账户别名": source,
          "借方方向": debit,
          "期初（元）": start,
          "期末（元）": end,
        });
        rules.push((map, savedAccounts) => {
          const fundingId = required(accountSelect);
          const aliasVal = required(source);
          const debitDir = debit.value as "out" | "in";
          const cardObj = accounts.find((a) => a.id === fundingId);
          if (cardObj && cardObj.currency !== map.currency) {
            throw new ImportError(`银行卡「${cardObj.name}」的币种为 ${cardObj.currency}，与账单币种 ${map.currency} 不一致。`);
          }
          map.accounts[value] = {
            source_account_id: aliasVal,
            funding_account_id: fundingId,
            kind: cardObj?.funding_subtype === "credit_card" ? "credit_card" : "deposit",
            debit: debitDir,
            opening_cents: parseYuanToCents(required(start), { allowNegative: true, allowZero: true }),
            closing_cents: parseYuanToCents(required(end), { allowNegative: true, allowZero: true }),
          };
          savedAccounts[value] = { source_account_id: aliasVal, funding_account_id: fundingId, debit: debitDir };
        });
      }

      for (const value of values("event")) {
        const input = select(choices({ expense: "支出", income: "收入", refund: "退款", credit_repayment: "信用卡还款" }));
        const presetEvent = activeSavedBank?.events?.[value];
        if (presetEvent) input.value = presetEvent;
        line(detailsDiv, { [`交易类型 · ${value}`]: input });
        rules.push((map, _savedAccounts, savedEvents) => {
          const ev = required(input) as Bank["events"][string];
          map.events[value] = ev;
          savedEvents[value] = ev;
        });
      }
    }

    for (const { key, input } of selectors) {
      if (key === "event" || key === "account") input.onchange = update;
    }
    update();

    return () => {
      const currency = required(currencyInput).toUpperCase();
      if (!/^[A-Z]{3}$/.test(currency)) throw new ImportError("账单币种须为三个大写字母，例如 CNY 或 USD。");
      const columns = Object.fromEntries(
        selectors
          .filter((s) => requiredColumns.includes(s.key) || s.input.value)
          .map(({ key, input }) => [key, required(input)]),
      ) as Bank["columns"];
      let fxFields: { readonly fx_rate_num: number; readonly fx_rate_den: number } | undefined;
      try {
        fxFields = resolveBankFormFx({
          currency,
          baseCurrency: space.base_currency,
          hasBaseAmountColumn: Boolean(columns.base_amount),
          fxRateText: fxRateInput.value,
        });
      } catch (err) {
        fxRateInput.focus();
        throw new ImportError(err instanceof Error ? err.message : "请填写有效的结算汇率。");
      }
      const map: Bank = {
        space_id: space.id,
        source_platform: required(platform),
        month: required(month),
        currency,
        base_currency: space.base_currency,
        columns,
        accounts: Object.create(null),
        events: Object.create(null),
        ...(fxFields ?? {}),
      };
      const savedAccounts: Record<string, { source_account_id: string; funding_account_id: string; debit: "out" | "in" }> = {};
      const savedEvents: Record<string, string> = {};
      for (const apply of rules) apply(map, savedAccounts, savedEvents);
      const firstAlias = Object.values(savedAccounts)[0]?.source_account_id ?? map.source_platform;
      const persistMapping: PersistedBankMapping = {
        kind: "bank",
        currency,
        columns: columns as unknown as Record<string, string>,
        accounts: savedAccounts,
        events: savedEvents,
      };
      return bankPreview(bytes, map, {
        source_platform: map.source_platform,
        source_account_id: firstAlias,
        mapping: persistMapping as unknown as Record<string, unknown>,
        presentKeys: {
          columns: selectors.map((s) => s.key),
          accounts: Object.keys(savedAccounts),
          events: Object.keys(savedEvents),
        },
      });
    };
  }

  async function loadLegacyJsonMapping(
    configJsonFile: File,
    statementFile: File,
    bytes: Uint8Array,
    passwords: { zip: string; xlsx: string },
    bank: boolean,
  ): Promise<() => PreviewResult> {
    if (configJsonFile.size > 1024 * 1024) throw new ImportError("映射文件不能超过 1 MiB。");
    const parsed: unknown = JSON.parse(await configJsonFile.text());
    if (hasCredentialKey(parsed)) throw new ImportError("映射文件不能包含密码或凭据。");
    const assertAccount = (
      id: string,
      kind: AccountItem["account_kind"] = "funding_account",
      expectedCurrency?: string,
    ) => {
      const acct = accounts.find((a) => a.id === id && a.account_kind === kind && !a.is_archived);
      if (!acct) {
        throw new ImportError("映射中的账户在当前空间不可用。");
      }
      if (expectedCurrency && acct.currency !== expectedCurrency) {
        throw new ImportError(`映射中的账户「${acct.name}」币种为 ${acct.currency}，与账单币种 ${expectedCurrency} 不一致。`);
      }
    };
    if (bank) {
      const map = parsed as Bank;
      if (map?.space_id !== space.id) throw new ImportError("银行映射与当前空间不匹配。");
      for (const entry of Object.values(map.accounts)) assertAccount(entry.funding_account_id, "funding_account", map.currency);
      const result = bankPreview(bytes, { ...map, base_currency: map.base_currency ?? space.base_currency });
      return () => result;
    }
    const map = mapping(parsed);
    for (const id of Object.values(map.accounts ?? {})) assertAccount(id, "funding_account", "CNY");
    for (const route of map.routes ?? []) {
      assertAccount(route.from, "funding_account", "CNY");
      assertAccount(route.to, "funding_account", "CNY");
    }
    if (map.channel_account_id) assertAccount(map.channel_account_id, "payment_channel");
    for (const id of Object.values(map.beneficiaries ?? {})) {
      if (!beneficiaries.some((p) => p.id === id && !p.is_archived)) {
        throw new ImportError("映射中的受益人在当前空间不可用。");
      }
    }
    const result = walletPreview(await prepareFile(statementFile.name, bytes, map, passwords), space.id, map);
    return () => result;
  }

  file.onchange = type.onchange = () => {
    configFile.value = "";
    reset();
  };
  configFile.onchange = reset;
  zip.oninput = xlsx.oninput = () => {
    reviewFn = undefined;
    mappingFields.replaceChildren();
    previewBtn.hidden = true;
    saveMappingBtn.hidden = true;
    autoSaveWrap.hidden = true;
    invalidate();
  };
  mappingFields.oninput = mappingFields.onchange = invalidate;

  readBtn.onclick = async () => {
    const selected = file.files?.[0];
    const passwords = { zip: zip.value, xlsx: xlsx.value };
    reset();
    if (!selected?.size || selected.size > maxInput) {
      status.textContent = "请选择不超过 32 MiB 的非空账单文件。";
      return;
    }
    controls.disabled = true;
    status.textContent = "正在本地解析账单…";
    try {
      const bytes = new Uint8Array(await selected.arrayBuffer());
      const savedJson = configFile.files?.[0];
      if (savedJson) {
        reviewFn = await loadLegacyJsonMapping(savedJson, selected, bytes, passwords, type.value === "bank");
        mappingFields.append(
          node("p", `已载入本地映射文件「${savedJson.name}」，请点击「预览映射」核对结果。`, "muted detail"),
        );
      } else {
        reviewFn =
          type.value === "bank"
            ? buildBankFields(bytes)
            : buildWalletFields(await prepareFile(selected.name, bytes, {}, passwords));
      }
      previewBtn.hidden = false;
      saveMappingBtn.hidden = Boolean(savedJson);
      autoSaveWrap.hidden = Boolean(savedJson);
      status.textContent = "账单读取完成，请核对账户映射后点击「预览映射」。";
    } catch (e) {
      status.textContent = e instanceof ImportError ? e.message : "读取失败，请核对文件格式、编码或密码。";
    } finally {
      passwords.zip = passwords.xlsx = "";
      controls.disabled = false;
    }
  };

  previewBtn.onclick = () => {
    invalidate();
    if (!reviewFn) return;
    try {
      const result = reviewFn();
      lastPreview = result;
      const selected = file.files![0]!;
      view.append(
        node("h4", `${space.name} · ${selected.name} · ${formatBytes(selected.size)}`),
        renderPreviewTable(result),
      );
      if (!result.plan) {
        status.textContent = result.errors.length ? "请查看解析异常行，修正后重新预览。" :
          "存在未通过校验的银行差额或空账单，请核对后重新预览。";
        return;
      }
      plan = result.plan;
      view.append(
        node("p", "确认上传后仅保存为「草稿」与原件备份，需在下方核对后点击「确认提交」才计入正式账本。", "muted detail"),
      );
      approveBtn.hidden = false;
      status.textContent = "预览就绪，核对无误后可点击「确认上传原件和草稿」。";
    } catch (e) {
      status.textContent = e instanceof Error ? e.message : "请检查必填映射项。";
    }
  };

  saveMappingBtn.onclick = async () => {
    if (!reviewFn) return;
    saveMappingBtn.disabled = true;
    try {
      const result = reviewFn();
      if (!result.persistProfile) {
        status.textContent = "请先填写来源账户别名。";
        return;
      }
      await persistMappingProfile(result.persistProfile, false);
    } catch (e) {
      status.textContent = e instanceof Error ? e.message : "保存映射失败。";
    } finally {
      saveMappingBtn.disabled = false;
    }
  };

  exportBtn.onclick = () => {
    if (!reviewFn) {
      status.textContent = "请先读取账单并配置映射后再导出。";
      return;
    }
    try {
      const result = lastPreview ?? reviewFn();
      if (!result.exportConfig) return;
      const blob = new Blob([JSON.stringify(result.exportConfig, null, 2)], { type: "application/json" });
      const url = URL.createObjectURL(blob);
      const a = node("a");
      a.href = url;
      a.download = "ledger-mapping.json";
      a.click();
      URL.revokeObjectURL(url);
      status.textContent = "映射 JSON 已导出。";
    } catch (e) {
      status.textContent = e instanceof Error ? e.message : "请先补全必填项再导出。";
    }
  };

  approveBtn.onclick = async () => {
    const selected = file.files?.[0];
    if (!plan || !selected) return;
    controls.disabled = true;
    status.textContent = "正在创建草稿…";
    try {
      let mappingWarning = "";
      if (autoSaveCheck.checked && lastPreview?.persistProfile) {
        const res = await persistMappingProfile(lastPreview.persistProfile, true).catch(() => ({
          saved: false,
          warning: "自动保存映射失败，历史映射未改动。",
        }));
        if (!res.saved && res.warning) mappingWarning = `（${res.warning}）`;
      }
      const metadata = { ...plan.metadata, filename: selected.name.trim() };
      const key = digest("web", plan.key, requestHash(metadata));
      const result = await sendDraft(
        space.id,
        { ...plan, key, metadata },
        (suffix, body, idempotency) => api(path + suffix, "POST", JSON.parse(body), idempotency),
        (id) => api<void>(path + "/" + id + "/original", "PUT", selected),
        () => {
          status.textContent = "正在上传原件与草稿分片…";
        },
      );
      reset();
      configFile.value = file.value = "";
      status.textContent =
        (result.status === "committed"
          ? "该账单此前已提交，无需重复入账。"
          : "草稿已上传，请在下方核对后点击「确认提交」计入正式账本。") + mappingWarning;
      opened(result.id);
    } catch (e) {
      status.textContent = (e instanceof Error ? e.message : "上传中断。") + " 请核对批次后使用原文件重试。";
    } finally {
      controls.disabled = false;
    }
  };

  return panel;
}
