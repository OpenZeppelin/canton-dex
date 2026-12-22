import {
  DexClientError,
  type DexClient,
  type LiquidityRequestKind,
  type LiquidityRequestStatus,
  type LiquidityRequestSubmission,
  type ProblemCode,
} from '@canton-dex/client';
import {
  isUserRejection,
  WalletError,
  type Cip103Wallet,
  type SnapSignature,
  type SnapWallet,
} from '@canton-dex/client/wallets';
import { useEffect, useRef, useState } from 'react';
import { clearActivityReference, saveActivityReference, type ActivityPool } from '../../app/activityReferences';
import { useAction } from '../../app/async';
import { toError } from '../../app/helpers';
import { useWalletConnection } from '../../app/walletConnection';
import { requireSnapParty, useWalletAttempt, useWalletRejection } from '../../app/walletAttempt';
import { verifySnapFingerprint } from './helpers';

type PreparedRequest = { outcome: 'prepared'; requestId: string; wallet: 'snap' | 'cip103' };

/** How one kind of liquidity request is prepared, signed by either wallet, submitted and reconciled. */
export interface LiquidityRequestFlow<Q, P extends PreparedRequest> {
  kind: LiquidityRequestKind;
  prepare: (requestId: string, quote: Q) => Promise<P | LiquidityRequestStatus>;
  signSnap: (wallet: SnapWallet, preparation: P, quote: Q, partyId: string, keyIndex: number) => Promise<SnapSignature>;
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

/** What the ticket knows of its request: the venue's status, or that the trader must review a new quote. */
type RequestState = LiquidityRequestStatus | { outcome: 'requote' };

/** How often a ticket checks a recorded request until its result is final. */
export const RESULT_POLL_MS = 2_000;
// An unconfirmed request needs a ledger history scan, so check it less often than a recorded result.
const PENDING_POLL_MS = 30_000;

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
 * instead of signing another. Account activity keeps the ID with the pool and its symbols, since the venue's status
 * names no pool, unless a refusal proves the request never reached Canton.
 */
export function useLiquidityRequest<Q, P extends PreparedRequest>(
  client: DexClient,
  flow: LiquidityRequestFlow<Q, P>,
  { poolId, baseSymbol, quoteSymbol }: ActivityPool,
  onFinished: () => void,
) {
  const { identity } = useWalletConnection();
  const { session, wallet, isMounted, verify, withReservation } = useWalletAttempt();
  const { kind } = flow;
  const pendingKey = JSON.stringify([`${kind}-request`, identity, poolId]);
  const [status, setStatus] = useState<RequestState | undefined>(() => {
    const requestId = sessionStorage.getItem(pendingKey);
    return requestId ? { outcome: 'pending', requestId } : undefined;
  });
  const [lateFailure, setLateFailure] = useState<Error>();
  const requiresQuote = status?.outcome === 'expired' || status?.outcome === 'requote';
  const nextRequestId = useRef<string>(undefined);

  const isPendingSaved = (requestId: string) => sessionStorage.getItem(pendingKey) === requestId;

  function clearPendingRequest(requestId: string) {
    if (isPendingSaved(requestId)) sessionStorage.removeItem(pendingKey);
  }

  /** Forgets a request that a definite refusal proves did not reach Canton, also after the trader left the pool. */
  function discardRequest(requestId: string) {
    clearPendingRequest(requestId);
    clearActivityReference(identity, { kind, id: requestId });
    if (isMounted())
      setStatus((current) => (current?.outcome === 'pending' && current.requestId === requestId ? undefined : current));
  }

  function saveRequestStatus(next: LiquidityRequestStatus) {
    if (!isMounted()) return next.outcome;
    if (next.outcome !== 'expired')
      saveActivityReference(identity, { kind, id: next.requestId, pool: { poolId, baseSymbol, quoteSymbol } });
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
        if (next.outcome !== 'pending' || isPendingSaved(id)) return saveRequestStatus(next);
      });
    if (pendingId) return reconcileRequest(pendingId);
    if (!quote || requiresQuote || (!session && !wallet)) return;
    const verifyCurrentWallet = () => {
      verify(`The wallet connection changed. Review the ${kind} again.`);
    };

    const requestId = (nextRequestId.current ??= crypto.randomUUID());
    const markPending = () => {
      verifyCurrentWallet();
      saveRequestStatus({ outcome: 'pending', requestId });
    };
    // The wallet can report a failure after the approval returned. Only a rejection proves that nothing was submitted.
    const onLateFailure = (reason: Error) => {
      if (!isPendingSaved(requestId)) return;
      if (isUserRejection(reason)) discardRequest(requestId);
      if (isMounted()) setLateFailure(reason);
    };
    const approved = await withReservation(async () => {
      try {
        const onboarding = await client.onboarding.loadOwnOnboarding();
        verifyCurrentWallet();
        const partyId = onboarding?.verifiedPartyId;
        if (!partyId) throw new Error(`Your account needs a verified party to sign a ${kind}.`);
        const preparation = await flow.prepare(requestId, quote);
        verifyCurrentWallet();
        if (preparation.outcome !== 'prepared') {
          saveRequestStatus(preparation);
          return false;
        }
        if (preparation.wallet === 'snap') {
          const snap = requireSnapParty(onboarding, session, 'Connect the Snap wallet for your verified party.');
          nextRequestId.current = undefined;
          const signed = await flow.signSnap(snap.session.wallet, preparation, quote, partyId, keyIndex);
          verifySnapFingerprint(signed.fingerprint, snap.party.publicKeyFingerprint, keyIndex);
          markPending();
          saveRequestStatus(await flow.submit(requestId, { signature: signed.signature }));
          return false;
        }
        if (!wallet) throw new Error('Connect the CIP-0103 wallet for your verified party.');
        await flow.approveCip103(wallet, preparation, quote, partyId, markPending, onLateFailure);
        return true;
      } catch (cause) {
        const requote = cause instanceof DexClientError && cause.hasCode(...flow.requoteCodes);
        const marked = isPendingSaved(requestId);
        if (requote || (marked && wallet && isUserRejection(cause))) {
          discardRequest(requestId);
          if (requote && isMounted()) setStatus({ outcome: 'requote' });
          throw cause;
        }
        if (!isMounted()) throw cause;
        if (session && cause instanceof WalletError && cause.kind === 'rejected') nextRequestId.current = requestId;
        if (marked && (await reconcileRequest(requestId)) === 'confirmed') return false;
        throw cause;
      }
    });
    if (approved && isMounted()) await reconcileRequest(requestId);
  });

  useWalletRejection(pendingId || undefined, (id) => {
    if (!isPendingSaved(id)) return;
    discardRequest(id);
    action.clearError();
  });

  // A restored request is checked immediately, then periodically until recorded, rejected or expired.
  useEffect(() => {
    if (pendingId && isPendingSaved(pendingId)) void action.perform();
  }, []);

  useEffect(() => {
    if (!pendingId || action.pending) return;
    const timer = setInterval(() => {
      if (!document.hidden && isPendingSaved(pendingId)) void action.perform();
    }, PENDING_POLL_MS);
    return () => {
      clearInterval(timer);
    };
  }, [pendingId, action.pending]);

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
    pending: action.pending,
    error: action.error ?? lateFailure,
    followError,
    following: Boolean(followedId),
    pendingId,
    recorded,
    requiresQuote,
    canAuthorize: Boolean(!requiresQuote && (session || wallet)),
    needsKeyIndex: Boolean(session),
    authorize: (quote: Q, keyIndex = 0) => action.perform(quote, keyIndex),
    checkStatus: () => action.perform(),
    reset() {
      nextRequestId.current = undefined;
      setStatus(undefined);
      setLateFailure(undefined);
      action.clearError();
    },
  };
}
