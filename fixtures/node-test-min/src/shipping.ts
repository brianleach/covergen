/** Prices a parcel. No test loads this file, so Node never reports it. */
import { applyRate } from "./rates.js";

export interface Parcel {
  grams: number;
  express?: boolean;
}

export type Zone = "near" | "far";

const BASE = 400;

export function quote(parcel: Parcel, zone: Zone): number {
  // Heavy parcels pay double.
  if (parcel.grams > 2000) {
    return BASE * 2;
  }
  if (parcel.express && zone === "far") {
    return BASE + 600;
  }
  const extra = zone === "far" ? 250 : 0;
  return applyRate(BASE + extra, 0.1);
}
