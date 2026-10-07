import { useState } from 'react';
import type { Session } from './runtime';
import { FAUCET_SECTION } from '../features/tokens/navigation';

export type View =
  | { name: 'trader-dashboard' }
  | { name: 'trader-swap' | 'trader-liquidity'; poolId?: string; requests?: boolean }
  | { name: 'trader-onboarding' }
  | { name: typeof FAUCET_SECTION }
  | { name: 'operator-onboardings' }
  | { name: 'operator-onboarding'; onboardingId: string }
  | { name: 'operator-pools' }
  | { name: 'operator-settlement' }
  | { name: 'operator-proposal'; proposalId: string }
  | { name: 'new-pool-proposals' }
  | { name: 'operator-succession' }
  | { name: 'active-successions' };

/** Detail pages belong to their sidebar section. */
export type Section = Exclude<View['name'], 'operator-onboarding' | 'operator-proposal'>;

export function sectionOf(view: View): Section {
  switch (view.name) {
    case 'operator-onboarding': return 'operator-onboardings';
    case 'operator-proposal': return 'operator-pools';
    default: return view.name;
  }
}

export const sectionViews: Record<Section, View> = {
  [FAUCET_SECTION]: { name: FAUCET_SECTION },
  'trader-dashboard': { name: 'trader-dashboard' },
  'trader-swap': { name: 'trader-swap' },
  'trader-liquidity': { name: 'trader-liquidity' },
  'trader-onboarding': { name: 'trader-onboarding' },
  'operator-onboardings': { name: 'operator-onboardings' },
  'operator-pools': { name: 'operator-pools' },
  'operator-settlement': { name: 'operator-settlement' },
  'new-pool-proposals': { name: 'new-pool-proposals' },
  'operator-succession': { name: 'operator-succession' },
  'active-successions': { name: 'active-successions' },
};

function read(key: string | undefined): View {
  if (key) {
    try {
      const value: unknown = JSON.parse(window.sessionStorage.getItem(key) ?? 'null');
      if (value && typeof value === 'object' && 'name' in value && typeof value.name === 'string' &&
        Object.hasOwn(sectionViews, value.name)) {
        const section = value.name as Section;
        if (section === 'trader-swap' || section === 'trader-liquidity') return {
          name: section,
          poolId: 'poolId' in value && typeof value.poolId === 'string' ? value.poolId : undefined,
          requests: 'requests' in value && value.requests === true,
        };
        return sectionViews[section];
      }
    } catch { /* Storage can be unavailable, or contain an older malformed value. */ }
  }
  return sectionViews['trader-dashboard'];
}

/** Tab-local navigation only; forms, identities and signing material are never saved. */
export function useWorkspaceLocation(session: Session) {
  const actor = session.current;
  const key = actor ? `dex:workspace:${session.mode}:${actor.accountId}:${actor.role}` : undefined;
  const [requested, setRequested] = useState(() => read(key));
  function navigate(next: View) {
    if (key) {
      const saved = next.name === 'trader-swap' || next.name === 'trader-liquidity'
        ? { name: next.name, poolId: next.poolId, requests: next.requests }
        : { name: sectionOf(next) };
      try { window.sessionStorage.setItem(key, JSON.stringify(saved)); }
      catch { /* Navigation still works when the browser refuses storage. */ }
    }
    setRequested(next);
  }
  return { requested, navigate };
}
