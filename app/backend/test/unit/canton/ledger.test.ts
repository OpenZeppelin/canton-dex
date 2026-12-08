import { createServer } from 'node:http';
import { getLogger } from '@logtape/logtape';
import { EventFilterBySetup } from '@canton-network/core-ledger-client-types';
import { afterEach, expect, it, vi } from 'vitest';
import { HOLDING_INTERFACE_ID_V2 } from '@canton-network/core-token-standard-v2';
import {
  findActiveContractPackageId,
  findArchivedContractOffset,
  getChoiceExercises,
  type Transaction,
  createExerciseCommand,
  hasRecordedAfter,
  isContractAbsentAtOffset,
  Ledger,
} from '../../../src/canton/ledger.js';
import { listHoldingContracts } from '../../../src/canton/holdings.js';
import { createFakeLedger } from '../../ledger-fixture.js';
import { createDepositHolding } from '../../deposit-fixture.js';

function createLedger(userId: string, origin?: string) {
  return new Ledger(origin ?? 'http://ledger.test', {
    configUrl: new URL('/discovery', origin ?? 'http://auth.test'),
    userId,
    clientId: userId,
    clientSecret: 'local',
  });
}

function createAccessToken(sub: string) {
  const payload = Buffer.from(JSON.stringify({ sub, exp: Math.floor(Date.now() / 1000) + 60 })).toString('base64url');
  return `eyJhbGciOiJIUzI1NiJ9.${payload}.signature`;
}

const delegation = {
  id: 'package-id:VenueDelegation:VenueDelegation',
  query: '#canton-dex-ri:VenueDelegation:VenueDelegation',
};

afterEach(() => vi.restoreAllMocks());

function createHoldingReader(offset?: number) {
  const ledger = createLedger('trader');
  const ledgerEnd = vi.fn().mockResolvedValue(offset);
  vi.mocked(vi.spyOn(ledger, 'loadSdk'), { partial: true, deep: true }).mockResolvedValue({ ledger: { ledgerEnd } });
  return ledger.api;
}

it.each([
  ['missing', undefined],
  ['negative', -1],
  ['fractional', 0.5],
] as const)('rejects a %s holdings snapshot offset', async (_label, offset) => {
  await expect(listHoldingContracts(createHoldingReader(offset), 'trader')).rejects.toThrow(/ledger offset/);
});

it('selects all exercises of the exact template and choice in transaction order', () => {
  const exercise = { templateId: 'package:Module:Template', choice: 'Approve' };
  const first = { ...exercise, nodeId: 2 };
  const second = { ...exercise, nodeId: 5 };
  const tx = {
    events: [
      { CreatedEvent: { templateId: exercise.templateId } },
      { ExercisedEvent: first },
      { ExercisedEvent: { ...exercise, templateId: 'other:Module:Template' } },
      { ExercisedEvent: { ...exercise, choice: 'Cancel' } },
      { ExercisedEvent: second },
    ],
  } as Transaction;
  expect(getChoiceExercises(tx, exercise.templateId, exercise.choice)).toEqual([first, second]);
});

it.each([
  ['matching archive', { contractId: 'cid', offset: 12 }, 12],
  ['no archive', undefined, undefined],
  ['other contract', { contractId: 'other', offset: 12 }, undefined],
  ['invalid offset', { contractId: 'cid', offset: 0 }, undefined],
  ['unsafe offset', { contractId: 'cid', offset: Number.MAX_SAFE_INTEGER + 1 }, undefined],
] as const)('reads the contract archive offset for %s', async (_label, archivedEvent, expected) => {
  const { api } = createFakeLedger({
    'POST /v2/events/events-by-contract-id': archivedEvent ? { archived: { archivedEvent } } : {},
  });
  await expect(findArchivedContractOffset(api, 'cid', 'reader')).resolves.toBe(expected);
});

const targetEvent = { templateId: delegation.id, contractId: 'target' };
const otherEvent = { ...targetEvent, contractId: 'other' };
const oldTemplateId = 'old-package:VenueDelegation:VenueDelegation';

it.each([
  ['active', { JsActiveContract: { createdEvent: targetEvent } }, false],
  ['being assigned', { JsIncompleteAssigned: { assignedEvent: { createdEvent: targetEvent } } }, false],
  ['being unassigned', { JsIncompleteUnassigned: { createdEvent: targetEvent, unassignedEvent: targetEvent } }, false],
  ['absent', { JsIncompleteUnassigned: { createdEvent: otherEvent, unassignedEvent: otherEvent } }, true],
  ['unidentifiable', { JsEmpty: {} }, false],
  ['missing its template ID', { JsActiveContract: { createdEvent: { contractId: 'other' } } }, false],
  [
    'absent across package versions',
    { JsActiveContract: { createdEvent: { ...otherEvent, templateId: oldTemplateId } } },
    true,
  ],
] as const)('checks whether the contract is %s on the last snapshot page', async (_case, contractEntry, expected) => {
  const { api, transport } = createFakeLedger({
    'POST /v2/state/active-contracts-page': ({ body }: { body: { pageToken?: string } }) =>
      body.pageToken
        ? { activeAtOffset: 12, activeContracts: [{ contractEntry }] }
        : { activeAtOffset: 12, activeContracts: [], nextPageToken: 'next' },
  });
  await expect(isContractAbsentAtOffset(api, 'reader', 'target', 12, delegation.query)).resolves.toBe(expected);
  const identifierFilter = { TemplateFilter: { value: { templateId: delegation.query } } };
  const eventFormat = { filtersByParty: { reader: { cumulative: [{ identifierFilter }] } } };
  const body = { eventFormat, activeAtOffset: 12, includeIncompleteReassignments: true };
  expect(transport.post.mock.calls).toMatchObject([
    ['/v2/state/active-contracts-page', { body }],
    ['/v2/state/active-contracts-page', { body: { ...body, pageToken: 'next' } }],
  ]);
});

it('finds an older package contract in the reader’s wildcard snapshot', async () => {
  const createdEvent = { ...targetEvent, templateId: oldTemplateId };
  const { api, transport } = createFakeLedger({
    'POST /v2/state/active-contracts-page': {
      activeAtOffset: 12,
      activeContracts: [{ contractEntry: { JsActiveContract: { createdEvent } } }],
    },
  });
  await expect(isContractAbsentAtOffset(api, 'reader', 'target', 12)).resolves.toBe(false);
  expect(transport.post.mock.lastCall?.[1]).toMatchObject({
    body: {
      eventFormat: {
        filtersByParty: { reader: { cumulative: [{ identifierFilter: { WildcardFilter: { value: {} } } }] } },
      },
    },
  });
});

it.each([
  ['offset changed', { activeAtOffset: 13, activeContracts: [] }],
  ['repeated cursor', { activeAtOffset: 12, activeContracts: [], nextPageToken: 'repeat' }],
  ['invalid cursor', { activeAtOffset: 12, activeContracts: [], nextPageToken: false }],
  ['missing entries', { activeAtOffset: 12 }],
])('rejects an inconclusive absence check with %s', async (_case, page) => {
  const { api } = createFakeLedger({ 'POST /v2/state/active-contracts-page': page });
  await expect(isContractAbsentAtOffset(api, 'reader', 'target', 12)).rejects.toThrow();
});

it('reads usable holding views across pages from offset zero', async () => {
  const api = createHoldingReader(0);
  const holding = createDepositHolding('holding', 'A', '2');
  const entry = (viewValue?: object, code = 0) => {
    const interfaceViews = viewValue && [{ viewStatus: { code }, viewValue }];
    return { contractEntry: { JsActiveContract: { createdEvent: { ...holding, interfaceViews } } } };
  };
  const activeContracts = [entry(), entry({}), entry(holding.view, 1)];
  const first = { activeAtOffset: 0, nextPageToken: 'next', activeContracts };
  const last = { activeAtOffset: 0, activeContracts: [entry(holding.view)] };
  const post = vi.spyOn(api, 'post').mockResolvedValueOnce(first).mockResolvedValueOnce(last);
  await expect(listHoldingContracts(api, 'trader')).resolves.toEqual([holding]);
  const eventFormat = EventFilterBySetup({ partyId: 'trader', interfaceIds: [HOLDING_INTERFACE_ID_V2], verbose: true });
  const body = { pageToken: 'next', activeAtOffset: 0, eventFormat };
  expect(post.mock.lastCall).toMatchObject(['/v2/state/active-contracts-page', { body }]);
});

const deadline = '2026-12-04T11:30:00Z';
const checkpoint = (synchronizerId: string, recordTime = deadline) => ({ synchronizerId, recordTime });
it.each([
  ['missing', [], false],
  ['different synchronizer', [checkpoint('other')], false],
  ['ambiguous', [checkpoint('sync'), checkpoint('sync')], false],
  ['malformed', [checkpoint('sync', 'invalid')], false],
  ['equal', [checkpoint('sync')], false],
  ['later', [checkpoint('sync', '2026-12-04T11:30:00.000001Z')], true],
] as const)('checks a %s synchronizer checkpoint against the signing deadline', async (_label, times, expected) => {
  const { api, transport } = createFakeLedger({ 'GET /v2/state/ledger-end': { synchronizerTimes: times } });
  await expect(hasRecordedAfter(api, 'sync', deadline)).resolves.toBe(expected);
  expect(transport.get).toHaveBeenCalledWith('/v2/state/ledger-end', { query: { synchronizer_id: ['sync'] } });
});

it('keeps SDK credentials isolated, refreshes expired tokens, and preserves the snapshot and submission envelope', async () => {
  let now = Date.now();
  vi.spyOn(Date, 'now').mockImplementation(() => now);
  const tokens: string[] = [];
  const submit = vi.fn<(identity: string, body: unknown) => Response>(() =>
    Response.json({ transaction: { updateId: 'committed' } }),
  );
  let pageMode: 'valid' | 'cursor' | 'offset' | 'package' = 'valid';
  const createContract = (id: string) => ({
    contractEntry: {
      JsActiveContract: {
        createdEvent: {
          templateId: pageMode === 'package' ? 'other-package:VenueDelegation:VenueDelegation' : delegation.id,
          contractId: id,
          createArgument: { dvv: 'dvv', venueOperator: 'operator' },
          createdEventBlob: `blob-${id}`,
          createdAt: '2026-01-01T00:00:00Z',
        },
      },
    },
  });
  vi.spyOn(globalThis, 'fetch').mockImplementation(async (input, init) => {
    const request = new Request(input, init);
    const url = new URL(request.url);
    if (url.pathname === '/discovery') return Response.json({ token_endpoint: 'http://auth.test/token' });
    if (url.pathname === '/token') {
      const authorization = request.headers.get('authorization') ?? '';
      const identity = Buffer.from(authorization.slice('Basic '.length), 'base64').toString().split(':')[0] ?? '';
      tokens.push(identity);
      return Response.json({ access_token: createAccessToken(identity), expires_in: 60 });
    }
    const token = (request.headers.get('authorization') ?? '').slice('Bearer '.length);
    const identity = (JSON.parse(Buffer.from(token.split('.')[1] ?? '', 'base64url').toString()) as { sub: string })
      .sub;
    if (url.pathname === '/v2/version') return Response.json({ version: '3.7.3' });
    if (url.pathname === '/v2/authenticated-user')
      return Response.json({ user: { id: identity, primaryParty: `${identity}-party` } });
    if (url.pathname === '/v2/state/connected-synchronizers')
      return Response.json({ connectedSynchronizers: [{ synchronizerId: 'sync' }] });
    if (url.pathname === '/v2/state/ledger-end') return Response.json({ offset: 123 });
    if (url.pathname === '/v2/state/active-contracts-page') {
      const body = (await request.json()) as Record<string, unknown>;
      expect(identity).toBe('operator');
      expect(body).toMatchObject({
        activeAtOffset: 123,
        eventFormat: {
          filtersByParty: {
            dvv: {
              cumulative: [
                {
                  identifierFilter: {
                    TemplateFilter: {
                      value: {
                        templateId: delegation.query,
                        includeCreatedEventBlob: true,
                      },
                    },
                  },
                },
              ],
            },
          },
          verbose: true,
        },
      });
      return Response.json({
        activeAtOffset: pageMode === 'offset' ? 124 : 123,
        activeContracts: [createContract(body.pageToken ? 'second' : 'first')],
        nextPageToken: pageMode === 'cursor' || !body.pageToken ? 'page-2' : null,
      });
    }
    if (url.pathname === '/v2/events/events-by-contract-id') {
      expect(identity).toBe('operator');
      expect(await request.json()).toEqual({
        contractId: 'first',
        eventFormat: {
          filtersByParty: { dvv: { cumulative: [{ identifierFilter: { WildcardFilter: { value: {} } } }] } },
        },
      });
      return Response.json({ created: { createdEvent: { contractId: 'first', templateId: delegation.id } } });
    }
    if (url.pathname === '/v2/commands/submit-and-wait-for-transaction') return submit(identity, await request.json());
    throw new Error(`Unexpected request: ${request.method} ${url.pathname}`);
  });
  const client = createLedger('operator');
  const other = createLedger('provisioner');
  expect(await Promise.all([client.loadPrimaryParty(), other.loadPrimaryParty()])).toEqual([
    'operator-party',
    'provisioner-party',
  ]);
  await Promise.all([client.loadPrimaryParty(), other.loadPrimaryParty()]);
  expect(tokens.sort()).toEqual(['operator', 'provisioner']);
  now += 61_000;
  await client.loadPrimaryParty();
  expect(tokens).toEqual(['operator', 'provisioner', 'operator']);
  expect(getLogger(['core', 'wallet-auth', 'client-credentials-service']).isEnabledFor('info')).toBe(false);
  expect(await client.listContracts('dvv', [delegation])).toEqual(
    ['first', 'second'].map((id) => ({
      contractId: id,
      templateId: delegation.id,
      value: { dvv: 'dvv', venueOperator: 'operator' },
      createdEventBlob: `blob-${id}`,
      createdAt: '2026-01-01T00:00:00Z',
    })),
  );
  await expect(findActiveContractPackageId(client.api, 'first', 'dvv')).resolves.toBe('package-id');
  pageMode = 'cursor';
  await expect(client.listContracts('dvv', [delegation])).rejects.toThrow('repeated');
  pageMode = 'offset';
  await expect(client.listContracts('dvv', [delegation])).rejects.toThrow('snapshot');
  pageMode = 'package';
  await expect(client.listContracts('dvv', [delegation])).rejects.toThrow('does not match the configured package IDs');
  const command = createExerciseCommand(delegation, 'disclosed', 'VenueDelegation_GrantPoolAccess', {
    configCid: 'config',
    trader: 'trader',
  });
  const disclosure = { contractId: 'disclosed', templateId: delegation.id, createdEventBlob: 'blob' };
  await expect(
    client.submit(['operator'], ['dvv'], [command], {
      commandId: 'stable-command',
      deduplicationOffset: 123,
      disclosedContracts: [disclosure],
    }),
  ).resolves.toEqual({ updateId: 'committed' });
  expect(submit).toHaveBeenCalledExactlyOnceWith('operator', {
    commands: {
      userId: 'operator',
      commandId: 'stable-command',
      actAs: ['operator'],
      readAs: ['dvv'],
      commands: [command],
      disclosedContracts: [disclosure],
      deduplicationPeriod: { DeduplicationOffset: { value: 123 } },
    },
  });
});

it('checks the participant’s authenticated user before the first command and after a token refresh', async () => {
  let now = Date.now();
  vi.spyOn(Date, 'now').mockImplementation(() => now);
  let userId = 'someone-else';
  const token = vi.fn(() => ({ access_token: createAccessToken('operator'), expires_in: 60 }));
  const authenticate = vi.fn(() => ({ user: { id: userId } }));
  const submit = vi.fn(() => ({ transaction: { updateId: 'ok' } }));
  const routes: Record<string, () => object> = {
    '/discovery': () => ({ token_endpoint: 'http://auth.test/token' }),
    '/token': token,
    '/v2/version': () => ({ version: '3.7.3' }),
    '/v2/authenticated-user': authenticate,
    '/v2/commands/submit-and-wait-for-transaction': submit,
  };
  vi.spyOn(globalThis, 'fetch').mockImplementation((input, init) => {
    const path = new URL(new Request(input, init).url).pathname;
    const respond = routes[path];
    if (!respond) throw new Error(`Unexpected Ledger request: ${path}`);
    return Promise.resolve(Response.json(respond()));
  });
  const client = createLedger('operator');
  const mismatch = 'The participant authenticated a different Ledger user';
  await Promise.all([
    expect(client.submit(['party'], [], [])).rejects.toThrow(mismatch),
    expect(client.loadSdk()).rejects.toThrow(mismatch),
  ]);
  expect(token).toHaveBeenCalledOnce();
  expect(authenticate).toHaveBeenCalledOnce();
  expect(submit).not.toHaveBeenCalled();
  userId = 'operator';
  await client.submit(['party'], [], []);
  now += 61_000;
  userId = 'different-user';
  await Promise.all([
    expect(client.submit(['party'], [], [])).rejects.toThrow(mismatch),
    expect(client.loadSdk()).rejects.toThrow(mismatch),
  ]);
  expect(token).toHaveBeenCalledTimes(2);
  expect(authenticate).toHaveBeenCalledTimes(3);
  expect(submit).toHaveBeenCalledOnce();
});

it.each([
  ['authentication', '/token'],
  ['a ledger response body', '/v2/authenticated-user'],
])('aborts stalled %s at the HTTP deadline', async (_case, stalled) => {
  const schedule = globalThis.setTimeout;
  const timeout = vi
    .spyOn(globalThis, 'setTimeout')
    .mockImplementation((callback, delay, ...args: unknown[]) =>
      schedule(callback, delay === 60_000 ? 50 : delay, ...args),
    );
  const closed = Promise.withResolvers<undefined>();
  let origin = '';
  const server = createServer((request, response) => {
    request.resume();
    response.setHeader('content-type', 'application/json');
    if (request.url === stalled) {
      response.on('close', () => {
        closed.resolve(undefined);
      });
      response.write('{');
      return;
    }
    const body =
      request.url === '/discovery'
        ? { token_endpoint: `${origin}/token` }
        : request.url === '/token'
          ? { access_token: createAccessToken('operator') }
          : { version: '3.7.3' };
    response.end(JSON.stringify(body));
  });
  await new Promise<void>((resolve) => {
    server.listen(0, '127.0.0.1', resolve);
  });
  try {
    const address = server.address();
    if (!address || typeof address === 'string') throw new Error('Missing HTTP test port');
    origin = `http://127.0.0.1:${String(address.port)}`;
    const client = createLedger('operator', origin);
    await expect(client.loadPrimaryParty()).rejects.toMatchObject({
      cause: { message: 'Participant HTTP request timed out' },
    });
    await closed.promise;
    expect(timeout.mock.calls.some(([, delay]) => delay === 60_000)).toBe(true);
  } finally {
    server.closeAllConnections();
    await new Promise<void>((resolve, reject) => {
      server.close((error) => {
        if (error) reject(error);
        else resolve();
      });
    });
  }
});
