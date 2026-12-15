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
import { toError } from '../../app/helpers';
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
    onLateFailure: (reason: Error) => void,
  ) => Promise<void>;
  reconcile: (requestId: string) => Promise<LiquidityRequestStatus>;
  /** The problem codes after which the trader must review a new quote. */
  requoteCodes: ProblemCode[];
}

/** How often a ticket checks a recorded request until its result is final. */
export const RESULT_POLL_MS = 2_000;

/**
 * Whether the request can still change: not yet recorded, or recorded and queued, deferred or with its funds still
 * returning.
 */
function isUnfinished(status: LiquidityRequestStatus) {
  if (status.outcome !== 'confirmed') return status.outcome === 'pending';
  const { result } = status;
  if (result.outcome === 'not-settled') return result.funds === 'returning';
  return result.outcome !== 'settled';
}

/**
 * Prepares, signs and confirms one liquidity request of the pool at a time, then follows its result until it is final
 * and calls `onFinished` once it is, since the trader's balances then changed. The request stays in session storage
 * from before a wallet may submit it until its result is final, so a reload or a later visit to the pool follows it
 * instead of signing another. Account activity keeps the ID unless a refusal proves the request never reached Canton.
 */
export function useLiquidityRequest<Q, P extends PreparedRequest>(
  client: DexClient,
  flow: LiquidityRequestFlow<Q, P>,
  poolId: string,
  onFinished: () => void,
) {
  const { connection, identity, snapSession, cip103Wallet } = useWalletConnection();
  const { kind } = flow;
  const pendingKey = JSON.stringify([`${kind}-request`, identity, poolId]);
  const [status, setStatus] = useState<LiquidityRequestStatus | { outcome: 'requote' } | undefined>(() => {
    const requestId = sessionStorage.getItem(pendingKey);
    return requestId ? { outcome: 'pending', requestId } : undefined;
  });
  const [lateFailure, setLateFailure] = useState<Error>();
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

  /** Forgets a request that a definite refusal proves did not reach Canton, also after the trader left the pool. */
  function discardRequest(requestId: string) {
    clearPendingRequest(requestId);
    clearActivityReference(identity, { kind, id: requestId });
    if (mounted.current)
      setStatus((current) => (current?.outcome === 'pending' && current.requestId === requestId ? undefined : current));
  }

  function saveRequestStatus(next: LiquidityRequestStatus) {
    if (!mounted.current) return next.outcome;
    if (next.outcome !== 'expired') saveActivityReference(identity, { kind, id: next.requestId });
    if (isUnfinished(next)) sessionStorage.setItem(pendingKey, next.requestId);
    else clearPendingRequest(next.requestId);
    setStatus(next);
    if (next.outcome === 'expired') throw new Error(`The ${kind} preparation expired. Review a new quote.`);
    return next.outcome;
  }

  const pendingId = status?.outcome === 'pending' && status.requestId;
  const recorded = status?.outcome === 'confirmed' ? status : undefined;
  const followedId = recorded && isUnfinished(recorded) && recorded.requestId;
  const action = useAction(async (quote?: Q, keyIndex: number = 0) => {
    setLateFailure(undefined);
    // A request discarded while the check ran stays discarded.
    const reconcileRequest = (id: string) =>
      flow.reconcile(id).then((next) => {
        if (next.outcome !== 'pending' || sessionStorage.getItem(pendingKey) === id) return saveRequestStatus(next);
      });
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
    // The wallet can report a failure after the approval returned. Only a rejection proves that nothing was submitted.
    const onLateFailure = (reason: Error) => {
      if (sessionStorage.getItem(pendingKey) !== requestId) return;
      if (isUserRejection(reason)) discardRequest(requestId);
      if (mounted.current) setLateFailure(reason);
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
      await flow.approveCip103(cip103Wallet, preparation, quote, partyId, markPending, onLateFailure);
    } catch (cause) {
      const requote = cause instanceof DexClientError && cause.hasCode(...flow.requoteCodes);
      const marked = sessionStorage.getItem(pendingKey) === requestId;
      if (requote || (marked && cip103Wallet && isUserRejection(cause))) {
        discardRequest(requestId);
        if (requote && mounted.current) setStatus({ outcome: 'requote' });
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

  // A request restored from session storage is checked once on mount.
  useEffect(() => {
    if (pendingId) void action.perform();
  }, []);

  // A recorded request is checked while the tab shows until its result is final. A failed check keeps the shown result.
  const [followError, setFollowError] = useState<Error>();
  useEffect(() => {
    if (!followedId) return;
    let stopped = false;
    let checking = false;
    const timer = setInterval(() => {
      if (checking || document.visibilityState === 'hidden') return;
      checking = true;
      flow
        .reconcile(followedId)
        .then((next) => {
          if (stopped) return;
          setFollowError(undefined);
          saveRequestStatus(next);
        })
        .catch((cause: unknown) => {
          if (!stopped) setFollowError(toError(cause));
        })
        .finally(() => {
          checking = false;
        });
    }, RESULT_POLL_MS);
    return () => {
      stopped = true;
      clearInterval(timer);
      setFollowError(undefined);
    };
  }, [followedId]);

  const finishedId = recorded && !isUnfinished(recorded) && recorded.requestId;
  useEffect(() => {
    if (finishedId) onFinished();
  }, [finishedId, onFinished]);

  return {
    ...action,
    error: action.error ?? lateFailure,
    followError,
    following: Boolean(followedId),
    pendingId,
    recorded,
    requiresQuote,
    canSign: Boolean(!requiresQuote && (snapSession || cip103Wallet)),
    needsKeyIndex: Boolean(snapSession),
    reset() {
      attemptId.current = undefined;
      setStatus(undefined);
      setLateFailure(undefined);
      action.clearError();
    },
  };
}
