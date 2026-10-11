import type { ReactNode } from 'react';
import { useDemoApi } from '../../app/runtime';
import { accessStepPoolId, ATTESTATION_STEP } from '../../lib/api/ledger-steps';
import type { LedgerStep, Onboarding, PoolAccessStatus, PoolSummary } from '../../lib/api/types';
import { ledgerStepLabels, ledgerStepTones, poolNameOf, type Tone } from '../../lib/labels';
import { StatusBadge } from '../../ui/Badge';
import { DataList } from '../../ui/Card';
import { CopyField } from '../../ui/CopyField';
import { Disclosure } from '../../ui/Disclosure';
import { Mono } from '../../ui/Mono';
import { SimulatedLedgerNotice } from '../../ui/SimulatedLedger';

export interface PoolAccessRow {
  poolId: string;
  label: string;
  tone: Tone;
  working: boolean;
}

/**
 * Every pool the trader holds or waits for. Onboarding steps start the list;
 * the current access read adds later grants and requests still on their way.
 */
export function poolAccessRows(
  onboarding: Onboarding,
  access: readonly PoolAccessStatus[] | undefined,
): PoolAccessRow[] {
  const rows = new Map<string, PoolAccessRow>();
  for (const step of onboarding.ledgerSteps) {
    const poolId = accessStepPoolId(step.key);
    if (poolId === null) continue;
    rows.set(poolId, {
      poolId,
      label: ledgerStepLabels[step.status],
      tone: ledgerStepTones[step.status],
      working: step.status === 'SUBMITTING',
    });
  }
  for (const status of access ?? []) {
    const { poolId, request } = status;
    if (status.hasAccess) rows.set(poolId, { poolId, label: 'Confirmed', tone: 'success', working: false });
    else if (request?.status === 'PENDING')
      rows.set(poolId, { poolId, label: 'Requested', tone: 'progress', working: false });
    else if (request?.status === 'APPROVING')
      rows.set(poolId, { poolId, label: 'Confirming', tone: 'progress', working: true });
    else if (request?.status === 'REJECTED' || request?.status === 'FAILED')
      rows.set(poolId, {
        poolId,
        label: request.status === 'REJECTED' ? 'Rejected' : 'Failed',
        tone: 'danger',
        working: false,
      });
    else if (rows.get(poolId)?.label === ledgerStepLabels.CONFIRMED) {
      rows.set(poolId, { poolId, label: 'Access required', tone: 'warning', working: false });
    }
  }
  return [...rows.values()];
}

function Summary({ label, badge }: { label: string; badge: ReactNode }) {
  return (
    <span className="flex flex-1 items-center justify-between gap-3 pr-2">
      <span>{label}</span>
      {badge}
    </span>
  );
}

function StepBadge({ step }: { step: LedgerStep }) {
  return (
    <StatusBadge
      tone={ledgerStepTones[step.status]}
      dot={step.status === 'SUBMITTING'}
      label={ledgerStepLabels[step.status]}
    />
  );
}

/** The attestation opens to its proof once the ledger confirms it. */
function Attestation({ step, partyId }: { step: LedgerStep; partyId: string | undefined }) {
  if (step.status !== 'CONFIRMED' || !step.contractId) {
    return (
      <div className="flex items-center justify-between gap-3">
        <span>KYC attestation</span>
        <StepBadge step={step} />
      </div>
    );
  }
  return (
    <Disclosure summary={<Summary label="KYC attestation" badge={<StepBadge step={step} />} />}>
      <CopyField label="Contract ID" value={step.contractId} />
      <DataList
        items={[
          { label: 'Issued by', value: <Mono>{step.issuer ?? 'Unknown'}</Mono> },
          { label: 'Your party', value: <Mono>{partyId ?? 'Unknown'}</Mono> },
          ...(step.updateId ? [{ label: 'Ledger update', value: <Mono>{step.updateId}</Mono> }] : []),
        ]}
      />
    </Disclosure>
  );
}

/** The ledger work onboarding started, kept current as access changes later. */
export function LedgerConfirmations({
  onboarding,
  pools,
  access,
}: {
  onboarding: Onboarding;
  pools: readonly PoolSummary[];
  access: readonly PoolAccessStatus[] | undefined;
}) {
  const demo = useDemoApi();
  const attestation = onboarding.ledgerSteps.find((step) => step.key === ATTESTATION_STEP);
  const rows = poolAccessRows(onboarding, access);
  return (
    <div className="flex flex-col gap-2">
      {demo ? <SimulatedLedgerNotice /> : null}
      {attestation ? <Attestation step={attestation} partyId={onboarding.party?.partyId} /> : null}
      {rows.length > 0 ? (
        <Disclosure summary={<Summary label="Pool access" badge={<StatusBadge label={String(rows.length)} />} />}>
          <ul className="flex flex-col gap-2" aria-live="polite">
            {rows.map((row) => (
              <li key={row.poolId} className="flex items-center justify-between gap-3">
                <span>{poolNameOf(pools, row.poolId)}</span>
                <StatusBadge tone={row.tone} dot={row.working} label={row.label} />
              </li>
            ))}
          </ul>
        </Disclosure>
      ) : null}
    </div>
  );
}
