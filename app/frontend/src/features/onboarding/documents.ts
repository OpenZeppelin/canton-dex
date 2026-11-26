import type { DocumentCategory, OnboardingDocument } from '@canton-dex/client';

type DocumentTemplate = Pick<OnboardingDocument, 'category' | 'fileName' | 'sizeBytes'>;

const categoryLabels: Record<DocumentCategory, string> = { IDENTITY: 'Identity', ADDRESS: 'Address', OTHER: 'Other' };

/**
 * For demonstration only. The picker sends hardcoded PDF names and sizes without uploading files.
 * For real uploads, replace this catalog with user-selected files, upload them to
 * an authenticated storage endpoint, and submit its file IDs and metadata.
 * Update `toDocument` and the API's `simulated: true` contract together.
 */
export const documentTemplates: DocumentTemplate[] = [
  { category: 'IDENTITY', fileName: 'passport.pdf', sizeBytes: 182_311 },
  { category: 'IDENTITY', fileName: 'certificate-of-incorporation.pdf', sizeBytes: 264_902 },
  { category: 'ADDRESS', fileName: 'utility-bill.pdf', sizeBytes: 96_540 },
  { category: 'ADDRESS', fileName: 'office-lease.pdf', sizeBytes: 421_775 },
  { category: 'OTHER', fileName: 'source-of-funds.pdf', sizeBytes: 154_223 },
];

export function toDocument(template: DocumentTemplate): OnboardingDocument {
  return { ...template, id: crypto.randomUUID(), mediaType: 'application/pdf', simulated: true };
}

/** Returns the category and size of a document, for example "Identity · 178 KB". */
export function describeDocument({ category, sizeBytes }: DocumentTemplate): string {
  const kilobytes = sizeBytes / 1024;
  const size = kilobytes >= 1024
    ? `${(kilobytes / 1024).toFixed(1)} MB`
    : `${String(Math.round(kilobytes))} KB`;
  return `${categoryLabels[category]} · ${size}`;
}
