import { AuthError } from "../auth/identity";
import { spaceWriteGuard } from "../auth/spaces";
import { formatDateInTimeZone, isValidCalendarDate, normalizeUtcTimestamp } from "../platform/clock";
import { batchGuardStatement } from "../platform/d1";
import { parseCurrency, resolveActiveSpace, type ActorContext, type ActiveSpace } from "./dictionaries";
import { executeIdempotentCommand, parseIdempotencyKey } from "./idempotency";
import { allocateMinorUnits, roundHalfUp, safeMinorUnits } from "./purchase-amounts";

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

const itemProperties = {
  title: name,
  category_id: id,
  accounting_type: accountingType,
  quantity: { type: "integer", minimum: 1, maximum: 1_000_000 },
  gross_order_cents: { ...minorUnits, description: "Whole Order Item gross in order minor units, including its quantity." },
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
    payment_currency: { ...currencyCode, description: "Defaults to the Space Base Currency." },
    subtotal_cents: { ...minorUnits, description: "Order gross in order minor units. Must equal the sum of supplied Order Item gross amounts." },
    order_discount_cents: minorUnits,
    shipping_cents: minorUnits,
    platform_discount_cents: { ...minorUnits, description: "Discount in payment minor units." },
    platform_fee_cents: { ...minorUnits, description: "Fee in payment minor units." },
    amount_cents: { ...minorUnits, description: "Amount paid in payment minor units. Defaults to the converted Order net, adjusted for platform discounts and fees." },
    base_amount_cents: { ...minorUnits, description: "Actual settlement in Space Base Currency minor units, when available." },
    fx_rate_num: { ...ratioUnits, description: "Payment-to-Base minor-unit ratio numerator." },
    fx_rate_den: ratioUnits,
    order_to_payment_rate_num: { ...ratioUnits, description: "Order-to-Payment minor-unit ratio numerator." },
    order_to_payment_rate_den: ratioUnits,
    paid_on: calendarDate,
    ordered_on: calendarDate,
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

function readRatio(num: unknown, den: unknown) {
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

function planPurchase(input: Record<string, unknown>, space: ActiveSpace, userId: string) {
  const merchant = readText(input.merchant_name, "merchant_name", 200);
  const title = readOptionalText(input.title, "title", 200) ?? merchant;
  const category = readOptionalText(input.category_id, "category_id");
  const type = readAccountingType(input.accounting_type ?? "daily_expense");
  const funding = readText(input.funding_account_id, "funding_account_id");
  const channel = readOptionalText(input.channel_account_id, "channel_account_id");
  const payer = readOptionalText(input.payer_user_id, "payer_user_id") ?? userId;
  const externalPaymentNo = readOptionalText(input.external_payment_no, "external_payment_no");
  const externalOrderNo = readOptionalText(input.external_order_no, "external_order_no");
  const note = readOptionalText(input.note, "note", 500);
  const paidOn = readDate(input.paid_on);
  const orderedOn = readDate(input.ordered_on);

  const paymentCurrency = parseCurrency(input.payment_currency, space.base_currency);
  const orderCurrency = parseCurrency(input.order_currency, paymentCurrency);
  const orderRatio = readRatio(input.order_to_payment_rate_num, input.order_to_payment_rate_den);
  if ((orderCurrency === paymentCurrency) !== (orderRatio === null)) {
    throw new AuthError(400, "invalid_order_to_payment_rate");
  }
  const reverseOrderRatio = orderRatio && { num: orderRatio.den, den: orderRatio.num };

  const orderDiscount = readAmount(input.order_discount_cents ?? 0);
  const shipping = readAmount(input.shipping_cents ?? 0);
  const platformDiscount = readAmount(input.platform_discount_cents ?? 0);
  const platformFee = readAmount(input.platform_fee_cents ?? 0);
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
      note: null,
    });
  }

  const weights = items.map((item) => item.gross);
  const totalGross = weights.reduce((sum, gross) => sum + gross, 0n);
  if (subtotal !== null && subtotal !== totalGross) throw new AuthError(400, "subtotal_mismatch");
  if (orderDiscount > totalGross) throw new AuthError(400, "invalid_order_discount");

  const discounts = allocateMinorUnits(orderDiscount, weights);
  const shippingShares = allocateMinorUnits(shipping, weights);
  const nets = weights.map((gross, index) => gross - discounts[index]! + shippingShares[index]!);
  const orderNet = totalGross - orderDiscount + shipping;
  const convertedOrderNet = orderRatio ? roundHalfUp(orderNet, orderRatio) : orderNet;
  const expectedPayment = convertedOrderNet - platformDiscount + platformFee;
  safeMinorUnits(orderNet);
  safeMinorUnits(expectedPayment);

  const payment = suppliedPayment ?? expectedPayment;
  const reconcileStatus: "reconciled" | "needs_review" = payment === expectedPayment ? "reconciled" : "needs_review";
  const paymentRatio = readRatio(input.fx_rate_num, input.fx_rate_den);
  const actualBase = input.base_amount_cents == null ? null : readAmount(input.base_amount_cents);
  const sameCurrency = paymentCurrency === space.base_currency;
  if (sameCurrency && (paymentRatio || (actualBase !== null && actualBase !== payment))) {
    throw new AuthError(400, "invalid_fx_conversion");
  }
  if (!sameCurrency && actualBase === null && !paymentRatio) {
    throw new AuthError(400, "invalid_fx_conversion");
  }
  // Actual settlement takes precedence even when the caller supplies an indicative rate.
  const appliedRatio = actualBase === null ? paymentRatio : null;
  const base = appliedRatio ? roundHalfUp(payment, appliedRatio) : actualBase ?? payment;
  if (payment === 0n && base > 0n) {
    throw new AuthError(400, "invalid_fx_conversion");
  }
  const fxSource: "same_currency" | "actual_settlement" | "explicit_rate" =
    sameCurrency ? "same_currency" : actualBase !== null ? "actual_settlement" : "explicit_rate";

  const paymentShares = allocateMinorUnits(payment, nets.some((net) => net > 0n) ? nets : weights);
  // Convert the settled total back to order minor units once, then distribute rounding
  // across the items. Rounding each item in isolation would change the order total.
  const orderShares = reverseOrderRatio
    ? allocateMinorUnits(roundHalfUp(payment, reverseOrderRatio), paymentShares)
    : paymentShares;
  safeMinorUnits(orderShares.reduce((sum, share) => sum + share, 0n));
  const baseShares = sameCurrency ? paymentShares : allocateMinorUnits(base, paymentShares);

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
    reconcileStatus,
    payment: {
      currency: paymentCurrency,
      base_currency: space.base_currency,
      amount_cents: safeMinorUnits(payment),
      base_amount_cents: safeMinorUnits(base),
      fx_rate_num: appliedRatio ? Number(appliedRatio.num) : null,
      fx_rate_den: appliedRatio ? Number(appliedRatio.den) : null,
      fx_source: fxSource,
      platform_discount_cents: safeMinorUnits(platformDiscount),
      platform_fee_cents: safeMinorUnits(platformFee),
    },
    order: {
      currency: orderCurrency,
      order_to_payment_rate_num: orderRatio ? Number(orderRatio.num) : null,
      order_to_payment_rate_den: orderRatio ? Number(orderRatio.den) : null,
      subtotal_cents: safeMinorUnits(totalGross),
      order_discount_cents: safeMinorUnits(orderDiscount),
      shipping_cents: safeMinorUnits(shipping),
      allocated_payment_cents: safeMinorUnits(payment),
      allocated_base_cents: safeMinorUnits(base),
    },
    items: items.map((item, index) => ({
      title: item.title,
      note: item.note,
      summary: {
        category_id: item.category_id,
        accounting_type: item.accounting_type,
        quantity: item.quantity,
        gross_order_cents: safeMinorUnits(item.gross),
        allocated_discount_cents: safeMinorUnits(discounts[index]!),
        allocated_shipping_cents: safeMinorUnits(shippingShares[index]!),
        allocated_order_cents: safeMinorUnits(orderShares[index]!),
        allocated_payment_cents: safeMinorUnits(paymentShares[index]!),
        allocated_base_cents: safeMinorUnits(baseShares[index]!),
      },
    })),
  };
}

type PurchasePlan = ReturnType<typeof planPurchase>;
type Reconciliation = { reconcile_status: PurchasePlan["reconcileStatus"] };
type PurchaseResult = {
  space_id: string;
  payment: PurchasePlan["payment"] & Reconciliation & {
    id: string;
    funding_account_id: string;
    channel_account_id: string | null;
    payer_user_id: string;
    paid_at: string;
    paid_on: string;
  };
  order: PurchasePlan["order"] & Reconciliation & { id: string; payment_id: string; ordered_on: string };
  items: Array<PurchasePlan["items"][number]["summary"] & Reconciliation & { id: string; order_id: string }>;
};

async function checkPurchaseReferences(
  db: D1Database,
  spaceId: string,
  purchase: PurchasePlan,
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

export async function recordPurchase(ctx: ActorContext, input: Record<string, unknown>) {
  validateFields(input, purchaseInputSchema.properties);
  const space = await resolveActiveSpace(ctx.db, ctx.userId, input.space_id);
  const idempotencyKey = parseIdempotencyKey(input.idempotency_key);
  const { db, clock, userId } = ctx;
  const guardFailure = new AuthError(409, "purchase_write_conflict");
  const { space_id, idempotency_key, ...canonicalPayload } = input;

  try {
    const command = await executeIdempotentCommand<PurchaseResult>({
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
        const purchase = planPurchase(input, space, userId);
        const categoryIds = [...new Set(purchase.items.map((item) => item.summary.category_id))];
        const categorySlots = categoryIds.map(() => "?").join(", ");
        await checkPurchaseReferences(db, space.id, purchase, categoryIds, categorySlots);

        const now = clock.now();
        const nowIso = normalizeUtcTimestamp(now);
        const today = formatDateInTimeZone(now, space.timezone);
        const payment = {
          ...purchase.payment,
          id: crypto.randomUUID(),
          funding_account_id: purchase.funding,
          channel_account_id: purchase.channel,
          payer_user_id: purchase.payer,
          reconcile_status: purchase.reconcileStatus,
          paid_at: nowIso,
          paid_on: purchase.paidOn ?? today,
        };
        const order = {
          ...purchase.order,
          id: crypto.randomUUID(),
          payment_id: payment.id,
          ordered_on: purchase.orderedOn ?? today,
          reconcile_status: purchase.reconcileStatus,
        };

        // Only computed and validated business fields enter the result. The input titles,
        // merchant, external identifiers, and notes are bound solely to ledger tables.
        const items = purchase.items.map(({ summary }) => ({
          ...summary,
          id: crypto.randomUUID(),
          order_id: order.id,
          reconcile_status: purchase.reconcileStatus,
        }));
        const result = { space_id: space.id, payment, order, items };

        return {
          resourceId: payment.id,
          result,
          guardFailure,
          statements: [
            ctx.credentialGuard(),
            spaceWriteGuard(db, space.id, userId),
            batchGuardStatement(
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
                space.id, space.base_currency, space.timezone, space.id, payment.payer_user_id,
                space.id, payment.funding_account_id, payment.channel_account_id, space.id,
                payment.channel_account_id, categoryIds.length, space.id, ...categoryIds,
              ],
            ),
            pruneExpiredIdempotencyStatement,
            // Claim the command key before writing the Payment so racing replays hit
            // the shared idempotency engine before external-number deduplication.
            insertIdempotencyStatement(payment.id, result),
            db.prepare(
              `INSERT INTO payments (
                 id, space_id, funding_account_id, channel_account_id, payer_user_id, external_payment_no,
                 idempotency_key, currency, amount_cents, base_amount_cents, fx_rate_num, fx_rate_den,
                 fx_source, platform_discount_cents, platform_fee_cents, paid_at, paid_on,
                 reconcile_status, created_by_user_id, created_at, updated_at
               ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
               ON CONFLICT(space_id, COALESCE(channel_account_id, ''), external_payment_no)
                 WHERE external_payment_no IS NOT NULL DO NOTHING`,
            ).bind(
              payment.id, space.id, payment.funding_account_id, payment.channel_account_id,
              payment.payer_user_id, purchase.externalPaymentNo, idempotencyKey, payment.currency,
              payment.amount_cents, payment.base_amount_cents, payment.fx_rate_num, payment.fx_rate_den,
              payment.fx_source === "explicit_rate" ? "manual_ratio" : payment.fx_source,
              payment.platform_discount_cents, payment.platform_fee_cents, payment.paid_at,
              payment.paid_on, payment.reconcile_status, userId, nowIso, nowIso,
            ),
            // A duplicate external number leaves the existing Payment intact and
            // rolls back the new command key along with the rest of this batch.
            batchGuardStatement(db, "EXISTS (SELECT 1 FROM payments WHERE space_id = ? AND id = ?)", [
              space.id, payment.id,
            ]),
            db.prepare(
              `INSERT INTO orders (
                 id, space_id, payment_id, merchant_name, external_order_no, currency, order_to_payment_rate_num,
                 order_to_payment_rate_den, subtotal_cents, order_discount_cents, shipping_cents,
                 allocated_payment_cents, allocated_base_cents, ordered_on, reconcile_status, note, created_at, updated_at
               ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
            ).bind(
              order.id, space.id, payment.id, purchase.merchant, purchase.externalOrderNo, order.currency,
              order.order_to_payment_rate_num, order.order_to_payment_rate_den, order.subtotal_cents,
              order.order_discount_cents, order.shipping_cents, order.allocated_payment_cents,
              order.allocated_base_cents, order.ordered_on, order.reconcile_status, purchase.note, nowIso, nowIso,
            ),
            ...items.map((item, index) => db.prepare(
              `INSERT INTO order_items (
                 id, space_id, order_id, title, category_id, accounting_type, quantity, gross_order_cents,
                 allocated_discount_cents, allocated_shipping_cents, allocated_order_cents, allocated_payment_cents,
                 allocated_base_cents, reconcile_status, note, created_at, updated_at
               ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
            ).bind(
              item.id, space.id, order.id, purchase.items[index]!.title, item.category_id,
              item.accounting_type, item.quantity, item.gross_order_cents, item.allocated_discount_cents,
              item.allocated_shipping_cents, item.allocated_order_cents, item.allocated_payment_cents,
              item.allocated_base_cents, item.reconcile_status, purchase.items[index]!.note, nowIso, nowIso,
            )),
            db.prepare(
              `UPDATE spaces SET base_currency_locked = 1, updated_at = ?
               WHERE id = ? AND base_currency = ? AND base_currency_locked = 0`,
            ).bind(nowIso, space.id, space.base_currency),
          ],
        };
      },
    });
    return { ...command.result, idempotent_replay: command.replayed };
  } catch (error) {
    if (error === guardFailure && input.external_payment_no != null) {
      await resolveActiveSpace(db, userId, space.id);
      const existing = await db.prepare(
        `SELECT 1 FROM payments
         WHERE space_id = ? AND COALESCE(channel_account_id, '') = COALESCE(?, '')
           AND external_payment_no = ?`,
      ).bind(
        space.id, readOptionalText(input.channel_account_id, "channel_account_id"),
        readText(input.external_payment_no, "external_payment_no"),
      ).first();
      if (existing) throw new AuthError(409, "external_payment_already_recorded");
    }
    throw error;
  }
}
