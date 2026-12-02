import type { PartyRegistrationBlock } from '@canton-dex/shared';
import { STATUS_CODES } from 'node:http';
import type { FastifyReply } from 'fastify';

/** Codes that separate failures sharing an HTTP status. The onboarding workflow branches on some of them. */
type ErrorCode =
  | PartyRegistrationBlock
  | 'INVALID_REQUEST'
  | 'UNKNOWN_ONBOARDING_POOL'
  | 'INVALID_PARTY_KEY'
  | 'INVALID_PREPARATION_SIGNATURE'
  | 'PARTY_ALREADY_EXISTS'
  | 'PARTY_ALLOCATION_REJECTED'
  | 'PARTY_ALLOCATION_UNCONFIRMED'
  | 'PARTY_TOPOLOGY_CHANGED'
  | 'ISSUANCE_HISTORY_UNAVAILABLE'
  | 'REVIEW_AUTHORITY_CHANGED'
  | 'FAUCET_NOT_CONFIGURED'
  | 'PARTY_REQUIRED'
  | 'AMOUNT_NOT_GRANTED'
  | 'CLAIM_EXPIRED';

/** An API error. The response carries the status, the message as its detail and the code. */
export class HttpError extends Error {
  constructor(
    readonly status: number,
    message: string,
    readonly code?: ErrorCode,
  ) {
    super(message);
  }
}

export const FORBIDDEN = 'This account cannot perform that operation';

/** A missing resource, or one that belongs to another account. */
export class NotFound extends HttpError {
  constructor() {
    super(404, 'Resource not found');
  }
}

/** An authenticated caller without the rights for the operation. */
export class AccessDenied extends HttpError {
  constructor() {
    super(403, FORBIDDEN);
  }
}

/** Sends the `ProblemDetails` body declared in the shared API types. */
export function sendProblem(reply: FastifyReply, status: number, detail: string, code?: ErrorCode): FastifyReply {
  // A Buffer keeps Fastify from appending a charset to the problem media type.
  return reply
    .code(status)
    .header('content-type', 'application/problem+json')
    .send(Buffer.from(JSON.stringify({ detail, status, title: STATUS_CODES[status], code })));
}
