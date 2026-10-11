import type { CSSProperties } from 'react';
import { formatDecimal, formatExact } from '../lib/decimal';
import './metric-number.css';

/** A rounded metric that fits its column, with the exact amount available on hover. */
export function MetricNumber({ value, suffix }: { value: string; suffix?: string }) {
  const leadingZeros = /^-?0\.(0*)/.exec(value)?.[1]?.length ?? 0;
  const unit = suffix ? ` ${suffix}` : '';
  const shown = `${formatDecimal(value, { maxFractionDigits: Math.max(4, leadingZeros + 2) })}${unit}`;
  const style = { '--metric-character-width': Math.max(1, shown.length * 0.65) } as CSSProperties;

  return (
    <span className="metric-number" title={`${formatExact(value)}${unit}`} style={style}>
      <span className="metric-number-value">{shown}</span>
    </span>
  );
}
