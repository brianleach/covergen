/** One line item in a cart. Invented data only. */
export interface Item {
  price: number;
  qty: number;
}

/** Checked by one case, run again by another that checks nothing. */
export function subtotal(items: Item[]): number {
  let total = 0;
  for (const item of items) total += item.price * item.qty;
  return total;
}

/** Ten off a cart of 100 or more. */
export function discountFor(amount: number): number {
  if (amount >= 100) {
    return 10;
  }
  return 0;
}

/** Free shipping over 50, a flat 5 below it. */
export function shippingFor(amount: number): number {
  if (amount > 50) {
    return 0;
  }
  return 5;
}
