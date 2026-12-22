import type { DexClient, SwapRequestStatus, SwapTerms } from '@canton-dex/client';
import { approveCip103Swap, isUserRejection } from '@canton-dex/client/wallets';
import { useEffect, useRef, useState } from 'react';
import { useAction } from '../../app/async';
import { useWalletConnection } from '../../app/walletConnection';
import { requireSnapParty, useWalletAttempt, useWalletRejection } from '../../app/walletAttempt';
import { isRejectedSignature, verifySnapFingerprint } from './helpers';

/** How long a pending swap waits before its first check again, doubling after each check up to the longest wait. */
const PENDING_CHECK_FIRST_MS = 2_000;
const PENDING_CHECK_LONGEST_MS = 30_000;

/**
 * The terms the trader reviewed. A CIP-0103 wallet shows them only to the participant that prepares its transaction. For
 * a Snap, the venue prepares the transaction, so it receives the terms when the trader authorizes the swap.
 */
type ReviewedSwap = Omit<SwapTerms, 'requestId'>;

/**
 * A swap that the wallet may have submitted. Session storage keeps no amounts, only what the venue checks it by. The
 * venue reports a CIP-0103 swap expired only from its settlement deadline.
 */
interface SwapReference {
  requestId: string;
  grantCid: string;
  settlementDeadline: string;
}

/**
 * The venue's status of a swap the wallet may have submitted: `pending` until Canton records it (`confirmed`) or the
 * ledger passes its deadline without it (`expired`). While it is pending, the trader must not authorize it again.
 */
type SwapStatus = { outcome: SwapRequestStatus['outcome']; reference: SwapReference };

/** One authorization of a review: the wallet signs or approves it on this clock, a Snap with this key. */
interface ReviewSigning {
  reviewed: ReviewedSwap;
  isReviewCurrent: () => boolean;
  getVenueTimeMs: () => number;
  keyIndex: number;
}

function parseSwapReference(text: string | null): SwapReference | undefined {
  try {
    const value: unknown = JSON.parse(text ?? 'null');
    if (
      typeof value === 'object' &&
      value !== null &&
      'requestId' in value &&
      typeof value.requestId === 'string' &&
      'grantCid' in value &&
      typeof value.grantCid === 'string' &&
      'settlementDeadline' in value &&
      typeof value.settlementDeadline === 'string'
    )
      return { requestId: value.requestId, grantCid: value.grantCid, settlementDeadline: value.settlementDeadline };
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
export function useSwapRequest(client: DexClient, poolId: string) {
  const { identity } = useWalletConnection();
  const { session, wallet, isMounted, verify, withReservation } = useWalletAttempt();
  const pendingKey = JSON.stringify(['swap-request', identity, poolId]);
  const [status, setStatus] = useState<SwapStatus | undefined>(() => {
    const reference = parseSwapReference(sessionStorage.getItem(pendingKey));
    return reference && { outcome: 'pending', reference };
  });
  const [lateFailure, setLateFailure] = useState<Error>();

  const isPendingSaved = (requestId: string) =>
    parseSwapReference(sessionStorage.getItem(pendingKey))?.requestId === requestId;

  function clearPendingRequest(requestId: string) {
    if (isPendingSaved(requestId)) sessionStorage.removeItem(pendingKey);
  }

  /** Forgets a request that cannot reach the ledger. */
  function discardRequest(requestId: string) {
    clearPendingRequest(requestId);
    if (isMounted())
      setStatus((current) =>
        current?.outcome === 'pending' && current.reference.requestId === requestId ? undefined : current,
      );
  }

  function saveRequestStatus(reference: SwapReference, { outcome }: SwapRequestStatus) {
    if (outcome === 'pending') sessionStorage.setItem(pendingKey, JSON.stringify(reference));
    else clearPendingRequest(reference.requestId);
    if (isMounted()) setStatus({ outcome, reference });
  }

  /**
   * Asks the venue for the swap's status. A check that is no longer current, because the trader left the pool or a newer
   * check replaced it, changes nothing. The venue's final answer holds even when storage no longer has the swap, since a
   * check of an earlier visit can have recorded the same answer and removed it.
   */
  async function reconcileRequest(reference: SwapReference, isCurrent = () => true) {
    const { requestId, grantCid, settlementDeadline } = reference;
    const query = { grantCid, settlementDeadline };
    const result = await client.swaps.reconcileSwapRequest(requestId, query).catch((cause: unknown) => {
      if (isCurrent() && isPendingSaved(requestId)) throw cause;
    });
    if (!isCurrent()) return;
    if (result && result.outcome !== 'pending') saveRequestStatus(reference, result);
    else if (!isPendingSaved(requestId)) discardRequest(requestId);
    else if (result) saveRequestStatus(reference, result);
  }

  const pendingReference = status?.outcome === 'pending' ? status.reference : undefined;

  const action = useAction(async (signing?: ReviewSigning) => {
    setLateFailure(undefined);
    if (pendingReference) return reconcileRequest(pendingReference);
    if (!signing || (!session && !wallet) || status) return;
    const { reviewed, isReviewCurrent, getVenueTimeMs, keyIndex } = signing;

    function verifySigning() {
      verify('The wallet connection changed. Review the swap again.');
      if (!isReviewCurrent()) throw new Error('The review of this swap is no longer valid. Review the swap again.');
    }

    // A new ID for every signing, so a request that may have reached the ledger is never sent again.
    const requestId = crypto.randomUUID();
    // The wallet can report a failure after the approval returned. Only a rejection proves that nothing was submitted.
    const onLateFailure = (reason: Error) => {
      if (!isPendingSaved(requestId)) return;
      if (isUserRejection(reason)) discardRequest(requestId);
      if (isMounted()) setLateFailure(reason);
    };
    await withReservation(async () => {
      try {
        const onboarding = await client.onboarding.loadOwnOnboarding();
        verifySigning();
        const partyId = onboarding?.verifiedPartyId;
        if (!partyId) throw new Error('Your account needs a verified party to authorize a swap.');
        const authorization = await client.swaps.loadSwapAuthorization(poolId);
        verifySigning();
        const grantCid = authorization.command.grantContractId;
        const reference = { requestId, grantCid, settlementDeadline: reviewed.settlementDeadline };
        // The last check before the swap can reach the ledger. A refresh can withdraw the review at any time.
        const markPending = () => {
          verifySigning();
          saveRequestStatus(reference, { requestId, outcome: 'pending' });
        };

        if (authorization.wallet === 'snap') {
          const snapMessage = 'Your party signs with the Snap wallet. Connect it to authorize the swap.';
          const { session: snap, party } = requireSnapParty(onboarding, session, snapMessage);
          const input = { poolId, grantCid, terms: { requestId, ...reviewed } };
          const preparation = await client.swaps.prepareSnapSwap(requestId, input);
          verifySigning();
          if (preparation.outcome !== 'prepared') {
            saveRequestStatus(reference, preparation);
            return;
          }
          const { signature, fingerprint } = await snap.wallet.signSwap(
            preparation,
            input,
            partyId,
            keyIndex,
            verifySigning,
            getVenueTimeMs,
          );
          verifySnapFingerprint(fingerprint, party.publicKeyFingerprint, keyIndex);
          markPending();
          const submitted = await client.swaps
            .submitSnapSwap(requestId, grantCid, { signature })
            .catch((cause: unknown) => {
              if (isRejectedSignature(cause)) discardRequest(requestId);
              throw cause;
            });
          saveRequestStatus(reference, submitted);
          return;
        }

        if (!wallet) throw new Error('Your party signs with a CIP-0103 wallet. Connect it to authorize the swap.');
        await approveCip103Swap(
          wallet,
          authorization,
          { poolId, requestId, ...reviewed },
          partyId,
          markPending,
          onLateFailure,
          getVenueTimeMs,
        );
        if (isMounted()) await reconcileRequest(reference);
      } catch (cause) {
        if (isUserRejection(cause)) discardRequest(requestId);
        throw cause;
      }
    });
  });

  useWalletRejection(pendingReference?.requestId, (id) => {
    if (!isPendingSaved(id)) return;
    discardRequest(id);
    action.clearError();
  });

  // A pending swap is checked again while the tab shows and no authorization or check of the trader runs, since each
  // check makes the venue read the ledger history. It waits longer after each check, checks at once when the tab shows
  // again, and checks one restored from session storage at once. A failed check keeps the swap pending and tries again.
  // Another pool or identity restarts the checks, so none runs under the key of the previous one.
  const checkedReference = action.pending ? undefined : pendingReference;
  const checkedId = checkedReference?.requestId;
  const restoredId = useRef(checkedId);
  useEffect(() => {
    if (!checkedReference) return;
    let stopped = false;
    let paused = false;
    let delayMs = PENDING_CHECK_FIRST_MS;
    let timer: ReturnType<typeof setTimeout> | undefined;
    const scheduleCheck = () => {
      timer = setTimeout(() => void check(), delayMs);
      delayMs = Math.min(delayMs * 2, PENDING_CHECK_LONGEST_MS);
    };
    const check = async () => {
      if (document.hidden) {
        paused = true;
        return;
      }
      await reconcileRequest(checkedReference, () => !stopped).catch(() => undefined);
      if (!stopped) scheduleCheck();
    };
    const resume = () => {
      if (!paused || document.hidden) return;
      paused = false;
      void check();
    };
    document.addEventListener('visibilitychange', resume);
    if (checkedId !== restoredId.current) scheduleCheck();
    else {
      restoredId.current = undefined;
      void check();
    }
    return () => {
      stopped = true;
      clearTimeout(timer);
      document.removeEventListener('visibilitychange', resume);
    };
  }, [client, pendingKey, checkedId]);

  return {
    status,
    pending: action.pending,
    /** A failure before the venue reported the swap recorded or expired is stale once it did. */
    error: status && status.outcome !== 'pending' ? undefined : (action.error ?? lateFailure),
    /** The connected wallet. The venue tells at authorization whether it is the one of the trader's party. */
    wallet: session ? 'snap' : wallet ? 'cip103' : undefined,
    canAuthorize: Boolean(session || wallet) && !status,
    authorize: (reviewed: ReviewedSwap, isReviewCurrent: () => boolean, keyIndex = 0, getVenueTimeMs: () => number) =>
      action.perform({ reviewed, isReviewCurrent, keyIndex, getVenueTimeMs }),
    checkStatus: () => action.perform(),
    /** Closes a finished request. */
    reset() {
      if (status?.outcome === 'pending') return;
      setStatus(undefined);
      setLateFailure(undefined);
      action.clearError();
    },
  };
}
