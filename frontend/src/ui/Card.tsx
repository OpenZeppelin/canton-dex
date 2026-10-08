import {
  Card as OzCard,
  CardDescription as OzCardDescription,
  CardHeader as OzCardHeader,
} from '@openzeppelin/ui-components';
import { cn } from '@openzeppelin/ui-utils';
import type { ComponentProps, ReactNode, Ref } from 'react';

/** Shared surface and elevation for venue panels. */
export function Card({ children, padded = false, className, ...rest }: ComponentProps<'div'> & { padded?: boolean }) {
  return (
    <OzCard className={cn('dx-card rounded-3xl shadow-card', padded && 'p-5 sm:p-6', className)} {...rest}>
      {children}
    </OzCard>
  );
}

/**
 * The top of a card: what it holds, and what can be done to it.
 *
 * OpenZeppelin's `CardTitle` is a styled `div`. A card title is a heading, and
 * a reader moving by headings needs to find it, so this writes a real `h2`.
 */
export function CardHeader({
  title,
  description,
  actions,
  titleId,
  titleRef,
  titleTabIndex,
}: {
  title: ReactNode;
  description?: ReactNode;
  actions?: ReactNode;
  /**
   * Names the heading, so a table inside the card can point at it with
   * `aria-labelledby` instead of repeating the words in its own caption.
   * The owner mints it with React's `useId`; a literal would collide if the
   * card were ever mounted twice on one screen.
   */
  titleId?: string;
  titleRef?: Ref<HTMLHeadingElement>;
  titleTabIndex?: number;
}) {
  return (
    <OzCardHeader className="dx-card-header flex-row flex-wrap items-center justify-between gap-4 border-b px-5 py-5 sm:px-6">
      <div>
        <h2
          ref={titleRef}
          tabIndex={titleTabIndex}
          {...(titleId ? { id: titleId } : {})}
          className="text-[1.0625rem] leading-tight font-semibold tracking-[-0.02em]"
        >
          {title}
        </h2>
        {description ? <OzCardDescription className="mt-0.5 text-xs">{description}</OzCardDescription> : null}
      </div>
      {actions ? <div className="flex items-center gap-3">{actions}</div> : null}
    </OzCardHeader>
  );
}

interface DataListItem {
  label: string;
  value: ReactNode;
}

/**
 * A run of labelled values.
 *
 * `summary` reads down the right edge, for a quote or a receipt, and aligns
 * its figures so a reader can compare them down the column.
 */
export function DataList({ items, variant = 'default' }: { items: DataListItem[]; variant?: 'default' | 'summary' }) {
  const summary = variant === 'summary';
  return (
    <dl
      className={
        summary
          ? 'grid grid-cols-[minmax(0,1fr)_auto] gap-x-4 gap-y-2 text-xs'
          : 'grid grid-cols-[minmax(0,auto)_minmax(min-content,1fr)] gap-x-5 gap-y-2.5 text-sm'
      }
    >
      {items.map((item) => (
        <div key={item.label} className="contents">
          <dt className="text-muted-foreground text-xs">{item.label}</dt>
          <dd className={summary ? 'text-right tabular-nums' : '[overflow-wrap:anywhere]'}>{item.value}</dd>
        </div>
      ))}
    </dl>
  );
}
