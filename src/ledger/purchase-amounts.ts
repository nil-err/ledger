import { AuthError } from "../auth/identity";

type Ratio = { num: bigint; den: bigint };

export function safeMinorUnits(value: bigint): number {
  if (value < 0n || value > BigInt(Number.MAX_SAFE_INTEGER)) {
    throw new AuthError(400, "invalid_amount");
  }
  return Number(value);
}

export function roundHalfUp(amount: bigint, { num, den }: Ratio): bigint {
  return (amount * num + den / 2n) / den;
}

export function allocateMinorUnits(total: bigint, weights: readonly bigint[]): bigint[] {
  const weightSum = weights.reduce((sum, weight) => sum + weight, 0n);
  if (total === 0n) return weights.map(() => 0n);
  const denominator = weightSum || BigInt(weights.length);
  const shares = weights.map((weight, index) => {
    const numerator = total * (weightSum === 0n ? 1n : weight);
    return { index, amount: numerator / denominator, remainder: numerator % denominator };
  });

  let unallocated = total - shares.reduce((sum, share) => sum + share.amount, 0n);
  const byRemainder = [...shares].sort((a, b) =>
    a.remainder === b.remainder ? a.index - b.index : a.remainder > b.remainder ? -1 : 1,
  );
  for (const share of byRemainder) {
    if (unallocated === 0n) break;
    share.amount += 1n;
    unallocated -= 1n;
  }
  return shares.map((share) => share.amount);
}
