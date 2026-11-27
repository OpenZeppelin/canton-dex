import { beforeEach, describe, expect, it, vi } from 'vitest';
import { faucetLedger, type Faucet } from '../../../src/canton/faucet-ledger.js';
import * as ledgerModule from '../../../src/canton/ledger.js';
import type { Contract, LedgerApi, Transaction } from '../../../src/canton/ledger.js';
import * as packageManifest from '../../../src/canton/packages.js';
import * as catalogue from '../../../src/canton/pools.js';
import type { Caller } from '../../../src/iam/authentication.js';
import { registration, walletKey } from './topology-fixture.js';

const OPERATOR = 'operator::1220';
const DVV = 'dvv::1220';
const TRADER = 'dex_acme::1220ab';
const template = (name: string) => ({ id: `faucet-package:${name}`, query: `#faucet:${name}` });
const templates = {
  faucet: template('TestTokenFaucet'),
  grant: template('TestTokenGrant'),
  receipt: template('TestTokenReceipt'),
  rules: template('TokenRules'),
};
const trader = { account: { subject: 'trader-subject' }, accessToken: 'trader-token' } as Caller;

const contract = (templateId: string, contractId: string, value: object): Contract => ({
  templateId,
  contractId,
  value: value as Contract['value'],
  createdEventBlob: `${contractId}-blob`,
});
const rules = contract(templates.rules.id, 'rules', { config: { admin: DVV } });
const venueFaucet = (changes: object = {}) =>
  contract(templates.faucet.id, 'faucet', {
    issuer: DVV,
    operator: OPERATOR,
    rulesCid: 'rules',
    instruments: [
      { instrumentId: 'BASE', decimals: '6', defaultAmount: '1000.0000000000', maxAmount: '100000.0000000000' },
      { instrumentId: 'QUOTE', decimals: '2', defaultAmount: '0.5000000000', maxAmount: '10.0000000000' },
    ],
    ...changes,
  });
const issued = (kind: 'grant' | 'receipt', contractId: string, changes: object = {}) =>
  contract(templates[kind].id, contractId, {
    issuer: DVV,
    operator: OPERATOR,
    recipient: TRADER,
    grantId: `${contractId}-id`,
    amounts: [{ instrumentId: 'BASE', amount: '250.5000000000' }],
    ...changes,
  });

/** Stubs what the operator service reads as the DVV, and its submissions. */
function venue(contracts: Contract[] = [venueFaucet(), rules]) {
  vi.spyOn(catalogue.operatorLedger, 'primaryParty').mockResolvedValue(OPERATOR);
  vi.spyOn(catalogue, 'venueDvv').mockResolvedValue(DVV);
  return vi.spyOn(catalogue.operatorLedger, 'contracts').mockResolvedValue(contracts);
}

/** Stubs the Ledger API that is opened with the trader's token. */
function traderLedger(replies: { get?: unknown; post?: unknown }) {
  const api = { get: vi.fn().mockResolvedValue(replies.get), post: vi.fn().mockResolvedValue(replies.post) };
  const forCaller = vi.spyOn(ledgerModule, 'ledgerForCaller').mockReturnValue(api as unknown as LedgerApi);
  return { ...api, forCaller };
}

async function readFaucet(recipient?: string): Promise<Faucet> {
  const faucet = await faucetLedger.read(recipient);
  if (!faucet) throw new Error('Expected the venue faucet');
  return faucet;
}

beforeEach(() => {
  vi.restoreAllMocks();
  vi.spyOn(packageManifest, 'faucetPackages').mockResolvedValue(templates);
});

describe('reading the faucet', () => {
  it('reads the pinned templates as the DVV and writes amounts without trailing zeros', async () => {
    const contracts = venue();
    expect(await faucetLedger.read()).toEqual({
      templates,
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
    expect(contracts).toHaveBeenCalledExactlyOnceWith(DVV, Object.values(templates));
  });

  it('has no faucet without a configured DAR, and then reads nothing', async () => {
    const contracts = venue();
    vi.spyOn(packageManifest, 'faucetPackages').mockResolvedValue(null);
    expect(await faucetLedger.read(TRADER)).toBeNull();
    expect(contracts).not.toHaveBeenCalled();
  });

  it('has no faucet when the service cannot act as the operator', async () => {
    const contracts = venue();
    vi.spyOn(catalogue, 'venueDvv').mockResolvedValue(null);
    expect(await faucetLedger.read(TRADER)).toBeNull();
    expect(contracts).not.toHaveBeenCalled();
  });

  it.each([
    ['the ledger holds none', [rules]],
    ['it names another operator', [venueFaucet({ operator: 'other::1220' }), rules]],
    ['another party issued it', [venueFaucet({ issuer: 'stranger::1220' }), rules]],
    ['its registry is not one of the DVV’s contracts', [venueFaucet()]],
    ['its registry is another contract', [venueFaucet({ rulesCid: 'other-rules' }), rules]],
  ])('has no faucet when %s', async (_case, contracts) => {
    venue(contracts);
    expect(await faucetLedger.read(TRADER)).toBeNull();
  });

  it('lists only the recipient’s grants and claims of this venue', async () => {
    venue([
      venueFaucet(),
      rules,
      issued('grant', 'grant-1'),
      issued('grant', 'grant-2', { recipient: 'someone::1220' }),
      issued('grant', 'grant-3', { issuer: 'stranger::1220' }),
      issued('grant', 'grant-4', { operator: 'other::1220' }),
      issued('receipt', 'receipt-1', { amounts: [{ instrumentId: 'QUOTE', amount: '10.0000000000' }] }),
      issued('receipt', 'receipt-2', { recipient: 'someone::1220' }),
    ]);
    const faucet = await readFaucet(TRADER);
    expect(faucet.grants).toEqual([
      { contractId: 'grant-1', grantId: 'grant-1-id', amounts: [{ instrumentId: 'BASE', amount: '250.5' }] },
    ]);
    expect(faucet.claims).toEqual([
      { contractId: 'receipt-1', grantId: 'receipt-1-id', amounts: [{ instrumentId: 'QUOTE', amount: '10' }] },
    ]);
    expect(await readFaucet()).toMatchObject({ grants: [], claims: [] });
  });

  it.each([
    ['instruments that are not a list', venueFaucet({ instruments: {} })],
    ['an instrument that is not an object', venueFaucet({ instruments: ['BASE'] })],
    ['an instrument without a precision', venueFaucet({ instruments: [{ instrumentId: 'BASE' }] })],
  ])('fails on a faucet with %s, rather than guess', async (_case, faucet) => {
    venue([faucet, rules]);
    await expect(faucetLedger.read()).rejects.toThrow(/contract payload/);
  });

  it('fails on a grant whose amounts it cannot read', async () => {
    venue([venueFaucet(), rules, issued('grant', 'grant-1', { amounts: [{ instrumentId: 'BASE' }] })]);
    await expect(faucetLedger.read(TRADER)).rejects.toThrow(/contract payload/);
  });
});

describe('issuing a grant', () => {
  const grant = { grantId: 'new-grant', amounts: [{ instrumentId: 'BASE', amount: '1' }] };
  const created = (templateId: string, contractId: string) => ({ CreatedEvent: { templateId, contractId } });
  const submitted = (events: object[]) =>
    vi.spyOn(catalogue.operatorLedger, 'submit').mockResolvedValue({ events } as unknown as Transaction);

  it('withdraws every unclaimed grant and issues the new one in a single operator transaction', async () => {
    venue([venueFaucet(), rules, issued('grant', 'old-1'), issued('grant', 'old-2')]);
    const submit = submitted([{ ArchivedEvent: {} }, created(templates.grant.id, 'new-grant-contract')]);
    expect(await faucetLedger.issueGrant(await readFaucet(TRADER), TRADER, grant)).toBe('new-grant-contract');
    const withdraw = (contractId: string) => ({
      ExerciseCommand: {
        templateId: templates.grant.id,
        contractId,
        choice: 'TestTokenGrant_Withdraw',
        choiceArgument: {},
      },
    });
    expect(submit).toHaveBeenCalledExactlyOnceWith(
      [OPERATOR],
      [],
      [
        withdraw('old-1'),
        withdraw('old-2'),
        {
          ExerciseCommand: {
            templateId: templates.faucet.id,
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
    ['a contract of another template', [created(templates.receipt.id, 'receipt')]],
  ])('fails when the transaction created %s', async (_case, events) => {
    venue();
    submitted(events);
    await expect(faucetLedger.issueGrant(await readFaucet(TRADER), TRADER, grant)).rejects.toThrow(/created no grant/);
  });

  it('passes a submit failure through', async () => {
    venue();
    const failure = new Error('participant unavailable');
    vi.spyOn(catalogue.operatorLedger, 'submit').mockRejectedValue(failure);
    await expect(faucetLedger.issueGrant(await readFaucet(TRADER), TRADER, grant)).rejects.toBe(failure);
  });
});

describe('claiming as the trader', () => {
  it('prepares the claim with the trader’s token, disclosing the registry, on the party’s synchronizer', async () => {
    venue();
    const { topology } = await registration(walletKey('SECP256K1'));
    const api = traderLedger({ post: { preparedTransaction: 'prepared', preparedTransactionHash: 'hash' } });
    const prepared = await faucetLedger.prepareClaim(
      trader,
      topology,
      await readFaucet(),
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
              templateId: templates.grant.id,
              contractId: 'grant-contract',
              choice: 'TestTokenGrant_Claim',
              choiceArgument: {},
            },
          },
        ],
        actAs: [topology.partyId],
        disclosedContracts: [{ templateId: templates.rules.id, contractId: 'rules', createdEventBlob: 'rules-blob' }],
        synchronizerId: topology.synchronizerId,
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
      const key = walletKey(algorithm);
      const { topology } = await registration(key);
      const api = traderLedger({ post: {} });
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
    venue();
    const { topology } = await registration(walletKey('ED25519'));
    const failure = new Error('rejected');
    traderLedger({}).post.mockRejectedValue(failure);
    await expect(faucetLedger.prepareClaim(trader, topology, await readFaucet(), 'grant', 'time')).rejects.toBe(
      failure,
    );
    await expect(faucetLedger.executeClaim(trader, topology, 'prepared', 'c2lnbmF0dXJl')).rejects.toBe(failure);
  });
});

describe('reading balances', () => {
  const holding = (id: string, amount: string, changes: object = {}) => ({
    contractEntry: {
      JsActiveContract: {
        createdEvent: {
          interfaceViews: [
            {
              viewValue: {
                account: { owner: TRADER, provider: null, id: '' },
                instrumentId: { admin: DVV, id },
                amount,
                lock: null,
                ...changes,
              },
            },
          ],
        },
      },
    },
  });

  it('totals the party’s holdings per instrument at the ledger end, locked ones apart', async () => {
    const api = traderLedger({
      get: { offset: 42 },
      post: [
        holding('BASE', '1000.0000000000'),
        holding('BASE', '0.5000000000'),
        holding('BASE', '99.0000000000', { lock: { holders: [DVV] } }),
        holding('QUOTE', '7.0000000000'),
        holding('BASE', '5.0000000000', { instrumentId: { admin: 'other::1220', id: 'BASE' } }),
        holding('QUOTE', '900.0000000000', { account: { owner: 'someone::1220', provider: null, id: '' } }),
        { contractEntry: { JsEmpty: {} } },
        {},
      ],
    });
    expect(await faucetLedger.balances(trader, TRADER)).toEqual([
      { admin: DVV, instrumentId: 'BASE', available: '1000.5', locked: '99' },
      { admin: DVV, instrumentId: 'QUOTE', available: '7', locked: '0' },
      { admin: 'other::1220', instrumentId: 'BASE', available: '5', locked: '0' },
    ]);
    expect(api.forCaller).toHaveBeenCalledExactlyOnceWith(expect.any(String), 'trader-token');
    expect(api.post).toHaveBeenCalledExactlyOnceWith('/v2/state/active-contracts', {
      query: {},
      body: {
        activeAtOffset: 42,
        eventFormat: {
          filtersByParty: {
            [TRADER]: {
              cumulative: [
                {
                  identifierFilter: {
                    InterfaceFilter: {
                      value: {
                        interfaceId: '#splice-api-token-holding-v2:Splice.Api.Token.HoldingV2:Holding',
                        includeInterfaceView: true,
                      },
                    },
                  },
                },
              ],
            },
          },
        },
      },
    });
  });

  it('answers an empty list for a party without holdings, on a ledger without an end offset', async () => {
    const api = traderLedger({ get: {}, post: [] });
    expect(await faucetLedger.balances(trader, TRADER)).toEqual([]);
    expect(api.post).toHaveBeenCalledWith(
      '/v2/state/active-contracts',
      expect.objectContaining({ body: expect.objectContaining({ activeAtOffset: 0 }) as object }),
    );
  });

  it.each([
    ['no interface view', { contractEntry: { JsActiveContract: { createdEvent: {} } } }],
    ['no amount', holding('BASE', '')],
    ['no instrument', holding('BASE', '1.0000000000', { instrumentId: null })],
  ])('fails on a holding with %s, rather than undercount', async (_case, entry) => {
    traderLedger({ get: { offset: 1 }, post: [entry] });
    await expect(faucetLedger.balances(trader, TRADER)).rejects.toThrow(/contract payload/);
  });
});
