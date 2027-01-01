/** A voucher takes 5 off a fee of 10 or more. */
export function applyVoucher(fee: number): number {
  if (fee < 10) {
    return fee;
  }
  return fee - 5;
}
