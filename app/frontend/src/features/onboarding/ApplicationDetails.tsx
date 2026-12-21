import type { Onboarding, Review } from '@canton-dex/client';
import { Card, CardContent, CardHeader } from '@openzeppelin/ui-components';
import { describeDocument } from './documents';
import { formatCount } from '../../app/helpers';
import { LocalTime } from '../../app/LocalTime';
import { DateLines } from '../pools/RequestTable';

/**
 * `showParty` adds the party the trader verified. The operator approves before the trader creates or links it.
 * `dateLines` shows the submission date above its time, as the operator's tables show it.
 */
export function ApplicationDetails({
  onboarding: { application, createdAt, verifiedPartyId },
  showParty = false,
  dateLines = false,
}: {
  onboarding: Onboarding;
  showParty?: boolean;
  dateLines?: boolean;
}) {
  return (
    <Card className="workspace-card application-details">
      <CardHeader>
        <h2>Submitted information</h2>
      </CardHeader>
      <CardContent>
        <dl className="application-summary">
          <dt>Legal name</dt>
          <dd>{application.legalName}</dd>
          <dt>Country</dt>
          <dd>{application.countryCode}</dd>
          <dt>Submitted</dt>
          <dd>{dateLines ? <DateLines time={createdAt} /> : <LocalTime time={createdAt} />}</dd>
          <dt>Documents</dt>
          <dd>
            <ul className="flex flex-col gap-2 break-all text-xs">
              {application.documents.map((document) => (
                <li key={document.id}>
                  {document.fileName} <span className="text-muted-foreground">{describeDocument(document)}</span>
                </li>
              ))}
            </ul>
          </dd>
          {showParty && (
            <>
              <dt>Verified party</dt>
              <dd>{verifiedPartyId ? <code className="break-all">{verifiedPartyId}</code> : 'None yet'}</dd>
            </>
          )}
        </dl>
      </CardContent>
    </Card>
  );
}

/** Shows the venue's decision and how many pools it approved. Pool IDs stay hidden from both views. */
export function ReviewOutcome({ review }: { review: Review }) {
  if (review.decision === 'REJECTED') return <p className="decision rejected">Application rejected by the venue.</p>;
  return (
    <>
      <p className="decision approved">Application approved.</p>
      <p className="text-sm">{formatCount(review.approvedPoolIds.length, 'pool')} approved.</p>
    </>
  );
}
