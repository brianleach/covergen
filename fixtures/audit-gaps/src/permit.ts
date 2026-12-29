/** A permit has expired once it is older than a month of days. */
export function permitExpired(days: number): boolean {
  return days > 30;
}
