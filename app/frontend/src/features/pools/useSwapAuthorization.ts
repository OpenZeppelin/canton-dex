import { DexClientError, type DexClient, type LiquidityRequestStatus, type SwapTerms } from '@canton-dex/client';
import { approveCip103Swap, isUserRejection } from '@canton-dex/client/wallets';
import { useEffect, useRef, useState } from 'react';
import { useAction } from '../../app/async';
import { useWalletConnection } from '../../app/walletConnection';
import { isRejectedSignature, verifySnapFingerprint } from './helpers';

/**
 * The terms the trader reviewed. A CIP-0103 wallet shows them only to the participant that prepares its transaction. For
 * a Snap, the venue prepares the transaction, so it receives the terms when the trader authorizes the swap.
 */
type ReviewedSwap = Omit<SwapTerms, 'requestId'>;

/** A swap that the wallet may have submitted. Session storage keeps no terms, only what the venue checks it by. */
interface SwapIntent {
  requestId: string;
  grantCid: string;
}

/**
 * The venue's status of a swap the wallet may have submitted: `pending` until Canton records it (`confirmed`) or the
 * ledger passes its deadline without it (`expired`). While it is pending, the trader must not authorize it again.
 * `refused`: the venue refused the dispatch of a CIP-0103 swap. The trader checks swap activity and reviews the swap
 * again.
 */
type SwapIntentStatus = { outcome: LiquidityRequestStatus['outcome']; intent: SwapIntent } | { outcome: 'refused' };

/** One authorization of a review, with its clock and the Snap key to use for signing. */
interface SwapAttempt {
  reviewed: ReviewedSwap;
  isReviewCurrent: () => boolean;
  getVenueTimeMs: () => number;
  keyIndex: number;
}

function parseSwapIntent(text: string | null): SwapIntent | undefined {
  try {
    const value: unknown = JSON.parse(text ?? 'null');
    if (
      typeof value === 'object' &&
      value !== null &&
      'requestId' in value &&
      typeof value.requestId === 'string' &&
      'grantCid' in value &&
      typeof value.grantCid === 'string'
    )
      return { requestId: value.requestId, grantCid: value.grantCid };
  } catch {
    return undefined;
  }
  return undefined;
}

/**
 * Asks the trader's wallet to authorize one reviewed swap of the pool. A CIP-0103 wallet prepares and submits the swap
 * on its participant. A Snap signs the transaction that the venue prepares, and the venue submits it. The swap is
 * marked pending in session storage before it can reach the ledger, so a reload or a later visit asks the venue for its
 * status instead of asking the wallet again.
 */
export function useSwapAuthorization(client: DexClient, poolId: string) {
  const { connection, identity, snapSession, cip103Wallet } = useWalletConnection();
  const intentKey = JSON.stringify(['swap-request', identity, poolId]);
  const [status, setStatus] = useState<SwapIntentStatus | undefined>(() => {
    const intent = parseSwapIntent(sessionStorage.getItem(intentKey));
    return intent && { outcome: 'pending', intent };
  });
  const [lateFailure, setLateFailure] = useState<Error>();
  const mounted = useRef(false);
  useEffect(() => {
    mounted.current = true;
    return () => {
      mounted.current = false;
    };
  }, []);

  const isIntentSaved = (requestId: string) =>
    parseSwapIntent(sessionStorage.getItem(intentKey))?.requestId === requestId;

  function clearIntent(requestId: string) {
    if (isIntentSaved(requestId)) sessionStorage.removeItem(intentKey);
  }

  /** Forgets an attempt that cannot reach the ledger. */
  function discardIntent(requestId: string) {
    clearIntent(requestId);
    if (mounted.current)
      setStatus((current) =>
        current?.outcome === 'pending' && current.intent.requestId === requestId ? undefined : current,
      );
  }

  function applyStatus(intent: SwapIntent, { outcome }: LiquidityRequestStatus) {
    if (outcome === 'pending') sessionStorage.setItem(intentKey, JSON.stringify(intent));
    else clearIntent(intent.requestId);
    if (mounted.current) setStatus({ outcome, intent });
  }

  async function checkIntent(intent: SwapIntent) {
    const { requestId, grantCid } = intent;
    const result = await client.swaps.reconcileSwapRequest(requestId, grantCid).catch((cause: unknown) => {
      if (isIntentSaved(requestId)) throw cause;
    });
    if (!isIntentSaved(requestId)) discardIntent(requestId);
    else if (result) applyStatus(intent, result);
  }

  const pendingIntent = status?.outcome === 'pending' ? status.intent : undefined;
  const action = useAction(async (attempt?: SwapAttempt) => {
    setLateFailure(undefined);
    if (pendingIntent) return checkIntent(pendingIntent);
    const session = snapSession;
    const wallet = cip103Wallet;
    if (!attempt || (!session && !wallet) || status) return;
    const { reviewed, isReviewCurrent, getVenueTimeMs, keyIndex } = attempt;

    function verifyAttempt() {
      const current = connection.getSnapshot();
      if (!mounted.current || current.snapSession !== session || current.cip103Wallet !== wallet)
        throw new Error('The wallet connection changed. Review the swap again.');
      if (!isReviewCurrent()) throw new Error('The review of this swap is no longer valid. Review the swap again.');
    }

    // A new ID for every attempt, so an attempt that may have reached the ledger is never sent again.
    const requestId = crypto.randomUUID();
    // The wallet can report a failure after the approval returned. Only a rejection proves that nothing was submitted.
    const onLateFailure = (reason: Error) => {
      if (!isIntentSaved(requestId)) return;
      if (isUserRejection(reason)) discardIntent(requestId);
      if (mounted.current) setLateFailure(reason);
    };
    wallet?.reserve?.();
    try {
      const onboarding = await client.onboarding.loadOwnOnboarding();
      verifyAttempt();
      const partyId = onboarding?.verifiedPartyId;
      if (!partyId) throw new Error('Your account needs a verified party to authorize a swap.');
      const authorization = await client.swaps.loadSwapAuthorization(poolId);
      verifyAttempt();
      const grantCid = authorization.command.grantContractId;
      const intent = { requestId, grantCid };
      // The last check before the swap can reach the ledger. A refresh can withdraw the review at any time.
      const markPending = () => {
        verifyAttempt();
        applyStatus(intent, { requestId, outcome: 'pending' });
      };

      if (authorization.wallet === 'snap') {
        const party = onboarding.party;
        if (!session || party?.status !== 'CONFIRMED' || party.partyId !== partyId)
          throw new Error('Your party signs with the Snap wallet. Connect it to authorize the swap.');
        const input = { poolId, grantCid, terms: { requestId, ...reviewed } };
        const preparation = await client.swaps.prepareSnapSwap(requestId, input);
        verifyAttempt();
        if (preparation.outcome !== 'prepared') {
          applyStatus(intent, preparation);
          return;
        }
        const { signature, fingerprint } = await session.wallet.signSwap(
          preparation,
          input,
          partyId,
          keyIndex,
          verifyAttempt,
          getVenueTimeMs,
        );
        verifySnapFingerprint(fingerprint, party.publicKeyFingerprint, keyIndex);
        markPending();
        const submitted = await client.swaps
          .submitSnapSwap(requestId, grantCid, { signature })
          .catch((cause: unknown) => {
            if (isRejectedSignature(cause)) discardIntent(requestId);
            throw cause;
          });
        applyStatus(intent, submitted);
        return;
      }

      if (!wallet) throw new Error('Your party signs with a CIP-0103 wallet. Connect it to authorize the swap.');
      const claimDispatch: DexClient['swaps']['claimSwapDispatch'] = (...args) =>
        client.swaps.claimSwapDispatch(...args).catch((cause: unknown) => {
          if (mounted.current && cause instanceof DexClientError && cause.status === 409)
            setStatus({ outcome: 'refused' });
          throw cause;
        });
      await approveCip103Swap(
        wallet,
        authorization,
        { poolId, requestId, ...reviewed },
        partyId,
        claimDispatch,
        markPending,
        onLateFailure,
        getVenueTimeMs,
      );
      if (mounted.current) await checkIntent(intent);
    } catch (cause) {
      if (isUserRejection(cause)) discardIntent(requestId);
      throw cause;
    } finally {
      wallet?.release?.();
    }
  });

  return {
    status,
    pending: action.pending,
    error: action.error ?? lateFailure,
    /** The connected wallet. The venue tells at authorization whether it is the one of the trader's party. */
    wallet: snapSession ? 'snap' : cip103Wallet ? 'cip103' : undefined,
    canAuthorize: Boolean(snapSession || cip103Wallet) && !status,
    authorize: (reviewed: ReviewedSwap, isReviewCurrent: () => boolean, keyIndex = 0, getVenueTimeMs: () => number) =>
      action.perform({ reviewed, isReviewCurrent, keyIndex, getVenueTimeMs }),
    checkStatus: () => action.perform(),
    /** Closes a finished or refused attempt. */
    reset() {
      if (status?.outcome === 'pending') return;
      setStatus(undefined);
      setLateFailure(undefined);
      action.clearError();
    },
  };
}
