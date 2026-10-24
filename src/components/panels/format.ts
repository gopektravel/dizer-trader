/**
 * Paper Party — deterministic display formatting (shared by the tape and the book)
 *
 * `Number.prototype.toLocaleString` is LOCALE-DEPENDENT: the same number renders as
 * "25,000" in en-US and "25.000" in several European locales. That is fine for the big
 * live numbers in a table, but it is not fine inside generated strings — tooltip text,
 * aria labels and test assertions must not change shape with the machine's locale.
 *
 * These helpers therefore group digits explicitly and ignore the environment, so a
 * tooltip reads "25,000 shares" everywhere.
 */

/** Group an integer with thousands separators: 25000 -> "25,000". */
export function groupCount(value: number): string {
  if (!Number.isFinite(value)) return '--';
  const negative = value < 0;
  const digits = Math.trunc(Math.abs(value)).toString();
  const grouped = digits.replace(/\B(?=(\d{3})+(?!\d))/g, ',');
  return negative ? `-${grouped}` : grouped;
}