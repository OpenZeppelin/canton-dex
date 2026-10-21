import { randomUUID } from 'node:crypto';
import type { FastifyBaseLogger } from 'fastify';
import { Value } from 'typebox/value';
import { requireRole, type Account } from '../iam/accounts.js';
import { compareDecimal, plainAmount, trimmedText } from '../platform/decimal.js';
import { CodedFailure, Conflict, InvalidRequest, validateField } from '../platform/errors.js';
import { jsonText } from '../platform/json.js';
import { clockNanos, epochNanos, instantText, NANOS_PER_MICRO } from '../platform/time.js';
import type { PoolTrading } from '../pools/ports.js';
import { HASH_ENCODING, requireSignable, requireSignatureEncoding } from '../tokens/model.js';
import {
  DepositTerms,
  MAX_SLIPPAGE_BPS,
  SwapTerms,
  WithdrawalTerms,
  type Submission,
  type WalletActivity,
  type WalletApprovalOperation,
  type WalletFamily,
  type WalletObservation,
  type WalletPending,
  type WalletPreparation,
  type WalletQuote,
  type WalletQuoteOperation,
  type WalletQuoteRecord,
  type WalletTermsOperation,
  type WalletRequest,
  type WalletTerms,
} from './wallet-model.js';
import { WalletRejected, type WalletLedger, type WalletObservations, type WalletProgress } from './wallet-ports.js';
import type { WorkflowOperatorScope } from './scope.js';

const FEE_AMOUNT = /^(?:0|[1-9][0-9]{0,27})(?:\.([0-9]{1,14}))?$/;

function minimum(value: string, expected: string, field: string): string {
  const amount = validateField(field, () => plainAmount(value, true));
  if (amount > plainAmount(expected, false))
    throw new CodedFailure(400, 'MINIMUM_OUTPUT_EXCEEDS_QUOTE', 'Minimum output exceeds quoted output');
  return trimmedText(amount);
}

/**
 * Validates approved limits and the deadline, then keeps the stored terms schema's fields.
 * Quote IDs, state IDs, slippage and quote expiry stay outside the terms.
 */
function approve(operation: WalletApprovalOperation, quote: WalletQuote): WalletTermsOperation {
  const { family, input } = operation;
  if (input.settlementDeadline % NANOS_PER_MICRO !== 0n) {
    throw new InvalidRequest('Settlement deadline must use microsecond precision', 'settlementDeadline');
  }
  let limits: object;
  if (family === 'swap' && 'expectedOut' in quote) {
    limits = { minOut: minimum(input.minOut, quote.expectedOut, 'minOut') };
  } else if (family === 'deposit' && 'expectedLpOut' in quote) {
    const minLpOut = minimum(input.minLpOut, quote.expectedLpOut, 'minLpOut');
    const minRatio = validateField('minRatio', () => plainAmount(input.minRatio, false));
    const maxRatio = validateField('maxRatio', () => plainAmount(input.maxRatio, false));
    if (minRatio > maxRatio) {
      throw new InvalidRequest('Minimum ratio exceeds maximum ratio', 'minRatio');
    }
    limits = {
      minLpOut,
      minRatio: trimmedText(minRatio),
      maxRatio: trimmedText(maxRatio),
    };
  } else if (family === 'withdraw' && 'expectedBaseOut' in quote) {
    limits = {
      minBaseOut: minimum(input.minBaseOut, quote.expectedBaseOut, 'minBaseOut'),
      minQuoteOut: minimum(input.minQuoteOut, quote.expectedQuoteOut, 'minQuoteOut'),
    };
  } else throw new Error('Approval differs from its quote family');
  if (input.settlementDeadline > epochNanos(quote.settlementDeadline)) {
    throw new InvalidRequest("Deadline exceeds quote's supported window", 'settlementDeadline');
  }
  const values = { ...quote, ...limits, settlementDeadline: instantText(input.settlementDeadline) };
  if (family === 'swap') return { family, terms: Value.Decode(SwapTerms, values) };
  if (family === 'deposit') return { family, terms: Value.Decode(DepositTerms, values) };
  return { family, terms: Value.Decode(WithdrawalTerms, values) };
}

function sameTerms(request: WalletRequest, terms: WalletTerms): void {
  const same =
    request.family === 'swap' && 'minOut' in terms
      ? plainAmount(request.terms.minOut, true) === plainAmount(terms.minOut, true) &&
        epochNanos(request.terms.settlementDeadline) === epochNanos(terms.settlementDeadline)
      : jsonText(request.terms) === jsonText(terms);
  if (!same)
    throw new Conflict(
      request.family === 'swap'
        ? 'This quote was already prepared with different approved terms'
        : 'This quote was already prepared with different terms',
      'IDEMPOTENCY_CONFLICT',
    );
}

function preparation<F extends WalletFamily>(pending: WalletPending<F>): WalletPreparation<F> {
  const { signing } = pending;
  return {
    family: pending.request.family,
    preparationId: pending.preparationId,
    requestId: pending.request.requestId,
    action: pending.action,
    terms: pending.request.terms,
    preparedTransactionHash: signing.preparedTransactionHash,
    hashEncoding: HASH_ENCODING,
    hashingSchemeVersion: signing.hashingSchemeVersion,
    partyId: signing.partyId,
    publicKeyFingerprint: signing.publicKeyFingerprint,
    expiresAt: signing.expiresAt,
    recoveryEffects: signing.recoveryEffects,
  } as WalletPreparation<F>;
}

function requireUnfinishedRecovery(request: WalletRequest): void {
  if (['SETTLED', 'WITHDRAWN', 'RECOVERED', 'CANCELLED', 'FAILED'].includes(request.status)) {
    const swap = request.family === 'swap';
    throw new Conflict(
      swap ? 'The swap is already complete' : 'The request is already complete',
      swap ? 'WITHDRAWAL_UNAVAILABLE' : 'RECOVERY_UNAVAILABLE',
    );
  }
}

/**
 * Quotes and prepares wallet requests. Verifies and persists signatures before submitting signed
 * transactions, and reconciles ledger evidence.
 */
export class WalletWorkflow {
  constructor(
    private readonly store: WalletProgress,
    private readonly ledger: WalletLedger,
    private readonly pools: PoolTrading,
    private readonly log: Pick<FastifyBaseLogger, 'warn'>,
    private readonly clock: () => bigint = clockNanos,
    private readonly scope?: WorkflowOperatorScope,
  ) {}

  quote<I extends WalletQuoteOperation>(
    operation: I,
    caller: Account,
    token: string,
  ): Promise<WalletQuote<I['family']>>;
  async quote(operation: WalletQuoteOperation, caller: Account, token: string): Promise<WalletQuote> {
    const { family, input } = operation;
    requireRole(caller, 'TRADER');
    const amountInputs =
      'amountIn' in input
        ? ([['amountIn', input.amountIn]] as const)
        : 'lpAmount' in input
          ? ([['lpAmount', input.lpAmount]] as const)
          : ([
              ['maxBaseAmount', input.maxBaseAmount],
              ['maxQuoteAmount', input.maxQuoteAmount],
            ] as const);
    const amounts = amountInputs.map(([field, amount]) => {
      validateField(field, () => plainAmount(amount, false));
      return amount;
    });
    if (!Number.isInteger(input.slippageBps) || input.slippageBps < 0 || input.slippageBps > MAX_SLIPPAGE_BPS)
      throw new InvalidRequest('Invalid slippage', 'slippageBps');
    await this.pools.requireTrading(input.poolId);
    const id = randomUUID();
    const quote = await this.ledger.quote(operation, id, caller, token);
    const record: WalletQuoteRecord =
      'amountIn' in quote
        ? { family: 'swap', quote }
        : 'mode' in quote
          ? { family: 'deposit', quote }
          : { family: 'withdraw', quote };
    const quotedAmounts =
      'amountIn' in quote
        ? [quote.amountIn]
        : 'lpAmount' in quote
          ? [quote.lpAmount]
          : [quote.maxBaseAmount, quote.maxQuoteAmount];
    if (
      record.family !== family ||
      quote.quoteId !== id ||
      quote.poolId !== input.poolId ||
      ('direction' in input && (!('direction' in quote) || quote.direction !== input.direction)) ||
      amounts.length !== quotedAmounts.length ||
      amounts.some((amount, index) => plainAmount(amount, false) !== plainAmount(quotedAmounts[index] ?? '', false))
    ) {
      throw new Error(
        family === 'swap'
          ? 'Quote differs from requested terms'
          : family === 'deposit'
            ? 'Deposit quote differs from requested terms'
            : 'Withdrawal quote differs from requested terms',
      );
    }
    if ('expectedOut' in quote) {
      plainAmount(quote.expectedOut, false);
      plainAmount(quote.minOut, true);
      if (!FEE_AMOUNT.test(quote.feeAmount)) throw new InvalidRequest('Invalid informational fee');
      if (compareDecimal(quote.feeAmount, quote.amountIn) > 0) throw new InvalidRequest('Fee exceeds input');
    }
    await this.store.saveQuote(record, caller);
    return quote;
  }

  prepare<I extends WalletApprovalOperation>(
    operation: I,
    caller: Account,
    token: string,
  ): Promise<WalletPreparation<I['family']>>;
  async prepare(operation: WalletApprovalOperation, caller: Account, token: string): Promise<WalletPreparation> {
    const { family, input } = operation;
    requireRole(caller, 'TRADER');
    const quote = await this.store.quote(family, input.quoteId, caller);
    if (family === 'swap') await this.pools.requireTrading(quote.poolId);
    const approved = approve(operation, quote);
    const { terms } = approved;
    if (family !== 'swap') await this.pools.requireTrading(terms.poolId);
    const previous = await this.store.preparedQuote(family, input.quoteId, caller);
    if (previous) {
      sameTerms(previous.request, terms);
      if (epochNanos(previous.signing.expiresAt) <= this.clock())
        throw new Conflict(
          family === 'swap'
            ? 'The signing window has elapsed. Check the existing request before requesting a new quote'
            : 'Check this request before requesting a new quote',
          'PREPARATION_EXPIRED',
        );
      await this.ledger.requireAccess(caller, terms.poolId);
      return preparation(previous);
    }
    const now = this.clock();
    if (epochNanos(quote.quoteExpiresAt) <= now) throw new Conflict('Request a new quote', 'QUOTE_EXPIRED');
    if (epochNanos(terms.settlementDeadline) <= now)
      throw new Conflict('The settlement deadline has elapsed', 'DEADLINE_ELAPSED');
    const id = randomUUID(),
      preparationId = randomUUID();
    const signing = await this.ledger.prepare(approved, id, id, caller, token);
    requireSignable(signing, terms.trader, family === 'swap' ? now : this.clock());
    if (family !== 'swap' && signing.recoveryEffects.length > 0)
      throw new Error('Request preparation contains recovery effects');
    const stored = await this.store.savePreparation(approved, id, preparationId, id, input.quoteId, caller, signing);
    sameTerms(stored.request, terms);
    return preparation(stored);
  }

  async reclaim<F extends WalletFamily>(
    family: F,
    id: string,
    caller: Account,
    token: string,
  ): Promise<WalletPreparation<F>> {
    const request = await this.get(family, id, caller);
    const swap = family === 'swap',
      unavailable = swap ? 'WITHDRAWAL_UNAVAILABLE' : 'RECOVERY_UNAVAILABLE';
    requireUnfinishedRecovery(request);
    const previous = await this.store.latestRecovery(family, id, caller);
    if (previous) requireUnfinishedRecovery(previous.request);
    if (previous && (previous.signature !== null || epochNanos(previous.signing.expiresAt) > this.clock())) {
      await this.ledger.requireAccess(caller, request.terms.poolId);
      return preparation(previous);
    }
    if (epochNanos(request.terms.settlementDeadline) > this.clock())
      throw new Conflict(
        swap
          ? 'Withdrawal is available after the settlement deadline'
          : 'Recovery is available after the settlement deadline',
        'DEADLINE_NOT_ELAPSED',
      );
    if (!request.canRecover)
      throw new Conflict(
        swap
          ? 'No confirmed unsettled allocations are available to withdraw'
          : 'No confirmed unsettled allocations can be recovered',
        unavailable,
      );
    const command = randomUUID(),
      preparationId = randomUUID();
    const signing = await this.ledger.prepareRecovery(command, request, caller, token);
    requireSignable(signing, request.terms.trader, this.clock());
    if (!swap && signing.recoveryEffects.length === 0)
      throw new Conflict('No active allocations remain; refresh the request', unavailable);
    return preparation(await this.store.saveRecovery(family, id, preparationId, command, caller, signing, this.clock));
  }

  async accept<F extends WalletFamily>(
    family: F,
    action: 'SUBMIT' | 'RECOVER',
    id: string | null,
    caller: Account,
    token: string,
    input: Submission,
  ): Promise<WalletRequest<F>> {
    requireRole(caller, 'TRADER');
    const pending = await this.store.pendingOwned(family, input.preparationId, caller);
    if (pending.action !== action || (action === 'RECOVER' && pending.request.requestId !== id)) {
      const message =
        action === 'SUBMIT'
          ? family === 'swap'
            ? 'This preparation is for a withdrawal'
            : 'This preparation recovers an expired request'
          : family === 'swap'
            ? 'This preparation does not withdraw the selected swap'
            : 'This preparation does not recover the selected request';
      throw new Conflict(message, 'PREPARATION_MISMATCH');
    }
    requireSignatureEncoding(input.signature);
    if (pending.signature !== null) {
      if (pending.signature !== input.signature)
        throw new Conflict('This preparation already has a different signature', 'IDEMPOTENCY_CONFLICT');
      return this.store.owned(family, pending.request.requestId, caller);
    }
    await this.ledger.verify(pending.signing, input.signature, caller);
    await this.ledger.requireAccess(caller, pending.request.terms.poolId);
    const offset = await this.ledger.offset();
    if (await this.store.begin(input.preparationId, caller, input.signature, offset, this.clock)) {
      const claimed = await this.store.pendingOwned(family, input.preparationId, caller);
      try {
        await this.store.confirm(
          input.preparationId,
          await (claimed.action === 'SUBMIT'
            ? this.ledger.submit(claimed, caller, token)
            : this.ledger.executeRecovery(claimed, caller, token)),
        );
      } catch (error) {
        if (error instanceof WalletRejected) await this.store.rejected(input.preparationId, error);
        else {
          await this.store.uncertain(input.preparationId);
          this.warn(claimed, error, 'dispatch');
        }
      }
    }
    return this.store.owned(family, pending.request.requestId, caller);
  }

  async get<F extends WalletFamily>(family: F, id: string, caller: Account): Promise<WalletRequest<F>> {
    requireRole(caller, 'TRADER');
    return this.store.owned(family, id, caller);
  }
  async activity<F extends WalletFamily>(
    family: F,
    caller: Account,
    limit: number,
    cursor: string | null,
    status: string | null,
  ): Promise<WalletActivity<F>> {
    requireRole(caller, 'TRADER');
    return this.store.activity(family, caller, limit, cursor, status);
  }
  async positions(caller: Account, token: string) {
    requireRole(caller, 'TRADER');
    return this.ledger.positions(caller, token);
  }

  /** Recovers uncertain commands from evidence without replay, then observes funded requests for completion. */
  async reconcile(family?: 'swap' | 'liquidity'): Promise<void> {
    if (!family) {
      await Promise.all(
        (['swap', 'liquidity'] as const).map((scope) =>
          this.reconcile(scope).catch((error: unknown) => {
            this.log.warn({ err: error, family: scope }, 'Wallet reconciliation failed');
          }),
        ),
      );
      return;
    }
    if (!(await this.store.hasProgress(family))) {
      await this.ledger.observeMany(family, []);
      return;
    }
    const poolIds = await this.scope?.poolIds();
    for (const work of await this.store.unresolved(family, poolIds)) {
      if ((work.request.family === 'swap' ? 'swap' : 'liquidity') !== family) continue;
      try {
        const confirmation = await this.ledger.recover(work);
        if (confirmation) await this.store.confirm(work.preparationId, confirmation);
      } catch (error) {
        if (error instanceof WalletRejected) await this.store.rejected(work.preparationId, error);
        else this.warn(work, error, 'reconciliation');
      }
    }
    const pending = await this.store.tracked(family, poolIds);
    // The adapter captures the snapshot and retains only evidence for this complete family.
    let observations: WalletObservations;
    try {
      observations = await this.ledger.observeMany(family, pending);
    } catch (error) {
      for (const work of pending) this.warn(work, error, 'observation');
      return;
    }
    for (const work of pending) {
      if ((work.request.family === 'swap' ? 'swap' : 'liquidity') !== family) continue;
      try {
        const observation = observations.get(work.preparationId);
        if (!observation) throw new Error('Missing completion observation');
        if (observation.status === 'rejected') throw observation.reason;
        const confirmation = observation.value;
        if (confirmation) {
          const terminal =
            work.request.family === 'swap'
              ? ['SETTLED', 'WITHDRAWN', 'CANCELLED']
              : ['SETTLED', 'RECOVERED', 'CANCELLED'];
          if (!terminal.includes(confirmation.status))
            throw new Error(
              work.request.family === 'swap'
                ? 'Non-terminal completion observation'
                : 'Non-terminal liquidity completion evidence',
            );
          await this.store.confirm(work.preparationId, confirmation);
        }
      } catch (error) {
        this.warn(work, error, 'observation');
      }
    }
  }

  private warn(
    work: WalletObservation & { readonly commandId?: string },
    error: unknown,
    phase: 'dispatch' | 'reconciliation' | 'observation',
  ): void {
    const swap = work.request.family === 'swap';
    const message =
      phase === 'dispatch'
        ? swap
          ? 'Swap command awaits ledger confirmation'
          : 'Liquidity command awaits confirmation'
        : phase === 'reconciliation'
          ? swap
            ? 'Swap reconciliation failed'
            : 'Liquidity reconciliation failed'
          : swap
            ? 'Swap completion observation failed'
            : 'Liquidity observation failed';
    this.log.warn(
      {
        err: error,
        [swap ? 'swap' : 'request']: work.request.requestId,
        ...(phase === 'dispatch' ? { command: work.commandId } : {}),
      },
      message,
    );
  }
}
