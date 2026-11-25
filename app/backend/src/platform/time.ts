/** PostgreSQL `timestamptz` text in a UTC session, for example `2026-09-23 10:11:12.1234+00`. */
const POSTGRES_UTC = /^(\d{4}-\d{2}-\d{2}) (\d{2}:\d{2}:\d{2})(?:\.(\d{1,6}))?\+00$/;

/**
 * Formats a PostgreSQL UTC timestamp as an API instant: UTC with `Z` and the fewest fraction
 * digits of 0, 3, 6 or 9 that keep the value exact. Unexpected formats throw.
 */
export function isoInstant(postgres: string): string {
  const [, date, time, fraction = ''] = POSTGRES_UTC.exec(postgres) ?? [];
  if (date === undefined || time === undefined) throw new Error(`Unexpected PostgreSQL timestamp ${postgres}`);
  const digits = fraction.replace(/0+$/, '');
  const exact = digits && `.${digits.padEnd(Math.ceil(digits.length / 3) * 3, '0')}`;
  return `${date}T${time}${exact}Z`;
}
