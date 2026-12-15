import { HttpError } from '../platform/errors.js';

export const createPartyRequiredError = () =>
  new HttpError(409, 'Verify your party before you continue', 'PARTY_REQUIRED');

export const createApprovalRequiredError = () => new HttpError(409, 'The venue must approve this application first');

/** The delegation behind the review changed, so the current operator has to review the pools again. */
export const createReviewAuthorityChangedError = () =>
  new HttpError(409, 'The venue operator must review the selected pools again', 'REVIEW_AUTHORITY_CHANGED');

export const createDuplicatePoolError = () =>
  new HttpError(
    503,
    'An approved pool has more than one active configuration or delegation. Contact the venue operator.',
  );

export const createOperatorUnavailableError = (options?: ErrorOptions) =>
  new HttpError(503, 'The reviewing operator is unavailable', undefined, options);

export const createStalePreparationError = () => new HttpError(409, 'This preparation is no longer current');
