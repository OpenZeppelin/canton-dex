import type { PoolMarketHistoryPoint } from '@canton-dex/client';
import {
  compareDecimals,
  decimalRatio,
  decimalText,
  multiplyDecimals,
  parseDecimal,
  subtractDecimals,
} from '../../lib/decimal';

const WIDTH = 640;
const HEIGHT = 200;
const PADDING = 12;
type PriceObservation = Pick<PoolMarketHistoryPoint, 'at' | 'spotPrice'>;
interface PriceChartOptions {
  window?: { from: string; to: string };
  /** Minimum vertical range as a fraction of the observed price midpoint. */
  minRelativeRange?: string;
}

function timestamp(at: string): bigint | null {
  const match = /^(\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2})(?:\.(\d{1,9}))?Z$/.exec(at);
  const millis = match ? Date.parse(`${match[1]}Z`) : NaN;
  if (!match || !Number.isFinite(millis)) return null;
  return BigInt(millis) * 1_000_000n + BigInt((match[2] ?? '').padEnd(9, '0'));
}

export function priceChart(history: readonly PriceObservation[], options: PriceChartOptions = {}) {
  const windowFrom = options.window ? timestamp(options.window.from) : null;
  const windowTo = options.window ? timestamp(options.window.to) : null;
  const window =
    windowFrom !== null && windowTo !== null && windowTo > windowFrom ? { from: windowFrom, to: windowTo } : null;
  // History pages arrive newest first; reverse ties too before sorting by their exact timestamp.
  const points = [...history]
    .reverse()
    .map((point) => ({
      point,
      price: point.spotPrice === null ? null : parseDecimal(point.spotPrice),
      time: timestamp(point.at),
    }))
    .filter(
      (item): item is typeof item & { time: bigint; point: PriceObservation & { spotPrice: string } } =>
        item.price !== null && item.price.units > 0n && item.time !== null,
    )
    .filter((item) => !window || (item.time >= window.from && item.time <= window.to))
    .sort((left, right) => (left.time < right.time ? -1 : left.time > right.time ? 1 : 0));
  if (points.length === 0) return null;
  const first = points[0]!;
  const last = points[points.length - 1]!;
  const prices = points.map((item) => item.price!);
  const low = prices.reduce((minimum, price) => (compareDecimals(price, minimum) < 0 ? price : minimum));
  const high = prices.reduce((maximum, price) => (compareDecimals(price, maximum) > 0 ? price : maximum));
  const range = subtractDecimals(high, low);
  const minimumFraction = options.minRelativeRange ? parseDecimal(options.minRelativeRange) : null;
  const half = { units: 5n, scale: 1 };
  const midpoint = subtractDecimals(high, multiplyDecimals(range, half));
  const minimumRange =
    minimumFraction && minimumFraction.units > 0n ? multiplyDecimals(midpoint, minimumFraction) : range;
  const plotRange = compareDecimals(minimumRange, range) > 0 ? minimumRange : range;
  const plotLow = subtractDecimals(low, multiplyDecimals(subtractDecimals(plotRange, range), half));
  const start = window?.from ?? first.time;
  const duration = (window?.to ?? last.time) - start;
  const coordinates = points.map((item, index) => {
    const fraction =
      duration === 0n
        ? points.length === 1
          ? 0.5
          : index / (points.length - 1)
        : Number(item.time - start) / Number(duration);
    const level = decimalRatio(subtractDecimals(item.price!, plotLow), plotRange) ?? 0.5;
    return `${PADDING + fraction * (WIDTH - PADDING * 2)},${HEIGHT - PADDING - level * (HEIGHT - PADDING * 2)}`;
  });
  return {
    width: WIDTH,
    height: HEIGHT,
    line: coordinates.join(' '),
    points: points.map((item) => item.point),
    first: first.point,
    last: last.point,
    low: decimalText(low),
    high: decimalText(high),
  };
}
