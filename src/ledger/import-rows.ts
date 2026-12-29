import { isClosedStatus } from "../../statements/transaction-fields";
import { AuthError } from "../auth/identity";
import { formatDateInTimeZone } from "../platform/clock";
import type { LedgerDb, SqlParam } from "../platform/sqlite";
import { parseCurrency, type ActiveSpace, type ActorContext } from "./dictionaries";
import { buildPaymentLegs, insertPaymentLegsInTx, legTotals, parsePaymentLegs } from "./payment-legs";
import { allocateMinorUnits, readMinorUnits, resolveReceiptFx, safeMinorUnits } from "./purchase-amounts";
import { TRANSFER_TYPES } from "./transfers";

export const LAYERS = ["bank_statement", "payer_channel", "consumer_channel", "ecommerce"] as const;
export type Layer = (typeof LAYERS)[number];
export const DISPOSITIONS = ["pending", "linked", "enriched", "ignored", "conflict"] as const;
export type Disposition = (typeof DISPOSITIONS)[number];
export type TargetType = "payment" | "order" | "order_item" | "income" | "refund" | "transfer";
export type Target = { type: TargetType; id: string };
export type Plan = {
  kind: "purchase" | "income" | "refund" | "transfer" | "detail" | "bank" | "linked" | "ignored" | "revision";
  targets: Target[];
  lock?: string;
  versions?: Record<string, number>;
  needs_review?: boolean;
  refund_match?: { status: "matched" | "candidate"; item_id: string };
};
export type SourceRow = {
  id: string;
  import_batch_id: string;
  source_platform: string;
  source_layer: Layer;
  source_row_key: string;
  external_trade_no: string | null;
  merchant_order_no: string | null;
  bank_ref_no: string | null;
  occurred_at: string | null;
  occurred_on: string;
  direction: "expense" | "income" | "refund" | "transfer" | "neutral";
  currency: string;
  amount_cents: number;
  counterparty_name: string | null;
  raw_status: string | null;
  raw_payload_json: string;
  disposition: Disposition;
  disposition_reason: string | null;
  planned_action_json: string | null;
  version: number;
  seq?: number;
};
type Sku = { id: string; title: string; gross_order_cents: number; quantity: number; category_id: string | null };

export type DraftRow = {
  source: SourceRow;
  data: Record<string, unknown>;
  items: Sku[];
};

export function object(value: unknown): Record<string, unknown> {
  if (!value || typeof value !== "object" || Array.isArray(value)) throw new AuthError(400, "invalid_arguments");
  return value as Record<string, unknown>;
}
export function optionalText(value: unknown, max = 256): string | null {
  if (value === undefined || value === null) return null;
  if (typeof value !== "string" || !value.trim() || value.length > max) throw new AuthError(400, "invalid_arguments");
  return value.trim();
}
export function requiredText(value: unknown, max?: number): string {
  const parsed = optionalText(value, max);
  if (!parsed) throw new AuthError(400, "invalid_arguments");
  return parsed;
}
export function integer(value: unknown, min: number, max = Number.MAX_SAFE_INTEGER): number {
  const parsed = safeMinorUnits(readMinorUnits(value, min));
  if (parsed > max) throw new AuthError(400, "invalid_arguments");
  return parsed;
}
export function date(value: unknown): string {
  const day = requiredText(value, 10);
  const parsed = new Date(day + "T00:00:00Z");
  if (
    !/^\d{4}-\d{2}-\d{2}$/.test(day) ||
    !Number.isFinite(+parsed) ||
    parsed.toISOString().slice(0, 10) !== day
  ) {
    throw new AuthError(400, "invalid_calendar_date");
  }
  return day;
}

export function externalOrderNo(no: string | null): string | null {
  return no?.normalize("NFKC").trim().replace(/_\d+$/, "") || null;
}

export function refundOriginal(row: SourceRow, data: Record<string, unknown>) {
  const original = optionalText(data.original_external_order_no) ?? row.merchant_order_no;
  if (data.bank_csv) return original;
  const refund = optionalText(data.external_refund_no) ?? row.external_trade_no;
  // An adapter may already have removed the final suffix from a refund number.
  // Never turn A_1_2 -> A_1 -> A into evidence for freezing A. Retain both
  // source values in planned_action_json for review, without an automatic key.
  const key = original?.normalize("NFKC").trim();
  if (key && /_\d+$/.test(key) && externalOrderNo(refund) === key) return null;
  return externalOrderNo(original);
}

export function merchantKey(name: string | null): string {
  return (name ?? "").normalize("NFKC").toLowerCase().replace(/\s+/gu, "");
}

export function normalizeRow(
  value: unknown,
  batch: { id: string; source_layer: Layer; source_platform: string },
  space: ActiveSpace,
  now: string,
): DraftRow {
  const data = object(value);
  const timestamp = optionalText(data.occurred_at);
  if (timestamp && (!/T.*(?:Z|[+-]\d{2}:\d{2})$/.test(timestamp) || !Number.isFinite(Date.parse(timestamp)))) {
    throw new AuthError(400, "invalid_occurred_at");
  }
  const occurredAt = timestamp ? new Date(timestamp).toISOString() : null;
  const rawStatus = optionalText(data.raw_status);
  // L-07: Boundary rows marked needs_review (e.g. transfer_mapping / unknown_direction)
  // land as reviewable conflicts without blocking the batch or polluting totals.
  const heldForReview = data.needs_review === true;
  const noise =
    !heldForReview &&
    (data.direction === "neutral" ||
      data.is_noise === true ||
      isClosedStatus(rawStatus) ||
      ["芝麻免押下单", "解冻"].includes(rawStatus ?? ""));
  const direction = (heldForReview && data.direction === "neutral") || noise ? "neutral" : data.direction;
  if (
    direction !== "expense" &&
    direction !== "income" &&
    direction !== "refund" &&
    direction !== "transfer" &&
    direction !== "neutral"
  ) {
    throw new AuthError(400, "invalid_direction");
  }
  if (direction === "expense" || direction === "refund") optionalText(data.source_account_id);
  const id = crypto.randomUUID();
  const amount = integer(
    data.amount_cents ??
      (batch.source_layer === "bank_statement" ? data.bank_debit_cents : undefined) ??
      (noise || heldForReview ? 0 : undefined),
    direction === "expense" || direction === "neutral" ? 0 : 1,
  );
  const reviewReason = heldForReview ? (optionalText(data.review_reason, 128) ?? "needs_review") : null;
  const source: SourceRow = {
    id,
    import_batch_id: batch.id,
    source_platform: batch.source_platform,
    source_layer: batch.source_layer,
    source_row_key: requiredText(data.source_row_key, 512),
    direction,
    currency: parseCurrency(data.currency, space.base_currency),
    amount_cents: amount,
    external_trade_no: optionalText(data.external_trade_no ?? data.external_payment_no),
    merchant_order_no: optionalText(data.merchant_order_no ?? data.external_order_no),
    bank_ref_no: optionalText(data.bank_ref_no),
    occurred_at: occurredAt,
    occurred_on:
      data.occurred_on == null ? formatDateInTimeZone(new Date(occurredAt ?? now), space.timezone) : date(data.occurred_on),
    counterparty_name: optionalText(data.counterparty_name ?? data.merchant_name),
    raw_status: rawStatus,
    raw_payload_json: JSON.stringify(data.raw_payload ?? data),
    disposition: heldForReview && direction === "neutral" ? "conflict" : noise ? "ignored" : "pending",
    disposition_reason: heldForReview && direction === "neutral" ? reviewReason : noise ? "non_financial_source_row" : null,
    planned_action_json: null,
    version: 1,
  };
  return { source, data, items: direction === "expense" ? readSkus(data, source) : [] };
}

export function readSkus(data: Record<string, unknown>, source: SourceRow): Sku[] {
  const rows = data.items ?? [{ title: data.title, gross_order_cents: data.subtotal_cents ?? source.amount_cents }];
  if (!Array.isArray(rows) || !rows.length || rows.length > 50) throw new AuthError(400, "invalid_import_items");
  return rows.map((value) => {
    const sku = object(value);
    return {
      id: crypto.randomUUID(),
      title: optionalText(sku.title, 200) ?? source.counterparty_name ?? "导入商品",
      gross_order_cents: integer(sku.gross_order_cents, 0),
      quantity: integer(sku.quantity ?? 1, 1, 1000000),
      category_id: optionalText(sku.category_id ?? data.category_id),
    };
  });
}

export function insertRow(db: LedgerDb, table: string, fields: Record<string, SqlParam>): void {
  const names = Object.keys(fields);
  db.run(
    `INSERT INTO ${table} (${names.join(", ")}) VALUES (${names.map(() => "?").join(", ")})`,
    ...Object.values(fields),
  );
}

export function linkSourceRecord(
  db: LedgerDb,
  space: string,
  row: string,
  target: Target,
  role: string,
  now: string,
): void {
  db.run(
    `INSERT INTO source_record_links (id, space_id, source_record_id, ${target.type}_id, link_role, created_at)
     VALUES (?, ?, ?, ?, ?, ?) ON CONFLICT DO UPDATE SET link_role = excluded.link_role`,
    crypto.randomUUID(),
    space,
    row,
    target.id,
    role,
    now,
  );
}

export const total = (values: readonly number[]) => values.reduce((sum, value) => sum + BigInt(value), 0n);

export function shares(amount: number, weights: readonly number[], ids: readonly string[]) {
  return allocateMinorUnits(BigInt(amount), weights.map(BigInt), ids).map(safeMinorUnits);
}

export function insertSkusInTx(
  db: LedgerDb,
  space: string,
  orderId: string,
  items: Sku[],
  category: string | null,
  amounts: { amount_cents: number; base_amount_cents: number; order_cents?: number },
  now: string,
  batchId: string | null,
  status: string,
): void {
  const weights = items.map((item) => item.gross_order_cents);
  const ids = items.map((_item, index) => String(index).padStart(2, "0"));
  const payment = shares(amounts.amount_cents, weights, ids);
  const base = shares(amounts.base_amount_cents, weights, ids);
  const order = amounts.order_cents === undefined ? payment : shares(amounts.order_cents, weights, ids);
  for (let i = 0; i < items.length; i += 1) {
    const item = items[i]!;
    insertRow(db, "order_items", {
      ...item,
      category_id: item.category_id ?? requiredText(category),
      space_id: space,
      order_id: orderId,
      accounting_type: "daily_expense",
      allocated_order_cents: order[i]!,
      allocated_payment_cents: payment[i]!,
      allocated_base_cents: base[i]!,
      reconcile_status: status,
      import_batch_id: batchId,
      created_at: now,
      updated_at: now,
    });
  }
}

function fx(data: Record<string, unknown>, space: ActiveSpace, source: SourceRow) {
  if (source.amount_cents === 0 && source.currency === space.base_currency) {
    if (data.base_amount_cents != null && data.base_amount_cents !== 0) {
      throw new AuthError(400, "invalid_fx_conversion");
    }
    return { amount_cents: 0, base_amount_cents: 0, fx_rate_num: null, fx_rate_den: null, fx_source: "same_currency" };
  }
  return resolveReceiptFx({ ...data, amount_cents: source.amount_cents }, source.currency === space.base_currency);
}

function assertTransferAccountsActiveInTx(db: LedgerDb, space: string, from: string, to: string): void {
  const count = db.value<number>(
    `SELECT COUNT(*) AS n FROM accounts WHERE space_id = ?
     AND id IN (?, ?) AND account_kind = 'funding_account' AND is_archived = 0`,
    "n",
    space,
    from,
    to,
  );
  if (count !== 2) throw new AuthError(409, "import_batch_changed");
}

export function draftEntityInTx(
  ctx: ActorContext,
  space: ActiveSpace,
  row: DraftRow,
  categories: Map<string, string>,
  now: string,
): Plan {
  const { db } = ctx;
  const { source, data, items } = row;
  const kind = source.direction;
  if (kind === "neutral") return { kind: "ignored", targets: [] };
  const amount = fx(data, space, source);
  const target = (type: TargetType): Target => ({ type, id: crypto.randomUUID() });
  const shared = {
    space_id: space.id,
    currency: source.currency,
    ...amount,
    idempotency_key: "import:" + source.id,
    import_batch_id: source.import_batch_id,
    created_by_user_id: ctx.userId,
    created_at: now,
    updated_at: now,
    note: optionalText(data.note, 500),
  };
  const draft = { ...shared, reconcile_status: "draft_import" };
  const { note: paymentNote, ...paymentFields } = draft;
  const channel = optionalText(data.channel_account_id);
  const counterparty = source.counterparty_name ?? "账单导入";
  const at = source.occurred_at ?? now;
  if (kind === "transfer") {
    const from = requiredText(data.from_account_id);
    const to = requiredText(data.to_account_id);
    if (from === to) throw new AuthError(400, "same_transfer_account");
    if (!TRANSFER_TYPES.some((type) => data.transfer_type === type) || amount.base_amount_cents <= 0) {
      throw new AuthError(400, "invalid_transfer");
    }
    assertTransferAccountsActiveInTx(db, space.id, from, to);
    return { kind, targets: [] };
  }
  if (kind === "refund") {
    const refund = target("refund");
    insertRow(db, "refunds", {
      ...draft,
      id: refund.id,
      match_status: "unmatched",
      principal_base_cents: amount.base_amount_cents,
      refunded_on: source.occurred_on,
      channel_account_id: channel,
      counterparty_name: source.counterparty_name,
      original_external_order_no: refundOriginal(source, data),
      external_refund_no: optionalText(data.external_refund_no) ?? source.external_trade_no,
      destination_account_id: optionalText(data.destination_account_id),
    });
    return { kind, targets: [refund], needs_review: true };
  }
  if (kind === "income") {
    const income = target("income");
    const account = optionalText(data.destination_account_id);
    const item = optionalText(data.linked_order_item_id);
    if (item) {
      const ok = db.get(
        "SELECT 1 FROM order_items WHERE space_id = ? AND id = ? AND reconcile_status != 'draft_import'",
        space.id,
        item,
      );
      if (!ok) throw new AuthError(409, "import_batch_changed");
    }
    insertRow(db, "incomes", {
      ...draft,
      id: income.id,
      income_type: optionalText(data.income_type) ?? "real_income",
      category_id: requiredText(data.category_id ?? categories.get("income")),
      channel_account_id: channel,
      destination_account_id: account,
      recipient_user_id: ctx.userId,
      counterparty_name: counterparty,
      title: optionalText(data.title, 200) ?? counterparty,
      received_at: at,
      received_on: source.occurred_on,
      external_income_no: source.external_trade_no,
      linked_order_item_id: item,
    });
    return { kind, targets: [income], needs_review: !account };
  }
  const payment = target("payment");
  const order = target("order");
  const funding = amount.amount_cents > 0 ? optionalText(data.funding_account_id) : null;
  const attribution = optionalText(data.settlement_role) ?? "self";
  const detail =
    optionalText(data.detail_status) ?? (attribution === "family_card" && !data.items ? "summary_only" : "detailed");
  const explicitLegs = parsePaymentLegs(data.payment_legs);
  const discount = integer(data.platform_discount_cents ?? safeMinorUnits(legTotals(explicitLegs ?? []).discount), 0);
  const legs = buildPaymentLegs({
    explicit: explicitLegs,
    account: funding,
    amount: BigInt(amount.amount_cents),
    base: BigInt(amount.base_amount_cents),
    discount: BigInt(discount),
    sameCurrency: source.currency === space.base_currency,
    allowMissingFunding: true,
  });
  const fundingTotals = legTotals(legs);
  const beneficiary = optionalText(data.beneficiary_id);
  const subtotal = safeMinorUnits(total(items.map((item) => item.gross_order_cents)));
  const fee = integer(data.platform_fee_cents ?? 0, 0);
  const needsReview =
    (!fundingTotals.funding.length && amount.amount_cents > 0) ||
    BigInt(subtotal) - BigInt(discount) + BigInt(fee) !== BigInt(amount.amount_cents);
  insertRow(db, "payments", {
    ...paymentFields,
    id: payment.id,
    channel_account_id: channel,
    funding_account_id: fundingTotals.fundingAccountId,
    payer_user_id: ctx.userId,
    settlement_role: attribution,
    beneficiary_id: beneficiary,
    detail_status: detail,
    promo_unsplit: Number(data.promo_unsplit === true || data.promo_unsplit === 1),
    external_payment_no: source.external_trade_no,
    paid_at: at,
    paid_on: source.occurred_on,
    platform_discount_cents: discount,
    platform_fee_cents: fee,
    reconcile_note: paymentNote,
  });
  insertRow(db, "orders", {
    id: order.id,
    space_id: space.id,
    payment_id: payment.id,
    merchant_name: counterparty,
    external_order_no: source.merchant_order_no,
    currency: source.currency,
    subtotal_cents: subtotal,
    allocated_payment_cents: amount.amount_cents,
    allocated_base_cents: amount.base_amount_cents,
    ordered_on: source.occurred_on,
    reconcile_status: "draft_import",
    import_batch_id: source.import_batch_id,
    created_at: now,
    updated_at: now,
    note: shared.note,
  });
  insertSkusInTx(
    db,
    space.id,
    order.id,
    items,
    categories.get("expense") ?? null,
    amount,
    now,
    source.import_batch_id,
    "draft_import",
  );
  insertPaymentLegsInTx(db, space.id, payment.id, legs, now);
  return {
    kind: "purchase",
    targets: [payment, order, ...items.map((item): Target => ({ type: "order_item", id: item.id }))],
    needs_review: needsReview,
  };
}

export function postTransferInTx(
  ctx: ActorContext,
  space: ActiveSpace,
  source: SourceRow,
  data: Record<string, unknown>,
  id: string,
  now: string,
): void {
  const from = requiredText(data.from_account_id);
  const to = requiredText(data.to_account_id);
  assertTransferAccountsActiveInTx(ctx.db, space.id, from, to);
  insertRow(ctx.db, "transfers", {
    id,
    space_id: space.id,
    from_account_id: from,
    to_account_id: to,
    transfer_type: requiredText(data.transfer_type),
    currency: source.currency,
    ...fx(data, space, source),
    transferred_on: source.occurred_on,
    idempotency_key: "import:" + source.id,
    import_batch_id: source.import_batch_id,
    note: optionalText(data.note, 500),
    created_by_user_id: ctx.userId,
    created_at: now,
    updated_at: now,
  });
}
