import type { PoolSummary } from '@canton-dex/client';
import {
  Button,
  Card,
  DataTable,
  Dialog,
  DialogContent,
  DialogDescription,
  DialogHeader,
  DialogTitle,
  DialogTrigger,
  type DataTableColumn,
  type DataTableName,
  type DataTableSortState,
} from '@openzeppelin/ui-components';
import { ChevronRight } from 'lucide-react';
import { useState, type MouseEvent, type ReactNode, type Ref } from 'react';
import { formatPoolPair, formatRequestReference, formatShortId } from './helpers';
import { NoValue } from './NoValue';
import { RequestSettlement, SettlementBadge, type RequestSettlementView } from './RequestSettlement';
import './pools.css';

/** One or more lines of a cell: the first in the main style, the others below it in a muted one. */
export type CellLineTexts = readonly [string, ...string[]];

/** A click on a row outside its controls opens the details of the row, as the request reference does. */
function openClickedRowDetails(event: MouseEvent<HTMLElement>) {
  const { target, currentTarget } = event;
  if (!(target instanceof Element) || !currentTarget.contains(target)) return;
  if (target.closest('button, a, input, select, textarea')) return;
  // A text selection in a row, such as an amount to copy, keeps the details closed.
  if (window.getSelection()?.isCollapsed === false) return;
  target.closest('tr')?.querySelector<HTMLElement>('[data-request-details]')?.click();
}

export function CellLines({ lines: [primary, ...secondary] }: { lines: CellLineTexts }) {
  return (
    <span className="request-table-lines">
      <span className="request-table-primary">{primary}</span>
      {secondary.map((line, index) => (
        <span key={index} className="request-table-secondary">
          {line}
        </span>
      ))}
    </span>
  );
}

/** The local date above the local time. */
export function DateLines({ time }: { time: string }) {
  const date = new Date(time);
  return (
    <time dateTime={Number.isNaN(date.getTime()) ? undefined : date.toISOString()} className="request-table-lines">
      <span className="request-table-primary">{date.toLocaleDateString(undefined, { dateStyle: 'medium' })}</span>
      <span className="request-table-secondary">{date.toLocaleTimeString(undefined, { timeStyle: 'short' })}</span>
    </time>
  );
}

/**
 * The control in a table row that opens the row's details, which a click on the row outside its controls also opens:
 * the title, the status badge and `caption`, then `children`. `inactive` closes the details and keeps them closed, such
 * as while their tab is hidden.
 */
export function RowDetailsDialog({
  trigger,
  title,
  status,
  caption,
  inactive = false,
  titleRef,
  children,
}: {
  /** What the row shows of the control, its accessible name, its full text on hover and its style. */
  trigger: { content: ReactNode; label: string; hint: string; className: string };
  title: string;
  status: ReactNode;
  /** Follows the status badge, such as the creation time. */
  caption?: ReactNode;
  inactive?: boolean;
  /** Receives the title, which can take the focus. */
  titleRef?: Ref<HTMLHeadingElement> | undefined;
  children: ReactNode;
}) {
  const [open, setOpen] = useState(false);
  if (open && inactive) setOpen(false);
  return (
    <Dialog open={open} onOpenChange={setOpen}>
      <DialogTrigger asChild>
        <Button
          type="button"
          variant="link"
          className={trigger.className}
          title={trigger.hint}
          aria-label={trigger.label}
          data-request-details=""
        >
          {trigger.content}
        </Button>
      </DialogTrigger>
      <DialogContent className="sm:max-w-2xl">
        <DialogHeader>
          <DialogTitle ref={titleRef} tabIndex={titleRef ? -1 : undefined}>
            {title}
          </DialogTitle>
          <DialogDescription asChild>
            <div className="flex flex-wrap items-center gap-x-3 gap-y-1">
              {status}
              {caption && <span>{caption}</span>}
            </div>
          </DialogDescription>
        </DialogHeader>
        {children}
      </DialogContent>
    </Dialog>
  );
}

/**
 * The shortened reference of a request, which opens its details: the title, the settlement badge and `caption`, then
 * `children`. `inactive` closes the details and keeps them closed, such as while their tab is hidden.
 */
export function RequestDetailsDialog({
  name,
  reference,
  subject = 'request',
  settlement,
  caption,
  inactive = false,
  titleRef,
  children,
}: {
  /** Names one request in the title, such as `Deposit request`. */
  name: string;
  reference: string;
  /** Names the request in the label of the reference, such as `claim`. */
  subject?: string;
  settlement: RequestSettlementView;
  /** Follows the settlement badge, such as the creation time. */
  caption?: ReactNode;
  inactive?: boolean;
  /** Receives the title, which can take the focus. */
  titleRef?: Ref<HTMLHeadingElement>;
  children: ReactNode;
}) {
  const shortReference = formatRequestReference(reference);
  return (
    <RowDetailsDialog
      trigger={{
        content: shortReference,
        label: `Details for ${subject} ${shortReference}`,
        hint: reference,
        className: 'request-table-reference',
      }}
      title={`${name} ${shortReference}`}
      status={<SettlementBadge view={settlement} />}
      caption={caption}
      inactive={inactive}
      titleRef={titleRef}
    >
      {children}
    </RowDetailsDialog>
  );
}

/** The card of a request list: the search, the count and the refresh above `children`, such as the table. */
export function RequestTableCard({
  search,
  count,
  refresh,
  children,
}: {
  search: ReactNode;
  count: string | undefined;
  refresh: ReactNode;
  children: ReactNode;
}) {
  return (
    <Card className="workspace-card request-table-card">
      <div className="request-table-toolbar">
        {search}
        <div className="request-table-toolbar-end">
          <p className="request-table-count" aria-live="polite" aria-atomic="true">
            {count}
          </p>
          {refresh}
        </div>
      </div>
      {children}
    </Card>
  );
}

const detailsColumn: DataTableColumn<unknown> = {
  id: 'details',
  header: <span className="sr-only">Details</span>,
  headerLabel: 'Details',
  headerClassName: 'request-table-col-details',
  align: 'end',
  cell: () => <ChevronRight aria-hidden="true" className="request-table-chevron" />,
};

/**
 * The rows of a request list with a chevron at the end of each. The first column holds the `RequestDetailsDialog` of
 * the row, or another control marked `data-request-details`, which a click on the row outside its controls also opens.
 * `sort` and `onSortChange` order the rows by a sortable column.
 */
export function RequestDataTable<T>({
  name,
  rows,
  getRowKey,
  empty,
  columns,
  ...sorting
}: {
  name: DataTableName;
  rows: readonly T[];
  getRowKey: (row: T) => string;
  /** Replaces the rows when there are none. */
  empty: string;
  columns: readonly DataTableColumn<T>[];
  sort?: DataTableSortState | null;
  onSortChange?: (sort: DataTableSortState | null) => void;
}) {
  return (
    <div onClick={openClickedRowDetails}>
      <DataTable<T>
        {...name}
        {...sorting}
        rows={rows}
        getRowKey={getRowKey}
        getRowClassName={() => 'request-table-row'}
        className="request-table"
        emptyState={<p className="request-table-empty">{empty}</p>}
        columns={[...columns, detailsColumn]}
      />
    </div>
  );
}

/** The pool of a request: its pair, or its shortened ID while the pool is unknown. */
export const createPoolColumn = <T extends { poolId: string }>(
  findPool: (poolId: string) => PoolSummary | undefined,
): DataTableColumn<T> => ({
  id: 'pool',
  header: 'Pool',
  headerClassName: 'request-table-col-pool',
  cell: ({ poolId }) => {
    const pool = findPool(poolId);
    return pool ? (
      <span className="request-table-pool">{formatPoolPair(pool)}</span>
    ) : (
      <code className="request-table-secondary" title={poolId}>
        {formatShortId(poolId)}
      </code>
    );
  },
});

/** A column of `CellLines`, with a dash for a row without lines. */
export const createLinesColumn = <T,>(
  id: string,
  header: string,
  getLines: (row: T) => CellLineTexts | undefined,
): DataTableColumn<T> => ({
  id,
  header,
  headerClassName: `request-table-col-${id}`,
  cell: (row) => {
    const lines = getLines(row);
    return lines ? <CellLines lines={lines} /> : <NoValue />;
  },
});

/** The settlement badge of each row, with where the trader's tokens stand below it. */
export const createSettlementColumn = <T,>(
  header: string,
  getSettlement: (row: T) => RequestSettlementView,
): DataTableColumn<T> => ({
  id: 'settlement',
  header,
  headerClassName: 'request-table-col-settlement',
  cell: (row) => <RequestSettlement view={getSettlement(row)} />,
});

/** A column of `DateLines`, with a dash for a row without a time. */
export const createDateColumn = <T,>(
  id: string,
  header: string,
  getTime: (row: T) => string | undefined,
): DataTableColumn<T> => ({
  id,
  header,
  headerClassName: `request-table-col-${id}`,
  cell: (row) => {
    const time = getTime(row);
    return time === undefined ? <NoValue /> : <DateLines time={time} />;
  },
});
