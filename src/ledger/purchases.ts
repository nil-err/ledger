import { claimInTx } from "./consumables";
import { registerAssetInTx } from "./fixed-assets";
import { AuthError } from "../auth/identity";
import { assertSpaceWrite } from "../auth/spaces";
import { formatDateInTimeZone, isValidCalendarDate, normalizeUtcTimestamp } from "../platform/clock";
import { sqliteErrorMessage, type LedgerDb } from "../platform/sqlite";
import { DETAIL_STATUSES, SETTLEMENT_ROLES, readEnum } from "./bill-model";
import { parseCurrency, resolveActiveSpace, type ActiveSpace, type ActorContext } from "./dictionaries";
import { executeIdempotentCommand, parseIdempotencyKey } from "./idempotency";
import {
  assertFundingAccountsActiveInTx,
  assertPaymentFundingConservedInTx,
  buildPaymentLegs,
  insertPaymentLegsInTx,
  legTotals,
  loadPaymentLegs,
  parsePaymentLegs,
  type PaymentLeg,
} from "./payment-legs";
import {
  allocateMinorUnits,
  computeExpectedPayment,
  reallocatePaymentItems,
  roundHalfUp,
  safeMinorUnits,
  type Ratio,
  type ReallocationItemInput,
  type ReallocationOrderInput,
  type ReconcileStatus,
} from "./purchase-amounts";

const ACCOUNTING_TYPES = ["daily_expense", "asset_purchase", "consumable_purchase", "reimbursable_advance"] as const;
const MAX_ITEMS = 50;
const PURCHASE_ITEM_KEYS = [
  "title",
  "category_id",
  "beneficiary_id",
  "accounting_type",
  "create_fixed_asset",
  "consumable_id",
  "new_consumable_name",
  "quantity",
  "gross_order_cents",
  "is_estimated",
  "note",
] as const;

export const purchaseInputSchema = {
  type: "object",
  properties: {
    space_id: { type: "string" },
    idempotency_key: { type: "string" },
    funding_account_id: { type: ["string", "null"] },
    payment_legs: { type: "array", items: { type: "object" } },
    settlement_role: { type: "string", enum: SETTLEMENT_ROLES },
    detail_status: { type: "string", enum: DETAIL_STATUSES },
    beneficiary_id: { type: ["string", "null"] },
    promo_unsplit: { type: "boolean" },
    reconcile_status: { type: "string", enum: ["reconciled", "needs_review", "draft_import"] },
    channel_account_id: { type: "string" },
    payer_user_id: { type: "string" },
    external_payment_no: { type: "string" },
    external_order_no: { type: "string" },
    merchant_name: { type: "string" },
    title: { type: "string" },
    category_id: { type: "string" },
    create_fixed_asset: { type: "boolean" },
    consumable_id: { type: "string" },
    new_consumable_name: { type: "string" },
    quantity: { type: "integer" },
    accounting_type: { type: "string", enum: [...ACCOUNTING_TYPES] },
    order_currency: { type: "string" },
    payment_currency: { type: "string" },
    subtotal_cents: { type: "integer" },
    order_discount_cents: { type: "integer" },
    shipping_cents: { type: "integer" },
    platform_discount_cents: { type: "integer" },
    platform_fee_cents: { type: "integer" },
    amount_cents: { type: "integer" },
    base_amount_cents: { type: "integer" },
    fx_rate_num: { type: "integer" },
    fx_rate_den: { type: "integer" },
    order_to_payment_rate_num: { type: "integer" },
    order_to_payment_rate_den: { type: "integer" },
    paid_on: { type: "string" },
    ordered_on: { type: "string" },
    is_estimated: { type: "boolean" },
    note: { type: "string" },
    items: { type: "array", items: { type: "object" } },
  },
  required: ["idempotency_key", "merchant_name"],
  additionalProperties: false,
};

type SettlementRole = (typeof SETTLEMENT_ROLES)[number];
type DetailStatus = (typeof DETAIL_STATUSES)[number];
type PurchaseStatus = ReconcileStatus | "draft_import";
type PaymentAttribution = {
  settlement_role: SettlementRole;
  beneficiary_id: string | null;
  detail_status: DetailStatus;
  promo_unsplit: boolean;
};

interface ExistingPaymentRow {
  settlement_role: SettlementRole;
  beneficiary_id: string | null;
  detail_status: DetailStatus;
  promo_unsplit: number;
  id: string;
  funding_account_id: string | null;
  channel_account_id: string | null;
  payer_user_id: string | null;
  currency: string;
  amount_cents: number;
  base_amount_cents: number;
  fx_rate_num: number | null;
  fx_rate_den: number | null;
  fx_source: "same_currency" | "actual_settlement" | "manual_ratio";
  platform_discount_cents: number;
  platform_fee_cents: number;
  paid_at: string;
  paid_on: string;
  reconcile_status: "reconciled" | "needs_review" | "draft_import";
  version: number;
}

interface ExistingOrderRow {
  id: string;
  external_order_no: string | null;
  currency: string;
  order_to_payment_rate_num: number | null;
  order_to_payment_rate_den: number | null;
  subtotal_cents: number;
  order_discount_cents: number;
  shipping_cents: number;
  allocated_payment_cents: number;
  allocated_base_cents: number;
  reconcile_status: "reconciled" | "needs_review" | "draft_import";
}

interface ExistingOrderItemRow {
  id: string;
  order_id: string;
  gross_order_cents: number;
  allocated_discount_cents: number;
  allocated_shipping_cents: number;
  allocated_order_cents: number;
  allocated_payment_cents: number;
  allocated_base_cents: number;
  allocation_frozen: number;
  is_estimated: number;
  reconcile_status: "reconciled" | "needs_review" | "draft_import";
}

function validateFields(value: unknown, allowedKeys: readonly string[]): Record<string, unknown> {
  if (!value || typeof value !== "object" || Array.isArray(value) ||
      Object.keys(value).some((key) => !allowedKeys.includes(key))) {
    throw new AuthError(400, "invalid_arguments");
  }
  return value as Record<string, unknown>;
}

function readText(value: unknown, field: string, maxLength = 128): string {
  if (typeof value !== "string" || !value.trim() || value.trim().length > maxLength) {
    throw new AuthError(400, `invalid_${field}`);
  }
  return value.trim();
}

function readOptionalText(value: unknown, field: string, maxLength = 128): string | null {
  return value == null ? null : readText(value, field, maxLength);
}

function readAmount(value: unknown, min = 0, max = Number.MAX_SAFE_INTEGER): bigint {
  if (typeof value !== "number" || !Number.isSafeInteger(value) || value < min || value > max) {
    throw new AuthError(400, "invalid_amount");
  }
  return BigInt(value);
}

function readOptionalBoolean(value: unknown, defaultValue: boolean, error = "invalid_is_estimated"): boolean {
  if (value === undefined) return defaultValue;
  if (typeof value !== "boolean") throw new AuthError(400, error);
  return value;
}

function readRatio(num: unknown, den: unknown): Ratio | null {
  if (num == null && den == null) return null;
  try {
    return { num: readAmount(num, 1), den: readAmount(den, 1) };
  } catch {
    throw new AuthError(400, "invalid_fx_conversion");
  }
}

function readDate(value: unknown): string | null {
  if (value == null) return null;
  if (typeof value !== "string" || !isValidCalendarDate(value)) {
    throw new AuthError(400, "invalid_calendar_date");
  }
  return value;
}

function readAccountingType(value: unknown): (typeof ACCOUNTING_TYPES)[number] {
  const matchingType = ACCOUNTING_TYPES.find((type) => type === value);
  if (!matchingType) throw new AuthError(400, "invalid_accounting_type");
  return matchingType;
}

function generateOrderedIds(count: number): string[] {
  return Array.from({ length: count }, () => crypto.randomUUID()).sort((a, b) => (a < b ? -1 : a > b ? 1 : 0));
}

function toPublicFxSource(
  source: "same_currency" | "actual_settlement" | "manual_ratio",
): "same_currency" | "actual_settlement" | "explicit_rate" {
  return source === "manual_ratio" ? "explicit_rate" : source;
}

function isOrderExternalUniqueError(error: unknown): boolean {
  const msg = sqliteErrorMessage(error);
  return msg.includes("UNIQUE constraint failed") && msg.includes("external_order_no");
}

function planOrderInput(
  input: Record<string, unknown>,
  space: ActiveSpace,
  userId: string,
  existingPayment: ExistingPaymentRow | null,
  explicitLegs: PaymentLeg[] | null,
  defaultCategory: string | null,
) {
  const merchant = readText(input.merchant_name, "merchant_name", 200);
  const title = readOptionalText(input.title, "title", 200) ?? merchant;
  const category = readOptionalText(input.category_id, "category_id") ?? defaultCategory;
  const type = readAccountingType(input.accounting_type ?? "daily_expense");
  const funding = readOptionalText(input.funding_account_id, "funding_account_id");
  const legInputTotals = explicitLegs && legTotals(explicitLegs);
  const channel = readOptionalText(input.channel_account_id, "channel_account_id");
  const explicitPayer = readOptionalText(input.payer_user_id, "payer_user_id");
  const payer = explicitPayer ?? existingPayment?.payer_user_id ?? userId;
  const externalPaymentNo = readOptionalText(input.external_payment_no, "external_payment_no");
  const externalOrderNo = readOptionalText(input.external_order_no, "external_order_no");
  const note = readOptionalText(input.note, "note", 500);
  const paidOn = readDate(input.paid_on);
  const orderedOn = readDate(input.ordered_on);
  const createAsset = readOptionalBoolean(input.create_fixed_asset, true, "invalid_create_fixed_asset");
  const defaultEstimated = readOptionalBoolean(input.is_estimated, false);

  const defaultPaymentCurrency = existingPayment ? existingPayment.currency : space.base_currency;
  const paymentCurrency = parseCurrency(input.payment_currency, defaultPaymentCurrency);
  const orderCurrency = parseCurrency(input.order_currency, paymentCurrency);
  const orderRatio = readRatio(input.order_to_payment_rate_num, input.order_to_payment_rate_den);
  if ((orderCurrency === paymentCurrency) !== (orderRatio === null)) {
    throw new AuthError(400, "invalid_order_to_payment_rate");
  }
  const reverseOrderRatio = orderRatio && { num: orderRatio.den, den: orderRatio.num };

  const orderDiscount = readAmount(input.order_discount_cents ?? 0);
  const shipping = readAmount(input.shipping_cents ?? 0);
  const explicitPlatformDiscount = input.platform_discount_cents === undefined ? null : readAmount(input.platform_discount_cents);
  const explicitPlatformFee = input.platform_fee_cents === undefined ? null : readAmount(input.platform_fee_cents);
  const platformDiscount = explicitPlatformDiscount ?? legInputTotals?.discount ?? BigInt(existingPayment?.platform_discount_cents ?? 0);
  const platformFee = explicitPlatformFee ?? BigInt(existingPayment?.platform_fee_cents ?? 0);
  const suppliedPayment =
    input.amount_cents == null
      ? legInputTotals?.amount ||
        (legInputTotals?.discount && input.subtotal_cents == null && (!Array.isArray(input.items) || input.items.length === 0) ? 0n : null)
      : readAmount(input.amount_cents);
  let subtotal = input.subtotal_cents == null ? null : readAmount(input.subtotal_cents);

  const itemInputs = input.items ?? [];
  if (!Array.isArray(itemInputs) || itemInputs.length > MAX_ITEMS) {
    throw new AuthError(400, "invalid_items");
  }
  if (itemInputs.length && (input.quantity !== undefined ||
      input.consumable_id !== undefined || input.new_consumable_name !== undefined))
    throw new AuthError(400, "invalid_consumable_claim");
  const items = itemInputs.map((value) => {
    const item = validateFields(value, PURCHASE_ITEM_KEYS);
    return {
      beneficiary_id: readOptionalText(item.beneficiary_id, "beneficiary_id"),
      title: readOptionalText(item.title, "title", 200) ?? title,
      category_id: readText(item.category_id ?? category, "category_id"),
      accounting_type: readAccountingType(item.accounting_type ?? type),
      claim: { consumable_id: item.consumable_id, new_consumable_name: item.new_consumable_name },
      createAsset: readOptionalBoolean(item.create_fixed_asset, createAsset, "invalid_create_fixed_asset"),
      quantity: Number(readAmount(item.quantity ?? 1, 1, 1_000_000)),
      gross: readAmount(item.gross_order_cents),
      is_estimated: readOptionalBoolean(item.is_estimated, defaultEstimated),
      note: readOptionalText(item.note, "note", 500),
    };
  });

  if (items.length === 0) {
    if (subtotal === null) {
      if (suppliedPayment === null) throw new AuthError(400, "purchase_amount_required");
      const beforePlatform = suppliedPayment + platformDiscount - platformFee;
      if (beforePlatform < 0n) throw new AuthError(400, "invalid_amount");
      const orderNet = reverseOrderRatio ? roundHalfUp(beforePlatform, reverseOrderRatio) : beforePlatform;
      subtotal = orderNet + orderDiscount - shipping;
    }
    safeMinorUnits(subtotal);
    items.push({
      beneficiary_id: null,
      title,
      category_id: readText(category, "category_id"),
      accounting_type: type,
      createAsset,
      claim: { consumable_id: input.consumable_id, new_consumable_name: input.new_consumable_name },
      quantity: Number(readAmount(input.quantity ?? 1, 1, 1_000_000)),
      gross: subtotal,
      is_estimated: defaultEstimated,
      note: null,
    });
  }

  const itemIds = generateOrderedIds(items.length);
  const weights = items.map((item) => item.gross);
  const totalGross = weights.reduce((sum, gross) => sum + gross, 0n);
  if (subtotal !== null && subtotal !== totalGross) throw new AuthError(400, "subtotal_mismatch");
  if (orderDiscount > totalGross) throw new AuthError(400, "invalid_order_discount");

  const discounts = allocateMinorUnits(orderDiscount, weights, itemIds);
  const shippingShares = allocateMinorUnits(shipping, weights, itemIds);
  const orderNet = totalGross - orderDiscount + shipping;
  safeMinorUnits(orderNet);

  const paymentRatio = readRatio(input.fx_rate_num, input.fx_rate_den);
  const actualBase =
    input.base_amount_cents != null
      ? readAmount(input.base_amount_cents)
      : paymentRatio === null &&
          legInputTotals?.funding.length &&
          legInputTotals.funding.every((leg) => leg.base_amount_cents !== null)
        ? legInputTotals.funding.reduce((sum, leg) => sum + BigInt(leg.base_amount_cents!), 0n)
        : null;
  const sameCurrency = paymentCurrency === space.base_currency;

  if (existingPayment) {
    if (existingPayment.reconcile_status === "draft_import") {
      throw new AuthError(409, "combined_payment_mismatch");
    }
    if (
      (funding !== null && existingPayment.amount_cents > 0 && existingPayment.funding_account_id !== funding) ||
      existingPayment.currency !== paymentCurrency ||
      (explicitPayer !== null && existingPayment.payer_user_id !== explicitPayer) ||
      (paidOn !== null && existingPayment.paid_on !== paidOn) ||
      platformDiscount !== BigInt(existingPayment.platform_discount_cents) ||
      (explicitPlatformFee !== null && explicitPlatformFee !== BigInt(existingPayment.platform_fee_cents))
    ) {
      throw new AuthError(409, "combined_payment_mismatch");
    }

    const existingAmount = BigInt(existingPayment.amount_cents);
    const existingBase = BigInt(existingPayment.base_amount_cents);
    if (sameCurrency && (paymentRatio || (actualBase !== null && actualBase !== (suppliedPayment ?? existingAmount)))) {
      throw new AuthError(400, "invalid_fx_conversion");
    }
    if (suppliedPayment !== null && suppliedPayment !== existingAmount) {
      throw new AuthError(409, "combined_payment_mismatch");
    }
    if (actualBase !== null && actualBase !== existingBase) {
      throw new AuthError(409, "combined_payment_mismatch");
    }
    if (actualBase === null && paymentRatio !== null) {
      if (roundHalfUp(existingAmount, paymentRatio) !== existingBase) {
        throw new AuthError(409, "combined_payment_mismatch");
      }
      if (
        existingPayment.fx_rate_num !== null &&
        existingPayment.fx_rate_den !== null &&
        paymentRatio.num * BigInt(existingPayment.fx_rate_den) !== BigInt(existingPayment.fx_rate_num) * paymentRatio.den
      ) {
        throw new AuthError(409, "combined_payment_mismatch");
      }
    }

    return {
      funding,
      channel,
      payer,
      merchant,
      externalPaymentNo,
      externalOrderNo,
      note,
      paidOn: existingPayment.paid_on,
      orderedOn,
      payment: {
        currency: existingPayment.currency,
        base_currency: space.base_currency,
        amount: existingAmount,
        base: existingBase,
        fx_rate_num: existingPayment.fx_rate_num,
        fx_rate_den: existingPayment.fx_rate_den,
        fx_source: toPublicFxSource(existingPayment.fx_source),
        platformDiscount,
        platformFee,
      },
      order: { currency: orderCurrency, orderRatio, subtotal: totalGross, orderDiscount, shipping },
      items: items.map((item, index) => ({
        id: itemIds[index]!,
        title: item.title,
        category_id: item.category_id,
        beneficiary_id: item.beneficiary_id,
        accounting_type: item.accounting_type,
        claim: item.claim,
        createAsset: item.createAsset,
        quantity: item.quantity,
        gross: item.gross,
        allocatedDiscount: discounts[index]!,
        allocatedShipping: shippingShares[index]!,
        is_estimated: item.is_estimated,
        note: item.note,
      })),
    };
  }

  const singleOrderExpected = computeExpectedPayment(
    [{ id: "new", currency: orderCurrency, orderRatio, subtotal: totalGross, orderDiscount, shipping }],
    platformDiscount,
    platformFee,
  );
  const payment = suppliedPayment ?? singleOrderExpected;
  safeMinorUnits(payment);

  if (sameCurrency && (paymentRatio || (actualBase !== null && actualBase !== payment))) {
    throw new AuthError(400, "invalid_fx_conversion");
  }
  if (!sameCurrency && actualBase === null && !paymentRatio) {
    throw new AuthError(400, "invalid_fx_conversion");
  }
  const appliedRatio = actualBase === null ? paymentRatio : null;
  const base = appliedRatio ? roundHalfUp(payment, appliedRatio) : actualBase ?? payment;
  safeMinorUnits(base);
  if (payment === 0n && base > 0n) throw new AuthError(400, "invalid_fx_conversion");
  const fxSource: "same_currency" | "actual_settlement" | "explicit_rate" =
    sameCurrency ? "same_currency" : actualBase !== null ? "actual_settlement" : "explicit_rate";

  return {
    funding,
    channel,
    payer,
    merchant,
    externalPaymentNo,
    externalOrderNo,
    note,
    paidOn,
    orderedOn,
    payment: {
      currency: paymentCurrency,
      base_currency: space.base_currency,
      amount: payment,
      base,
      fx_rate_num: appliedRatio ? Number(appliedRatio.num) : null,
      fx_rate_den: appliedRatio ? Number(appliedRatio.den) : null,
      fx_source: fxSource,
      platformDiscount,
      platformFee,
    },
    order: { currency: orderCurrency, orderRatio, subtotal: totalGross, orderDiscount, shipping },
    items: items.map((item, index) => ({
      id: itemIds[index]!,
      title: item.title,
      category_id: item.category_id,
      beneficiary_id: item.beneficiary_id,
      accounting_type: item.accounting_type,
      claim: item.claim,
      createAsset: item.createAsset,
      quantity: item.quantity,
      gross: item.gross,
      allocatedDiscount: discounts[index]!,
      allocatedShipping: shippingShares[index]!,
      is_estimated: item.is_estimated,
      note: item.note,
    })),
  };
}

type OrderPlan = ReturnType<typeof planOrderInput>;

export type PurchaseResult = {
  space_id: string;
  combined_payment: boolean;
  reallocated_order_count: number;
  payment: {
    id: string;
    settlement_role: SettlementRole;
    detail_status: DetailStatus;
    beneficiary_id: string | null;
    promo_unsplit: boolean;
    payment_legs: Omit<PaymentLeg, "label">[];
    funding_account_id: string | null;
    channel_account_id: string | null;
    payer_user_id: string;
    currency: string;
    base_currency: string;
    amount_cents: number;
    base_amount_cents: number;
    fx_rate_num: number | null;
    fx_rate_den: number | null;
    fx_source: "same_currency" | "actual_settlement" | "explicit_rate";
    platform_discount_cents: number;
    platform_fee_cents: number;
    reconcile_status: PurchaseStatus;
    paid_at: string;
    paid_on: string;
    version: number;
  };
  order: {
    id: string;
    payment_id: string;
    currency: string;
    order_to_payment_rate_num: number | null;
    order_to_payment_rate_den: number | null;
    subtotal_cents: number;
    order_discount_cents: number;
    shipping_cents: number;
    allocated_payment_cents: number;
    allocated_base_cents: number;
    ordered_on: string;
    reconcile_status: PurchaseStatus;
  };
  items: Array<{
    id: string;
    order_id: string;
    category_id: string;
    beneficiary_id: string | null;
    accounting_type: (typeof ACCOUNTING_TYPES)[number];
    quantity: number;
    gross_order_cents: number;
    allocated_discount_cents: number;
    allocated_shipping_cents: number;
    allocated_order_cents: number;
    allocated_payment_cents: number;
    allocated_base_cents: number;
    allocation_frozen: boolean;
    is_estimated: boolean;
    reconcile_status: PurchaseStatus;
  }>;
};

function assertPurchaseReferencesInTx(
  db: LedgerDb,
  spaceId: string,
  purchase: OrderPlan,
  categoryIds: string[],
  fundingIds: string[],
  beneficiaryIds: string[],
): void {
  const accountLookupIds = [...fundingIds, ...(purchase.channel ? [purchase.channel] : [])];
  const accounts = accountLookupIds.length
    ? db.all<{ id: string; account_kind: string; is_archived: number }>(
        `SELECT id, account_kind, is_archived FROM accounts
         WHERE space_id = ? AND id IN (${accountLookupIds.map(() => "?").join(", ")})`,
        spaceId,
        ...accountLookupIds,
      )
    : [];

  if (purchase.channel) {
    const channel = accounts.find((a) => a.id === purchase.channel);
    if (!channel) throw new AuthError(404, "account_not_found");
    if (channel.account_kind !== "payment_channel") throw new AuthError(400, "payment_channel_required");
    if (channel.is_archived) throw new AuthError(409, "account_archived");
  }
  for (const id of fundingIds) {
    const account = accounts.find((a) => a.id === id);
    if (!account) throw new AuthError(404, "account_not_found");
    if (account.account_kind !== "funding_account") throw new AuthError(400, "funding_account_required");
    if (account.is_archived) throw new AuthError(409, "account_archived");
  }
  if (beneficiaryIds.length) {
    const count = db.value<number>(
      `SELECT COUNT(*) AS n FROM beneficiaries WHERE space_id = ? AND id IN (${beneficiaryIds.map(() => "?").join(", ")})`,
      "n",
      spaceId,
      ...beneficiaryIds,
    );
    if (count !== beneficiaryIds.length) throw new AuthError(400, "invalid_beneficiary_id");
  }
  const catCount = db.value<number>(
    `SELECT COUNT(*) AS n FROM categories
     WHERE space_id = ? AND id IN (${categoryIds.map(() => "?").join(", ")}) AND is_archived = 0 AND direction = 'expense'`,
    "n",
    spaceId,
    ...categoryIds,
  );
  if (catCount !== categoryIds.length) throw new AuthError(404, "category_not_found");

  const payer = db.get("SELECT 1 FROM space_members WHERE space_id = ? AND user_id = ?", spaceId, purchase.payer);
  if (!payer) throw new AuthError(403, "payer_membership_required");
}

function loadExistingPaymentByExternalNo(
  db: LedgerDb,
  spaceId: string,
  channelAccountId: string | null,
  externalPaymentNo: string,
): ExistingPaymentRow | undefined {
  return db.get<ExistingPaymentRow>(
    `SELECT id, funding_account_id, channel_account_id, payer_user_id, currency,
            amount_cents, base_amount_cents, fx_rate_num, fx_rate_den, fx_source,
            platform_discount_cents, platform_fee_cents, paid_at, paid_on,
            reconcile_status, version, settlement_role, beneficiary_id, detail_status, promo_unsplit
     FROM payments
     WHERE space_id = ?
       AND COALESCE(channel_account_id, '') = COALESCE(?, '')
       AND external_payment_no = ?`,
    spaceId,
    channelAccountId,
    externalPaymentNo,
  );
}

export function recordPurchase(ctx: ActorContext, input: Record<string, unknown>) {
  validateFields(input, Object.keys(purchaseInputSchema.properties));
  const idempotencyKey = parseIdempotencyKey(input.idempotency_key);
  const { db, clock, userId } = ctx;
  const explicitLegs = parsePaymentLegs(input.payment_legs);
  const requestedStatus =
    input.reconcile_status === undefined
      ? null
      : readEnum(input.reconcile_status, ["reconciled", "needs_review", "draft_import"], "reconcile_status");
  const { space_id, idempotency_key: _ik, ...canonicalPayload } = input;
  const space = resolveActiveSpace(db, userId, space_id);

  try {
    const command = executeIdempotentCommand<PurchaseResult>({
      db,
      clock,
      spaceId: space.id,
      scope: "record_purchase",
      idempotencyKey,
      actorUserId: userId,
      credentialNamespace: ctx.credentialNamespace,
      canonicalPayload,
      verifyAccess: () => {
        ctx.assertCredential();
        assertSpaceWrite(db, space.id, userId);
      },
      run: () => {
        const liveSpace = resolveActiveSpace(db, userId, space.id);
        const channel = readOptionalText(input.channel_account_id, "channel_account_id");
        const externalPaymentNo = readOptionalText(input.external_payment_no, "external_payment_no");
        const existingPayment = externalPaymentNo
          ? loadExistingPaymentByExternalNo(db, liveSpace.id, channel, externalPaymentNo) ?? null
          : null;

        const attribution: PaymentAttribution = {
          settlement_role:
            input.settlement_role === undefined
              ? existingPayment?.settlement_role ?? "self"
              : readEnum(input.settlement_role, SETTLEMENT_ROLES, "settlement_role"),
          detail_status:
            input.detail_status === undefined
              ? existingPayment?.detail_status ?? "detailed"
              : readEnum(input.detail_status, DETAIL_STATUSES, "detail_status"),
          beneficiary_id:
            input.beneficiary_id === undefined
              ? existingPayment?.beneficiary_id ?? null
              : readOptionalText(input.beneficiary_id, "beneficiary_id"),
          promo_unsplit: readOptionalBoolean(input.promo_unsplit, existingPayment?.promo_unsplit === 1),
        };
        if (
          existingPayment &&
          (attribution.settlement_role !== existingPayment.settlement_role ||
            attribution.detail_status !== existingPayment.detail_status ||
            attribution.beneficiary_id !== existingPayment.beneficiary_id ||
            attribution.promo_unsplit !== (existingPayment.promo_unsplit === 1) ||
            requestedStatus === "draft_import")
        ) {
          throw new AuthError(409, "combined_payment_mismatch");
        }

        const defaultCategory =
          attribution.detail_status === "summary_only" && attribution.beneficiary_id
            ? db.value<string | null>(
                "SELECT default_category_id FROM beneficiaries WHERE space_id = ? AND id = ?",
                "default_category_id",
                liveSpace.id,
                attribution.beneficiary_id,
              ) ?? null
            : null;

        const purchase = planOrderInput(input, liveSpace, userId, existingPayment, explicitLegs, defaultCategory);
        const legArgs = {
          explicit: explicitLegs,
          account: purchase.funding,
          amount: purchase.payment.amount,
          base: purchase.payment.base,
          discount: purchase.payment.platformDiscount,
          sameCurrency: purchase.payment.currency === liveSpace.base_currency,
          allowMissingFunding: true,
        };
        const storedLegs = existingPayment
          ? loadPaymentLegs(db, liveSpace.id, [existingPayment.id]).get(existingPayment.id) ?? []
          : null;
        const legs = storedLegs ?? buildPaymentLegs(legArgs);
        if (storedLegs && explicitLegs && JSON.stringify(buildPaymentLegs(legArgs)) !== JSON.stringify(storedLegs)) {
          throw new AuthError(409, "combined_payment_mismatch");
        }

        const { fundingAccountId, funding } = legTotals(legs);
        const missingFunding = !funding.length && purchase.payment.amount > 0n;
        const paymentStatus = (allocation: ReconcileStatus): PurchaseStatus =>
          requestedStatus === "draft_import"
            ? "draft_import"
            : missingFunding || requestedStatus === "needs_review"
              ? "needs_review"
              : allocation;
        const detailStatus = (allocation: ReconcileStatus): PurchaseStatus =>
          requestedStatus === "draft_import" ? "draft_import" : allocation;

        const fundingIds = [
          ...new Set([
            ...funding.map((leg) => leg.funding_account_id!),
            ...(purchase.funding ? [purchase.funding] : []),
          ]),
        ];
        const beneficiaryIds = [
          ...new Set(
            [attribution.beneficiary_id, ...purchase.items.map((item) => item.beneficiary_id)].filter(
              (id): id is string => id !== null,
            ),
          ),
        ];
        const categoryIds = [...new Set(purchase.items.map((item) => item.category_id))];

        assertPurchaseReferencesInTx(db, liveSpace.id, purchase, categoryIds, fundingIds, beneficiaryIds);
        assertFundingAccountsActiveInTx(db, liveSpace.id, fundingIds);

        const now = clock.now();
        const nowIso = normalizeUtcTimestamp(now);
        const today = formatDateInTimeZone(now, liveSpace.timezone);
        const newOrderId = crypto.randomUUID();
        const orderedOn = purchase.orderedOn ?? today;

        const newOrderInput: ReallocationOrderInput = {
          id: newOrderId,
          currency: purchase.order.currency,
          orderRatio: purchase.order.orderRatio,
          subtotal: purchase.order.subtotal,
          orderDiscount: purchase.order.orderDiscount,
          shipping: purchase.order.shipping,
        };

        const newItemInputs: ReallocationItemInput[] = purchase.items.map((item) => ({
          id: item.id,
          orderId: newOrderId,
          grossOrder: item.gross,
          allocatedDiscount: item.allocatedDiscount,
          allocatedShipping: item.allocatedShipping,
          allocatedOrder: 0n,
          allocatedPayment: 0n,
          allocatedBase: 0n,
          allocationFrozen: false,
          isEstimated: item.is_estimated,
        }));

        const publicLegs = legs.map(({ label: _label, ...leg }) => leg);

        if (!existingPayment) {
          const allocation = reallocatePaymentItems({
            paymentAmount: purchase.payment.amount,
            paymentBaseAmount: purchase.payment.base,
            paymentCurrency: purchase.payment.currency,
            spaceBaseCurrency: liveSpace.base_currency,
            platformDiscount: purchase.payment.platformDiscount,
            platformFee: purchase.payment.platformFee,
            orders: [newOrderInput],
            items: newItemInputs,
          });

          if (
            paymentStatus(allocation.reconcileStatus) === "reconciled" &&
            purchase.payment.amount === 0n &&
            !legs.length &&
            newItemInputs.some((item) => item.grossOrder > 0n)
          ) {
            throw new AuthError(400, "zero_payment_requires_coverage");
          }

          const paymentId = crypto.randomUUID();
          const orderAlloc = allocation.orders[0]!;
          const itemAllocById = new Map(allocation.items.map((item) => [item.id, item]));

          const paymentSummary = {
            id: paymentId,
            funding_account_id: fundingAccountId,
            ...attribution,
            payment_legs: publicLegs,
            channel_account_id: purchase.channel,
            payer_user_id: purchase.payer,
            currency: purchase.payment.currency,
            base_currency: liveSpace.base_currency,
            amount_cents: safeMinorUnits(purchase.payment.amount),
            base_amount_cents: safeMinorUnits(purchase.payment.base),
            fx_rate_num: purchase.payment.fx_rate_num,
            fx_rate_den: purchase.payment.fx_rate_den,
            fx_source: purchase.payment.fx_source,
            platform_discount_cents: safeMinorUnits(purchase.payment.platformDiscount),
            platform_fee_cents: safeMinorUnits(purchase.payment.platformFee),
            reconcile_status: paymentStatus(allocation.reconcileStatus),
            paid_at: nowIso,
            paid_on: purchase.paidOn ?? today,
            version: 1,
          };

          const orderSummary = {
            id: newOrderId,
            payment_id: paymentId,
            currency: purchase.order.currency,
            order_to_payment_rate_num: purchase.order.orderRatio ? Number(purchase.order.orderRatio.num) : null,
            order_to_payment_rate_den: purchase.order.orderRatio ? Number(purchase.order.orderRatio.den) : null,
            subtotal_cents: safeMinorUnits(purchase.order.subtotal),
            order_discount_cents: safeMinorUnits(purchase.order.orderDiscount),
            shipping_cents: safeMinorUnits(purchase.order.shipping),
            allocated_payment_cents: safeMinorUnits(orderAlloc.allocatedPayment),
            allocated_base_cents: safeMinorUnits(orderAlloc.allocatedBase),
            ordered_on: orderedOn,
            reconcile_status: detailStatus(allocation.reconcileStatus),
          };

          const itemsSummary = purchase.items.map((item) => {
            const allocated = itemAllocById.get(item.id)!;
            return {
              id: item.id,
              order_id: newOrderId,
              category_id: item.category_id,
              beneficiary_id: item.beneficiary_id ?? attribution.beneficiary_id,
              accounting_type: item.accounting_type,
              quantity: item.quantity,
              gross_order_cents: safeMinorUnits(item.gross),
              allocated_discount_cents: safeMinorUnits(item.allocatedDiscount),
              allocated_shipping_cents: safeMinorUnits(item.allocatedShipping),
              allocated_order_cents: safeMinorUnits(allocated.allocatedOrder),
              allocated_payment_cents: safeMinorUnits(allocated.allocatedPayment),
              allocated_base_cents: safeMinorUnits(allocated.allocatedBase),
              allocation_frozen: false,
              is_estimated: item.is_estimated,
              reconcile_status: detailStatus(allocation.reconcileStatus),
            };
          });

          db.run(
            `INSERT INTO payments (
               id, space_id, funding_account_id, channel_account_id, payer_user_id, external_payment_no,
               idempotency_key, currency, amount_cents, base_amount_cents, fx_rate_num, fx_rate_den,
               fx_source, platform_discount_cents, platform_fee_cents, paid_at, paid_on,
               reconcile_status, created_by_user_id, created_at, updated_at,
               settlement_role, beneficiary_id, detail_status, promo_unsplit
             ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
            paymentId,
            liveSpace.id,
            paymentSummary.funding_account_id,
            paymentSummary.channel_account_id,
            paymentSummary.payer_user_id,
            purchase.externalPaymentNo,
            idempotencyKey,
            paymentSummary.currency,
            paymentSummary.amount_cents,
            paymentSummary.base_amount_cents,
            paymentSummary.fx_rate_num,
            paymentSummary.fx_rate_den,
            paymentSummary.fx_source === "explicit_rate" ? "manual_ratio" : paymentSummary.fx_source,
            paymentSummary.platform_discount_cents,
            paymentSummary.platform_fee_cents,
            paymentSummary.paid_at,
            paymentSummary.paid_on,
            paymentSummary.reconcile_status,
            userId,
            nowIso,
            nowIso,
            attribution.settlement_role,
            attribution.beneficiary_id,
            attribution.detail_status,
            Number(attribution.promo_unsplit),
          );

          insertPaymentLegsInTx(db, liveSpace.id, paymentId, legs, nowIso);

          db.run(
            `INSERT INTO orders (
               id, space_id, payment_id, merchant_name, external_order_no, currency, order_to_payment_rate_num,
               order_to_payment_rate_den, subtotal_cents, order_discount_cents, shipping_cents,
               allocated_payment_cents, allocated_base_cents, ordered_on, reconcile_status, note, created_at, updated_at
             ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
            orderSummary.id,
            liveSpace.id,
            paymentId,
            purchase.merchant,
            purchase.externalOrderNo,
            orderSummary.currency,
            orderSummary.order_to_payment_rate_num,
            orderSummary.order_to_payment_rate_den,
            orderSummary.subtotal_cents,
            orderSummary.order_discount_cents,
            orderSummary.shipping_cents,
            orderSummary.allocated_payment_cents,
            orderSummary.allocated_base_cents,
            orderSummary.ordered_on,
            orderSummary.reconcile_status,
            purchase.note,
            nowIso,
            nowIso,
          );

          for (let index = 0; index < itemsSummary.length; index += 1) {
            const item = itemsSummary[index]!;
            const src = purchase.items[index]!;
            db.run(
              `INSERT INTO order_items (
                 id, space_id, order_id, title, category_id, accounting_type, quantity, gross_order_cents,
                 allocated_discount_cents, allocated_shipping_cents, allocated_order_cents, allocated_payment_cents,
                 allocated_base_cents, is_estimated, reconcile_status, note, created_at, updated_at, beneficiary_id
               ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
              item.id,
              liveSpace.id,
              orderSummary.id,
              src.title,
              item.category_id,
              item.accounting_type,
              item.quantity,
              item.gross_order_cents,
              item.allocated_discount_cents,
              item.allocated_shipping_cents,
              item.allocated_order_cents,
              item.allocated_payment_cents,
              item.allocated_base_cents,
              Number(item.is_estimated),
              item.reconcile_status,
              src.note,
              nowIso,
              nowIso,
              src.beneficiary_id,
            );
            if (src.claim.consumable_id !== undefined || src.claim.new_consumable_name !== undefined) {
              claimInTx(db, liveSpace.id, [item.id], src.claim, nowIso);
            }
            if (src.createAsset && item.accounting_type === "asset_purchase") {
              registerAssetInTx(db, liveSpace.id, item.id, nowIso);
            }
          }

          assertPaymentFundingConservedInTx(db, liveSpace.id, paymentId);
          db.run(
            "UPDATE spaces SET base_currency_locked = 1, updated_at = ? WHERE id = ? AND base_currency_locked = 0",
            nowIso,
            liveSpace.id,
          );

          const result: PurchaseResult = {
            space_id: liveSpace.id,
            combined_payment: false,
            reallocated_order_count: 1,
            payment: paymentSummary,
            order: orderSummary,
            items: itemsSummary,
          };
          return { resourceId: paymentId, result };
        }

        // Combined payment path
        const existingOrders = db.all<ExistingOrderRow>(
          `SELECT id, external_order_no, currency, order_to_payment_rate_num, order_to_payment_rate_den,
                  subtotal_cents, order_discount_cents, shipping_cents, allocated_payment_cents,
                  allocated_base_cents, reconcile_status
           FROM orders WHERE space_id = ? AND payment_id = ? ORDER BY id ASC`,
          liveSpace.id,
          existingPayment.id,
        );
        const existingItems = db.all<ExistingOrderItemRow>(
          `SELECT oi.id, oi.order_id, oi.gross_order_cents, oi.allocated_discount_cents,
                  oi.allocated_shipping_cents, oi.allocated_order_cents, oi.allocated_payment_cents,
                  oi.allocated_base_cents, oi.allocation_frozen, oi.is_estimated, oi.reconcile_status
           FROM order_items oi
           JOIN orders o ON o.space_id = oi.space_id AND o.id = oi.order_id
           WHERE oi.space_id = ? AND o.payment_id = ? ORDER BY oi.id ASC`,
          liveSpace.id,
          existingPayment.id,
        );

        if (
          purchase.externalOrderNo !== null &&
          existingOrders.some((order) => order.external_order_no === purchase.externalOrderNo)
        ) {
          throw new AuthError(409, "external_order_already_recorded");
        }

        const allOrderInputs: ReallocationOrderInput[] = [
          ...existingOrders.map((order) => ({
            id: order.id,
            currency: order.currency,
            orderRatio:
              order.order_to_payment_rate_num !== null && order.order_to_payment_rate_den !== null
                ? { num: BigInt(order.order_to_payment_rate_num), den: BigInt(order.order_to_payment_rate_den) }
                : null,
            subtotal: BigInt(order.subtotal_cents),
            orderDiscount: BigInt(order.order_discount_cents),
            shipping: BigInt(order.shipping_cents),
          })),
          newOrderInput,
        ];

        const allItemInputs: ReallocationItemInput[] = [
          ...existingItems.map((item) => ({
            id: item.id,
            orderId: item.order_id,
            grossOrder: BigInt(item.gross_order_cents),
            allocatedDiscount: BigInt(item.allocated_discount_cents),
            allocatedShipping: BigInt(item.allocated_shipping_cents),
            allocatedOrder: BigInt(item.allocated_order_cents),
            allocatedPayment: BigInt(item.allocated_payment_cents),
            allocatedBase: BigInt(item.allocated_base_cents),
            allocationFrozen: item.allocation_frozen === 1,
            isEstimated: item.is_estimated === 1,
          })),
          ...newItemInputs,
        ];

        const allocation = reallocatePaymentItems({
          paymentAmount: purchase.payment.amount,
          paymentBaseAmount: purchase.payment.base,
          paymentCurrency: purchase.payment.currency,
          spaceBaseCurrency: liveSpace.base_currency,
          platformDiscount: purchase.payment.platformDiscount,
          platformFee: purchase.payment.platformFee,
          orders: allOrderInputs,
          items: allItemInputs,
        });

        if (
          paymentStatus(allocation.reconcileStatus) === "reconciled" &&
          purchase.payment.amount === 0n &&
          !legs.length &&
          allItemInputs.some((item) => item.grossOrder > 0n)
        ) {
          throw new AuthError(400, "zero_payment_requires_coverage");
        }

        const orderAllocById = new Map(allocation.orders.map((order) => [order.id, order]));
        const itemAllocById = new Map(allocation.items.map((item) => [item.id, item]));
        const nextVersion = existingPayment.version + 1;
        const newOrderAlloc = orderAllocById.get(newOrderId)!;

        const paymentSummary = {
          id: existingPayment.id,
          funding_account_id: existingPayment.funding_account_id,
          ...attribution,
          payment_legs: publicLegs,
          channel_account_id: existingPayment.channel_account_id,
          payer_user_id: existingPayment.payer_user_id ?? purchase.payer,
          currency: existingPayment.currency,
          base_currency: liveSpace.base_currency,
          amount_cents: existingPayment.amount_cents,
          base_amount_cents: existingPayment.base_amount_cents,
          fx_rate_num: existingPayment.fx_rate_num,
          fx_rate_den: existingPayment.fx_rate_den,
          fx_source: toPublicFxSource(existingPayment.fx_source),
          platform_discount_cents: existingPayment.platform_discount_cents,
          platform_fee_cents: existingPayment.platform_fee_cents,
          reconcile_status: paymentStatus(allocation.reconcileStatus),
          paid_at: existingPayment.paid_at,
          paid_on: existingPayment.paid_on,
          version: nextVersion,
        };

        const orderSummary = {
          id: newOrderId,
          payment_id: existingPayment.id,
          currency: purchase.order.currency,
          order_to_payment_rate_num: purchase.order.orderRatio ? Number(purchase.order.orderRatio.num) : null,
          order_to_payment_rate_den: purchase.order.orderRatio ? Number(purchase.order.orderRatio.den) : null,
          subtotal_cents: safeMinorUnits(purchase.order.subtotal),
          order_discount_cents: safeMinorUnits(purchase.order.orderDiscount),
          shipping_cents: safeMinorUnits(purchase.order.shipping),
          allocated_payment_cents: safeMinorUnits(newOrderAlloc.allocatedPayment),
          allocated_base_cents: safeMinorUnits(newOrderAlloc.allocatedBase),
          ordered_on: orderedOn,
          reconcile_status: detailStatus(allocation.reconcileStatus),
        };

        const itemsSummary = purchase.items.map((item) => {
          const allocated = itemAllocById.get(item.id)!;
          return {
            id: item.id,
            order_id: newOrderId,
            category_id: item.category_id,
            beneficiary_id: item.beneficiary_id ?? attribution.beneficiary_id,
            accounting_type: item.accounting_type,
            quantity: item.quantity,
            gross_order_cents: safeMinorUnits(item.gross),
            allocated_discount_cents: safeMinorUnits(item.allocatedDiscount),
            allocated_shipping_cents: safeMinorUnits(item.allocatedShipping),
            allocated_order_cents: safeMinorUnits(allocated.allocatedOrder),
            allocated_payment_cents: safeMinorUnits(allocated.allocatedPayment),
            allocated_base_cents: safeMinorUnits(allocated.allocatedBase),
            allocation_frozen: false,
            is_estimated: item.is_estimated,
            reconcile_status: detailStatus(allocation.reconcileStatus),
          };
        });

        db.run(
          `UPDATE payments SET version = ?, reconcile_status = ?, updated_at = ?
           WHERE space_id = ? AND id = ?`,
          nextVersion,
          paymentSummary.reconcile_status,
          nowIso,
          liveSpace.id,
          existingPayment.id,
        );

        db.run(
          `INSERT INTO orders (
             id, space_id, payment_id, merchant_name, external_order_no, currency, order_to_payment_rate_num,
             order_to_payment_rate_den, subtotal_cents, order_discount_cents, shipping_cents,
             allocated_payment_cents, allocated_base_cents, ordered_on, reconcile_status, note, created_at, updated_at
           ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
          orderSummary.id,
          liveSpace.id,
          existingPayment.id,
          purchase.merchant,
          purchase.externalOrderNo,
          orderSummary.currency,
          orderSummary.order_to_payment_rate_num,
          orderSummary.order_to_payment_rate_den,
          orderSummary.subtotal_cents,
          orderSummary.order_discount_cents,
          orderSummary.shipping_cents,
          orderSummary.allocated_payment_cents,
          orderSummary.allocated_base_cents,
          orderSummary.ordered_on,
          orderSummary.reconcile_status,
          purchase.note,
          nowIso,
          nowIso,
        );

        for (let index = 0; index < itemsSummary.length; index += 1) {
          const item = itemsSummary[index]!;
          const src = purchase.items[index]!;
          db.run(
            `INSERT INTO order_items (
               id, space_id, order_id, title, category_id, accounting_type, quantity, gross_order_cents,
               allocated_discount_cents, allocated_shipping_cents, allocated_order_cents, allocated_payment_cents,
               allocated_base_cents, is_estimated, reconcile_status, note, created_at, updated_at, beneficiary_id
             ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
            item.id,
            liveSpace.id,
            orderSummary.id,
            src.title,
            item.category_id,
            item.accounting_type,
            item.quantity,
            item.gross_order_cents,
            item.allocated_discount_cents,
            item.allocated_shipping_cents,
            item.allocated_order_cents,
            item.allocated_payment_cents,
            item.allocated_base_cents,
            Number(item.is_estimated),
            item.reconcile_status,
            src.note,
            nowIso,
            nowIso,
            src.beneficiary_id,
          );
          if (src.claim.consumable_id !== undefined || src.claim.new_consumable_name !== undefined) {
            claimInTx(db, liveSpace.id, [item.id], src.claim, nowIso);
          }
          if (src.createAsset && item.accounting_type === "asset_purchase") {
            registerAssetInTx(db, liveSpace.id, item.id, nowIso);
          }
        }

        for (const existingOrder of existingOrders) {
          const nextOrderAlloc = orderAllocById.get(existingOrder.id)!;
          const nextPay = safeMinorUnits(nextOrderAlloc.allocatedPayment);
          const nextBase = safeMinorUnits(nextOrderAlloc.allocatedBase);
          if (
            existingOrder.allocated_payment_cents !== nextPay ||
            existingOrder.allocated_base_cents !== nextBase ||
            existingOrder.reconcile_status !== allocation.reconcileStatus
          ) {
            db.run(
              `UPDATE orders
               SET allocated_payment_cents = ?, allocated_base_cents = ?, reconcile_status = ?,
                   version = version + 1, updated_at = ?
               WHERE space_id = ? AND id = ?`,
              nextPay,
              nextBase,
              allocation.reconcileStatus,
              nowIso,
              liveSpace.id,
              existingOrder.id,
            );
          }
        }

        for (const existingItem of existingItems) {
          if (existingItem.allocation_frozen === 1) {
            if (existingItem.reconcile_status !== allocation.reconcileStatus) {
              db.run(
                `UPDATE order_items SET reconcile_status = ?, version = version + 1, updated_at = ?
                 WHERE space_id = ? AND id = ? AND allocation_frozen = 1`,
                allocation.reconcileStatus,
                nowIso,
                liveSpace.id,
                existingItem.id,
              );
            }
            continue;
          }
          const nextItemAlloc = itemAllocById.get(existingItem.id)!;
          const nextOrder = safeMinorUnits(nextItemAlloc.allocatedOrder);
          const nextPay = safeMinorUnits(nextItemAlloc.allocatedPayment);
          const nextBase = safeMinorUnits(nextItemAlloc.allocatedBase);
          if (
            existingItem.allocated_order_cents !== nextOrder ||
            existingItem.allocated_payment_cents !== nextPay ||
            existingItem.allocated_base_cents !== nextBase ||
            existingItem.reconcile_status !== allocation.reconcileStatus
          ) {
            db.run(
              `UPDATE order_items
               SET allocated_order_cents = ?, allocated_payment_cents = ?, allocated_base_cents = ?,
                   reconcile_status = ?, version = version + 1, updated_at = ?
               WHERE space_id = ? AND id = ? AND allocation_frozen = 0`,
              nextOrder,
              nextPay,
              nextBase,
              allocation.reconcileStatus,
              nowIso,
              liveSpace.id,
              existingItem.id,
            );
          }
        }

        assertPaymentFundingConservedInTx(db, liveSpace.id, existingPayment.id);

        const result: PurchaseResult = {
          space_id: liveSpace.id,
          combined_payment: true,
          reallocated_order_count: allOrderInputs.length,
          payment: paymentSummary,
          order: orderSummary,
          items: itemsSummary,
        };
        return { resourceId: existingPayment.id, result };
      },
    });
    return { ...command.result, idempotent_replay: command.replayed };
  } catch (error) {
    if (isOrderExternalUniqueError(error)) {
      throw new AuthError(409, "external_order_already_recorded");
    }
    throw error;
  }
}
