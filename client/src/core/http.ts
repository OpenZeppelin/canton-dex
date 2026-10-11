/**
 * Sends API requests and parses JSON responses.
 *
 * @remarks
 * Stateless HTTP transport. It does not sign, settle, poll, cache, or retry requests.
 *
 * @packageDocumentation
 */
import { DexClientError, readProblem } from '../errors.js';
import type { DexClientConfig, RequestOptions } from '../types/common.js';

export interface HttpRequest {
  method: 'GET' | 'POST' | 'PUT';
  /** An API path with every dynamic segment already encoded. */
  path: string;
  /**
   * Appends encoded query parameters. Undefined values are omitted so the
   * backend can apply its defaults.
   */
  query?: Readonly<Record<string, string | number | undefined>>;
  /** Serialized as JSON when defined. */
  body?: unknown;
  /**
   * Allows JSON `null` as a successful result, as on
   * `GET /v1/onboardings/mine` before the caller applies.
   */
  nullable?: boolean;
  /**
   * Returns undefined for successful responses, including `204 No Content`
   * from deferral routes. The response body is read and then discarded.
   */
  empty?: boolean;
}

/** Shared transport for API operations; `index.ts` does not re-export it. */
export type Send = <T>(request: HttpRequest, options?: RequestOptions) => Promise<T>;

const ACCEPT = 'application/json, application/problem+json';

/** Encodes each dynamic path identifier as one segment. */
export function segment(value: string): string {
  return encodeURIComponent(value);
}

/** Encodes query parameters and omits undefined values. */
function queryString(query: HttpRequest['query']): string {
  if (query === undefined) return '';
  const params = new URLSearchParams();
  for (const [name, value] of Object.entries(query)) {
    if (value !== undefined) params.set(name, String(value));
  }
  const encoded = params.toString();
  return encoded === '' ? '' : `?${encoded}`;
}

const BASE_URL_RULE =
  'baseUrl must be an absolute http(s) URL with a host, or a root-relative path such as "/api", and carry no query, fragment, backslash or control character';

/** Block backslashes, query/fragment delimiters, and controls discarded by URL parsing. */
const FORBIDDEN = /[\\?#\u0000-\u001f\u007f]/;

/** Requires exactly one leading slash; rejects `//host` and `///host`. */
const ROOT_RELATIVE = /^\/(?!\/)/;

/**
 * Checks the base URL before appending an API path and sending a bearer token.
 * The character and slash guards keep root-relative paths on the page origin.
 */
function resolveBase(baseUrl: string): string {
  const trimmed = baseUrl.trim();
  if (trimmed === '') return '';
  if (FORBIDDEN.test(trimmed)) throw new TypeError(BASE_URL_RULE);

  if (!ROOT_RELATIVE.test(trimmed)) {
    try {
      if (!/^https?:\/\//i.test(trimmed) || new URL(trimmed).host === '') {
        throw new TypeError(BASE_URL_RULE);
      }
    } catch {
      throw new TypeError(BASE_URL_RULE);
    }
  }
  return trimmed.replace(/\/+$/, '');
}

async function bearerToken(config: DexClientConfig, signal: AbortSignal | undefined): Promise<string> {
  let token: string | null;
  try {
    token = await config.getAccessToken();
  } catch (cause) {
    // An aborted signal takes precedence over a provider failure.
    signal?.throwIfAborted();
    throw new DexClientError('authentication', 'The access token provider failed', { cause });
  }
  // Honor cancellation before validating the provider's result.
  signal?.throwIfAborted();
  if (typeof token !== 'string' || token.trim() === '') {
    throw new DexClientError('authentication', 'No access token is available');
  }
  return token;
}

/** Parses JSON; returns undefined for empty or malformed input. */
function parseJson(text: string): unknown {
  if (text === '') return undefined;
  try {
    return JSON.parse(text) as unknown;
  } catch {
    return undefined;
  }
}

/**
 * Creates the HTTP transport shared by API operations.
 *
 * Fetch runs at most once per call. A lost POST response leaves the server's
 * outcome unknown, so the caller decides whether to retry. The transport adds
 * no idempotency header and does not cache responses.
 */
export function createSend(config: DexClientConfig): Send {
  const base = resolveBase(config.baseUrl);
  const doFetch = config.fetchImpl ?? globalThis.fetch;
  if (typeof doFetch !== 'function') {
    throw new TypeError('This runtime has no fetch; pass one as fetchImpl');
  }

  return async function send<T>(request: HttpRequest, options?: RequestOptions): Promise<T> {
    const signal = options?.signal;
    signal?.throwIfAborted();

    const token = await bearerToken(config, signal);

    const headers: Record<string, string> = {
      accept: ACCEPT,
      authorization: `Bearer ${token}`,
    };
    const hasBody = request.body !== undefined;
    if (hasBody) headers['content-type'] = 'application/json';

    let response: Response;
    try {
      response = await doFetch(`${base}${request.path}${queryString(request.query)}`, {
        method: request.method,
        headers,
        body: hasBody ? JSON.stringify(request.body) : undefined,
        signal,
        // Omit cookies and reject redirects to keep Authorization on this request.
        credentials: 'omit',
        redirect: 'error',
      });
    } catch (cause) {
      // Preserve the caller's cancellation reason when the signal is aborted.
      signal?.throwIfAborted();
      throw new DexClientError('network', 'The request did not complete', { cause });
    }

    // Keep the HTTP status if reading the body fails without cancellation.
    let body: unknown;
    try {
      body = parseJson(await response.text());
    } catch {
      signal?.throwIfAborted();
    }

    if (!response.ok) {
      const problem = readProblem(body);
      const detail = problem?.detail ?? problem?.title;
      const message = detail === undefined ? `HTTP ${response.status}` : `HTTP ${response.status}: ${detail}`;
      throw new DexClientError('http', message, {
        status: response.status,
        problem,
      });
    }

    if (request.empty) return undefined as T;
    if (body === null && request.nullable) return null as T;
    if (typeof body !== 'object' || body === null) {
      throw new DexClientError('response', 'The venue returned a body that is not JSON');
    }
    return body as T;
  };
}

export function get<T>(send: Send, path: string, options?: RequestOptions, query?: HttpRequest['query']): Promise<T> {
  return send<T>({ method: 'GET', path, query }, options);
}

export function post<T>(send: Send, path: string, body: unknown, options?: RequestOptions): Promise<T> {
  return send<T>({ method: 'POST', path, body }, options);
}
