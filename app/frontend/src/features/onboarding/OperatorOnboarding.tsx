import type { Decision, DexClient, Onboarding } from '@canton-dex/client';
import { ApprovedPoolIds, PartyHint } from '@canton-dex/shared';
import {
  Button,
  Card,
  CardContent,
  CardHeader,
  Checkbox,
  DataTable,
  Dialog,
  DialogContent,
  DialogDescription,
  DialogFooter,
  DialogHeader,
  DialogTitle,
  DialogTrigger,
  Input,
  Label,
  type DataTableSortState,
} from '@openzeppelin/ui-components';
import { Value } from '@sinclair/typebox/value';
import { useEffect, useState } from 'react';
import { ErrorBanner, useAction, useAsync, type AsyncRead } from '../../app/async';
import { poolLoadErrorMessage, poolsLoadingMessage } from '../pools/helpers';
import { ApplicationDetails, ReviewOutcome } from './ApplicationDetails';
import './onboarding.css';
import { formatCount } from '../../app/helpers';
import { listSeenOnboardingIds, markOnboardingSeen } from './seenOnboardings';
import { useOnboardings } from './useOnboardings';

const onboardingsHeading = 'Onboardings';

const getSubmittedAt = ({ createdAt }: Onboarding) => new Date(createdAt);

const getReviewLabel = ({ review }: Onboarding) =>
  review?.decision === 'REJECTED' ? 'Rejected' : review ? 'Approved' : 'Pending review';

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
      <header className={openId ? 'flex flex-wrap items-center justify-between gap-3' : 'sr-only'}>
        <h1>{open ? open.application.legalName : onboardingsHeading}</h1>
        {openId && (
          <Button
            variant="secondary"
            onClick={() => {
              setOpenId(null);
            }}
          >
            All onboardings
          </Button>
        )}
      </header>
      <ErrorBanner error={onboardings.error} onRetry={onboardings.reload} />
      {!onboardings.data && !onboardings.error && <p role="status">Loading onboardings…</p>}
      {open ? (
        <div className="onboarding-review-layout">
          <ApplicationDetails onboarding={open} showParty />
          <ReviewPanel key={open.id} client={client} onboarding={open} onReviewed={onboardings.reload} />
        </div>
      ) : (
        onboardings.data && (
          <DataTable
            caption={onboardingsHeading}
            rows={onboardings.data}
            getRowKey={(onboarding) => onboarding.id}
            sort={sort}
            onSortChange={setSort}
            emptyState={<p className="p-4">No applications yet.</p>}
            columns={[
              {
                id: 'applicant',
                header: 'Applicant',
                sortable: true,
                getSortValue: ({ application }) => application.legalName,
                cell: ({ id, application, review }) => (
                  <Button
                    variant="link"
                    size="sm"
                    className="h-auto p-0"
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
                id: 'country',
                header: 'Country',
                sortable: true,
                getSortValue: ({ application }) => application.countryCode,
                cell: ({ application }) => application.countryCode,
              },
              {
                id: 'submitted',
                header: 'Submitted',
                sortable: true,
                getSortValue: getSubmittedAt,
                cell: (onboarding) => getSubmittedAt(onboarding).toLocaleString(),
              },
              { id: 'review', header: 'Review', sortable: true, getSortValue: getReviewLabel, cell: getReviewLabel },
            ]}
          />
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
