/** A deposit is kept once the skates are more than 30 days late. The branch never touches this file. */
export function depositKept(daysLate: number): boolean {
  return daysLate > 30;
}
