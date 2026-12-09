import {
  DexClientError,
  type DexClient,
  type LiquidityRequestKind,
  type LiquidityRequestStatus,
  type LiquidityRequestSubmission,
  type ProblemCode,
} from '@canton-dex/client';
import { isUserRejection, WalletError, type Cip103Wallet, type SnapWallet } from '@canton-dex/client/wallets';
import { useEffect, useRef, useState } from 'react';
import { clearActivityReference, saveActivityReference } from '../../app/activityReferences';
import { useAction } from '../../app/async';
import { useWalletConnection } from '../../app/walletConnection';
import { verifySnapFingerprint } from './helpers';

type PreparedRequest = { outcome: 'prepared'; requestId: string; wallet: 'snap' | 'cip103' };

/** How one kind of liquidity request is prepared, signed by either wallet, submitted and reconciled. */
export interface LiquidityRequestFlow<Q, P extends PreparedRequest> {
  kind: LiquidityRequestKind;
  prepare: (requestId: string, quote: Q) => Promise<P | LiquidityRequestStatus>;
  signSnap: (
    wallet: SnapWallet,
    preparation: P,
    quote: Q,
    partyId: string,
    keyIndex: number,
  ) => Promise<{ signature: string; fingerprint: string }>;
  submit: (requestId: string, submission: LiquidityRequestSubmission) => Promise<LiquidityRequestStatus>;
  approveCip103: (
    wallet: Cip103Wallet,
    preparation: P,
    quote: Q,
    partyId: string,
    onBeforeApproval: () => void,
  ) => Promise<void>;
  reconcile: (requestId: string) => Promise<LiquidityRequestStatus>;
  /** The problem codes after which the trader must review a new quote. */
  requoteCodes: ProblemCode[];
}

/**
 * Prepares, signs and confirms one liquidity request of the pool at a time. The request is marked pending in session
 * storage before a wallet may submit it, so a reload or a later visit to the pool reconciles it instead of signing
 * another. Its ID also stays in this browser's record for the Account activity, unless a refusal proves that it did not
 * reach Canton.
 */
export function useLiquidityRequest<Q, P extends PreparedRequest>(
  client: DexClient,
  flow: LiquidityRequestFlow<Q, P>,
  poolId: string,
) {
  const { connection, identity, snapSession, cip103Wallet } = useWalletConnection();
  const { kind } = flow;
  const pendingKey = JSON.stringify([`${kind}-request`, identity, poolId]);
  const [status, setStatus] = useState<LiquidityRequestStatus | { outcome: 'requote' } | undefined>(() => {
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

  function saveRequestStatus(next: LiquidityRequestStatus) {
    if (!mounted.current) return next.outcome;
    if (next.outcome !== 'expired') saveActivityReference(identity, { kind, id: next.requestId });
    if (next.outcome === 'pending') sessionStorage.setItem(pendingKey, next.requestId);
    else clearPendingRequest(next.requestId);
    setStatus(next);
    if (next.outcome === 'expired') throw new Error(`The ${kind} preparation expired. Review a new quote.`);
    return next.outcome;
  }

  const pendingId = status?.outcome === 'pending' && status.requestId;
  const action = useAction(async (quote?: Q, keyIndex: number = 0) => {
    const reconcileRequest = (id: string) => flow.reconcile(id).then(saveRequestStatus);
    if (pendingId) return reconcileRequest(pendingId);
    if (!quote || requiresQuote || (!snapSession && !cip103Wallet)) return;

    function verifyCurrentWallet() {
      const current = connection.getSnapshot();
      if (!mounted.current || current.snapSession !== snapSession || current.cip103Wallet !== cip103Wallet)
        throw new Error(`The wallet connection changed. Review the ${kind} again.`);
    }

    const requestId = (attemptId.current ??= crypto.randomUUID());
    const markPending = () => {
      verifyCurrentWallet();
      saveRequestStatus({ outcome: 'pending', requestId });
    };
    cip103Wallet?.reserve?.();
    try {
      const onboarding = await client.onboarding.loadOwnOnboarding();
      verifyCurrentWallet();
      const partyId = onboarding?.verifiedPartyId;
      if (!partyId) throw new Error(`Your account needs a verified party to sign a ${kind}.`);
      const preparation = await flow.prepare(requestId, quote);
      verifyCurrentWallet();
      if (preparation.outcome !== 'prepared') return saveRequestStatus(preparation);
      if (preparation.wallet === 'snap') {
        const party = onboarding.party;
        if (!snapSession || party?.status !== 'CONFIRMED' || party.partyId !== partyId)
          throw new Error('Connect the Snap wallet for your verified party.');
        attemptId.current = undefined;
        const { signature, fingerprint } = await flow.signSnap(
          snapSession.wallet,
          preparation,
          quote,
          partyId,
          keyIndex,
        );
        verifySnapFingerprint(fingerprint, party.publicKeyFingerprint, keyIndex);
        markPending();
        return saveRequestStatus(await flow.submit(requestId, { signature }));
      }
      if (!cip103Wallet) throw new Error('Connect the CIP-0103 wallet for your verified party.');
      await flow.approveCip103(cip103Wallet, preparation, quote, partyId, markPending);
    } catch (cause) {
      const requote = cause instanceof DexClientError && cause.hasCode(...flow.requoteCodes);
      const marked = sessionStorage.getItem(pendingKey) === requestId;
      // A definite refusal proves that the request did not reach Canton, also after the trader left the pool.
      if (requote || (marked && cip103Wallet && isUserRejection(cause))) {
        clearPendingRequest(requestId);
        clearActivityReference(identity, { kind, id: requestId });
        if (mounted.current) setStatus(requote ? { outcome: 'requote' } : undefined);
        throw cause;
      }
      if (!mounted.current) throw cause;
      if (snapSession && cause instanceof WalletError && cause.kind === 'rejected') attemptId.current = requestId;
      if (marked && (await reconcileRequest(requestId)) === 'confirmed') return;
      throw cause;
    } finally {
      cip103Wallet?.release?.();
    }
    if (mounted.current) await reconcileRequest(requestId);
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
