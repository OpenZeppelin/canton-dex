import { beforeEach, describe, expect, it, vi } from 'vitest';
import { ServiceCredentials } from '../../../src/canton/credentials.js';
import { LedgerHttp, LedgerRejected } from '../../../src/canton/http.js';
import { InteractiveTransactions } from '../../../src/canton/interactive.js';
import { Ledger } from '../../../src/canton/ledger.js';
import { AllocationInterface, byPackageId, SwapReceipt } from '../../../src/canton/packages.js';
import { CantonPools } from '../../../src/canton/pools.js';
import { CantonRequestLedger } from '../../../src/canton/request-ledger.js';
import { CantonTokenRegistry } from '../../../src/canton/token-registry.js';
import type { WalletObservation } from '../../../src/operations/wallet-model.js';
import { LedgerUnavailable } from '../../../src/platform/errors.js';
import { at } from '../../support/json.js';
import { cantonError, TOKEN_ROUTE, type Answer } from '../support/participant.js';
import { participantFixture, wireTransaction } from './fixtures/http.js';

const NOW = '2026-09-19T12:00:00Z';
const DEADLINE = '2026-09-19T12:10:00Z';

function observation(id: string, beginOffset: bigint): WalletObservation<'swap'> {
  return {
    preparationId: `${id}-preparation`,
    beginOffset,
    request: {
      family: 'swap',
      requestId: id,
      quoteId: `${id}-quote`,
      terms: {
        poolId: 'pool',
        poolName: 'Pool',
        trader: 'trader',
        direction: 'BaseToQuote',
        inputInstrument: { admin: 'issuer', id: 'BASE' },
        outputInstrument: { admin: 'issuer', id: 'QUOTE' },
        amountIn: '1',
        expectedOut: '10',
        feeAmount: '0.01',
        minOut: '9',
        settlementDeadline: DEADLINE,
      },
      status: 'READY',
      arrivalSequence: 1n,
      createdAt: NOW,
      submittedAt: NOW,
      updatedAt: NOW,
      settlementId: null,
      result: null,
      allocationCids: [`${id}-input`, `${id}-output`],
      updateId: `${id}-admission`,
      errorCode: null,
      error: null,
      canRecover: false,
    },
  };
}

function liquidityObservation(id: string, beginOffset: bigint): WalletObservation<'withdraw'> {
  const base = observation(id, beginOffset);
  return {
    ...base,
    request: {
      ...base.request,
      family: 'withdraw',
      terms: {
        poolId: 'pool',
        poolName: 'Pool',
        trader: 'trader',
        baseInstrument: { admin: 'issuer', id: 'BASE' },
        quoteInstrument: { admin: 'issuer', id: 'QUOTE' },
        lpInstrument: { admin: 'dvv', id: 'LP' },
        lpAmount: '2',
        expectedBaseOut: '1',
        expectedQuoteOut: '2',
        minBaseOut: '0.9',
        minQuoteOut: '1.9',
        settlementDeadline: DEADLINE,
      },
      status: 'READY',
      result: null,
      allocationCids: [`${id}-base`, `${id}-quote`, `${id}-lp`],
    },
  };
}

function receipt(work: WalletObservation<'swap'>, offset: number, overrides: Record<string, unknown> = {}) {
  const { request } = work;
  return {
    CreatedEvent: {
      offset,
      contractId: `${request.requestId}-receipt`,
      templateId: byPackageId(SwapReceipt),
      createArgument: {
        trader: request.terms.trader,
        poolCid: request.terms.poolId,
        inputAllocation: request.allocationCids[0],
        outputAllocation: request.allocationCids[1],
        batchId: 'batch',
        terms: {
          requestId: request.requestId,
          direction: request.terms.direction,
          amountIn: request.terms.amountIn,
          minOut: request.terms.minOut,
          settlementDeadline: DEADLINE,
        },
        amountOut: '10',
        ...overrides,
      },
      interfaceViews: [],
      signatories: ['dvv'],
      observers: ['trader'],
      createdAt: NOW,
    },
  };
}

function withdrawal(allocation: string) {
  return {
    ExercisedEvent: {
      contractId: allocation,
      templateId: 'issuer-package:Issuer:Allocation',
      interfaceId: byPackageId(AllocationInterface),
      choice: 'Allocation_Withdraw',
      consuming: false,
      actingParties: ['trader'],
      choiceArgument: {},
      exerciseResult: {
        output: { tag: 'AllocationResult_Withdrawn', value: {} },
        authorizerHoldingCids: {},
        meta: { values: {} },
      },
    },
  };
}

describe('batched wallet completion evidence', () => {
  const participant = participantFixture();
  let requests: CantonRequestLedger;
  let ledger: Ledger;
  let end: number;
  let updates: { offset: number; update: unknown }[];
  let failure: ((begin: number) => Answer | undefined) | undefined;

  beforeEach(async () => {
    end = 50;
    updates = [];
    failure = undefined;
    await participant.open({
      ...TOKEN_ROUTE,
      'GET /v2/users/operator-user': () => ({ body: { user: { primaryParty: 'operator' } } }),
      'GET /v2/state/ledger-end': () => ({ body: { offset: end } }),
      'GET /v2/state/connected-synchronizers': () => ({
        body: { connectedSynchronizers: [{ synchronizerAlias: 'global', synchronizerId: 'synchronizer' }] },
      }),
      'POST /v2/updates': ({ body }) => {
        const begin = Number(at(body, 'beginExclusive'));
        const through = Number(at(body, 'endInclusive'));
        return (
          failure?.(begin) ?? {
            body: updates
              .filter((item) => item.offset > begin && item.offset <= through)
              .map(({ update }) => ({ update })),
          }
        );
      },
    });
    const http = new LedgerHttp(participant.url);
    const credentials = new ServiceCredentials(new URL('/token', participant.url), {
      userId: 'operator-user',
      clientId: 'operator',
      clientSecret: 'secret',
    });
    ledger = Ledger.service(http, credentials);
    const unused = () => Promise.reject(new Error('Unexpected dependency during observation'));
    const registry = new CantonTokenRegistry({ source: unused, disclosures: unused, disclosureMetadata: unused });
    const pools = new CantonPools(ledger, { pool: unused, dvv: () => Promise.resolve('dvv') }, registry);
    requests = new CantonRequestLedger(
      ledger,
      pools,
      { pools: unused },
      { signer: unused },
      new InteractiveTransactions(http),
      registry,
    );
  });

  function append(offset: number, ...events: readonly unknown[]) {
    updates.push({
      offset,
      update: {
        Transaction: { value: wireTransaction(`update-${String(offset)}`, offset, 'synchronizer', NOW, { events }) },
      },
    });
  }

  function historyReads() {
    return participant.exchanges.filter((exchange) => exchange.path === '/v2/updates');
  }

  it('reads one history with both readers while preserving each request exclusive beginning', async () => {
    const early = observation('early', 10n);
    const late = observation('late', 20n);
    const fresh = observation('fresh', 30n);
    append(20, receipt(early, 20), receipt(late, 20));
    append(40, receipt(fresh, 40));

    const found = await requests.observeMany([early, late, fresh], 50n);

    expect(found.get(early.preparationId)).toMatchObject({
      status: 'fulfilled',
      value: { status: 'SETTLED', result: { amountOut: '10' }, updateId: 'update-20' },
    });
    expect(found.get(late.preparationId)).toEqual({ status: 'fulfilled', value: undefined });
    expect(found.get(fresh.preparationId)).toMatchObject({
      status: 'fulfilled',
      value: { status: 'SETTLED', updateId: 'update-40' },
    });
    expect(historyReads()).toHaveLength(1);
    expect(at(historyReads()[0]?.body, 'beginExclusive')).toBe(10);
    const filter = {
      cumulative: [{ identifierFilter: { WildcardFilter: { value: { includeCreatedEventBlob: false } } } }],
    };
    expect(at(historyReads()[0]?.body, 'updateFormat', 'includeTransactions', 'eventFormat', 'filtersByParty')).toEqual(
      {
        operator: filter,
        dvv: filter,
      },
    );
  });

  it('aggregates partial swap and liquidity releases only after each original begin offset', async () => {
    const swap = observation('swap', 10n);
    const later = { ...swap, preparationId: 'later-preparation', beginOffset: 30n };
    const liquidity = liquidityObservation('liquidity', 10n);
    append(20, withdrawal('swap-input'));
    append(25, withdrawal('liquidity-base'));
    append(35, withdrawal('liquidity-quote'));
    append(40, withdrawal('swap-output'));
    append(45, withdrawal('liquidity-lp'));

    const found = await requests.observeMany([swap, later, liquidity], 50n);

    expect(found.get(swap.preparationId)).toMatchObject({
      status: 'fulfilled',
      value: { status: 'WITHDRAWN', updateId: 'update-40', allocationCids: ['swap-input', 'swap-output'] },
    });
    expect(found.get(later.preparationId)).toEqual({ status: 'fulfilled', value: undefined });
    expect(found.get(liquidity.preparationId)).toMatchObject({
      status: 'fulfilled',
      value: { status: 'RECOVERED', updateId: 'update-45' },
    });
    expect(historyReads()).toHaveLength(1);
  });

  it('isolates malformed receipt decoding from requests whose histories exclude that receipt', async () => {
    const broken = observation('broken', 10n);
    const valid = observation('valid', 30n);
    append(20, receipt(broken, 20, { amountOut: 'not-a-number' }));
    append(40, receipt(valid, 40));

    const found = await requests.observeMany([broken, valid], 50n);

    expect(found.get(broken.preparationId)).toMatchObject({ status: 'rejected' });
    expect(found.get(valid.preparationId)).toMatchObject({
      status: 'fulfilled',
      value: { status: 'SETTLED', updateId: 'update-40' },
    });
    expect(historyReads()).toHaveLength(1);
  });

  it('rejects invalid request offsets individually without poisoning valid history', async () => {
    const negative = observation('negative', -1n);
    const future = observation('future', 60n);
    const valid = observation('valid', 30n);
    append(40, receipt(valid, 40));

    const found = await requests.observeMany([negative, future, valid], 50n);

    expect(found.get(negative.preparationId)).toMatchObject({ status: 'rejected' });
    expect(found.get(future.preparationId)).toMatchObject({ status: 'rejected' });
    expect(found.get(valid.preparationId)).toMatchObject({ status: 'fulfilled', value: { status: 'SETTLED' } });
    expect(historyReads()).toHaveLength(1);
    expect(at(historyReads()[0]?.body, 'beginExclusive')).toBe(30);
  });

  it('does not certify a requested checkpoint after the ledger rolls back', async () => {
    const first = observation('first', 10n);
    const second = observation('second', 20n);
    end = 40;
    append(30, receipt(first, 30), receipt(second, 30));

    await expect(requests.observeMany([first, second], 50n)).rejects.toThrow(/checkpoint/);
    expect(historyReads().length).toBeLessThanOrEqual(1);
  });

  it.each([
    { status: 503, grpc: 14, code: 'UNAVAILABLE', errorType: LedgerUnavailable },
    { status: 401, grpc: 16, code: 'UNAUTHENTICATED', errorType: LedgerRejected },
    { status: 403, grpc: 7, code: 'PERMISSION_DENIED', errorType: LedgerRejected },
    { status: 400, grpc: 9, code: 'PARTICIPANT_PRUNING_IN_PROGRESS', errorType: LedgerRejected },
  ])('does not fan out $code history failures', async ({ status, grpc, code, errorType }) => {
    const first = observation('first', 10n);
    const second = observation('second', 20n);
    failure = () => cantonError(status, grpc, 'Participant refused the history request', code);

    await expect(requests.observeMany([first, second], 50n)).rejects.toBeInstanceOf(errorType);
    expect(historyReads()).toHaveLength(1);
  });

  it('keeps a pruned request from blocking later requests with available history', async () => {
    const pruned = observation('pruned', 10n);
    const valid = observation('valid', 30n);
    failure = (begin) =>
      begin < 25
        ? cantonError(400, 9, 'History precedes the pruning offset', 'PARTICIPANT_PRUNED_DATA_ACCESSED')
        : undefined;
    append(40, receipt(valid, 40));

    const found = await requests.observeMany([pruned, valid], 50n);

    expect(found.get(pruned.preparationId)).toMatchObject({
      status: 'rejected',
      reason: { code: 'PARTICIPANT_PRUNED_DATA_ACCESSED' },
    });
    expect(found.get(valid.preparationId)).toMatchObject({
      status: 'fulfilled',
      value: { status: 'SETTLED', updateId: 'update-40' },
    });
    expect(historyReads().length).toBeGreaterThan(1);
    expect(historyReads().length).toBeLessThanOrEqual(3);
  });

  it.each([
    { status: 503, grpc: 14, code: 'UNAVAILABLE', errorType: LedgerUnavailable },
    { status: 401, grpc: 16, code: 'UNAUTHENTICATED', errorType: LedgerRejected },
  ])('stops fallback reads when pruning recovery encounters $code', async ({ status, grpc, code, errorType }) => {
    const pruned = observation('pruned', 10n);
    const completed = observation('completed', 20n);
    const recent = observation('recent', 30n);
    const last = observation('last', 40n);
    failure = (begin) =>
      begin < 15
        ? cantonError(400, 9, 'History precedes the pruning offset', 'PARTICIPANT_PRUNED_DATA_ACCESSED')
        : begin >= 30
          ? cantonError(status, grpc, 'Participant stopped serving history', code)
          : undefined;
    append(25, receipt(completed, 25));

    const found = await requests.observeMany([pruned, completed, recent, last], 50n);

    expect(found.get(pruned.preparationId)).toMatchObject({
      status: 'rejected',
      reason: { code: 'PARTICIPANT_PRUNED_DATA_ACCESSED' },
    });
    expect(found.get(completed.preparationId)).toMatchObject({
      status: 'fulfilled',
      value: { status: 'SETTLED', updateId: 'update-25' },
    });
    expect(found.get(recent.preparationId)).toMatchObject({ status: 'rejected' });
    expect(at(found.get(recent.preparationId), 'reason')).toBeInstanceOf(errorType);
    expect(found.get(last.preparationId)).toEqual(found.get(recent.preparationId));
    expect(historyReads().map((exchange) => at(exchange.body, 'beginExclusive'))).toEqual([10, 10, 20, 30]);
  });

  it.each([
    new Error('Ledger token request failed: HTTP 401'),
    new TypeError('fetch failed'),
    new SyntaxError('Invalid token response JSON'),
  ])('stops fallback reads when token acquisition fails with $name', async (error) => {
    const pruned = observation('pruned', 10n);
    const completed = observation('completed', 20n);
    const recent = observation('recent', 30n);
    const last = observation('last', 40n);
    failure = (begin) =>
      begin < 15
        ? cantonError(400, 9, 'History precedes the pruning offset', 'PARTICIPANT_PRUNED_DATA_ACCESSED')
        : undefined;
    append(25, receipt(completed, 25));
    const read = ledger.observationHistory.bind(ledger);
    const observe = vi
      .spyOn(ledger, 'observationHistory')
      .mockImplementation((begin, ...args) =>
        begin === recent.beginOffset ? Promise.reject(error) : read(begin, ...args),
      );

    const found = await requests.observeMany([pruned, completed, recent, last], 50n);

    expect(found.get(completed.preparationId)).toMatchObject({
      status: 'fulfilled',
      value: { status: 'SETTLED', updateId: 'update-25' },
    });
    expect(found.get(recent.preparationId)).toEqual({ status: 'rejected', reason: error });
    expect(found.get(last.preparationId)).toEqual(found.get(recent.preparationId));
    expect(observe.mock.calls.map(([begin]) => begin)).toEqual([10n, 10n, 20n, 30n]);
  });

  it('isolates future offsets while falling back from a pruned history', async () => {
    const pruned = observation('pruned', 10n);
    const future = observation('future', 60n);
    const valid = observation('valid', 30n);
    failure = (begin) =>
      begin < 25
        ? cantonError(400, 9, 'History precedes the pruning offset', 'PARTICIPANT_PRUNED_DATA_ACCESSED')
        : undefined;
    append(40, receipt(valid, 40));

    const found = await requests.observeMany([pruned, future, valid], 50n);

    expect(found.get(future.preparationId)).toMatchObject({ status: 'rejected' });
    expect(found.get(valid.preparationId)).toMatchObject({ status: 'fulfilled', value: { status: 'SETTLED' } });
    expect(historyReads().map((exchange) => at(exchange.body, 'beginExclusive'))).toEqual([10, 10, 30]);
  });

  it('stops fallback reads when a rollback invalidates the requested checkpoint', async () => {
    const first = observation('first', 10n);
    const second = observation('second', 20n);
    const third = observation('third', 30n);
    let reads = 0;
    failure = () => {
      reads += 1;
      if (reads !== 1) return undefined;
      end = 40;
      return cantonError(400, 9, 'History precedes the pruning offset', 'PARTICIPANT_PRUNED_DATA_ACCESSED');
    };

    const found = await requests.observeMany([first, second, third], 50n);

    expect(found.get(first.preparationId)).toMatchObject({
      status: 'rejected',
      reason: { message: 'Observation history ends before the requested checkpoint' },
    });
    expect(found.get(second.preparationId)).toEqual(found.get(first.preparationId));
    expect(found.get(third.preparationId)).toEqual(found.get(first.preparationId));
    expect(historyReads().map((exchange) => at(exchange.body, 'beginExclusive'))).toEqual([10, 10]);
  });

  it('reads fresh history on the next batch and does not retain earlier absence', async () => {
    const pending = observation('pending', 10n);
    expect((await requests.observeMany([pending], 50n)).get(pending.preparationId)).toEqual({
      status: 'fulfilled',
      value: undefined,
    });
    append(40, receipt(pending, 40));

    expect((await requests.observeMany([pending], 50n)).get(pending.preparationId)).toMatchObject({
      status: 'fulfilled',
      value: { status: 'SETTLED', updateId: 'update-40' },
    });
    expect(historyReads()).toHaveLength(2);
  });

  it('does not query the participant for an empty batch', async () => {
    expect(await requests.observeMany([], 50n)).toEqual(new Map());
    expect(participant.exchanges).toEqual([]);
  });
});
