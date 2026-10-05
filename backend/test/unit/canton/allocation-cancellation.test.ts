import { expect, it } from 'vitest';
import { cancellationCompleted, cancelled, CANCEL_REASON_KEY } from '../../../src/canton/allocations.js';
import type { ExercisedEvent } from '../../../src/canton/ledger.js';
import { CANCELLATION_REASONS } from '../../../src/settlements/model.js';
import { AllocationInterface, byPackageId } from '../../../src/canton/packages.js';

it('recognizes a completed cancellation by DVV alone and rejects other actors', () => {
  const event: ExercisedEvent = {
    contractId: 'allocation',
    templateId: 'issuer:Allocation:Allocation',
    interfaceId: byPackageId(AllocationInterface),
    choice: 'Allocation_Cancel',
    consuming: false,
    actingParties: ['dvv'],
    choiceArgument: {
      actors: ['dvv'],
      extraArgs: { context: {}, meta: { values: { [CANCEL_REASON_KEY]: 'SCREENING_FAILED' } } },
    },
    exerciseResult: { output: { tag: 'AllocationResult_Cancelled', value: {} }, meta: { values: {} } },
  };
  for (const reason of CANCELLATION_REASONS) {
    expect(
      cancelled(
        {
          ...event,
          choiceArgument: {
            actors: ['dvv'],
            extraArgs: { context: {}, meta: { values: { [CANCEL_REASON_KEY]: reason } } },
          },
        },
        ['dvv'],
      ),
    ).toBe(reason);
  }
  expect(cancelled(event, ['operator'])).toBeUndefined();
  expect(cancelled({ ...event, actingParties: ['operator'] }, ['dvv'])).toBeUndefined();
  expect(cancelled({ ...event, actingParties: ['dvv', 'operator'] }, ['dvv'])).toBeUndefined();
  const issuerCancellation: ExercisedEvent = {
    ...event,
    actingParties: ['issuer'],
    choiceArgument: {
      actors: ['issuer'],
      extraArgs: { context: {}, meta: { values: { [CANCEL_REASON_KEY]: 'SCREENING_FAILED' } } },
    },
  };
  expect(cancellationCompleted(issuerCancellation)).toBe(true);
  expect(cancelled(issuerCancellation, ['dvv'])).toBeUndefined();
});
