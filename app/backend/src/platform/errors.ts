import { STATUS_CODES } from 'node:http';
import type { ProblemCode } from '@canton-dex/shared';
import type { FastifyReply } from 'fastify';

/** An API error. The response carries the status, the message as its detail and the code, never the cause. */
export class HttpError extends Error {
  constructor(
    readonly status: number,
    message: string,
    readonly code?: ProblemCode,
    options?: ErrorOptions,
  ) {
    super(message, options);
  }
}

export const FORBIDDEN_MESSAGE = 'This account cannot perform that operation';
export const REQUEST_FAILED_MESSAGE = 'The request could not be completed';

export const createInvalidRequestCursorError = () => new HttpError(400, 'Invalid request cursor', 'INVALID_REQUEST');

/** A missing resource, or one that belongs to another account. */
export class NotFound extends HttpError {
  constructor() {
    super(404, 'Resource not found');
  }
}

/** An authenticated caller without the rights for the operation. */
export class AccessDenied extends HttpError {
  constructor() {
    super(403, FORBIDDEN_MESSAGE);
  }
}

/** Sends the `ProblemDetails` body declared in the shared API types. */
export function sendProblem(reply: FastifyReply, status: number, detail: string, code?: ProblemCode): FastifyReply {
  // A Buffer keeps Fastify from appending a charset to the problem media type.
  return reply
    .code(status)
    .header('content-type', 'application/problem+json')
    .send(Buffer.from(JSON.stringify({ detail, status, title: STATUS_CODES[status], code })));
}
