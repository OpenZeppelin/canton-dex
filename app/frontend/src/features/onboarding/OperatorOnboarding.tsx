import type { Decision, DexClient, Onboarding } from '@canton-dex/client';
import { ApprovedPoolIds, PartyHint } from '@canton-dex/shared';
import {
  Badge,
  Button,
  Card,
  CardContent,
  CardHeader,
  Checkbox,
  Dialog,
  DialogContent,
  DialogDescription,
  DialogFooter,
  DialogHeader,
  DialogTitle,
  DialogTrigger,
  Input,
  Label,
  type BadgeTone,
  type DataTableSortState,
} from '@openzeppelin/ui-components';
import { Value } from '@sinclair/typebox/value';
import { ArrowLeft } from 'lucide-react';
import { useEffect, useId, useState } from 'react';
import { ErrorBanner, useAction, useAsync, type AsyncRead } from '../../app/async';
import { poolLoadErrorMessage, poolsLoadingMessage } from '../pools/helpers';
import { createDateColumn, createLinesColumn, RequestDataTable } from '../pools/RequestTable';
import { ApplicationDetails, ReviewOutcome } from './ApplicationDetails';
import './onboarding.css';
import { formatCount } from '../../app/helpers';
import { listSeenOnboardingIds, markOnboardingSeen } from './seenOnboardings';
import { useOnboardings } from './useOnboardings';

const onboardingsHeading = 'Onboardings';

const getSubmittedAt = ({ createdAt }: Onboarding) => new Date(createdAt);

const getReviewLabel = ({ review }: Onboarding) =>
  review?.decision === 'REJECTED' ? 'Rejected' : review ? 'Approved' : 'Pending review';

const reviewTones = {
  'Pending review': 'warning',
  Approved: 'success',
  Rejected: 'danger',
} as const satisfies Record<ReturnType<typeof getReviewLabel>, BadgeTone>;

/** Where the review of an onboarding stands, as a badge with a dot in the style of the request tables. */
function ReviewBadge({ onboarding }: { onboarding: Onboarding }) {
  const label = getReviewLabel(onboarding);
  const tone = reviewTones[label];
  return (
    <Badge
      tone={tone}
      label={label}
      icon={<span className="pool-status-dot" />}
      className={`request-table-badge request-table-badge-${tone}`}
    />
  );
}

/**
 * The onboardings in a table like the request tables, which the operator can sort by each column. A click on a row or
 * its applicant opens the application with its review below the way back to all onboardings.
 */
export function OperatorOnboarding({
  client,
  identity = null,
  onboardings: sharedOnboardings,
  onUnseenCountChange,
}: {
  client: DexClient;
  identity?: string | null;
  /** The operator workspace's read of the onboardings, which the pool pages share. */
  onboardings?: AsyncRead<Onboarding[]>;
  onUnseenCountChange?: (count: number) => void;
}) {
  const onboardings = useOnboardings(client, sharedOnboardings);
  const headingId = useId();
  const [openId, setOpenId] = useState<string | null>(null);
  const [seenIds, setSeenIds] = useState(() => new Set(listSeenOnboardingIds(identity)));
  const [sort, setSort] = useState<DataTableSortState | null>(null);
  const open = onboardings.data?.find((onboarding) => onboarding.id === openId);
  const unseenCount = onboardings.data?.filter(({ id, review }) => !review && !seenIds.has(id)).length ?? 0;
  useEffect(() => {
    onUnseenCountChange?.(unseenCount);
  }, [onUnseenCountChange, unseenCount]);
  return (
    <section className="venue-workspace operator-page">
      {openId && (
        <Button
          type="button"
          variant="link"
          className="pool-back-link"
          onClick={() => {
            setOpenId(null);
          }}
        >
          <ArrowLeft aria-hidden="true" />
          All onboardings
        </Button>
      )}
      {open ? (
        <header className="pool-detail-name">
          <h1>{open.application.legalName}</h1>
          <ReviewBadge onboarding={open} />
        </header>
      ) : (
        <h1 id={headingId} className="sr-only">
          {onboardingsHeading}
        </h1>
      )}
      <ErrorBanner error={onboardings.error} onRetry={onboardings.reload} />
      {!onboardings.data && !onboardings.error && <p role="status">Loading onboardings…</p>}
      {open ? (
        <div className="onboarding-review-layout">
          <ApplicationDetails onboarding={open} showParty dateLines />
          <ReviewPanel key={open.id} client={client} onboarding={open} onReviewed={onboardings.reload} />
        </div>
      ) : (
        onboardings.data && (
          <Card className="workspace-card request-table-card">
            <RequestDataTable<Onboarding>
              name={{ 'aria-labelledby': headingId }}
              rows={onboardings.data}
              getRowKey={(onboarding) => onboarding.id}
              empty="No applications yet."
              sort={sort}
              onSortChange={setSort}
              columns={[
                {
                  id: 'applicant',
                  header: 'Applicant',
                  headerClassName: 'request-table-col-applicant',
                  sortable: true,
                  getSortValue: ({ application }) => application.legalName,
                  cell: ({ id, application, review }) => (
                    <Button
                      type="button"
                      variant="link"
                      className="onboarding-table-applicant"
                      data-request-details=""
                      onClick={() => {
                        setOpenId(id);
                        if (review) return;
                        markOnboardingSeen(identity, id);
                        setSeenIds((ids) => (ids.has(id) ? ids : new Set(ids).add(id)));
                      }}
                    >
                      {application.legalName}
                    </Button>
                  ),
                },
                {
                  ...createLinesColumn<Onboarding>('country', 'Country', ({ application }) => [
                    application.countryCode,
                  ]),
                  sortable: true,
                  getSortValue: ({ application }) => application.countryCode,
                },
                {
                  ...createDateColumn<Onboarding>('submitted', 'Submitted', ({ createdAt }) => createdAt),
                  sortable: true,
                  getSortValue: getSubmittedAt,
                },
                {
                  id: 'review',
                  header: 'Review',
                  headerClassName: 'request-table-col-review',
                  sortable: true,
                  getSortValue: getReviewLabel,
                  cell: (onboarding) => <ReviewBadge onboarding={onboarding} />,
                },
              ]}
            />
          </Card>
        )
      )}
    </section>
  );
}

function ReviewPanel({
  client,
  onboarding,
  onReviewed,
}: {
  client: DexClient;
  onboarding: Onboarding;
  onReviewed: () => void;
}) {
  const pools = useAsync((signal) => client.pools.listPools({ signal }), { enabled: !onboarding.review });
  const [approvedPoolIds, setApprovedPoolIds] = useState<string[]>([]);
  const [partyHint, setPartyHint] = useState(onboarding.suggestedPartyHint);
  const [confirmingReject, setConfirmingReject] = useState(false);
  const [showValidation, setShowValidation] = useState(false);
  const partyHintValid = Value.Check(PartyHint, partyHint.trim());
  const poolCount = approvedPoolIds.length;
  const poolsValid = Value.Check(ApprovedPoolIds, approvedPoolIds);
  const review = useAction((decision: Decision) =>
    client.admin.reviewOnboarding(
      onboarding.id,
      decision === 'APPROVED'
        ? { decision, approvedPoolIds, partyHint: partyHint.trim() }
        : { decision, approvedPoolIds: [], partyHint: null },
    ),
  );

  async function submitDecision(decision: Decision) {
    setShowValidation(true);
    if (decision === 'APPROVED' && (!partyHintValid || !poolsValid)) return;
    if (await review.perform(decision)) {
      setConfirmingReject(false);
      onReviewed();
    }
  }

  return (
    <Card className="workspace-card review-panel">
      <CardHeader>
        <h2>{onboarding.review ? 'Venue decision' : 'Review this application'}</h2>
      </CardHeader>
      <CardContent className="flex flex-col gap-5">
        {onboarding.review ? (
          <ReviewOutcome review={onboarding.review} />
        ) : (
          <>
            {pools.error ? (
              <ErrorBanner error={pools.error} title={poolLoadErrorMessage} onRetry={pools.reload} />
            ) : !pools.data ? (
              <p role="status">{poolsLoadingMessage}</p>
            ) : pools.data.length === 0 ? (
              <p>No eligible pools. Approval requires a pool managed by your venue.</p>
            ) : (
              <fieldset
                className="flex flex-col gap-2"
                aria-describedby={showValidation && !poolsValid ? 'pool-error' : undefined}
              >
                <legend className="mb-2 text-sm font-medium">Permitted pools</legend>
                {pools.data.map((pool) => (
                  <Label key={pool.poolId} className="onboarding-option">
                    <Checkbox
                      checked={approvedPoolIds.includes(pool.poolId)}
                      onCheckedChange={(checked) => {
                        setApprovedPoolIds((ids) =>
                          checked === true ? [...ids, pool.poolId] : ids.filter((id) => id !== pool.poolId),
                        );
                      }}
                    />
                    {pool.name}
                  </Label>
                ))}
                {showValidation && !poolsValid && (
                  <p id="pool-error" role="alert">
                    {poolCount === 0
                      ? 'Select at least one pool.'
                      : `Select up to ${String(ApprovedPoolIds.maxItems)} eligible pools.`}
                  </p>
                )}
              </fieldset>
            )}
            <div className="grid gap-2">
              <Label htmlFor="party-hint">Party name</Label>
              <Input
                id="party-hint"
                value={partyHint}
                maxLength={PartyHint.maxLength}
                aria-invalid={showValidation && !partyHintValid}
                aria-describedby={showValidation && !partyHintValid ? 'party-hint-error' : undefined}
                onChange={(event) => {
                  setPartyHint(event.target.value);
                }}
              />
              {showValidation && !partyHintValid && (
                <p id="party-hint-error" role="alert">
                  Start with dex_ and use lowercase letters, digits or underscores.
                </p>
              )}
            </div>
            {!confirmingReject && <ErrorBanner error={review.error} />}
            <Button
              className="workspace-primary"
              disabled={review.pending || !!pools.error || !pools.data?.length}
              onClick={() => {
                void submitDecision('APPROVED');
              }}
            >
              Accept with {formatCount(poolCount, 'pool')}
            </Button>
            <Dialog
              open={confirmingReject}
              onOpenChange={(isOpen) => {
                if (!review.pending) setConfirmingReject(isOpen);
              }}
            >
              <DialogTrigger asChild>
                <Button variant="ghost" disabled={review.pending}>
                  Reject
                </Button>
              </DialogTrigger>
              <DialogContent>
                <DialogHeader>
                  <DialogTitle>Reject this application?</DialogTitle>
                  <DialogDescription>This decision is final. The applicant will see the rejection.</DialogDescription>
                </DialogHeader>
                <ErrorBanner error={review.error} />
                <DialogFooter>
                  <Button
                    variant="ghost"
                    disabled={review.pending}
                    onClick={() => {
                      setConfirmingReject(false);
                    }}
                  >
                    Keep reviewing
                  </Button>
                  <Button
                    variant="destructive"
                    disabled={review.pending}
                    onClick={() => {
                      void submitDecision('REJECTED');
                    }}
                  >
                    Yes, reject
                  </Button>
                </DialogFooter>
              </DialogContent>
            </Dialog>
          </>
        )}
      </CardContent>
    </Card>
  );
}
