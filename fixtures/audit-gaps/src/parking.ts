/** The first hour is free, then 3 for every hour, and never more than 20. */
export function parkingFee(hours: number): number {
  if (hours <= 1) return 0;
  const fee = hours * 3;
  if (fee > 20) return 20;
  return fee;
}
