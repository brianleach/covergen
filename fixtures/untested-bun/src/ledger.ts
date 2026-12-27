import { applyRate } from "./rates.js";

export function feeFor(amount: number): number {
  if (amount > 500) {
    return applyRate(amount, 0.2) - amount;
  }
  return 10;
}

export class Ledger {
  private total = 0;

  add(amount: number): number {
    if (amount < 0) {
      throw new RangeError("amount must not be negative");
    }
    this.total += amount;
    return this.total;
  }
}
