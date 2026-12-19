import { PING_TEMPLATE_ID } from '@canton-dex/shared';
import { afterEach, expect, it, vi } from 'vitest';
import { Ledger } from '../../../src/canton/ledger.js';
import { findPing } from '../../../src/canton/ping.js';

afterEach(() => vi.restoreAllMocks());

const ledger = new Ledger('http://participant.test', {
  configUrl: new URL('http://auth.test/discovery'),
  userId: 'reader',
  clientId: 'reader',
  clientSecret: 'local',
});
const query = {
  initiator: 'trader',
  responder: 'operator',
  id: 'one-time proof',
  synchronizerId: 'sync',
  afterOffset: 40,
  recordedThrough: '2026-11-26T11:30:00.000Z',
};
const ping = {
  templateId: PING_TEMPLATE_ID,
  createArgument: { id: query.id, initiator: query.initiator, responder: query.responder },
  signatories: [query.initiator],
  observers: [query.responder],
  witnessParties: [query.responder],
};

function mockHistory({ tx = {}, event = {}, pruned = 0 }: { tx?: object; event?: object; pruned?: number } = {}) {
  const transaction = {
    recordTime: query.recordedThrough,
    offset: 42,
    synchronizerId: query.synchronizerId,
    events: [{ CreatedEvent: { ...ping, ...event } }],
    ...tx,
  };
  vi.spyOn(ledger, 'loadLedgerEnd').mockResolvedValue(42);
  vi.spyOn(ledger.api, 'get').mockResolvedValue({ participantPrunedUpToInclusive: pruned });
  const post = vi.fn((resource: string, { body }: { body: { beginOffsetExclusive: number } }) => {
    if (resource !== '/v2/updates/get-updates-page') throw new Error('Unexpected participant operation: ' + resource);
    const cursor = body.beginOffsetExclusive;
    return Promise.resolve(
      cursor < 41
        ? { lowestPageOffsetExclusive: cursor, highestPageOffsetInclusive: 41, nextPageToken: 'more' }
        : {
            lowestPageOffsetExclusive: cursor,
            highestPageOffsetInclusive: 42,
            updates: [{ update: { Transaction: { value: transaction } } }],
          },
    );
  });
  vi.spyOn(ledger.api, 'post').mockImplementation(post as never);
  return post;
}

it('reads all Ping pages using only the operator projection', async () => {
  const post = mockHistory();
  expect(await findPing(ledger, query)).toBe('found');
  expect(post.mock.calls.map(([, { body }]) => body.beginOffsetExclusive)).toEqual([40, 41]);
  const templateId = '#canton-builtin-admin-workflow-ping:Canton.Internal.Ping:Ping';
  const cumulative = [{ identifierFilter: { TemplateFilter: { value: { templateId } } } }];
  const eventFormat = { filtersByParty: { operator: { cumulative } }, verbose: true };
  const includeTransactions = { eventFormat, transactionShape: 'TRANSACTION_SHAPE_LEDGER_EFFECTS' };
  expect(post.mock.calls[0]).toEqual([
    '/v2/updates/get-updates-page',
    {
      body: {
        beginOffsetExclusive: 40,
        endOffsetInclusive: 42,
        maxPageSize: 100,
        updateFormat: { includeTransactions },
      },
    },
  ]);
});

it.each([
  ['untrusted package with the same template name', { event: { templateId: 'abc:Canton.Internal.Ping:Ping' } }],
  ['wrong signer', { event: { signatories: ['someone'] } }],
  ['wrong observer', { event: { observers: ['someone'] } }],
  ['operator cannot witness', { event: { witnessParties: ['someone'] } }],
  ['wrong nonce', { event: { createArgument: { ...ping.createArgument, id: 'other' } } }],
  ['wrong payload initiator', { event: { createArgument: { ...ping.createArgument, initiator: 'other' } } }],
  ['wrong payload responder', { event: { createArgument: { ...ping.createArgument, responder: 'other' } } }],
  ['wrong synchronizer', { tx: { synchronizerId: 'other' } }],
  ['one microsecond late', { tx: { recordTime: '2026-11-26T11:30:00.000001Z' } }],
  ['archival alone', { tx: { events: [{ ArchivedEvent: { templateId: ping.templateId } }] } }],
] as const)('rejects Ping with %s', async (_, mutation) => {
  mockHistory(mutation);
  expect(await findPing(ledger, query)).toBe('absent');
});

it.each([40, 43, 41.5, undefined])('rejects an inconsistent page with Ping offset %s', async (offset) => {
  mockHistory({ tx: { offset } });
  await expect(findPing(ledger, query)).resolves.toBe('incomplete');
});

it('requires complete history to establish absence but accepts a surviving valid proof', async () => {
  mockHistory({ pruned: 41, event: { observers: [] } });
  await expect(findPing(ledger, query)).resolves.toBe('incomplete');
  mockHistory({ pruned: 41 });
  expect(await findPing(ledger, query)).toBe('found');
});

it('rejects an invalid proof deadline before reading ledger history', async () => {
  const end = vi.spyOn(ledger, 'loadLedgerEnd');
  await expect(findPing(ledger, { ...query, recordedThrough: 'invalid' })).rejects.toThrow('Invalid ledger timestamp');
  expect(end).not.toHaveBeenCalled();
});

it.each([
  ['witness parties', { event: { witnessParties: query.responder } }],
  ['transaction events', { tx: { events: '' } }],
] as const)('requires the participant to return a list of %s', async (field, mutation) => {
  mockHistory(mutation);
  await expect(findPing(ledger, query)).rejects.toThrow(`Expected a list of ${field}`);
});
