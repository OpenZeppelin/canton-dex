import {
  Banner,
  CardContent,
  Checkbox,
  DataTable,
  Dialog,
  DialogContent,
  DialogDescription,
  DialogFooter,
  DialogHeader,
  DialogTitle,
  DialogTrigger,
  Label,
  LoadingButton as Button,
} from '@openzeppelin/ui-components';
import { useId, useState } from 'react';
import { useDemoApi, useDexClient } from '../../app/runtime';
import { pollingInterval } from '../../app/polling';
import { useAction, useAsync } from '../../app/useAsync';
import type { Onboarding, PartyPreparation, PoolSummary } from '../../lib/api/types';
import { PARTY_HINT_PATTERN } from '../../lib/api/types';
import {
  formatDateTime,
  ledgerStepLabel,
  ledgerStepLabels,
  ledgerStepTones,
  onboardingStatusLabels,
  onboardingStatusTones,
  partyModeLabels,
  partyStatusLabels,
  partyStatusTones,
  poolNameOf,
  shortContract,
  shortParty,
} from '../../lib/labels';
import { Mono } from '../../ui/Mono';
import { TextLink } from '../../ui/Link';
import { StatusBadge } from '../../ui/Badge';
import { Card, CardHeader, DataList } from '../../ui/Card';
import { Disclosure } from '../../ui/Disclosure';
import { TextControl } from '../../ui/Field';
import { SimulatedLedgerNotice } from '../../ui/SimulatedLedger';
import { EmptyState, ErrorState, Loading, RefreshFailure } from '../../ui/States';
import { PageHeader } from '../../ui/PageHeader';
import { DocumentList } from './DocumentList';
import { hasPendingOnboardingOperation, isSettling, isWorking } from './progress';
import './onboarding.css';

export function OperatorOnboardingDetail({ onboardingId, onBack }: { onboardingId: string; onBack: () => void }) {
  const ledgerStepsTitle = useId();
  const client = useDexClient();
  // Only the demo produces its own identifiers; the venue's are real.
  const simulated = useDemoApi() !== null;
  // The queue already carries every field this screen shows, and the backend
  // serves no operator read of a single request, so this screen reads the queue
  // and finds its own record.
  const queue = useAsync((signal) => client.admin.listOnboardings({ signal }), [client, onboardingId], {
    pollWhile: (list) => list.some((item) => item.id === onboardingId && isSettling(item)),
    intervalMs: (list) =>
      pollingInterval(hasPendingOnboardingOperation(list?.find((item) => item.id === onboardingId))),
  });
  const pools = useAsync((signal) => client.pools.list({ signal }), [client]);
  const request = queue.data?.find((item) => item.id === onboardingId);

  // Only the first load takes the screen away; a reload after a review keeps it.
  if (queue.loading && !queue.data) return <Loading label="Loading request" />;
  if (queue.error && !queue.data) {
    return <ErrorState error={queue.error} onRetry={queue.reload} />;
  }
  if (!request) {
    return (
      <EmptyState
        icon="?"
        title="That request is not in the queue"
        action={
          <Button variant="secondary" onClick={onBack}>
            All requests
          </Button>
        }
      />
    );
  }
  const poolName = (poolId: string) => poolNameOf(pools.data ?? [], poolId);

  return (
    <div className="flex flex-col gap-6 fade-in">
      {queue.error && queue.data !== undefined ? <RefreshFailure error={queue.error} onRetry={queue.reload} /> : null}

      <PageHeader
        title={request.application.legalName}
        eyebrow="Onboarding request"
        back={{ label: 'All requests', onClick: onBack }}
        actions={
          <StatusBadge
            tone={onboardingStatusTones[request.status]}
            dot={isWorking(request)}
            label={onboardingStatusLabels[request.status]}
          />
        }
      />

      <div className="onboarding-review-layout">
        <div className="flex min-w-0 flex-col gap-6">
          <Card>
            <CardHeader title="Submitted information" />
            <CardContent className="p-6">
              <DataList
                items={[
                  { label: 'Legal name', value: request.application.legalName },
                  { label: 'Country', value: request.application.countryCode },
                  { label: 'Submitted', value: formatDateTime(request.createdAt) },
                  {
                    label: 'Documents',
                    value: <DocumentList application={request.application} />,
                  },
                ]}
              />
              <Disclosure summary="Request reference">
                <Mono>{request.id}</Mono>
              </Disclosure>
            </CardContent>
          </Card>

          <Card>
            <CardHeader title="Party" />
            <CardContent className="p-6 flex flex-col gap-2">
              {request.party ? (
                <>
                  <DataList
                    items={[
                      {
                        label: 'Party',
                        value: <Mono>{shortParty(request.party.partyId)}</Mono>,
                      },
                      {
                        label: 'Mode',
                        value: <StatusBadge tone="neutral" label={partyModeLabels[request.partyMode]} />,
                      },
                      {
                        label: 'Registration',
                        value: (
                          <StatusBadge
                            tone={partyStatusTones[request.party.status]}
                            dot={request.party.status === 'SUBMITTING'}
                            label={partyStatusLabels[request.party.status]}
                          />
                        ),
                      },
                    ]}
                  />
                </>
              ) : (
                <p className="text-muted-foreground text-xs">Not registered</p>
              )}
            </CardContent>
          </Card>
        </div>

        <ReviewPanel
          key={request.id}
          onboarding={request}
          reviewUnavailable={queue.error !== undefined}
          pools={pools.data}
          poolsError={pools.error}
          onRetryPools={pools.reload}
          onReviewed={queue.reload}
        />
      </div>

      {request.ledgerSteps.length > 0 ? (
        <Card>
          <CardHeader title="Onboarding progress" titleId={ledgerStepsTitle} />
          {simulated ? (
            <CardContent className="p-5">
              <SimulatedLedgerNotice />
            </CardContent>
          ) : null}
          {/*
            The steps land one at a time while the operator watches. The kit
            table owns its own `tbody`, so the live region sits on the element
            around it; a change inside it is announced all the same.
          */}
          <div aria-live="polite">
            <DataTable
              aria-labelledby={ledgerStepsTitle}
              columns={[
                {
                  id: 'step',
                  header: 'Step',
                  cell: (step) => ledgerStepLabel(step.key, poolName),
                },
                {
                  id: 'status',
                  header: 'Status',
                  cell: (step) => (
                    <StatusBadge
                      tone={ledgerStepTones[step.status]}
                      dot={step.status === 'SUBMITTING'}
                      label={ledgerStepLabels[step.status]}
                    />
                  ),
                },
              ]}
              rows={request.ledgerSteps}
              getRowKey={(step) => step.key}
              className="border-0"
            />
          </div>
          <CardContent className="px-6 pb-6">
            <Disclosure summary="Ledger references">
              {request.ledgerSteps.map((step) => (
                <div key={step.key} className="flex flex-col gap-3 border-t pt-4">
                  <p className="font-medium">{ledgerStepLabel(step.key, poolName)}</p>
                  <DataList
                    items={[
                      { label: 'Command', value: <Mono>{step.commandId}</Mono> },
                      {
                        label: 'Contract',
                        value: <Mono>{step.contractId ? shortContract(step.contractId) : '—'}</Mono>,
                      },
                    ]}
                  />
                </div>
              ))}
            </Disclosure>
          </CardContent>
        </Card>
      ) : null}
    </div>
  );
}

/** Where the trader's own party stands, in the same words the badges use. */
function acceptedDetail(party: PartyPreparation | null): string {
  if (party?.confirmed || party?.status === 'CONFIRMED') {
    return `Party registered · ${party.partyId}`;
  }
  return party ? partyStatusLabels[party.status] : 'Not registered';
}

function ReviewPanel({
  onboarding,
  reviewUnavailable,
  pools,
  poolsError,
  onRetryPools,
  onReviewed,
}: {
  onboarding: Onboarding;
  reviewUnavailable: boolean;
  pools: PoolSummary[] | undefined;
  poolsError: Error | undefined;
  onRetryPools: () => void;
  onReviewed: () => void;
}) {
  const client = useDexClient();
  const [selected, setSelected] = useState<string[]>([]);
  const [hint, setHint] = useState(onboarding.suggestedPartyHint);
  const [confirmingReject, setConfirmingReject] = useState(false);
  const [touched, setTouched] = useState(false);
  const review = useAction((decision: 'APPROVED' | 'REJECTED') =>
    client.admin.reviewOnboarding(onboarding.id, {
      decision,
      approvedPoolIds: decision === 'APPROVED' ? selected : [],
      partyHint: decision === 'APPROVED' ? hint.trim() : null,
    }),
  );
  const hintValid = PARTY_HINT_PATTERN.test(hint.trim());

  if (onboarding.review) {
    const rejected = onboarding.review.decision === 'REJECTED';
    return (
      <Card className="review-panel">
        <CardHeader
          title="Review"
          actions={<StatusBadge tone={rejected ? 'danger' : 'success'} label={rejected ? 'Rejected' : 'Approved'} />}
        />
        <CardContent className="p-5 flex flex-col gap-4">
          {rejected || onboarding.partyMode !== 'external' ? null : (
            <Banner variant="info" title="Accepted" size="compact" dismissible={false}>
              {acceptedDetail(onboarding.party)}
            </Banner>
          )}
          <DataList
            items={[
              { label: 'Decided', value: formatDateTime(onboarding.review.reviewedAt) },
              {
                label: 'Permitted pools',
                value: rejected
                  ? 'None'
                  : onboarding.review.approvedPoolIds.map((poolId) => poolNameOf(pools ?? [], poolId)).join(', '),
              },
              {
                label: 'Party name',
                value: onboarding.review.partyHint ?? 'None',
              },
            ]}
          />
        </CardContent>
      </Card>
    );
  }

  const toggle = (poolId: string) =>
    setSelected((current) =>
      current.includes(poolId) ? current.filter((candidate) => candidate !== poolId) : [...current, poolId],
    );

  async function decide(decision: 'APPROVED' | 'REJECTED') {
    if (reviewUnavailable || (decision === 'APPROVED' && (poolsError || !pools))) return;
    setTouched(true);
    if (decision === 'APPROVED' && (selected.length === 0 || !hintValid)) return;
    if (await review.perform(decision)) onReviewed();
  }

  return (
    <Card className="review-panel">
      <CardHeader title="Review this application" />
      <CardContent className="p-6 flex flex-col gap-5">
        {poolsError ? (
          <Banner variant="warning" title="Could not load pools" size="compact" dismissible={false}>
            {poolsError.message} <TextLink onClick={onRetryPools}>Try again</TextLink>
          </Banner>
        ) : pools === undefined ? (
          <p className="text-muted-foreground text-xs">Loading pools…</p>
        ) : pools.length === 0 ? (
          <Banner variant="warning" title="No pools exist yet" size="compact" dismissible={false}>
            Create a pool before approving, otherwise there is nothing to permit.
          </Banner>
        ) : (
          <fieldset className="flex flex-col gap-2">
            <legend className="text-xs font-medium" style={{ marginBottom: '0.5rem' }}>
              Permitted pools
            </legend>
            {pools.map((pool) => (
              <Label key={pool.poolId} className="review-pool-option flex items-center gap-3 text-sm">
                <Checkbox checked={selected.includes(pool.poolId)} onCheckedChange={() => toggle(pool.poolId)} />
                <span>{pool.name}</span>
              </Label>
            ))}
            {touched && selected.length === 0 ? (
              <p className="text-destructive text-[0.75rem]">Select at least one pool</p>
            ) : null}
          </fieldset>
        )}

        <TextControl
          label="Party name"
          error={
            touched && !hintValid
              ? 'Start with dex_, followed by a name using lowercase letters, digits and underscores'
              : undefined
          }
          value={hint}
          maxLength={64}
          onChange={(event) => setHint(event.target.value)}
        />

        {review.error && !confirmingReject ? (
          <Banner variant="error" size="compact" dismissible={false}>
            {review.error.message}
          </Banner>
        ) : null}

        <Dialog
          open={confirmingReject}
          onOpenChange={(open) => {
            if (!review.pending) setConfirmingReject(open);
          }}
        >
          <div className="flex flex-col gap-3">
            <Button
              loading={review.pending}
              disabled={review.pending || reviewUnavailable || poolsError !== undefined || pools === undefined}
              onClick={() => decide('APPROVED')}
            >
              Accept with {selected.length} pool{selected.length === 1 ? '' : 's'}
            </Button>
            <DialogTrigger asChild>
              <Button variant="ghost" className="text-destructive" disabled={review.pending || reviewUnavailable}>
                Reject
              </Button>
            </DialogTrigger>
          </div>
          <DialogContent className="dx-flow-dialog">
            <DialogHeader>
              <DialogTitle>Reject this application?</DialogTitle>
              <DialogDescription>Rejection is final. No pool access will be granted.</DialogDescription>
            </DialogHeader>
            {review.error ? (
              <Banner variant="error" size="compact" dismissible={false}>
                {review.error.message}
              </Banner>
            ) : null}
            <DialogFooter>
              <Button variant="ghost" disabled={review.pending} onClick={() => setConfirmingReject(false)}>
                Keep reviewing
              </Button>
              <Button
                variant="destructive"
                loading={review.pending}
                disabled={review.pending || reviewUnavailable}
                onClick={() => decide('REJECTED')}
              >
                Yes, reject
              </Button>
            </DialogFooter>
          </DialogContent>
        </Dialog>
      </CardContent>
    </Card>
  );
}
