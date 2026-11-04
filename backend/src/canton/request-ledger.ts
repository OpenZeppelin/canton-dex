import { Mutex } from 'async-mutex';
import type { Account } from '../iam/accounts.js';
import { depositAmounts, MINIMUM_LIQUIDITY, withdrawalAmounts } from '../liquidity/math.js';
import { LiquidityRejected } from '../liquidity/ports.js';
import type {
  Position,
  Positions,
  RecoveryEffect,
  WalletConfirmation,
  WalletFamily,
  WalletObservation,
  WalletPending,
  WalletQuote,
  WalletQuoteOperation,
  WalletTermsOperation,
  WalletRequest,
  WalletSigning,
} from '../operations/wallet-model.js';
import type { WalletLedger, WalletObservations } from '../operations/wallet-ports.js';
import { divideFloor, NUMERIC_SCALE, numericUnits, plainText, trimmedText } from '../platform/decimal.js';
import { Conflict, InvalidRequest, validateField } from '../platform/errors.js';
import { jsonText } from '../platform/json.js';
import { canonicalInstant, clockNanos, epochNanos, instantText, NANOS_PER_SECOND } from '../platform/time.js';
import { BPS, floorTo, minimumOut, swapOutput, tokenAmount } from '../swaps/math.js';
import type { Confirmation as SwapConfirmation } from '../swaps/model.js';
import { SwapRejected } from '../swaps/ports.js';
import { allocationReleases, allocationView } from './allocations.js';
import { pool as decodePool, holdingView, sameAccount, type PoolContract } from './contracts.js';
import { definitelyRejected, LedgerRejected } from './http.js';
import { verifyForAdmission, type InteractiveTransactions } from './interactive.js';
import {
  createdEvents,
  exercise,
  interfaceView,
  type Command,
  type DisclosedContract,
  type Ledger,
  type History,
  type Transaction,
} from './ledger.js';
import {
  encodeDepositTerms,
  encodeWithdrawalTerms,
  instrumentOf,
  allocationRequestConfirmation as liquidityAllocations,
  liquidityConfirmation,
  recoveryConfirmation,
  recoveryEffect,
  REQUEST_DEPOSIT,
  REQUEST_WITHDRAWAL,
  requireInstruments,
  reserves,
  settlementResult,
  UNIT,
  validateAllocation,
  validateDeposit,
  validateWithdrawal,
  type PoolList,
} from './liquidity-ledger.js';
import {
  AllocationInterface,
  DEX_PACKAGE_ID,
  HoldingInterface,
  isExactly,
  PoolAccess,
  SwapReceipt,
} from './packages.js';
import { basicAccount, requireLiquidityReady, requireReady, type CantonPools, type PoolSnapshot } from './pools.js';
import {
  encodeTerms,
  prepareForWallet,
  RECOVER_ALLOCATIONS,
  REQUEST_SWAP,
  requestConfirmation,
  allocationRequestConfirmation as swapAllocations,
  swapReceipt,
  termsOf,
  withdrawalConfirmation,
  type Signers,
} from './swap-ledger.js';
import { approvedOperations, lpOperations, mergeDisclosures, type CantonTokenRegistry } from './token-registry.js';

type QuoteAmounts<F extends WalletFamily = WalletFamily> = F extends WalletFamily
  ? Omit<
      WalletQuote<F>,
      'quoteId' | 'poolId' | 'poolName' | 'trader' | 'slippageBps' | 'stateId' | 'quoteExpiresAt' | 'settlementDeadline'
    >
  : never;

const QUOTE_LIFETIME = 30n * NANOS_PER_SECOND;
const QUOTE_SETTLEMENT_WINDOW = 600n * NANOS_PER_SECOND;
const MIN_SETTLEMENT_WINDOW = 30n * NANOS_PER_SECOND;
const MAX_SETTLEMENT_WINDOW = 1_800n * NANOS_PER_SECOND;
/** Two Numeric 10 operands and division by 10,000 give the informational fee a scale of 24. */
const FEE_SCALE = 24;
const HISTORY_OUTSIDE_RANGE = 'History begins outside the current ledger range';
const OBSERVATION_BEFORE_CHECKPOINT = 'Observation history ends before the requested checkpoint';
const OBSERVATION_RANGE_ERRORS = new Set([
  'PARTICIPANT_PRUNED_DATA_ACCESSED',
  'PARTICIPANT_DATA_ACCESSED_AFTER_LEDGER_END',
  'OFFSET_AFTER_LEDGER_END',
]);

function observationRangeUnavailable(error: unknown): boolean {
  return error instanceof LedgerRejected && error.code !== undefined && OBSERVATION_RANGE_ERRORS.has(error.code);
}

interface ObservationProgress {
  readonly fingerprint: string;
  readonly through: bigint;
  readonly released: ReadonlySet<string>;
  readonly lastRelease: Pick<Transaction, 'updateId' | 'offset' | 'effectiveAt'> | undefined;
  readonly cancellationReason: string | undefined;
  readonly confirmation: WalletConfirmation | undefined;
}

interface ObservationScope {
  readonly party: string;
  readonly dvv: string;
  end: bigint;
  readonly requests: Map<string, ObservationProgress>;
}

/**
 * Prepares and submits signed swap, deposit and withdrawal requests from durable request records.
 * The wallet workflow dispatches each signed command once. `recover` checks uncertain outcomes in
 * ledger history without resubmitting; expired allocations use a separate signed recovery command.
 * Family modules provide pricing and evidence checks.
 */
export class CantonRequestLedger implements WalletLedger {
  private readonly observationLocks = { swap: new Mutex(), liquidity: new Mutex() };
  private readonly observations: Record<'swap' | 'liquidity', ObservationScope | undefined> = {
    swap: undefined,
    liquidity: undefined,
  };
  private observationEnd: bigint | undefined;
  private observationGeneration = 0;
  private readonly observationSnapshotLock = new Mutex();

  constructor(
    private readonly ledger: Ledger,
    private readonly pools: CantonPools,
    private readonly catalog: PoolList,
    private readonly signers: Signers,
    private readonly interactive: InteractiveTransactions,
    private readonly registry: CantonTokenRegistry,
  ) {}

  offset(): Promise<bigint> {
    return this.ledger.ledgerEnd();
  }

  async requireAccess(caller: Account, poolId: string): Promise<void> {
    const signer = await this.signers.signer(caller);
    const offset = await this.ledger.ledgerEnd();
    await this.pools.access(signer.party.partyId, await this.pools.configurationEvent(poolId, offset), offset);
  }

  async verify(signing: WalletSigning, signature: string, caller: Account): Promise<void> {
    verifyForAdmission(signing, signature, (await this.signers.signer(caller)).party);
  }

  quote<I extends WalletQuoteOperation>(
    operation: I,
    quoteId: string,
    caller: Account,
    accessToken: string,
  ): Promise<WalletQuote<I['family']>>;
  async quote(
    operation: WalletQuoteOperation,
    quoteId: string,
    caller: Account,
    accessToken: string,
  ): Promise<WalletQuote> {
    const { family, input } = operation;
    const party = (await this.signers.signer(caller)).party.partyId;
    const snapshot = await this.pools.observe(input.poolId);
    if (family === 'deposit') requireLiquidityReady(snapshot);
    else requireReady(snapshot);
    await this.pools.access(party, snapshot.configEvent, snapshot.offset);
    const { baseToken, quoteToken, lpToken } = snapshot.pool;
    let amounts: QuoteAmounts;
    if (family === 'swap') {
      const swap = input;
      const baseIn = swap.direction === 'BaseToQuote';
      const inputToken = baseIn ? baseToken : quoteToken;
      const outputToken = baseIn ? quoteToken : baseToken;
      const amount = validateField('amountIn', () => tokenAmount(swap.amountIn, Number(inputToken.decimals), false));
      await this.pools.inputs(party, inputToken.instrument, amount, snapshot.offset, accessToken);
      const base = numericUnits(snapshot.state.baseReserve);
      const quote = numericUnits(snapshot.state.quoteReserve);
      const fee = numericUnits(snapshot.config.feeBps);
      const outputDecimals = Number(outputToken.decimals);
      const expected = swapOutput(baseIn ? base : quote, baseIn ? quote : base, amount, fee, outputDecimals);
      if (expected <= 0n) throw new Conflict('Input produces no output at this token precision', 'AMOUNT_TOO_SMALL');
      amounts = {
        direction: swap.direction,
        inputInstrument: instrumentOf(inputToken),
        outputInstrument: instrumentOf(outputToken),
        amountIn: trimmedText(amount),
        expectedOut: trimmedText(expected),
        feeAmount: plainText(amount * fee, FEE_SCALE),
        minOut: trimmedText(minimumOut(expected, input.slippageBps, outputDecimals)),
      } satisfies QuoteAmounts<'swap'>;
    } else if (family === 'deposit') {
      const deposit = input;
      const maxBase = validateField('maxBaseAmount', () =>
        tokenAmount(deposit.maxBaseAmount, Number(baseToken.decimals), false),
      );
      const maxQuote = validateField('maxQuoteAmount', () =>
        tokenAmount(deposit.maxQuoteAmount, Number(quoteToken.decimals), false),
      );
      await this.pools.inputs(party, baseToken.instrument, maxBase, snapshot.offset, accessToken);
      await this.pools.inputs(party, quoteToken.instrument, maxQuote, snapshot.offset, accessToken);
      const current = reserves(snapshot);
      const initialRatio = numericUnits(snapshot.config.initialRatio);
      const result = depositAmounts(
        maxBase,
        maxQuote,
        initialRatio,
        current.base,
        current.quote,
        current.supply,
        Number(baseToken.decimals),
        Number(quoteToken.decimals),
      );
      const initial = current.supply === 0n;
      const numerator = initial ? initialRatio : current.quote;
      const denominator = (initial ? UNIT : current.base) * BPS;
      const lowerTop = numerator * (BPS - BigInt(input.slippageBps)) * UNIT;
      const upperTop = numerator * (BPS + BigInt(input.slippageBps)) * UNIT;
      const lower = lowerTop / denominator;
      const upper = upperTop / denominator + (upperTop % denominator === 0n ? 0n : 1n);
      amounts = {
        baseInstrument: instrumentOf(baseToken),
        quoteInstrument: instrumentOf(quoteToken),
        lpInstrument: instrumentOf(lpToken),
        mode: initial ? 'INITIAL' : 'PROPORTIONAL',
        maxBaseAmount: trimmedText(maxBase),
        maxQuoteAmount: trimmedText(maxQuote),
        expectedBaseAmount: trimmedText(result.base),
        expectedQuoteAmount: trimmedText(result.quote),
        expectedBaseRefund: trimmedText(result.baseRefund),
        expectedQuoteRefund: trimmedText(result.quoteRefund),
        expectedLpOut: trimmedText(result.lp),
        minLpOut: trimmedText(minimumOut(result.lp, input.slippageBps, NUMERIC_SCALE)),
        minRatio: trimmedText(lower === 0n ? 1n : lower),
        maxRatio: trimmedText(upper),
        initialMinimumLp: initial ? trimmedText(MINIMUM_LIQUIDITY) : null,
      } satisfies QuoteAmounts<'deposit'>;
    } else {
      const withdrawal = input;
      const lp = validateField('lpAmount', () => tokenAmount(withdrawal.lpAmount, NUMERIC_SCALE, false));
      await this.pools.inputs(party, lpToken.instrument, lp, snapshot.offset, accessToken);
      const current = reserves(snapshot);
      const result = withdrawalAmounts(
        lp,
        current.base,
        current.quote,
        current.supply,
        Number(baseToken.decimals),
        Number(quoteToken.decimals),
      );
      amounts = {
        baseInstrument: instrumentOf(baseToken),
        quoteInstrument: instrumentOf(quoteToken),
        lpInstrument: instrumentOf(lpToken),
        lpAmount: trimmedText(lp),
        expectedBaseOut: trimmedText(result.base),
        expectedQuoteOut: trimmedText(result.quote),
        minBaseOut: trimmedText(minimumOut(result.base, input.slippageBps, Number(baseToken.decimals))),
        minQuoteOut: trimmedText(minimumOut(result.quote, input.slippageBps, Number(quoteToken.decimals))),
      } satisfies QuoteAmounts<'withdraw'>;
    }
    const now = clockNanos();
    return {
      quoteId,
      poolId: input.poolId,
      poolName: snapshot.name,
      trader: party,
      ...amounts,
      slippageBps: input.slippageBps,
      stateId: snapshot.stateEvent.contractId,
      quoteExpiresAt: instantText(now + QUOTE_LIFETIME),
      settlementDeadline: instantText(((now + QUOTE_SETTLEMENT_WINDOW) / NANOS_PER_SECOND) * NANOS_PER_SECOND),
    };
  }

  async prepare(
    operation: WalletTermsOperation,
    requestId: string,
    commandId: string,
    caller: Account,
    accessToken: string,
  ): Promise<WalletSigning> {
    const { family, terms } = operation;
    const signer = await this.signers.signer(caller);
    const party = signer.party.partyId;
    if (party !== terms.trader) throw new InvalidRequest('Trader differs from the registered wallet');
    const snapshot = await this.pools.read(terms.poolId);
    if (family === 'swap') requireReady(snapshot);
    else {
      requireLiquidityReady(snapshot);
      requireInstruments(terms, snapshot.pool);
    }
    const access = await this.pools.access(party, snapshot.configEvent, snapshot.offset);
    const now = (clockNanos() / 1_000n) * 1_000n;
    const deadline = epochNanos(terms.settlementDeadline);
    if (deadline < now + MIN_SETTLEMENT_WINDOW || deadline > now + MAX_SETTLEMENT_WINDOW) {
      throw new InvalidRequest(
        'Settlement deadline must have thirty seconds to thirty minutes remaining when the server prepares the transaction; use the quote deadline or allow time for network and preparation delays',
        'settlementDeadline',
      );
    }
    let command: Command;
    let tokenDisclosures: readonly DisclosedContract[];
    if (family === 'swap') {
      const swap = terms;
      const baseIn = swap.direction === 'BaseToQuote';
      const inputToken = baseIn ? snapshot.pool.baseToken : snapshot.pool.quoteToken;
      const outputToken = baseIn ? snapshot.pool.quoteToken : snapshot.pool.baseToken;
      const amount = validateField('amountIn', () => tokenAmount(swap.amountIn, Number(inputToken.decimals), false));
      const minimum = validateField('minOut', () => tokenAmount(swap.minOut, Number(outputToken.decimals), true));
      const inputs = await this.pools.inputs(party, inputToken.instrument, amount, snapshot.offset, accessToken);
      const requested = encodeTerms({
        requestId,
        direction: swap.direction,
        amountIn: amount,
        minOut: minimum,
        settlementDeadline: swap.settlementDeadline,
      });
      const input = await approvedOperations(this.registry, inputToken);
      const output = await approvedOperations(this.registry, outputToken);
      command = exercise(PoolAccess, access.contractId, REQUEST_SWAP, {
        configCid: snapshot.configEvent.contractId,
        terms: requested,
        requestedAt: instantText(now),
        inputHoldingCids: inputs,
        inputAllocationArgs: input.allocation.extraArgs,
        outputAllocationArgs: output.allocation.extraArgs,
      });
      tokenDisclosures = [
        ...input.allocation.disclosures,
        ...output.allocation.disclosures,
        ...input.settlement.disclosures,
        ...output.settlement.disclosures,
      ];
    } else {
      const operations = await this.operations(snapshot);
      const current = reserves(snapshot);
      const { baseToken, quoteToken, lpToken } = snapshot.pool;
      let holdings: Record<string, unknown>;
      let encodedTerms: Record<string, unknown>;
      let choice: string;
      if (family === 'deposit') {
        validateDeposit(snapshot, terms, current.base, current.quote, current.supply);
        const baseInputs = await this.pools.inputs(
          party,
          baseToken.instrument,
          numericUnits(terms.maxBaseAmount),
          snapshot.offset,
          accessToken,
        );
        const quoteInputs = await this.pools.inputs(
          party,
          quoteToken.instrument,
          numericUnits(terms.maxQuoteAmount),
          snapshot.offset,
          accessToken,
        );
        holdings = { baseHoldingCids: baseInputs, quoteHoldingCids: quoteInputs };
        encodedTerms = encodeDepositTerms(requestId, terms);
        choice = REQUEST_DEPOSIT;
      } else {
        validateWithdrawal(snapshot, terms, current.base, current.quote, current.supply);
        const inputs = await this.pools.inputs(
          party,
          lpToken.instrument,
          numericUnits(terms.lpAmount),
          snapshot.offset,
          accessToken,
        );
        holdings = { lpHoldingCids: inputs };
        encodedTerms = encodeWithdrawalTerms(requestId, terms);
        choice = REQUEST_WITHDRAWAL;
      }
      command = exercise(PoolAccess, access.contractId, choice, {
        configCid: snapshot.configEvent.contractId,
        terms: encodedTerms,
        requestedAt: instantText(now),
        ...holdings,
        baseAllocationArgs: operations.args.baseAllocationArgs,
        quoteAllocationArgs: operations.args.quoteAllocationArgs,
        lpAllocationArgs: operations.args.lpAllocationArgs,
      });
      tokenDisclosures = operations.disclosures;
    }
    const disclosures = await this.pools.requestDisclosures(snapshot.poolEvent, snapshot.configEvent, tokenDisclosures);
    return {
      ...(await prepareForWallet(this.interactive, commandId, signer, accessToken, command, disclosures, now)),
      recoveryEffects: [],
    };
  }

  submit<F extends WalletFamily>(
    pending: WalletPending<F>,
    caller: Account,
    accessToken: string,
  ): Promise<WalletConfirmation<F>> {
    return this.execute(pending, caller, accessToken);
  }

  executeRecovery<F extends WalletFamily>(
    pending: WalletPending<F>,
    caller: Account,
    accessToken: string,
  ): Promise<WalletConfirmation<F>> {
    return this.execute(pending, caller, accessToken);
  }

  private async execute<F extends WalletFamily>(
    pending: WalletPending<F>,
    caller: Account,
    accessToken: string,
  ): Promise<WalletConfirmation<F>> {
    const signer = await this.signers.signer(caller);
    if (pending.signature === null) throw new Error('A dispatched preparation has no signature');
    let tx: Transaction;
    try {
      tx = await this.interactive.execute(
        pending.commandId,
        pending.signing,
        pending.signature,
        signer.party,
        accessToken,
        signer.userId,
      );
    } catch (error) {
      if (definitelyRejected(error)) throw this.rejection(pending.request.family, 'LEDGER_REJECTED');
      throw error;
    }
    const dvv = await this.pools.dvv();
    const found =
      pending.action === 'SUBMIT'
        ? await this.confirmation(tx, pending.request)
        : this.releases(
            await this.ledger.transactions(pending.beginOffset, await this.ledger.primaryParty(), [dvv]),
            pending.request,
            dvv,
            tx.offset,
          );
    if (!found) {
      throw new Error(
        pending.request.family === 'swap'
          ? 'Submitted transaction lacks expected swap evidence'
          : 'Submitted transaction lacks expected liquidity evidence',
      );
    }
    return found as WalletConfirmation<F>;
  }

  async recover<F extends WalletFamily>(pending: WalletPending<F>): Promise<WalletConfirmation<F> | undefined> {
    const dvv = await this.pools.dvv();
    const history = await this.ledger.history(pending.beginOffset, await this.ledger.primaryParty(), [dvv]);
    let found: WalletConfirmation | undefined;
    if (pending.action === 'RECOVER') {
      found = this.releases(history.transactions, pending.request, dvv, history.endOffset) as
        WalletConfirmation | undefined;
    } else {
      const pool = decodePool(
        (await this.pools.poolEvent(pending.request.terms.poolId, history.endOffset)).createArgument,
      );
      // Decode signed swap amounts once before matching candidate transactions.
      const swap =
        pending.request.family === 'swap'
          ? {
              poolCid: pending.request.terms.poolId,
              trader: pending.request.terms.trader,
              terms: termsOf(pending.request.terms, pending.request.requestId),
            }
          : undefined;
      for (const tx of history.transactions) {
        found =
          (await this.confirmation(tx, pending.request, pool)) ??
          (pending.request.family === 'swap' && swap
            ? this.swapConfirmation(swapAllocations(tx, swap, pool))
            : pending.request.family !== 'swap'
              ? (liquidityAllocations(tx, pending.request, pool) as WalletConfirmation | undefined)
              : undefined);
        if (found) break;
      }
    }
    if (found) return found as WalletConfirmation<F>;
    if (history.recordTime !== undefined && epochNanos(history.recordTime) > epochNanos(pending.signing.expiresAt)) {
      throw this.rejection(pending.request.family, 'PREPARATION_EXPIRED');
    }
    return undefined;
  }

  /** Keeps bounded completion evidence for the entire tracked family and reads only its new intervals. */
  observeMany(
    family: 'swap' | 'liquidity',
    pending: readonly WalletObservation[],
    requestedEnd?: bigint,
  ): Promise<WalletObservations> {
    return this.observationLocks[family].runExclusive(() => this.observeTracked(family, pending, requestedEnd));
  }

  private observationSnapshot(requestedEnd?: bigint): Promise<{ readonly end: bigint; readonly generation: number }> {
    return this.observationSnapshotLock.runExclusive(async () => {
      const currentEnd = await this.ledger.ledgerEnd();
      if (this.observationEnd !== undefined && currentEnd < this.observationEnd) {
        // A rollback invalidates partial evidence too, even when its request cursor is older.
        this.observations.swap = undefined;
        this.observations.liquidity = undefined;
        this.observationGeneration += 1;
      }
      this.observationEnd = currentEnd;
      const end = requestedEnd ?? currentEnd;
      if (currentEnd < end) throw new Error(OBSERVATION_BEFORE_CHECKPOINT);
      return { end, generation: this.observationGeneration };
    });
  }

  private async observeTracked(
    family: 'swap' | 'liquidity',
    pending: readonly WalletObservation[],
    requestedEnd: bigint | undefined,
  ): Promise<WalletObservations> {
    const results = new Map<string, PromiseSettledResult<WalletConfirmation | undefined>>();
    if (pending.length === 0) {
      this.observations[family] = undefined;
      return results;
    }
    if (requestedEnd !== undefined && requestedEnd < 0n) throw new Error('Observation checkpoint must be non-negative');
    const candidates = pending.filter((work) => {
      if (work.beginOffset >= 0n && (work.request.family === 'swap' ? 'swap' : 'liquidity') === family) return true;
      results.set(work.preparationId, {
        status: 'rejected',
        reason: new Error(HISTORY_OUTSIDE_RANGE),
      });
      return false;
    });
    if (candidates.length === 0) return results;
    let end: bigint;
    let generation: number;
    try {
      ({ end, generation } = await this.observationSnapshot(requestedEnd));
    } catch (reason) {
      for (const work of candidates) results.set(work.preparationId, { status: 'rejected', reason });
      return results;
    }
    const eligible = candidates.filter((work) => {
      if (work.beginOffset <= end) return true;
      results.set(work.preparationId, { status: 'rejected', reason: new Error(HISTORY_OUTSIDE_RANGE) });
      return false;
    });
    if (eligible.length === 0) return results;
    const requireCurrentGeneration = () => {
      if (generation !== this.observationGeneration) throw new Error(OBSERVATION_BEFORE_CHECKPOINT);
    };
    const dvv = await this.pools.dvv();
    const party = await this.ledger.primaryParty();
    requireCurrentGeneration();
    let scope = this.observations[family];
    if (!scope || scope.party !== party || scope.dvv !== dvv) {
      scope = { party, dvv, end, requests: new Map() };
      this.observations[family] = scope;
    }
    // A queued older call must not erase a newer cursor or retire its tracked requests.
    if (scope.end > end) {
      const reason = new Error('Observation checkpoint precedes the last requested snapshot');
      for (const work of eligible) results.set(work.preparationId, { status: 'rejected', reason });
      return results;
    }
    scope.end = end;
    const tracked = new Set(pending.map((work) => work.preparationId));
    for (const id of scope.requests.keys()) if (!tracked.has(id)) scope.requests.delete(id);
    for (const id of results.keys()) scope.requests.delete(id);
    const changed: { work: WalletObservation; progress: ObservationProgress }[] = [];
    for (const work of eligible) {
      const { request } = work;
      const fingerprint = jsonText([
        work.beginOffset,
        request.family,
        request.requestId,
        request.terms,
        request.allocationCids,
      ]);
      let progress = scope.requests.get(work.preparationId);
      if (progress && progress.fingerprint !== fingerprint) {
        scope.requests.delete(work.preparationId);
        progress = undefined;
      }
      if (progress?.through === end || progress?.confirmation?.status === 'SETTLED') {
        results.set(work.preparationId, { status: 'fulfilled', value: progress.confirmation });
      } else {
        changed.push({
          work,
          progress: progress ?? {
            fingerprint,
            through: work.beginOffset,
            released: new Set(),
            lastRelease: undefined,
            cancellationReason: undefined,
            confirmation: undefined,
          },
        });
      }
    }
    const [first] = changed;
    if (!first) return results;
    const begin = changed.reduce(
      (minimum, { progress }) => (progress.through < minimum ? progress.through : minimum),
      first.progress.through,
    );
    const histories = new Map<bigint, Promise<History>>();
    const historyFrom = (cursor: bigint): Promise<History> => {
      let history = histories.get(cursor);
      if (!history) {
        history = this.ledger.observationHistory(cursor, party, [dvv], end);
        histories.set(cursor, history);
      }
      return history;
    };
    let shared: History | undefined;
    try {
      shared = await historyFrom(begin);
    } catch (error) {
      requireCurrentGeneration();
      if (!observationRangeUnavailable(error)) {
        for (const { work } of changed) results.set(work.preparationId, { status: 'rejected', reason: error });
        return results;
      }
      // An unavailable old range must not prevent newer requests from making progress.
    }
    requireCurrentGeneration();
    if (shared && shared.endOffset < end) {
      const reason = new Error(OBSERVATION_BEFORE_CHECKPOINT);
      for (const { work } of changed) results.set(work.preparationId, { status: 'rejected', reason });
      return results;
    }
    let unavailable: { error: unknown } | undefined;
    const intervals = new Map<bigint, readonly Transaction[]>();
    const cursorUses = new Map<bigint, number>();
    for (const { progress } of changed) {
      cursorUses.set(progress.through, (cursorUses.get(progress.through) ?? 0) + 1);
    }
    for (const { work, progress } of changed) {
      requireCurrentGeneration();
      try {
        if (unavailable) throw unavailable.error;
        let history = shared;
        if (!history) {
          try {
            history = await historyFrom(progress.through);
          } catch (error) {
            if (!observationRangeUnavailable(error)) unavailable = { error };
            throw error;
          }
        }
        requireCurrentGeneration();
        if (history.endOffset < end) {
          unavailable = { error: new Error(OBSERVATION_BEFORE_CHECKPOINT) };
          throw unavailable.error;
        }
        if (progress.through > history.endOffset) throw new Error(HISTORY_OUTSIDE_RANGE);
        let transactions = intervals.get(progress.through);
        if (!transactions) {
          transactions = history.transactions.filter((tx) => tx.offset > progress.through);
        }
        if ((cursorUses.get(progress.through) ?? 1) > 1) intervals.set(progress.through, transactions);
        const next = this.observation(work, transactions, dvv, progress, history.endOffset);
        scope.requests.set(work.preparationId, next);
        results.set(work.preparationId, {
          status: 'fulfilled',
          value: next.confirmation,
        });
      } catch (error) {
        results.set(work.preparationId, { status: 'rejected', reason: error });
      } finally {
        const remaining = (cursorUses.get(progress.through) ?? 1) - 1;
        if (remaining > 0) cursorUses.set(progress.through, remaining);
        else {
          cursorUses.delete(progress.through);
          histories.delete(progress.through);
          intervals.delete(progress.through);
        }
      }
    }
    requireCurrentGeneration();
    return results;
  }

  private observation(
    pending: WalletObservation,
    history: readonly Transaction[],
    dvv: string,
    progress: ObservationProgress,
    through: bigint,
  ): ObservationProgress {
    const request = pending.request;
    const [input, output] = request.family === 'swap' ? request.allocationCids : [];
    for (const tx of history) {
      if (request.family !== 'swap') {
        const result = settlementResult(tx, request);
        if (result) return { ...progress, through, confirmation: this.settled(tx, request, result) };
        continue;
      }
      for (const event of createdEvents(tx)) {
        if (!isExactly(event.templateId, SwapReceipt)) continue;
        const receipt = swapReceipt(event.createArgument);
        if (
          receipt.inputAllocation === input &&
          receipt.outputAllocation === output &&
          receipt.terms.requestId === request.requestId &&
          receipt.trader === request.terms.trader &&
          receipt.poolCid === request.terms.poolId
        ) {
          return {
            ...progress,
            through,
            confirmation: this.settled(tx, request, { amountOut: trimmedText(receipt.amountOut) }),
          };
        }
      }
    }
    // Receipt precedence is intentional: malformed release evidence cannot hide a later receipt.
    let released = progress.released;
    let lastRelease = progress.lastRelease;
    let cancellationReason = progress.cancellationReason;
    const ids = new Set(request.allocationCids);
    const expected = request.family === 'swap' ? 2 : 3;
    if (ids.size === expected && request.allocationCids.length === expected) {
      const release = allocationReleases(
        history,
        request.allocationCids.filter((id) => !released.has(id)),
        request.terms.trader,
        [dvv],
      );
      released = new Set(request.allocationCids.filter((id) => !release.remaining.includes(id)));
      if (release.transaction) {
        const { updateId, offset, effectiveAt } = release.transaction;
        lastRelease = { updateId, offset, effectiveAt };
      }
      cancellationReason = release.cancellationReason ?? cancellationReason;
    }
    const confirmation: WalletConfirmation | undefined =
      released.size === expected && lastRelease
        ? {
            status: cancellationReason ? 'CANCELLED' : request.family === 'swap' ? 'WITHDRAWN' : 'RECOVERED',
            allocationCids: request.allocationCids,
            result: null,
            updateId: lastRelease.updateId,
            offset: lastRelease.offset,
            confirmedAt: canonicalInstant(lastRelease.effectiveAt),
            ...(cancellationReason ? { cancellationReason } : {}),
          }
        : undefined;
    return { ...progress, through, released, lastRelease, cancellationReason, confirmation };
  }

  async prepareRecovery<F extends WalletFamily>(
    commandId: string,
    request: WalletRequest<F>,
    caller: Account,
    accessToken: string,
  ): Promise<WalletSigning> {
    const signer = await this.signers.signer(caller);
    const party = signer.party.partyId;
    if (party !== request.terms.trader) throw new InvalidRequest('Trader differs from the registered wallet');
    const swap = request.family === 'swap';
    const unavailable = swap ? 'WITHDRAWAL_NOT_AVAILABLE' : 'RECOVERY_NOT_AVAILABLE';
    if (
      (swap ? request.allocationCids.length === 0 : request.allocationCids.length !== 3) ||
      clockNanos() <= epochNanos(request.terms.settlementDeadline)
    ) {
      throw new Conflict(
        swap
          ? 'Withdrawals are available after the settlement deadline'
          : 'Recovery is available after the settlement deadline',
        unavailable,
      );
    }
    const offset = await this.ledger.ledgerEnd();
    const poolEvent = await this.pools.poolEvent(request.terms.poolId, offset);
    const configEvent = await this.pools.configurationEvent(poolEvent.contractId, offset);
    const access = await this.pools.access(party, configEvent, offset);
    const pool = decodePool(poolEvent.createArgument);
    const remaining = (await this.ledger.activeInterfaceContracts(pool.dvv, AllocationInterface, offset)).filter(
      (event) => request.allocationCids.includes(event.contractId),
    );
    if (remaining.length === 0) {
      throw new Conflict(
        swap
          ? 'No active allocations remain; refresh the swap status'
          : 'No active allocations remain; refresh the request',
        unavailable,
      );
    }
    const withdrawals: Record<string, unknown>[] = [];
    const tokenDisclosures: DisclosedContract[] = [];
    const effects: RecoveryEffect[] = [];
    for (const event of remaining) {
      const index = request.allocationCids.indexOf(event.contractId);
      if (request.family !== 'swap') validateAllocation(event, request, pool, index);
      const context =
        request.family !== 'swap' && index === 2
          ? await this.registry.registeredFactory(pool.lpToken.instrument.admin, pool.lpToken.allocationFactory)
          : await this.registry.withdraw(allocationView(event).allocation.admin, event.contractId);
      withdrawals.push({ allocationCid: event.contractId, extraArgs: context.extraArgs });
      tokenDisclosures.push(...context.disclosures);
      if (request.family !== 'swap') effects.push(recoveryEffect(event.contractId, request, pool, index));
    }
    const command = exercise(PoolAccess, access.contractId, RECOVER_ALLOCATIONS, {
      configCid: configEvent.contractId,
      withdrawals,
    });
    const disclosures = await this.pools.requestDisclosures(poolEvent, configEvent, tokenDisclosures);
    const prepared = await prepareForWallet(
      this.interactive,
      commandId,
      signer,
      accessToken,
      command,
      disclosures,
      clockNanos(),
    );
    return { ...prepared, recoveryEffects: effects };
  }

  async positions(caller: Account, accessToken: string): Promise<Positions> {
    const trader = (await this.signers.signer(caller)).party.partyId;
    const offset = await this.ledger.ledgerEnd();
    const holdings = (
      await this.ledger
        .forCaller(accessToken)
        .activeInterfaceContracts(trader, HoldingInterface, offset, { includeCreatedEventBlob: false })
    )
      .map((event) => holdingView(interfaceView(event, HoldingInterface)))
      .filter((holding) => sameAccount(holding.account, basicAccount(trader)));
    const balances = new Map<string, { available: bigint; allocated: bigint }>();
    for (const holding of holdings) {
      const key = jsonText([holding.instrumentId.admin, holding.instrumentId.id]);
      const balance = balances.get(key) ?? { available: 0n, allocated: 0n };
      if (holding.locked) balance.allocated += numericUnits(holding.amount);
      else balance.available += numericUnits(holding.amount);
      balances.set(key, balance);
    }
    const items: Position[] = [];
    const observed = this.pools.observeAt(offset);
    for (const detail of await this.catalog.pools(DEX_PACKAGE_ID)) {
      const value = await observed.pool(detail.poolId);
      const lpInstrument = instrumentOf(value.lpToken);
      const { available, allocated } = balances.get(jsonText([lpInstrument.admin, lpInstrument.id])) ?? {
        available: 0n,
        allocated: 0n,
      };
      const total = available + allocated;
      if (total === 0n) continue;
      const snapshot = await observed.read(detail.poolId);
      const { base, quote, supply } = reserves(snapshot);
      if (supply <= 0n) throw new Error('LP holdings exist without supply');
      items.push({
        poolId: detail.poolId,
        poolName: detail.name,
        baseInstrument: instrumentOf(snapshot.pool.baseToken),
        quoteInstrument: instrumentOf(snapshot.pool.quoteToken),
        lpInstrument,
        availableLp: trimmedText(available),
        allocatedLp: trimmedText(allocated),
        totalLp: trimmedText(total),
        lpTokenSupply: trimmedText(supply),
        share: trimmedText(divideFloor(total, supply)),
        baseValue: trimmedText(floorTo((total * base) / supply, Number(snapshot.pool.baseToken.decimals))),
        quoteValue: trimmedText(floorTo((total * quote) / supply, Number(snapshot.pool.quoteToken.decimals))),
      });
    }
    return { items, asOfOffset: offset };
  }

  async operations(snapshot: PoolSnapshot) {
    const base = await approvedOperations(this.registry, snapshot.pool.baseToken);
    const quote = await approvedOperations(this.registry, snapshot.pool.quoteToken);
    const lp = await lpOperations(this.registry, snapshot.pool.lpToken);
    return {
      args: {
        baseAllocationArgs: base.allocation.extraArgs,
        quoteAllocationArgs: quote.allocation.extraArgs,
        lpAllocationArgs: lp.allocation.extraArgs,
        baseSettlementArgs: base.settlement.extraArgs,
        quoteSettlementArgs: quote.settlement.extraArgs,
        lpSettlementArgs: lp.settlement.extraArgs,
      },
      disclosures: mergeDisclosures(
        [base, quote, lp].flatMap(({ allocation, settlement }) => [
          ...allocation.disclosures,
          ...settlement.disclosures,
        ]),
      ),
    };
  }

  private async confirmation(tx: Transaction, request: WalletRequest, knownPool?: PoolContract) {
    if (request.family !== 'swap')
      return liquidityConfirmation(this.pools, tx, request) as Promise<WalletConfirmation | undefined>;
    const pool = knownPool ?? decodePool((await this.pools.poolEvent(request.terms.poolId, tx.offset)).createArgument);
    return this.swapConfirmation(requestConfirmation(tx, request, pool));
  }

  private releases(history: readonly Transaction[], request: WalletRequest, dvv: string, through: bigint) {
    return request.family === 'swap'
      ? this.swapConfirmation(
          withdrawalConfirmation(
            history,
            { allocationCids: request.allocationCids, trader: request.terms.trader },
            through,
            [dvv],
          ),
        )
      : recoveryConfirmation(history, request, dvv);
  }

  private swapConfirmation(found: SwapConfirmation | undefined): WalletConfirmation<'swap'> | undefined {
    if (!found) return undefined;
    const { amountOut, ...confirmation } = found;
    return { ...confirmation, result: amountOut === null ? null : { amountOut } };
  }

  private settled(tx: Transaction, request: WalletRequest, result: NonNullable<WalletConfirmation['result']>) {
    return {
      status: 'SETTLED',
      allocationCids: request.allocationCids,
      result,
      updateId: tx.updateId,
      offset: tx.offset,
      confirmedAt: canonicalInstant(tx.effectiveAt),
    } as WalletConfirmation;
  }

  private rejection(family: WalletFamily, code: 'LEDGER_REJECTED' | 'PREPARATION_EXPIRED') {
    return code === 'PREPARATION_EXPIRED'
      ? family === 'swap'
        ? new SwapRejected(code, 'The signed transaction expired without committing')
        : new LiquidityRejected(code, 'The signed transaction expired without committing')
      : family === 'swap'
        ? new SwapRejected(code, 'Canton rejected the signed transaction')
        : new LiquidityRejected(code, 'Canton rejected the signed liquidity transaction');
  }
}
