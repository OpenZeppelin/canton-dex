import { get, type Send } from './core/http.js';
import type { Activity, ActivityQuery, RequestType } from './types/activity.js';
import type { RequestOptions } from './types/common.js';

/** Reads one page of the caller's requests; only the combined view sends `unfinished`. */
export async function listActivity<T = Activity>(
  send: Send,
  type: 'all' | RequestType,
  query: ActivityQuery = {},
  options?: RequestOptions,
): Promise<T> {
  return get<T>(send, '/v1/activity', options, {
    type,
    status: query.status,
    unfinished: type === 'all' && query.unfinished !== undefined ? String(query.unfinished) : undefined,
    limit: query.limit,
    cursor: query.cursor,
  });
}
