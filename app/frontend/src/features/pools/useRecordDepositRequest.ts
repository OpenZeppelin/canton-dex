import { DexClientError, type DepositQuote, type DepositStatus, type DexClient } from '@canton-dex/client';
import { approveCip103Deposit, isUserRejection, WalletError } from '@canton-dex/client/wallets';
import { useEffect, useRef, useState } from 'react';
import { useAction } from '../../app/async';
import { useWalletConnection } from '../../app/walletConnection';

export function useRecordDepositRequest(client: DexClient, poolId: string) {
  const { connection, identity, snapSession, cip103Wallet } = useWalletConnection();
  const pendingKey = JSON.stringify(['deposit-request', identity, poolId]);
  const [status, setStatus] = useState<DepositStatus | { outcome: 'requote' } | undefined>(() => {
    const requestId = sessionStorage.getItem(pendingKey);
    return requestId ? { outcome: 'pending', requestId } : undefined;
  });
  const requiresQuote = status?.outcome === 'expired' || status?.outcome === 'requote';
  const attemptId = useRef<string>(undefined);
  const mounted = useRef(false);
  useEffect(() => {
    mounted.current = true;
    return () => {
      mounted.current = false;
    };
  }, []);

  function clearPendingRequest(requestId: string) {
    if (sessionStorage.getItem(pendingKey) === requestId) sessionStorage.removeItem(pendingKey);
  }

  function saveDepositStatus(next: DepositStatus) {
    if (!mounted.current) return next.outcome;
    if (next.outcome === 'pending') sessionStorage.setItem(pendingKey, next.requestId);
    else clearPendingRequest(next.requestId);
    setStatus(next);
    if (next.outcome === 'expired') throw new Error('The deposit preparation expired. Review a new quote.');
    return next.outcome;
  }

  const pendingId = status?.outcome === 'pending' && status.requestId;
  const action = useAction(async (quote?: DepositQuote, keyIndex: number = 0) => {
    const reconcileDeposit = (id: string) => client.depositRequests.reconcileDeposit(id).then(saveDepositStatus);
    if (pendingId) return reconcileDeposit(pendingId);
    if (!quote || requiresQuote || (!snapSession && !cip103Wallet)) return;

    function verifyCurrentWallet() {
      const current = connection.getSnapshot();
      if (!mounted.current || current.snapSession !== snapSession || current.cip103Wallet !== cip103Wallet)
        throw new Error('The wallet connection changed. Review the deposit again.');
    }

    const requestId = (attemptId.current ??= crypto.randomUUID());
    const markPending = () => {
      verifyCurrentWallet();
      saveDepositStatus({ outcome: 'pending', requestId });
    };
    cip103Wallet?.reserve?.();
    try {
      const onboarding = await client.onboarding.loadOwnOnboarding();
      verifyCurrentWallet();
      const partyId = onboarding?.verifiedPartyId;
      if (!partyId) throw new Error('Your account needs a verified party to sign a deposit.');
      const preparation = await client.depositRequests.prepareDeposit(requestId, quote);
      verifyCurrentWallet();
      if (preparation.outcome !== 'prepared') return saveDepositStatus(preparation);
      if (preparation.wallet === 'snap') {
        const party = onboarding.party;
        if (!snapSession || party?.status !== 'CONFIRMED' || party.partyId !== partyId)
          throw new Error('Connect the Snap wallet for your verified party.');
        attemptId.current = undefined;
        const { signature, fingerprint } = await snapSession.wallet.signDeposit(preparation, quote, partyId, keyIndex);
        if (fingerprint !== party.publicKeyFingerprint)
          throw new Error(`The Snap key at index ${String(keyIndex)} does not match your registered party.`);
        markPending();
        return saveDepositStatus(await client.depositRequests.submitDeposit(requestId, { signature }));
      }
      if (!cip103Wallet) throw new Error('Connect the CIP-0103 wallet for your verified party.');
      await approveCip103Deposit(cip103Wallet, preparation, quote, partyId, markPending);
    } catch (cause) {
      if (!mounted.current) throw cause;
      if (snapSession && cause instanceof WalletError && cause.kind === 'rejected') attemptId.current = requestId;
      if (cause instanceof DexClientError && cause.hasCode('DEPOSIT_REJECTED', 'DEPOSIT_QUOTE_CHANGED')) {
        clearPendingRequest(requestId);
        setStatus({ outcome: 'requote' });
      } else if (sessionStorage.getItem(pendingKey) === requestId) {
        if (cip103Wallet && isUserRejection(cause)) {
          sessionStorage.removeItem(pendingKey);
          setStatus(undefined);
        } else if ((await reconcileDeposit(requestId)) === 'confirmed') return;
      }
      throw cause;
    } finally {
      cip103Wallet?.release?.();
    }
    if (mounted.current) await reconcileDeposit(requestId);
  });

  return {
    ...action,
    pendingId,
    confirmedId: status?.outcome === 'confirmed' && status.requestId,
    requiresQuote,
    canSign: Boolean(!requiresQuote && (snapSession || cip103Wallet)),
    needsKeyIndex: Boolean(snapSession),
    reset() {
      attemptId.current = undefined;
      setStatus(undefined);
      action.clearError();
    },
  };
}
