/**
 * The standard CIP-0112 allocation interface: its view and its lifecycle results, independent of
 * the issuer's implementing template.
 */
import { numericUnits } from '../platform/decimal.js';
import { CANCELLATION_REASONS, type CancellationReason } from '../settlements/model.js';
import { account, int64, numeric, type DamlAccount } from './contracts.js';
import { array, boolean, optionalString, record, string, strings, type JsonRecord } from './decode.js';
import { exercisedEvents, interfaceView, type CreatedEvent, type ExercisedEvent, type Transaction } from './ledger.js';
import { AllocationInterface, byPackageId } from './packages.js';

const METADATA_PREFIX = 'dex.reference.openzeppelin.com/';
export const MIN_OUT_KEY = `${METADATA_PREFIX}min-out-amount`;
export const MIN_LP_OUT_KEY = `${METADATA_PREFIX}min-lp-out-amount`;
export const MIN_BASE_OUT_KEY = `${METADATA_PREFIX}min-base-out-amount`;
export const MIN_QUOTE_OUT_KEY = `${METADATA_PREFIX}min-quote-out-amount`;
export const CANCEL_REASON_KEY = `${METADATA_PREFIX}cancel-reason`;

const WITHDRAW_CHOICE = 'Allocation_Withdraw';
const WITHDRAWN_OUTPUT = 'AllocationResult_Withdrawn';
const CANCEL_CHOICE = 'Allocation_Cancel';
const CANCELLED_OUTPUT = 'AllocationResult_Cancelled';

export type Metadata = Readonly<Record<string, string>>;

export interface TransferLegSide {
  readonly transferLegId: string;
  readonly side: string;
  readonly otherside: DamlAccount;
  readonly amount: bigint;
  readonly instrumentId: string;
}

export interface AllocationSpecification {
  readonly admin: string;
  readonly authorizer: DamlAccount;
  readonly transferLegSides: readonly TransferLegSide[];
  readonly settlementDeadline: string | null;
  /** Instrument id to funding units; null when the allocation has no next iteration. */
  readonly nextIterationFunding: ReadonlyMap<string, bigint> | null;
  readonly committed: boolean;
  readonly meta: Metadata;
}

export interface AllocationView {
  readonly executors: readonly string[];
  readonly settlementId: string;
  readonly settlementCid: string | null;
  readonly allocation: AllocationSpecification;
  readonly numIterations: bigint;
}

function metadata(value: unknown, what: string): Metadata {
  const values = record(record(value, what).values, `${what}.values`);
  return Object.fromEntries(Object.entries(values).map(([key, item]) => [key, string(item, `${what}.${key}`)]));
}

function funding(value: unknown, what: string): ReadonlyMap<string, bigint> | null {
  if (value === null || value === undefined) return null;
  const entries = Object.entries(record(value, what));
  return new Map(entries.map(([id, amount]) => [id, numericUnits(numeric(amount, `${what}.${id}`))]));
}

function legSide(value: unknown, what: string): TransferLegSide {
  const fields = record(value, what);
  return {
    transferLegId: string(fields.transferLegId, `${what}.transferLegId`),
    side: string(fields.side, `${what}.side`),
    otherside: account(fields.otherside, `${what}.otherside`),
    amount: numericUnits(numeric(fields.amount, `${what}.amount`)),
    instrumentId: string(fields.instrumentId, `${what}.instrumentId`),
  };
}

/** A standard allocation specification, as views and implementing templates carry it. */
export function allocationSpecification(value: unknown): AllocationSpecification {
  const fields: JsonRecord = record(value, 'AllocationView.allocation');
  return {
    admin: string(fields.admin, 'allocation.admin'),
    authorizer: account(fields.authorizer, 'allocation.authorizer'),
    transferLegSides: array(fields.transferLegSides, 'allocation.transferLegSides', legSide),
    settlementDeadline: optionalString(fields.settlementDeadline, 'allocation.settlementDeadline') ?? null,
    nextIterationFunding: funding(fields.nextIterationFunding, 'allocation.nextIterationFunding'),
    committed: boolean(fields.committed, 'allocation.committed'),
    meta: metadata(fields.meta, 'allocation.meta'),
  };
}

/** The allocation view of a contract that implements the standard interface. */
export function allocationView(event: CreatedEvent): AllocationView {
  const view = record(interfaceView(event, AllocationInterface), 'AllocationView');
  const settlement = record(view.settlement, 'AllocationView.settlement');
  return {
    executors: strings(settlement.executors, 'settlement.executors'),
    settlementId: string(settlement.id, 'settlement.id'),
    settlementCid: optionalString(settlement.cid, 'settlement.cid') ?? null,
    allocation: allocationSpecification(view.allocation),
    numIterations: int64(view.numIterations, 'AllocationView.numIterations'),
  };
}

export function sameMetadata(actual: Metadata, expected: Metadata): boolean {
  const keys = Object.keys(actual);
  return keys.length === Object.keys(expected).length && keys.every((key) => actual[key] === expected[key]);
}

/** A completed standard withdrawal: the interface's nonconsuming choice with a withdrawn result. */
export function withdrawn(event: ExercisedEvent): boolean {
  if (
    event.interfaceId !== byPackageId(AllocationInterface) ||
    event.consuming ||
    event.choice !== WITHDRAW_CHOICE ||
    event.exerciseResult === undefined ||
    event.exerciseResult === null
  ) {
    return false;
  }
  const output = record(record(event.exerciseResult, 'AllocationResult').output, 'AllocationResult.output');
  return output.tag === WITHDRAWN_OUTPUT;
}

/** A completed native cancellation, regardless of its issuer or venue reason. */
export function cancellationCompleted(event: ExercisedEvent): boolean {
  if (
    event.interfaceId !== byPackageId(AllocationInterface) ||
    event.consuming ||
    event.choice !== CANCEL_CHOICE ||
    event.exerciseResult === undefined ||
    event.exerciseResult === null
  )
    return false;
  const output = record(record(event.exerciseResult, 'AllocationResult').output, 'AllocationResult.output');
  return output.tag === CANCELLED_OUTPUT;
}

/** A completed executor cancellation, with the venue's only coarse metadata key. */
export function cancelled(event: ExercisedEvent, executors: readonly string[]): CancellationReason | undefined {
  if (!cancellationCompleted(event)) return undefined;
  const args = record(event.choiceArgument, CANCEL_CHOICE);
  const actors = strings(args.actors, 'cancellation actors');
  if (
    actors.length !== 1 ||
    event.actingParties.length !== 1 ||
    actors[0] !== event.actingParties[0] ||
    executors.length !== 1 ||
    executors[0] !== actors[0]
  )
    return undefined;
  const meta = metadata(record(args.extraArgs, 'cancellation extraArgs').meta, 'cancellation metadata');
  if (Object.keys(meta).length !== 1) return undefined;
  return CANCELLATION_REASONS.find((reason) => reason === meta[CANCEL_REASON_KEY]);
}

/** Complete native release of one request in one transaction; never infer it from ACS absence. */
export function cancelledAllocations(
  tx: Transaction,
  ids: readonly string[],
  executors: readonly string[],
): CancellationReason | undefined {
  if ((ids.length !== 2 && ids.length !== 3) || new Set(ids).size !== ids.length) return undefined;
  const events = exercisedEvents(tx);
  const reasons = ids.map((id) => {
    const matches = events
      .filter((event) => event.contractId === id)
      .map((event) => cancelled(event, executors))
      .filter((reason) => reason !== undefined);
    return matches.length === 1 ? matches[0] : undefined;
  });
  const [reason] = reasons;
  return reason !== undefined && reasons.every((value) => value === reason) ? reason : undefined;
}
