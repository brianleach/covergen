/** Called by the kept case and the redundant one, checked by the kept case only. */
export function addFee(amount: number, rate: number): number {
  return Math.round(amount * (1 + rate));
}

/** Called only by the case that asserts nothing about what it returns. */
export function bandFor(amount: number): string {
  if (amount > 500) {
    return "large";
  }
  return "small";
}
