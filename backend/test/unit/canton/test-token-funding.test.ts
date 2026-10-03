import { afterEach, describe, expect, it, vi } from 'vitest';
import { ServiceCredentials } from '../../../src/canton/credentials.js';
import { LedgerHttp } from '../../../src/canton/http.js';
import { Ledger } from '../../../src/canton/ledger.js';
import {
  AllocationInterface,
  byName,
  byPackageId,
  DEX_PACKAGE_ID,
  HoldingInterface,
  KycAttestation,
  Pool,
  PoolAccess,
  PoolConfig,
  PoolState,
  TestTokenFaucet,
  TestTokenGrant,
  TestTokenReceipt,
  TOKEN_PACKAGE_ID,
  TokenRules,
  type DamlName,
} from '../../../src/canton/packages.js';
import { TestTokenFixture, type FixtureStore } from '../../../src/canton/test-tokens.js';
import { nameUuid } from '../../../src/platform/uuid.js';
import { at, findValues, text } from '../../support/json.js';
import {
  cantonError,
  fakeParticipant,
  TOKEN_ROUTE,
  type Answer,
  type Exchange,
  type FakeParticipant,
} from '../support/participant.js';

const ISSUER = 'issuer-party';
const DVV = 'dvv-party';
const OPERATOR = 'operator-party';
const RULES = 'issuer-rules';
const LP_RULES = 'lp-rules';
const POOL = 'btc-pool';
const ACCESS = 'issuer-access';
const ATTESTATION = 'issuer-kyc';
const SYNCHRONIZER = 'sync';
const DISCLOSURE = 'AQID';
const NOW = '2026-10-03T00:00:00Z';
const HOLDING_BOUNDARY = 'Reached holding selection';
const SETTLEMENT_BOUNDARY = 'Reached liquidity settlement';
const FUNDING_ACCOUNT = { owner: ISSUER, provider: null, id: '' };
const SIDES = ['base', 'quote'] as const;
type Side = (typeof SIDES)[number];
type ClaimState = 'grant' | 'receipt' | 'mismatchedReceipt' | 'mismatchedGrant';

function commandId(action: string, key: string): string {
  return nameUuid(`canton-dex:${DEX_PACKAGE_ID}:${action}:${key}`);
}

function grantId(side: Side): string {
  return `pool:${POOL}:${side}`;
}

function funding(side: Side) {
  return {
    issuer: ISSUER,
    operator: OPERATOR,
    grantId: grantId(side),
    rulesCid: RULES,
    recipient: ISSUER,
    account: FUNDING_ACCOUNT,
    amounts: [{ instrumentId: side === 'base' ? 'BTC' : 'USDC', amount: side === 'base' ? '5' : '300000' }],
  };
}

function event(template: DamlName, contractId: string, createArgument: unknown) {
  return {
    offset: 1,
    contractId,
    templateId: byPackageId(template),
    createArgument,
    createdEventBlob: DISCLOSURE,
    interfaceViews: [],
    signatories: [ISSUER],
    observers: [],
    createdAt: NOW,
  };
}

function active(events: readonly unknown[]): Answer {
  return { body: events.map((createdEvent) => ({ contractEntry: { JsActiveContract: { createdEvent } } })) };
}

function transaction(exchange: Exchange, createdEvent: unknown): Answer {
  return {
    body: {
      transaction: {
        updateId: 'funding-update',
        commandId: text(exchange.body, 'commands', 'commandId'),
        offset: 2,
        synchronizerId: SYNCHRONIZER,
        recordTime: NOW,
        effectiveAt: NOW,
        events: [{ CreatedEvent: createdEvent }],
      },
    },
  };
}

function token(admin: string, id: string, rules: string, decimals: string) {
  return { instrument: { admin, id }, allocationFactory: rules, settlementFactory: rules, decimals };
}

function allocations(): unknown[] {
  const requestId = commandId('initial-liquidity', POOL);
  const deadline = new Date(Date.now() + 60_000).toISOString();
  return [...SIDES, 'lp' as const].map((side) => ({
    ...event(TestTokenGrant, `${side}-allocation`, {}),
    interfaceViews: [
      {
        interfaceId: byPackageId(AllocationInterface),
        viewStatus: { code: 0 },
        viewValue: {
          settlement: { id: `deposit:${requestId}:${side}` },
          allocation: {
            admin: side === 'lp' ? DVV : ISSUER,
            settlementDeadline: deadline,
            nextIterationFunding: side === 'lp' ? {} : { [side === 'base' ? 'BTC' : 'USDC']: '1' },
          },
        },
      },
    ],
  }));
}

interface Options {
  readonly claims?: Partial<Record<Side, ClaimState>>;
  readonly existingAllocations?: boolean;
  readonly missingAccess?: boolean;
  readonly submittedReceipt?: 'wrongGrantId' | 'wrongAmounts';
  readonly beforeSubmit?: (exchange: Exchange, branch: Side | 'access') => Promise<Answer | undefined>;
}

const participants: FakeParticipant[] = [];
afterEach(async () => {
  await Promise.all(participants.splice(0).map((participant) => participant.close()));
});

/** Reuse the registry and empty BTC pool, exercising funding through the real public HTTP adapter. */
async function fixture(options: Options = {}) {
  const noop = () => Promise.resolve();
  const store: FixtureStore = {
    savedConfiguration: () =>
      Promise.resolve({
        issuerPartyId: ISSUER,
        rulesId: RULES,
        packageId: TOKEN_PACKAGE_ID,
        faucetFactoryId: 'faucet',
      }),
    saveConfiguration: noop,
    saveRegistry: noop,
    saveInstrument: noop,
    saveTestInstrument: noop,
    storePool: noop,
    savePoolPair: noop,
    delegationId: () => Promise.resolve('delegation'),
    saveDelegation: noop,
    savePairClaim: noop,
  };
  const participant = await fakeParticipant({
    ...TOKEN_ROUTE,
    'GET /v2/users/issuer': () => ({ body: { user: { primaryParty: ISSUER } } }),
    'GET /v2/users/dvv': () => ({ body: { user: { primaryParty: DVV } } }),
    'GET /v2/users/operator': () => ({ body: { user: { primaryParty: OPERATOR } } }),
    'GET /v2/state/ledger-end': () => ({ body: { offset: 1 } }),
    'GET /v2/state/connected-synchronizers': () => ({
      body: { connectedSynchronizers: [{ synchronizerId: SYNCHRONIZER }] },
    }),
    'POST /v2/state/active-contracts': (exchange) => {
      const template = findValues(exchange.body, 'templateId')[0];
      const interfaceId = findValues(exchange.body, 'interfaceId')[0];
      if (interfaceId === byName(HoldingInterface)) return cantonError(400, 3, HOLDING_BOUNDARY);
      if (interfaceId === byName(AllocationInterface)) return active(options.existingAllocations ? allocations() : []);
      if (template === byName(TokenRules)) {
        const issuer = at(exchange.body, 'eventFormat', 'filtersByParty', ISSUER) !== undefined;
        return active([event(TokenRules, issuer ? RULES : LP_RULES, { admin: issuer ? ISSUER : DVV })]);
      }
      if (template === byName(TestTokenFaucet)) {
        return active([
          event(TestTokenFaucet, 'faucet', {
            issuer: ISSUER,
            operator: OPERATOR,
            rulesCid: RULES,
            amounts: [
              { instrumentId: 'USDC', amount: '10000' },
              { instrumentId: 'BTC', amount: '0.1' },
              { instrumentId: 'ETH', amount: '2' },
            ],
          }),
        ]);
      }
      if (template === byName(Pool)) {
        return active([
          event(Pool, POOL, {
            dvv: DVV,
            venueOperator: OPERATOR,
            baseToken: token(ISSUER, 'BTC', RULES, '8'),
            quoteToken: token(ISSUER, 'USDC', RULES, '6'),
            lpToken: token(DVV, `lp:${commandId('fixture-pool', 'BTC/USDC')}`, LP_RULES, '10'),
            baseAccount: { owner: DVV, provider: null, id: 'base' },
            quoteAccount: { owner: DVV, provider: null, id: 'quote' },
          }),
        ]);
      }
      if (template === byName(PoolConfig)) {
        return active([
          event(PoolConfig, 'config', {
            poolCid: POOL,
            dvv: DVV,
            venueOperator: OPERATOR,
            feeBps: '30',
            initialRatio: '60000',
          }),
        ]);
      }
      if (template === byName(PoolState)) {
        return active([
          event(PoolState, 'state', {
            poolCid: POOL,
            dvv: DVV,
            venueOperator: OPERATOR,
            baseReserve: '0',
            quoteReserve: '0',
            lpTokenSupply: '0',
            baseHoldingCids: [],
            quoteHoldingCids: [],
          }),
        ]);
      }
      if (template === byName(KycAttestation)) {
        return active([event(KycAttestation, ATTESTATION, { venueOperator: OPERATOR, trader: ISSUER, pools: [POOL] })]);
      }
      if (template === byName(PoolAccess)) {
        return active(
          options.missingAccess
            ? []
            : [
                event(PoolAccess, ACCESS, {
                  venueOperator: OPERATOR,
                  trader: ISSUER,
                  poolCid: POOL,
                  attestationCid: ATTESTATION,
                }),
              ],
        );
      }
      if (template === byName(TestTokenReceipt) || template === byName(TestTokenGrant)) {
        return active(
          SIDES.flatMap((side) => {
            const state = options.claims?.[side];
            if (template === byName(TestTokenReceipt) && (state === 'receipt' || state === 'mismatchedReceipt')) {
              return [
                event(TestTokenReceipt, `${side}-receipt`, {
                  ...funding(side),
                  recipient: state === 'mismatchedReceipt' ? 'other-party' : ISSUER,
                }),
              ];
            }
            if (template === byName(TestTokenGrant) && (state === 'grant' || state === 'mismatchedGrant')) {
              return [
                event(TestTokenGrant, `${side}-grant`, {
                  ...funding(side),
                  rulesCid: state === 'mismatchedGrant' ? 'other-rules' : RULES,
                }),
              ];
            }
            return [];
          }),
        );
      }
      return cantonError(400, 3, `Unexpected ACS template ${String(template)}`);
    },
    'POST /v2/commands/submit-and-wait-for-transaction': async (exchange) => {
      if (findValues(exchange.body, 'choice').includes('VenueDelegation_AddLiquidity')) {
        return cantonError(400, 3, SETTLEMENT_BOUNDARY);
      }
      const access = at(exchange.body, 'commands', 'commands', 0, 'CreateCommand', 'templateId') === byName(PoolAccess);
      const branch = access
        ? 'access'
        : SIDES.find((side) => text(exchange.body, 'commands', 'commandId') === commandId('claim', grantId(side)));
      if (branch === undefined) return cantonError(400, 3, 'Unexpected fixture command');
      const intercepted = await options.beforeSubmit?.(exchange, branch);
      if (intercepted !== undefined) return intercepted;
      if (branch === 'access') {
        return transaction(
          exchange,
          event(PoolAccess, ACCESS, {
            venueOperator: OPERATOR,
            trader: ISSUER,
            poolCid: POOL,
            attestationCid: ATTESTATION,
          }),
        );
      }
      const payload = funding(branch);
      return transaction(
        exchange,
        event(TestTokenReceipt, `${branch}-receipt`, {
          ...payload,
          grantId: options.submittedReceipt === 'wrongGrantId' ? 'unrelated-grant' : payload.grantId,
          amounts: options.submittedReceipt === 'wrongAmounts' ? [] : payload.amounts,
        }),
      );
    },
  });
  participants.push(participant);
  const http = new LedgerHttp(participant.url);
  const identity = (userId: string) =>
    Ledger.service(
      http,
      new ServiceCredentials(new URL('/token', participant.url), { userId, clientId: userId, clientSecret: 'unused' }),
    );
  return {
    participant,
    initialize: () =>
      TestTokenFixture.create(store, identity('issuer'), identity('dvv'), identity('operator')).then((value) =>
        value.initialize(),
      ),
  };
}

function submissions(participant: FakeParticipant): Exchange[] {
  return participant.exchanges.filter((exchange) => exchange.path === '/v2/commands/submit-and-wait-for-transaction');
}

function reads(participant: FakeParticipant, name: DamlName): Exchange[] {
  return participant.exchanges.filter(
    (exchange) =>
      exchange.path === '/v2/state/active-contracts' &&
      [...findValues(exchange.body, 'templateId'), ...findValues(exchange.body, 'interfaceId')].includes(byName(name)),
  );
}

describe('test-token pool funding', () => {
  it('creates and claims each fresh grant atomically with the existing deterministic claim id and issuer authority', async () => {
    const { participant, initialize } = await fixture();
    await expect(initialize()).rejects.toThrow(HOLDING_BOUNDARY);
    const submitted = submissions(participant);
    expect(submitted).toHaveLength(2);
    for (const side of SIDES) {
      const request = submitted.find(
        (exchange) => at(exchange.body, 'commands', 'commandId') === commandId('claim', grantId(side)),
      );
      expect(at(request?.body, 'commands', 'commands')).toEqual([
        {
          CreateAndExerciseCommand: {
            templateId: byName(TestTokenGrant),
            createArguments: funding(side),
            choice: 'TestTokenGrant_Claim',
            choiceArgument: {},
          },
        },
      ]);
      expect(at(request?.body, 'commands', 'actAs')).toEqual([ISSUER]);
      expect(at(request?.body, 'commands', 'readAs')).toEqual([]);
      expect(at(request?.body, 'commands', 'disclosedContracts')).toEqual([
        {
          contractId: RULES,
          templateId: byPackageId(TokenRules),
          createdEventBlob: DISCLOSURE,
          synchronizerId: SYNCHRONIZER,
        },
      ]);
    }
    expect(reads(participant, HoldingInterface)).toHaveLength(1);
    const firstHoldingRead = participant.exchanges.findIndex(
      (exchange) => exchange === reads(participant, HoldingInterface)[0],
    );
    expect(submitted.every((exchange) => participant.exchanges.indexOf(exchange) < firstHoldingRead)).toBe(true);
  });

  it('claims persisted grants by contract id without creating replacements', async () => {
    const { participant, initialize } = await fixture({ claims: { base: 'grant', quote: 'grant' } });
    await expect(initialize()).rejects.toThrow(HOLDING_BOUNDARY);
    expect(submissions(participant)).toHaveLength(2);
    for (const side of SIDES) {
      const request = submissions(participant).find(
        (exchange) => at(exchange.body, 'commands', 'commandId') === commandId('claim', grantId(side)),
      );
      expect(at(request?.body, 'commands', 'commands')).toEqual([
        {
          ExerciseCommand: {
            templateId: byName(TestTokenGrant),
            contractId: `${side}-grant`,
            choice: 'TestTokenGrant_Claim',
            choiceArgument: {},
          },
        },
      ]);
    }
  });

  it('reuses matching receipts before reading grants and never mints again', async () => {
    const { participant, initialize } = await fixture({ claims: { base: 'receipt', quote: 'receipt' } });
    await expect(initialize()).rejects.toThrow(HOLDING_BOUNDARY);
    expect(reads(participant, TestTokenReceipt)).toHaveLength(2);
    expect(reads(participant, TestTokenGrant)).toHaveLength(0);
    expect(submissions(participant)).toHaveLength(0);
  });

  it.each([
    ['mismatchedReceipt', 'Pool funding receipt differs'],
    ['mismatchedGrant', 'Pool funding grant differs'],
  ] as const)('refuses a %s before submitting or selecting holdings', async (state, failure) => {
    const { participant, initialize } = await fixture({ claims: { base: state, quote: 'receipt' } });
    await expect(initialize()).rejects.toThrow(failure);
    expect(submissions(participant)).toHaveLength(0);
    expect(reads(participant, HoldingInterface)).toHaveLength(0);
  });

  it.each(['wrongGrantId', 'wrongAmounts'] as const)(
    'checks a freshly returned receipt with %s before selecting holdings',
    async (submittedReceipt) => {
      const { participant, initialize } = await fixture({ submittedReceipt });
      await expect(initialize()).rejects.toThrow('Pool funding receipt differs');
      expect(submissions(participant)).toHaveLength(2);
      expect(reads(participant, HoldingInterface)).toHaveLength(0);
    },
  );

  it('resumes three existing allocations without claims, minting, or another deposit', async () => {
    const { participant, initialize } = await fixture({ existingAllocations: true });
    await expect(initialize()).rejects.toThrow(SETTLEMENT_BOUNDARY);
    expect(reads(participant, TestTokenReceipt)).toHaveLength(0);
    expect(reads(participant, TestTokenGrant)).toHaveLength(0);
    expect(reads(participant, HoldingInterface)).toHaveLength(0);
    const submitted = submissions(participant);
    expect(submitted).toHaveLength(1);
    expect(at(submitted[0]?.body, 'commands', 'actAs')).toEqual([OPERATOR]);
    expect(at(submitted[0]?.body, 'commands', 'readAs')).toEqual([DVV]);
    expect(at(submitted[0]?.body, 'commands', 'commandId')).toBe(
      commandId('settle-initial-liquidity', commandId('initial-liquidity', POOL)),
    );
    expect(
      at(
        submitted[0]?.body,
        'commands',
        'commands',
        0,
        'ExerciseCommand',
        'choiceArgument',
        'requests',
        0,
        'request',
        'request',
      ),
    ).toMatchObject({
      poolCid: POOL,
      trader: ISSUER,
      baseAllocation: 'base-allocation',
      quoteAllocation: 'quote-allocation',
      lpAllocation: 'lp-allocation',
    });
  });

  it('drains pending access and sibling funding after a claim fails, before cleanup and without selecting holdings', async () => {
    const accessStarted = Promise.withResolvers<undefined>();
    const quoteStarted = Promise.withResolvers<undefined>();
    const baseFailed = Promise.withResolvers<undefined>();
    const releaseAccess = Promise.withResolvers<undefined>();
    const releaseQuote = Promise.withResolvers<undefined>();
    const completed = vi.fn();
    const { participant, initialize } = await fixture({
      missingAccess: true,
      beforeSubmit: async (_exchange, branch) => {
        if (branch === 'base') {
          baseFailed.resolve(undefined);
          return cantonError(400, 3, 'Base funding refused');
        }
        if (branch === 'quote') {
          quoteStarted.resolve(undefined);
          await releaseQuote.promise;
        } else {
          accessStarted.resolve(undefined);
          await releaseAccess.promise;
        }
        completed(branch);
        return undefined;
      },
    });
    let closed = false;
    const initialization = initialize().finally(() => {
      closed = true;
    });
    const observed = initialization.catch(() => undefined);
    try {
      await Promise.all([accessStarted.promise, quoteStarted.promise, baseFailed.promise]);
      await new Promise<void>((resolve) => setImmediate(resolve));
      expect(closed).toBe(false);
      expect(reads(participant, HoldingInterface)).toHaveLength(0);
      releaseQuote.resolve(undefined);
      await vi.waitFor(() => {
        expect(completed).toHaveBeenCalledWith('quote');
      });
      expect(closed).toBe(false);
      expect(completed).not.toHaveBeenCalledWith('access');
    } finally {
      releaseQuote.resolve(undefined);
      releaseAccess.resolve(undefined);
      await observed;
    }
    await expect(initialization).rejects.toThrow('Base funding refused');
    expect(closed).toBe(true);
    expect(completed).toHaveBeenCalledWith('access');
    expect(submissions(participant)).toHaveLength(3);
    expect(reads(participant, HoldingInterface)).toHaveLength(0);
    expect(findValues(submissions(participant), 'choice')).not.toContain('PoolAccess_RequestLiquidityDeposit');
  });
});
