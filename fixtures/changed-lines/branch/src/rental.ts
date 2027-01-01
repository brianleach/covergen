/** Skate rental is 3 an hour, and never more than 20. */
export function rentalFee(hours: number): number {
  const fee = hours * 3;
  if (fee > 20) return 20;
  return fee;
}

/** At the weekend a rental of more than 4 hours costs 5 on top. */
export function weekendFee(hours: number): number {
  const fee = rentalFee(hours);
  if (hours > 4) {
    return fee + 5;
  }
  return fee;
}

/** No test asks about a single hour. That hole was here before the branch. */
export function rentalLabel(hours: number): string {
  if (hours === 1) {
    return "1 hour";
  }
  return `${hours} hours`;
}
