import type { OnboardingApplication } from '@canton-dex/client';
import { describeDocument } from './documents';

export function DocumentList({ application }: { application: OnboardingApplication }) {
  return (
    <ul className="flex flex-col gap-2 break-all text-xs">
      {application.documents.map((document) => (
        <li key={document.id}>
          {document.fileName} <span className="text-muted-foreground">{describeDocument(document)}</span>
        </li>
      ))}
      {application.documentReferences.map((reference, index) => (
        <li key={`${String(index)}-${reference}`}>{reference}</li>
      ))}
    </ul>
  );
}
