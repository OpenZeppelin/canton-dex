import { Card } from '@openzeppelin/ui-components';
import type { LucideIcon } from 'lucide-react';
import { useId, type CSSProperties } from 'react';
import { formatCount } from '../../app/helpers';

/** The scale steps of a chart: one, two or five times a power of ten. */
const SCALE_STEPS = [1, 2, 5] as const;
/** A chart of this many days or fewer labels each day by its weekday. */
const WEEKDAY_LABEL_DAYS = 7;
/** A longer chart labels this many days: the first, the last and two evenly between them. */
const DATE_LABEL_COUNT = 4;
/** A chart of up to this many days, but more than a week, keeps a visible space between its bars. */
const MONTH_CHART_DAYS = 31;
/** The space between two bars, narrower as the range grows so that every day fits. */
const getBarGap = (dayCount: number) =>
  dayCount <= WEEKDAY_LABEL_DAYS ? '0.55rem' : dayCount <= MONTH_CHART_DAYS ? '3px' : '1px';

/**
 * The top of a chart scale for counts up to `largest`: twice the smallest scale step that is at least half of it, so the
 * middle of the scale is a whole number. Charts that share it can be compared bar for bar.
 */
export function getChartScaleTop(largest: number) {
  const half = Math.max(1, largest / 2);
  for (let power = 1; ; power *= 10) {
    const step = SCALE_STEPS.map((multiple) => multiple * power).find((candidate) => candidate >= half);
    if (step !== undefined) return step * 2;
  }
}

const formatFullDay = (date: Date) =>
  date.toLocaleDateString(undefined, { weekday: 'short', month: 'short', day: 'numeric' });

/** The days that carry a label, by index, and where each label sits along the axis. */
function listDayLabels(days: readonly { key: string; date: Date }[]) {
  const last = days.length - 1;
  if (days.length <= WEEKDAY_LABEL_DAYS)
    return days.map(({ key, date }, index) => ({
      key,
      text: date.toLocaleDateString(undefined, { weekday: 'narrow' }),
      position: { left: `${String(((index + 0.5) / days.length) * 100)}%` },
      align: 'center',
    }));
  const indexes = new Set(
    Array.from({ length: DATE_LABEL_COUNT }, (_, step) => Math.round((last * step) / (DATE_LABEL_COUNT - 1))),
  );
  // The first and last labels align with the plot's edges, so they stay inside the card.
  return [...indexes].map((index) => {
    const day = days[index];
    return {
      key: day?.key ?? String(index),
      text: day?.date.toLocaleDateString(undefined, { month: 'short', day: 'numeric' }) ?? '',
      position:
        index === 0
          ? { left: '0' }
          : index === last
            ? { right: '0' }
            : { left: `${String(((index + 0.5) / days.length) * 100)}%` },
      align: index === 0 ? 'start' : index === last ? 'end' : 'center',
    };
  });
}

/**
 * How many requests of one kind the pool received each day, as bars on the scale from 0 to `scaleTop`, with a table of
 * the same counts for assistive technology. Days without requests show as empty bars. While the requests load, the
 * chart keeps its frame and days but shows no bars, scale or counts.
 */
export function DailyRequestsChart({
  title,
  noun,
  Icon,
  color,
  days,
  counts,
  scaleTop,
}: {
  title: string;
  /** One request of the kind, such as `deposit`. */
  noun: string;
  Icon: LucideIcon;
  /** A CSS color for the bars. */
  color: string;
  days: readonly { key: string; date: Date }[];
  /** Undefined while the requests load. */
  counts: readonly number[] | undefined;
  /** The top of the scale, from `getChartScaleTop`, which the charts of one range share. Undefined while loading. */
  scaleTop: number | undefined;
}) {
  const titleId = useId();

  return (
    <Card className="pool-chart-card" aria-labelledby={titleId} aria-busy={!counts || undefined} role="group">
      <h3 id={titleId} className="pool-chart-title">
        <Icon aria-hidden="true" />
        {title}
      </h3>
      <div
        className="pool-chart"
        aria-hidden="true"
        style={{ '--pool-chart-color': color, '--pool-chart-gap': getBarGap(days.length) } as CSSProperties}
      >
        <div className="pool-chart-scale">
          {counts && scaleTop !== undefined && (
            <>
              <span>{scaleTop}</span>
              <span>{scaleTop / 2}</span>
              <span>0</span>
            </>
          )}
        </div>
        <div className="pool-chart-plot">
          {counts &&
            scaleTop !== undefined &&
            days.map(({ key, date }, index) => (
              <span
                key={key}
                className="pool-chart-bar"
                style={{ height: `${String(Math.min(1, (counts[index] ?? 0) / scaleTop) * 100)}%` }}
                title={`${formatFullDay(date)}: ${formatCount(counts[index] ?? 0, noun)}`}
              />
            ))}
        </div>
        <div className="pool-chart-days">
          {listDayLabels(days).map(({ key, text, position, align }) => (
            <span key={key} className={`pool-chart-day pool-chart-day-${align}`} style={position}>
              {text}
            </span>
          ))}
        </div>
      </div>
      {counts && (
        <table className="sr-only">
          <caption>{title} per day</caption>
          <thead>
            <tr>
              <th scope="col">Day</th>
              <th scope="col">Requests</th>
            </tr>
          </thead>
          <tbody>
            {days.map(({ key, date }, index) => (
              <tr key={key}>
                <th scope="row">{formatFullDay(date)}</th>
                <td>{counts[index] ?? 0}</td>
              </tr>
            ))}
          </tbody>
        </table>
      )}
    </Card>
  );
}
