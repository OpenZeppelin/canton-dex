import { sql, type RawBuilder, type Selectable } from 'kysely';
import { Value } from 'typebox/value';
import type { Account } from '../iam/accounts.js';
import type { Db, RequestsTable, RequestPreparationsTable } from '../platform/database.js';
import { Conflict, InvalidRequest, NotFound, PoolPaused } from '../platform/errors.js';
import { jsonText } from '../platform/json.js';
import { enumeration, list, object, pathUuid, present, requirePageSize, text } from '../platform/request.js';
import { stored } from '../platform/stored.js';
import { clockNanos, epochNanos, instantText, isoInstant } from '../platform/time.js';
import {
  SwapTerms,
  DepositTerms,
  WithdrawalTerms,
  DepositResult,
  WithdrawalResult,
  SwapQuote,
  DepositQuote,
  WithdrawalQuote,
  WalletSigning,
  SWAP_STATUSES,
  LIQUIDITY_STATUSES,
  type WalletFamily,
  type WalletTermsOperation,
  type WalletQuoteRecord,
  type WalletQuote,
  type WalletRequest,
  type WalletObservation,
  type WalletPending,
  type WalletConfirmation,
  type WalletActivity,
} from './wallet-model.js';
import type { WalletProgress, WalletRejected } from './wallet-ports.js';
import { lockForAdmission, lockPoolQueue, nextArrival, unblockFamily } from './queues.js';

export type RequestRow = Selectable<RequestsTable>;
export type PreparationRow = RequestRow &
  Pick<Selectable<RequestPreparationsTable>, 'command_id' | 'action' | 'signing' | 'signature' | 'begin_offset'> & {
    preparation_id: string;
  };
type ObservationRow = RequestRow & Pick<PreparationRow, 'preparation_id' | 'begin_offset'>;
export type PageBoundary = { readonly createdAt: string; readonly id: string };

const UNRESOLVED_PROGRESS = sql`p.status IN ('SUBMITTING','UNRESOLVED')`;
const TRACKED_PROGRESS = sql`p.action='SUBMIT' AND p.status='CONFIRMED' AND r.status IN
  ('READY','BLOCKED','EXPIRED','SETTLING','WITHDRAWING','WITHDRAWAL_UNRESOLVED','RECOVERING','RECOVERY_UNRESOLVED','CANCELLING')`;

function progressFamily(selector?: 'swap' | 'liquidity') {
  return selector === 'swap'
    ? sql`r.family='swap'`
    : selector === 'liquidity'
      ? sql`r.family IN ('deposit','withdraw')`
      : sql`true`;
}

/** Decodes the progress fields shared by all wallet request families. */
export function requestFields(row: RequestRow) {
  const createdAt = isoInstant(row.created_at);
  const updatedAt = isoInstant(row.updated_at);
  return {
    quoteId: row.quote_id,
    status: row.status,
    arrivalSequence: row.arrival_sequence,
    createdAt,
    submittedAt: row.submitted_at === null ? null : isoInstant(row.submitted_at),
    // Older confirmations stored ledger effective time, which can precede journal creation.
    updatedAt: epochNanos(updatedAt) < epochNanos(createdAt) ? createdAt : updatedAt,
    settlementId: row.settlement_id,
    allocationCids: stored('allocation ids', row.allocation_cids, (value) =>
      list(value, (item) => present(text(item), 'allocation id')),
    ),
    updateId: row.update_id,
    errorCode: row.error_code,
    error: row.error,
  };
}

/** Reclaim statuses and terminal outcomes for swaps and liquidity requests. */
function traits(family: WalletFamily) {
  const swap = family === 'swap';
  return {
    category: swap ? 'swap' : 'liquidity',
    reclaiming: swap ? 'WITHDRAWING' : 'RECOVERING',
    unresolvedStatus: swap ? 'WITHDRAWAL_UNRESOLVED' : 'RECOVERY_UNRESOLVED',
    terminal: ['SETTLED', swap ? 'WITHDRAWN' : 'RECOVERED', 'CANCELLED'],
  };
}

/** Decodes stored terms and results according to the request family. */
export function readWalletRequest(row: RequestRow, now = clockNanos()): WalletRequest {
  const fields = requestFields(row);
  const { category, terminal } = traits(row.family);
  const terms = stored(category + ' terms', row.terms, (value) =>
    Value.Decode(row.family === 'swap' ? SwapTerms : row.family === 'deposit' ? DepositTerms : WithdrawalTerms, value),
  );
  const deadlineElapsed = epochNanos(terms.settlementDeadline) <= now;
  // Expiry does not depend on an operator inspecting or dispatching this pool's queue.
  const status = deadlineElapsed && ['READY', 'BLOCKED'].includes(row.status) ? 'EXPIRED' : row.status;
  const eligible =
    row.family === 'swap'
      ? ![...terminal, 'WITHDRAWING', 'WITHDRAWAL_UNRESOLVED'].includes(row.status)
      : ['READY', 'BLOCKED', 'SETTLING', 'EXPIRED', 'CANCELLING'].includes(row.status);
  const progress = {
    ...fields,
    requestId: row.id,
    terms,
    canRecover: fields.allocationCids.length > 0 && deadlineElapsed && eligible,
  };
  if (row.family === 'swap')
    return {
      ...progress,
      family: 'swap',
      terms: stored('swap terms', row.terms, (value) => Value.Decode(SwapTerms, value)),
      status: present(enumeration(status, SWAP_STATUSES), 'swap status'),
      result: { amountOut: row.amount_out },
    };
  const liquidityStatus = present(enumeration(status, LIQUIDITY_STATUSES), 'liquidity status');
  if (row.family === 'deposit')
    return {
      ...progress,
      family: 'deposit',
      status: liquidityStatus,
      terms: stored('liquidity terms', row.terms, (value) => Value.Decode(DepositTerms, value)),
      result:
        row.result === null
          ? null
          : stored('liquidity result', row.result, (value) => Value.Decode(DepositResult, value)),
    };
  return {
    ...progress,
    family: 'withdraw',
    status: liquidityStatus,
    terms: stored('liquidity terms', row.terms, (value) => Value.Decode(WithdrawalTerms, value)),
    result:
      row.result === null
        ? null
        : stored('liquidity result', row.result, (value) => Value.Decode(WithdrawalResult, value)),
  };
}

function readWalletPending(row: PreparationRow): WalletPending {
  const request = readWalletRequest(row);
  const signing = stored(traits(row.family).category + ' signing', row.signing, (value) => {
    const fields = present(object(value), 'signing');
    return Value.Decode(
      WalletSigning,
      row.family === 'swap' ? { ...fields, recoveryEffects: fields.recoveryEffects ?? [] } : value,
    );
  });
  return {
    request,
    accountId: row.account_id,
    preparationId: row.preparation_id,
    commandId: row.command_id,
    action: row.action === 'SUBMIT' ? 'SUBMIT' : 'RECOVER',
    signing,
    signature: row.signature,
    beginOffset: row.begin_offset ?? 0n,
  } as WalletPending;
}

/**
 * Stores wallet requests, preparations and signatures, admits signed requests to the pool queue,
 * and records ledger confirmations and failures.
 */
export class WalletRequestStore implements WalletProgress {
  private readonly progressChecks = new Map<'swap' | 'liquidity', Promise<boolean>>();

  constructor(
    private readonly db: Db,
    private readonly maxBatchSize: number,
  ) {
    if (maxBatchSize < 1) throw new RangeError('Maximum batch size must be positive');
  }

  private async preparations(
    db: Db,
    where: RawBuilder<unknown>,
    order: RawBuilder<unknown> = sql``,
  ): Promise<PreparationRow[]> {
    const { rows } = await sql<PreparationRow>`
      SELECT r.*,p.id AS preparation_id,p.command_id,p.action,p.signing,p.signature,p.begin_offset
      FROM request_preparations p JOIN requests r ON r.id=p.request_id WHERE ${where} ${order}`.execute(db);
    return rows;
  }

  async saveQuote({ family, quote }: WalletQuoteRecord, caller: Account): Promise<void> {
    await sql`INSERT INTO request_quotes(id,family,account_id,payload)
      VALUES(${quote.quoteId},${family},${caller.id},${jsonText(quote)}::jsonb)`.execute(this.db);
  }

  async quote<F extends WalletFamily>(family: F, id: string, caller: Account): Promise<WalletQuote<F>> {
    const {
      rows: [row],
    } = await sql<{ payload: string }>`SELECT payload FROM request_quotes
      WHERE id=${id} AND account_id=${caller.id} AND family=${family}`.execute(this.db);
    if (!row) throw new NotFound();
    const label = family === 'swap' ? 'swap quote' : family === 'deposit' ? 'deposit quote' : 'withdrawal quote';
    const quote = stored(label, row.payload, (value) =>
      Value.Decode(family === 'swap' ? SwapQuote : family === 'deposit' ? DepositQuote : WithdrawalQuote, value),
    );
    return quote as WalletQuote<F>;
  }

  async preparedQuote<F extends WalletFamily>(
    family: F,
    id: string,
    caller: Account,
    db: Db = this.db,
  ): Promise<WalletPending<F> | undefined> {
    const [row] = await this.preparations(
      db,
      sql`r.family=${family} AND r.quote_id=${id} AND r.account_id=${caller.id} AND p.action='SUBMIT'`,
    );
    return row ? (readWalletPending(row) as WalletPending<F>) : undefined;
  }

  savePreparation<I extends WalletTermsOperation>(
    operation: I,
    id: string,
    preparationId: string,
    commandId: string,
    quoteId: string,
    caller: Account,
    signing: WalletSigning,
  ): Promise<WalletPending<I['family']>>;
  async savePreparation(
    operation: WalletTermsOperation,
    id: string,
    preparationId: string,
    commandId: string,
    quoteId: string,
    caller: Account,
    signing: WalletSigning,
  ): Promise<WalletPending> {
    const { family, terms } = operation;
    return this.db.transaction().execute(async (trx) => {
      await sql`INSERT INTO requests(id,account_id,quote_id,family,terms,status)
        VALUES(${id},${caller.id},${quoteId},${family},${jsonText(terms)}::jsonb,'PREPARED')
        ON CONFLICT(quote_id) DO NOTHING`.execute(trx);
      // Ownership and family are checked before the idempotent preparation is returned.
      const actual = await trx
        .selectFrom('requests')
        .select('id')
        .where('quote_id', '=', quoteId)
        .where('account_id', '=', caller.id)
        .where('family', '=', family)
        .forUpdate()
        .executeTakeFirstOrThrow();
      if (actual.id === id) await this.insertPreparation(trx, preparationId, id, commandId, 'SUBMIT', signing);
      const pending = await this.preparedQuote(family, quoteId, caller, trx);
      if (!pending) throw new Error(`Stored ${traits(family).category} preparation is missing`);
      return pending;
    });
  }

  async latestRecovery<F extends WalletFamily>(
    family: F,
    id: string,
    caller: Account,
    db: Db = this.db,
  ): Promise<WalletPending<F> | undefined> {
    await this.owned(family, id, caller, db);
    const [row] = await this.preparations(
      db,
      sql`r.id=${id} AND r.family=${family} AND p.action='RECOVER' AND p.status<>'FAILED'`,
      sql`ORDER BY p.created_at DESC,p.id DESC LIMIT 1`,
    );
    return row ? (readWalletPending(row) as WalletPending<F>) : undefined;
  }

  async saveRecovery<F extends WalletFamily>(
    family: F,
    id: string,
    preparationId: string,
    commandId: string,
    caller: Account,
    signing: WalletSigning,
    clock: () => bigint,
  ): Promise<WalletPending<F>> {
    return this.db.transaction().execute(async (trx) => {
      const request = await this.requestRow(id, trx, family, caller, true);
      if ([...traits(family).terminal, 'FAILED'].includes(request.status))
        throw new Conflict(
          family === 'swap' ? 'The swap is already complete' : 'The request is already complete',
          family === 'swap' ? 'WITHDRAWAL_UNAVAILABLE' : 'RECOVERY_UNAVAILABLE',
        );
      const previous = await this.latestRecovery(family, id, caller, trx);
      const now = clock();
      if (previous && (previous.signature !== null || epochNanos(previous.signing.expiresAt) > now)) return previous;
      if (epochNanos(signing.expiresAt) <= now)
        throw new Conflict('The signing window has closed; prepare the recovery again', 'PREPARATION_EXPIRED');
      await this.insertPreparation(trx, preparationId, id, commandId, 'RECOVER', signing);
      return this.pending(preparationId, trx, family);
    });
  }

  private async insertPreparation(
    db: Db,
    id: string,
    requestId: string,
    commandId: string,
    action: 'SUBMIT' | 'RECOVER',
    signing: WalletSigning,
  ): Promise<void> {
    await sql`INSERT INTO request_preparations(id,request_id,command_id,action,signing,status)
      VALUES(${id},${requestId},${commandId},${action},${jsonText(signing)}::jsonb,'PREPARED')`.execute(db);
  }

  async begin(id: string, caller: Account, signature: string, offset: bigint, clock: () => bigint): Promise<boolean> {
    const initial = await this.pendingRow(id, this.db);
    if (initial.account_id !== caller.id) throw new NotFound();
    const { poolId } = readWalletRequest(initial).terms;
    const trait = traits(initial.family);
    return this.db.transaction().execute(async (trx) => {
      const pausedAt = await lockForAdmission(trx, poolId, initial.family, this.maxBatchSize);
      const request = await this.requestRow(initial.id, trx, initial.family, caller, true);
      const preparation = await trx
        .selectFrom('request_preparations')
        .select('status')
        .where('id', '=', id)
        .forUpdate()
        .executeTakeFirstOrThrow();
      const current = await this.pendingRow(id, trx);
      const pending = readWalletPending(current);
      if (current.signature !== null && current.signature !== signature)
        throw new Conflict('This preparation already has a different signature', 'IDEMPOTENCY_CONFLICT');
      if (preparation.status !== 'PREPARED') return false;
      const now = clock();
      const at = instantText(now);
      if (epochNanos(pending.signing.expiresAt) <= now)
        throw new Conflict('Request a new quote and sign a new transaction', 'PREPARATION_EXPIRED');
      const submit = current.action === 'SUBMIT';
      const terms = readWalletRequest(request).terms;
      if (submit) {
        if (pausedAt !== null) throw new PoolPaused();
        if (request.status !== 'PREPARED') throw this.invalidState(initial.family);
        if (epochNanos(terms.settlementDeadline) <= now)
          throw new Conflict('The settlement deadline has elapsed', 'DEADLINE_ELAPSED');
      } else if (!readWalletRequest(request).canRecover) {
        throw new Conflict(
          initial.family === 'swap' ? 'This swap cannot be withdrawn now' : 'This request cannot be withdrawn now',
          initial.family === 'swap' ? 'WITHDRAWAL_UNAVAILABLE' : 'RECOVERY_UNAVAILABLE',
        );
      }
      const sequence = submit ? await nextArrival(trx, poolId, request.family) : request.arrival_sequence;
      // Reclaim evidence starts at the original confirmed SUBMIT, including direct wallet releases.
      const historyOffset = submit ? offset : await this.submissionOffset(trx, request.id, request.family);
      await sql`WITH request AS (
        UPDATE requests SET status=${submit ? 'SUBMITTING' : trait.reclaiming},arrival_sequence=${sequence},
          submitted_at=${submit ? at : request.submitted_at}::timestamptz,updated_at=${at}::timestamptz,error_code=NULL,error=NULL
        WHERE id=${request.id} RETURNING id)
        UPDATE request_preparations SET status='SUBMITTING',signature=${signature},begin_offset=${historyOffset},
          updated_at=${at}::timestamptz WHERE id=${id} AND request_id IN (SELECT id FROM request)`.execute(trx);
      return true;
    });
  }

  private invalidState(family: WalletFamily): Conflict {
    return new Conflict(
      family === 'swap' ? 'The swap is no longer awaiting submission' : 'The request is no longer awaiting submission',
      family === 'swap' ? 'INVALID_SWAP_STATE' : 'INVALID_REQUEST_STATE',
    );
  }

  private async submissionOffset(db: Db, id: string, family: WalletFamily): Promise<bigint> {
    const { rows } = await sql<{ begin_offset: bigint | null }>`SELECT begin_offset FROM request_preparations
      WHERE request_id=${id} AND action='SUBMIT' AND status='CONFIRMED'`.execute(db);
    const [row] = rows;
    if (rows.length !== 1 || !row)
      throw new Error(
        family === 'swap'
          ? 'A withdrawal requires one confirmed submission'
          : 'A recovery requires one confirmed submission',
      );
    return present(row.begin_offset, 'submission begin offset');
  }

  async confirm(id: string, confirmation: WalletConfirmation): Promise<void> {
    await this.db.transaction().execute(async (trx) => {
      const pending = await this.pendingRow(id, trx);
      const terms = readWalletPending(pending).request.terms;
      const trait = traits(pending.family);
      await lockPoolQueue(trx, terms.poolId);
      if (!['READY', 'EXPIRED', ...trait.terminal].includes(confirmation.status))
        throw new Error('Unexpected ledger confirmation status');
      const row = await this.requestRow(pending.id, trx, pending.family, undefined, true);
      const terminal = trait.terminal.includes(row.status);
      if (terminal && row.status !== confirmation.status && !['READY', 'EXPIRED'].includes(confirmation.status))
        throw new Error('Conflicting terminal ledger evidence');
      const late =
        (terminal && row.status !== confirmation.status) ||
        (confirmation.status === 'READY' && !['SUBMITTING', 'UNRESOLVED', 'READY'].includes(row.status));
      const alreadyConfirmed = row.status === confirmation.status && row.update_id === confirmation.updateId;
      if (!late && !alreadyConfirmed) {
        const amountOut =
          pending.family === 'swap' && confirmation.result !== null && 'amountOut' in confirmation.result
            ? confirmation.result.amountOut
            : null;
        const result = pending.family === 'swap' || confirmation.result === null ? null : jsonText(confirmation.result);
        await sql`UPDATE requests SET status=${confirmation.status},allocation_cids=${jsonText(confirmation.allocationCids)}::jsonb,
          amount_out=COALESCE(${amountOut}::text,amount_out),result=COALESCE(${result}::jsonb,result),
          update_id=${confirmation.updateId},updated_at=GREATEST(created_at,updated_at,clock_timestamp()),
          error_code=${confirmation.cancellationReason ?? null},error=NULL,
          cancellation=CASE WHEN ${trait.terminal.includes(confirmation.status)} THEN NULL ELSE cancellation END
          WHERE id=${row.id}`.execute(trx);
        if (trait.terminal.includes(confirmation.status)) await unblockFamily(trx, terms.poolId, row.family);
      }
      await sql`UPDATE request_preparations SET status='CONFIRMED',updated_at=now() WHERE id=${id}`.execute(trx);
    });
  }

  async uncertain(id: string): Promise<void> {
    await this.recordFailure(id);
  }
  async rejected(id: string, failure: WalletRejected): Promise<void> {
    await this.recordFailure(id, failure);
  }

  private async recordFailure(
    id: string,
    failure?: { readonly code: string; readonly message: string },
  ): Promise<void> {
    await this.db.transaction().execute(async (trx) => {
      const pending = await this.pendingRow(id, trx);
      const terms = readWalletPending(pending).request.terms;
      const trait = traits(pending.family);
      await lockPoolQueue(trx, terms.poolId);
      const changed =
        await sql`UPDATE request_preparations SET status=${failure ? 'FAILED' : 'UNRESOLVED'},updated_at=now()
        WHERE id=${id} AND status IN (${sql.join(failure ? ['SUBMITTING', 'UNRESOLVED'] : ['SUBMITTING'])})`.execute(
          trx,
        );
      if (failure && changed.numAffectedRows === 0n) return;
      const submit = pending.action === 'SUBMIT';
      const from = failure
        ? ['SUBMITTING', 'UNRESOLVED', trait.reclaiming, trait.unresolvedStatus]
        : [submit ? 'SUBMITTING' : trait.reclaiming];
      const status = failure
        ? submit
          ? sql`'FAILED'`
          : sql`CASE WHEN cancellation IS NOT NULL THEN 'CANCELLING' ELSE 'EXPIRED' END`
        : sql`${submit ? 'UNRESOLVED' : trait.unresolvedStatus}`;
      await sql`UPDATE requests SET status=${status},error_code=${failure?.code ?? 'CONFIRMATION_PENDING'},
        error=${failure?.message ?? 'Waiting for ledger confirmation'},updated_at=now()
        WHERE id=${pending.id} AND status IN (${sql.join(from)})`.execute(trx);
      if (failure) await unblockFamily(trx, terms.poolId, pending.family);
    });
  }

  hasProgress(selector: 'swap' | 'liquidity'): Promise<boolean> {
    const pending = this.progressChecks.get(selector);
    if (pending) return pending;
    // Operator contexts share this global predicate only while its query is in flight.
    const check = sql`SELECT 1 FROM request_preparations p JOIN requests r ON r.id=p.request_id
      WHERE ${progressFamily(selector)} AND (${UNRESOLVED_PROGRESS} OR ${TRACKED_PROGRESS}) LIMIT 1`
      .execute(this.db)
      .then((result) => result.rows.length > 0)
      .finally(() => this.progressChecks.delete(selector));
    this.progressChecks.set(selector, check);
    return check;
  }
  async unresolved(selector?: 'swap' | 'liquidity', poolIds?: readonly string[]): Promise<WalletPending[]> {
    return this.progress(selector, false, poolIds);
  }
  async tracked(selector?: 'swap' | 'liquidity', poolIds?: readonly string[]): Promise<WalletObservation[]> {
    return this.progress(selector, true, poolIds);
  }
  private progress(
    selector: 'swap' | 'liquidity' | undefined,
    tracked: true,
    poolIds?: readonly string[],
  ): Promise<WalletObservation[]>;
  private progress(
    selector: 'swap' | 'liquidity' | undefined,
    tracked: false,
    poolIds?: readonly string[],
  ): Promise<WalletPending[]>;
  private async progress(
    selector: 'swap' | 'liquidity' | undefined,
    tracked: boolean,
    poolIds?: readonly string[],
  ): Promise<WalletObservation[] | WalletPending[]> {
    if (poolIds?.length === 0) return [];
    const family = progressFamily(selector);
    const state = tracked ? TRACKED_PROGRESS : UNRESOLVED_PROGRESS;
    const order = tracked ? sql`ORDER BY r.submitted_at,r.id` : sql`ORDER BY p.created_at,p.id`;
    const pools = poolIds === undefined ? sql`true` : sql`r.terms->>'poolId' IN (${sql.join(poolIds)})`;
    const where = sql`${family} AND ${state} AND ${pools}`;
    if (tracked) {
      const { rows } = await sql<ObservationRow>`
        SELECT r.*,p.id AS preparation_id,p.begin_offset
        FROM request_preparations p JOIN requests r ON r.id=p.request_id
        WHERE ${where} ${order}`.execute(this.db);
      return rows.map((row) => ({
        request: readWalletRequest(row),
        preparationId: row.preparation_id,
        beginOffset: row.begin_offset ?? 0n,
      }));
    }
    return (await this.preparations(this.db, where, order)).map(readWalletPending);
  }

  async pendingOwned<F extends WalletFamily>(family: F, id: string, caller: Account): Promise<WalletPending<F>> {
    const pending = await this.pending(id, this.db, family);
    if (pending.accountId !== caller.id) throw new NotFound();
    return pending;
  }
  async pending<F extends WalletFamily = WalletFamily>(
    id: string,
    db: Db = this.db,
    family?: F,
  ): Promise<WalletPending<F>> {
    return readWalletPending(await this.pendingRow(id, db, family)) as WalletPending<F>;
  }
  private async pendingRow(id: string, db: Db, family?: WalletFamily): Promise<PreparationRow> {
    const [row] = await this.preparations(
      db,
      sql`p.id=${id} AND (${family ?? null}::text IS NULL OR r.family=${family ?? null})`,
    );
    if (!row) throw new NotFound();
    return row;
  }
  async owned<F extends WalletFamily>(
    family: F,
    id: string,
    caller: Account,
    db: Db = this.db,
  ): Promise<WalletRequest<F>> {
    return this.ownedFrom([family], id, caller, db);
  }
  async ownedFrom<F extends WalletFamily>(
    families: readonly F[],
    id: string,
    caller: Account,
    db: Db = this.db,
  ): Promise<WalletRequest<F>> {
    const {
      rows: [row],
    } = await sql<RequestRow>`SELECT * FROM requests
      WHERE id=${id} AND account_id=${caller.id} AND family IN (${sql.join(families)})`.execute(db);
    if (!row) throw new NotFound();
    return readWalletRequest(row) as WalletRequest<F>;
  }
  async get<F extends WalletFamily>(family: F, id: string): Promise<WalletRequest<F>> {
    return readWalletRequest(await this.requestRow(id, this.db, family)) as WalletRequest<F>;
  }
  private async requestRow(
    id: string,
    db: Db,
    family?: WalletFamily,
    caller?: Account,
    lock = false,
  ): Promise<RequestRow> {
    const {
      rows: [row],
    } = await sql<RequestRow>`SELECT * FROM requests WHERE id=${id}
      AND (${family ?? null}::text IS NULL OR family=${family ?? null})
      AND (${caller?.id ?? null}::uuid IS NULL OR account_id=${caller?.id ?? null}) ${lock ? sql`FOR UPDATE` : sql``}`.execute(
      db,
    );
    if (!row) throw new NotFound();
    return row;
  }

  async activity<F extends WalletFamily>(
    family: F,
    caller: Account,
    limit: number,
    cursor: string | null,
    status: string | null,
  ): Promise<WalletActivity<F>> {
    requirePageSize(limit);
    const id = cursor === null ? null : pathUuid(cursor);
    if (status !== null && !(family === 'swap' ? SWAP_STATUSES : LIQUIDITY_STATUSES).some((name) => name === status))
      throw new InvalidRequest('Unknown status');
    const before =
      id === null
        ? null
        : {
            createdAt: (await this.ownedFrom(family === 'swap' ? ['swap'] : ['deposit', 'withdraw'], id, caller))
              .createdAt,
            id,
          };
    return this.page(family, caller, limit, before, status);
  }
  async page<F extends WalletFamily>(
    family: F,
    caller: Account,
    limit: number,
    before: PageBoundary | null,
    status: string | null,
  ): Promise<WalletActivity<F>> {
    return this.history(caller, [family], limit, before, status);
  }
  async history<F extends WalletFamily>(
    caller: Account,
    families: readonly F[],
    limit: number,
    before: PageBoundary | null,
    status: string | null,
    unfinished = false,
  ): Promise<WalletActivity<F>> {
    requirePageSize(limit);
    const boundary =
      before === null ? sql`true` : sql`(created_at,id)<(${before.createdAt}::timestamptz,${before.id}::uuid)`;
    const pending = unfinished
      ? sql`status NOT IN ('SETTLED','WITHDRAWN','RECOVERED','FAILED','CANCELLED')
          AND (status <> 'PREPARED' OR (terms->>'settlementDeadline')::timestamptz > now())`
      : sql`true`;
    const currentStatus = sql`CASE WHEN status IN ('READY','BLOCKED')
      AND (terms->>'settlementDeadline')::timestamptz<=now() THEN 'EXPIRED' ELSE status END`;
    const { rows } = await sql<RequestRow & { observed_at: string }>`
      SELECT *,now()::text AS observed_at FROM requests WHERE account_id=${caller.id}
      AND family IN (${sql.join(families)}) AND (${status}::text IS NULL OR ${currentStatus}=${status}) AND ${pending} AND ${boundary}
      ORDER BY created_at DESC,id DESC LIMIT ${limit + 1}`.execute(this.db);
    return {
      // PostgreSQL's statement time also drives the filters, even if a deadline passes during this read.
      items: rows
        .slice(0, limit)
        .map((row) => readWalletRequest(row, epochNanos(isoInstant(row.observed_at))) as WalletRequest<F>),
      nextCursor: rows.length > limit ? (rows[limit - 1]?.id ?? null) : null,
    };
  }
}
