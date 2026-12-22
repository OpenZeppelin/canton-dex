import type { PoolProposalTerms } from '@canton-dex/client';
import type { BadgeTone, DataTableColumn } from '@openzeppelin/ui-components';
import { useState, type ReactNode } from 'react';
import { ErrorBanner } from '../../app/async';
import { formatCount } from '../../app/helpers';
import { formatBasisPoints, formatGroupedAmount, formatOpeningPrice } from './helpers';
import { RefreshButton, RequestSearchForm } from './RequestListToolbar';
import { StatusBadge } from './RequestSettlement';
import {
  createDateColumn,
  createLinesColumn,
  RequestDataTable,
  RequestTableCard,
  RowDetailsDialog,
} from './RequestTable';

const proposalLoadError = 'Could not load pool proposals';
const listName = 'Pool proposals';

/** The status of a pool proposal as its badge shows it. */
export interface ProposalStatusView {
  label: string;
  tone: BadgeTone;
}

/** What the operator and the DVV see of a pool proposal in the list. */
type ListedProposal = PoolProposalTerms & { requestId: string };

/** The pair of a pool proposal, base token first, such as `deXAU/dCBTC`. */
const formatProposalPair = ({ base, quote }: Pick<PoolProposalTerms, 'base' | 'quote'>) => `${base.id}/${quote.id}`;

/** Tells whether a proposal has the search text in its pair, tokens, parties, IDs or status, in any letter case. */
function isProposalMatch(fields: readonly string[], search: string) {
  const text = search.toLowerCase();
  return fields.some((field) => field.toLowerCase().includes(text));
}

/**
 * The pool proposals of the operator or the DVV in one card, as the request lists show them: a search of the loaded
 * proposals, their count, a refresh, then the pool, seed, opening price, fee, status and seed deadline of each. A click
 * on a row or its pool opens `renderDetails` of the proposal under its status. The error of a read shows above the
 * proposals it passes, which stay on screen after a transient failure, so an action in progress stays on screen.
 * Without proposals, no row and no details show. `inactive` closes open details, such as while the list is hidden.
 */
export function PoolProposalTable<T extends ListedProposal>({
  proposals,
  error,
  onRefresh,
  inactive,
  searchResetKey = 0,
  getRowKey,
  getStatus,
  getSearchFields,
  empty,
  renderDetails,
}: {
  /** Undefined until a read succeeds, and after a read that the venue refused. */
  proposals: readonly T[] | undefined;
  error: Error | undefined;
  onRefresh: () => void;
  inactive: boolean;
  /** Clears the search and its field whenever it changes, such as once a new proposal joins the list. */
  searchResetKey?: number;
  getRowKey: (proposal: T) => string;
  getStatus: (proposal: T) => ProposalStatusView;
  /** The fields of a proposal that only one role sees, such as the DVV's proposal contract ID. */
  getSearchFields: (proposal: T) => readonly string[];
  empty: string;
  renderDetails: (proposal: T) => ReactNode;
}) {
  const [search, setSearch] = useState('');
  const [searchReset, setSearchReset] = useState(searchResetKey);
  if (searchReset !== searchResetKey) {
    setSearchReset(searchResetKey);
    setSearch('');
  }
  const shown = search
    ? proposals?.filter((proposal) =>
        isProposalMatch(
          [
            formatProposalPair(proposal),
            proposal.base.admin,
            proposal.quote.admin,
            proposal.operator,
            proposal.requestId,
            getStatus(proposal).label,
            ...getSearchFields(proposal),
          ],
          search,
        ),
      )
    : proposals;
  const count =
    proposals &&
    shown &&
    (search
      ? `${String(shown.length)} of ${formatCount(proposals.length, 'proposal')}`
      : `${formatCount(proposals.length, 'proposal')} loaded`);

  const columns: DataTableColumn<T>[] = [
    {
      id: 'proposal',
      header: 'Pool',
      headerClassName: 'request-table-col-proposal',
      cell: (proposal) => {
        const pair = formatProposalPair(proposal);
        return (
          <RowDetailsDialog
            trigger={{
              content: pair,
              label: `Details for pool proposal ${pair}`,
              hint: proposal.requestId,
              className: 'request-table-pair',
            }}
            title={`Pool proposal ${pair}`}
            status={<StatusBadge {...getStatus(proposal)} />}
            inactive={inactive}
          >
            {renderDetails(proposal)}
          </RowDetailsDialog>
        );
      },
    },
    {
      id: 'liquidity',
      header: 'Initial liquidity',
      headerClassName: 'request-table-col-liquidity',
      cell: ({ base, quote }) => (
        <span className="request-table-lines request-table-figure">
          <span className="request-table-primary">{`${formatGroupedAmount(base.amount)} ${base.id}`}</span>
          <span className="request-table-primary">{`${formatGroupedAmount(quote.amount)} ${quote.id}`}</span>
        </span>
      ),
    },
    createLinesColumn<T>('price', 'Opening price', (proposal) => [
      `${formatOpeningPrice(proposal, { grouped: true })} ${proposal.quote.id}`,
      `per ${proposal.base.id}`,
    ]),
    {
      id: 'fee',
      header: 'Swap fee',
      headerClassName: 'request-table-col-fee',
      cell: ({ feeBps }) => formatBasisPoints(feeBps, { padFraction: true }),
    },
    {
      id: 'status',
      header: 'Status',
      headerClassName: 'request-table-col-status',
      cell: (proposal) => <StatusBadge {...getStatus(proposal)} />,
    },
    createDateColumn<T>('deadline', 'Seed deadline', ({ settlementDeadline }) => settlementDeadline),
  ];

  return (
    <RequestTableCard
      search={
        <RequestSearchForm
          key={searchResetKey}
          onSearch={(text) => {
            setSearch(text.trim());
          }}
          label={listName}
          searchLabel="Search proposals"
          placeholder="Search proposals"
          maxLength={undefined}
        />
      }
      count={count}
      refresh={<RefreshButton onRefresh={onRefresh} />}
    >
      {error && (
        <div className="request-table-notice">
          <ErrorBanner error={error} title={proposalLoadError} onRetry={onRefresh} />
        </div>
      )}
      {!proposals && !error && (
        <p role="status" className="request-table-notice">
          Loading pool proposals…
        </p>
      )}
      {shown && (
        <RequestDataTable<T>
          name={{ 'aria-label': listName }}
          rows={shown}
          getRowKey={getRowKey}
          empty={search ? 'No matching proposals.' : empty}
          columns={columns}
        />
      )}
    </RequestTableCard>
  );
}
