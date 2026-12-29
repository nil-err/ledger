import { normalizeWalletAccounts } from "../src/mapping-keys";
import { formatMoney, parseYuanToCents } from "./format";

export type QuickTransferType =
  | "bank_transfer"
  | "credit_repayment"
  | "top_up"
  | "withdrawal"
  | "investment_purchase"
  | "investment_redeem"
  | "other";

export interface QuickExpenseInput {
  readonly title: string;
  readonly merchant?: string;
  readonly amountYuan: string;
  readonly categoryId: string;
  readonly fundingAccountId?: string;
  readonly channelAccountId?: string;
  readonly accountingType: string;
  readonly currency: string;
  readonly baseCurrency: string;
  readonly baseAmountYuan?: string;
  readonly paidOn?: string;
  readonly note?: string;
}

export function buildQuickExpensePayload(input: QuickExpenseInput): Record<string, unknown> {
  const title = input.title.trim();
  if (!title) throw new Error("请填写消费内容或商品名称。");
  const merchant = (input.merchant ?? "").trim() || title;
  if (!input.categoryId.trim()) throw new Error("请选择支出分类。");
  const amountCents = parseYuanToCents(input.amountYuan, { allowNegative: false, allowZero: false });
  const currency = input.currency.trim().toUpperCase();
  if (!/^[A-Z]{3}$/.test(currency)) throw new Error("币种需为三个大写字母，例如 CNY。");

  const payload: Record<string, unknown> = {
    merchant_name: merchant,
    title,
    category_id: input.categoryId,
    accounting_type: input.accountingType || "daily_expense",
    amount_cents: amountCents,
    payment_currency: currency,
    order_currency: currency,
    funding_account_id: input.fundingAccountId?.trim() || null,
  };
  if (input.channelAccountId?.trim()) payload.channel_account_id = input.channelAccountId.trim();
  if (input.paidOn?.trim()) payload.paid_on = input.paidOn.trim();
  if (input.note?.trim()) payload.note = input.note.trim();
  if (currency !== input.baseCurrency) {
    payload.base_amount_cents = parseYuanToCents(input.baseAmountYuan ?? "", {
      allowNegative: false,
      allowZero: false,
    });
  }
  return payload;
}

export interface QuickIncomeInput {
  readonly title: string;
  readonly counterparty: string;
  readonly amountYuan: string;
  readonly incomeType: string;
  readonly categoryId: string;
  readonly destinationAccountId?: string;
  readonly channelAccountId?: string;
  readonly currency: string;
  readonly baseCurrency: string;
  readonly baseAmountYuan?: string;
  readonly receivedOn?: string;
  readonly note?: string;
}

export function buildQuickIncomePayload(input: QuickIncomeInput): Record<string, unknown> {
  const title = input.title.trim();
  if (!title) throw new Error("请填写收入标题。");
  const counterparty = input.counterparty.trim() || title;
  if (!input.categoryId.trim()) throw new Error("请选择收入分类。");
  const amountCents = parseYuanToCents(input.amountYuan, { allowNegative: false, allowZero: false });
  const currency = input.currency.trim().toUpperCase();
  if (!/^[A-Z]{3}$/.test(currency)) throw new Error("币种需为三个大写字母，例如 CNY。");

  const payload: Record<string, unknown> = {
    title,
    counterparty_name: counterparty,
    income_type: input.incomeType || "real_income",
    category_id: input.categoryId,
    destination_account_id: input.destinationAccountId?.trim() || null,
    channel_account_id: input.channelAccountId?.trim() || null,
    amount_cents: amountCents,
    currency,
  };
  if (input.receivedOn?.trim()) payload.received_on = input.receivedOn.trim();
  if (input.note?.trim()) payload.note = input.note.trim();
  if (currency !== input.baseCurrency) {
    payload.base_amount_cents = parseYuanToCents(input.baseAmountYuan ?? "", {
      allowNegative: false,
      allowZero: false,
    });
  }
  return payload;
}

export interface QuickTransferInput {
  readonly fromAccountId: string;
  readonly toAccountId: string;
  readonly fromAccountCurrency?: string;
  readonly toAccountCurrency?: string;
  readonly transferType: QuickTransferType;
  readonly amountYuan: string;
  readonly currency: string;
  readonly baseCurrency: string;
  readonly baseAmountYuan?: string;
  readonly transferredOn?: string;
  readonly note?: string;
}

export function buildQuickTransferPayload(input: QuickTransferInput): Record<string, unknown> {
  if (!input.fromAccountId || !input.toAccountId) throw new Error("请选择转出和转入资金账户。");
  if (input.fromAccountId === input.toAccountId) throw new Error("转出账户与转入账户不能相同。");
  const currency = input.currency.trim().toUpperCase();
  if (!/^[A-Z]{3}$/.test(currency)) throw new Error("币种需为三个大写字母，例如 CNY。");
  const fromCur = input.fromAccountCurrency?.trim().toUpperCase();
  const toCur = input.toAccountCurrency?.trim().toUpperCase();
  if (fromCur && toCur && fromCur !== toCur) {
    throw new Error(`转出账户（${fromCur}）与转入账户（${toCur}）币种不一致，内部流转仅支持同币种账户互转。`);
  }
  if ((fromCur && fromCur !== currency) || (toCur && toCur !== currency)) {
    throw new Error(`流转币种（${currency}）必须与账户币种一致。`);
  }
  const amountCents = parseYuanToCents(input.amountYuan, { allowNegative: false, allowZero: false });
  const payload: Record<string, unknown> = {
    from_account_id: input.fromAccountId,
    to_account_id: input.toAccountId,
    transfer_type: input.transferType,
    currency,
    amount_cents: amountCents,
  };
  if (input.transferredOn?.trim()) payload.transferred_on = input.transferredOn.trim();
  if (input.note?.trim()) payload.note = input.note.trim();
  if (currency !== input.baseCurrency) {
    payload.base_amount_cents = parseYuanToCents(input.baseAmountYuan ?? "", {
      allowNegative: false,
      allowZero: false,
    });
  }
  return payload;
}

export interface QuickRefundInput {
  readonly orderItemId?: string;
  readonly counterparty?: string;
  readonly amountYuan: string;
  readonly currency: string;
  readonly baseCurrency: string;
  readonly baseAmountYuan?: string;
  readonly destinationAccountId?: string;
  readonly channelAccountId?: string;
  readonly refundedOn?: string;
  readonly note?: string;
}

export function buildQuickRefundPayload(input: QuickRefundInput): Record<string, unknown> {
  const amountCents = parseYuanToCents(input.amountYuan, { allowNegative: false, allowZero: false });
  const currency = input.currency.trim().toUpperCase();
  if (!/^[A-Z]{3}$/.test(currency)) throw new Error("币种需为三个大写字母，例如 CNY。");

  const payload: Record<string, unknown> = {
    amount_cents: amountCents,
    currency,
  };
  if (input.orderItemId?.trim()) {
    payload.order_item_id = input.orderItemId.trim();
  } else if (input.counterparty?.trim()) {
    payload.counterparty_name = input.counterparty.trim();
  }
  if (input.destinationAccountId?.trim()) payload.destination_account_id = input.destinationAccountId.trim();
  if (input.channelAccountId?.trim()) payload.channel_account_id = input.channelAccountId.trim();
  if (input.refundedOn?.trim()) payload.refunded_on = input.refundedOn.trim();
  if (input.note?.trim()) payload.note = input.note.trim();
  if (currency !== input.baseCurrency) {
    payload.base_amount_cents = parseYuanToCents(input.baseAmountYuan ?? "", {
      allowNegative: false,
      allowZero: false,
    });
  }
  return payload;
}

export function formatBankCardTitle(a: {
  funding_subtype: "credit_card" | "debit_card";
  name?: string;
  currency: string;
  is_archived?: boolean;
}): string {
  const kind = a.funding_subtype === "credit_card" ? "信用卡" : "储蓄卡";
  const label = a.name?.trim() || "未命名银行卡";
  return `${kind} · ${label}（${a.currency}）${a.is_archived ? " · 已归档" : ""}`;
}

export function formatMonthlyTotals(r: {
  base_currency: string;
  total_net_expense_base_cents: number;
  total_income_base_cents: number;
}): string {
  return `净支出 ${formatMoney(r.total_net_expense_base_cents, r.base_currency)} · 收入 ${formatMoney(r.total_income_base_cents, r.base_currency)}`;
}

export interface RowBadgeInput {
  reconcile_status: "reconciled" | "needs_review";
  accounting_type: "daily_expense" | "asset_purchase" | "consumable_purchase" | "reimbursable_advance";
  is_estimated: boolean;
  refunds: readonly unknown[];
  detail_status?: "detailed" | "summary_only" | undefined;
  promo_unsplit?: boolean | undefined;
  payment: { order_count: number };
}

const ACCOUNTING_SHORT_LABEL = {
  daily_expense: "日常消费",
  consumable_purchase: "消耗品",
  reimbursable_advance: "可报销垫付",
  asset_purchase: "固定资产",
} as const;

export function selectHighSignalRowBadges(item: RowBadgeInput): Array<{ text: string; className: string }> {
  const out: Array<{ text: string; className: string }> = [];
  if (item.reconcile_status === "needs_review") {
    out.push({ text: "待核对", className: "badge badge-warn" });
  }
  if (item.accounting_type !== "daily_expense") {
    out.push({
      text: ACCOUNTING_SHORT_LABEL[item.accounting_type],
      className: item.accounting_type === "asset_purchase" ? "badge badge-asset" : "badge badge-info",
    });
  }
  if (item.refunds.length > 0) {
    out.push({ text: `已退 ${item.refunds.length} 笔`, className: "badge badge-info" });
  } else if (item.is_estimated) {
    out.push({ text: "估算", className: "badge badge-warn" });
  } else if (item.detail_status === "summary_only") {
    out.push({ text: "占位摘要", className: "badge badge-warn" });
  } else if (item.promo_unsplit) {
    out.push({ text: "优惠未拆", className: "badge badge-warn" });
  } else if (item.payment.order_count > 1) {
    out.push({ text: "合并支付", className: "badge badge-info" });
  }
  return out.slice(0, 3);
}

export interface SavedImportMappingProfile {
  readonly space_id: string;
  readonly source_platform: string;
  readonly source_account_id: string;
  readonly mapping: Record<string, unknown>;
  readonly updated_at: string;
}

export interface PersistedWalletMapping {
  readonly kind: "wallet";
  readonly channel_account_id?: string;
  readonly accounts?: Record<string, string>;
  readonly beneficiaries?: Record<string, string>;
}

export function pickLatestProfile(
  profiles: readonly SavedImportMappingProfile[],
  platform: string,
): SavedImportMappingProfile | undefined {
  return [...profiles]
    .filter((p) => p.source_platform === platform)
    .sort((a, b) => (a.updated_at < b.updated_at ? 1 : a.updated_at > b.updated_at ? -1 : 0))[0];
}

export function extractWalletSavedMapping(profile: SavedImportMappingProfile): PersistedWalletMapping {
  const m = normalizeWalletAccounts(profile.mapping);
  const accounts =
    m.accounts && typeof m.accounts === "object" && !Array.isArray(m.accounts)
      ? (m.accounts as Record<string, string>)
      : undefined;
  const beneficiaries =
    m.beneficiaries && typeof m.beneficiaries === "object" && !Array.isArray(m.beneficiaries)
      ? (m.beneficiaries as Record<string, string>)
      : undefined;
  const channel = typeof m.channel_account_id === "string" ? m.channel_account_id : undefined;
  return {
    kind: "wallet",
    ...(channel ? { channel_account_id: channel } : {}),
    ...(accounts ? { accounts } : {}),
    ...(beneficiaries ? { beneficiaries } : {}),
  };
}

export function parseDecimalRatio(raw: string): { readonly num: number; readonly den: number } {
  const trimmed = raw.trim();
  const match = /^(\d+)(?:\.(\d{1,6}))?$/.exec(trimmed);
  if (!match) {
    throw new Error("请输入有效的正数汇率（最多 6 位小数，例如 7.25）。");
  }
  const frac = match[2] ?? "";
  const denBig = 10n ** BigInt(frac.length);
  const numBig = BigInt(match[1]! + frac);
  const maxSafe = BigInt(Number.MAX_SAFE_INTEGER);
  if (numBig <= 0n || numBig > maxSafe || denBig > maxSafe) {
    throw new Error("汇率必须大于 0 且在允许范围内。");
  }
  const gcd = (a: bigint, b: bigint): bigint => (b === 0n ? a : gcd(b, a % b));
  const d = gcd(numBig, denBig);
  return { num: Number(numBig / d), den: Number(denBig / d) };
}

export function resolveAccountCurrency(
  accounts: readonly { readonly id: string; readonly currency: string }[],
  accountId: string | undefined,
  fallbackCurrency: string,
): string {
  if (!accountId) return fallbackCurrency;
  return accounts.find((a) => a.id === accountId)?.currency ?? fallbackCurrency;
}

export function filterWalletFundingAccounts<
  T extends { readonly account_kind: string; readonly is_archived: boolean; readonly currency: string },
>(accounts: readonly T[]): T[] {
  return accounts.filter((a) => !a.is_archived && a.account_kind === "funding_account" && a.currency === "CNY");
}

export function computeRefundableOrderCents(item: {
  readonly allocated_order_cents?: number;
  readonly refunded_order_cents?: number;
  readonly allocated_base_cents: number;
  readonly refunded_principal_base_cents: number;
}): number {
  if (item.allocated_order_cents !== undefined) {
    return Math.max(0, item.allocated_order_cents - (item.refunded_order_cents ?? 0));
  }
  return Math.max(0, item.allocated_base_cents - item.refunded_principal_base_cents);
}

export interface WalletMappingFormSnapshot {
  readonly source_account_id: string;
  readonly channel_account_id: string;
  readonly accounts: Record<string, string>;
  readonly beneficiaries: Record<string, string>;
  readonly matchedCount: number;
}

export function resolveWalletProfileSelection(params: {
  readonly profile: SavedImportMappingProfile | undefined;
  readonly methodKeys: readonly string[];
  readonly beneficiaryKeys: readonly string[];
  readonly activeFundingIds: ReadonlySet<string>;
  readonly activeChannelIds: ReadonlySet<string>;
  readonly activeBeneficiaryIds: ReadonlySet<string>;
}): WalletMappingFormSnapshot {
  const accounts: Record<string, string> = {};
  for (const key of params.methodKeys) accounts[key] = "";
  const beneficiaries: Record<string, string> = {};
  for (const key of params.beneficiaryKeys) beneficiaries[key] = "";

  if (!params.profile) {
    return {
      source_account_id: "",
      channel_account_id: "",
      accounts,
      beneficiaries,
      matchedCount: 0,
    };
  }
  const saved = extractWalletSavedMapping(params.profile);
  let matchedCount = 0;
  let channelId = "";
  if (saved.channel_account_id && params.activeChannelIds.has(saved.channel_account_id)) {
    channelId = saved.channel_account_id;
    matchedCount += 1;
  }
  if (saved.accounts) {
    for (const key of params.methodKeys) {
      const acctId = saved.accounts[key];
      if (acctId && params.activeFundingIds.has(acctId)) {
        accounts[key] = acctId;
        matchedCount += 1;
      }
    }
  }
  if (saved.beneficiaries) {
    for (const key of params.beneficiaryKeys) {
      const benId = saved.beneficiaries[key];
      if (benId && params.activeBeneficiaryIds.has(benId)) {
        beneficiaries[key] = benId;
        matchedCount += 1;
      }
    }
  }
  return {
    source_account_id: params.profile.source_account_id,
    channel_account_id: channelId,
    accounts,
    beneficiaries,
    matchedCount,
  };
}

function asStringMap(value: unknown): Record<string, string> {
  if (!value || typeof value !== "object" || Array.isArray(value)) return {};
  const out: Record<string, string> = {};
  for (const [k, v] of Object.entries(value as Record<string, unknown>)) {
    if (typeof v === "string" && v) out[k] = v;
  }
  return out;
}

function asPlainRecord(value: unknown): Record<string, unknown> {
  if (!value || typeof value !== "object" || Array.isArray(value)) return {};
  return { ...(value as Record<string, unknown>) };
}

export interface MergePresentKeys {
  readonly channelPresent?: boolean;
  readonly accounts?: readonly string[];
  readonly beneficiaries?: readonly string[];
  readonly columns?: readonly string[];
  readonly events?: readonly string[];
}

export function resolveBankFormFx(params: {
  readonly currency: string;
  readonly baseCurrency: string;
  readonly hasBaseAmountColumn: boolean;
  readonly fxRateText: string;
}): { readonly fx_rate_num: number; readonly fx_rate_den: number } | undefined {
  const cur = params.currency.trim().toUpperCase();
  const baseCur = params.baseCurrency.trim().toUpperCase();
  if (cur === baseCur) return undefined;
  const trimmedRate = params.fxRateText.trim();
  if (trimmedRate) {
    const ratio = parseDecimalRatio(trimmedRate);
    return { fx_rate_num: ratio.num, fx_rate_den: ratio.den };
  }
  if (!params.hasBaseAmountColumn) {
    throw new Error(
      `外币账单（${cur}）与空间本位币（${baseCur}）不同，请选择「本位币实结列」或填写结算汇率。`,
    );
  }
  return undefined;
}

export function mergePersistedMapping(
  existing: Record<string, unknown> | undefined,
  incoming: Record<string, unknown>,
  presentKeys?: MergePresentKeys,
): Record<string, unknown> {
  if (!existing) return incoming.kind === "wallet" ? normalizeWalletAccounts({ ...incoming }) : { ...incoming };
  const kind = incoming.kind ?? existing.kind;
  if (kind === "wallet") {
    const prevAccounts = asStringMap(normalizeWalletAccounts(existing).accounts);
    const nextAccounts = asStringMap(normalizeWalletAccounts(incoming).accounts);
    const prevBeneficiaries = asStringMap(existing.beneficiaries);
    const nextBeneficiaries = asStringMap(incoming.beneficiaries);
    const prevChannel = typeof existing.channel_account_id === "string" && existing.channel_account_id
      ? existing.channel_account_id
      : undefined;
    const nextChannel = typeof incoming.channel_account_id === "string" && incoming.channel_account_id
      ? incoming.channel_account_id
      : undefined;
    const mergedChannel = presentKeys?.channelPresent ? nextChannel : (nextChannel ?? prevChannel);
    const mergedAccounts: Record<string, string> = { ...prevAccounts };
    for (const key of presentKeys?.accounts ?? []) {
      delete mergedAccounts[key];
    }
    Object.assign(mergedAccounts, nextAccounts);
    const mergedBeneficiaries: Record<string, string> = { ...prevBeneficiaries };
    for (const key of presentKeys?.beneficiaries ?? []) {
      delete mergedBeneficiaries[key];
    }
    Object.assign(mergedBeneficiaries, nextBeneficiaries);
    return {
      kind: "wallet",
      ...(mergedChannel ? { channel_account_id: mergedChannel } : {}),
      ...(Object.keys(mergedAccounts).length > 0 ? { accounts: mergedAccounts } : {}),
      ...(Object.keys(mergedBeneficiaries).length > 0 ? { beneficiaries: mergedBeneficiaries } : {}),
    };
  }
  if (kind === "bank") {
    const mergedColumns = { ...asStringMap(existing.columns) };
    for (const key of presentKeys?.columns ?? []) {
      delete mergedColumns[key];
    }
    Object.assign(mergedColumns, asStringMap(incoming.columns));
    const mergedAccounts = { ...asPlainRecord(existing.accounts) };
    for (const key of presentKeys?.accounts ?? []) {
      delete mergedAccounts[key];
    }
    Object.assign(mergedAccounts, asPlainRecord(incoming.accounts));
    const mergedEvents = { ...asStringMap(existing.events) };
    for (const key of presentKeys?.events ?? []) {
      delete mergedEvents[key];
    }
    Object.assign(mergedEvents, asStringMap(incoming.events));
    return {
      ...existing,
      ...incoming,
      kind: "bank",
      columns: mergedColumns,
      accounts: mergedAccounts,
      events: mergedEvents,
    };
  }
  return { ...existing, ...incoming };
}

export interface SaveMergedMappingResult {
  readonly saved: boolean;
  readonly profilesLoaded: boolean;
  readonly profiles: SavedImportMappingProfile[];
  readonly savedProfile?: SavedImportMappingProfile;
  readonly warning?: string;
}

export async function saveMergedImportMapping(params: {
  readonly profilesLoaded: boolean;
  readonly cachedProfiles: readonly SavedImportMappingProfile[];
  readonly profile: {
    readonly source_platform: string;
    readonly source_account_id: string;
    readonly mapping: Record<string, unknown>;
    readonly presentKeys?: MergePresentKeys;
  };
  readonly loadProfiles: () => Promise<readonly SavedImportMappingProfile[]>;
  readonly putProfile: (body: {
    source_platform: string;
    source_account_id: string;
    mapping: Record<string, unknown>;
  }) => Promise<SavedImportMappingProfile>;
}): Promise<SaveMergedMappingResult> {
  let loaded = params.profilesLoaded;
  let currentProfiles = [...params.cachedProfiles];
  if (!loaded) {
    try {
      currentProfiles = [...(await params.loadProfiles())];
      loaded = true;
    } catch {
      return {
        saved: false,
        profilesLoaded: false,
        profiles: currentProfiles,
        warning: "未能读取远端历史映射，为避免覆盖原有配置已跳过本次映射保存，请稍后重试。",
      };
    }
  }
  const existing = currentProfiles.find(
    (p) =>
      p.source_platform === params.profile.source_platform &&
      p.source_account_id === params.profile.source_account_id,
  );
  const mergedMapping = mergePersistedMapping(existing?.mapping, params.profile.mapping, params.profile.presentKeys);
  const savedProfile = await params.putProfile({
    source_platform: params.profile.source_platform,
    source_account_id: params.profile.source_account_id,
    mapping: mergedMapping,
  });
  const nextProfiles = [
    savedProfile,
    ...currentProfiles.filter(
      (p) =>
        !(
          p.source_platform === savedProfile.source_platform &&
          p.source_account_id === savedProfile.source_account_id
        ),
    ),
  ];
  return {
    saved: true,
    profilesLoaded: true,
    profiles: nextProfiles,
    savedProfile,
  };
}

export async function loadReimbursements<T>(
  fetchPage: (offset: number) => Promise<{ reimbursements: T[]; has_more: boolean }>,
  current = () => true,
) {
  const rows: T[] = [];
  while (current()) {
    const page = await fetchPage(rows.length);
    rows.push(...page.reimbursements);
    if (!page.has_more) break;
    if (!page.reimbursements.length) throw new Error("报销单分页异常，请重新加载。");
  }
  return rows;
}

export interface ShortcutTargetLike {
  readonly tagName?: string;
  readonly isContentEditable?: boolean;
  closest?(selector: string): unknown;
}

export interface ShortcutEventLike {
  readonly defaultPrevented?: boolean;
  readonly isComposing?: boolean;
  readonly metaKey?: boolean;
  readonly ctrlKey?: boolean;
  readonly altKey?: boolean;
  readonly target?: ShortcutTargetLike | null;
}

const EDITABLE_TAGS = new Set(["INPUT", "TEXTAREA", "SELECT"]);

function isEditableElement(el: ShortcutTargetLike | null | undefined): boolean {
  if (!el) return false;
  if (el.tagName && EDITABLE_TAGS.has(el.tagName.toUpperCase())) return true;
  if (el.isContentEditable) return true;
  if (typeof el.closest === "function") {
    return Boolean(el.closest("input, textarea, select, [contenteditable='true'], [contenteditable='']"));
  }
  return false;
}

export function shouldIgnoreShortcut(
  event: ShortcutEventLike,
  activeElement?: ShortcutTargetLike | null,
  hasOpenDialog = false,
): boolean {
  if (event.defaultPrevented || event.isComposing || event.metaKey || event.ctrlKey || event.altKey) {
    return true;
  }
  if (hasOpenDialog) return true;
  return isEditableElement(event.target) || isEditableElement(activeElement);
}

export type ThemeMode = "system" | "light" | "dark";

export const THEME_STORAGE_KEY = "ds_theme_mode";

const VALID_THEME_MODES = new Set<ThemeMode>(["system", "light", "dark"]);

export interface ThemeStorageLike {
  getItem(key: string): string | null;
  setItem(key: string, value: string): void;
}

export interface ThemeRootLike {
  readonly dataset: Record<string, string | undefined>;
}

export function parseThemeMode(raw: unknown): ThemeMode {
  return typeof raw === "string" && VALID_THEME_MODES.has(raw as ThemeMode) ? (raw as ThemeMode) : "system";
}

export function readThemeMode(storage: Pick<ThemeStorageLike, "getItem"> | null | undefined): ThemeMode {
  try {
    return parseThemeMode(storage?.getItem(THEME_STORAGE_KEY));
  } catch {
    return "system";
  }
}

export function applyThemeMode(mode: ThemeMode, root: ThemeRootLike | null | undefined): void {
  if (!root) return;
  if (mode === "light" || mode === "dark") {
    root.dataset.theme = mode;
  } else {
    delete root.dataset.theme;
  }
}

export function persistThemeMode(
  mode: ThemeMode,
  opts: {
    root?: ThemeRootLike | null;
    storage?: Pick<ThemeStorageLike, "setItem"> | null;
  },
): ThemeMode {
  const normalized = parseThemeMode(mode);
  try {
    opts.storage?.setItem(THEME_STORAGE_KEY, normalized);
  } catch {
    // Ignore storage quota or private-mode errors.
  }
  applyThemeMode(normalized, opts.root);
  return normalized;
}
