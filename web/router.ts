export type ActiveTab = "overview" | "imports" | "review" | "monthly" | "reimbursements" | "assets" | "consumables" | "settings";
export type SettingsSection = "accounts" | "categories" | "security";
export type ReviewSection =
  | "all"
  | "items"
  | "frozen"
  | "payments"
  | "reimbursements"
  | "refunds"
  | "incomes"
  | "source_conflicts";

export interface OverviewQueryRoute {
  readonly preset?: "this_month" | "last_month" | "all" | "custom";
  readonly from?: string;
  readonly to?: string;
  readonly view?: "expenses" | "incomes" | "orphan_refunds";
  readonly q?: string;
  readonly review?: "needs_review" | "reconciled";
  readonly category?: string;
  readonly funding?: string;
  readonly channel?: string;
  readonly role?: string;
  readonly beneficiary?: string;
  readonly detail?: string;
  readonly accounting?: string;
  readonly payer?: string;
  readonly basis?: "submitted_and_reimbursed" | "reimbursed_only";
  readonly exclude_review?: boolean;
}

export interface AppRoute {
  readonly tab: ActiveTab;
  readonly spaceId: string | null;
  readonly month: string;
  readonly settingsSection: SettingsSection;
  readonly reviewSection: ReviewSection;
  readonly batchId: string;
  readonly reimbStatus: string;
  readonly overview: OverviewQueryRoute;
}

const VALID_TABS = new Set<ActiveTab>(["overview", "imports", "review", "monthly", "reimbursements", "assets", "consumables", "settings"]);
const VALID_SETTINGS_SECTIONS = new Set<SettingsSection>(["accounts", "categories", "security"]);
const VALID_REVIEW_SECTIONS = new Set<ReviewSection>([
  "all",
  "items",
  "frozen",
  "payments",
  "reimbursements",
  "refunds",
  "incomes",
  "source_conflicts",
]);
const VALID_PRESETS = new Set(["this_month", "last_month", "all", "custom"] as const);
const VALID_VIEWS = new Set(["expenses", "incomes", "orphan_refunds"] as const);
const VALID_REVIEW_STATUS = new Set(["needs_review", "reconciled"] as const);
const VALID_BASIS = new Set(["submitted_and_reimbursed", "reimbursed_only"] as const);
const MONTH_RE = /^[1-9]\d{3}-(0[1-9]|1[0-2])$/;
const DATE_RE = /^\d{4}-\d{2}-\d{2}$/;

function cleanId(raw: string | null): string | null {
  const value = raw?.trim() ?? "";
  return /^[\w-]{1,128}$/.test(value) ? value : null;
}

function cleanMonth(raw: string | null): string {
  const value = raw?.trim() ?? "";
  return MONTH_RE.test(value) ? value : "";
}

function cleanDate(raw: string | null): string | undefined {
  const value = raw?.trim() ?? "";
  return DATE_RE.test(value) ? value : undefined;
}

export function parseRoute(pathname: string, search = ""): AppRoute {
  const segments = pathname.split("/").filter(Boolean);
  const first = segments[0] ?? "";
  const tab: ActiveTab = VALID_TABS.has(first as ActiveTab) ? (first as ActiveTab) : "overview";
  const params = new URLSearchParams(search);

  const spaceId = cleanId(params.get("space"));
  const month = cleanMonth(params.get("month"));

  const pathSub = tab === "settings" ? segments[1] : undefined;
  const rawSection = params.get("section") ?? pathSub ?? "";
  const settingsSection: SettingsSection = VALID_SETTINGS_SECTIONS.has(rawSection as SettingsSection)
    ? (rawSection as SettingsSection)
    : "accounts";

  const rawReviewSection = params.get("section") ?? "";
  const reviewSection: ReviewSection =
    tab === "review" && VALID_REVIEW_SECTIONS.has(rawReviewSection as ReviewSection)
      ? (rawReviewSection as ReviewSection)
      : "all";

  const batchId = tab === "imports" ? (cleanId(params.get("batch")) ?? "") : "";
  const rawReimbStatus = tab === "reimbursements" ? (params.get("status")?.trim() ?? "") : "";
  const reimbStatus = ["draft", "submitted", "paid", "cancelled", "over", "excess_flagged"].includes(rawReimbStatus)
    ? rawReimbStatus
    : "";

  const presetRaw = params.get("preset") ?? "";
  const viewRaw = params.get("view") ?? "";
  const reviewRaw = params.get("review") ?? "";
  const basisRaw = params.get("basis") ?? "";
  const qRaw = params.get("q")?.trim() ?? "";
  const from = cleanDate(params.get("from"));
  const to = cleanDate(params.get("to"));
  const category = cleanId(params.get("category")) ?? undefined;
  const funding = cleanId(params.get("funding")) ?? undefined;
  const channel = cleanId(params.get("channel")) ?? undefined;
  const role = params.get("role")?.trim() || undefined;
  const beneficiary = cleanId(params.get("beneficiary")) ?? undefined;
  const detail = params.get("detail")?.trim() || undefined;
  const accounting = params.get("accounting")?.trim() || undefined;
  const payer = cleanId(params.get("payer")) ?? undefined;
  const excludeReview = params.get("exclude_review") === "1" || params.get("exclude_review") === "true";

  const preset: "this_month" | "last_month" | "all" | "custom" | undefined = VALID_PRESETS.has(
    presetRaw as "this_month",
  )
    ? (presetRaw as "this_month" | "last_month" | "all" | "custom")
    : undefined;
  const view: "expenses" | "incomes" | "orphan_refunds" | undefined = VALID_VIEWS.has(viewRaw as "expenses")
    ? (viewRaw as "expenses" | "incomes" | "orphan_refunds")
    : undefined;
  const review: "needs_review" | "reconciled" | undefined = VALID_REVIEW_STATUS.has(reviewRaw as "needs_review")
    ? (reviewRaw as "needs_review" | "reconciled")
    : undefined;
  const basis: "submitted_and_reimbursed" | "reimbursed_only" | undefined = VALID_BASIS.has(
    basisRaw as "reimbursed_only",
  )
    ? (basisRaw as "submitted_and_reimbursed" | "reimbursed_only")
    : undefined;

  const overview: OverviewQueryRoute = {
    ...(preset ? { preset } : {}),
    ...(from ? { from } : {}),
    ...(to ? { to } : {}),
    ...(view ? { view } : {}),
    ...(qRaw ? { q: qRaw.slice(0, 200) } : {}),
    ...(review ? { review } : {}),
    ...(category ? { category } : {}),
    ...(funding ? { funding } : {}),
    ...(channel ? { channel } : {}),
    ...(role ? { role } : {}),
    ...(beneficiary ? { beneficiary } : {}),
    ...(detail ? { detail } : {}),
    ...(accounting ? { accounting } : {}),
    ...(payer ? { payer } : {}),
    ...(basis ? { basis } : {}),
    ...(excludeReview ? { exclude_review: true } : {}),
  };

  return {
    tab,
    spaceId,
    month,
    settingsSection,
    reviewSection,
    batchId,
    reimbStatus,
    overview,
  };
}

export function formatRouteUrl(route: AppRoute): string {
  const path = route.tab === "overview" ? "/" : `/${route.tab}`;
  const params = new URLSearchParams();
  if (route.spaceId) params.set("space", route.spaceId);

  if (route.tab === "overview") {
    const o = route.overview;
    if (o.preset && o.preset !== "this_month") params.set("preset", o.preset);
    if (o.preset === "custom") {
      if (o.from) params.set("from", o.from);
      if (o.to) params.set("to", o.to);
    }
    if (o.view && o.view !== "expenses") params.set("view", o.view);
    if (o.q) params.set("q", o.q);
    if (o.review) params.set("review", o.review);
    if (o.category) params.set("category", o.category);
    if (o.funding) params.set("funding", o.funding);
    if (o.channel) params.set("channel", o.channel);
    if (o.role) params.set("role", o.role);
    if (o.beneficiary) params.set("beneficiary", o.beneficiary);
    if (o.detail) params.set("detail", o.detail);
    if (o.accounting) params.set("accounting", o.accounting);
    if (o.payer) params.set("payer", o.payer);
    if (o.basis && o.basis !== "submitted_and_reimbursed") params.set("basis", o.basis);
    if (o.exclude_review) params.set("exclude_review", "1");
  } else if (route.tab === "monthly") {
    if (MONTH_RE.test(route.month)) params.set("month", route.month);
  } else if (route.tab === "review") {
    if (MONTH_RE.test(route.month)) params.set("month", route.month);
    if (route.reviewSection !== "all") params.set("section", route.reviewSection);
  } else if (route.tab === "imports") {
    if (route.batchId) params.set("batch", route.batchId);
  } else if (route.tab === "reimbursements") {
    if (route.reimbStatus) params.set("status", route.reimbStatus);
  } else if (route.tab === "settings") {
    if (route.settingsSection !== "accounts") params.set("section", route.settingsSection);
  }

  const qs = params.toString();
  return qs ? `${path}?${qs}` : path;
}
