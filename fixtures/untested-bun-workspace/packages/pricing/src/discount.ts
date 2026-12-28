/** The bulk discount in cents. This package has no test file at all. */
export function discountFor(cents: number, items: number): number {
  if (items >= 10) {
    return Math.round(cents * 0.1);
  }
  return 0;
}
