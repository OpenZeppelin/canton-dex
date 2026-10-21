/**
 * Defines failures that `problems.ts` maps to public statuses, details and codes.
 * Unrecognized failures receive the generic 500 response.
 */

/** Invalid input. A named field exposes its validation detail to the caller. */
export class InvalidRequest extends Error {
  readonly field: string | undefined;

  constructor(message: string, fieldOrOptions?: string | ErrorOptions) {
    super(message, typeof fieldOrOptions === 'object' ? fieldOrOptions : undefined);
    this.field = typeof fieldOrOptions === 'string' ? fieldOrOptions : undefined;
  }
}

export const INVALID_REQUEST = 'Invalid request fields or request body';
export const INVALID_REQUEST_CODE = 'INVALID_REQUEST';

/** Adds a public field path to a validation failure without changing other errors. */
export function validateField<T>(field: string, read: () => T): T {
  try {
    return read();
  } catch (error) {
    if (!(error instanceof InvalidRequest) || error.field !== undefined) throw error;
    const identified = new InvalidRequest(error.message, field);
    identified.cause = error;
    throw identified;
  }
}

/** A body or named field that fails validation. */
export function invalidBody(field?: string): InvalidRequest {
  return new InvalidRequest(INVALID_REQUEST, field);
}

/** A missing resource, or one that belongs to another account. */
export class NotFound extends Error {
  constructor() {
    super('Resource not found');
  }
}

/** An authenticated caller without the rights for the operation. */
export class AccessDenied extends Error {}

/** A business conflict. The message is the public detail; `code` is added when the API has one. */
export class Conflict extends Error {
  constructor(
    message: string,
    readonly code?: string,
  ) {
    super(message);
  }
}

/** The operator has suspended new requests and settlement for this pool. */
export class PoolPaused extends Conflict {
  override readonly code = 'POOL_PAUSED';
  constructor() {
    super('Pool is paused');
  }
}

/** A workflow failure with its own public status and code. */
export class CodedFailure extends Error {
  constructor(
    readonly status: number,
    readonly code: string,
    message: string,
  ) {
    super(message);
  }
}

/** A dependency that could not answer; the message is the public 503 detail, without a code. */
export class Unavailable extends Error {}

/**
 * A participant failure that may succeed on retry: unreachable, timed out, cancelled or
 * overloaded. It never proves that a submitted command was rejected.
 */
export class LedgerUnavailable extends Error {}
