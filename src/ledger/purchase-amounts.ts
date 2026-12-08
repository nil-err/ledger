import { AuthError } from "../auth/identity";

export type Ratio = { readonly num: bigint; readonly den: bigint };
export type ReconcileStatus = "reconciled" | "needs_review";

export function safeMinorUnits(value: bigint): number {
  if (value < 0n || value > BigInt(Number.MAX_SAFE_INTEGER)) {
    throw new AuthError(400, "invalid_amount");
  }
  return Number(value);
}

export function safeSignedMinorUnits(value: bigint): number {
  const max = BigInt(Number.MAX_SAFE_INTEGER);
  if (value < -max || value > max) {
    throw new AuthError(400, "invalid_amount");
  }
  return Number(value);
}

export function roundHalfUp(amount: bigint, { num, den }: Ratio): bigint {
  return (amount * num + den / 2n) / den;
}

function compareCodePoints(a: string, b: string): number {
  return a < b ? -1 : a > b ? 1 : 0;
}

export function allocateMinorUnits(
  total: bigint,
  weights: readonly bigint[],
  tieBreakKeys?: readonly string[],
): bigint[] {
  if (weights.length === 0) return [];
  if (total === 0n) return weights.map(() => 0n);
  const weightSum = weights.reduce((sum, weight) => sum + weight, 0n);
  const denominator = weightSum || BigInt(weights.length);
  const shares = weights.map((weight, index) => {
    const numerator = total * (weightSum === 0n ? 1n : weight);
    return {
      index,
      key: tieBreakKeys?.[index],
      amount: numerator / denominator,
      remainder: numerator % denominator,
    };
  });

  let unallocated = total - shares.reduce((sum, share) => sum + share.amount, 0n);
  const byRemainder = [...shares].sort((a, b) => {
    if (a.remainder !== b.remainder) return a.remainder > b.remainder ? -1 : 1;
    if (a.key !== undefined && b.key !== undefined && a.key !== b.key) {
      return compareCodePoints(a.key, b.key);
    }
    return a.index - b.index;
  });
  for (const share of byRemainder) {
    if (unallocated === 0n) break;
    share.amount += 1n;
    unallocated -= 1n;
  }
  return shares.map((share) => share.amount);
}

/**
 * Anchor residual-pool cumulative difference formula (architecture §4.3):
 * computes non-negative principal in Space Base Currency using pure BigInt arithmetic.
 */
export function calculateRefundPrincipalBase(input: {
  readonly allocatedOrder: bigint;
  readonly allocatedBase: bigint;
  readonly anchorOrder: bigint;
  readonly anchorBase: bigint;
  readonly previousRefundedOrder: bigint;
  readonly previousRefundedPrincipalBase: bigint;
  readonly refundOrderAmount: bigint;
}): bigint {
  const remOrder = input.allocatedOrder - input.anchorOrder;
  const remBase = input.allocatedBase - input.anchorBase;
  if (remOrder === 0n) return 0n;
  const deltaOrderCurr = input.previousRefundedOrder + input.refundOrderAmount - input.anchorOrder;
  const deltaBasePrev = input.previousRefundedPrincipalBase - input.anchorBase;
  const targetCumulativeDeltaBase = roundHalfUp(remBase, { num: deltaOrderCurr, den: remOrder });
  return targetCumulativeDeltaBase - deltaBasePrev;
}

export interface ReallocationOrderInput {
  readonly id: string;
  readonly currency: string;
  readonly orderRatio: Ratio | null;
  readonly subtotal: bigint;
  readonly orderDiscount: bigint;
  readonly shipping: bigint;
}

export interface ReallocationItemInput {
  readonly id: string;
  readonly orderId: string;
  readonly grossOrder: bigint;
  readonly allocatedDiscount: bigint;
  readonly allocatedShipping: bigint;
  readonly allocatedOrder: bigint;
  readonly allocatedPayment: bigint;
  readonly allocatedBase: bigint;
  readonly allocationFrozen: boolean;
  readonly isEstimated: boolean;
}

export interface PaymentReconciliationInput {
  readonly paymentAmount: bigint;
  readonly paymentBaseAmount: bigint;
  readonly paymentCurrency: string;
  readonly spaceBaseCurrency: string;
  readonly platformDiscount: bigint;
  readonly platformFee: bigint;
  readonly orders: readonly ReallocationOrderInput[];
  readonly items: readonly ReallocationItemInput[];
  readonly poolExhausted?: boolean;
  readonly frozenCrowdedOut?: boolean;
}

export function computeExpectedPayment(
  orders: readonly ReallocationOrderInput[],
  platformDiscount: bigint,
  platformFee: bigint,
): bigint {
  let convertedOrdersNet = 0n;
  for (const order of orders) {
    const orderNet = order.subtotal - order.orderDiscount + order.shipping;
    convertedOrdersNet += order.orderRatio ? roundHalfUp(orderNet, order.orderRatio) : orderNet;
  }
  return convertedOrdersNet - platformDiscount + platformFee;
}

export function computePaymentReconcileStatus(input: PaymentReconciliationInput): ReconcileStatus {
  if (input.poolExhausted || input.frozenCrowdedOut) return "needs_review";
  if (input.items.some((item) => item.isEstimated)) return "needs_review";

  const expectedPayment = computeExpectedPayment(
    input.orders,
    input.platformDiscount,
    input.platformFee,
  );
  if (expectedPayment !== input.paymentAmount) return "needs_review";

  const orderById = new Map(input.orders.map((order) => [order.id, order]));
  let totalPayment = 0n;
  let totalBase = 0n;
  for (const item of input.items) {
    totalPayment += item.allocatedPayment;
    totalBase += item.allocatedBase;
    const order = orderById.get(item.orderId);
    if (order && order.currency === input.paymentCurrency && item.allocatedOrder !== item.allocatedPayment) {
      return "needs_review";
    }
  }
  if (totalPayment !== input.paymentAmount || totalBase !== input.paymentBaseAmount) {
    return "needs_review";
  }
  return "reconciled";
}

export interface ReallocatedItemAmounts {
  readonly id: string;
  readonly orderId: string;
  readonly allocatedOrder: bigint;
  readonly allocatedPayment: bigint;
  readonly allocatedBase: bigint;
  readonly allocationFrozen: boolean;
  readonly isEstimated: boolean;
}

export interface ReallocatedOrderTotals {
  readonly id: string;
  readonly allocatedPayment: bigint;
  readonly allocatedBase: bigint;
}

export interface ReallocationResult {
  readonly items: readonly ReallocatedItemAmounts[];
  readonly orders: readonly ReallocatedOrderTotals[];
  readonly reconcileStatus: ReconcileStatus;
  readonly remainingPaymentPool: bigint;
  readonly remainingBasePool: bigint;
  readonly poolExhausted: boolean;
}

/**
 * Deterministic combined-payment reallocation (architecture §4.2–4.3):
 * - Never modifies `allocated_*` on frozen items (`allocationFrozen = true`).
 * - Subtracts frozen sums from Payment totals; negative remaining pool clamps unfrozen shares to 0
 *   and flags `needs_review`.
 * - Distributes remaining payment currency across unfrozen items by payment-currency net weight
 *   (falling back to payment-currency gross weight, then uniform weight 1) with `(remainder DESC, id ASC)`.
 * - Distributes remaining Space Base Currency by `paymentShares` (direct equality when same currency
 *   and pools match) for two-way conservation.
 */
export function reallocatePaymentItems(input: {
  readonly paymentAmount: bigint;
  readonly paymentBaseAmount: bigint;
  readonly paymentCurrency: string;
  readonly spaceBaseCurrency: string;
  readonly platformDiscount: bigint;
  readonly platformFee: bigint;
  readonly orders: readonly ReallocationOrderInput[];
  readonly items: readonly ReallocationItemInput[];
}): ReallocationResult {
  const orderById = new Map(input.orders.map((order) => [order.id, order]));

  let frozenCount = 0;
  let frozenPaymentSum = 0n;
  let frozenBaseSum = 0n;
  const unfrozenEntries: Array<{
    readonly item: ReallocationItemInput;
    readonly order: ReallocationOrderInput;
    readonly orderNet: bigint;
    readonly paymentNetWeight: bigint;
    readonly paymentGrossWeight: bigint;
  }> = [];

  for (const item of input.items) {
    if (item.allocationFrozen) {
      frozenCount += 1;
      frozenPaymentSum += item.allocatedPayment;
      frozenBaseSum += item.allocatedBase;
      continue;
    }
    const order = orderById.get(item.orderId);
    if (!order) throw new AuthError(400, "invalid_items");
    const rawOrderNet = item.grossOrder - item.allocatedDiscount + item.allocatedShipping;
    const orderNet = rawOrderNet > 0n ? rawOrderNet : 0n;
    const paymentNetWeight = order.orderRatio ? roundHalfUp(orderNet, order.orderRatio) : orderNet;
    const paymentGrossWeight = order.orderRatio
      ? roundHalfUp(item.grossOrder, order.orderRatio)
      : item.grossOrder;
    unfrozenEntries.push({ item, order, orderNet, paymentNetWeight, paymentGrossWeight });
  }

  const remainingPaymentPool = input.paymentAmount - frozenPaymentSum;
  const remainingBasePool = input.paymentBaseAmount - frozenBaseSum;
  const poolExhausted = remainingPaymentPool < 0n || remainingBasePool < 0n;
  const allocatablePayment = remainingPaymentPool > 0n ? remainingPaymentPool : 0n;
  const allocatableBase = remainingBasePool > 0n ? remainingBasePool : 0n;

  const unfrozenIds = unfrozenEntries.map((entry) => entry.item.id);
  const netWeights = unfrozenEntries.map((entry) => entry.paymentNetWeight);
  const grossWeights = unfrozenEntries.map((entry) => entry.paymentGrossWeight);
  const hasPositiveNetWeight = netWeights.some((weight) => weight > 0n);
  const effectiveWeights = hasPositiveNetWeight
    ? netWeights
    : grossWeights.some((weight) => weight > 0n)
      ? grossWeights
      : netWeights;

  const unfrozenPaymentShares = allocateMinorUnits(allocatablePayment, effectiveWeights, unfrozenIds);

  const samePaymentBaseCurrency = input.paymentCurrency === input.spaceBaseCurrency;
  const unfrozenBaseShares =
    samePaymentBaseCurrency && allocatableBase === allocatablePayment
      ? unfrozenPaymentShares
      : allocateMinorUnits(
          allocatableBase,
          unfrozenPaymentShares.some((share) => share > 0n) ? unfrozenPaymentShares : effectiveWeights,
          unfrozenIds,
        );

  const allocatedById = new Map<string, ReallocatedItemAmounts>();

  // Group unfrozen items by order to convert payment shares back to order currency once per order.
  const unfrozenIndicesByOrder = new Map<string, number[]>();
  unfrozenEntries.forEach((entry, index) => {
    const list = unfrozenIndicesByOrder.get(entry.order.id);
    if (list) list.push(index);
    else unfrozenIndicesByOrder.set(entry.order.id, [index]);
  });

  for (const [orderId, indices] of unfrozenIndicesByOrder.entries()) {
    const order = orderById.get(orderId)!;
    let orderShares: bigint[];
    if (!order.orderRatio) {
      orderShares = indices.map((index) => unfrozenPaymentShares[index]!);
    } else {
      const reverseOrderRatio: Ratio = { num: order.orderRatio.den, den: order.orderRatio.num };
      const orderPayShares = indices.map((index) => unfrozenPaymentShares[index]!);
      const orderPayTotal = orderPayShares.reduce((sum, share) => sum + share, 0n);
      const orderTotal = roundHalfUp(orderPayTotal, reverseOrderRatio);
      const orderFallbackWeights = indices.map((index) => {
        const entry = unfrozenEntries[index]!;
        return entry.orderNet > 0n ? entry.orderNet : entry.item.grossOrder;
      });
      const orderItemIds = indices.map((index) => unfrozenEntries[index]!.item.id);
      orderShares = allocateMinorUnits(
        orderTotal,
        orderPayShares.some((share) => share > 0n) ? orderPayShares : orderFallbackWeights,
        orderItemIds,
      );
    }

    indices.forEach((entryIndex, localIndex) => {
      const item = unfrozenEntries[entryIndex]!.item;
      const allocatedOrder = orderShares[localIndex]!;
      const allocatedPayment = unfrozenPaymentShares[entryIndex]!;
      const allocatedBase = unfrozenBaseShares[entryIndex]!;
      safeMinorUnits(allocatedOrder);
      safeMinorUnits(allocatedPayment);
      safeMinorUnits(allocatedBase);
      allocatedById.set(item.id, {
        id: item.id,
        orderId: item.orderId,
        allocatedOrder,
        allocatedPayment,
        allocatedBase,
        allocationFrozen: false,
        isEstimated: item.isEstimated,
      });
    });
  }

  const finalItems: ReallocatedItemAmounts[] = input.items.map((item) => {
    if (item.allocationFrozen) {
      return {
        id: item.id,
        orderId: item.orderId,
        allocatedOrder: item.allocatedOrder,
        allocatedPayment: item.allocatedPayment,
        allocatedBase: item.allocatedBase,
        allocationFrozen: true,
        isEstimated: item.isEstimated,
      };
    }
    return allocatedById.get(item.id)!;
  });

  const orderTotalsMap = new Map<string, { payment: bigint; base: bigint }>();
  for (const order of input.orders) {
    orderTotalsMap.set(order.id, { payment: 0n, base: 0n });
  }
  for (const item of finalItems) {
    const bucket = orderTotalsMap.get(item.orderId)!;
    bucket.payment += item.allocatedPayment;
    bucket.base += item.allocatedBase;
  }

  const finalOrders: ReallocatedOrderTotals[] = input.orders.map((order) => {
    const totals = orderTotalsMap.get(order.id)!;
    safeMinorUnits(totals.payment);
    safeMinorUnits(totals.base);
    return {
      id: order.id,
      allocatedPayment: totals.payment,
      allocatedBase: totals.base,
    };
  });

  const frozenCrowdedOut =
    frozenCount > 0 &&
    hasPositiveNetWeight &&
    remainingPaymentPool === 0n &&
    input.paymentAmount > 0n;

  const reconcileStatus = computePaymentReconcileStatus({
    paymentAmount: input.paymentAmount,
    paymentBaseAmount: input.paymentBaseAmount,
    paymentCurrency: input.paymentCurrency,
    spaceBaseCurrency: input.spaceBaseCurrency,
    platformDiscount: input.platformDiscount,
    platformFee: input.platformFee,
    orders: input.orders,
    items: input.items.map((orig, index) => ({
      ...orig,
      allocatedOrder: finalItems[index]!.allocatedOrder,
      allocatedPayment: finalItems[index]!.allocatedPayment,
      allocatedBase: finalItems[index]!.allocatedBase,
    })),
    poolExhausted,
    frozenCrowdedOut,
  });

  return {
    items: finalItems,
    orders: finalOrders,
    reconcileStatus,
    remainingPaymentPool,
    remainingBasePool,
    poolExhausted,
  };
}
