import {
  DexClientError,
  type DexClient,
  type FaucetPreparation,
  type WalletFaucetGrant,
  type FaucetSubmission,
} from '@canton-dex/client';
import { FAUCET_CLAIM_CHOICE, formatAmounts, isGrantable, isPreparationExpired } from '@canton-dex/shared';
import { isKeyIndex, isUserRejection, MAX_KEY_INDEX } from '@canton-dex/client/wallets';
import { Button, Card, Input, Label } from '@openzeppelin/ui-components';
import { useEffect, useRef, useState } from 'react';
import { clearActivityReference, saveActivityReference } from '../../app/activityReferences';
import { ErrorBanner, useAction, useAsync } from '../../app/async';
import './faucet.css';
import { useWalletConnection } from '../../app/walletConnection';

/**
 * The trader's faucet page: requests test tokens for the verified party and shows its balances. A
 * party the DEX registered signs the claim with the Canton Snap. A wallet-linked party approves it in
 * its CIP-0103 wallet. `onClaimActive` reports whether a claim is under review or in progress.
 */
export function Faucet({ client, onClaimActive }: { client: DexClient; onClaimActive: (active: boolean) => void }) {
  const wallet = useWalletConnection();
  const account = useAsync((signal) => client.onboarding.loadOwnOnboarding({ signal }));
  const party = account.data?.party?.status === 'CONFIRMED' ? account.data.party : undefined;
  const partyId = account.data?.verifiedPartyId;
  const tokens = useAsync((signal) => client.faucet.listInstruments({ signal }));
  const balances = useAsync((signal) => client.faucet.listBalances({ signal }), { enabled: !!partyId });
  const [values, setValues] = useState<Record<string, string>>({});
  const [prep, setPrep] = useState<FaucetPreparation>();
  const [grant, setGrant] = useState<WalletFaucetGrant>();
  const [requestedGrantId, setRequestedGrantId] = useState<string>();
  const requestedApproval = grant !== undefined && grant.grantId === requestedGrantId;
  const review = grant ?? prep;
  const [signed, setSigned] = useState<FaucetSubmission>();
  const [notice, setNotice] = useState('');
  const [keyIndex, setKeyIndex] = useState('0');
  const mounted = useRef(false);
  useEffect(() => {
    mounted.current = true;
    return () => {
      mounted.current = false;
      onClaimActive(false);
    };
  }, [onClaimActive]);
  const amounts = (tokens.data ?? [])
    .map((t) => ({ instrumentId: t.instrumentId, amount: (values[t.instrumentId] ?? t.defaultAmount).trim() }))
    .filter((a) => a.amount !== '');
  const valid =
    amounts.length > 0 &&
    amounts.every((a) => tokens.data?.some((t) => t.instrumentId === a.instrumentId && isGrantable(t, a.amount)));
  const action = useAction(async () => {
    const identity = wallet.identity;
    const snap = wallet.snapSession;
    const cip103 = wallet.cip103Wallet;
    if (!partyId) return;
    if (grant || (cip103 && !prep)) {
      if (!cip103) throw new Error('Reconnect your Canton wallet to continue.');
      const isCurrent = () => mounted.current && wallet.connection.getSnapshot().cip103Wallet === cip103;
      if (!grant) {
        const prepared = await client.faucet.prepareWalletGrant({ amounts });
        if (isCurrent()) {
          setGrant(prepared);
          setNotice('');
        }
        return;
      }
      if (grant.partyId !== partyId) throw new Error('The claim belongs to another party.');
      if (!requestedApproval) {
        const discardRejectedClaim = (cause: unknown) => {
          if (!isUserRejection(cause)) return;
          clearActivityReference(identity, { kind: 'claim', id: grant.grantId });
          if (mounted.current) setRequestedGrantId((id) => (id === grant.grantId ? undefined : id));
        };
        cip103.reserve?.();
        try {
          const accounts = await cip103.listAccounts();
          if (!isCurrent()) return;
          if (!accounts.some((a) => a.partyId === partyId && !a.disabled && (!cip103.requiresPrimary || a.primary)))
            throw new Error('Select your registered party in the wallet. Set it as primary in the Wallet Gateway.');
          setRequestedGrantId(grant.grantId);
          saveActivityReference(identity, { kind: 'claim', id: grant.grantId });
          await cip103.approveTransaction(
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
            discardRejectedClaim,
          );
        } catch (cause) {
          discardRejectedClaim(cause);
          throw cause;
        } finally {
          cip103.release?.();
        }
      }
      if (!isCurrent()) return;
      const receipt = await client.faucet.loadClaim(grant.grantId);
      if (!isCurrent()) return;
      if (!receipt)
        throw new Error('Canton has not recorded the claim. Check your wallet activity and check the receipt again.');
      setNotice('Claim confirmed: ' + formatAmounts(receipt.amounts));
      setGrant(undefined);
      setRequestedGrantId(undefined);
      balances.reload();
      return;
    }
    if (!party || !snap) return;
    setNotice('');
    if (!prep) {
      const prepared = await client.faucet.prepareClaim({ amounts });
      if (mounted.current && snap.isCurrent()) setPrep(prepared);
      return;
    }
    let submission = signed;
    if (!submission) {
      if (isPreparationExpired(prep.expiresAt)) {
        setPrep(undefined);
        throw new Error('The claim expired. Prepare it again.');
      }
      const result = await snap.wallet.signClaim(prep, party.partyId, Number(keyIndex));
      if (!mounted.current || !snap.isCurrent()) return;
      if (result.fingerprint !== party.publicKeyFingerprint)
        throw new Error('Select the key index for your registered party.');
      submission = { grantId: prep.grantId, signature: result.signature };
      setSigned(submission);
    }
    saveActivityReference(identity, { kind: 'claim', id: submission.grantId });
    const receipt = await client.faucet.submitClaim(submission).catch(async (error: unknown) => {
      const confirmed = await client.faucet.loadClaim(prep.grantId);
      if (confirmed) return confirmed;
      if (error instanceof DexClientError && error.problem?.code === 'CLAIM_EXPIRED') {
        clearActivityReference(identity, { kind: 'claim', id: submission.grantId });
        if (mounted.current) {
          setPrep(undefined);
          setSigned(undefined);
          balances.reload();
        }
      }
      throw error;
    });
    if (!mounted.current) return;
    setNotice('Claim confirmed: ' + formatAmounts(receipt.amounts));
    setPrep(undefined);
    setSigned(undefined);
    balances.reload();
  });
  useEffect(() => {
    onClaimActive(action.pending || !!review);
  }, [action.pending, review, onClaimActive]);
  return (
    <section className="venue-workspace faucet-page">
      <h1>Faucet</h1>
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
            <p>
              Register your party in <a href="#account">Account</a> to claim tokens.
            </p>
          )}
          {partyId && !wallet.snapSession && !wallet.cip103Wallet && <p>Connect your wallet in the navigation bar.</p>}
          {partyId && !party && wallet.snapSession && (
            <p>Disconnect MetaMask and connect the Canton wallet for your registered party.</p>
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
                <>
                  <Label htmlFor="claim-key">Wallet key index</Label>
                  <Input
                    id="claim-key"
                    type="number"
                    min={0}
                    max={MAX_KEY_INDEX}
                    value={keyIndex}
                    disabled={action.pending || !!signed}
                    onChange={(e) => {
                      setKeyIndex(e.target.value);
                    }}
                  />
                </>
              )}
            </div>
          )}
          <ErrorBanner error={action.error} />
          <Button
            className="workspace-primary"
            disabled={
              (prep
                ? !wallet.snapSession
                : grant
                  ? !wallet.cip103Wallet
                  : !wallet.cip103Wallet && !(wallet.snapSession && party)) ||
              !partyId ||
              !valid ||
              action.pending ||
              (!!prep && (!keyIndex || !isKeyIndex(Number(keyIndex))))
            }
            onClick={() => void action.perform()}
          >
            {action.pending
              ? 'Processing…'
              : requestedApproval
                ? 'Check claim receipt'
                : grant
                  ? 'Approve in wallet'
                  : signed
                    ? 'Retry signed claim'
                    : prep
                      ? 'Sign and claim'
                      : 'Prepare claim'}
          </Button>
          {review && !signed && (
            <Button
              variant="secondary"
              disabled={action.pending}
              onClick={() => {
                setPrep(undefined);
                setGrant(undefined);
                setRequestedGrantId(undefined);
                action.clearError();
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
        <Card className="workspace-aside balance-card">
          <h2>Balances</h2>
          <ErrorBanner error={balances.error} onRetry={balances.reload} />
          {!partyId ? (
            <p>Balances appear after party registration.</p>
          ) : !balances.data && !balances.error ? (
            <p>Loading balances…</p>
          ) : balances.data?.length ? (
            <table>
              <thead>
                <tr>
                  <th>Token</th>
                  <th>Available</th>
                  <th>Locked</th>
                </tr>
              </thead>
              <tbody>
                {balances.data.map((b) => (
                  <tr key={JSON.stringify([b.admin, b.instrumentId])}>
                    <th title={b.admin}>{b.instrumentId}</th>
                    <td>{b.available}</td>
                    <td>{b.locked}</td>
                  </tr>
                ))}
              </tbody>
            </table>
          ) : (
            !balances.error && <p>No token holdings.</p>
          )}
          {partyId && (
            <Button className="balance-refresh" variant="outline" onClick={balances.reload}>
              Refresh balances
            </Button>
          )}
        </Card>
      </div>
    </section>
  );
}
