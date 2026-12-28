import { discountFor } from "@fixture/pricing/discount";
import { taxFor } from "@fixture/pricing/tax";

/** What an order costs in cents, after the bulk discount and with tax. */
export function orderTotal(cents: number, items: number): number {
  const net = cents - discountFor(cents, items);
  return net + taxFor(net, "home");
}
