/** Prices a parcel. No test loads this file, so bun never reports it. */
import { applyRate } from "./rates.js";

export interface Parcel {
  grams: number;
  express?: boolean;
}

export type Zone = "near" | "far";

// bun has no entry for the line the return type is on, whatever a test runs.
export function quote(
  parcel: Parcel,
  zone: Zone,
): number {
  // Heavy parcels pay double.
  if (parcel.grams > 2000) {
    return 800;
  }
  if (parcel.express && zone === "far") {
    return 1000;
  }
  const extra = zone === "far" ? 250 : 0;
  return applyRate(400 + extra, 0.1);
}
