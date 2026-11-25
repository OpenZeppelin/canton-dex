import type { DexClient } from '@canton-dex/client';
import { Banner, Button, Card, CardContent, CardHeader } from '@openzeppelin/ui-components';
import { useAsync } from '../../app/useAsync';
import { LedgerVersion } from '../ledger/LedgerVersion';
import { OnboardingJourney } from './OnboardingJourney';
import { ApplicationForm } from './ApplicationForm';
import { ApplicationDetails, ApprovedPoolCount } from './ApplicationDetails';
import { PartyRegistration } from './PartyRegistration';
import './onboarding.css';

export function TraderOnboarding({ client }: { client: DexClient }) {
  const onboarding = useAsync((signal) => client.onboarding.mine({ signal }), [client], {
    pollWhile: (item) => item !== null && item.status !== 'REJECTED' && item.status !== 'COMPLETED',
  });
  const request = onboarding.data;
  const review = request?.review;

  if (request?.status === 'COMPLETED') {
    return (
      <section className="flex flex-col gap-4">
        <h1>Trader home</h1>
        <p role="status">Your venue access is ready.</p>
        <LedgerVersion client={client} />
      </section>
    );
  }

  return (
    <section className="onboarding-page flex flex-col gap-6">
      <h1>Trader onboarding</h1>
      {onboarding.error && (
        <Banner variant="error" dismissible={false}>
          {onboarding.error.message} <Button variant="link" onClick={onboarding.reload}>Try again</Button>
        </Banner>
      )}
      {request === undefined && onboarding.loading && <p role="status">Loading your application…</p>}
      {request !== undefined && <OnboardingJourney onboarding={request} />}
      {request === null && <ApplicationForm client={client} onSubmitted={onboarding.reload} />}
      {request && (
        <>
          <Card>
            <CardHeader><h2>Venue review</h2></CardHeader>
            <CardContent className="flex flex-col items-start gap-3">
              {!review ? <p>Waiting for the venue operator to review your application.</p>
                : review.decision === 'REJECTED' ? <p>Application rejected by the venue.</p> : (
                  <>
                    <p>Application approved.</p>
                    <ApprovedPoolCount review={review} />
                  </>
                )}
              {request.status === 'AWAITING_PARTY' && <PartyRegistration client={client} request={request} onChanged={onboarding.reload} />}
              {request.status === 'PARTY_CONFLICT' && <p role="alert">This party is already registered. Contact the venue operator.</p>}
              {(request.status === 'PARTY_SUBMITTING' || request.status === 'PARTY_UNRESOLVED') && (
                <p role="status">Waiting for the participant to confirm your party registration.</p>
              )}
              {request.party?.confirmed && <p role="status">Your party is registered. Waiting for the ledger to confirm your pool access.</p>}
              {review?.decision !== 'REJECTED' && (
                <Button variant="secondary" onClick={onboarding.reload}>Check for updates</Button>
              )}
            </CardContent>
          </Card>
          <ApplicationDetails onboarding={request} />
        </>
      )}
    </section>
  );
}
