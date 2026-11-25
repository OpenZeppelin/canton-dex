/**
 * Stateless HTTP transport that sends API requests and parses JSON responses.
 * It does not sign, settle, poll, cache, or retry requests.
 *
 * @packageDocumentation
 */
import { DexClientError, readProblem } from '../errors.js';
import type { DexClientConfig, RequestOptions } from '../types/common.js';

export interface HttpRequest {
  method: 'GET' | 'POST' | 'PUT';
  /** An API path with every dynamic segment already encoded. */
  path: string;
  /** Appends encoded query parameters. Undefined values are omitted so the backend applies its defaults. */
  query?: Readonly<Record<string, string | number | undefined>>;
  /** Serialized as JSON when defined. */
  body?: unknown;
  /** Allows JSON `null` as a successful result, as on `GET /v1/onboardings/mine` before the caller applies. */
  nullable?: boolean;
  /** Skips the access token provider and sends no Authorization header. */
  public?: boolean;
  /** Returns undefined for any successful response, including `204 No Content`, and discards the body. */
  empty?: boolean;
}

/** Shared transport for API operations; `index.ts` does not re-export it. */
export type Send = <T>(request: HttpRequest, options?: RequestOptions) => Promise<T>;

const BASE_URL_RULE =
  'baseUrl must be an absolute http(s) URL with a host, or a root-relative path such as "/api", and carry no query, fragment, backslash or control character';

/** Backslashes, query and fragment delimiters, and the controls that URL parsing discards. */
// eslint-disable-next-line no-control-regex -- URL parsing removes these controls before sending a request.
const FORBIDDEN = /[\\?#\u0000-\u001f\u007f]/;

/** Encodes a path identifier; rejects `.` and `..` because URL parsing would normalize them. */
export function segment(value: string): string {
  if (value === '.' || value === '..') throw new TypeError('An identifier cannot be a dot segment');
  return encodeURIComponent(value);
}

/** Encodes query parameters and omits undefined values. */
function queryString(query: HttpRequest['query'] = {}): string {
  const params = new URLSearchParams();
  for (const [name, value] of Object.entries(query)) {
    if (value !== undefined) params.set(name, String(value));
  }
  const encoded = params.toString();
  return encoded === '' ? '' : `?${encoded}`;
}

function isHttpUrl(value: string): boolean {
  try {
    return /^https?:\/\//i.test(value) && new URL(value).host !== '';
  } catch {
    return false;
  }
}

/**
 * Checks the base URL before the client appends API paths and sends bearer tokens.
 * A root-relative base needs exactly one leading slash, so `//host` cannot change the origin.
 */
function resolveBase(baseUrl: string): string {
  const base = baseUrl.trim();
  const allowed = base === '' || /^\/(?!\/)/.test(base) || isHttpUrl(base);
  if (!allowed || FORBIDDEN.test(base)) throw new TypeError(BASE_URL_RULE);
  return base.replace(/\/+$/, '');
}

async function bearerToken(config: DexClientConfig, signal: AbortSignal | undefined): Promise<string> {
  let token: string | null;
  try {
    token = await config.getAccessToken?.() ?? null;
  } catch (cause) {
    // An aborted signal takes precedence over a provider failure.
    signal?.throwIfAborted();
    throw new DexClientError('authentication', 'The access token provider failed', { cause });
  }
  signal?.throwIfAborted();
  if (typeof token !== 'string' || token.trim() === '') {
    throw new DexClientError('authentication', 'No access token is available');
  }
  return token;
}

/** Parses JSON; returns undefined for empty or malformed input. */
function parseJson(text: string): unknown {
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
 * no idempotency header and does not cache responses. It returns successful
 * JSON objects and arrays without validating their fields.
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

    const headers: Record<string, string> = { accept: 'application/json, application/problem+json' };
    if (!request.public) headers.authorization = `Bearer ${await bearerToken(config, signal)}`;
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
      signal?.throwIfAborted();
      throw new DexClientError('network', 'The request did not complete', { cause });
    }

    // A failed body read keeps the HTTP status unless the caller aborted.
    const text = await response.text().catch(() => {
      signal?.throwIfAborted();
      return '';
    });
    const body = parseJson(text);

    if (!response.ok) {
      const problem = readProblem(body);
      const detail = problem?.detail ?? problem?.title;
      const status = `HTTP ${String(response.status)}`;
      throw new DexClientError('http', detail === undefined ? status : `${status}: ${detail}`, {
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

/** Sends an authenticated GET. The caller must encode dynamic path segments. */
export function get<T>(send: Send, path: string, options?: RequestOptions, query?: HttpRequest['query']): Promise<T> {
  return send<T>({ method: 'GET', path, query }, options);
}

/** Sends an authenticated POST with a JSON body and already encoded path segments. */
export function post<T>(send: Send, path: string, body: unknown, options?: RequestOptions): Promise<T> {
  return send<T>({ method: 'POST', path, body }, options);
}
