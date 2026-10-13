import { describe, expect, it } from 'vitest';
import { pollingInterval } from '../app/polling';
import { hasPendingLiquidityOperation } from '../features/liquidity/terms';
import { hasPendingOnboardingOperation, isSettling } from '../features/onboarding/progress';
import { hasPendingPoolProposalOperation, isOpenPoolProposal } from '../features/pools/PoolProposalCard';
import { hasPendingSwapOperation } from '../features/swap/terms';
import type { PoolProposalRecord } from '../lib/api/types';
import { deposit, onboarded, POOL, swap, withdrawal } from './venue-fixtures';

function proposal(overrides: Partial<PoolProposalRecord> = {}): PoolProposalRecord {
  return {
    proposalId: 'proposal-polling',
    name: POOL.name,
    settings: POOL.settings,
    status: 'PENDING',
    decisionPending: false,
    createdAt: '2026-10-12T12:00:00Z',
    updatedAt: '2026-10-12T12:00:00Z',
    proposedBy: 'operator::1220operator',
    proposalCid: '00proposal',
    factoryId: '00factory',
    poolId: null,
    updateId: null,
    error: null,
    ...overrides,
  };
}

describe('operation polling cadence', () => {
  it.each(['SUBMITTING', 'UNRESOLVED', 'SETTLING', 'WITHDRAWING', 'WITHDRAWAL_UNRESOLVED', 'CANCELLING'] as const)(
    'observes swap %s every three seconds',
    (status) => {
      expect(pollingInterval(hasPendingSwapOperation(swap({ status })))).toBe(3_000);
    },
  );

  it.each(['PREPARED', 'READY', 'BLOCKED', 'EXPIRED', 'SETTLED', 'WITHDRAWN', 'FAILED', 'CANCELLED'] as const)(
    'does not treat swap %s as an executing command',
    (status) => {
      expect(pollingInterval(hasPendingSwapOperation(swap({ status })))).toBe(60_000);
    },
  );

  it.each(['SUBMITTING', 'UNRESOLVED', 'SETTLING', 'RECOVERING', 'RECOVERY_UNRESOLVED', 'CANCELLING'] as const)(
    'observes deposit and withdrawal %s every three seconds',
    (status) => {
      expect(pollingInterval(hasPendingLiquidityOperation(deposit({ status })))).toBe(3_000);
      expect(pollingInterval(hasPendingLiquidityOperation(withdrawal({ status })))).toBe(3_000);
    },
  );

  it.each(['PREPARED', 'READY', 'BLOCKED', 'EXPIRED', 'SETTLED', 'RECOVERED', 'FAILED', 'CANCELLED'] as const)(
    'does not treat liquidity %s as an executing command',
    (status) => {
      expect(pollingInterval(hasPendingLiquidityOperation(deposit({ status })))).toBe(60_000);
      expect(pollingInterval(hasPendingLiquidityOperation(withdrawal({ status })))).toBe(60_000);
    },
  );

  it('does not infer a sent request from absent data', () => {
    expect(pollingInterval(hasPendingSwapOperation(undefined))).toBe(60_000);
    expect(pollingInterval(hasPendingLiquidityOperation(undefined))).toBe(60_000);
    expect(pollingInterval(hasPendingOnboardingOperation(undefined))).toBe(60_000);
    expect(pollingInterval(hasPendingOnboardingOperation(null))).toBe(60_000);
  });
});

describe('onboarding polling cadence', () => {
  it.each([
    'PARTY_SUBMITTING',
    'PARTY_UNRESOLVED',
    'LEDGER_PENDING',
    'LEDGER_SUBMITTING',
    'LEDGER_UNRESOLVED',
  ] as const)('observes %s while the venue is working', (status) => {
    expect(pollingInterval(hasPendingOnboardingOperation(onboarded({ status })))).toBe(3_000);
  });

  it.each(['AWAITING_REVIEW_AND_PARTY', 'AWAITING_REVIEW', 'AWAITING_PARTY'] as const)(
    'keeps discovering %s once a minute while a person must act',
    (status) => {
      const request = onboarded({ status, party: null, ledgerSteps: [] });
      expect(isSettling(request)).toBe(true);
      expect(pollingInterval(hasPendingOnboardingOperation(request))).toBe(60_000);
    },
  );

  it.each(['SUBMITTING', 'UNRESOLVED'] as const)(
    'observes party %s even before the operator reviews the application',
    (status) => {
      const request = onboarded({
        status: 'AWAITING_REVIEW_AND_PARTY',
        review: null,
        party: { ...onboarded().party!, status, confirmed: false },
        ledgerSteps: [],
      });
      expect(pollingInterval(hasPendingOnboardingOperation(request))).toBe(3_000);
    },
  );

  it('leaves a prepared but unsigned party at the background cadence', () => {
    const request = onboarded({
      status: 'AWAITING_PARTY',
      party: { ...onboarded().party!, status: 'PREPARED', confirmed: false },
      ledgerSteps: [],
    });
    expect(pollingInterval(hasPendingOnboardingOperation(request))).toBe(60_000);
  });

  it.each(['COMPLETED', 'REJECTED', 'PARTY_CONFLICT'] as const)(
    'does not reopen terminal %s because an old party field is unresolved',
    (status) => {
      const request = onboarded({
        status,
        party: { ...onboarded().party!, status: 'UNRESOLVED' },
      });
      expect(isSettling(request)).toBe(false);
      expect(pollingInterval(hasPendingOnboardingOperation(request))).toBe(60_000);
    },
  );
});

describe('pool proposal polling cadence', () => {
  it('keeps a proposal awaiting the DVV decision open at the background cadence', () => {
    const request = proposal();
    expect(isOpenPoolProposal(request)).toBe(true);
    expect(pollingInterval(hasPendingPoolProposalOperation(request))).toBe(60_000);
  });

  it.each(['SUBMITTING', 'UNRESOLVED'] as const)('observes proposal %s every three seconds', (status) => {
    expect(pollingInterval(hasPendingPoolProposalOperation(proposal({ status })))).toBe(3_000);
  });

  it.each(['PENDING', 'CREATED'] as const)('keeps observing %s while its decision is confirming', (status) => {
    expect(pollingInterval(hasPendingPoolProposalOperation(proposal({ status, decisionPending: true })))).toBe(3_000);
  });

  it.each(['CREATED', 'REJECTED', 'WITHDRAWN', 'FAILED'] as const)(
    'returns confirmed %s proposals to background cadence',
    (status) => {
      const request = proposal({ status });
      expect(isOpenPoolProposal(request)).toBe(false);
      expect(pollingInterval(hasPendingPoolProposalOperation(request))).toBe(60_000);
    },
  );
});
