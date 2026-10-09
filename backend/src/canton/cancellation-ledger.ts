import { canonicalInstant } from '../platform/time.js';
import {
  CANCELLATION_NOT_PREPARED,
  OPERATOR_CHANGED,
  poolIdOf,
  type CancellationConfirmation,
  type PendingCancellation,
} from '../settlements/model.js';
import { CancellationExcluded, CancellationRejected, type CancellationLedger } from '../settlements/ports.js';
import { allocationReleases } from './allocations.js';
import { venueDelegation } from './contracts.js';
import { record, strings } from './decode.js';
import { definitelyRejected } from './http.js';
import { exercise, type Ledger, type StoredCommands, type Transaction } from './ledger.js';
import { delegationConsumed, PreparationFailed, type OperatorCommands } from './operator-commands.js';
import { VenueDelegation } from './packages.js';

const CANCEL_COMMAND = 'request-cancellation';
const CANCEL_REQUEST = 'VenueDelegation_CancelRequest';

/**
 * Cancels remaining request allocations through the operator's venue delegation and confirms
 * release from history. Cancellation works after KYC or access revocation and does not require
 * settlement factories or a healthy pool.
 */
export class CantonCancellationLedger implements CancellationLedger {
  constructor(
    private readonly ledger: Pick<Ledger, 'primaryParty' | 'activeContracts' | 'storedCommands' | 'transactions'>,
    private readonly venue: { dvv(): Promise<string> },
    private readonly commands: Pick<OperatorCommands, 'submit' | 'find'>,
  ) {}

  private releases(history: readonly Transaction[], pending: PendingCancellation, dvv: string) {
    const queued = pending.request;
    const trader = queued.type === 'swap' ? queued.request.trader : queued.request.terms.trader;
    return allocationReleases(history, queued.request.allocationCids, trader, [dvv]);
  }

  private confirmation(
    release: ReturnType<typeof allocationReleases>,
    pending: PendingCancellation,
  ): CancellationConfirmation | undefined {
    if (release.remaining.length > 0 || !release.transaction) return undefined;
    const withdrawnStatus = pending.request.type === 'swap' ? 'WITHDRAWN' : 'RECOVERED';
    return {
      status: release.cancellationReason ? 'CANCELLED' : withdrawnStatus,
      cancellationReason: release.cancellationReason ?? null,
      updateId: release.transaction.updateId,
      confirmedAt: canonicalInstant(release.transaction.effectiveAt),
    };
  }

  async cancel(pending: PendingCancellation): Promise<CancellationConfirmation> {
    const dvv = await this.venue.dvv();
    const history = await this.ledger.transactions(pending.intent.beginOffset, await this.ledger.primaryParty(), [dvv]);
    const release = this.releases(history, pending, dvv);
    const completed = this.confirmation(release, pending);
    if (completed) return completed;
    let tx: Transaction;
    try {
      tx = await this.commands.submit(pending.intent.commandId, CANCEL_COMMAND, () =>
        this.buildCommands(pending, release.remaining),
      );
    } catch (error) {
      if (error instanceof PreparationFailed)
        throw new CancellationRejected(CANCELLATION_NOT_PREPARED, error.message, true);
      if (definitelyRejected(error))
        throw new CancellationRejected('CANCEL_REJECTED', 'Canton rejected the cancellation');
      throw error;
    }
    const confirmation = this.confirmation(this.releases([...history, tx], pending, dvv), pending);
    if (!confirmation) throw new Error('Cancellation lacks complete allocation release evidence');
    return confirmation;
  }

  async recoverCancellation(pending: PendingCancellation): Promise<CancellationConfirmation | undefined> {
    const dvv = await this.venue.dvv();
    const history = await this.ledger.transactions(pending.intent.beginOffset, await this.ledger.primaryParty(), [dvv]);
    const release = this.releases(history, pending, dvv);
    const completed = this.confirmation(release, pending);
    if (completed) return completed;
    try {
      const command = await this.commands.find(pending.intent.commandId, CANCEL_COMMAND);
      if (delegationConsumed(history, command)) {
        throw new CancellationExcluded('The previous cancellation delegation was revoked');
      }
      const releasedInput = command?.commands.some((command) => {
        const exercise = record(command.ExerciseCommand, 'ExerciseCommand');
        const args = record(exercise.choiceArgument, CANCEL_REQUEST);
        return strings(args.allocations, 'cancellation allocations').some((id) => !release.remaining.includes(id));
      });
      if (releasedInput) throw new CancellationExcluded('A cancellation input was already released');
    } catch (error) {
      if (error instanceof PreparationFailed)
        throw new CancellationRejected(CANCELLATION_NOT_PREPARED, error.message, true);
      throw error;
    }
    try {
      return await this.cancel(pending);
    } catch (error) {
      // A refusal of a replay does not prove that the original submission failed.
      if (error instanceof CancellationRejected && !error.notPrepared) return undefined;
      throw error;
    }
  }

  private async buildCommands(pending: PendingCancellation, allocations: readonly string[]): Promise<StoredCommands> {
    const operator = await this.ledger.primaryParty();
    const dvv = await this.venue.dvv();
    const poolId = poolIdOf(pending.request);
    const grants = (await this.ledger.activeContracts(operator, VenueDelegation)).filter((event) => {
      const grant = venueDelegation(event.createArgument);
      return grant.poolCid === poolId && grant.dvv === dvv && grant.venueOperator === operator;
    });
    const [grant] = grants;
    if (grants.length !== 1 || !grant) throw new Error('Cancellation authority is missing or ambiguous');
    if (allocations.length === 0) throw new Error('No allocations remain to cancel');
    return this.ledger.storedCommands(
      pending.intent.commandId,
      operator,
      [dvv],
      [
        exercise(VenueDelegation, grant.contractId, CANCEL_REQUEST, {
          allocations,
          reason: {
            SCREENING_FAILED: 'ScreeningFailed',
            SLIPPAGE_EXCEEDED: 'SlippageExceeded',
            [OPERATOR_CHANGED]: 'OperatorChanged',
          }[pending.intent.reason],
        }),
      ],
      pending.intent.beginOffset,
      [],
    );
  }
}
