/**
 * Failure categories available to callers.
 *
 * - `authentication`: no usable token, so nothing was sent.
 * - `http`: the server answered with a non-2xx status.
 * - `network`: the request failed before a response was returned.
 * - `response`: a 2xx body was unreadable or had an unsupported JSON shape.
 */
export type DexClientErrorKind = 'authentication' | 'http' | 'network' | 'response';

/** Problem Details fields accepted from error responses. */
export interface ProblemDetails {
  type?: string;
  title?: string;
  status?: number;
  detail?: string;
  instance?: string;
  /** Backend error code, such as `LEDGER_UNAVAILABLE`. It separates failures with the same HTTP status. */
  code?: string;
  /** Invalid request field, when the backend can identify it. */
  field?: string;
}

export interface DexClientErrorOptions {
  /** HTTP response status on `http` errors, available even when the body is unreadable. */
  status?: number;
  problem?: ProblemDetails;
  cause?: unknown;
}

/**
 * The error for a failed request. When the client detects cancellation, it rejects
 * with the caller's signal reason. Invalid configuration throws `TypeError` at construction.
 *
 * Authentication and network failures use local messages. The client does not attach
 * request tokens, Authorization headers or request options. It copies accepted Problem
 * Details fields and the fetch or token provider `cause` without redaction, so they can
 * contain anything their source put there.
 */
export class DexClientError extends Error {
  readonly kind: DexClientErrorKind;
  readonly status: number | undefined;
  readonly problem: ProblemDetails | undefined;

  constructor(kind: DexClientErrorKind, message: string, options: DexClientErrorOptions = {}) {
    super(message, { cause: options.cause });
    this.name = 'DexClientError';
    this.kind = kind;
    this.status = options.status;
    this.problem = options.problem;
  }
}

/** Reads recognized Problem Details fields and ignores unknown or incorrectly typed fields. */
export function readProblem(body: unknown): ProblemDetails | undefined {
  if (typeof body !== 'object' || body === null) return undefined;
  const source = body as Record<string, unknown>;
  const problem: ProblemDetails = {};
  for (const key of ['type', 'title', 'detail', 'instance', 'code', 'field'] as const) {
    const value = source[key];
    if (typeof value === 'string') problem[key] = value;
  }
  if (typeof source['status'] === 'number') problem.status = source['status'];
  return Object.keys(problem).length > 0 ? problem : undefined;
}
