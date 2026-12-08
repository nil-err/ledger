import { AuthError } from "../auth/identity";
import { spaceWriteGuard } from "../auth/spaces";
import { formatDateInTimeZone, isValidCalendarDate, normalizeUtcTimestamp } from "../platform/clock";
import { batchGuardStatement, OptimisticLockConflictError, runWithOptimisticLockRetry } from "../platform/d1";
import { parseCurrency, resolveActiveSpace, type ActorContext, type ActiveSpace } from "./dictionaries";
import { executeIdempotentCommand, parseIdempotencyKey } from "./idempotency";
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
const id = { type: "string", minLength: 1, maxLength: 128 };
const name = { type: "string", minLength: 1, maxLength: 200 };
const noteField = { type: "string", maxLength: 500 };
const minorUnits = { type: "integer", minimum: 0, maximum: Number.MAX_SAFE_INTEGER };
const ratioUnits = { ...minorUnits, minimum: 1 };
const currencyCode = { type: "string", pattern: "^[A-Z]{3}$" };
const calendarDate = { type: "string", pattern: "^[0-9]{4}-[0-9]{2}-[0-9]{2}$" };
const accountingType = { type: "string", enum: [...ACCOUNTING_TYPES] };
const booleanFlag = { type: "boolean" };

const itemProperties = {
  title: name,
  category_id: id,
  accounting_type: accountingType,
  quantity: { type: "integer", minimum: 1, maximum: 1_000_000 },
  gross_order_cents: { ...minorUnits, description: "Whole Order Item gross in order minor units, including its quantity." },
  is_estimated: { ...booleanFlag, description: "Marks this Order Item as estimated without full line-item details." },
  note: noteField,
};

export const purchaseInputSchema = {
  type: "object",
  properties: {
    space_id: { ...id, description: "Defaults to the User's default Space." },
    idempotency_key: id,
    funding_account_id: id,
    channel_account_id: id,
    payer_user_id: { ...id, description: "Defaults to the calling User." },
    external_payment_no: id,
    external_order_no: id,
    merchant_name: name,
    title: { ...name, description: "Title for the default Order Item. Defaults to the merchant name." },
    category_id: { ...id, description: "Default Category for Order Items without an explicit Category." },
    accounting_type: { ...accountingType, description: "Default Accounting Type, normally daily_expense." },
    order_currency: { ...currencyCode, description: "Defaults to the Payment currency." },
    payment_currency: { ...currencyCode, description: "Defaults to the Space Base Currency (or existing Payment currency when combining)." },
    subtotal_cents: { ...minorUnits, description: "Order gross in order minor units. Must equal the sum of supplied Order Item gross amounts." },
    order_discount_cents: minorUnits,
    shipping_cents: minorUnits,
    platform_discount_cents: { ...minorUnits, description: "Discount in payment minor units." },
    platform_fee_cents: { ...minorUnits, description: "Fee in payment minor units." },
    amount_cents: { ...minorUnits, description: "Amount paid in payment minor units. Defaults to the converted Order net, adjusted for platform discounts and fees (or existing Payment amount when combining)." },
    base_amount_cents: { ...minorUnits, description: "Actual settlement in Space Base Currency minor units, when available." },
    fx_rate_num: { ...ratioUnits, description: "Payment-to-Base minor-unit ratio numerator." },
    fx_rate_den: ratioUnits,
    order_to_payment_rate_num: { ...ratioUnits, description: "Order-to-Payment minor-unit ratio numerator." },
    order_to_payment_rate_den: ratioUnits,
    paid_on: calendarDate,
    ordered_on: calendarDate,
    is_estimated: { ...booleanFlag, description: "Marks generated or supplied Order Items as estimated (flags needs_review)." },
    note: noteField,
    items: {
      type: "array",
      maxItems: MAX_ITEMS,
      items: {
        type: "object",
        properties: itemProperties,
        required: ["gross_order_cents"],
        additionalProperties: false,
      },
    },
  },
  required: ["idempotency_key", "funding_account_id", "merchant_name"],
  additionalProperties: false,
};

interface ExistingPaymentRow {
  id: string;
  funding_account_id: string;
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

function validateFields(value: unknown, properties: object): Record<string, unknown> {
  if (!value || typeof value !== "object" || Array.isArray(value) ||
      Object.keys(value).some((key) => !Object.hasOwn(properties, key))) {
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

function readOptionalBoolean(value: unknown, defaultValue: boolean): boolean {
  if (value === undefined) return defaultValue;
  if (typeof value !== "boolean") throw new AuthError(400, "invalid_is_estimated");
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

function errorMessageOf(error: unknown): string {
  if (error instanceof Error) {
    return error.cause instanceof Error ? `${error.message} | ${error.cause.message}` : error.message;
  }
  return String(error);
}

function isOrderExternalUniqueError(error: unknown): boolean {
  const msg = errorMessageOf(error);
  return msg.includes("UNIQUE constraint failed") && msg.includes("external_order_no");
}

function planOrderInput(
  input: Record<string, unknown>,
  space: ActiveSpace,
  userId: string,
  existingPayment: ExistingPaymentRow | null,
) {
  const merchant = readText(input.merchant_name, "merchant_name", 200);
  const title = readOptionalText(input.title, "title", 200) ?? merchant;
  const category = readOptionalText(input.category_id, "category_id");
  const type = readAccountingType(input.accounting_type ?? "daily_expense");
  const funding = readText(input.funding_account_id, "funding_account_id");
  const channel = readOptionalText(input.channel_account_id, "channel_account_id");
  const explicitPayer = readOptionalText(input.payer_user_id, "payer_user_id");
  const payer = explicitPayer ?? existingPayment?.payer_user_id ?? userId;
  const externalPaymentNo = readOptionalText(input.external_payment_no, "external_payment_no");
  const externalOrderNo = readOptionalText(input.external_order_no, "external_order_no");
  const note = readOptionalText(input.note, "note", 500);
  const paidOn = readDate(input.paid_on);
  const orderedOn = readDate(input.ordered_on);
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
  const explicitPlatformDiscount = input.platform_discount_cents === undefined
    ? null
    : readAmount(input.platform_discount_cents);
  const explicitPlatformFee = input.platform_fee_cents === undefined
    ? null
    : readAmount(input.platform_fee_cents);
  const platformDiscount = explicitPlatformDiscount ?? BigInt(existingPayment?.platform_discount_cents ?? 0);
  const platformFee = explicitPlatformFee ?? BigInt(existingPayment?.platform_fee_cents ?? 0);
  const suppliedPayment = input.amount_cents == null ? null : readAmount(input.amount_cents);
  let subtotal = input.subtotal_cents == null ? null : readAmount(input.subtotal_cents);

  const itemInputs = input.items ?? [];
  if (!Array.isArray(itemInputs) || itemInputs.length > MAX_ITEMS) {
    throw new AuthError(400, "invalid_items");
  }
  const items = itemInputs.map((value) => {
    const item = validateFields(value, itemProperties);
    return {
      title: readOptionalText(item.title, "title", 200) ?? title,
      category_id: readText(item.category_id ?? category, "category_id"),
      accounting_type: readAccountingType(item.accounting_type ?? type),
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
      title,
      category_id: readText(category, "category_id"),
      accounting_type: type,
      quantity: 1,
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
  const actualBase = input.base_amount_cents == null ? null : readAmount(input.base_amount_cents);
  const sameCurrency = paymentCurrency === space.base_currency;

  if (existingPayment) {
    if (existingPayment.reconcile_status === "draft_import") {
      throw new AuthError(409, "combined_payment_mismatch");
    }
    if (
      existingPayment.funding_account_id !== funding ||
      existingPayment.currency !== paymentCurrency ||
      (explicitPayer !== null && existingPayment.payer_user_id !== explicitPayer) ||
      (paidOn !== null && existingPayment.paid_on !== paidOn) ||
      (explicitPlatformDiscount !== null && explicitPlatformDiscount !== BigInt(existingPayment.platform_discount_cents)) ||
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
        paymentRatio.num * BigInt(existingPayment.fx_rate_den) !==
          BigInt(existingPayment.fx_rate_num) * paymentRatio.den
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
      order: {
        currency: orderCurrency,
        orderRatio,
        subtotal: totalGross,
        orderDiscount,
        shipping,
      },
      items: items.map((item, index) => ({
        id: itemIds[index]!,
        title: item.title,
        category_id: item.category_id,
        accounting_type: item.accounting_type,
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
    [{
      id: "new",
      currency: orderCurrency,
      orderRatio,
      subtotal: totalGross,
      orderDiscount,
      shipping,
    }],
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
  // Actual settlement takes precedence even when the caller supplies an indicative rate.
  const appliedRatio = actualBase === null ? paymentRatio : null;
  const base = appliedRatio ? roundHalfUp(payment, appliedRatio) : actualBase ?? payment;
  safeMinorUnits(base);
  if (payment === 0n && base > 0n) {
    throw new AuthError(400, "invalid_fx_conversion");
  }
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
    order: {
      currency: orderCurrency,
      orderRatio,
      subtotal: totalGross,
      orderDiscount,
      shipping,
    },
    items: items.map((item, index) => ({
      id: itemIds[index]!,
      title: item.title,
      category_id: item.category_id,
      accounting_type: item.accounting_type,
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
    funding_account_id: string;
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
    reconcile_status: ReconcileStatus;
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
    reconcile_status: ReconcileStatus;
  };
  items: Array<{
    id: string;
    order_id: string;
    category_id: string;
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
    reconcile_status: ReconcileStatus;
  }>;
};

async function checkPurchaseReferences(
  db: D1Database,
  spaceId: string,
  purchase: OrderPlan,
  categoryIds: string[],
  categorySlots: string,
) {
  const [accounts, categories, payer] = await Promise.all([
    db.prepare(
      `SELECT id, account_kind, is_archived FROM accounts WHERE space_id = ? AND id IN (?, ?)`,
    ).bind(spaceId, purchase.funding, purchase.channel)
      .all<{ id: string; account_kind: string; is_archived: number }>(),
    db.prepare(
      `SELECT COUNT(*) AS count FROM categories
       WHERE space_id = ? AND id IN (${categorySlots}) AND is_archived = 0`,
    ).bind(spaceId, ...categoryIds).first<number>("count"),
    db.prepare("SELECT 1 FROM space_members WHERE space_id = ? AND user_id = ?")
      .bind(spaceId, purchase.payer).first(),
  ]);
  const funding = accounts.results.find((account) => account.id === purchase.funding);
  const channel = accounts.results.find((account) => account.id === purchase.channel);
  if (!funding || (purchase.channel && !channel)) throw new AuthError(404, "account_not_found");
  if (funding.account_kind !== "funding_account") throw new AuthError(400, "funding_account_required");
  if (channel && channel.account_kind !== "payment_channel") throw new AuthError(400, "payment_channel_required");
  if (funding.is_archived || channel?.is_archived) throw new AuthError(409, "account_archived");
  if (categories !== categoryIds.length) throw new AuthError(404, "category_not_found");
  if (!payer) throw new AuthError(403, "payer_membership_required");
}

async function loadExistingPaymentByExternalNo(
  db: D1Database,
  spaceId: string,
  channelAccountId: string | null,
  externalPaymentNo: string,
): Promise<ExistingPaymentRow | null> {
  return db.prepare(
    `SELECT id, funding_account_id, channel_account_id, payer_user_id, currency,
            amount_cents, base_amount_cents, fx_rate_num, fx_rate_den, fx_source,
            platform_discount_cents, platform_fee_cents, paid_at, paid_on,
            reconcile_status, version
     FROM payments
     WHERE space_id = ?
       AND COALESCE(channel_account_id, '') = COALESCE(?, '')
       AND external_payment_no = ?`,
  ).bind(spaceId, channelAccountId, externalPaymentNo).first<ExistingPaymentRow>();
}

export async function recordPurchase(ctx: ActorContext, input: Record<string, unknown>) {
  validateFields(input, purchaseInputSchema.properties);
  const idempotencyKey = parseIdempotencyKey(input.idempotency_key);
  const { db, clock, userId } = ctx;
  const retryConflict = new AuthError(409, "purchase_write_conflict");
  const { space_id, idempotency_key, ...canonicalPayload } = input;

  try {
    const { value: command } = await runWithOptimisticLockRetry(
      async ({ attemptToken }) => {
        const space = await resolveActiveSpace(db, userId, input.space_id);
        return executeIdempotentCommand<PurchaseResult>({
          db,
          clock,
          spaceId: space.id,
          scope: "record_purchase",
          idempotencyKey,
          actorUserId: userId,
          credentialNamespace: ctx.credentialNamespace,
          canonicalPayload,
          async verifyAccess() {
            await resolveActiveSpace(db, userId, space.id);
          },
          async prepareCommit({ insertIdempotencyStatement, pruneExpiredIdempotencyStatement }) {
            const channel = readOptionalText(input.channel_account_id, "channel_account_id");
            const externalPaymentNo = readOptionalText(input.external_payment_no, "external_payment_no");
            const existingPayment = externalPaymentNo
              ? await loadExistingPaymentByExternalNo(db, space.id, channel, externalPaymentNo)
              : null;

            const purchase = planOrderInput(input, space, userId, existingPayment);
            const categoryIds = [...new Set(purchase.items.map((item) => item.category_id))];
            const categorySlots = categoryIds.map(() => "?").join(", ");
            await checkPurchaseReferences(db, space.id, purchase, categoryIds, categorySlots);

            const now = clock.now();
            const nowIso = normalizeUtcTimestamp(now);
            const today = formatDateInTimeZone(now, space.timezone);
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

            const referenceGuard = batchGuardStatement(
              db,
              `EXISTS (SELECT 1 FROM spaces WHERE id = ? AND base_currency = ? AND timezone = ?)
               AND EXISTS (SELECT 1 FROM space_members WHERE space_id = ? AND user_id = ?)
               AND EXISTS (SELECT 1 FROM accounts WHERE space_id = ? AND id = ?
                           AND account_kind = 'funding_account' AND is_archived = 0)
               AND (? IS NULL OR EXISTS (SELECT 1 FROM accounts WHERE space_id = ? AND id = ?
                                        AND account_kind = 'payment_channel' AND is_archived = 0))
               AND ? = (SELECT COUNT(*) FROM categories
                        WHERE space_id = ? AND id IN (${categorySlots}) AND is_archived = 0)`,
              [
                space.id, space.base_currency, space.timezone, space.id, purchase.payer,
                space.id, purchase.funding, purchase.channel, space.id,
                purchase.channel, categoryIds.length, space.id, ...categoryIds,
              ],
            );

            if (!existingPayment) {
              const allocation = reallocatePaymentItems({
                paymentAmount: purchase.payment.amount,
                paymentBaseAmount: purchase.payment.base,
                paymentCurrency: purchase.payment.currency,
                spaceBaseCurrency: space.base_currency,
                platformDiscount: purchase.payment.platformDiscount,
                platformFee: purchase.payment.platformFee,
                orders: [newOrderInput],
                items: newItemInputs,
              });

              const paymentId = crypto.randomUUID();
              const orderAlloc = allocation.orders[0]!;
              const itemAllocById = new Map(allocation.items.map((item) => [item.id, item]));

              const paymentSummary = {
                id: paymentId,
                funding_account_id: purchase.funding,
                channel_account_id: purchase.channel,
                payer_user_id: purchase.payer,
                currency: purchase.payment.currency,
                base_currency: space.base_currency,
                amount_cents: safeMinorUnits(purchase.payment.amount),
                base_amount_cents: safeMinorUnits(purchase.payment.base),
                fx_rate_num: purchase.payment.fx_rate_num,
                fx_rate_den: purchase.payment.fx_rate_den,
                fx_source: purchase.payment.fx_source,
                platform_discount_cents: safeMinorUnits(purchase.payment.platformDiscount),
                platform_fee_cents: safeMinorUnits(purchase.payment.platformFee),
                reconcile_status: allocation.reconcileStatus,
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
                reconcile_status: allocation.reconcileStatus,
              };

              // Only computed and validated business fields enter the idempotency cache.
              const itemsSummary = purchase.items.map((item) => {
                const allocated = itemAllocById.get(item.id)!;
                return {
                  id: item.id,
                  order_id: newOrderId,
                  category_id: item.category_id,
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
                  reconcile_status: allocation.reconcileStatus,
                };
              });

              const result: PurchaseResult = {
                space_id: space.id,
                combined_payment: false,
                reallocated_order_count: 1,
                payment: paymentSummary,
                order: orderSummary,
                items: itemsSummary,
              };

              return {
                resourceId: paymentId,
                result,
                guardFailure: retryConflict,
                statements: [
                  ctx.credentialGuard(),
                  spaceWriteGuard(db, space.id, userId),
                  referenceGuard,
                  pruneExpiredIdempotencyStatement,
                  insertIdempotencyStatement(paymentId, result),
                  db.prepare(
                    `INSERT INTO payments (
                       id, space_id, funding_account_id, channel_account_id, payer_user_id, external_payment_no,
                       idempotency_key, currency, amount_cents, base_amount_cents, fx_rate_num, fx_rate_den,
                       fx_source, platform_discount_cents, platform_fee_cents, paid_at, paid_on,
                       reconcile_status, last_write_token, created_by_user_id, created_at, updated_at
                     ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
                     ON CONFLICT(space_id, COALESCE(channel_account_id, ''), external_payment_no)
                       WHERE external_payment_no IS NOT NULL DO NOTHING`,
                  ).bind(
                    paymentId, space.id, paymentSummary.funding_account_id, paymentSummary.channel_account_id,
                    paymentSummary.payer_user_id, purchase.externalPaymentNo, idempotencyKey, paymentSummary.currency,
                    paymentSummary.amount_cents, paymentSummary.base_amount_cents, paymentSummary.fx_rate_num,
                    paymentSummary.fx_rate_den,
                    paymentSummary.fx_source === "explicit_rate" ? "manual_ratio" : paymentSummary.fx_source,
                    paymentSummary.platform_discount_cents, paymentSummary.platform_fee_cents,
                    paymentSummary.paid_at, paymentSummary.paid_on, paymentSummary.reconcile_status,
                    attemptToken, userId, nowIso, nowIso,
                  ),
                  // If a racing request created the same external_payment_no first, roll back cleanly
                  // and let optimistic retry re-read and attach via the combined-payment path.
                  batchGuardStatement(db, "EXISTS (SELECT 1 FROM payments WHERE space_id = ? AND id = ?)", [
                    space.id, paymentId,
                  ]),
                  db.prepare(
                    `INSERT INTO orders (
                       id, space_id, payment_id, merchant_name, external_order_no, currency, order_to_payment_rate_num,
                       order_to_payment_rate_den, subtotal_cents, order_discount_cents, shipping_cents,
                       allocated_payment_cents, allocated_base_cents, ordered_on, reconcile_status, note, created_at, updated_at
                     ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
                  ).bind(
                    orderSummary.id, space.id, paymentId, purchase.merchant, purchase.externalOrderNo,
                    orderSummary.currency, orderSummary.order_to_payment_rate_num, orderSummary.order_to_payment_rate_den,
                    orderSummary.subtotal_cents, orderSummary.order_discount_cents, orderSummary.shipping_cents,
                    orderSummary.allocated_payment_cents, orderSummary.allocated_base_cents, orderSummary.ordered_on,
                    orderSummary.reconcile_status, purchase.note, nowIso, nowIso,
                  ),
                  ...itemsSummary.map((item, index) => db.prepare(
                    `INSERT INTO order_items (
                       id, space_id, order_id, title, category_id, accounting_type, quantity, gross_order_cents,
                       allocated_discount_cents, allocated_shipping_cents, allocated_order_cents, allocated_payment_cents,
                       allocated_base_cents, is_estimated, reconcile_status, note, created_at, updated_at
                     ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
                  ).bind(
                    item.id, space.id, orderSummary.id, purchase.items[index]!.title, item.category_id,
                    item.accounting_type, item.quantity, item.gross_order_cents, item.allocated_discount_cents,
                    item.allocated_shipping_cents, item.allocated_order_cents, item.allocated_payment_cents,
                    item.allocated_base_cents, Number(item.is_estimated), item.reconcile_status,
                    purchase.items[index]!.note, nowIso, nowIso,
                  )),
                  db.prepare(
                    `UPDATE spaces SET base_currency_locked = 1, updated_at = ?
                     WHERE id = ? AND base_currency = ? AND base_currency_locked = 0`,
                  ).bind(nowIso, space.id, space.base_currency),
                ],
              };
            }

            // Combined payment path: reuse existingPayment.id in place and reallocate unfrozen items.
            const [existingOrdersRes, existingItemsRes] = await Promise.all([
              db.prepare(
                `SELECT id, external_order_no, currency, order_to_payment_rate_num, order_to_payment_rate_den,
                        subtotal_cents, order_discount_cents, shipping_cents, allocated_payment_cents,
                        allocated_base_cents, reconcile_status
                 FROM orders
                 WHERE space_id = ? AND payment_id = ?
                 ORDER BY id ASC`,
              ).bind(space.id, existingPayment.id).all<ExistingOrderRow>(),
              db.prepare(
                `SELECT oi.id, oi.order_id, oi.gross_order_cents, oi.allocated_discount_cents,
                        oi.allocated_shipping_cents, oi.allocated_order_cents, oi.allocated_payment_cents,
                        oi.allocated_base_cents, oi.allocation_frozen, oi.is_estimated, oi.reconcile_status
                 FROM order_items oi
                 JOIN orders o ON o.space_id = oi.space_id AND o.id = oi.order_id
                 WHERE oi.space_id = ? AND o.payment_id = ?
                 ORDER BY oi.id ASC`,
              ).bind(space.id, existingPayment.id).all<ExistingOrderItemRow>(),
            ]);

            const existingOrders = existingOrdersRes.results;
            const existingItems = existingItemsRes.results;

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
              spaceBaseCurrency: space.base_currency,
              platformDiscount: purchase.payment.platformDiscount,
              platformFee: purchase.payment.platformFee,
              orders: allOrderInputs,
              items: allItemInputs,
            });

            const orderAllocById = new Map(allocation.orders.map((order) => [order.id, order]));
            const itemAllocById = new Map(allocation.items.map((item) => [item.id, item]));
            const nextVersion = existingPayment.version + 1;
            const newOrderAlloc = orderAllocById.get(newOrderId)!;

            const paymentSummary = {
              id: existingPayment.id,
              funding_account_id: existingPayment.funding_account_id,
              channel_account_id: existingPayment.channel_account_id,
              payer_user_id: existingPayment.payer_user_id ?? purchase.payer,
              currency: existingPayment.currency,
              base_currency: space.base_currency,
              amount_cents: existingPayment.amount_cents,
              base_amount_cents: existingPayment.base_amount_cents,
              fx_rate_num: existingPayment.fx_rate_num,
              fx_rate_den: existingPayment.fx_rate_den,
              fx_source: toPublicFxSource(existingPayment.fx_source),
              platform_discount_cents: existingPayment.platform_discount_cents,
              platform_fee_cents: existingPayment.platform_fee_cents,
              reconcile_status: allocation.reconcileStatus,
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
              reconcile_status: allocation.reconcileStatus,
            };

            const itemsSummary = purchase.items.map((item) => {
              const allocated = itemAllocById.get(item.id)!;
              return {
                id: item.id,
                order_id: newOrderId,
                category_id: item.category_id,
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
                reconcile_status: allocation.reconcileStatus,
              };
            });

            const result: PurchaseResult = {
              space_id: space.id,
              combined_payment: true,
              reallocated_order_count: allOrderInputs.length,
              payment: paymentSummary,
              order: orderSummary,
              items: itemsSummary,
            };

            const updateExistingOrderStatements: D1PreparedStatement[] = [];
            for (const existingOrder of existingOrders) {
              const nextOrderAlloc = orderAllocById.get(existingOrder.id)!;
              const nextPay = safeMinorUnits(nextOrderAlloc.allocatedPayment);
              const nextBase = safeMinorUnits(nextOrderAlloc.allocatedBase);
              if (
                existingOrder.allocated_payment_cents !== nextPay ||
                existingOrder.allocated_base_cents !== nextBase ||
                existingOrder.reconcile_status !== allocation.reconcileStatus
              ) {
                updateExistingOrderStatements.push(
                  db.prepare(
                    `UPDATE orders
                     SET allocated_payment_cents = ?,
                         allocated_base_cents = ?,
                         reconcile_status = ?,
                         version = version + 1,
                         updated_at = ?
                     WHERE space_id = ? AND id = ?`,
                  ).bind(nextPay, nextBase, allocation.reconcileStatus, nowIso, space.id, existingOrder.id),
                );
              }
            }

            const updateExistingItemStatements: D1PreparedStatement[] = [];
            for (const existingItem of existingItems) {
              if (existingItem.allocation_frozen === 1) {
                // Frozen items: NEVER modify allocated_order_cents / allocated_payment_cents / allocated_base_cents.
                if (existingItem.reconcile_status !== allocation.reconcileStatus) {
                  updateExistingItemStatements.push(
                    db.prepare(
                      `UPDATE order_items
                       SET reconcile_status = ?,
                           version = version + 1,
                           updated_at = ?
                       WHERE space_id = ? AND id = ? AND allocation_frozen = 1`,
                    ).bind(allocation.reconcileStatus, nowIso, space.id, existingItem.id),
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
                updateExistingItemStatements.push(
                  db.prepare(
                    `UPDATE order_items
                     SET allocated_order_cents = ?,
                         allocated_payment_cents = ?,
                         allocated_base_cents = ?,
                         reconcile_status = ?,
                         version = version + 1,
                         updated_at = ?
                     WHERE space_id = ? AND id = ? AND allocation_frozen = 0`,
                  ).bind(
                    nextOrder, nextPay, nextBase, allocation.reconcileStatus,
                    nowIso, space.id, existingItem.id,
                  ),
                );
              }
            }

            return {
              resourceId: existingPayment.id,
              result,
              guardFailure: retryConflict,
              statements: [
                ctx.credentialGuard(),
                spaceWriteGuard(db, space.id, userId),
                referenceGuard,
                db.prepare(
                  `UPDATE payments
                   SET version = version + 1,
                       last_write_token = ?,
                       reconcile_status = ?,
                       updated_at = ?
                   WHERE space_id = ? AND id = ? AND version = ? AND reconcile_status != 'draft_import'`,
                ).bind(
                  attemptToken, allocation.reconcileStatus, nowIso,
                  space.id, existingPayment.id, existingPayment.version,
                ),
                batchGuardStatement(
                  db,
                  `EXISTS (
                     SELECT 1 FROM payments
                     WHERE space_id = ? AND id = ? AND version = ? AND last_write_token = ?
                   )
                   AND ? = (SELECT COUNT(*) FROM orders WHERE space_id = ? AND payment_id = ?)`,
                  [
                    space.id, existingPayment.id, nextVersion, attemptToken,
                    existingOrders.length, space.id, existingPayment.id,
                  ],
                ),
                pruneExpiredIdempotencyStatement,
                insertIdempotencyStatement(existingPayment.id, result),
                db.prepare(
                  `INSERT INTO orders (
                     id, space_id, payment_id, merchant_name, external_order_no, currency, order_to_payment_rate_num,
                     order_to_payment_rate_den, subtotal_cents, order_discount_cents, shipping_cents,
                     allocated_payment_cents, allocated_base_cents, ordered_on, reconcile_status, note, created_at, updated_at
                   ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
                ).bind(
                  orderSummary.id, space.id, existingPayment.id, purchase.merchant, purchase.externalOrderNo,
                  orderSummary.currency, orderSummary.order_to_payment_rate_num, orderSummary.order_to_payment_rate_den,
                  orderSummary.subtotal_cents, orderSummary.order_discount_cents, orderSummary.shipping_cents,
                  orderSummary.allocated_payment_cents, orderSummary.allocated_base_cents, orderSummary.ordered_on,
                  orderSummary.reconcile_status, purchase.note, nowIso, nowIso,
                ),
                ...itemsSummary.map((item, index) => db.prepare(
                  `INSERT INTO order_items (
                     id, space_id, order_id, title, category_id, accounting_type, quantity, gross_order_cents,
                     allocated_discount_cents, allocated_shipping_cents, allocated_order_cents, allocated_payment_cents,
                     allocated_base_cents, is_estimated, reconcile_status, note, created_at, updated_at
                   ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
                ).bind(
                  item.id, space.id, orderSummary.id, purchase.items[index]!.title, item.category_id,
                  item.accounting_type, item.quantity, item.gross_order_cents, item.allocated_discount_cents,
                  item.allocated_shipping_cents, item.allocated_order_cents, item.allocated_payment_cents,
                  item.allocated_base_cents, Number(item.is_estimated), item.reconcile_status,
                  purchase.items[index]!.note, nowIso, nowIso,
                )),
                ...updateExistingOrderStatements,
                ...updateExistingItemStatements,
              ],
            };
          },
        });
      },
      {
        maxAttempts: 3,
        isConflictError: (error) => error === retryConflict,
      },
    );
    return { ...command.result, idempotent_replay: command.replayed };
  } catch (error) {
    if (error instanceof OptimisticLockConflictError) {
      throw retryConflict;
    }
    if (isOrderExternalUniqueError(error)) {
      throw new AuthError(409, "external_order_already_recorded");
    }
    throw error;
  }
}
