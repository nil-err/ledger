import { AuthError } from "../auth/identity";
import { assertSpaceWrite } from "../auth/spaces";
import {
  formatDateInTimeZone,
  isValidCalendarDate,
  type CalendarDate,
  type UtcTimestamp,
} from "../platform/clock";
import { sqliteErrorMessage, type LedgerDb } from "../platform/sqlite";
import { assertNoActiveReimbursementAttachmentsInTx } from "./attachments";
import { assertKeys, optionalText, readText } from "./bill-model";
import { resolveActiveSpace, type ActiveSpace, type ActorContext } from "./dictionaries";
import { executeIdempotentCommand, parseIdempotencyKey } from "./idempotency";
import { readMinorUnits, safeMinorUnits } from "./purchase-amounts";

export const REIMBURSEMENT_STATUSES = [
  "draft",
  "submitted",
  "paid",
  "cancelled",
] as const;
export type ReimbursementStatus = (typeof REIMBURSEMENT_STATUSES)[number];

export type ReimbursementBasis = "submitted_and_reimbursed" | "reimbursed_only";

export const REIMBURSEMENT_ACTIONS = [
  "list",
  "get",
  "create",
  "update",
  "delete",
  "cancel",
  "submit",
  "return_to_draft",
  "record_payout",
  "record_cash_return",
] as const;
export type ReimbursementAction = (typeof REIMBURSEMENT_ACTIONS)[number];

const MAX_ITEMS_PER_REIMBURSEMENT = 50;

export const manageReimbursementInputSchema = {
  type: "object",
  properties: {
    action: { type: "string", enum: [...REIMBURSEMENT_ACTIONS] },
    space_id: { type: "string" },
    reimbursement_id: { type: "string" },
    title: { type: "string" },
    claimant_user_id: { type: "string" },
    note: { type: ["string", "null"] },
    items: { type: "array", items: { type: "object" } },
    expected_version: { type: "integer" },
    idempotency_key: { type: "string" },
    order_item_id: { type: "string" },
    payout_base_cents: { type: "integer" },
    payouts: { type: "array", items: { type: "object" } },
    reimbursed_account_id: { type: ["string", "null"] },
    paid_on: { type: "string" },
    amount_base_cents: { type: "integer" },
    return_account_id: { type: ["string", "null"] },
    returned_on: { type: "string" },
    status: { type: "string", enum: [...REIMBURSEMENT_STATUSES] },
    claim_excess_flagged: { type: "boolean" },
    limit: { type: "integer" },
    offset: { type: "integer" },
  },
  required: ["action"],
  additionalProperties: false,
} as const;

export interface ReimbursementItemDetail {
  readonly id: string;
  readonly reimbursement_id: string;
  readonly order_item_id: string;
  readonly order_item_title: string;
  readonly merchant_name: string;
  readonly paid_on: CalendarDate;
  readonly allocated_base_cents: number;
  readonly refunded_principal_base_cents: number;
  readonly post_refund_base_cents: number;
  readonly claimed_base_cents: number;
  readonly reimbursed_base_cents: number;
  readonly returned_base_cents: number;
  readonly unpaid_base_cents: number;
  readonly over_reimbursed_base_cents: number;
  readonly created_at: UtcTimestamp;
  readonly updated_at: UtcTimestamp;
}

export interface ReimbursementPayoutDetail {
  readonly id: string;
  readonly reimbursement_id: string;
  readonly order_item_id: string;
  readonly order_item_title: string;
  readonly payout_base_cents: number;
  readonly reimbursed_account_id: string | null;
  readonly reimbursed_account_name: string | null;
  readonly paid_on: CalendarDate;
  readonly note: string | null;
  readonly created_by_user_id: string;
  readonly created_at: UtcTimestamp;
}

export interface ReimbursementCashReturnDetail {
  readonly id: string;
  readonly reimbursement_id: string;
  readonly order_item_id: string;
  readonly order_item_title: string;
  readonly amount_base_cents: number;
  readonly return_account_id: string | null;
  readonly return_account_name: string | null;
  readonly returned_on: CalendarDate;
  readonly note: string | null;
  readonly created_by_user_id: string;
  readonly created_at: UtcTimestamp;
}

export interface ReimbursementRecord {
  readonly id: string;
  readonly space_id: string;
  readonly claimant_user_id: string;
  readonly claimant_display_name: string;
  readonly title: string;
  readonly status: ReimbursementStatus;
  readonly claim_excess_flagged: boolean;
  readonly submitted_at: UtcTimestamp | null;
  readonly paid_at: UtcTimestamp | null;
  readonly cancelled_at: UtcTimestamp | null;
  readonly over_reimbursed_base_cents: number;
  readonly version: number;
  readonly note: string | null;
  readonly created_at: UtcTimestamp;
  readonly updated_at: UtcTimestamp;
  readonly total_claimed_base_cents: number;
  readonly total_reimbursed_base_cents: number;
  readonly total_returned_base_cents: number;
  readonly total_unpaid_base_cents: number;
  readonly items: readonly ReimbursementItemDetail[];
  readonly payouts: readonly ReimbursementPayoutDetail[];
  readonly cash_returns: readonly ReimbursementCashReturnDetail[];
}

export interface ListReimbursementsResult {
  readonly space_id: string;
  readonly base_currency: string;
  readonly timezone: string;
  readonly total_count: number;
  readonly limit: number;
  readonly offset: number;
  readonly has_more: boolean;
  readonly reimbursements: readonly ReimbursementRecord[];
}

export interface AffectedReimbursementSummary {
  readonly id: string;
  readonly status: ReimbursementStatus;
  readonly version: number;
  readonly claim_excess_flagged: boolean;
  readonly over_reimbursed_base_cents: number;
  readonly item_over_reimbursed_base_cents: number;
}

export interface PayoutLineResult {
  readonly id: string;
  readonly reimbursement_id: string;
  readonly order_item_id: string;
  readonly payout_base_cents: number;
  readonly reimbursed_account_id: string | null;
  readonly paid_on: CalendarDate;
  readonly created_at: UtcTimestamp;
}

export interface RecordPayoutResult {
  readonly space_id: string;
  readonly reimbursement: {
    readonly id: string;
    readonly status: ReimbursementStatus;
    readonly version: number;
    readonly claim_excess_flagged: boolean;
    readonly paid_at: UtcTimestamp | null;
    readonly over_reimbursed_base_cents: number;
    readonly total_claimed_base_cents: number;
    readonly total_reimbursed_base_cents: number;
  };
  readonly payouts: readonly PayoutLineResult[];
  readonly idempotent_replay?: boolean;
}

export interface RecordCashReturnResult {
  readonly space_id: string;
  readonly cash_return: {
    readonly id: string;
    readonly reimbursement_id: string;
    readonly order_item_id: string;
    readonly amount_base_cents: number;
    readonly return_account_id: string | null;
    readonly returned_on: CalendarDate;
    readonly created_at: UtcTimestamp;
  };
  readonly reimbursement: {
    readonly id: string;
    readonly status: ReimbursementStatus;
    readonly version: number;
    readonly claim_excess_flagged: boolean;
    readonly over_reimbursed_base_cents: number;
  };
}

/**
 * Computes effective reimbursement deduction for an Order Item under the requested basis.
 */
export function computeEffectiveReimbursementDeduction(params: {
  readonly basis: ReimbursementBasis;
  readonly postRefundBase: bigint;
  readonly submittedUnpaidClaimedBase: bigint;
  readonly totalReimbursedBase: bigint;
  readonly totalReturnedBase: bigint;
}): bigint {
  if (params.postRefundBase <= 0n) return 0n;
  const netReimbursed =
    params.totalReimbursedBase > params.totalReturnedBase
      ? params.totalReimbursedBase - params.totalReturnedBase
      : 0n;
  const raw =
    params.basis === "reimbursed_only"
      ? netReimbursed
      : netReimbursed + params.submittedUnpaidClaimedBase;
  return raw > params.postRefundBase ? params.postRefundBase : raw;
}

interface HeadRow {
  id: string;
  space_id: string;
  claimant_user_id: string;
  claimant_display_name: string;
  title: string;
  status: ReimbursementStatus;
  claim_excess_flagged: number;
  submitted_at: string | null;
  paid_at: string | null;
  cancelled_at: string | null;
  over_reimbursed_base_cents: number;
  version: number;
  note: string | null;
  created_at: string;
  updated_at: string;
}

interface ItemRow {
  id: string;
  reimbursement_id: string;
  order_item_id: string;
  order_item_title: string;
  merchant_name: string;
  paid_on: string;
  allocated_base_cents: number;
  refunded_principal_base_cents: number;
  claimed_base_cents: number;
  reimbursed_base_cents: number;
  returned_base_cents: number;
  over_reimbursed_base_cents: number;
  created_at: string;
  updated_at: string;
}

interface PayoutRow {
  id: string;
  reimbursement_id: string;
  order_item_id: string;
  order_item_title: string;
  payout_base_cents: number;
  reimbursed_account_id: string | null;
  reimbursed_account_name: string | null;
  paid_on: string;
  note: string | null;
  created_by_user_id: string;
  created_at: string;
}

interface CashReturnRow {
  id: string;
  reimbursement_id: string;
  order_item_id: string;
  order_item_title: string;
  amount_base_cents: number;
  return_account_id: string | null;
  return_account_name: string | null;
  returned_on: string;
  note: string | null;
  created_by_user_id: string;
  created_at: string;
}

function parseTitle(value: unknown): string {
  if (typeof value !== "string") throw new AuthError(400, "invalid_reimbursement_title");
  const trimmed = value.trim();
  if (!trimmed || trimmed.length > 200) throw new AuthError(400, "invalid_reimbursement_title");
  return trimmed;
}

function parseExpectedVersion(value: unknown): number | undefined {
  if (value === undefined) return undefined;
  if (typeof value !== "number" || !Number.isSafeInteger(value) || value < 1) {
    throw new AuthError(400, "invalid_expected_version");
  }
  return value;
}

function parseCalendarDate(value: unknown, fallback: CalendarDate): CalendarDate {
  if (value === undefined || value === null) return fallback;
  if (typeof value !== "string" || !isValidCalendarDate(value)) {
    throw new AuthError(400, "invalid_calendar_date");
  }
  return value;
}

function parseDraftItems(
  raw: unknown,
): Array<{ orderItemId: string; claimedBaseCents: number | null }> {
  if (!Array.isArray(raw) || raw.length > MAX_ITEMS_PER_REIMBURSEMENT) {
    throw new AuthError(400, "invalid_reimbursement_items");
  }
  const seen = new Set<string>();
  return raw.map((entry) => {
    if (!entry || typeof entry !== "object" || Array.isArray(entry)) {
      throw new AuthError(400, "invalid_reimbursement_items");
    }
    const obj = entry as Record<string, unknown>;
    assertKeys(obj, ["order_item_id", "claimed_base_cents"]);
    const orderItemId = readText(obj.order_item_id, "order_item_id");
    if (seen.has(orderItemId)) throw new AuthError(400, "duplicate_order_item_id");
    seen.add(orderItemId);
    const claimedBaseCents =
      obj.claimed_base_cents === undefined || obj.claimed_base_cents === null
        ? null
        : safeMinorUnits(readMinorUnits(obj.claimed_base_cents, 1));
    return { orderItemId, claimedBaseCents };
  });
}

function loadOrderItemPostRefundBase(
  db: LedgerDb,
  spaceId: string,
  orderItemId: string,
): { allocatedBase: bigint; refundedPrincipalBase: bigint; postRefundBase: bigint } {
  const row = db.get<{
    allocated_base_cents: number;
    reconcile_status: string;
    order_status: string;
    payment_status: string;
    refunded_principal_base_cents: number;
  }>(
    `SELECT oi.allocated_base_cents, oi.reconcile_status,
            o.reconcile_status AS order_status, p.reconcile_status AS payment_status,
            COALESCE((
              SELECT SUM(r.principal_base_cents) FROM refunds r
              WHERE r.space_id = oi.space_id AND r.order_item_id = oi.id AND r.reconcile_status != 'draft_import'
            ), 0) AS refunded_principal_base_cents
     FROM order_items oi
     JOIN orders o ON o.space_id = oi.space_id AND o.id = oi.order_id
     JOIN payments p ON p.space_id = o.space_id AND p.id = o.payment_id
     WHERE oi.space_id = ? AND oi.id = ?`,
    spaceId,
    orderItemId,
  );
  if (!row) throw new AuthError(404, "order_item_not_found");
  if (
    row.reconcile_status === "draft_import" ||
    row.order_status === "draft_import" ||
    row.payment_status === "draft_import"
  ) {
    throw new AuthError(409, "order_item_not_reimbursable");
  }
  const allocatedBase = BigInt(row.allocated_base_cents);
  const refundedPrincipalBase = BigInt(row.refunded_principal_base_cents);
  const postRefundBase = allocatedBase > refundedPrincipalBase ? allocatedBase - refundedPrincipalBase : 0n;
  return { allocatedBase, refundedPrincipalBase, postRefundBase };
}

function assertBaseCurrencyFundingAccountInTx(
  db: LedgerDb,
  space: ActiveSpace,
  accountId: string,
): void {
  const acct = db.get<{ currency: string }>(
    `SELECT currency FROM accounts
     WHERE space_id = ? AND id = ? AND account_kind = 'funding_account' AND is_archived = 0`,
    space.id,
    accountId,
  );
  if (!acct) throw new AuthError(400, "funding_account_required");
  if (acct.currency !== space.base_currency) {
    throw new AuthError(400, "invalid_currency");
  }
}

function hydrateReimbursements(db: LedgerDb, spaceId: string, heads: readonly HeadRow[]): ReimbursementRecord[] {
  if (heads.length === 0) return [];
  const ids = heads.map((h) => h.id);
  const slots = ids.map(() => "?").join(", ");

  const itemRows = db.all<ItemRow>(
    `SELECT ri.id, ri.reimbursement_id, ri.order_item_id,
            oi.title AS order_item_title, o.merchant_name, p.paid_on,
            oi.allocated_base_cents,
            COALESCE((
              SELECT SUM(rf.principal_base_cents) FROM refunds rf
              WHERE rf.space_id = ri.space_id AND rf.order_item_id = ri.order_item_id AND rf.reconcile_status != 'draft_import'
            ), 0) AS refunded_principal_base_cents,
            ri.claimed_base_cents, ri.reimbursed_base_cents, ri.returned_base_cents,
            ri.over_reimbursed_base_cents, ri.created_at, ri.updated_at
     FROM reimbursement_items ri
     JOIN order_items oi ON oi.space_id = ri.space_id AND oi.id = ri.order_item_id
     JOIN orders o ON o.space_id = oi.space_id AND o.id = oi.order_id
     JOIN payments p ON p.space_id = o.space_id AND p.id = o.payment_id
     WHERE ri.space_id = ? AND ri.reimbursement_id IN (${slots})
     ORDER BY ri.created_at ASC, ri.id ASC`,
    spaceId,
    ...ids,
  );

  const payoutRows = db.all<PayoutRow>(
    `SELECT rp.id, rp.reimbursement_id, rp.order_item_id,
            oi.title AS order_item_title, rp.payout_base_cents,
            rp.reimbursed_account_id, a.name AS reimbursed_account_name,
            rp.paid_on, rp.note, rp.created_by_user_id, rp.created_at
     FROM reimbursement_payouts rp
     JOIN order_items oi ON oi.space_id = rp.space_id AND oi.id = rp.order_item_id
     LEFT JOIN accounts a ON a.space_id = rp.space_id AND a.id = rp.reimbursed_account_id
     WHERE rp.space_id = ? AND rp.reimbursement_id IN (${slots})
     ORDER BY rp.paid_on ASC, rp.created_at ASC, rp.id ASC`,
    spaceId,
    ...ids,
  );

  const returnRows = db.all<CashReturnRow>(
    `SELECT rc.id, rc.reimbursement_id, rc.order_item_id,
            oi.title AS order_item_title, rc.amount_base_cents,
            rc.return_account_id, a.name AS return_account_name,
            rc.returned_on, rc.note, rc.created_by_user_id, rc.created_at
     FROM reimbursement_cash_returns rc
     JOIN order_items oi ON oi.space_id = rc.space_id AND oi.id = rc.order_item_id
     LEFT JOIN accounts a ON a.space_id = rc.space_id AND a.id = rc.return_account_id
     WHERE rc.space_id = ? AND rc.reimbursement_id IN (${slots})
     ORDER BY rc.returned_on ASC, rc.created_at ASC, rc.id ASC`,
    spaceId,
    ...ids,
  );

  const itemsByReimb = new Map<string, ReimbursementItemDetail[]>();
  for (const r of itemRows) {
    const postRefund = Math.max(0, r.allocated_base_cents - r.refunded_principal_base_cents);
    const detail: ReimbursementItemDetail = {
      id: r.id,
      reimbursement_id: r.reimbursement_id,
      order_item_id: r.order_item_id,
      order_item_title: r.order_item_title,
      merchant_name: r.merchant_name,
      paid_on: r.paid_on,
      allocated_base_cents: r.allocated_base_cents,
      refunded_principal_base_cents: r.refunded_principal_base_cents,
      post_refund_base_cents: postRefund,
      claimed_base_cents: r.claimed_base_cents,
      reimbursed_base_cents: r.reimbursed_base_cents,
      returned_base_cents: r.returned_base_cents,
      unpaid_base_cents: Math.max(0, r.claimed_base_cents - r.reimbursed_base_cents),
      over_reimbursed_base_cents: r.over_reimbursed_base_cents,
      created_at: r.created_at,
      updated_at: r.updated_at,
    };
    const list = itemsByReimb.get(r.reimbursement_id) ?? [];
    list.push(detail);
    itemsByReimb.set(r.reimbursement_id, list);
  }

  const payoutsByReimb = new Map<string, ReimbursementPayoutDetail[]>();
  for (const r of payoutRows) {
    const list = payoutsByReimb.get(r.reimbursement_id) ?? [];
    list.push(r);
    payoutsByReimb.set(r.reimbursement_id, list);
  }

  const returnsByReimb = new Map<string, ReimbursementCashReturnDetail[]>();
  for (const r of returnRows) {
    const list = returnsByReimb.get(r.reimbursement_id) ?? [];
    list.push(r);
    returnsByReimb.set(r.reimbursement_id, list);
  }

  return heads.map((h) => {
    const items = itemsByReimb.get(h.id) ?? [];
    const totalClaimed = items.reduce((sum, i) => sum + i.claimed_base_cents, 0);
    const totalReimbursed = items.reduce((sum, i) => sum + i.reimbursed_base_cents, 0);
    const totalReturned = items.reduce((sum, i) => sum + i.returned_base_cents, 0);
    return {
      id: h.id,
      space_id: h.space_id,
      claimant_user_id: h.claimant_user_id,
      claimant_display_name: h.claimant_display_name,
      title: h.title,
      status: h.status,
      claim_excess_flagged: h.claim_excess_flagged === 1,
      submitted_at: h.submitted_at,
      paid_at: h.paid_at,
      cancelled_at: h.cancelled_at,
      over_reimbursed_base_cents: h.over_reimbursed_base_cents,
      version: h.version,
      note: h.note,
      created_at: h.created_at,
      updated_at: h.updated_at,
      total_claimed_base_cents: totalClaimed,
      total_reimbursed_base_cents: totalReimbursed,
      total_returned_base_cents: totalReturned,
      total_unpaid_base_cents: Math.max(0, totalClaimed - totalReimbursed),
      items,
      payouts: payoutsByReimb.get(h.id) ?? [],
      cash_returns: returnsByReimb.get(h.id) ?? [],
    };
  });
}

function loadHead(db: LedgerDb, spaceId: string, reimbursementId: string): HeadRow {
  const row = db.get<HeadRow>(
    `SELECT r.id, r.space_id, r.claimant_user_id, u.display_name AS claimant_display_name,
            r.title, r.status, r.claim_excess_flagged, r.submitted_at, r.paid_at, r.cancelled_at,
            r.over_reimbursed_base_cents, r.version, r.note, r.created_at, r.updated_at
     FROM reimbursements r
     JOIN users u ON u.id = r.claimant_user_id
     WHERE r.space_id = ? AND r.id = ?`,
    spaceId,
    reimbursementId,
  );
  if (!row) throw new AuthError(404, "reimbursement_not_found");
  return row;
}

/**
 * Recomputes a single active reimbursement's over-reimbursement and claim-excess flags
 * inside the caller's active `BEGIN IMMEDIATE` transaction after a refund or allocation change.
 */
export function applyOrderItemReimbursementImpactInTx(
  db: LedgerDb,
  params: {
    readonly spaceId: string;
    readonly orderItemId: string;
    readonly nextPostRefundBase: bigint;
    readonly nowIso: UtcTimestamp;
  },
): AffectedReimbursementSummary[] {
  const linked = db.get<{
    item_id: string;
    reimbursement_id: string;
    claimed_base_cents: number;
    reimbursed_base_cents: number;
    returned_base_cents: number;
    status: ReimbursementStatus;
    version: number;
  }>(
    `SELECT ri.id AS item_id, ri.reimbursement_id, ri.claimed_base_cents,
            ri.reimbursed_base_cents, ri.returned_base_cents,
            r.status, r.version
     FROM reimbursement_items ri
     JOIN reimbursements r ON r.space_id = ri.space_id AND r.id = ri.reimbursement_id
     WHERE ri.space_id = ? AND ri.order_item_id = ? AND ri.is_active = 1 AND r.status != 'cancelled'`,
    params.spaceId,
    params.orderItemId,
  );
  if (!linked) return [];

  const netPaid = BigInt(linked.reimbursed_base_cents) - BigInt(linked.returned_base_cents);
  const itemOver = netPaid > params.nextPostRefundBase ? safeMinorUnits(netPaid - params.nextPostRefundBase) : 0;

  db.run(
    `UPDATE reimbursement_items SET over_reimbursed_base_cents = ?, updated_at = ?
     WHERE space_id = ? AND id = ?`,
    itemOver,
    params.nowIso,
    params.spaceId,
    linked.item_id,
  );

  return [recomputeReimbursementFlagsInTx(db, params.spaceId, linked.reimbursement_id, itemOver, params.nowIso)];
}

function recomputeReimbursementFlagsInTx(
  db: LedgerDb,
  spaceId: string,
  reimbursementId: string,
  changedItemOver: number,
  nowIso: UtcTimestamp,
): AffectedReimbursementSummary {
  const head = db.get<{ status: ReimbursementStatus; version: number }>(
    "SELECT status, version FROM reimbursements WHERE space_id = ? AND id = ?",
    spaceId,
    reimbursementId,
  );
  if (!head) throw new AuthError(404, "reimbursement_not_found");

  const items = db.all<{
    order_item_id: string;
    claimed_base_cents: number;
    over_reimbursed_base_cents: number;
    allocated_base_cents: number;
    refunded_principal_base_cents: number;
  }>(
    `SELECT ri.order_item_id, ri.claimed_base_cents, ri.over_reimbursed_base_cents,
            oi.allocated_base_cents,
            COALESCE((
              SELECT SUM(rf.principal_base_cents) FROM refunds rf
              WHERE rf.space_id = ri.space_id AND rf.order_item_id = ri.order_item_id AND rf.reconcile_status != 'draft_import'
            ), 0) AS refunded_principal_base_cents
     FROM reimbursement_items ri
     JOIN order_items oi ON oi.space_id = ri.space_id AND oi.id = ri.order_item_id
     WHERE ri.space_id = ? AND ri.reimbursement_id = ?`,
    spaceId,
    reimbursementId,
  );

  let totalOver = 0;
  let hasClaimExcess = false;
  for (const item of items) {
    totalOver += item.over_reimbursed_base_cents;
    const postRefund = Math.max(0, item.allocated_base_cents - item.refunded_principal_base_cents);
    if (item.claimed_base_cents > postRefund) hasClaimExcess = true;
  }

  const flagged = head.status === "paid" ? totalOver > 0 : hasClaimExcess || totalOver > 0;
  const nextVersion = head.version + 1;

  db.run(
    `UPDATE reimbursements
     SET over_reimbursed_base_cents = ?, claim_excess_flagged = ?, version = ?, updated_at = ?
     WHERE space_id = ? AND id = ?`,
    totalOver,
    flagged ? 1 : 0,
    nextVersion,
    nowIso,
    spaceId,
    reimbursementId,
  );

  return {
    id: reimbursementId,
    status: head.status,
    version: nextVersion,
    claim_excess_flagged: flagged,
    over_reimbursed_base_cents: totalOver,
    item_over_reimbursed_base_cents: changedItemOver,
  };
}

export function listReimbursements(
  ctx: ActorContext,
  input: Record<string, unknown>,
): ListReimbursementsResult {
  assertKeys(input, ["space_id", "status", "claimant_user_id", "claim_excess_flagged", "limit", "offset"]);
  const space = resolveActiveSpace(ctx.db, ctx.userId, input.space_id);
  const terms = ["r.space_id = ?"];
  const params: (string | number)[] = [space.id];

  if (input.status !== undefined) {
    if (
      typeof input.status !== "string" ||
      !(REIMBURSEMENT_STATUSES as readonly string[]).includes(input.status)
    ) {
      throw new AuthError(400, "invalid_reimbursement_status");
    }
    terms.push("r.status = ?");
    params.push(input.status);
  }
  if (input.claimant_user_id !== undefined) {
    terms.push("r.claimant_user_id = ?");
    params.push(readText(input.claimant_user_id, "claimant_user_id"));
  }
  if (input.claim_excess_flagged !== undefined) {
    if (typeof input.claim_excess_flagged !== "boolean") {
      throw new AuthError(400, "invalid_claim_excess_flagged");
    }
    terms.push("r.claim_excess_flagged = ?");
    params.push(input.claim_excess_flagged ? 1 : 0);
  }

  const limit =
    input.limit === undefined
      ? 50
      : typeof input.limit === "number" && Number.isSafeInteger(input.limit) && input.limit >= 1 && input.limit <= 200
        ? input.limit
        : (() => { throw new AuthError(400, "invalid_limit"); })();
  const offset =
    input.offset === undefined
      ? 0
      : typeof input.offset === "number" && Number.isSafeInteger(input.offset) && input.offset >= 0
        ? input.offset
        : (() => { throw new AuthError(400, "invalid_offset"); })();

  const whereSql = terms.join(" AND ");
  const totalCount =
    ctx.db.value<number>(`SELECT COUNT(*) AS n FROM reimbursements r WHERE ${whereSql}`, "n", ...params) ?? 0;
  const heads = ctx.db.all<HeadRow>(
    `SELECT r.id, r.space_id, r.claimant_user_id, u.display_name AS claimant_display_name,
            r.title, r.status, r.claim_excess_flagged, r.submitted_at, r.paid_at, r.cancelled_at,
            r.over_reimbursed_base_cents, r.version, r.note, r.created_at, r.updated_at
     FROM reimbursements r
     JOIN users u ON u.id = r.claimant_user_id
     WHERE ${whereSql}
     ORDER BY r.created_at DESC, r.id DESC
     LIMIT ? OFFSET ?`,
    ...params,
    limit,
    offset,
  );

  return {
    space_id: space.id,
    base_currency: space.base_currency,
    timezone: space.timezone,
    total_count: totalCount,
    limit,
    offset,
    has_more: offset + heads.length < totalCount,
    reimbursements: hydrateReimbursements(ctx.db, space.id, heads),
  };
}

export function getReimbursement(
  ctx: ActorContext,
  requestedSpaceId: unknown,
  reimbursementId: string,
): { space_id: string; reimbursement: ReimbursementRecord } {
  const space = resolveActiveSpace(ctx.db, ctx.userId, requestedSpaceId);
  const id = readText(reimbursementId, "reimbursement_id");
  const head = loadHead(ctx.db, space.id, id);
  return {
    space_id: space.id,
    reimbursement: hydrateReimbursements(ctx.db, space.id, [head])[0]!,
  };
}

export function createReimbursement(
  ctx: ActorContext,
  input: Record<string, unknown>,
): { space_id: string; reimbursement: ReimbursementRecord } {
  assertKeys(input, ["space_id", "title", "claimant_user_id", "note", "items"]);
  const space = resolveActiveSpace(ctx.db, ctx.userId, input.space_id);
  const title = parseTitle(input.title);
  const claimantUserId = optionalText(input.claimant_user_id, "claimant_user_id") ?? ctx.userId;
  const note = optionalText(input.note, "note", 500);
  const items = input.items === undefined ? [] : parseDraftItems(input.items);

  const id = crypto.randomUUID();
  const nowIso = ctx.clock.nowIso();

  try {
    ctx.db.tx(() => {
      ctx.assertCredential();
      assertSpaceWrite(ctx.db, space.id, ctx.userId);
      const claimant = ctx.db.get(
        "SELECT 1 FROM space_members WHERE space_id = ? AND user_id = ?",
        space.id,
        claimantUserId,
      );
      if (!claimant) throw new AuthError(400, "claimant_membership_required");

      let excessFlagged = false;
      const resolvedItems: Array<{ orderItemId: string; claimedBaseCents: number }> = [];
      for (const item of items) {
        const { postRefundBase } = loadOrderItemPostRefundBase(ctx.db, space.id, item.orderItemId);
        const claimed = item.claimedBaseCents ?? safeMinorUnits(postRefundBase);
        if (claimed < 1) throw new AuthError(409, "reimbursement_claim_exceeds_net");
        if (BigInt(claimed) > postRefundBase) excessFlagged = true;
        resolvedItems.push({ orderItemId: item.orderItemId, claimedBaseCents: claimed });
      }

      ctx.db.run(
        `INSERT INTO reimbursements (
           id, space_id, claimant_user_id, title, status, claim_excess_flagged, note, created_at, updated_at
         ) VALUES (?, ?, ?, ?, 'draft', ?, ?, ?, ?)`,
        id,
        space.id,
        claimantUserId,
        title,
        excessFlagged ? 1 : 0,
        note,
        nowIso,
        nowIso,
      );

      for (const item of resolvedItems) {
        ctx.db.run(
          `INSERT INTO reimbursement_items (
             id, space_id, reimbursement_id, order_item_id, claimed_base_cents, is_active, created_at, updated_at
           ) VALUES (?, ?, ?, ?, ?, 1, ?, ?)`,
          crypto.randomUUID(),
          space.id,
          id,
          item.orderItemId,
          item.claimedBaseCents,
          nowIso,
          nowIso,
        );
      }
    });
  } catch (error) {
    const msg = sqliteErrorMessage(error);
    if (
      msg.includes("uq_reimb_items_active_order_item") ||
      msg.includes("reimbursement_items.space_id, reimbursement_items.order_item_id")
    ) {
      throw new AuthError(409, "order_item_already_claimed");
    }
    throw error;
  }

  return getReimbursement(ctx, space.id, id);
}

export function updateReimbursement(
  ctx: ActorContext,
  reimbursementId: string,
  input: Record<string, unknown>,
): { space_id: string; reimbursement: ReimbursementRecord } {
  assertKeys(input, ["space_id", "reimbursement_id", "title", "claimant_user_id", "note", "items", "expected_version"]);
  const space = resolveActiveSpace(ctx.db, ctx.userId, input.space_id);
  const id = readText(reimbursementId, "reimbursement_id");
  const expectedVersion = parseExpectedVersion(input.expected_version);

  const hasTitle = input.title !== undefined;
  const hasClaimant = input.claimant_user_id !== undefined;
  const hasNote = input.note !== undefined;
  const hasItems = input.items !== undefined;
  if (!hasTitle && !hasClaimant && !hasNote && !hasItems) {
    throw new AuthError(400, "missing_reimbursement_updates");
  }

  const nextTitle = hasTitle ? parseTitle(input.title) : null;
  const nextClaimant = hasClaimant ? readText(input.claimant_user_id, "claimant_user_id") : null;
  const nextNote = hasNote ? optionalText(input.note, "note", 500) : undefined;
  const nextItems = hasItems ? parseDraftItems(input.items) : null;
  const nowIso = ctx.clock.nowIso();

  try {
    ctx.db.tx(() => {
      ctx.assertCredential();
      assertSpaceWrite(ctx.db, space.id, ctx.userId);
      const head = loadHead(ctx.db, space.id, id);
      if (head.status !== "draft") throw new AuthError(409, "reimbursement_not_draft");
      if (expectedVersion !== undefined && head.version !== expectedVersion) {
        throw new AuthError(409, "reimbursement_write_conflict");
      }

      if (nextClaimant !== null) {
        const ok = ctx.db.get(
          "SELECT 1 FROM space_members WHERE space_id = ? AND user_id = ?",
          space.id,
          nextClaimant,
        );
        if (!ok) throw new AuthError(400, "claimant_membership_required");
      }

      let excessFlagged = head.claim_excess_flagged === 1;
      if (nextItems !== null) {
        ctx.db.run(
          "DELETE FROM reimbursement_items WHERE space_id = ? AND reimbursement_id = ?",
          space.id,
          id,
        );
        excessFlagged = false;
        for (const item of nextItems) {
          const { postRefundBase } = loadOrderItemPostRefundBase(ctx.db, space.id, item.orderItemId);
          const claimed = item.claimedBaseCents ?? safeMinorUnits(postRefundBase);
          if (claimed < 1) throw new AuthError(409, "reimbursement_claim_exceeds_net");
          if (BigInt(claimed) > postRefundBase) excessFlagged = true;
          ctx.db.run(
            `INSERT INTO reimbursement_items (
               id, space_id, reimbursement_id, order_item_id, claimed_base_cents, is_active, created_at, updated_at
             ) VALUES (?, ?, ?, ?, ?, 1, ?, ?)`,
            crypto.randomUUID(),
            space.id,
            id,
            item.orderItemId,
            claimed,
            nowIso,
            nowIso,
          );
        }
      }

      ctx.db.run(
        `UPDATE reimbursements
         SET title = ?, claimant_user_id = ?, note = ?, claim_excess_flagged = ?,
             version = version + 1, updated_at = ?
         WHERE space_id = ? AND id = ?`,
        nextTitle ?? head.title,
        nextClaimant ?? head.claimant_user_id,
        nextNote !== undefined ? nextNote : head.note,
        excessFlagged ? 1 : 0,
        nowIso,
        space.id,
        id,
      );
    });
  } catch (error) {
    const msg = sqliteErrorMessage(error);
    if (
      msg.includes("uq_reimb_items_active_order_item") ||
      msg.includes("reimbursement_items.space_id, reimbursement_items.order_item_id")
    ) {
      throw new AuthError(409, "order_item_already_claimed");
    }
    throw error;
  }

  return getReimbursement(ctx, space.id, id);
}

export function deleteReimbursement(
  ctx: ActorContext,
  requestedSpaceId: unknown,
  reimbursementId: string,
  expectedVersionRaw?: unknown,
): { space_id: string; deleted_reimbursement_id: string } {
  const space = resolveActiveSpace(ctx.db, ctx.userId, requestedSpaceId);
  const id = readText(reimbursementId, "reimbursement_id");
  const expectedVersion = parseExpectedVersion(expectedVersionRaw);

  ctx.db.tx(() => {
    ctx.assertCredential();
    assertSpaceWrite(ctx.db, space.id, ctx.userId);
    const head = loadHead(ctx.db, space.id, id);
    if (head.status !== "draft") throw new AuthError(409, "reimbursement_not_draft");
    if (expectedVersion !== undefined && head.version !== expectedVersion) {
      throw new AuthError(409, "reimbursement_write_conflict");
    }
    assertNoActiveReimbursementAttachmentsInTx(ctx.db, space.id, id);
    ctx.db.run("DELETE FROM reimbursement_items WHERE space_id = ? AND reimbursement_id = ?", space.id, id);
    ctx.db.run("DELETE FROM reimbursements WHERE space_id = ? AND id = ?", space.id, id);
  });

  return { space_id: space.id, deleted_reimbursement_id: id };
}

export function cancelReimbursement(
  ctx: ActorContext,
  requestedSpaceId: unknown,
  reimbursementId: string,
  expectedVersionRaw?: unknown,
): { space_id: string; reimbursement: ReimbursementRecord } {
  const space = resolveActiveSpace(ctx.db, ctx.userId, requestedSpaceId);
  const id = readText(reimbursementId, "reimbursement_id");
  const expectedVersion = parseExpectedVersion(expectedVersionRaw);
  const nowIso = ctx.clock.nowIso();

  ctx.db.tx(() => {
    ctx.assertCredential();
    assertSpaceWrite(ctx.db, space.id, ctx.userId);
    const head = loadHead(ctx.db, space.id, id);
    if (head.status !== "draft" && head.status !== "submitted") {
      throw new AuthError(409, "reimbursement_not_cancellable");
    }
    if (expectedVersion !== undefined && head.version !== expectedVersion) {
      throw new AuthError(409, "reimbursement_write_conflict");
    }
    const hasPayouts = ctx.db.get(
      "SELECT 1 FROM reimbursement_payouts WHERE space_id = ? AND reimbursement_id = ? LIMIT 1",
      space.id,
      id,
    );
    if (hasPayouts) throw new AuthError(409, "reimbursement_has_payouts");

    ctx.db.run(
      "UPDATE reimbursement_items SET is_active = 0, updated_at = ? WHERE space_id = ? AND reimbursement_id = ?",
      nowIso,
      space.id,
      id,
    );
    ctx.db.run(
      `UPDATE reimbursements
       SET status = 'cancelled', cancelled_at = ?, claim_excess_flagged = 0,
           over_reimbursed_base_cents = 0, version = version + 1, updated_at = ?
       WHERE space_id = ? AND id = ?`,
      nowIso,
      nowIso,
      space.id,
      id,
    );
  });

  return getReimbursement(ctx, space.id, id);
}

export function submitReimbursement(
  ctx: ActorContext,
  requestedSpaceId: unknown,
  reimbursementId: string,
  expectedVersionRaw?: unknown,
): { space_id: string; reimbursement: ReimbursementRecord } {
  const space = resolveActiveSpace(ctx.db, ctx.userId, requestedSpaceId);
  const id = readText(reimbursementId, "reimbursement_id");
  const expectedVersion = parseExpectedVersion(expectedVersionRaw);
  const nowIso = ctx.clock.nowIso();

  ctx.db.tx(() => {
    ctx.assertCredential();
    assertSpaceWrite(ctx.db, space.id, ctx.userId);
    const head = loadHead(ctx.db, space.id, id);
    if (head.status !== "draft") throw new AuthError(409, "reimbursement_not_draft");
    if (expectedVersion !== undefined && head.version !== expectedVersion) {
      throw new AuthError(409, "reimbursement_write_conflict");
    }
    const items = ctx.db.all<{ order_item_id: string; claimed_base_cents: number }>(
      "SELECT order_item_id, claimed_base_cents FROM reimbursement_items WHERE space_id = ? AND reimbursement_id = ?",
      space.id,
      id,
    );
    if (items.length === 0) throw new AuthError(409, "reimbursement_empty_items");
    for (const item of items) {
      const { postRefundBase } = loadOrderItemPostRefundBase(ctx.db, space.id, item.order_item_id);
      if (BigInt(item.claimed_base_cents) > postRefundBase) {
        throw new AuthError(409, "reimbursement_claim_exceeds_net");
      }
    }

    // Lock claimed Order Items so later combined-payment reallocations cannot silently change their basis.
    for (const item of items) {
      ctx.db.run(
        `UPDATE order_items
         SET allocation_frozen = 1, updated_at = ?
         WHERE space_id = ? AND id = ? AND allocation_frozen = 0`,
        nowIso,
        space.id,
        item.order_item_id,
      );
    }

    ctx.db.run(
      `UPDATE reimbursements
       SET status = 'submitted', submitted_at = ?, claim_excess_flagged = 0,
           version = version + 1, updated_at = ?
       WHERE space_id = ? AND id = ?`,
      nowIso,
      nowIso,
      space.id,
      id,
    );
  });

  return getReimbursement(ctx, space.id, id);
}

export function returnReimbursementToDraft(
  ctx: ActorContext,
  requestedSpaceId: unknown,
  reimbursementId: string,
  expectedVersionRaw?: unknown,
): { space_id: string; reimbursement: ReimbursementRecord } {
  const space = resolveActiveSpace(ctx.db, ctx.userId, requestedSpaceId);
  const id = readText(reimbursementId, "reimbursement_id");
  const expectedVersion = parseExpectedVersion(expectedVersionRaw);
  const nowIso = ctx.clock.nowIso();

  ctx.db.tx(() => {
    ctx.assertCredential();
    assertSpaceWrite(ctx.db, space.id, ctx.userId);
    const head = loadHead(ctx.db, space.id, id);
    if (head.status !== "submitted") throw new AuthError(409, "reimbursement_not_submitted");
    if (expectedVersion !== undefined && head.version !== expectedVersion) {
      throw new AuthError(409, "reimbursement_write_conflict");
    }
    const hasPayouts = ctx.db.get(
      "SELECT 1 FROM reimbursement_payouts WHERE space_id = ? AND reimbursement_id = ? LIMIT 1",
      space.id,
      id,
    );
    if (hasPayouts) throw new AuthError(409, "reimbursement_has_payouts");

    ctx.db.run(
      `UPDATE reimbursements
       SET status = 'draft', submitted_at = NULL, version = version + 1, updated_at = ?
       WHERE space_id = ? AND id = ?`,
      nowIso,
      space.id,
      id,
    );
  });

  return getReimbursement(ctx, space.id, id);
}

export function recordReimbursementPayout(
  ctx: ActorContext,
  input: Record<string, unknown>,
): RecordPayoutResult {
  assertKeys(input, [
    "space_id",
    "reimbursement_id",
    "idempotency_key",
    "order_item_id",
    "payout_base_cents",
    "payouts",
    "reimbursed_account_id",
    "paid_on",
    "note",
    "expected_version",
  ]);
  const space = resolveActiveSpace(ctx.db, ctx.userId, input.space_id);
  const reimbursementId = readText(input.reimbursement_id, "reimbursement_id");
  const idempotencyKey = parseIdempotencyKey(input.idempotency_key);
  const expectedVersion = parseExpectedVersion(input.expected_version);
  const reimbursedAccountId = optionalText(input.reimbursed_account_id, "reimbursed_account_id");
  const note = optionalText(input.note, "note", 500);
  const now = ctx.clock.now();
  const nowIso = now.toISOString();
  const paidOn = parseCalendarDate(input.paid_on, formatDateInTimeZone(now, space.timezone));

  // Build explicit payout requests if supplied; otherwise empty array means "pay all remaining unpaid items".
  let requestedLines: Array<{ orderItemId: string; payoutBaseCents: number }> | null = null;
  if (input.payouts !== undefined) {
    if (input.order_item_id !== undefined || input.payout_base_cents !== undefined) {
      throw new AuthError(400, "invalid_arguments");
    }
    if (!Array.isArray(input.payouts) || input.payouts.length === 0 || input.payouts.length > MAX_ITEMS_PER_REIMBURSEMENT) {
      throw new AuthError(400, "invalid_arguments");
    }
    const seen = new Set<string>();
    requestedLines = input.payouts.map((entry) => {
      if (!entry || typeof entry !== "object" || Array.isArray(entry)) {
        throw new AuthError(400, "invalid_arguments");
      }
      const obj = entry as Record<string, unknown>;
      assertKeys(obj, ["order_item_id", "payout_base_cents"]);
      const orderItemId = readText(obj.order_item_id, "order_item_id");
      if (seen.has(orderItemId)) throw new AuthError(400, "duplicate_order_item_id");
      seen.add(orderItemId);
      const amount = safeMinorUnits(readMinorUnits(obj.payout_base_cents, 1));
      return { orderItemId, payoutBaseCents: amount };
    });
  } else if (input.order_item_id !== undefined) {
    const orderItemId = readText(input.order_item_id, "order_item_id");
    const amount = safeMinorUnits(readMinorUnits(input.payout_base_cents, 1));
    requestedLines = [{ orderItemId, payoutBaseCents: amount }];
  }

  const topLevelFullAmount =
    requestedLines === null && input.payout_base_cents !== undefined
      ? safeMinorUnits(readMinorUnits(input.payout_base_cents, 1))
      : null;

  const canonicalPayload = {
    reimbursement_id: reimbursementId,
    reimbursed_account_id: reimbursedAccountId,
    paid_on: paidOn,
    lines: requestedLines,
    payout_base_cents: topLevelFullAmount,
  };

  const command = executeIdempotentCommand<Omit<RecordPayoutResult, "idempotent_replay">>({
    db: ctx.db,
    clock: ctx.clock,
    spaceId: space.id,
    scope: "record_reimbursement_payout",
    idempotencyKey,
    actorUserId: ctx.userId,
    credentialNamespace: ctx.credentialNamespace,
    canonicalPayload,
    verifyAccess: () => {
      ctx.assertCredential();
      assertSpaceWrite(ctx.db, space.id, ctx.userId);
    },
    run: () => {
      const head = loadHead(ctx.db, space.id, reimbursementId);
      if (head.status !== "submitted") throw new AuthError(409, "reimbursement_not_submitted");
      if (expectedVersion !== undefined && head.version !== expectedVersion) {
        throw new AuthError(409, "reimbursement_write_conflict");
      }
      if (reimbursedAccountId !== null) {
        assertBaseCurrencyFundingAccountInTx(ctx.db, space, reimbursedAccountId);
      }

      const items = ctx.db.all<{
        id: string;
        order_item_id: string;
        claimed_base_cents: number;
        reimbursed_base_cents: number;
        returned_base_cents: number;
      }>(
        `SELECT id, order_item_id, claimed_base_cents, reimbursed_base_cents, returned_base_cents
         FROM reimbursement_items
         WHERE space_id = ? AND reimbursement_id = ?
         ORDER BY created_at ASC, id ASC`,
        space.id,
        reimbursementId,
      );
      if (items.length === 0) throw new AuthError(409, "reimbursement_empty_items");
      const itemMap = new Map(items.map((item) => [item.order_item_id, item]));

      let linesToPay: Array<{ orderItemId: string; payoutBaseCents: number }>;
      if (requestedLines !== null) {
        linesToPay = requestedLines;
      } else {
        const unpaid = items
          .map((i) => ({ orderItemId: i.order_item_id, payoutBaseCents: i.claimed_base_cents - i.reimbursed_base_cents }))
          .filter((i) => i.payoutBaseCents > 0);
        if (unpaid.length === 0) throw new AuthError(409, "payout_exceeds_claimed");
        const totalRemaining = unpaid.reduce((sum, i) => sum + i.payoutBaseCents, 0);
        if (topLevelFullAmount !== null) {
          if (unpaid.length === 1 && topLevelFullAmount <= unpaid[0]!.payoutBaseCents) {
            linesToPay = [{ orderItemId: unpaid[0]!.orderItemId, payoutBaseCents: topLevelFullAmount }];
          } else if (topLevelFullAmount !== totalRemaining) {
            throw new AuthError(400, "invalid_amount");
          } else {
            linesToPay = unpaid;
          }
        } else {
          linesToPay = unpaid;
        }
      }

      const payoutsOut: PayoutLineResult[] = [];
      for (const line of linesToPay) {
        const item = itemMap.get(line.orderItemId);
        if (!item) throw new AuthError(404, "reimbursement_item_not_found");
        const nextReimbursed = item.reimbursed_base_cents + line.payoutBaseCents;
        if (nextReimbursed > item.claimed_base_cents) {
          throw new AuthError(409, "payout_exceeds_claimed");
        }
        const { postRefundBase } = loadOrderItemPostRefundBase(ctx.db, space.id, line.orderItemId);
        const netPaid = BigInt(nextReimbursed) - BigInt(item.returned_base_cents);
        const itemOver = netPaid > postRefundBase ? safeMinorUnits(netPaid - postRefundBase) : 0;

        const payoutId = crypto.randomUUID();
        ctx.db.run(
          `INSERT INTO reimbursement_payouts (
             id, space_id, reimbursement_id, order_item_id, payout_base_cents,
             reimbursed_account_id, paid_on, note, created_by_user_id, created_at
           ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
          payoutId,
          space.id,
          reimbursementId,
          line.orderItemId,
          line.payoutBaseCents,
          reimbursedAccountId,
          paidOn,
          note,
          ctx.userId,
          nowIso,
        );
        ctx.db.run(
          `UPDATE reimbursement_items
           SET reimbursed_base_cents = ?, over_reimbursed_base_cents = ?, updated_at = ?
           WHERE space_id = ? AND id = ?`,
          nextReimbursed,
          itemOver,
          nowIso,
          space.id,
          item.id,
        );
        item.reimbursed_base_cents = nextReimbursed;
        payoutsOut.push({
          id: payoutId,
          reimbursement_id: reimbursementId,
          order_item_id: line.orderItemId,
          payout_base_cents: line.payoutBaseCents,
          reimbursed_account_id: reimbursedAccountId,
          paid_on: paidOn,
          created_at: nowIso,
        });
      }

      // Compute final reimbursement status & totals
      const allPaid = items.every((i) => i.reimbursed_base_cents === i.claimed_base_cents);
      const totalClaimed = items.reduce((sum, i) => sum + i.claimed_base_cents, 0);
      const totalReimbursed = items.reduce((sum, i) => sum + i.reimbursed_base_cents, 0);
      const totalOver =
        ctx.db.value<number>(
          "SELECT COALESCE(SUM(over_reimbursed_base_cents), 0) AS s FROM reimbursement_items WHERE space_id = ? AND reimbursement_id = ?",
          "s",
          space.id,
          reimbursementId,
        ) ?? 0;

      const nextStatus: ReimbursementStatus = allPaid ? "paid" : "submitted";
      const nextPaidAt = allPaid ? nowIso : head.paid_at;
      const nextFlagged = totalOver > 0 || (!allPaid && head.claim_excess_flagged === 1);
      const nextVersion = head.version + 1;

      ctx.db.run(
        `UPDATE reimbursements
         SET status = ?, paid_at = ?, over_reimbursed_base_cents = ?, claim_excess_flagged = ?,
             version = ?, updated_at = ?
         WHERE space_id = ? AND id = ?`,
        nextStatus,
        nextPaidAt,
        totalOver,
        nextFlagged ? 1 : 0,
        nextVersion,
        nowIso,
        space.id,
        reimbursementId,
      );
      ctx.db.run(
        "UPDATE spaces SET base_currency_locked = 1, updated_at = ? WHERE id = ? AND base_currency_locked = 0",
        nowIso,
        space.id,
      );

      return {
        resourceId: payoutsOut[0]!.id,
        result: {
          space_id: space.id,
          reimbursement: {
            id: reimbursementId,
            status: nextStatus,
            version: nextVersion,
            claim_excess_flagged: nextFlagged,
            paid_at: nextPaidAt,
            over_reimbursed_base_cents: totalOver,
            total_claimed_base_cents: totalClaimed,
            total_reimbursed_base_cents: totalReimbursed,
          },
          payouts: payoutsOut,
        },
      };
    },
  });

  return { ...command.result, idempotent_replay: command.replayed };
}

export function recordReimbursementCashReturn(
  ctx: ActorContext,
  input: Record<string, unknown>,
): RecordCashReturnResult {
  assertKeys(input, [
    "space_id",
    "reimbursement_id",
    "order_item_id",
    "amount_base_cents",
    "return_account_id",
    "returned_on",
    "note",
    "expected_version",
  ]);
  const space = resolveActiveSpace(ctx.db, ctx.userId, input.space_id);
  const reimbursementId = readText(input.reimbursement_id, "reimbursement_id");
  const orderItemId = readText(input.order_item_id, "order_item_id");
  const amount = safeMinorUnits(readMinorUnits(input.amount_base_cents, 1));
  const returnAccountId = optionalText(input.return_account_id, "return_account_id");
  const expectedVersion = parseExpectedVersion(input.expected_version);
  const note = optionalText(input.note, "note", 500);
  const now = ctx.clock.now();
  const nowIso = now.toISOString();
  const returnedOn = parseCalendarDate(input.returned_on, formatDateInTimeZone(now, space.timezone));

  return ctx.db.tx(() => {
    ctx.assertCredential();
    assertSpaceWrite(ctx.db, space.id, ctx.userId);
    const head = loadHead(ctx.db, space.id, reimbursementId);
    if (head.status !== "paid" && head.status !== "submitted") {
      throw new AuthError(409, "reimbursement_not_over_reimbursed");
    }
    if (expectedVersion !== undefined && head.version !== expectedVersion) {
      throw new AuthError(409, "reimbursement_write_conflict");
    }
    if (returnAccountId !== null) {
      assertBaseCurrencyFundingAccountInTx(ctx.db, space, returnAccountId);
    }

    const item = ctx.db.get<{
      id: string;
      reimbursed_base_cents: number;
      returned_base_cents: number;
      over_reimbursed_base_cents: number;
    }>(
      `SELECT id, reimbursed_base_cents, returned_base_cents, over_reimbursed_base_cents
       FROM reimbursement_items WHERE space_id = ? AND reimbursement_id = ? AND order_item_id = ?`,
      space.id,
      reimbursementId,
      orderItemId,
    );
    if (!item) throw new AuthError(404, "reimbursement_item_not_found");
    if (item.over_reimbursed_base_cents <= 0) {
      throw new AuthError(409, "reimbursement_not_over_reimbursed");
    }
    if (amount > item.over_reimbursed_base_cents) {
      throw new AuthError(409, "return_exceeds_over_reimbursed");
    }

    const returnId = crypto.randomUUID();
    const nextReturned = item.returned_base_cents + amount;
    const nextItemOver = item.over_reimbursed_base_cents - amount;

    ctx.db.run(
      `INSERT INTO reimbursement_cash_returns (
         id, space_id, reimbursement_id, order_item_id, amount_base_cents,
         return_account_id, returned_on, note, created_by_user_id, created_at
       ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
      returnId,
      space.id,
      reimbursementId,
      orderItemId,
      amount,
      returnAccountId,
      returnedOn,
      note,
      ctx.userId,
      nowIso,
    );
    ctx.db.run(
      `UPDATE reimbursement_items
       SET returned_base_cents = ?, over_reimbursed_base_cents = ?, updated_at = ?
       WHERE space_id = ? AND id = ?`,
      nextReturned,
      nextItemOver,
      nowIso,
      space.id,
      item.id,
    );

    const updated = recomputeReimbursementFlagsInTx(ctx.db, space.id, reimbursementId, nextItemOver, nowIso);
    return {
      space_id: space.id,
      cash_return: {
        id: returnId,
        reimbursement_id: reimbursementId,
        order_item_id: orderItemId,
        amount_base_cents: amount,
        return_account_id: returnAccountId,
        returned_on: returnedOn,
        created_at: nowIso,
      },
      reimbursement: {
        id: updated.id,
        status: updated.status,
        version: updated.version,
        claim_excess_flagged: updated.claim_excess_flagged,
        over_reimbursed_base_cents: updated.over_reimbursed_base_cents,
      },
    };
  });
}

export function manageReimbursement(
  ctx: ActorContext,
  args: Record<string, unknown>,
): Record<string, unknown> {
  const action = args.action;
  if (typeof action !== "string" || !(REIMBURSEMENT_ACTIONS as readonly string[]).includes(action)) {
    throw new AuthError(400, "invalid_action");
  }
  const { action: _action, ...rest } = args;
  switch (action as ReimbursementAction) {
    case "list":
      return { ...listReimbursements(ctx, rest) };
    case "get":
      assertKeys(rest, ["space_id", "reimbursement_id"]);
      return { ...getReimbursement(ctx, rest.space_id, readText(rest.reimbursement_id, "reimbursement_id")) };
    case "create":
      return { ...createReimbursement(ctx, rest) };
    case "update":
      return { ...updateReimbursement(ctx, readText(rest.reimbursement_id, "reimbursement_id"), rest) };
    case "delete":
      assertKeys(rest, ["space_id", "reimbursement_id", "expected_version"]);
      return { ...deleteReimbursement(ctx, rest.space_id, readText(rest.reimbursement_id, "reimbursement_id"), rest.expected_version) };
    case "cancel":
      assertKeys(rest, ["space_id", "reimbursement_id", "expected_version"]);
      return { ...cancelReimbursement(ctx, rest.space_id, readText(rest.reimbursement_id, "reimbursement_id"), rest.expected_version) };
    case "submit":
      assertKeys(rest, ["space_id", "reimbursement_id", "expected_version"]);
      return { ...submitReimbursement(ctx, rest.space_id, readText(rest.reimbursement_id, "reimbursement_id"), rest.expected_version) };
    case "return_to_draft":
      assertKeys(rest, ["space_id", "reimbursement_id", "expected_version"]);
      return { ...returnReimbursementToDraft(ctx, rest.space_id, readText(rest.reimbursement_id, "reimbursement_id"), rest.expected_version) };
    case "record_payout":
      return { ...recordReimbursementPayout(ctx, rest) };
    case "record_cash_return":
      return { ...recordReimbursementCashReturn(ctx, rest) };
  }
}
