import { Value } from 'typebox/value';
import type { Account } from '../../../src/iam/accounts.js';
import {
  DepositTerms,
  SwapTerms,
  WithdrawalTerms,
  liquidityView,
  swapView,
  type LiquidityRequest,
  type Swap,
  type WalletActivity,
  type WalletConfirmation,
  type WalletFamily,
  type WalletObservation,
  type WalletPending,
  type WalletQuote,
  type WalletQuoteOperation,
  type WalletQuoteRecord,
  type WalletRequest,
  type WalletSigning,
  type WalletStatus,
  type WalletTermsOperation,
} from '../../../src/operations/wallet-model.js';
import type {
  WalletLedger,
  WalletObservations,
  WalletProgress,
  WalletRejected,
} from '../../../src/operations/wallet-ports.js';
import { numericUnits, plainText } from '../../../src/platform/decimal.js';
import { Conflict, InvalidRequest, NotFound, PoolPaused } from '../../../src/platform/errors.js';
import { epochNanos, instantText } from '../../../src/platform/time.js';

const SECOND = 1_000_000_000n;
const BASE = { admin: 'issuer', id: 'BASE' },
  QUOTE = { admin: 'issuer', id: 'QUOTE' },
  LP = { admin: 'dvv', id: 'LP' };
type Domain = 'swap' | 'liquidity';

/** In-memory wallet journal for swap and liquidity workflow tests. */
export class WalletJournalFixture<D extends Domain = Domain> implements WalletProgress {
  paused = false;
  readonly quotes = new Map<string, WalletQuote>();
  readonly quoteOwners = new Map<string, string>();
  readonly preparations = new Map<string, WalletPending>();
  readonly requests = new Map<string, WalletRequest>();
  readonly swaps = this.requests;
  readonly owners = new Map<string, string>();
  readonly attempted = new Set<string>();
  readonly awaitingEvidence = new Set<string>();
  readonly confirmed = new Set<string>();
  readonly failed = new Set<string>();
  constructor(
    private readonly domain: D,
    private readonly clock: () => bigint,
  ) {}
  requireTrading(): Promise<void> {
    return this.paused ? Promise.reject(new PoolPaused()) : Promise.resolve();
  }
  private belongs(family: WalletFamily) {
    if ((family === 'swap' ? 'swap' : 'liquidity') !== this.domain) throw new NotFound();
  }
  saveQuote(record: WalletQuoteRecord, caller: Account) {
    const { family, quote } = record;
    this.belongs(family);
    this.quotes.set(quote.quoteId, quote);
    this.quoteOwners.set(quote.quoteId, caller.id);
    return Promise.resolve();
  }
  quote<F extends WalletFamily>(family: F, id: string, caller: Account): Promise<WalletQuote<F>> {
    this.belongs(family);
    const quote = this.quotes.get(id);
    if (
      !quote ||
      this.quoteOwners.get(id) !== caller.id ||
      (family === 'swap' ? !('amountIn' in quote) : family === 'deposit' ? !('mode' in quote) : !('lpAmount' in quote))
    )
      return Promise.reject(new NotFound());
    return Promise.resolve(quote as WalletQuote<F>);
  }
  preparedQuote<F extends WalletFamily>(family: F, id: string, caller: Account) {
    const found = [...this.preparations.values()].find(
      (p) =>
        p.action === 'SUBMIT' && p.request.quoteId === id && p.accountId === caller.id && p.request.family === family,
    );
    return Promise.resolve(found ? this.pendingOwned(family, found.preparationId, caller) : undefined);
  }
  savePreparation<I extends WalletTermsOperation>(
    operation: I,
    id: string,
    preparationId: string,
    commandId: string,
    quoteId: string,
    caller: Account,
    signing: WalletSigning,
  ): Promise<WalletPending<I['family']>> {
    const { family, terms } = operation;
    this.belongs(family);
    const at = instantText(this.clock());
    const schema = family === 'swap' ? SwapTerms : family === 'deposit' ? DepositTerms : WithdrawalTerms;
    const request = {
      family,
      requestId: id,
      quoteId,
      terms: Value.Decode(schema, terms),
      status: 'PREPARED',
      arrivalSequence: null,
      createdAt: at,
      submittedAt: null,
      updatedAt: at,
      settlementId: null,
      result: null,
      allocationCids: [],
      updateId: null,
      errorCode: null,
      error: null,
      canRecover: false,
    } as WalletRequest;
    this.requests.set(id, request);
    this.owners.set(id, caller.id);
    const pending = {
      request,
      accountId: caller.id,
      preparationId,
      commandId,
      action: 'SUBMIT',
      signing,
      signature: null,
      beginOffset: 0n,
    } as WalletPending<I['family']>;
    this.preparations.set(preparationId, pending);
    return Promise.resolve(pending);
  }
  private record(id: string): WalletRequest {
    const value = this.requests.get(id);
    if (!value) throw new NotFound();
    const canRecover =
      value.allocationCids.length > 0 &&
      epochNanos(value.terms.settlementDeadline) <= this.clock() &&
      (value.family === 'swap'
        ? !['SETTLED', 'WITHDRAWN', 'WITHDRAWING', 'WITHDRAWAL_UNRESOLVED'].includes(value.status)
        : ['READY', 'BLOCKED', 'EXPIRED'].includes(value.status));
    return { ...value, canRecover };
  }
  get(id: string): D extends 'swap' ? Swap : LiquidityRequest {
    const record = this.record(id);
    return (record.family === 'swap' ? swapView(record) : liquidityView(record)) as D extends 'swap'
      ? Swap
      : LiquidityRequest;
  }
  owned<F extends WalletFamily>(family: F, id: string, caller: Account): Promise<WalletRequest<F>> {
    const value = this.record(id);
    this.belongs(family);
    if (value.family !== family || this.owners.get(id) !== caller.id) return Promise.reject(new NotFound());
    return Promise.resolve(value as WalletRequest<F>);
  }
  async pendingOwned<F extends WalletFamily>(family: F, id: string, caller: Account): Promise<WalletPending<F>> {
    const value = this.preparations.get(id);
    if (!value || value.accountId !== caller.id || value.request.family !== family) throw new NotFound();
    return { ...value, request: await this.owned(family, value.request.requestId, caller) } as WalletPending<F>;
  }
  async begin(id: string, caller: Account, signature: string, offset: bigint, clock: () => bigint) {
    const stored = this.preparation(id),
      pending = await this.pendingOwned(stored.request.family, id, caller);
    if (pending.signature !== null && pending.signature !== signature)
      throw new Conflict('Different signature', 'IDEMPOTENCY_CONFLICT');
    if (this.attempted.has(id)) return false;
    const now = clock();
    if (epochNanos(pending.signing.expiresAt) <= now)
      throw new Conflict('Request a new quote and sign a new transaction', 'PREPARATION_EXPIRED');
    if (pending.action === 'SUBMIT' && epochNanos(pending.request.terms.settlementDeadline) <= now)
      throw new Conflict('The settlement deadline has elapsed', 'DEADLINE_ELAPSED');
    if (pending.action === 'SUBMIT' && this.paused) throw new PoolPaused();
    this.attempted.add(id);
    this.preparations.set(id, { ...pending, signature, beginOffset: offset });
    this.awaitingEvidence.add(id);
    this.phase(
      id,
      pending.action === 'SUBMIT' ? 'SUBMITTING' : pending.request.family === 'swap' ? 'WITHDRAWING' : 'RECOVERING',
    );
    return true;
  }
  confirm(id: string, confirmation: WalletConfirmation) {
    const value = this.preparation(id),
      request = this.record(value.request.requestId);
    this.requests.set(request.requestId, {
      ...request,
      ...confirmation,
      updatedAt: confirmation.confirmedAt,
      errorCode: null,
      error: null,
      canRecover: false,
    } as WalletRequest);
    this.awaitingEvidence.delete(id);
    this.confirmed.add(id);
    return Promise.resolve();
  }
  uncertain(id: string) {
    const value = this.preparation(id);
    this.phase(
      id,
      value.action === 'SUBMIT'
        ? 'UNRESOLVED'
        : value.request.family === 'swap'
          ? 'WITHDRAWAL_UNRESOLVED'
          : 'RECOVERY_UNRESOLVED',
      'CONFIRMATION_PENDING',
      'Waiting for ledger confirmation',
    );
    return Promise.resolve();
  }
  rejected(id: string, failure: WalletRejected) {
    this.phase(id, this.preparation(id).action === 'SUBMIT' ? 'FAILED' : 'EXPIRED', failure.code, failure.message);
    this.awaitingEvidence.delete(id);
    this.failed.add(id);
    return Promise.resolve();
  }
  async hasProgress(domain: Domain): Promise<boolean> {
    return (await this.unresolved(domain)).length > 0 || (await this.tracked(domain)).length > 0;
  }
  unresolved(domain?: Domain, poolIds?: readonly string[]) {
    return Promise.resolve(
      [...this.awaitingEvidence]
        .map((id) => this.preparation(id))
        .filter(
          (p) =>
            (!domain || (p.request.family === 'swap' ? 'swap' : 'liquidity') === domain) &&
            (poolIds === undefined || poolIds.includes(p.request.terms.poolId)),
        ),
    );
  }
  tracked(domain?: Domain, poolIds?: readonly string[]): Promise<WalletObservation[]> {
    return Promise.resolve(
      [...this.confirmed]
        .map((id) => this.preparation(id))
        .filter(
          (p) =>
            p.action === 'SUBMIT' &&
            (!domain || (p.request.family === 'swap' ? 'swap' : 'liquidity') === domain) &&
            (poolIds === undefined || poolIds.includes(p.request.terms.poolId)) &&
            !['SETTLED', 'WITHDRAWN', 'RECOVERED'].includes(this.record(p.request.requestId).status),
        )
        .map((p) => ({
          request: this.record(p.request.requestId),
          preparationId: p.preparationId,
          beginOffset: p.beginOffset,
        })),
    );
  }
  async latestRecovery<F extends WalletFamily>(family: F, id: string, caller: Account) {
    await this.owned(family, id, caller);
    const value = [...this.preparations.values()]
      .filter((p) => p.request.requestId === id && p.action === 'RECOVER' && !this.failed.has(p.preparationId))
      .at(-1);
    return value ? this.pendingOwned(family, value.preparationId, caller) : undefined;
  }
  async saveRecovery<F extends WalletFamily>(
    family: F,
    id: string,
    preparationId: string,
    commandId: string,
    caller: Account,
    signing: WalletSigning,
  ): Promise<WalletPending<F>> {
    const value = {
      request: await this.owned(family, id, caller),
      accountId: caller.id,
      preparationId,
      commandId,
      action: 'RECOVER',
      signing,
      signature: null,
      beginOffset: 0n,
    } as WalletPending<F>;
    this.preparations.set(preparationId, value);
    return value;
  }
  activity<F extends WalletFamily>(): Promise<WalletActivity<F>> {
    return Promise.reject(new Error('Not used by the workflow tests'));
  }
  private preparation(id: string) {
    const value = this.preparations.get(id);
    if (!value) throw new NotFound();
    return value;
  }
  private phase(id: string, status: WalletStatus, errorCode: string | null = null, error: string | null = null) {
    const value = this.record(this.preparation(id).request.requestId);
    this.requests.set(value.requestId, {
      ...value,
      status,
      updatedAt: instantText(this.clock()),
      errorCode,
      error,
      canRecover: false,
    } as WalletRequest);
  }
}

/** Wallet ledger stub for swap, deposit and withdrawal workflows. */
export class WalletLedgerFixture implements WalletLedger {
  signingParty: string;
  feeOverride: string | undefined;
  expectedOut = '100';
  minOut = '99';
  accessRevoked = false;
  badSignature = false;
  offline = false;
  failure: Error | undefined;
  verificationFailure: Error | undefined;
  recoveryFailure: Error | undefined;
  evidence: WalletConfirmation | undefined;
  observation: WalletConfirmation | undefined;
  offsetReads = 0;
  quotes = 0;
  preparations = 0;
  submissions = 0;
  verifications = 0;
  withdrawalPreparations = 0;
  withdrawals = 0;
  recoveries = 0;
  submitted: WalletPending | undefined;
  recovered: WalletPending | undefined;
  caller: Account | undefined;
  token: string | undefined;
  constructor(
    private readonly domain: Domain,
    private readonly clock: () => bigint,
    private readonly quoteParty: string = 'trader',
  ) {
    this.signingParty = quoteParty;
  }
  requireAccess() {
    if (this.accessRevoked)
      return Promise.reject(new Conflict('Current pool access is required', 'POOL_ACCESS_REQUIRED'));
    return Promise.resolve();
  }
  offset() {
    this.offsetReads++;
    if (this.offline) return Promise.reject(new Error('participant offline'));
    return Promise.resolve(42n);
  }
  quote<I extends WalletQuoteOperation>(
    operation: I,
    id: string,
    caller: Account,
    token: string,
  ): Promise<WalletQuote<I['family']>>;
  quote(operation: WalletQuoteOperation, id: string, _caller: Account, _token: string): Promise<WalletQuote> {
    const { family, input } = operation;
    this.quotes++;
    const common = {
      quoteId: id,
      poolId: input.poolId,
      poolName: family === 'swap' ? 'BTC/USDC' : 'Pool',
      trader: this.quoteParty,
      slippageBps: input.slippageBps,
      stateId: family === 'swap' ? 'pool-state' : 'state',
      quoteExpiresAt: instantText(this.clock() + 30n * SECOND),
      settlementDeadline: instantText(this.clock() + (family === 'swap' ? 120n : 600n) * SECOND),
    };
    if (family === 'swap')
      return Promise.resolve({
        ...common,
        direction: input.direction,
        amountIn: input.amountIn,
        inputInstrument: { admin: 'issuer', id: 'BTC' },
        outputInstrument: { admin: 'issuer', id: 'USDC' },
        expectedOut: this.expectedOut,
        minOut: this.minOut,
        feeAmount: this.feeOverride ?? plainText(numericUnits(input.amountIn) * 3n, 13),
      });
    const pool = { ...common, baseInstrument: BASE, quoteInstrument: QUOTE, lpInstrument: LP };
    if (family === 'deposit')
      return Promise.resolve({
        ...pool,
        mode: 'PROPORTIONAL',
        maxBaseAmount: input.maxBaseAmount,
        maxQuoteAmount: input.maxQuoteAmount,
        expectedBaseAmount: '10',
        expectedQuoteAmount: '20',
        expectedBaseRefund: '0',
        expectedQuoteRefund: '5',
        expectedLpOut: '10',
        minLpOut: '9.9',
        minRatio: '1.98',
        maxRatio: '2.02',
        initialMinimumLp: null,
      });
    return Promise.resolve({
      ...pool,
      lpAmount: input.lpAmount,
      expectedBaseOut: '1',
      expectedQuoteOut: '2',
      minBaseOut: '0.99',
      minQuoteOut: '1.98',
    });
  }
  prepare() {
    this.preparations++;
    return Promise.resolve(this.signing());
  }
  verify() {
    this.verifications++;
    if (this.verificationFailure) return Promise.reject(this.verificationFailure);
    if (this.badSignature) return Promise.reject(new InvalidRequest('Signature does not match the registered wallet'));
    return Promise.resolve();
  }
  submit<F extends WalletFamily>(
    pending: WalletPending<F>,
    caller: Account,
    token: string,
  ): Promise<WalletConfirmation<F>> {
    this.submissions++;
    this.submitted = pending;
    this.caller = caller;
    this.token = token;
    if (this.failure) return Promise.reject(this.failure);
    return Promise.resolve(this.confirmation('READY') as WalletConfirmation<F>);
  }
  recover<F extends WalletFamily>(pending: WalletPending<F>): Promise<WalletConfirmation<F> | undefined> {
    this.recovered = pending;
    if (this.recoveryFailure) return Promise.reject(this.recoveryFailure);
    return Promise.resolve(this.evidence as WalletConfirmation<F> | undefined);
  }
  observeMany(
    _family: Domain,
    pending: readonly WalletObservation[],
    _requestedEnd?: bigint,
  ): Promise<WalletObservations> {
    return Promise.resolve(
      new Map(pending.map((work) => [work.preparationId, { status: 'fulfilled', value: this.observation }])),
    );
  }
  prepareRecovery<F extends WalletFamily>(_command: string, request: WalletRequest<F>) {
    if (request.family === 'swap') {
      this.withdrawalPreparations++;
      return Promise.resolve(this.signing());
    }
    return Promise.resolve(
      this.signing([
        { allocationCid: 'lp', instrument: LP, amount: '1', kind: 'RETURN_FUNDS' },
        { allocationCid: 'quote', instrument: QUOTE, amount: '0', kind: 'RELEASE_PERMISSION' },
      ]),
    );
  }
  executeRecovery<F extends WalletFamily>(pending: WalletPending<F>): Promise<WalletConfirmation<F>> {
    if (pending.request.family === 'swap') this.withdrawals++;
    else this.recoveries++;
    if (this.failure) return Promise.reject(this.failure);
    return Promise.resolve(
      this.confirmation(pending.request.family === 'swap' ? 'WITHDRAWN' : 'RECOVERED') as WalletConfirmation<F>,
    );
  }
  positions() {
    return Promise.resolve({ items: [], asOfOffset: 42n });
  }
  signing(recoveryEffects: WalletSigning['recoveryEffects'] = []): WalletSigning {
    return {
      preparedTransaction: 'opaque-prepared-transaction',
      preparedTransactionHash: Buffer.alloc(32).toString('base64'),
      hashingSchemeVersion: this.domain === 'swap' ? 2 : 3,
      partyId: this.signingParty,
      publicKeyFingerprint: this.domain === 'swap' ? 'alice-key' : 'key',
      expiresAt: instantText(this.clock() + (this.domain === 'swap' ? 20n : 45n) * SECOND),
      recoveryEffects,
    };
  }
  confirmation(status: WalletStatus): WalletConfirmation {
    return {
      status,
      allocationCids: this.domain === 'swap' ? ['input-allocation', 'output-allocation'] : ['base', 'quote', 'lp'],
      result: this.domain === 'swap' ? { amountOut: null } : null,
      updateId: `update-${status}`,
      offset: 43n,
      confirmedAt: instantText(this.clock()),
    } as WalletConfirmation;
  }
}
