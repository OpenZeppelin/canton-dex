import { FORBIDDEN } from './problems.js';

/** An API error. The response includes the status, the message as its detail and an optional code. */
export class HttpError extends Error {
  constructor(
    readonly status: number,
    message: string,
    readonly code?: string,
  ) {
    super(message);
  }
}

/** Invalid input. The public detail does not name the invalid field. */
export class InvalidRequest extends HttpError {
  constructor() {
    super(400, 'Invalid request fields or request body', 'INVALID_REQUEST');
  }
}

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
