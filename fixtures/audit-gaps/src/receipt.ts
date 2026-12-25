import { parkingFee } from "./parking.js";

/** One line of a parking receipt. */
export function receiptLine(hours: number): string {
  return `${hours}h: ${parkingFee(hours)}`;
}
