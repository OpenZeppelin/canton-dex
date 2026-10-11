/** Compare ledger timestamps without discarding their sub-millisecond precision. */
export function compareInstants(left: string, right: string): number {
  const milliseconds = Date.parse(left) - Date.parse(right);
  if (milliseconds !== 0) return Number.isNaN(milliseconds) ? 0 : milliseconds;
  const fraction = (value: string) => /\.(\d+)(?:Z|[+-]\d{2}:\d{2})$/.exec(value)?.[1] ?? '';
  const a = fraction(left);
  const b = fraction(right);
  const width = Math.max(a.length, b.length);
  return a.padEnd(width, '0').localeCompare(b.padEnd(width, '0'));
}
