import { segment, type Send } from '../../core/http.js';
import type { RequestOptions } from '../../types/common.js';
import type { PoolAccessRequest } from '../../types/pool.js';

export function listAccessRequests(send: Send, options?: RequestOptions): Promise<PoolAccessRequest[]> {
  return send<PoolAccessRequest[]>({ method: 'GET', path: '/v1/admin/pool-access-requests' }, options);
}

export function decideAccessRequest(
  send: Send,
  id: string,
  action: 'approve' | 'reject',
  options?: RequestOptions,
): Promise<PoolAccessRequest> {
  return send<PoolAccessRequest>(
    { method: 'POST', path: `/v1/admin/pool-access-requests/${segment(id)}/decision`, body: { action } },
    options,
  );
}
