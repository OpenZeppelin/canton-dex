import { LedgerUnavailable } from '../platform/errors.js';
import { jsonText } from '../platform/json.js';

/** The gRPC status codes that JsCantonError reports as `grpcCodeValue`. */
export const GRPC = {
  CANCELLED: 1,
  INVALID_ARGUMENT: 3,
  DEADLINE_EXCEEDED: 4,
  ALREADY_EXISTS: 6,
  PERMISSION_DENIED: 7,
  RESOURCE_EXHAUSTED: 8,
  UNAVAILABLE: 14,
  UNAUTHENTICATED: 16,
} as const;
/** Failures that may succeed on retry. */
const TRANSIENT_GRPC_CODES = new Set<number>([
  GRPC.CANCELLED,
  GRPC.DEADLINE_EXCEEDED,
  GRPC.RESOURCE_EXHAUSTED,
  GRPC.UNAVAILABLE,
]);
const TRANSIENT_HTTP_STATUSES = new Set([429, 502, 503, 504]);

export type Query = Readonly<Record<string, string | number | boolean | readonly string[] | undefined>>;

export interface LedgerCall {
  readonly method: 'GET' | 'POST' | 'PATCH' | 'DELETE';
  readonly path: string;
  readonly token: string;
  readonly timeoutMs: number;
  readonly query?: Query;
  /** A JSON body, or raw bytes sent as `application/octet-stream`. */
  readonly body?: unknown;
}

/** An unsuccessful participant response, with JsCantonError fields when available. */
export class LedgerRejected extends Error {
  constructor(
    readonly status: number,
    /** The Canton error code id, for example `EXTERNAL_PARTY_ALREADY_EXISTS`. */
    readonly code: string | undefined,
    readonly grpcCode: number | undefined,
    /** The participant's error cause, or the first 1,000 characters of its response. */
    readonly reason: string,
    /** Canton's own statement that the command has no effect, whatever the status code. */
    readonly definiteAnswer = false,
  ) {
    super(`Participant answered HTTP ${String(status)}${code ? ` ${code}` : ''}: ${reason}`);
  }
}

/**
 * Preserves integer JSON literals outside JavaScript's safe integer range as bigint values,
 * including large int64 offsets.
 */
export function parseLedgerJson(text: string): unknown {
  return JSON.parse(text, (_key, value: unknown, context?: { source: string }) =>
    typeof value === 'number' && !Number.isSafeInteger(value) && context && /^-?\d+$/.test(context.source)
      ? BigInt(context.source)
      : value,
  );
}

/** Identifies an already-existing resource from gRPC ALREADY_EXISTS or HTTP 409. */
export function alreadyExists(error: unknown): boolean {
  return error instanceof LedgerRejected && (error.grpcCode === GRPC.ALREADY_EXISTS || error.status === 409);
}

/** Codes of a submission that the participant refused before it could have an effect. */
const REFUSED_GRPC_CODES = new Set<number>([GRPC.UNAUTHENTICATED, GRPC.PERMISSION_DENIED, GRPC.INVALID_ARGUMENT]);
/** The same refusals from the HTTP layer, which answers them before it decodes any command. */
const REFUSED_HTTP_STATUSES = new Set([400, 401, 403]);
const CONTRACT_NOT_FOUND = 'CONTRACT_NOT_FOUND';

/**
 * Identifies refusals that prove a submission had no effect. Retryable responses can carry that
 * proof. Duplicate and in-flight submissions remain uncertain because an earlier attempt may
 * have committed. Missing input contracts count as refusals; failures without a participant
 * response remain uncertain.
 */
export function definitelyRejected(error: unknown): boolean {
  const answer = error instanceof LedgerUnavailable ? error.cause : error;
  if (!(answer instanceof LedgerRejected)) return false;
  if (answer.code === 'SUBMISSION_ALREADY_IN_FLIGHT') return false;
  if (answer.grpcCode === undefined && REFUSED_HTTP_STATUSES.has(answer.status)) return true;
  if (answer.grpcCode !== undefined && REFUSED_GRPC_CODES.has(answer.grpcCode)) return true;
  if (answer.grpcCode === GRPC.ALREADY_EXISTS) return false;
  return answer.definiteAnswer || answer.code === CONTRACT_NOT_FOUND;
}

function participantFailure(status: number, text: string, path: string): Error {
  let code: string | undefined;
  let grpcCode: number | undefined;
  let definiteAnswer = false;
  let reason = text.slice(0, 1_000);
  try {
    const body = parseLedgerJson(text);
    if (typeof body === 'object' && body !== null) {
      if ('code' in body && typeof body.code === 'string') code = body.code;
      if ('grpcCodeValue' in body && typeof body.grpcCodeValue === 'number') grpcCode = body.grpcCodeValue;
      if ('cause' in body && typeof body.cause === 'string') reason = body.cause;
      definiteAnswer = 'definiteAnswer' in body && body.definiteAnswer === true;
    }
  } catch {
    // A plain-text answer, such as a request decoding failure, keeps its text as the reason.
  }
  const answer = new LedgerRejected(status, code, grpcCode, reason, definiteAnswer);
  if ((grpcCode !== undefined && TRANSIENT_GRPC_CODES.has(grpcCode)) || TRANSIENT_HTTP_STATUSES.has(status)) {
    // Retryable; the participant's own answer stays available as the cause for certainty checks.
    return new LedgerUnavailable(`Participant ${path} is temporarily unavailable: HTTP ${String(status)}`, {
      cause: answer,
    });
  }
  return answer;
}

function url(base: URL, path: string, query: Query | undefined): URL {
  const target = new URL(path, base);
  for (const [name, value] of Object.entries(query ?? {})) {
    if (value === undefined) continue;
    for (const item of Array.isArray(value) ? value : [value]) target.searchParams.append(name, String(item));
  }
  return target;
}

/**
 * Calls the JSON Ledger API with a per-request bearer token and deadline. Encodes bigint values
 * exactly and preserves large integer literals in responses. Network failures, timeouts and transient
 * participant responses become LedgerUnavailable. Each call sends one request; callers handle recovery
 * and retries.
 */
export class LedgerHttp {
  constructor(private readonly baseUrl: URL) {}

  async call({ method, path, token, timeoutMs, query, body }: LedgerCall): Promise<unknown> {
    const bytes = body instanceof Uint8Array;
    const headers: Record<string, string> = { authorization: `Bearer ${token}` };
    if (body !== undefined) headers['content-type'] = bytes ? 'application/octet-stream' : 'application/json';
    let text: string;
    let status: number;
    try {
      const response = await fetch(url(this.baseUrl, path, query), {
        method,
        headers,
        body: bytes ? body : body === undefined ? null : jsonText(body),
        signal: AbortSignal.timeout(timeoutMs),
      });
      status = response.status;
      text = await response.text();
    } catch (error) {
      throw new LedgerUnavailable(`Participant ${path} did not answer`, { cause: error });
    }
    if (status < 200 || status > 299) throw participantFailure(status, text, path);
    return text === '' ? undefined : parseLedgerJson(text);
  }
}
