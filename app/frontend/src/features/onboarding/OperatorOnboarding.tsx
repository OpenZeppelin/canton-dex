import type { DexClient, Onboarding, ReviewDecisionValue } from '@canton-dex/client';
import {
  Banner, Button, Card, CardContent, CardHeader, Checkbox, DataTable, Dialog, DialogContent,
  DialogDescription, DialogFooter, DialogHeader, DialogTitle, DialogTrigger, Input, Label,
} from '@openzeppelin/ui-components';
import { useState } from 'react';
import { useAction, useAsync } from '../../app/useAsync';
import { ApplicationDetails, ApprovedPoolCount } from './ApplicationDetails';
import './onboarding.css';

export function OperatorOnboarding({ client }: { client: DexClient }) {
  const queue = useAsync((signal) => client.admin.listOnboardings({ signal }), [client], { pollWhile: () => true });
  const [id, setId] = useState<string | null>(null);
  const selected = queue.data?.find((request) => request.id === id);

  return (
    <section className="flex flex-col gap-6">
      <header className="flex flex-wrap items-center justify-between gap-3">
        <h1>{selected ? selected.application.legalName : 'Onboarding requests'}</h1>
        {id && <Button variant="secondary" onClick={() => { setId(null); }}>All requests</Button>}
      </header>
      {queue.error && (
        <Banner variant="error" dismissible={false}>
          {queue.error.message} <Button variant="link" onClick={queue.reload}>Try again</Button>
        </Banner>
      )}
      {queue.loading && !queue.data && <p role="status">Loading requests…</p>}
      {selected ? (
        <div className="onboarding-review-layout">
          <ApplicationDetails onboarding={selected} />
          <ReviewPanel key={selected.id} client={client} request={selected} onReviewed={queue.reload} />
        </div>
      ) : queue.data && (
        <DataTable
          caption="Onboarding requests"
          rows={queue.data}
          getRowKey={(request) => request.id}
          emptyState={<p className="p-4">No applications yet.</p>}
          columns={[
            {
              id: 'applicant', header: 'Applicant',
              cell: (request) => (
                <Button variant="link" size="sm" className="h-auto p-0" onClick={() => { setId(request.id); }}>
                  {request.application.legalName}
                </Button>
              ),
            },
            { id: 'country', header: 'Country', cell: (request) => request.application.countryCode },
            { id: 'submitted', header: 'Submitted', cell: (request) => new Date(request.createdAt).toLocaleString() },
            {
              id: 'review', header: 'Review',
              cell: (request) => request.review?.decision === 'REJECTED' ? 'Rejected' : request.review ? 'Approved' : 'Pending review',
            },
          ]}
        />
      )}
    </section>
  );
}

function ReviewPanel({ client, request, onReviewed }: { client: DexClient; request: Onboarding; onReviewed: () => void }) {
  const pools = useAsync((signal) => client.pools.list({ signal }), [client], { enabled: !request.review });
  const [selected, setSelected] = useState<string[]>([]);
  const [hint, setHint] = useState(request.suggestedPartyHint);
  const [confirmingReject, setConfirmingReject] = useState(false);
  const [touched, setTouched] = useState(false);
  const review = useAction((decision: ReviewDecisionValue) =>
    client.admin.reviewOnboarding(request.id, {
      decision,
      approvedPoolIds: decision === 'APPROVED' ? selected : [],
      partyHint: decision === 'APPROVED' ? hint.trim() : null,
    }),
  );
  const hintValid = /^dex_[a-z0-9][a-z0-9_]{0,59}$/.test(hint.trim());

  async function decide(decision: ReviewDecisionValue) {
    setTouched(true);
    if (decision === 'APPROVED' && (!hintValid || selected.length === 0)) return;
    if (await review.perform(decision)) {
      setConfirmingReject(false);
      onReviewed();
    }
  }

  return (
    <Card className="review-panel">
      <CardHeader><h2>{request.review ? 'Venue decision' : 'Review this application'}</h2></CardHeader>
      <CardContent className="flex flex-col gap-5">
        {request.review ? (
          <>
            <p>{request.review.decision === 'APPROVED' ? 'Approved' : 'Rejected'}</p>
            {request.review.decision === 'APPROVED' && <ApprovedPoolCount review={request.review} />}
          </>
        ) : (
          <>
            {pools.error ? (
              <Banner variant="error" title="Could not load pools" dismissible={false}>
                {pools.error.message} <Button variant="link" onClick={pools.reload}>Try again</Button>
              </Banner>
            ) : !pools.data ? (
              <p role="status">Loading pools…</p>
            ) : pools.data.length === 0 ? (
              <p>No eligible pools. Approval requires a pool managed by your venue.</p>
            ) : (
              <fieldset className="flex flex-col gap-2">
                <legend className="mb-2 text-sm font-medium">Permitted pools</legend>
                {pools.data.map((pool) => (
                  <Label key={pool.poolId} className="onboarding-option">
                    <Checkbox
                      checked={selected.includes(pool.poolId)}
                      onCheckedChange={(checked) => {
                        setSelected((current) => checked === true ? [...current, pool.poolId] : current.filter((id) => id !== pool.poolId));
                      }}
                    />
                    {pool.name}
                  </Label>
                ))}
                {touched && selected.length === 0 && <p role="alert">Select at least one pool.</p>}
              </fieldset>
            )}
            <div className="grid gap-2">
              <Label htmlFor="party-hint">Party name</Label>
              <Input id="party-hint" value={hint} maxLength={64} onChange={(event) => { setHint(event.target.value); }} />
              {touched && !hintValid && <p role="alert">Start with dex_ and use lowercase letters, digits or underscores.</p>}
            </div>
            {review.error && !confirmingReject && <Banner variant="error" dismissible={false}>{review.error.message}</Banner>}
            <Button disabled={review.pending || !!pools.error || !pools.data?.length} onClick={() => { void decide('APPROVED'); }}>
              Accept with {selected.length} pool{selected.length === 1 ? '' : 's'}
            </Button>
            <Dialog open={confirmingReject} onOpenChange={(open) => { if (!review.pending) setConfirmingReject(open); }}>
              <DialogTrigger asChild><Button variant="ghost" disabled={review.pending}>Reject</Button></DialogTrigger>
              <DialogContent>
                <DialogHeader>
                  <DialogTitle>Reject this application?</DialogTitle>
                  <DialogDescription>This decision is final. The applicant will see the rejection.</DialogDescription>
                </DialogHeader>
                {review.error && <Banner variant="error" dismissible={false}>{review.error.message}</Banner>}
                <DialogFooter>
                  <Button variant="ghost" disabled={review.pending} onClick={() => { setConfirmingReject(false); }}>Keep reviewing</Button>
                  <Button variant="destructive" disabled={review.pending} onClick={() => { void decide('REJECTED'); }}>Yes, reject</Button>
                </DialogFooter>
              </DialogContent>
            </Dialog>
          </>
        )}
      </CardContent>
    </Card>
  );
}
