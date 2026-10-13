import { Banner, Button, DataTable, Input, type DataTableColumn } from '@openzeppelin/ui-components';
import { useState } from 'react';
import { useDexClient } from '../../app/runtime';
import { useAction, useAsync } from '../../app/useAsync';
import { pollingInterval } from '../../app/polling';
import type { PoolAccessRequest } from '../../lib/api/types';
import { formatDateTime, poolNameOf, shortParty } from '../../lib/labels';
import { StatusBadge } from '../../ui/Badge';
import { Card, CardHeader } from '../../ui/Card';
import { Mono } from '../../ui/Mono';
import { AsyncSection, EmptyState } from '../../ui/States';
import { usePoolCatalogue } from '../pools/PoolStatus';
import { REQUEST_QUEUE_EMPTY_TITLES, RequestQueueTabs, type RequestQueueView } from './RequestQueueTabs';
import './onboarding.css';

export function PoolAccessRequests() {
  const client = useDexClient();
  const [search, setSearch] = useState('');
  const [view, setView] = useState<RequestQueueView>('all');
  const catalogue = usePoolCatalogue();
  const requests = useAsync((signal) => client.governance.listAccessRequests({ signal }), [client], {
    pollWhile: () => true,
    intervalMs: (list) => pollingInterval(list?.some((request) => request.status === 'APPROVING') ?? false),
  });
  const decision = useAction((id: string, action: 'approve' | 'reject') =>
    client.governance.decideAccessRequest(id, action),
  );

  async function decide(id: string, action: 'approve' | 'reject') {
    await decision.perform(id, action);
    requests.reload();
  }

  const columns: DataTableColumn<PoolAccessRequest>[] = [
    {
      id: 'trader',
      header: 'Trader',
      cell: (request) => (
        <span className="flex flex-col gap-1">
          <span className="font-medium">{request.displayName}</span>
          <Mono>{shortParty(request.trader)}</Mono>
        </span>
      ),
    },
    { id: 'pool', header: 'Pool', cell: (request) => poolNameOf(catalogue.data ?? [], request.poolId) },
    { id: 'created', header: 'Requested', cell: (request) => formatDateTime(request.createdAt) },
    {
      id: 'status',
      header: 'Status',
      cell: (request) => (
        <div className="flex flex-col items-start gap-1">
          <StatusBadge
            tone={
              request.status === 'APPROVED'
                ? 'success'
                : request.status === 'REJECTED' || request.status === 'FAILED'
                  ? 'warning'
                  : 'progress'
            }
            label={
              request.status === 'APPROVING'
                ? 'Confirming access'
                : request.status.charAt(0) + request.status.slice(1).toLowerCase()
            }
          />
          {request.error ? <span className="text-destructive text-xs">{request.error}</span> : null}
        </div>
      ),
    },
    {
      id: 'review',
      header: 'Review',
      cell: (request) =>
        request.status === 'PENDING' ? (
          <div className="flex gap-2">
            <Button
              size="sm"
              disabled={decision.pending || requests.error !== undefined}
              onClick={() => void decide(request.id, 'approve')}
            >
              Approve
            </Button>
            <Button
              size="sm"
              variant="outline"
              disabled={decision.pending || requests.error !== undefined}
              onClick={() => void decide(request.id, 'reject')}
            >
              Reject
            </Button>
          </div>
        ) : null,
    },
  ];

  return (
    <Card>
      <CardHeader
        title="Pool access requests"
        description={
          requests.data
            ? `${requests.data.filter((request) => request.status === 'PENDING').length} awaiting a decision`
            : undefined
        }
      />
      <div className="queue-toolbar">
        <RequestQueueTabs value={view} onChange={setView} />
        <Input
          aria-label="Search pool access requests"
          placeholder="Search traders or pools"
          value={search}
          onChange={(event) => setSearch(event.target.value)}
        />
      </div>
      {decision.error ? (
        <Banner variant="error" size="compact" dismissible={false}>
          {decision.error.message}
        </Banner>
      ) : null}
      <AsyncSection
        result={requests}
        label="Loading pool access requests"
        empty={<EmptyState title="No pool access requests yet" />}
      >
        {(rows) => {
          const query = search.trim().toLocaleLowerCase();
          const visible = rows.filter((request) => {
            const active = request.status === 'PENDING' || request.status === 'APPROVING';
            const inView = view === 'history' ? !active : view === 'pending' ? request.status === 'PENDING' : active;
            return (
              inView &&
              `${request.displayName} ${request.trader} ${poolNameOf(catalogue.data ?? [], request.poolId)}`
                .toLocaleLowerCase()
                .includes(query)
            );
          });
          return visible.length === 0 ? (
            <EmptyState
              title={query ? 'No matching requests' : REQUEST_QUEUE_EMPTY_TITLES[view]}
              action={
                query ? (
                  <Button variant="secondary" onClick={() => setSearch('')}>
                    Clear search
                  </Button>
                ) : undefined
              }
            />
          ) : (
            <DataTable
              caption="Pool access requests"
              rows={visible}
              columns={columns}
              getRowKey={(request) => request.id}
              className="border-0"
            />
          );
        }}
      </AsyncSection>
    </Card>
  );
}
