import type { ReactNode } from 'react';

/** Label and value pairs in two columns, as a request's details or a position are shown. */
export function DefinitionList({
  rows,
  label,
  valueClassName = '',
}: {
  rows: readonly (readonly [string, ReactNode])[];
  /** Names the list for assistive technology when no heading does. */
  label?: string;
  valueClassName?: string;
}) {
  return (
    <dl aria-label={label} className="grid grid-cols-[minmax(0,auto)_minmax(0,1fr)] gap-x-5 gap-y-2 text-sm">
      {rows.map(([label, value]) => (
        <div key={label} className="contents">
          <dt className="pool-caption">{label}</dt>
          <dd className={`wrap-anywhere ${valueClassName}`.trim()}>{value}</dd>
        </div>
      ))}
    </dl>
  );
}
