import { beforeEach, describe, expect, it, vi } from 'vitest';
import { ServiceCredentials } from '../../../src/canton/credentials.js';
import { LedgerHttp, LedgerRejected } from '../../../src/canton/http.js';
import { InteractiveTransactions } from '../../../src/canton/interactive.js';
import { Ledger } from '../../../src/canton/ledger.js';
import { AllocationInterface, byPackageId, SwapReceipt } from '../../../src/canton/packages.js';
import { CantonPools } from '../../../src/canton/pools.js';
import { CantonRequestLedger } from '../../../src/canton/request-ledger.js';
import { CantonTokenRegistry } from '../../../src/canton/token-registry.js';
import { CANCEL_REASON_KEY } from '../../../src/canton/allocations.js';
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

function cancellation(allocation: string, reason = 'SCREENING_FAILED') {
  const event = withdrawal(allocation).ExercisedEvent;
  return {
    ExercisedEvent: {
      ...event,
      choice: 'Allocation_Cancel',
      actingParties: ['dvv'],
      choiceArgument: { actors: ['dvv'], extraArgs: { meta: { values: { [CANCEL_REASON_KEY]: reason } } } },
      exerciseResult: { ...event.exerciseResult, output: { tag: 'AllocationResult_Cancelled', value: {} } },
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
  let party: string;
  let dvv: string;
  let restart: () => CantonRequestLedger;

  beforeEach(async () => {
    end = 50;
    updates = [];
    failure = undefined;
    party = 'operator';
    dvv = 'dvv';
    await participant.open({
      ...TOKEN_ROUTE,
      'GET /v2/users/operator-user': () => ({ body: { user: { primaryParty: party } } }),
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
    const pools = new CantonPools(ledger, { pool: unused, dvv: () => Promise.resolve(dvv) }, registry);
    restart = () =>
      new CantonRequestLedger(
        ledger,
        pools,
        { pools: unused },
        { signer: unused },
        new InteractiveTransactions(http),
        registry,
      );
    requests = restart();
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

    const found = await requests.observeMany('swap', [early, late, fresh], 50n);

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

    const found = await requests.observeMany('swap', [swap, later], 50n);
    const liquidityFound = await requests.observeMany('liquidity', [liquidity], 50n);

    expect(found.get(swap.preparationId)).toMatchObject({
      status: 'fulfilled',
      value: { status: 'WITHDRAWN', updateId: 'update-40', allocationCids: ['swap-input', 'swap-output'] },
    });
    expect(found.get(later.preparationId)).toEqual({ status: 'fulfilled', value: undefined });
    expect(liquidityFound.get(liquidity.preparationId)).toMatchObject({
      status: 'fulfilled',
      value: { status: 'RECOVERED', updateId: 'update-45' },
    });
    expect(historyReads()).toHaveLength(2);
  });

  it('filters a shared history once for each exclusive cursor while preserving individual results', async () => {
    const first = observation('first', 10n);
    const peer = observation('peer', 10n);
    const later = observation('later', 30n);
    append(20, receipt(first, 20), receipt(peer, 20), receipt(later, 20));
    append(40, receipt(later, 40));
    const filterCalls: (readonly unknown[])[] = [];
    const read = ledger.observationHistory.bind(ledger);
    vi.spyOn(ledger, 'observationHistory').mockImplementation(async (...args) => {
      const history = await read(...args);
      filterCalls.push(vi.spyOn(history.transactions, 'filter').mock.calls);
      return history;
    });

    const found = await requests.observeMany('swap', [first, peer, later], 50n);

    for (const work of [first, peer]) {
      expect(found.get(work.preparationId)).toMatchObject({
        status: 'fulfilled',
        value: { status: 'SETTLED', updateId: 'update-20' },
      });
    }
    expect(found.get(later.preparationId)).toMatchObject({
      status: 'fulfilled',
      value: { status: 'SETTLED', updateId: 'update-40' },
    });
    expect(filterCalls).toHaveLength(1);
    expect(filterCalls[0]).toHaveLength(2);
    expect(historyReads()).toHaveLength(1);
  });

  it('isolates malformed receipt decoding from requests whose histories exclude that receipt', async () => {
    const broken = observation('broken', 10n);
    const valid = observation('valid', 30n);
    append(20, receipt(broken, 20, { amountOut: 'not-a-number' }));
    append(40, receipt(valid, 40));

    const found = await requests.observeMany('swap', [broken, valid], 50n);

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

    const found = await requests.observeMany('swap', [negative, future, valid]);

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

    const found = await requests.observeMany('swap', [first, second], 50n);
    expect(found.get(first.preparationId)).toMatchObject({ status: 'rejected' });
    expect(found.get(second.preparationId)).toEqual(found.get(first.preparationId));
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

    const found = await requests.observeMany('swap', [first, second], 50n);
    expect(at(found.get(first.preparationId), 'reason')).toBeInstanceOf(errorType);
    expect(found.get(second.preparationId)).toEqual(found.get(first.preparationId));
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

    const found = await requests.observeMany('swap', [pruned, valid], 50n);

    expect(found.get(pruned.preparationId)).toMatchObject({
      status: 'rejected',
      reason: { code: 'PARTICIPANT_PRUNED_DATA_ACCESSED' },
    });
    expect(found.get(valid.preparationId)).toMatchObject({
      status: 'fulfilled',
      value: { status: 'SETTLED', updateId: 'update-40' },
    });
    expect(historyReads().map((exchange) => at(exchange.body, 'beginExclusive'))).toEqual([10, 30]);
  });

  it('reads and filters each fallback cursor once, including shared pruned and available ranges', async () => {
    const pruned = observation('pruned', 10n);
    const prunedPeer = observation('pruned-peer', 10n);
    const completed = observation('completed', 30n);
    const completedPeer = observation('completed-peer', 30n);
    const later = observation('later', 40n);
    failure = (begin) =>
      begin < 25
        ? cantonError(400, 9, 'History precedes the pruning offset', 'PARTICIPANT_PRUNED_DATA_ACCESSED')
        : undefined;
    append(35, receipt(completed, 35), receipt(completedPeer, 35), receipt(later, 35));
    append(45, receipt(later, 45));
    const filterCalls: (readonly unknown[])[] = [];
    const read = ledger.observationHistory.bind(ledger);
    vi.spyOn(ledger, 'observationHistory').mockImplementation(async (...args) => {
      const history = await read(...args);
      filterCalls.push(vi.spyOn(history.transactions, 'filter').mock.calls);
      return history;
    });

    const found = await requests.observeMany('swap', [pruned, prunedPeer, completed, completedPeer, later], 50n);

    for (const work of [pruned, prunedPeer]) {
      expect(found.get(work.preparationId)).toMatchObject({
        status: 'rejected',
        reason: { code: 'PARTICIPANT_PRUNED_DATA_ACCESSED' },
      });
    }
    for (const work of [completed, completedPeer]) {
      expect(found.get(work.preparationId)).toMatchObject({
        status: 'fulfilled',
        value: { status: 'SETTLED', updateId: 'update-35' },
      });
    }
    expect(found.get(later.preparationId)).toMatchObject({
      status: 'fulfilled',
      value: { status: 'SETTLED', updateId: 'update-45' },
    });
    expect(historyReads().map((exchange) => at(exchange.body, 'beginExclusive'))).toEqual([10, 30, 40]);
    expect(filterCalls).toHaveLength(2);
    for (const calls of filterCalls) expect(calls).toHaveLength(1);
  });

  it('retries a shared range failure on the next pass without retaining the failed read', async () => {
    const first = observation('first', 10n);
    const peer = observation('peer', 10n);
    failure = () => cantonError(400, 9, 'History unavailable', 'PARTICIPANT_PRUNED_DATA_ACCESSED');
    const failed = await requests.observeMany('swap', [first, peer], 50n);
    for (const work of [first, peer]) expect(failed.get(work.preparationId)).toMatchObject({ status: 'rejected' });
    failure = undefined;
    append(20, receipt(first, 20));
    append(30, receipt(peer, 30));

    const found = await requests.observeMany('swap', [first, peer], 50n);

    expect(found.get(first.preparationId)).toMatchObject({
      status: 'fulfilled',
      value: { status: 'SETTLED', updateId: 'update-20' },
    });
    expect(found.get(peer.preparationId)).toMatchObject({
      status: 'fulfilled',
      value: { status: 'SETTLED', updateId: 'update-30' },
    });
    expect(historyReads().map((exchange) => at(exchange.body, 'beginExclusive'))).toEqual([10, 10]);
  });

  it('shares interleaved fallback errors and distinct histories only for their current consumers', async () => {
    const pruned = observation('pruned', 10n);
    const prunedPeer = observation('pruned-peer', 10n);
    const older = observation('older', 20n);
    const olderPeer = observation('older-peer', 20n);
    const completed = observation('completed', 30n);
    const completedPeer = observation('completed-peer', 30n);
    const later = observation('later', 40n);
    const laterPeer = observation('later-peer', 40n);
    const pending = [pruned, completed, older, later, completedPeer, olderPeer, prunedPeer, laterPeer];
    failure = (begin) =>
      begin < 25
        ? cantonError(400, 9, 'History precedes the pruning offset', 'PARTICIPANT_PRUNED_DATA_ACCESSED')
        : undefined;
    append(35, receipt(completed, 35), receipt(completedPeer, 35));
    append(45, receipt(later, 45), receipt(laterPeer, 45));

    const found = await requests.observeMany('swap', pending, 50n);

    for (const work of [pruned, prunedPeer, older, olderPeer]) {
      expect(found.get(work.preparationId)).toMatchObject({
        status: 'rejected',
        reason: { code: 'PARTICIPANT_PRUNED_DATA_ACCESSED' },
      });
    }
    for (const work of [completed, completedPeer, later, laterPeer]) {
      expect(found.get(work.preparationId)).toMatchObject({ status: 'fulfilled', value: { status: 'SETTLED' } });
    }
    expect(historyReads().map((exchange) => at(exchange.body, 'beginExclusive'))).toEqual([10, 30, 20, 40]);

    const retried = await requests.observeMany('swap', pending, 50n);
    for (const work of pending) expect(retried.get(work.preparationId)).toEqual(found.get(work.preparationId));
    expect(historyReads().map((exchange) => at(exchange.body, 'beginExclusive'))).toEqual([10, 30, 20, 40, 10, 20]);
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

    const found = await requests.observeMany('swap', [pruned, completed, recent, last], 50n);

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
    expect(historyReads().map((exchange) => at(exchange.body, 'beginExclusive'))).toEqual([10, 20, 30]);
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

    const found = await requests.observeMany('swap', [pruned, completed, recent, last], 50n);

    expect(found.get(completed.preparationId)).toMatchObject({
      status: 'fulfilled',
      value: { status: 'SETTLED', updateId: 'update-25' },
    });
    expect(found.get(recent.preparationId)).toEqual({ status: 'rejected', reason: error });
    expect(found.get(last.preparationId)).toEqual(found.get(recent.preparationId));
    expect(observe.mock.calls.map(([begin]) => begin)).toEqual([10n, 20n, 30n]);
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

    const found = await requests.observeMany('swap', [pruned, future, valid], 50n);

    expect(found.get(future.preparationId)).toMatchObject({ status: 'rejected' });
    expect(found.get(valid.preparationId)).toMatchObject({ status: 'fulfilled', value: { status: 'SETTLED' } });
    expect(historyReads().map((exchange) => at(exchange.body, 'beginExclusive'))).toEqual([10, 30]);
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

    const found = await requests.observeMany('swap', [first, second, third], 50n);

    expect(found.get(first.preparationId)).toMatchObject({
      status: 'rejected',
      reason: { code: 'PARTICIPANT_PRUNED_DATA_ACCESSED' },
    });
    expect(found.get(second.preparationId)).toMatchObject({
      status: 'rejected',
      reason: { message: 'History ends outside the current ledger range' },
    });
    expect(found.get(third.preparationId)).toEqual(found.get(second.preparationId));
    expect(historyReads().map((exchange) => at(exchange.body, 'beginExclusive'))).toEqual([10]);
  });

  it('reads only the new interval after an absent result and reuses an unchanged checkpoint', async () => {
    const pending = observation('pending', 10n);
    expect((await requests.observeMany('swap', [pending], 50n)).get(pending.preparationId)).toEqual({
      status: 'fulfilled',
      value: undefined,
    });
    await requests.observeMany('swap', [pending], 50n);
    expect(historyReads()).toHaveLength(1);
    end = 60;
    append(55, receipt(pending, 55));

    expect((await requests.observeMany('swap', [pending], 60n)).get(pending.preparationId)).toMatchObject({
      status: 'fulfilled',
      value: { status: 'SETTLED', updateId: 'update-55' },
    });
    expect(historyReads()).toHaveLength(2);
    expect(historyReads().map((exchange) => at(exchange.body, 'beginExclusive'))).toEqual([10, 50]);
  });

  it('captures one fresh ledger end when an implicit observation can reuse its evidence', async () => {
    const work = observation('pending', 10n);
    await requests.observeMany('swap', [work]);
    const exchanges = participant.exchanges.length;

    expect((await requests.observeMany('swap', [work])).get(work.preparationId)).toEqual({
      status: 'fulfilled',
      value: undefined,
    });
    const repeated = participant.exchanges.slice(exchanges);
    expect(repeated.filter((exchange) => exchange.path === '/v2/state/ledger-end')).toHaveLength(1);
    expect(repeated.filter((exchange) => exchange.path === '/v2/users/operator-user')).toHaveLength(1);
    expect(historyReads()).toHaveLength(1);
  });

  it('bounds an implicit snapshot before history reads even if the ledger advances during the pass', async () => {
    const work = observation('pending', 10n);
    append(55, receipt(work, 55));
    vi.spyOn(ledger, 'primaryParty').mockImplementationOnce(() => {
      end = 60;
      return Promise.resolve('operator');
    });

    expect((await requests.observeMany('swap', [work])).get(work.preparationId)).toEqual({
      status: 'fulfilled',
      value: undefined,
    });
    expect((await requests.observeMany('swap', [work])).get(work.preparationId)).toMatchObject({
      status: 'fulfilled',
      value: { status: 'SETTLED', updateId: 'update-55' },
    });
    expect(historyReads().map((exchange) => at(exchange.body, 'beginExclusive'))).toEqual([10, 50]);
    expect(historyReads().map((exchange) => at(exchange.body, 'endInclusive'))).toEqual([50, 60]);
  });

  it('rebuilds an implicit snapshot after rollback instead of returning an old receipt', async () => {
    const work = observation('cached', 10n);
    append(20, receipt(work, 20));
    expect((await requests.observeMany('swap', [work])).get(work.preparationId)).toMatchObject({
      status: 'fulfilled',
      value: { status: 'SETTLED' },
    });
    end = 40;
    updates = [];

    expect((await requests.observeMany('swap', [work])).get(work.preparationId)).toEqual({
      status: 'fulfilled',
      value: undefined,
    });
    expect(historyReads().map((exchange) => at(exchange.body, 'beginExclusive'))).toEqual([10, 10]);
    expect(historyReads().map((exchange) => at(exchange.body, 'endInclusive'))).toEqual([50, 40]);
  });

  it.each(['swap', 'liquidity'] as const)('retains partial %s releases across certified intervals', async (family) => {
    const work = family === 'swap' ? observation('partial', 10n) : liquidityObservation('partial', 10n);
    const first = work.request.allocationCids[0];
    if (!first) throw new Error('Fixture has no allocation');
    const rest = work.request.allocationCids.slice(1);
    append(20, withdrawal(first));
    expect((await requests.observeMany(family, [work], 50n)).get(work.preparationId)).toEqual({
      status: 'fulfilled',
      value: undefined,
    });

    end = 60;
    append(55, ...rest.map(withdrawal));
    const found = await requests.observeMany(family, [work], 60n);

    expect(found.get(work.preparationId)).toMatchObject({
      status: 'fulfilled',
      value: { status: family === 'swap' ? 'WITHDRAWN' : 'RECOVERED', updateId: 'update-55', offset: 55n },
    });
    expect(historyReads().map((exchange) => at(exchange.body, 'beginExclusive'))).toEqual([10, 50]);
  });

  it('ignores duplicate releases and retains the original cancellation reason when batches overlap', async () => {
    const work = observation('partial', 10n);
    append(20, cancellation('partial-input'));
    await requests.observeMany('swap', [work], 50n);
    end = 60;
    append(55, withdrawal('partial-output'));
    append(58, cancellation('partial-input', 'SLIPPAGE_EXCEEDED'));
    const added = observation('added', 10n);

    const found = await requests.observeMany('swap', [work, added], 60n);

    expect(found.get(work.preparationId)).toMatchObject({
      status: 'fulfilled',
      value: { status: 'CANCELLED', cancellationReason: 'SCREENING_FAILED', offset: 55n, updateId: 'update-55' },
    });
    expect(historyReads().map((exchange) => at(exchange.body, 'beginExclusive'))).toEqual([10, 10]);
  });

  it('uses the last effective cancellation reason across several liquidity intervals', async () => {
    const work = liquidityObservation('partial', 10n);
    append(20, cancellation('partial-base'));
    await requests.observeMany('liquidity', [work], 50n);
    end = 60;
    append(55, cancellation('partial-quote', 'SLIPPAGE_EXCEEDED'));
    await requests.observeMany('liquidity', [work], 60n);
    end = 70;
    append(65, withdrawal('partial-lp'));

    const found = await requests.observeMany('liquidity', [work], 70n);

    expect(found.get(work.preparationId)).toMatchObject({
      status: 'fulfilled',
      value: { status: 'CANCELLED', cancellationReason: 'SLIPPAGE_EXCEEDED', offset: 65n },
    });
    expect(historyReads().map((exchange) => at(exchange.body, 'beginExclusive'))).toEqual([10, 50, 60]);
  });

  it('bounds history to the requested end when the ledger advances before reading', async () => {
    const work = observation('pending', 10n);
    end = 60;
    append(55, receipt(work, 55));

    expect((await requests.observeMany('swap', [work], 50n)).get(work.preparationId)).toEqual({
      status: 'fulfilled',
      value: undefined,
    });
    expect((await requests.observeMany('swap', [work], 60n)).get(work.preparationId)).toMatchObject({
      status: 'fulfilled',
      value: { status: 'SETTLED', offset: 55n },
    });
    expect(
      historyReads().map((exchange) => [at(exchange.body, 'beginExclusive'), at(exchange.body, 'endInclusive')]),
    ).toEqual([
      [10, 50],
      [50, 60],
    ]);
  });

  it('bootstraps a new request at the same end without replaying already inspected requests', async () => {
    const existing = observation('existing', 10n);
    const added = observation('added', 30n);
    append(40, receipt(added, 40));
    await requests.observeMany('swap', [existing], 50n);

    const found = await requests.observeMany('swap', [existing, added], 50n);

    expect(found.get(existing.preparationId)).toEqual({ status: 'fulfilled', value: undefined });
    expect(found.get(added.preparationId)).toMatchObject({ status: 'fulfilled', value: { status: 'SETTLED' } });
    expect(historyReads().map((exchange) => at(exchange.body, 'beginExclusive'))).toEqual([10, 30]);
  });

  it('does not advance a failed delta and retries it without replaying older successful intervals', async () => {
    const work = observation('retry', 10n);
    append(20, withdrawal('retry-input'));
    await requests.observeMany('swap', [work], 50n);
    end = 60;
    append(55, withdrawal('retry-output'));
    failure = () => cantonError(503, 14, 'Disconnected', 'UNAVAILABLE');
    expect((await requests.observeMany('swap', [work], 60n)).get(work.preparationId)).toMatchObject({
      status: 'rejected',
    });
    failure = undefined;

    expect((await requests.observeMany('swap', [work], 60n)).get(work.preparationId)).toMatchObject({
      status: 'fulfilled',
      value: { status: 'WITHDRAWN' },
    });
    expect(historyReads().map((exchange) => at(exchange.body, 'beginExclusive'))).toEqual([10, 50, 50]);
  });

  it('publishes no partial release progress when decoding the rest of an interval fails', async () => {
    const work = observation('retry', 10n);
    const malformed = withdrawal('retry-output');
    append(20, withdrawal('retry-input'));
    append(30, { ExercisedEvent: { ...malformed.ExercisedEvent, exerciseResult: { output: 'malformed' } } });
    expect((await requests.observeMany('swap', [work], 50n)).get(work.preparationId)).toMatchObject({
      status: 'rejected',
    });
    updates = [];
    append(40, withdrawal('retry-output'));

    expect((await requests.observeMany('swap', [work], 50n)).get(work.preparationId)).toEqual({
      status: 'fulfilled',
      value: undefined,
    });
    expect(historyReads().map((exchange) => at(exchange.body, 'beginExclusive'))).toEqual([10, 10]);
  });

  it('gives a receipt precedence over malformed release evidence earlier in the same interval', async () => {
    const work = observation('settled', 10n);
    const malformed = withdrawal('settled-input');
    append(20, { ExercisedEvent: { ...malformed.ExercisedEvent, exerciseResult: { output: 'malformed' } } });
    append(40, receipt(work, 40));

    expect((await requests.observeMany('swap', [work], 50n)).get(work.preparationId)).toMatchObject({
      status: 'fulfilled',
      value: { status: 'SETTLED', offset: 40n },
    });
  });

  it('replaces release evidence with a subsequent receipt and retains the first settlement', async () => {
    const work = observation('settled', 10n);
    append(20, ...work.request.allocationCids.map(withdrawal));
    expect((await requests.observeMany('swap', [work], 50n)).get(work.preparationId)).toMatchObject({
      status: 'fulfilled',
      value: { status: 'WITHDRAWN' },
    });
    end = 60;
    append(55, receipt(work, 55));
    const settled = (await requests.observeMany('swap', [work], 60n)).get(work.preparationId);
    expect(settled).toMatchObject({ status: 'fulfilled', value: { status: 'SETTLED', offset: 55n } });
    end = 70;
    append(65, receipt(work, 65, { amountOut: '11' }));

    expect((await requests.observeMany('swap', [work], 70n)).get(work.preparationId)).toEqual(settled);
    expect(historyReads()).toHaveLength(2);
  });

  it('keeps a terminal receipt available for durable confirmation after later pruning', async () => {
    const work = observation('settled', 10n);
    append(20, receipt(work, 20));
    const settled = (await requests.observeMany('swap', [work], 50n)).get(work.preparationId);
    expect((await requests.observeMany('swap', [work], 50n)).get(work.preparationId)).toEqual(settled);
    end = 80;
    failure = () => cantonError(400, 9, 'History pruned', 'PARTICIPANT_PRUNED_DATA_ACCESSED');

    expect((await requests.observeMany('swap', [work], 80n)).get(work.preparationId)).toEqual(settled);
    expect(historyReads()).toHaveLength(1);
  });

  it('retains a cached confirmation when a new request fails its initial history read', async () => {
    const work = observation('settled', 10n);
    append(20, receipt(work, 20));
    const settled = (await requests.observeMany('swap', [work], 50n)).get(work.preparationId);
    const added = observation('added', 30n);
    failure = () => cantonError(503, 14, 'Disconnected', 'UNAVAILABLE');

    const found = await requests.observeMany('swap', [work, added], 50n);

    expect(found.get(work.preparationId)).toEqual(settled);
    expect(found.get(added.preparationId)).toMatchObject({ status: 'rejected' });
    expect(historyReads()).toHaveLength(2);
  });

  it('lets checkpointed requests progress when a newly tracked older request has been pruned', async () => {
    const current = observation('current', 10n);
    append(20, withdrawal('current-input'));
    await requests.observeMany('swap', [current], 50n);
    const old = observation('old', 5n);
    end = 60;
    append(55, withdrawal('current-output'));
    failure = (begin) =>
      begin < 45 ? cantonError(400, 9, 'History pruned', 'PARTICIPANT_PRUNED_DATA_ACCESSED') : undefined;

    const found = await requests.observeMany('swap', [old, current], 60n);

    expect(found.get(old.preparationId)).toMatchObject({ status: 'rejected' });
    expect(found.get(current.preparationId)).toMatchObject({ status: 'fulfilled', value: { status: 'WITHDRAWN' } });
    expect(historyReads().map((exchange) => at(exchange.body, 'beginExclusive'))).toEqual([10, 5, 50]);
  });

  it.each(['party', 'dvv'] as const)(
    'rebuilds evidence when the %s changes at the same ledger end',
    async (changed) => {
      const work = observation('scope', 10n);
      append(20, withdrawal('scope-input'));
      await requests.observeMany('swap', [work], 50n);
      updates = [];
      append(40, withdrawal('scope-output'));
      if (changed === 'party') party = 'successor';
      else dvv = 'new-dvv';

      expect((await requests.observeMany('swap', [work], 50n)).get(work.preparationId)).toEqual({
        status: 'fulfilled',
        value: undefined,
      });
      expect(historyReads().map((exchange) => at(exchange.body, 'beginExclusive'))).toEqual([10, 10]);
      const readers = at(
        historyReads()[1]?.body,
        'updateFormat',
        'includeTransactions',
        'eventFormat',
        'filtersByParty',
      );
      expect(readers).toHaveProperty(party);
      expect(readers).toHaveProperty(dvv);
    },
  );

  it('rebuilds a changed request while ignoring changes to its operational status', async () => {
    const work = observation('identity', 10n);
    append(20, withdrawal('identity-input'));
    await requests.observeMany('swap', [work], 50n);
    const operational = { ...work, request: { ...work.request, canRecover: true, updatedAt: DEADLINE } };
    await requests.observeMany('swap', [operational], 50n);
    expect(historyReads()).toHaveLength(1);
    const changed = { ...work, request: { ...work.request, terms: { ...work.request.terms, minOut: '8' } } };

    await requests.observeMany('swap', [changed], 50n);

    expect(historyReads().map((exchange) => at(exchange.body, 'beginExclusive'))).toEqual([10, 10]);
  });

  it('does not apply evidence from an earlier preparation range or reordered allocations', async () => {
    const work = observation('identity', 10n);
    append(20, receipt(work, 20));
    await requests.observeMany('swap', [work], 50n);
    const changedRange = { ...work, beginOffset: 30n };
    expect((await requests.observeMany('swap', [changedRange], 50n)).get(work.preparationId)).toEqual({
      status: 'fulfilled',
      value: undefined,
    });
    const reordered = {
      ...work,
      request: { ...work.request, allocationCids: [...work.request.allocationCids].reverse() },
    };
    expect((await requests.observeMany('swap', [reordered], 50n)).get(work.preparationId)).toEqual({
      status: 'fulfilled',
      value: undefined,
    });
    expect(historyReads().map((exchange) => at(exchange.body, 'beginExclusive'))).toEqual([10, 30, 10]);
  });

  it('clears every request after rollback, including partial evidence behind the old end', async () => {
    const old = observation('old', 10n);
    const advancing = observation('advancing', 40n);
    end = 20;
    append(15, withdrawal('old-input'));
    await requests.observeMany('swap', [old, advancing], 20n);
    end = 100;
    append(30, receipt(old, 30, { amountOut: 'malformed' }));
    const failed = await requests.observeMany('swap', [old, advancing], 100n);
    expect(failed.get(old.preparationId)).toMatchObject({ status: 'rejected' });
    expect(failed.get(advancing.preparationId)).toEqual({ status: 'fulfilled', value: undefined });
    end = 50;
    updates = [];
    append(40, withdrawal('old-output'));

    expect((await requests.observeMany('swap', [old, advancing], 50n)).get(old.preparationId)).toEqual({
      status: 'fulfilled',
      value: undefined,
    });
    expect(historyReads().map((exchange) => at(exchange.body, 'beginExclusive'))).toEqual([10, 20, 10]);
  });

  it('invalidates the other family after rollback and does not retain its previous settlement', async () => {
    const swap = observation('swap', 10n);
    const liquidity = liquidityObservation('liquidity', 10n);
    append(20, receipt(swap, 20));
    await requests.observeMany('swap', [swap], 50n);
    end = 100;
    await requests.observeMany('liquidity', [liquidity], 100n);
    end = 70;
    updates = [];
    await requests.observeMany('liquidity', [liquidity], 70n);

    expect((await requests.observeMany('swap', [swap], 70n)).get(swap.preparationId)).toEqual({
      status: 'fulfilled',
      value: undefined,
    });
    expect(historyReads().map((exchange) => at(exchange.body, 'beginExclusive'))).toEqual([10, 10, 10, 10]);
  });

  it('rejects an older queued snapshot without erasing newer cursors or retiring their requests', async () => {
    const first = observation('first', 10n);
    const second = observation('second', 20n);
    end = 100;
    append(30, withdrawal('first-input'), withdrawal('second-input'));
    await requests.observeMany('swap', [first, second], 100n);
    failure = (begin) =>
      begin < 80 ? cantonError(400, 9, 'History pruned', 'PARTICIPANT_PRUNED_DATA_ACCESSED') : undefined;

    expect((await requests.observeMany('swap', [first], 50n)).get(first.preparationId)).toMatchObject({
      status: 'rejected',
    });
    expect(historyReads()).toHaveLength(1);
    end = 110;
    append(105, withdrawal('first-output'), withdrawal('second-output'));
    const found = await requests.observeMany('swap', [first, second], 110n);

    expect(found.get(first.preparationId)).toMatchObject({ status: 'fulfilled', value: { status: 'WITHDRAWN' } });
    expect(found.get(second.preparationId)).toMatchObject({ status: 'fulfilled', value: { status: 'WITHDRAWN' } });
    expect(historyReads().map((exchange) => at(exchange.body, 'beginExclusive'))).toEqual([10, 100]);
  });

  it('checks rollback before returning a cached receipt at the previously observed end', async () => {
    const work = observation('cached', 10n);
    append(20, receipt(work, 20));
    await requests.observeMany('swap', [work], 50n);
    end = 40;
    updates = [];

    expect((await requests.observeMany('swap', [work], 50n)).get(work.preparationId)).toMatchObject({
      status: 'rejected',
    });
    expect((await requests.observeMany('swap', [work], 40n)).get(work.preparationId)).toEqual({
      status: 'fulfilled',
      value: undefined,
    });
    expect(historyReads().map((exchange) => at(exchange.body, 'beginExclusive'))).toEqual([10, 10]);
  });

  it('retires removed preparations independently for each family and rebuilds them if tracked again', async () => {
    const swap = observation('swap', 10n);
    const liquidity = liquidityObservation('liquidity', 10n);
    append(20, withdrawal('swap-input'), withdrawal('liquidity-base'));
    await requests.observeMany('swap', [swap], 50n);
    await requests.observeMany('liquidity', [liquidity], 50n);
    const exchanges = participant.exchanges.length;
    await requests.observeMany('swap', []);
    expect(participant.exchanges).toHaveLength(exchanges);
    end = 60;
    append(55, withdrawal('liquidity-quote'), withdrawal('liquidity-lp'));
    expect((await requests.observeMany('liquidity', [liquidity], 60n)).get(liquidity.preparationId)).toMatchObject({
      status: 'fulfilled',
      value: { status: 'RECOVERED' },
    });
    await requests.observeMany('swap', [swap], 60n);
    expect(historyReads().map((exchange) => at(exchange.body, 'beginExclusive'))).toEqual([10, 10, 50, 10]);
  });

  it('reconstructs partial evidence from the original offset after a backend restart', async () => {
    const work = observation('restart', 10n);
    append(20, withdrawal('restart-input'));
    await requests.observeMany('swap', [work], 50n);
    requests = restart();
    end = 60;
    append(55, withdrawal('restart-output'));

    expect((await requests.observeMany('swap', [work], 60n)).get(work.preparationId)).toMatchObject({
      status: 'fulfilled',
      value: { status: 'WITHDRAWN' },
    });
    expect(historyReads().map((exchange) => at(exchange.body, 'beginExclusive'))).toEqual([10, 10]);
  });

  it('reports pruning explicitly when a restart cannot reconstruct the original evidence', async () => {
    const work = observation('restart', 10n);
    append(20, withdrawal('restart-input'));
    await requests.observeMany('swap', [work], 50n);
    requests = restart();
    end = 60;
    append(55, withdrawal('restart-output'));
    failure = (begin) =>
      begin < 45 ? cantonError(400, 9, 'History pruned', 'PARTICIPANT_PRUNED_DATA_ACCESSED') : undefined;

    expect((await requests.observeMany('swap', [work], 60n)).get(work.preparationId)).toMatchObject({
      status: 'rejected',
      reason: { code: 'PARTICIPANT_PRUNED_DATA_ACCESSED' },
    });
    expect(historyReads().map((exchange) => at(exchange.body, 'beginExclusive'))).toEqual([10, 10]);
  });

  it('serializes overlapping passes of one family and starts the next from the completed cursor', async () => {
    const work = observation('overlap', 10n);
    const entered = Promise.withResolvers<undefined>();
    const released = Promise.withResolvers<undefined>();
    const original = ledger.observationHistory.bind(ledger);
    vi.spyOn(ledger, 'observationHistory').mockImplementationOnce(async (...args) => {
      entered.resolve(undefined);
      await released.promise;
      return original(...args);
    });
    const earlier = requests.observeMany('swap', [work], 50n);
    await entered.promise;
    end = 60;
    append(55, receipt(work, 55));
    const later = requests.observeMany('swap', [work], 60n);
    released.resolve(undefined);

    const [first, second] = await Promise.all([earlier, later]);

    expect(first.get(work.preparationId)).toEqual({ status: 'fulfilled', value: undefined });
    expect(second.get(work.preparationId)).toMatchObject({ status: 'fulfilled', value: { status: 'SETTLED' } });
    expect(historyReads().map((exchange) => at(exchange.body, 'beginExclusive'))).toEqual([10, 50]);
  });

  it('does not publish an in-flight result from the other family after rollback', async () => {
    const swap = observation('swap', 10n);
    const liquidity = liquidityObservation('liquidity', 10n);
    const entered = Promise.withResolvers<undefined>();
    const released = Promise.withResolvers<undefined>();
    const original = ledger.observationHistory.bind(ledger);
    vi.spyOn(ledger, 'observationHistory').mockImplementationOnce(async (...args) => {
      const history = await original(...args);
      entered.resolve(undefined);
      await released.promise;
      return history;
    });
    end = 100;
    append(80, receipt(swap, 80));
    const stale = requests.observeMany('swap', [swap], 100n);
    const rejected = expect(stale).rejects.toThrow(/checkpoint/);
    await entered.promise;
    end = 50;
    updates = [];
    await requests.observeMany('liquidity', [liquidity], 50n);
    released.resolve(undefined);
    await rejected;

    expect((await requests.observeMany('swap', [swap], 50n)).get(swap.preparationId)).toEqual({
      status: 'fulfilled',
      value: undefined,
    });
    expect(historyReads().map((exchange) => at(exchange.body, 'beginExclusive'))).toEqual([10, 10, 10]);
  });

  it('stops the remaining fallback reads after another family observes rollback', async () => {
    const pruned = observation('pruned', 10n);
    const suspended = observation('suspended', 20n);
    const remaining = observation('remaining', 30n);
    const liquidity = liquidityObservation('liquidity', 30n);
    const entered = Promise.withResolvers<undefined>();
    const released = Promise.withResolvers<undefined>();
    failure = (begin) =>
      begin < 15 ? cantonError(400, 9, 'History pruned', 'PARTICIPANT_PRUNED_DATA_ACCESSED') : undefined;
    const original = ledger.observationHistory.bind(ledger);
    const read = vi.spyOn(ledger, 'observationHistory').mockImplementation(async (...args) => {
      const history = await original(...args);
      if (args[0] === 20n) {
        entered.resolve(undefined);
        await released.promise;
      }
      return history;
    });
    const stale = requests.observeMany('swap', [pruned, suspended, remaining], 50n);
    const rejected = expect(stale).rejects.toThrow(/checkpoint/);
    await entered.promise;
    end = 40;
    await requests.observeMany('liquidity', [liquidity], 40n);
    released.resolve(undefined);
    await rejected;

    expect(read.mock.calls.map(([begin, , , through]) => [begin, through])).toEqual([
      [10n, 50n],
      [20n, 50n],
      [30n, 40n],
    ]);
  });

  it('does not query the participant for an empty batch', async () => {
    expect(await requests.observeMany('swap', [])).toEqual(new Map());
    expect(participant.exchanges).toEqual([]);
  });
});
