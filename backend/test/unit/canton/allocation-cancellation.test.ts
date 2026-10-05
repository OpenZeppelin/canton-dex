import { expect, it } from 'vitest';
import { cancellationCompleted, cancelled, CANCEL_REASON_KEY } from '../../../src/canton/allocations.js';
import type { ExercisedEvent } from '../../../src/canton/ledger.js';
import { CANCELLATION_REASONS } from '../../../src/settlements/model.js';
import { AllocationInterface, byPackageId } from '../../../src/canton/packages.js';

function cancellation(actors: string[] = ['dvv'], reason = 'SCREENING_FAILED'): ExercisedEvent {
  return {
    contractId: 'allocation',
    templateId: 'issuer:Allocation:Allocation',
    interfaceId: byPackageId(AllocationInterface),
    choice: 'Allocation_Cancel',
    consuming: false,
    actingParties: actors,
    choiceArgument: {
      actors,
      extraArgs: { context: {}, meta: { values: { [CANCEL_REASON_KEY]: reason } } },
    },
    exerciseResult: { output: { tag: 'AllocationResult_Cancelled', value: {} }, meta: { values: {} } },
  };
}

it('recognizes a completed cancellation by DVV alone and rejects other actors', () => {
  const event = cancellation();
  for (const reason of CANCELLATION_REASONS) {
    expect(cancelled(cancellation(['dvv'], reason), ['dvv'])).toBe(reason);
  }
  expect(cancelled(event, ['operator'])).toBeUndefined();
  expect(cancelled({ ...event, actingParties: ['operator'] }, ['dvv'])).toBeUndefined();
  expect(cancelled({ ...event, actingParties: ['dvv', 'operator'] }, ['dvv'])).toBeUndefined();
  const issuerCancellation = cancellation(['issuer']);
  expect(cancellationCompleted(issuerCancellation)).toBe(true);
  expect(cancelled(issuerCancellation, ['dvv'])).toBeUndefined();
});
