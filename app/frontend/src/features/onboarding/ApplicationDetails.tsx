import type { Onboarding, OnboardingReview } from '@canton-dex/client';
import { Card, CardContent, CardHeader } from '@openzeppelin/ui-components';
import { DocumentList } from './DocumentList';

export function ApplicationDetails({ onboarding }: { onboarding: Onboarding }) {
  return (
    <Card>
      <CardHeader><h2>Submitted information</h2></CardHeader>
      <CardContent>
        <dl className="grid grid-cols-[auto_1fr] gap-x-6 gap-y-3 text-sm">
          <dt>Legal name</dt><dd>{onboarding.application.legalName}</dd>
          <dt>Country</dt><dd>{onboarding.application.countryCode}</dd>
          <dt>Submitted</dt><dd><time dateTime={onboarding.createdAt}>{new Date(onboarding.createdAt).toLocaleString()}</time></dd>
          <dt>Documents</dt><dd><DocumentList application={onboarding.application} /></dd>
        </dl>
      </CardContent>
    </Card>
  );
}

/** Shows how many pools the venue approved. Pool IDs stay hidden from both views. */
export function ApprovedPoolCount({ review }: { review: OnboardingReview }) {
  const count = review.approvedPoolIds.length;
  return <p className="text-sm">{count} pool{count === 1 ? '' : 's'} approved.</p>;
}
