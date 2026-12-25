import { AuthError } from "../auth/identity";
import type { LedgerDb } from "../platform/sqlite";
import { assertKeys, optionalText, readEnum } from "./bill-model";
import { allocateMinorUnits, readMinorUnits, safeMinorUnits } from "./purchase-amounts";

const LEG_TYPES = ["funding_account", "channel_promo", "bank_promo", "prepaid_benefit", "third_party_covered"] as const;
const LEG_KEYS = ["leg_type", "funding_account_id", "amount_cents", "base_amount_cents", "label"];
export type PaymentLeg = {
  leg_type: (typeof LEG_TYPES)[number];
  funding_account_id: string | null;
  amount_cents: number;
  base_amount_cents: number | null;
  label: string | null;
};

export function parsePaymentLegs(input: unknown): PaymentLeg[] | null {
  if (input === undefined) return null;
  if (!Array.isArray(input) || input.length > 50) throw new AuthError(400, "invalid_payment_legs");
  const seen = new Set<string>();
  return input.map((leg: unknown) => {
    if (!leg || typeof leg !== "object" || Array.isArray(leg)) throw new AuthError(400, "invalid_payment_legs");
    const fields = leg as Record<string, unknown>;
    assertKeys(fields, LEG_KEYS);
    const type = readEnum(fields.leg_type, LEG_TYPES, "leg_type");
    const account = optionalText(fields.funding_account_id, "funding_account_id");
    if (type === "funding_account" ? !account || seen.has(account) : account !== null) {
      throw new AuthError(400, "invalid_payment_leg_account");
    }
    if (account) seen.add(account);
    return {
      leg_type: type,
      funding_account_id: account,
      amount_cents: safeMinorUnits(readMinorUnits(fields.amount_cents, 1)),
      base_amount_cents: fields.base_amount_cents == null ? null : safeMinorUnits(readMinorUnits(fields.base_amount_cents)),
      label: optionalText(fields.label, "label", 200),
    };
  });
}

export function legTotals(legs: readonly PaymentLeg[]) {
  const funding = legs.filter((leg) => leg.leg_type === "funding_account");
  return {
    funding,
    amount: sumAmounts(funding),
    discount: sumAmounts(legs.filter((leg) => leg.leg_type !== "funding_account")),
    fundingAccountId: funding.length === 1 ? funding[0]!.funding_account_id : null,
  };
}

function sumAmounts(legs: readonly PaymentLeg[]) {
  return BigInt(safeMinorUnits(legs.reduce((sum, leg) => sum + BigInt(leg.amount_cents), 0n)));
}

export function buildPaymentLegs(args: {
  explicit: PaymentLeg[] | null;
  account: string | null;
  amount: bigint;
  base: bigint;
  discount: bigint;
  sameCurrency: boolean;
  allowMissingFunding?: boolean;
}): PaymentLeg[] {
  const { explicit, account, amount, base, discount, sameCurrency } = args;
  const legs = explicit?.map((leg) => ({ ...leg })) ?? [];
  if (explicit === null && account && amount > 0n) {
    legs.push({
      leg_type: "funding_account",
      funding_account_id: account,
      amount_cents: safeMinorUnits(amount),
      base_amount_cents: safeMinorUnits(base),
      label: null,
    });
  }
  if (explicit === null && discount > 0n) {
    legs.push({
      leg_type: "channel_promo",
      funding_account_id: null,
      amount_cents: safeMinorUnits(discount),
      base_amount_cents: sameCurrency ? safeMinorUnits(discount) : null,
      label: null,
    });
  }

  const totals = legTotals(legs);
  if (totals.discount !== discount || (explicit && account && totals.fundingAccountId !== account)) {
    throw new AuthError(400, "payment_leg_discount_or_account_mismatch");
  }

  for (const leg of legs) {
    if (!sameCurrency) continue;
    if (leg.base_amount_cents !== null && leg.base_amount_cents !== leg.amount_cents) {
      throw new AuthError(400, "payment_leg_base_amount_mismatch");
    }
    leg.base_amount_cents = leg.amount_cents;
  }
  if (args.allowMissingFunding && !totals.funding.length && amount > 0n) return legs;
  if (totals.amount !== amount) throw new AuthError(400, "payment_leg_amount_mismatch");

  const missingBase = totals.funding.filter((leg) => leg.base_amount_cents === null);
  const suppliedBase = totals.funding.reduce((sum, leg) => sum + BigInt(leg.base_amount_cents ?? 0), 0n);
  const remainder = base - suppliedBase;
  if (remainder < 0n || (!missingBase.length && remainder !== 0n)) {
    throw new AuthError(400, "payment_leg_base_amount_mismatch");
  }
  const shares = allocateMinorUnits(
    remainder,
    missingBase.map((leg) => BigInt(leg.amount_cents)),
    missingBase.map((leg) => leg.funding_account_id!),
  );
  missingBase.forEach((leg, index) => {
    leg.base_amount_cents = safeMinorUnits(shares[index]!);
  });
  return legs;
}

export function loadPaymentLegs(db: LedgerDb, spaceId: string, paymentIds: readonly string[]) {
  const byPayment = new Map<string, PaymentLeg[]>();
  for (let start = 0; start < paymentIds.length; start += 80) {
    const ids = paymentIds.slice(start, start + 80);
    const rows = db.all<PaymentLeg & { payment_id: string }>(
      `SELECT payment_id, leg_type, funding_account_id, amount_cents, base_amount_cents, label
       FROM payment_legs WHERE space_id = ? AND payment_id IN (${ids.map(() => "?").join(", ")})
       ORDER BY sort_order, id`,
      spaceId,
      ...ids,
    );
    for (const { payment_id, ...leg } of rows) {
      const legs = byPayment.get(payment_id) ?? [];
      legs.push(leg);
      byPayment.set(payment_id, legs);
    }
  }
  return byPayment;
}

export function insertPaymentLegsInTx(
  db: LedgerDb,
  spaceId: string,
  paymentId: string,
  legs: readonly PaymentLeg[],
  now: string,
): void {
  for (let i = 0; i < legs.length; i += 1) {
    const leg = legs[i]!;
    db.run(
      `INSERT INTO payment_legs
         (id, space_id, payment_id, leg_type, funding_account_id, amount_cents, base_amount_cents, label, sort_order, created_at, updated_at)
       VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
      crypto.randomUUID(),
      spaceId,
      paymentId,
      leg.leg_type,
      leg.funding_account_id,
      leg.amount_cents,
      leg.base_amount_cents,
      leg.label,
      i,
      now,
      now,
    );
  }
}

const FUNDING_CONSERVED = `
  p.amount_cents = COALESCE((SELECT SUM(amount_cents) FROM payment_legs
    WHERE space_id = p.space_id AND payment_id = p.id AND leg_type = 'funding_account'), 0)
  AND p.base_amount_cents = COALESCE((SELECT SUM(base_amount_cents) FROM payment_legs
    WHERE space_id = p.space_id AND payment_id = p.id AND leg_type = 'funding_account'), 0)
  AND (p.amount_cents > 0 OR p.platform_discount_cents > 0 OR NOT EXISTS (
    SELECT 1 FROM orders o JOIN order_items oi ON oi.space_id = o.space_id AND oi.order_id = o.id
    WHERE o.space_id = p.space_id AND o.payment_id = p.id AND oi.gross_order_cents > 0
  ))`;

export function hasReconciliableFunding(db: LedgerDb, spaceId: string, paymentId: string): boolean {
  return Boolean(
    db.get(`SELECT 1 FROM payments p WHERE p.space_id = ? AND p.id = ? AND ${FUNDING_CONSERVED}`, spaceId, paymentId),
  );
}

export function assertPaymentFundingConservedInTx(
  db: LedgerDb,
  spaceId: string,
  paymentId: string,
  failure = new AuthError(409, "purchase_write_conflict"),
): void {
  const ok = db.get(
    `SELECT 1 FROM payments p WHERE p.space_id = ? AND p.id = ?
     AND p.platform_discount_cents = COALESCE((SELECT SUM(amount_cents) FROM payment_legs
       WHERE space_id = p.space_id AND payment_id = p.id AND leg_type != 'funding_account'), 0)
     AND p.funding_account_id IS (SELECT CASE WHEN COUNT(*) = 1 THEN MIN(funding_account_id) END FROM payment_legs
       WHERE space_id = p.space_id AND payment_id = p.id AND leg_type = 'funding_account')
     AND (p.reconcile_status != 'reconciled' OR (${FUNDING_CONSERVED}))`,
    spaceId,
    paymentId,
  );
  if (!ok) throw failure;
}

export function assertFundingAccountsActiveInTx(
  db: LedgerDb,
  spaceId: string,
  accounts: readonly string[],
  failure = new AuthError(400, "funding_account_required"),
): void {
  if (accounts.length === 0) return;
  const unique = [...new Set(accounts)];
  const count = db.value<number>(
    `SELECT COUNT(*) AS n FROM accounts
     WHERE space_id = ? AND account_kind = 'funding_account'
       AND is_archived = 0 AND id IN (${unique.map(() => "?").join(", ")})`,
    "n",
    spaceId,
    ...unique,
  );
  if (count !== unique.length) throw failure;
}
