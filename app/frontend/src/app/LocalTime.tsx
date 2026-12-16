/** A moment in the browser's locale, with its ISO form for assistive technology. */
export function LocalTime({ time }: { time: number | string }) {
  const date = new Date(time);
  return <time dateTime={Number.isNaN(date.getTime()) ? undefined : date.toISOString()}>{date.toLocaleString()}</time>;
}
