import { canonicalInstant } from '../platform/time.js';
import {
  CANCELLATION_NOT_PREPARED,
  poolIdOf,
  type CancellationConfirmation,
  type PendingCancellation,
} from '../settlements/model.js';
import { CancellationRejected, type CancellationLedger } from '../settlements/ports.js';
import { cancelledAllocations } from './allocations.js';
import { venueDelegation } from './contracts.js';
import { definitelyRejected } from './http.js';
import { exercise, type Ledger, type StoredCommands, type Transaction } from './ledger.js';
import { PreparationFailed, type OperatorCommands } from './operator-commands.js';
import { VenueDelegation } from './packages.js';

const CANCEL_COMMAND = 'request-cancellation';
const CANCEL_REQUEST = 'VenueDelegation_CancelRequest';

/** Native cancellation needs neither settlement factories nor current KYC/pool health. */
export class CantonCancellationLedger implements CancellationLedger {
  constructor(
    private readonly ledger: Pick<Ledger, 'primaryParty' | 'activeContracts' | 'storedCommands' | 'transactions'>,
    private readonly venue: { dvv(): Promise<string> },
    private readonly commands: Pick<OperatorCommands, 'submit'>,
  ) {}

  private async confirmation(tx: Transaction, pending: PendingCancellation): Promise<CancellationConfirmation> {
    const ids = pending.request.request.allocationCids;
    const executors = [await this.venue.dvv(), await this.ledger.primaryParty()];
    if (cancelledAllocations(tx, ids, executors) !== pending.intent.reason) {
      throw new Error('Cancellation lacks complete matching allocation release evidence');
    }
    return { updateId: tx.updateId, confirmedAt: canonicalInstant(tx.effectiveAt) };
  }

  async cancel(pending: PendingCancellation): Promise<CancellationConfirmation> {
    let tx: Transaction;
    try {
      tx = await this.commands.submit(pending.intent.commandId, CANCEL_COMMAND, () => this.buildCommands(pending));
    } catch (error) {
      if (error instanceof PreparationFailed)
        throw new CancellationRejected(CANCELLATION_NOT_PREPARED, error.message, true);
      if (definitelyRejected(error))
        throw new CancellationRejected('CANCEL_REJECTED', 'Canton rejected the cancellation');
      throw error;
    }
    return this.confirmation(tx, pending);
  }

  async recoverCancellation(pending: PendingCancellation): Promise<CancellationConfirmation | undefined> {
    const history = await this.ledger.transactions(pending.intent.beginOffset, await this.ledger.primaryParty());
    const committed = history.find((tx) => tx.commandId === pending.intent.commandId);
    if (committed) return this.confirmation(committed, pending);
    try {
      return await this.cancel(pending);
    } catch (error) {
      // A refusal of a replay does not prove that the original submission failed.
      if (error instanceof CancellationRejected && !error.notPrepared) return undefined;
      throw error;
    }
  }

  private async buildCommands(pending: PendingCancellation): Promise<StoredCommands> {
    const operator = await this.ledger.primaryParty();
    const dvv = await this.venue.dvv();
    const poolId = poolIdOf(pending.request);
    const grants = (await this.ledger.activeContracts(operator, VenueDelegation)).filter((event) => {
      const grant = venueDelegation(event.createArgument);
      return grant.poolCid === poolId && grant.dvv === dvv && grant.venueOperator === operator;
    });
    const [grant] = grants;
    if (grants.length !== 1 || !grant) throw new Error('Cancellation authority is missing or ambiguous');
    const [first, second, third] = pending.request.request.allocationCids;
    if (!first || !second || (pending.request.type !== 'swap' && !third))
      throw new Error('Incomplete cancellation allocations');
    const allocations =
      pending.request.type === 'swap'
        ? { tag: 'CancelSwapAllocations', value: { inputAllocation: first, outputAllocation: second } }
        : {
            tag: 'CancelLiquidityAllocations',
            value: { baseAllocation: first, quoteAllocation: second, lpAllocation: third },
          };
    return this.ledger.storedCommands(
      pending.intent.commandId,
      operator,
      [dvv],
      [
        exercise(VenueDelegation, grant.contractId, CANCEL_REQUEST, {
          allocations,
          reason: pending.intent.reason === 'SCREENING_FAILED' ? 'ScreeningFailed' : 'SlippageExceeded',
        }),
      ],
      pending.intent.beginOffset,
      [],
    );
  }
}
