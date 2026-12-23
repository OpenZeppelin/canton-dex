import type { Onboarding } from '@canton-dex/client';
import type { SnapSession } from '@canton-dex/client/wallets';
import { useCallback, useEffect, useEffectEvent, useRef } from 'react';
import { useWalletConnection } from './walletConnection';

/** A restored request no longer has the callback that was waiting for wallet approval. */
export function useWalletRejection(
  commandId: string | undefined,
  discard: (id: string) => void,
  onFailed?: (error: Error) => void,
) {
  const { cip103Wallet } = useWalletConnection();
  const onRejected = useEffectEvent(discard);
  useEffect(() => {
    if (!commandId) return;
    const reject = () => {
      onRejected(commandId);
    };
    return cip103Wallet?.watchRejection?.(commandId, reject, ...(onFailed ? [onFailed] : []));
  }, [cip103Wallet, commandId, onFailed]);
}

/** Tells whether the component is still mounted, so a result that arrives after it closed is not used. */
export function useMounted() {
  const mounted = useRef(false);
  useEffect(() => {
    mounted.current = true;
    return () => {
      mounted.current = false;
    };
  }, []);
  return useCallback(() => mounted.current, []);
}

/**
 * The wallet that a signing attempt starts with. The attempt is current while the component is mounted and the same
 * wallet is connected. `withReservation` keeps a CIP-0103 wallet reserved while `run` uses it.
 */
export function useWalletAttempt() {
  const { connection, snapSession: session, cip103Wallet: wallet } = useWalletConnection();
  const isMounted = useMounted();
  function isCurrent() {
    const current = connection.getSnapshot();
    return isMounted() && current.snapSession === session && current.cip103Wallet === wallet;
  }
  return {
    session,
    wallet,
    isMounted,
    isCurrent,
    verify: (message: string) => {
      if (!isCurrent()) throw new Error(message);
    },
    withReservation: async <T>(run: () => Promise<T>) => {
      wallet?.reserve?.();
      try {
        return await run();
      } finally {
        wallet?.release?.();
      }
    },
  };
}

/** The Snap registration of the account's verified party and the connected Snap that signs for it, or throws `message`. */
export function requireSnapParty(onboarding: Onboarding, session: SnapSession | null, message: string) {
  const { party, verifiedPartyId } = onboarding;
  if (!session || party?.status !== 'CONFIRMED' || party.partyId !== verifiedPartyId) throw new Error(message);
  return { session, party };
}
