import { beforeEach, describe, expect, it, vi } from 'vitest';
import { faucetLedger, type Faucet } from '../../../src/faucet/faucet-ledger.js';
import * as ledgerModule from '../../../src/canton/ledger.js';
import type { Contract, LedgerApi, Transaction } from '../../../src/canton/ledger.js';
import * as packageManifest from '../../../src/faucet/packages.js';
import * as catalogue from '../../../src/venue/pools.js';
import type { Caller } from '../../../src/iam/authentication.js';
import { venueSynchronizerId as synchronizerId } from '../../venue-fixture.js';
import { faucetTemplates } from '../../faucet-fixture.js';
import { createActAs, createContract, createFakeLedger } from '../../ledger-fixture.js';
import { createRegistration, createWalletKey } from '../../topology-fixture.js';

const OPERATOR = 'operator::1220';
const DVV = 'dvv::1220';
const TRADER = 'dex_acme::1220ab';
const trader = { account: { subject: 'trader-subject' }, accessToken: 'trader-token' } as Caller;

const rules = createContract(faucetTemplates.rules.id, 'rules', { config: { admin: DVV } });
const createVenueFaucet = (changes: object = {}) =>
  createContract(faucetTemplates.faucet.id, 'faucet', {
    issuer: DVV,
    operator: OPERATOR,
    rulesCid: 'rules',
    instruments: [
      { instrumentId: 'BASE', decimals: '6', defaultAmount: '1000.0000000000', maxAmount: '100000.0000000000' },
      { instrumentId: 'QUOTE', decimals: '2', defaultAmount: '0.5000000000', maxAmount: '10.0000000000' },
    ],
    ...changes,
  });
const createIssued = (kind: 'grant' | 'receipt', contractId: string, changes: object = {}) =>
  createContract(faucetTemplates[kind].id, contractId, {
    issuer: DVV,
    operator: OPERATOR,
    recipient: TRADER,
    grantId: `${contractId}-id`,
    amounts: [{ instrumentId: 'BASE', amount: '250.5000000000' }],
    ...changes,
  });

/**
 * Stubs the ledger: the operator service reads the faucet and its registry as the DVV, and a trader's
 * token reads that trader's grants and receipts at offset 7. Returns the stub of the DVV's read.
 */
function mockVenue(contracts: Contract[] = [createVenueFaucet(), rules]) {
  const isIssued = (c: Contract) =>
    c.templateId === faucetTemplates.grant.id || c.templateId === faucetTemplates.receipt.id;
  vi.spyOn(catalogue.operatorLedger, 'loadPrimaryParty').mockResolvedValue(OPERATOR);
  vi.spyOn(catalogue, 'loadVenueDvv').mockResolvedValue(DVV);
  mockTraderLedger({ get: { offset: 7 } });
  vi.spyOn(ledgerModule, 'listActiveContracts').mockResolvedValue(contracts.filter(isIssued));
  return vi.spyOn(catalogue.operatorLedger, 'listContracts').mockResolvedValue(contracts.filter((c) => !isIssued(c)));
}

/** Stubs the Ledger API that is opened with the trader's token. */
function mockTraderLedger(replies: { get?: unknown; post?: unknown }) {
  const api = { get: vi.fn().mockResolvedValue(replies.get), post: vi.fn().mockResolvedValue(replies.post) };
  const forCaller = vi.spyOn(ledgerModule, 'createLedgerForCaller').mockReturnValue(api as unknown as LedgerApi);
  return { ...api, forCaller };
}

const asTrader = { trader, party: TRADER };

/** Stubs the trader's Ledger API as that of a user who can act as the party, at ledger end 7. */
function mockPartyReader() {
  const get = vi.fn((path: string) =>
    Promise.resolve(path === '/v2/state/ledger-end' ? { offset: 7 } : { rights: [createActAs(TRADER)] }),
  );
  vi.spyOn(ledgerModule, 'createLedgerForCaller').mockReturnValue({ get } as unknown as LedgerApi);
  return get;
}

async function loadFaucet(recipient?: Parameters<typeof faucetLedger.loadFaucet>[0]): Promise<Faucet> {
  const faucet = await faucetLedger.loadFaucet(recipient);
  if (!faucet) throw new Error('Expected the venue faucet');
  return faucet;
}

beforeEach(() => {
  vi.restoreAllMocks();
  vi.spyOn(catalogue, 'loadSynchronizerId').mockResolvedValue(synchronizerId);
  vi.spyOn(packageManifest, 'loadFaucetPackages').mockResolvedValue(faucetTemplates);
});

describe('reading the faucet', () => {
  it('reads the pinned templates as the DVV and writes amounts without trailing zeros', async () => {
    const contracts = mockVenue();
    expect(await faucetLedger.loadFaucet()).toEqual({
      templates: faucetTemplates,
      operator: OPERATOR,
      contractId: 'faucet',
      rules,
      instruments: [
        { instrumentId: 'BASE', decimals: 6, defaultAmount: '1000', maxAmount: '100000' },
        { instrumentId: 'QUOTE', decimals: 2, defaultAmount: '0.5', maxAmount: '10' },
      ],
      grants: [],
      claims: [],
    });
    expect(contracts).toHaveBeenCalledExactlyOnceWith(DVV, [faucetTemplates.faucet, faucetTemplates.rules]);
    expect(ledgerModule.listActiveContracts).not.toHaveBeenCalled();
  });

  it('has no faucet without a configured DAR, and then reads nothing', async () => {
    const contracts = mockVenue();
    vi.spyOn(packageManifest, 'loadFaucetPackages').mockResolvedValue(null);
    expect(await faucetLedger.loadFaucet(asTrader)).toBeNull();
    expect(contracts).not.toHaveBeenCalled();
  });

  it('has no faucet when the service cannot act as the operator', async () => {
    const contracts = mockVenue();
    vi.spyOn(catalogue, 'loadVenueDvv').mockResolvedValue(null);
    expect(await faucetLedger.loadFaucet(asTrader)).toBeNull();
    expect(contracts).not.toHaveBeenCalled();
  });

  it.each([
    ['the ledger holds none', [rules]],
    ['it names another operator', [createVenueFaucet({ operator: 'other::1220' }), rules]],
    ['another party issued it', [createVenueFaucet({ issuer: 'stranger::1220' }), rules]],
    ['its registry is not one of the DVV’s contracts', [createVenueFaucet()]],
    ['its registry is another contract', [createVenueFaucet({ rulesCid: 'other-rules' }), rules]],
  ])('has no faucet when %s', async (_case, contracts) => {
    mockVenue(contracts);
    expect(await faucetLedger.loadFaucet(asTrader)).toBeNull();
  });

  it('reads the recipient’s grants and claims with the trader’s token, and keeps only those of this venue', async () => {
    mockVenue([
      createVenueFaucet(),
      rules,
      createIssued('grant', 'grant-1'),
      createIssued('grant', 'grant-2', { recipient: 'someone::1220' }),
      createIssued('grant', 'grant-3', { issuer: 'stranger::1220' }),
      createIssued('grant', 'grant-4', { operator: 'other::1220' }),
      createIssued('receipt', 'receipt-1', { amounts: [{ instrumentId: 'QUOTE', amount: '10.0000000000' }] }),
      createIssued('receipt', 'receipt-2', { recipient: 'someone::1220' }),
    ]);
    const faucet = await loadFaucet(asTrader);
    expect(faucet.grants).toEqual([
      { contractId: 'grant-1', grantId: 'grant-1-id', amounts: [{ instrumentId: 'BASE', amount: '250.5' }] },
    ]);
    expect(faucet.claims).toEqual([
      { contractId: 'receipt-1', grantId: 'receipt-1-id', amounts: [{ instrumentId: 'QUOTE', amount: '10' }] },
    ]);
    expect(ledgerModule.createLedgerForCaller).toHaveBeenCalledExactlyOnceWith(expect.any(String), 'trader-token');
    expect(ledgerModule.listActiveContracts).toHaveBeenCalledExactlyOnceWith(
      expect.anything(),
      TRADER,
      [faucetTemplates.grant, faucetTemplates.receipt],
      7,
    );
    expect(await loadFaucet()).toMatchObject({ grants: [], claims: [] });
  });

  it.each([
    ['instruments that are not a list', createVenueFaucet({ instruments: {} })],
    ['an instrument that is not an object', createVenueFaucet({ instruments: ['BASE'] })],
    ['an instrument without a precision', createVenueFaucet({ instruments: [{ instrumentId: 'BASE' }] })],
  ])('fails on a faucet with %s, rather than guess', async (_case, faucet) => {
    mockVenue([faucet, rules]);
    await expect(faucetLedger.loadFaucet()).rejects.toThrow(/contract payload/);
  });

  it('reads a linked recipient’s grants and claims as that party when the DEX login is its wallet’s user', async () => {
    const read = mockVenue([createVenueFaucet(), rules, createIssued('grant', 'grant-1')]);
    const get = mockPartyReader();
    const faucet = await loadFaucet({ ...asTrader, isWalletLinked: true });
    expect(faucet.grants.map(({ contractId }) => contractId)).toEqual(['grant-1']);
    expect(get).toHaveBeenCalledWith('/v2/users/{user-id}/rights', { path: { 'user-id': 'trader-subject' } });
    expect(ledgerModule.listActiveContracts).toHaveBeenCalledExactlyOnceWith(
      expect.anything(),
      TRADER,
      [faucetTemplates.grant, faucetTemplates.receipt],
      7,
    );
    expect(read).toHaveBeenCalledExactlyOnceWith(DVV, [faucetTemplates.faucet, faucetTemplates.rules]);
  });

  it('falls back to the operator’s grants and receipts for a linked recipient it cannot read as', async () => {
    const read = mockVenue([createVenueFaucet(), rules, createIssued('grant', 'grant-1')]);
    read.mockResolvedValueOnce([createVenueFaucet(), rules]);
    read.mockResolvedValueOnce([
      createIssued('grant', 'grant-1'),
      createIssued('grant', 'other', { recipient: 'x::1' }),
    ]);
    const faucet = await loadFaucet({ ...asTrader, isWalletLinked: true });
    expect(faucet.grants.map(({ contractId }) => contractId)).toEqual(['grant-1']);
    expect(read).toHaveBeenLastCalledWith(OPERATOR, [faucetTemplates.grant, faucetTemplates.receipt]);
    expect(ledgerModule.listActiveContracts).not.toHaveBeenCalled();
  });

  it('fails on a grant whose amounts it cannot read', async () => {
    mockVenue([createVenueFaucet(), rules, createIssued('grant', 'grant-1', { amounts: [{ instrumentId: 'BASE' }] })]);
    await expect(faucetLedger.loadFaucet(asTrader)).rejects.toThrow(/contract payload/);
  });
});

describe('issuing a grant', () => {
  const grant = { grantId: 'new-grant', amounts: [{ instrumentId: 'BASE', amount: '1' }] };
  const createCreatedEvent = (templateId: string, contractId: string) => ({ CreatedEvent: { templateId, contractId } });
  const mockSubmitted = (events: object[]) =>
    vi.spyOn(catalogue.operatorLedger, 'submit').mockResolvedValue({ events } as unknown as Transaction);

  it('withdraws every unclaimed grant and issues the new one in a single operator transaction', async () => {
    mockVenue([createVenueFaucet(), rules, createIssued('grant', 'old-1'), createIssued('grant', 'old-2')]);
    const submit = mockSubmitted([
      { ArchivedEvent: {} },
      createCreatedEvent(faucetTemplates.grant.id, 'new-grant-contract'),
    ]);
    expect(await faucetLedger.issueGrant(await loadFaucet(asTrader), TRADER, grant)).toBe('new-grant-contract');
    const createWithdrawal = (contractId: string) => ({
      ExerciseCommand: {
        templateId: faucetTemplates.grant.id,
        contractId,
        choice: 'TestTokenGrant_Withdraw',
        choiceArgument: {},
      },
    });
    expect(submit).toHaveBeenCalledExactlyOnceWith(
      [OPERATOR],
      [],
      [
        createWithdrawal('old-1'),
        createWithdrawal('old-2'),
        {
          ExerciseCommand: {
            templateId: faucetTemplates.faucet.id,
            contractId: 'faucet',
            choice: 'TestTokenFaucet_IssueGrant',
            choiceArgument: { recipient: TRADER, grantId: 'new-grant', requestedAmounts: grant.amounts },
          },
        },
      ],
    );
  });

  it.each([
    ['nothing', []],
    ['a contract of another template', [createCreatedEvent(faucetTemplates.receipt.id, 'receipt')]],
  ])('fails when the transaction created %s', async (_case, events) => {
    mockVenue();
    mockSubmitted(events);
    await expect(faucetLedger.issueGrant(await loadFaucet(asTrader), TRADER, grant)).rejects.toThrow(
      /created no grant/,
    );
  });

  it('passes a submit failure through', async () => {
    mockVenue();
    const failure = new Error('participant unavailable');
    vi.spyOn(catalogue.operatorLedger, 'submit').mockRejectedValue(failure);
    await expect(faucetLedger.issueGrant(await loadFaucet(asTrader), TRADER, grant)).rejects.toBe(failure);
  });
});

describe('claiming as the trader', () => {
  it('prepares the claim with the trader’s token, disclosing the registry, on the party’s synchronizer', async () => {
    mockVenue();
    const { topology } = await createRegistration(createWalletKey('SECP256K1'));
    const api = mockTraderLedger({ post: { preparedTransaction: 'prepared', preparedTransactionHash: 'hash' } });
    const prepared = await faucetLedger.prepareClaim(
      trader,
      topology,
      await loadFaucet(),
      'grant-contract',
      '2026-11-27T10:00:45.000Z',
    );
    expect(prepared).toEqual({ preparedTransaction: 'prepared', hash: 'hash' });
    expect(api.forCaller).toHaveBeenCalledExactlyOnceWith(expect.any(String), 'trader-token');
    expect(api.post).toHaveBeenCalledExactlyOnceWith('/v2/interactive-submission/prepare', {
      body: {
        commandId: expect.stringMatching(/^[0-9a-f-]{36}$/) as string,
        commands: [
          {
            ExerciseCommand: {
              templateId: faucetTemplates.grant.id,
              contractId: 'grant-contract',
              choice: 'TestTokenGrant_Claim',
              choiceArgument: {},
            },
          },
        ],
        actAs: [topology.partyId],
        disclosedContracts: [
          { templateId: faucetTemplates.rules.id, contractId: 'rules', createdEventBlob: 'rules-blob' },
        ],
        synchronizerId,
        packageIdSelectionPreference: [],
        hashingSchemeVersion: 'HASHING_SCHEME_VERSION_V3',
        maxRecordTime: '2026-11-27T10:00:45.000Z',
      },
    });
  });

  it.each([
    ['ED25519', 'SIGNATURE_FORMAT_CONCAT', 'SIGNING_ALGORITHM_SPEC_ED25519'],
    ['SECP256K1', 'SIGNATURE_FORMAT_DER', 'SIGNING_ALGORITHM_SPEC_EC_DSA_SHA_256'],
  ] as const)(
    'executes with the %s signature as %s, signed by the party’s registered key',
    async (algorithm, format, spec) => {
      const key = createWalletKey(algorithm);
      const { topology } = await createRegistration(key);
      const api = mockTraderLedger({ post: {} });
      await faucetLedger.executeClaim(trader, topology, 'prepared', 'c2lnbmF0dXJl');
      expect(api.forCaller).toHaveBeenCalledExactlyOnceWith(expect.any(String), 'trader-token');
      expect(api.post).toHaveBeenCalledExactlyOnceWith('/v2/interactive-submission/executeAndWait', {
        body: {
          preparedTransaction: 'prepared',
          partySignatures: {
            signatures: [
              {
                party: topology.partyId,
                signatures: [
                  { format, signature: 'c2lnbmF0dXJl', signedBy: key.fingerprint, signingAlgorithmSpec: spec },
                ],
              },
            ],
          },
          deduplicationPeriod: { Empty: {} },
          submissionId: expect.stringMatching(/^[0-9a-f-]{36}$/) as string,
          hashingSchemeVersion: 'HASHING_SCHEME_VERSION_V3',
        },
      });
    },
  );

  it('passes a Canton rejection of either step through', async () => {
    mockVenue();
    const { topology } = await createRegistration(createWalletKey('ED25519'));
    const failure = new Error('rejected');
    mockTraderLedger({}).post.mockRejectedValue(failure);
    await expect(faucetLedger.prepareClaim(trader, topology, await loadFaucet(), 'grant', 'time')).rejects.toBe(
      failure,
    );
    await expect(faucetLedger.executeClaim(trader, topology, 'prepared', 'c2lnbmF0dXJl')).rejects.toBe(failure);
  });
});

describe('reading balances', () => {
  const createView = (id: string, amount: string, changes: object = {}) => ({
    account: { owner: TRADER, provider: null, id: '' },
    instrumentId: { admin: DVV, id },
    amount,
    lock: null,
    meta: { values: {} },
    ...changes,
  });
  /** A holding its registry admin and owner signed, as the registry creates them, unless `signatories` says otherwise. */
  const createHolding = (id: string, amount: string, changes: object = {}, signatories?: string[]) => {
    const view = createView(id, amount, changes);
    const createdEvent = {
      contractId: `holding-${id}-${amount}`,
      createdAt: '2026-01-01T00:00:00Z',
      signatories: signatories ?? [view.instrumentId.admin, view.account.owner],
      interfaceViews: [{ viewStatus: { code: 0 }, viewValue: view }],
    };
    return { contractEntry: { JsActiveContract: { createdEvent } } };
  };
  /**
   * Stubs the Ledger API that is opened with the trader's token: ledger end 7, the trader's user rights, and the
   * party's holdings in these pages.
   */
  function mockTraderHoldings(pages: object[][], rights: object[] = []) {
    const { api, transport } = createFakeLedger({
      'GET /v2/state/ledger-end': { offset: 7 },
      'GET /v2/users/{user-id}/rights': { rights },
      'POST /v2/state/active-contracts-page': ({ body }: { body: { pageToken?: string } }) => {
        const index = Number(body.pageToken ?? 0);
        const nextPageToken = index + 1 < pages.length ? { nextPageToken: String(index + 1) } : {};
        return { activeAtOffset: 7, activeContracts: pages[index] ?? [], ...nextPageToken };
      },
    });
    const forCaller = vi.spyOn(ledgerModule, 'createLedgerForCaller').mockReturnValue(api);
    const readPages = () => transport.post.mock.calls.filter(([path]) => path === '/v2/state/active-contracts-page');
    return { forCaller, readPages };
  }

  it('totals the party’s holdings per instrument, with unexpired locks apart', async () => {
    const ledger = mockTraderHoldings([
      [
        createHolding('BASE', '1000.0000000000'),
        createHolding('BASE', '0.5000000000'),
        createHolding('BASE', '99.0000000000', { lock: { holders: [DVV] } }),
        createHolding('BASE', '20.0000000000', { lock: { holders: [DVV], expiresAt: '2999-01-01T00:00:00Z' } }),
        createHolding('QUOTE', '7.0000000000'),
      ],
      [
        createHolding('QUOTE', '3.0000000000', { lock: { holders: [DVV], expiresAt: '2026-01-02T00:00:00Z' } }),
        createHolding('BASE', '5.0000000000', { instrumentId: { admin: 'other::1220', id: 'BASE' } }),
        createHolding('QUOTE', '900.0000000000', { account: { owner: 'someone::1220', provider: null, id: '' } }),
        // A contract someone other than the registry created: its view names the DVV, its signatures do not.
        createHolding('BASE', '77.0000000000', {}, [TRADER]),
      ],
    ]);
    expect(await faucetLedger.listBalances(trader, TRADER)).toEqual([
      { admin: DVV, instrumentId: 'BASE', available: '1000.5', locked: '119', largestUnlocked: '1000' },
      { admin: DVV, instrumentId: 'QUOTE', available: '10', locked: '0', largestUnlocked: '7' },
      { admin: 'other::1220', instrumentId: 'BASE', available: '5', locked: '0', largestUnlocked: '5' },
    ]);
    expect(ledger.forCaller).toHaveBeenCalledExactlyOnceWith(expect.any(String), 'trader-token');
    expect(ledger.readPages()).toMatchObject([
      [expect.any(String), { body: { activeAtOffset: 7 } }],
      [expect.any(String), { body: { activeAtOffset: 7, pageToken: '1' } }],
    ]);
  });

  it('limits a request to a single unlocked holding in the basic account', async () => {
    mockTraderHoldings([
      [
        createHolding('BASE', '10'),
        createHolding('BASE', '10.0000000001'),
        createHolding('BASE', '25', { lock: { holders: [DVV] } }),
        createHolding('BASE', '50', { account: { owner: TRADER, provider: null, id: 'savings' } }),
        createHolding('BASE', '75', { account: { owner: TRADER, provider: DVV, id: '' } }),
      ],
    ]);
    expect(await faucetLedger.listBalances(trader, TRADER)).toEqual([
      { admin: DVV, instrumentId: 'BASE', available: '145.0000000001', locked: '25', largestUnlocked: '10.0000000001' },
    ]);
  });

  it('totals more holdings than the participant answers in one list', async () => {
    const many = Array.from({ length: 250 }, (_, index) => createHolding('BASE', `${String(index + 1)}.0000000000`));
    mockTraderHoldings([many.slice(0, 200), many.slice(200)]);
    expect(await faucetLedger.listBalances(trader, TRADER)).toEqual([
      { admin: DVV, instrumentId: 'BASE', available: '31375', locked: '0', largestUnlocked: '250' },
    ]);
  });

  it('answers an empty list for a party without holdings', async () => {
    mockTraderHoldings([[]]);
    expect(await faucetLedger.listBalances(trader, TRADER)).toEqual([]);
  });

  it('totals a wallet-linked party’s holdings from the registry holdings the DVV signs', async () => {
    const createRegistryHolding = (id: string, amount: string, changes: object = {}) => {
      const view = createView(id, amount, changes);
      return createContract(faucetTemplates.holding.id, `holding-${id}-${amount}`, { holding: view }, [
        view.instrumentId.admin,
        view.account.owner,
      ]);
    };
    const read = mockVenue();
    const ledger = mockTraderHoldings([[createHolding('BASE', '4.0000000000')]]);
    read.mockResolvedValue([
      createRegistryHolding('BASE', '1000.0000000000'),
      createRegistryHolding('BASE', '20.0000000000', { lock: { holders: [DVV], expiresAt: '2999-01-01T00:00:00Z' } }),
      createRegistryHolding('QUOTE', '3.0000000000', {
        lock: { holders: [DVV], expiresAfter: { microseconds: '1000000' } },
      }),
      createRegistryHolding('QUOTE', '900.0000000000', { account: { owner: 'someone::1220', provider: null, id: '' } }),
    ]);
    expect(await faucetLedger.listLinkedBalances(trader, TRADER)).toEqual([
      { admin: DVV, instrumentId: 'BASE', available: '1000', locked: '20', largestUnlocked: '1000' },
      { admin: DVV, instrumentId: 'QUOTE', available: '3', locked: '0', largestUnlocked: '3' },
    ]);
    expect(read).toHaveBeenCalledExactlyOnceWith(DVV, [faucetTemplates.holding]);
    expect(ledger.readPages()).toEqual([]);
  });

  it('reads a linked party’s holdings as that party, page by page, when the DEX login is its wallet’s user', async () => {
    const read = mockVenue();
    const ledger = mockTraderHoldings(
      [[createHolding('BASE', '4.0000000000')], [createHolding('QUOTE', '2.0000000000')]],
      [createActAs(TRADER)],
    );
    expect(await faucetLedger.listLinkedBalances(trader, TRADER)).toEqual([
      { admin: DVV, instrumentId: 'BASE', available: '4', locked: '0', largestUnlocked: '4' },
      { admin: DVV, instrumentId: 'QUOTE', available: '2', locked: '0', largestUnlocked: '2' },
    ]);
    expect(ledger.readPages()).toHaveLength(2);
    expect(read).not.toHaveBeenCalled();
  });

  it.each([
    ['a configured faucet DAR', () => vi.spyOn(packageManifest, 'loadFaucetPackages').mockResolvedValue(null)],
    ['a DVV it can read as', () => vi.spyOn(catalogue, 'loadVenueDvv').mockResolvedValue(null)],
  ])('cannot read a wallet-linked party’s holdings without %s', async (_case, remove) => {
    const read = mockVenue();
    remove();
    expect(await faucetLedger.listLinkedBalances(trader, TRADER)).toBeNull();
    expect(read).not.toHaveBeenCalled();
  });
});
