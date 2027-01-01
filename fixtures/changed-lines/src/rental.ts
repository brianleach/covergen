/** Skate rental is 3 an hour. */
export function rentalFee(hours: number): number {
  return hours * 3;
}

/** No test asks about a single hour. That hole was here before the branch. */
export function rentalLabel(hours: number): string {
  if (hours === 1) {
    return "1 hour";
  }
  return `${hours} hours`;
}
