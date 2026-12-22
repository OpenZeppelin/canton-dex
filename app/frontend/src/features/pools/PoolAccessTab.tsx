import type { Onboarding } from '@canton-dex/client';
import { Badge, Card, DataTable, Input, Label } from '@openzeppelin/ui-components';
import { Clock, Search, ShieldCheck, Users, type LucideIcon } from 'lucide-react';
import { useId, useState } from 'react';
import { ErrorBanner, type AsyncRead } from '../../app/async';
import { CopyableId } from './CopyableId';
import { formatShortPartyId, getInitials, truncateMiddle } from './helpers';
import { NoValue } from './NoValue';

/** A trader the operator approved for the pool, with the pool access grant issued for them, if any. */
interface ApprovedTrader {
  onboardingId: string;
  name: string;
  approvedAt: string;
  partyId: string | null;
  /** The grant contract the issuance created for this pool. Issued does not mean the grant is still active. */
  grantContractId: string | undefined;
}

/** The traders whose approved review names the pool, most recently approved first. */
function listApprovedTraders(onboardings: readonly Onboarding[], poolId: string): ApprovedTrader[] {
  return onboardings
    .flatMap(({ id, application, review, verifiedPartyId, ledgerSteps }) =>
      review?.decision === 'APPROVED' && review.approvedPoolIds.includes(poolId)
        ? [
            {
              onboardingId: id,
              name: application.legalName,
              approvedAt: review.reviewedAt,
              partyId: verifiedPartyId,
              grantContractId: ledgerSteps.find((step) => step.poolId === poolId)?.contractId,
            },
          ]
        : [],
    )
    .toSorted((left, right) => Date.parse(right.approvedAt) - Date.parse(left.approvedAt));
}

const isMatch = ({ name, partyId, grantContractId }: ApprovedTrader, term: string) =>
  [name, partyId ?? '', grantContractId ?? ''].some((text) => text.toLowerCase().includes(term));

function AccessMetric({ label, count, Icon, tone }: { label: string; count: number; Icon: LucideIcon; tone: string }) {
  return (
    <Card className="pool-metric pool-access-metric">
      <Icon aria-hidden="true" className={`pool-access-icon pool-access-icon-${tone}`} />
      <dl>
        <dt className="pool-metric-label">{label}</dt>
        <dd className="pool-access-count">{count}</dd>
      </dl>
    </Card>
  );
}

const formatApprovalDate = (time: string) => new Date(time).toLocaleDateString(undefined, { dateStyle: 'medium' });

/**
 * The traders approved for the pool and whether the venue issued their pool access grant. The onboardings come from the
 * operator workspace's read, which refreshes every minute, without the data of a read the venue refused.
 */
export function PoolAccessTab({ poolId, onboardings }: { poolId: string; onboardings: AsyncRead<Onboarding[]> }) {
  const [search, setSearch] = useState('');
  const titleId = useId();
  const searchId = useId();
  const shown = onboardings.data;
  const traders = shown && listApprovedTraders(shown, poolId);
  const issued = traders?.filter(({ grantContractId }) => grantContractId !== undefined).length ?? 0;
  const term = search.trim().toLowerCase();
  const rows = traders?.filter((trader) => !term || isMatch(trader, term)) ?? [];

  return (
    <div className="pool-access">
      <ErrorBanner error={onboardings.error} title="Could not load the onboardings" onRetry={onboardings.reload} />
      {!shown && !onboardings.error && <p role="status">Loading the approved traders…</p>}
      {traders && (
        <>
          <div className="pool-metric-grid">
            <AccessMetric label="Approved traders" count={traders.length} Icon={Users} tone="neutral" />
            <AccessMetric label="Grants issued" count={issued} Icon={ShieldCheck} tone="success" />
            <AccessMetric label="Awaiting issuance" count={traders.length - issued} Icon={Clock} tone="warning" />
          </div>
          <Card className="pool-panel">
            <div className="pool-section-heading">
              <h2 id={titleId}>Approved traders</h2>
              <div className="pool-search">
                <Label htmlFor={searchId} className="sr-only">
                  Search traders
                </Label>
                <Search aria-hidden="true" />
                <Input
                  id={searchId}
                  type="search"
                  placeholder="Search traders"
                  value={search}
                  onChange={(event) => {
                    setSearch(event.target.value);
                  }}
                />
              </div>
            </div>
            <DataTable<ApprovedTrader>
              aria-labelledby={titleId}
              rows={rows}
              getRowKey={({ onboardingId }) => onboardingId}
              className="pool-table"
              emptyState={
                <p className="pool-muted px-4 py-3">
                  {term ? 'No matching traders.' : 'No trader is approved for this pool yet.'}
                </p>
              }
              columns={[
                {
                  id: 'trader',
                  header: 'Trader',
                  cell: ({ name }) => (
                    <span className="pool-trader">
                      <span className="pool-trader-initials" aria-hidden="true">
                        {getInitials(name)}
                      </span>
                      <span className="pool-trader-name">{name}</span>
                    </span>
                  ),
                },
                {
                  id: 'approved',
                  header: 'Approved',
                  cellClassName: 'whitespace-nowrap',
                  cell: ({ approvedAt }) => <time dateTime={approvedAt}>{formatApprovalDate(approvedAt)}</time>,
                },
                {
                  id: 'party',
                  header: 'Party ID',
                  cell: ({ partyId }) =>
                    partyId ? (
                      <CopyableId value={partyId} shown={formatShortPartyId(partyId)} label="party ID" />
                    ) : (
                      <NoValue />
                    ),
                },
                {
                  id: 'grant-status',
                  header: 'Grant status',
                  cell: ({ grantContractId }) =>
                    grantContractId ? (
                      <Badge tone="success" label="Issued" icon={<span className="pool-status-dot" />} />
                    ) : (
                      <Badge tone="warning" label="Pending" icon={<span className="pool-status-dot" />} />
                    ),
                },
                {
                  id: 'grant',
                  header: 'Grant contract ID',
                  cell: ({ grantContractId }) =>
                    grantContractId ? (
                      <CopyableId
                        value={grantContractId}
                        shown={truncateMiddle(grantContractId, { headLength: 6, tailLength: 4 })}
                        label="grant contract ID"
                      />
                    ) : (
                      <NoValue />
                    ),
                },
              ]}
            />
          </Card>
        </>
      )}
    </div>
  );
}
