import type { DexClient, Onboarding } from '@canton-dex/client';
import { useAsync, type AsyncRead } from '../../app/async';

/**
 * All onboardings, read again every minute. A screen that receives the operator workspace's read uses it, so one read
 * serves every screen; without it, the screen reads the onboardings itself.
 */
export function useOnboardings(client: DexClient, shared?: AsyncRead<Onboarding[]>): AsyncRead<Onboarding[]> {
  const own = useAsync((signal) => client.admin.listOnboardings({ signal }), {
    enabled: !shared,
    pollWhile: () => true,
  });
  return shared ?? own;
}
