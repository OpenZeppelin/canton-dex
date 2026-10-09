import { useState } from 'react';
import type { Session } from './runtime';
import { FAUCET_SECTION } from '../features/tokens/navigation';

export type View =
  | { name: 'trader-dashboard' }
  | { name: 'trader-key-index' }
  | { name: 'trader-pools' }
  | { name: 'trader-swap'; poolId?: string; requests?: boolean }
  | {
      name: 'trader-liquidity';
      poolId?: string;
      requests?: boolean;
      activity?: 'swaps' | 'deposits' | 'withdrawals';
      manage?: boolean;
    }
  | { name: 'trader-onboarding' }
  | { name: typeof FAUCET_SECTION }
  | { name: 'operator-onboardings' }
  | { name: 'operator-onboarding'; onboardingId: string }
  | { name: 'operator-pools' }
  | { name: 'operator-access' }
  | { name: 'operator-home' }
  | { name: 'succession-invitation' }
  | { name: 'operator-settlement' }
  | { name: 'operator-proposal'; proposalId: string }
  | { name: 'new-pool-proposals' }
  | { name: 'active-pools' };

/** Detail pages belong to their workspace section. */
export type Section = Exclude<
  View['name'],
  'operator-onboarding' | 'operator-proposal' | 'operator-home' | 'succession-invitation'
>;

export function sectionOf(view: View): Section | undefined {
  switch (view.name) {
    case 'operator-onboarding':
      return 'operator-onboardings';
    case 'operator-proposal':
      return 'operator-pools';
    case 'operator-home':
    case 'succession-invitation':
      return undefined;
    default:
      return view.name;
  }
}

export const sectionViews: Record<Section, View> = {
  [FAUCET_SECTION]: { name: FAUCET_SECTION },
  'trader-dashboard': { name: 'trader-dashboard' },
  'trader-key-index': { name: 'trader-key-index' },
  'trader-pools': { name: 'trader-pools' },
  'trader-swap': { name: 'trader-swap' },
  'trader-liquidity': { name: 'trader-liquidity' },
  'trader-onboarding': { name: 'trader-onboarding' },
  'operator-onboardings': { name: 'operator-onboardings' },
  'operator-pools': { name: 'operator-pools' },
  'operator-access': { name: 'operator-access' },
  'operator-settlement': { name: 'operator-settlement' },
  'new-pool-proposals': { name: 'new-pool-proposals' },
  'active-pools': { name: 'active-pools' },
};

function read(key: string | undefined): View {
  if (key) {
    try {
      const value: unknown = JSON.parse(window.sessionStorage.getItem(key) ?? 'null');
      if (value && typeof value === 'object' && 'name' in value && typeof value.name === 'string') {
        if (value.name === 'succession-invitation') return { name: value.name };
        if (value.name === 'operator-succession' || value.name === 'active-successions')
          return sectionViews['active-pools'];
        if (!Object.hasOwn(sectionViews, value.name)) return sectionViews['trader-dashboard'];
        const section = value.name as Section;
        if (section === 'trader-swap' || section === 'trader-liquidity') {
          const selection = {
            poolId: 'poolId' in value && typeof value.poolId === 'string' ? value.poolId : undefined,
            requests: 'requests' in value && value.requests === true,
          };
          if (section === 'trader-swap') return { name: section, ...selection };
          return {
            name: section,
            ...selection,
            activity:
              'activity' in value &&
              (value.activity === 'swaps' || value.activity === 'deposits' || value.activity === 'withdrawals')
                ? value.activity
                : undefined,
          };
        }
        return sectionViews[section];
      }
    } catch {
      /* Storage can be unavailable, or contain an older malformed value. */
    }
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
      const saved =
        next.name === 'trader-swap' || next.name === 'trader-liquidity'
          ? {
              name: next.name,
              poolId: next.poolId,
              requests: next.requests,
              ...(next.name === 'trader-liquidity' ? { activity: next.activity } : {}),
            }
          : { name: sectionOf(next) ?? next.name };
      try {
        window.sessionStorage.setItem(key, JSON.stringify(saved));
      } catch {
        /* Navigation still works when the browser refuses storage. */
      }
    }
    setRequested(next);
  }
  return { requested, navigate };
}
