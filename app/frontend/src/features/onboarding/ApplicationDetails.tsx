import type { Onboarding, Review } from '@canton-dex/client';
import { Card, CardContent, CardHeader } from '@openzeppelin/ui-components';
import { describeDocument } from './documents';

/** Formats a count with its noun, such as "1 pool" or "2 pools". */
export function plural(count: number, noun: string): string {
  return `${String(count)} ${noun}${count === 1 ? '' : 's'}`;
}

export function ApplicationDetails({ onboarding: { application, createdAt } }: { onboarding: Onboarding }) {
  return (
    <Card>
      <CardHeader>
        <h2>Submitted information</h2>
      </CardHeader>
      <CardContent>
        <dl className="grid grid-cols-[auto_1fr] gap-x-6 gap-y-3 text-sm">
          <dt>Legal name</dt>
          <dd>{application.legalName}</dd>
          <dt>Country</dt>
          <dd>{application.countryCode}</dd>
          <dt>Submitted</dt>
          <dd>
            <time dateTime={createdAt}>{new Date(createdAt).toLocaleString()}</time>
          </dd>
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
        </dl>
      </CardContent>
    </Card>
  );
}

/** Shows the venue's decision and how many pools it approved. Pool IDs stay hidden from both views. */
export function ReviewOutcome({ review }: { review: Review }) {
  if (review.decision === 'REJECTED') return <p>Application rejected by the venue.</p>;
  return (
    <>
      <p>Application approved.</p>
      <p className="text-sm">{plural(review.approvedPoolIds.length, 'pool')} approved.</p>
    </>
  );
}
