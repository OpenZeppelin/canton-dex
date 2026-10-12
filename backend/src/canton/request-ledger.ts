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
import { Conflict, InvalidRequest } from '../platform/errors.js';
import { canonicalInstant, clockNanos, epochNanos, instantText, NANOS_PER_SECOND } from '../platform/time.js';
import { BPS, floorTo, minimumOut, swapOutput, tokenAmount } from '../swaps/math.js';
import type { Confirmation as SwapConfirmation } from '../swaps/model.js';
import { SwapRejected } from '../swaps/ports.js';
import { sameInstrument } from '../tokens/model.js';
import { allocationView } from './allocations.js';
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
import { approvedOperations, mergeDisclosures, type CantonTokenRegistry } from './token-registry.js';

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

/**
 * Prepares and submits signed swap, deposit and withdrawal requests from durable request records.
 * The wallet workflow dispatches each signed command once. `recover` checks uncertain outcomes in
 * ledger history without resubmitting; expired allocations use a separate signed recovery command.
 * Family modules provide pricing and evidence checks.
 */
export class CantonRequestLedger implements WalletLedger {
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
    const snapshot = await this.pools.read(input.poolId);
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
      const amount = tokenAmount(swap.amountIn, Number(inputToken.decimals), false);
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
      const maxBase = tokenAmount(deposit.maxBaseAmount, Number(baseToken.decimals), false);
      const maxQuote = tokenAmount(deposit.maxQuoteAmount, Number(quoteToken.decimals), false);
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
      const lp = tokenAmount(withdrawal.lpAmount, NUMERIC_SCALE, false);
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
        family === 'swap'
          ? 'Settlement deadline must be between thirty seconds and thirty minutes away'
          : 'Settlement deadline must be thirty seconds to thirty minutes away',
      );
    }
    let command: Command;
    let tokenDisclosures: readonly DisclosedContract[];
    if (family === 'swap') {
      const swap = terms;
      const baseIn = swap.direction === 'BaseToQuote';
      const inputToken = baseIn ? snapshot.pool.baseToken : snapshot.pool.quoteToken;
      const outputToken = baseIn ? snapshot.pool.quoteToken : snapshot.pool.baseToken;
      const amount = tokenAmount(swap.amountIn, Number(inputToken.decimals), false);
      const minimum = tokenAmount(swap.minOut, Number(outputToken.decimals), true);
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

  /** Shares this pass's history while preserving each request's range and decoding failures. */
  async observeMany(pending: readonly WalletObservation[], requestedEnd: bigint): Promise<WalletObservations> {
    const results = new Map<string, PromiseSettledResult<WalletConfirmation | undefined>>();
    const eligible = pending.filter((work) => {
      if (work.beginOffset >= 0n) return true;
      results.set(work.preparationId, {
        status: 'rejected',
        reason: new Error(HISTORY_OUTSIDE_RANGE),
      });
      return false;
    });
    const [first] = eligible;
    if (!first) return results;
    const begin = eligible.reduce(
      (minimum, work) => (work.beginOffset < minimum ? work.beginOffset : minimum),
      first.beginOffset,
    );
    const dvv = await this.pools.dvv();
    const party = await this.ledger.primaryParty();
    let shared: History | undefined;
    try {
      shared = await this.ledger.observationHistory(begin, party, [dvv]);
    } catch (error) {
      if (!observationRangeUnavailable(error)) throw error;
      // An unavailable old range must not prevent newer requests from making progress.
    }
    if (shared && shared.endOffset < requestedEnd) throw new Error(OBSERVATION_BEFORE_CHECKPOINT);
    let unavailable: { error: unknown } | undefined;
    for (const work of eligible) {
      try {
        if (unavailable) throw unavailable.error;
        let history = shared;
        if (!history) {
          if (work.beginOffset > requestedEnd) throw new Error(HISTORY_OUTSIDE_RANGE);
          try {
            history = await this.ledger.observationHistory(work.beginOffset, party, [dvv]);
          } catch (error) {
            if (!observationRangeUnavailable(error)) unavailable = { error };
            throw error;
          }
        }
        if (history.endOffset < requestedEnd) {
          unavailable = { error: new Error(OBSERVATION_BEFORE_CHECKPOINT) };
          throw unavailable.error;
        }
        if (work.beginOffset > history.endOffset) throw new Error(HISTORY_OUTSIDE_RANGE);
        results.set(work.preparationId, {
          status: 'fulfilled',
          value: this.observation(
            work,
            history.transactions.filter((tx) => tx.offset > work.beginOffset),
            dvv,
          ),
        });
      } catch (error) {
        results.set(work.preparationId, { status: 'rejected', reason: error });
      }
    }
    return results;
  }

  private observation<F extends WalletFamily>(
    pending: WalletObservation<F>,
    history: readonly Transaction[],
    dvv: string,
  ): WalletConfirmation<F> | undefined {
    const request = pending.request;
    const [input, output] = request.family === 'swap' ? request.allocationCids : [];
    for (const tx of history) {
      if (request.family !== 'swap') {
        const result = settlementResult(tx, request);
        if (result) return this.settled(tx, request, result) as WalletConfirmation<F>;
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
          return this.settled(tx, request, { amountOut: trimmedText(receipt.amountOut) }) as WalletConfirmation<F>;
        }
      }
    }
    return this.releases(history, request, dvv, history.at(-1)?.offset ?? pending.beginOffset) as
      WalletConfirmation<F> | undefined;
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
      const context = await this.registry.withdraw(allocationView(event).allocation.admin, event.contractId);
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
    const items: Position[] = [];
    const observed = this.pools.observeAt(offset);
    for (const detail of await this.catalog.pools(DEX_PACKAGE_ID)) {
      const value = await observed.pool(detail.poolId);
      const lpInstrument = instrumentOf(value.lpToken);
      let available = 0n;
      let allocated = 0n;
      for (const holding of holdings) {
        if (!sameInstrument(holding.instrumentId, lpInstrument)) continue;
        if (holding.locked) allocated += numericUnits(holding.amount);
        else available += numericUnits(holding.amount);
      }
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
    const lp = await approvedOperations(this.registry, snapshot.pool.lpToken);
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
