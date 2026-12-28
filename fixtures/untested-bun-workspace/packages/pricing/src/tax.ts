export type Region = "home" | "abroad";

/** Sales tax in cents. */
export function taxFor(cents: number, region: Region): number {
  if (cents <= 0) {
    return 0;
  }
  const rate = region === "home" ? 0.2 : 0;
  return Math.round(cents * rate);
}
