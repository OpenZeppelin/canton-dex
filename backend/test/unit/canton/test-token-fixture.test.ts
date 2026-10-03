import { afterEach, describe, expect, it, vi } from 'vitest';
import { ServiceCredentials } from '../../../src/canton/credentials.js';
import { LedgerHttp } from '../../../src/canton/http.js';
import { Ledger } from '../../../src/canton/ledger.js';
import { byName, byPackageId, TokenRules } from '../../../src/canton/packages.js';
import { TestTokenFixture, type FixtureStore } from '../../../src/canton/test-tokens.js';
import { at } from '../../support/json.js';
import { fakeParticipant, TOKEN_ROUTE, type FakeParticipant } from '../support/participant.js';

const ISSUER = 'issuer-party';
const DVV = 'dvv-party';
const OPERATOR = 'operator-party';
const LP_RULES = 'lp-rules-cid';
const SYNCHRONIZER = 'sync';
const DISCLOSURE = 'AQID';

describe('test-token fixture preparation', () => {
  let participant: FakeParticipant | undefined;
  afterEach(async () => {
    await participant?.close();
    participant = undefined;
  });

  it('drains the independent LP registry before a failed issuer registry escapes initialization', async () => {
    const failure = new Error('issuer configuration unavailable');
    const lpSaving = Promise.withResolvers<undefined>();
    const lpSaved = Promise.withResolvers<undefined>();
    const unexpected = vi.fn((): Promise<never> => Promise.reject(new Error('Unexpected fixture store operation')));
    const saveRegistry = vi.fn((_admin: string, _rules: unknown) => {
      lpSaving.resolve(undefined);
      return lpSaved.promise;
    });
    const store: FixtureStore = {
      savedConfiguration: () => Promise.reject(failure),
      saveRegistry,
      saveConfiguration: unexpected,
      saveInstrument: unexpected,
      saveTestInstrument: unexpected,
      storePool: unexpected,
      savePoolPair: unexpected,
      delegationId: unexpected,
      saveDelegation: unexpected,
      savePairClaim: unexpected,
    };
    participant = await fakeParticipant({
      ...TOKEN_ROUTE,
      'GET /v2/users/issuer': () => ({ body: { user: { primaryParty: ISSUER } } }),
      'GET /v2/users/dvv': () => ({ body: { user: { primaryParty: DVV } } }),
      'GET /v2/users/operator': () => ({ body: { user: { primaryParty: OPERATOR } } }),
      'GET /v2/state/ledger-end': () => ({ body: { offset: 1 } }),
      'GET /v2/state/connected-synchronizers': () => ({
        body: { connectedSynchronizers: [{ synchronizerId: SYNCHRONIZER }] },
      }),
      'POST /v2/state/active-contracts': () => ({
        body: [
          {
            contractEntry: {
              JsActiveContract: {
                createdEvent: {
                  offset: 1,
                  contractId: LP_RULES,
                  templateId: byPackageId(TokenRules),
                  createArgument: { admin: DVV },
                  createdEventBlob: DISCLOSURE,
                  interfaceViews: [],
                  signatories: [DVV],
                  observers: [],
                  createdAt: '2026-10-03T00:00:00Z',
                },
              },
            },
          },
        ],
      }),
    });
    const http = new LedgerHttp(participant.url);
    const tokenUrl = new URL('/token', participant.url);
    const identity = (userId: string) =>
      Ledger.service(http, new ServiceCredentials(tokenUrl, { userId, clientId: userId, clientSecret: 'unused' }));
    const fixture = await TestTokenFixture.create(store, identity('issuer'), identity('dvv'), identity('operator'));
    const initialization = fixture.initialize();
    let finished = false;
    const observed = initialization.then(
      () => {
        finished = true;
      },
      () => {
        finished = true;
      },
    );
    try {
      const first = await Promise.race([
        lpSaving.promise.then(() => 'lp registry started'),
        observed.then(() => 'initialization finished'),
      ]);
      expect(first).toBe('lp registry started');
      await new Promise<void>((resolve) => setImmediate(resolve));
      expect(finished).toBe(false);
    } finally {
      lpSaved.resolve(undefined);
      await observed;
    }
    await expect(initialization).rejects.toBe(failure);
    expect(saveRegistry).toHaveBeenCalledTimes(1);
    expect(saveRegistry).toHaveBeenCalledWith(DVV, {
      contractId: LP_RULES,
      templateId: byPackageId(TokenRules),
      createdEventBlob: DISCLOSURE,
      synchronizerId: SYNCHRONIZER,
    });
    expect(unexpected).not.toHaveBeenCalled();
    const activeReads = participant.exchanges.filter((exchange) => exchange.path === '/v2/state/active-contracts');
    expect(activeReads).toHaveLength(1);
    expect(at(activeReads[0]?.body, 'activeAtOffset')).toBe(1);
    expect(at(activeReads[0]?.body, 'eventFormat', 'filtersByParty')).toEqual({
      [DVV]: {
        cumulative: [
          {
            identifierFilter: {
              TemplateFilter: { value: { templateId: byName(TokenRules), includeCreatedEventBlob: true } },
            },
          },
        ],
      },
    });
    expect(participant.exchanges.some((exchange) => exchange.path.startsWith('/v2/commands/'))).toBe(false);
  });
});
