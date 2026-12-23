import {
  DexClientError,
  type DexClient,
  type FaucetPreparation,
  type WalletFaucetGrant,
  type FaucetSubmission,
} from '@canton-dex/client';
import { FAUCET_CLAIM_CHOICE, formatAmounts, isGrantable, isPreparationExpired } from '@canton-dex/shared';
import { ApprovalFailure, isUserRejection } from '@canton-dex/client/wallets';
import { Button, Card, Input, Label } from '@openzeppelin/ui-components';
import { RotateCw } from 'lucide-react';
import { useEffect, useId, useRef, useState } from 'react';
import { clearActivityReference, saveActivityReference } from '../../app/activityReferences';
import { ActionNotice } from '../../app/ActionNotice';
import { ErrorBanner, useAction, useAsync } from '../../app/async';
import { parseSnapKeyIndex, toError } from '../../app/helpers';
import { SnapKeyIndexField } from '../../app/SnapKeyIndexField';
import { formatGroupedAmount } from '../pools/helpers';
import { balanceLabels } from './AccountBalances';
import { BalanceName } from './BalanceName';
import './faucet.css';
import { useNamedBalances } from './namedBalances';
import { useWalletConnection } from '../../app/walletConnection';
import { useWalletAttempt, useWalletRejection } from '../../app/walletAttempt';

const FIRST_RECEIPT_RETRY_MS = 2_000;
const MAX_RECEIPT_RETRY_MS = 30_000;

/** Where the claim stands: prepared and signed for the Snap wallet, or granted and requested from the CIP-0103 wallet. */
type ClaimStep = 'idle' | 'prepared' | 'signed' | 'granted' | 'requested';

const claimStepLabels = {
  idle: 'Prepare claim',
  prepared: 'Sign and claim',
  signed: 'Retry signed claim',
  granted: 'Approve in wallet',
  requested: 'Check claim receipt',
} satisfies Record<ClaimStep, string>;

/** The wallet each step needs: the Snap wallet, the CIP-0103 wallet, or either before a claim is prepared. */
const claimStepWallets = {
  idle: 'any',
  prepared: 'snap',
  signed: 'snap',
  granted: 'cip103',
  requested: 'none',
} satisfies Record<ClaimStep, 'any' | 'snap' | 'cip103' | 'none'>;

/**
 * The trader's faucet page: requests test tokens for the verified party and shows its balances. A
 * party the DEX registered signs the claim with the Canton Snap. A wallet-linked party approves it in
 * its CIP-0103 wallet. `onClaimActive` reports whether a claim is under review or in progress.
 */
export function Faucet({ client, onClaimActive }: { client: DexClient; onClaimActive: (active: boolean) => void }) {
  const { identity } = useWalletConnection();
  const { session, wallet, isMounted, isCurrent, withReservation } = useWalletAttempt();
  const account = useAsync((signal) => client.onboarding.loadOwnOnboarding({ signal }));
  const party = account.data?.party?.status === 'CONFIRMED' ? account.data.party : undefined;
  const partyId = account.data?.verifiedPartyId;
  const tokens = useAsync((signal) => client.faucet.listInstruments({ signal }));
  const balances = useNamedBalances(client, !!partyId);
  const balancesHeadingId = useId();
  const [values, setValues] = useState<Record<string, string>>({});
  const [prep, setPrep] = useState<FaucetPreparation>();
  const [grant, setGrant] = useState<WalletFaucetGrant>();
  const [requestedGrantId, setRequestedGrantId] = useState<string>();
  const [approvalError, setApprovalError] = useState<Error>();
  const [receiptError, setReceiptError] = useState<Error>();
  const attempt = useRef<{ retry: boolean; finished: boolean } | null>(null);
  const [receiptRefreshes, setReceiptRefreshes] = useState(0);
  function resetClaim() {
    attempt.current = null;
    setGrant(undefined);
    setRequestedGrantId(undefined);
    setApprovalError(undefined);
    action.clearError();
  }
  function rejectClaim(id: string, source = attempt.current) {
    // Refusing a retry says nothing about a previous attempt at the same grant.
    if (source?.retry) {
      if (source === attempt.current)
        setApprovalError(new Error('You declined the retry. Checking the original claim.'));
      return;
    }
    clearActivityReference(identity, { kind: 'claim', id });
    if (isMounted()) setRequestedGrantId((current) => (current === id ? undefined : current));
  }
  const requestedApproval = grant !== undefined && grant.grantId === requestedGrantId && !approvalError;
  const review = grant ?? prep;
  const [signed, setSigned] = useState<FaucetSubmission>();
  const step: ClaimStep = requestedApproval
    ? 'requested'
    : grant
      ? 'granted'
      : signed
        ? 'signed'
        : prep
          ? 'prepared'
          : 'idle';
  const [notice, setNotice] = useState('');
  const [keyIndexText, setKeyIndexText] = useState('0');
  const keyIndex = parseSnapKeyIndex(keyIndexText);
  useEffect(
    () => () => {
      onClaimActive(false);
    },
    [onClaimActive],
  );
  const amounts = (tokens.data ?? [])
    .map((t) => ({ instrumentId: t.instrumentId, amount: (values[t.instrumentId] ?? t.defaultAmount).trim() }))
    .filter((a) => a.amount !== '');
  const valid =
    amounts.length > 0 &&
    amounts.every((a) => tokens.data?.some((t) => t.instrumentId === a.instrumentId && isGrantable(t, a.amount)));
  const action = useAction(async () => {
    if (!partyId) return;
    if (grant || (wallet && !prep)) {
      if (!wallet) throw new Error('Reconnect your CIP-0103 wallet to continue.');
      if (!grant) {
        const prepared = await client.faucet.prepareCip103Grant({ amounts });
        if (isCurrent()) {
          setGrant(prepared);
          setNotice('');
        }
        return;
      }
      if (grant.partyId !== partyId) throw new Error('The claim belongs to another party.');
      if (!requestedApproval) {
        if (attempt.current) attempt.current.finished = true;
        const current = { retry: !!requestedGrantId, finished: false };
        attempt.current = current;
        const onFailure = (cause: unknown) => {
          if (current.finished) return;
          if (isUserRejection(cause)) rejectClaim(grant.grantId, current);
          else if (cause instanceof ApprovalFailure) {
            if (!current.retry && cause.outcome === 'not-submitted') rejectClaim(grant.grantId, current);
            if (current === attempt.current && isMounted()) setApprovalError(cause);
          }
        };
        await withReservation(async () => {
          const accounts = await wallet.listAccounts();
          if (!isCurrent()) return;
          if (!accounts.some((a) => a.partyId === partyId && !a.disabled && (!wallet.requiresPrimary || a.primary)))
            throw new Error('Select your verified party in the wallet. Set it as primary in the Wallet Gateway.');
          setApprovalError(undefined);
          setRequestedGrantId(grant.grantId);
          saveActivityReference(identity, { kind: 'claim', id: grant.grantId });
          const approval = wallet.approveTransaction(
            {
              commandId: grant.grantId,
              actAs: [partyId],
              synchronizerId: grant.synchronizerId,
              disclosedContracts: [grant.registry],
              commands: [
                {
                  ExerciseCommand: {
                    templateId: grant.grantTemplateId,
                    contractId: grant.grantContractId,
                    choice: FAUCET_CLAIM_CHOICE,
                    choiceArgument: {},
                  },
                },
              ],
            },
            onFailure,
          );
          await approval.catch((cause: unknown) => {
            onFailure(cause);
            if (!current.retry && isUserRejection(cause)) throw cause;
          });
        });
      }
      return;
    }
    if (!party || !session) return;
    setNotice('');
    if (!prep) {
      const prepared = await client.faucet.prepareSnapClaim({ amounts });
      if (isCurrent()) setPrep(prepared);
      return;
    }
    let submission = signed;
    if (!submission) {
      if (isPreparationExpired(prep.expiresAt)) {
        setPrep(undefined);
        throw new Error('The claim expired. Prepare it again.');
      }
      if (keyIndex === undefined) return;
      const result = await session.wallet.signClaim(prep, party.partyId, keyIndex);
      if (!isCurrent()) return;
      if (result.fingerprint !== party.publicKeyFingerprint)
        throw new Error('Select the key index for your registered party.');
      submission = { grantId: prep.grantId, signature: result.signature };
      setSigned(submission);
    }
    saveActivityReference(identity, { kind: 'claim', id: submission.grantId });
    const receipt = await client.faucet.submitSnapClaim(submission).catch(async (error: unknown) => {
      // A failed check of the receipt keeps the submission's error.
      const confirmed = await client.faucet.findClaim(prep.grantId).catch(() => undefined);
      if (confirmed) return confirmed;
      if (error instanceof DexClientError && error.hasCode('CLAIM_EXPIRED')) {
        clearActivityReference(identity, { kind: 'claim', id: submission.grantId });
        if (isMounted()) {
          setPrep(undefined);
          setSigned(undefined);
          balances.reload();
        }
      }
      throw error;
    });
    if (!isMounted()) return;
    setNotice('Claim confirmed: ' + formatAmounts(receipt.amounts));
    setPrep(undefined);
    setSigned(undefined);
    balances.reload();
  });
  useWalletRejection(requestedGrantId, rejectClaim, setApprovalError);
  // The wallet can close after submitting. Only the receipt confirms the claim.
  const pendingId = action.pending ? undefined : requestedGrantId;
  useEffect(() => {
    if (!pendingId) return;
    const controller = new AbortController();
    const { signal } = controller;
    let delayMs = FIRST_RECEIPT_RETRY_MS;
    let timer: ReturnType<typeof setTimeout>;
    const checkReceipt = async () => {
      let receipt;
      if (!document.hidden) {
        try {
          receipt = await client.faucet.findClaim(pendingId, { signal });
          if (!signal.aborted) setReceiptError(undefined);
        } catch (cause) {
          if (!signal.aborted) setReceiptError(toError(cause));
        }
      }
      if (signal.aborted) return;
      if (!receipt) {
        timer = setTimeout(() => void checkReceipt(), delayMs);
        delayMs = Math.min(delayMs * 2, MAX_RECEIPT_RETRY_MS);
        return;
      }
      setNotice('Claim confirmed: ' + formatAmounts(receipt.amounts));
      if (attempt.current) attempt.current.finished = true;
      resetClaim();
      balances.reload();
    };
    void checkReceipt();
    return () => {
      controller.abort();
      clearTimeout(timer);
      setReceiptError(undefined);
    };
  }, [client, pendingId, receiptRefreshes]);
  useEffect(() => {
    onClaimActive(action.pending || !!review);
  }, [action.pending, review, onClaimActive]);
  return (
    <section className="venue-workspace faucet-page">
      {/* The header names the page, so its heading is for assistive technology only. */}
      <h1 className="sr-only">Faucet</h1>
      <div className="workspace-columns">
        <Card className="workspace-card faucet-form">
          <h2>Request test tokens</h2>
          <ErrorBanner error={tokens.error} onRetry={tokens.reload} />
          <ErrorBanner error={account.error} onRetry={account.reload} />
          {tokens.data === undefined && !tokens.error && <p role="status">Loading tokens…</p>}
          {tokens.data?.length === 0 && <p>This venue has no test-token faucet.</p>}
          {tokens.data?.map((token) => (
            <div className="faucet-amount" key={token.instrumentId}>
              <div className="faucet-token">
                <span aria-hidden="true" className="asset-symbol">
                  {token.instrumentId.slice(0, 1)}
                </span>
                <Label htmlFor={'claim-' + token.instrumentId}>{token.instrumentId}</Label>
              </div>
              <Input
                id={'claim-' + token.instrumentId}
                aria-describedby={'claim-limit-' + token.instrumentId}
                inputMode="decimal"
                disabled={!!review || action.pending}
                value={values[token.instrumentId] ?? token.defaultAmount}
                onChange={(e) => {
                  setValues({ ...values, [token.instrumentId]: e.target.value });
                }}
              />
              <small id={'claim-limit-' + token.instrumentId}>Maximum per claim · {token.maxAmount}</small>
            </div>
          ))}
          {account.data !== undefined && !partyId && (
            <ActionNotice>
              Register your party in <a href="#account">Account</a> to claim tokens.
            </ActionNotice>
          )}
          {partyId && !session && !wallet && !requestedApproval && (
            <ActionNotice>Connect your wallet in the navigation bar.</ActionNotice>
          )}
          {partyId && !party && session && (
            <ActionNotice>Disconnect MetaMask and connect the CIP-0103 wallet for your verified party.</ActionNotice>
          )}
          {review && (
            <div className="claim-review">
              <h3>Review claim</h3>
              <dl>
                <dt>Recipient</dt>
                <dd>{partyId}</dd>
                <dt>Tokens</dt>
                <dd>{formatAmounts(review.amounts)}</dd>
              </dl>
              {prep && (
                <SnapKeyIndexField
                  value={keyIndexText}
                  disabled={action.pending || !!signed}
                  onChange={setKeyIndexText}
                />
              )}
            </div>
          )}
          <ErrorBanner error={action.error ?? approvalError} />
          <ErrorBanner error={receiptError} title="Could not check the claim receipt" />
          {pendingId && requestedApproval && (
            <p role="status">Waiting for claim confirmation… Check your wallet activity.</p>
          )}
          <Button
            className="workspace-primary"
            disabled={
              !{ any: !!wallet || !!(session && party), snap: !!session, cip103: !!wallet, none: true }[
                claimStepWallets[step]
              ] ||
              !partyId ||
              !valid ||
              action.pending ||
              (!!prep && keyIndex === undefined)
            }
            onClick={() => {
              if (requestedApproval) setReceiptRefreshes((count) => count + 1);
              else void action.perform();
            }}
          >
            {action.pending ? 'Processing…' : claimStepLabels[step]}
          </Button>
          {review && !signed && (
            <Button
              variant="secondary"
              disabled={action.pending}
              onClick={() => {
                setPrep(undefined);
                resetClaim();
              }}
            >
              {requestedApproval ? 'Start another claim' : 'Edit claim'}
            </Button>
          )}
          {notice && (
            <p className="claim-receipt" role="status">
              {notice}
            </p>
          )}
        </Card>
        <Card className="workspace-card balance-card">
          <div className="account-balances-header">
            <h2 id={balancesHeadingId}>Balances</h2>
            {partyId && (
              <Button variant="outline" className="account-balances-refresh" onClick={balances.reload}>
                <RotateCw aria-hidden="true" />
                {balanceLabels.refresh}
              </Button>
            )}
          </div>
          <ErrorBanner error={balances.error} onRetry={balances.reload} />
          {!partyId ? (
            <p>{balanceLabels.unregistered}</p>
          ) : !balances.data && !balances.error ? (
            <p>{balanceLabels.loading}</p>
          ) : balances.data?.length ? (
            <table aria-labelledby={balancesHeadingId}>
              <thead>
                <tr>
                  <th scope="col">Token</th>
                  <th scope="col">Available</th>
                  <th scope="col">Locked</th>
                </tr>
              </thead>
              <tbody>
                {balances.data.map((balance) => (
                  <tr key={JSON.stringify([balance.admin, balance.instrumentId])}>
                    <th scope="row" title={balance.identity}>
                      <BalanceName balance={balance} />
                    </th>
                    <td>{formatGroupedAmount(balance.available)}</td>
                    <td>{formatGroupedAmount(balance.locked)}</td>
                  </tr>
                ))}
              </tbody>
            </table>
          ) : (
            !balances.error && <p>{balanceLabels.empty}</p>
          )}
        </Card>
      </div>
    </section>
  );
}
