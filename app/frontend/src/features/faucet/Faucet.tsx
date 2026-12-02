import { DexClientError, type DexClient, type FaucetPreparation, type FaucetSubmission } from '@canton-dex/client';
import { isGrantable, preparationTimeRemaining } from '@canton-dex/shared';
import { isKeyIndex, MAX_KEY_INDEX } from '@canton-dex/client/wallets';
import { Button, Card, Input, Label } from '@openzeppelin/ui-components';
import { useEffect, useRef, useState } from 'react';
import { ErrorBanner, useAction, useAsync } from '../../app/async';
import './faucet.css';
import { useWalletConnection } from '../../app/walletConnection';

export function Faucet({ client, onClaimActive }: { client: DexClient; onClaimActive: (active: boolean) => void }) {
  const wallet = useWalletConnection();
  const account = useAsync((signal) => client.onboarding.mine({ signal }));
  const party = account.data?.party?.status === 'CONFIRMED' ? account.data.party : undefined;
  const tokens = useAsync((signal) => client.faucet.instruments({ signal }));
  const balances = useAsync((signal) => client.faucet.balances({ signal }), { enabled: !!party });
  const [values, setValues] = useState<Record<string, string>>({});
  const [prep, setPrep] = useState<FaucetPreparation>();
  const [signed, setSigned] = useState<FaucetSubmission>();
  const [notice, setNotice] = useState('');
  const [keyIndex, setKeyIndex] = useState('0');
  const mounted = useRef(false);
  useEffect(() => {
    mounted.current = true;
    return () => {
      mounted.current = false;
    };
  }, []);
  const amounts = (tokens.data ?? [])
    .map((t) => ({ instrumentId: t.instrumentId, amount: (values[t.instrumentId] ?? t.defaultAmount).trim() }))
    .filter((a) => a.amount !== '');
  const valid =
    amounts.length > 0 &&
    amounts.every((a) => tokens.data?.some((t) => t.instrumentId === a.instrumentId && isGrantable(t, a.amount)));
  const action = useAction(async () => {
    const session = wallet.session;
    if (!party || !session) return;
    setNotice('');
    if (!prep) {
      const prepared = await client.faucet.prepare({ amounts });
      if (mounted.current && session.isCurrent()) setPrep(prepared);
      return;
    }
    let submission = signed;
    if (!submission) {
      if (!(preparationTimeRemaining(prep.expiresAt, Date.now()) > 0)) {
        setPrep(undefined);
        throw new Error('The claim expired. Prepare it again.');
      }
      const result = await session.wallet.signClaim(prep, party.partyId, Number(keyIndex));
      if (!mounted.current || !session.isCurrent()) return;
      if (result.fingerprint !== party.publicKeyFingerprint)
        throw new Error('Select the key index for your registered party.');
      submission = { grantId: prep.grantId, signature: result.signature };
      setSigned(submission);
    }
    const receipt = await client.faucet.submit(submission).catch(async (error: unknown) => {
      const confirmed = await client.faucet.receipt(prep.grantId);
      if (confirmed) return confirmed;
      if (mounted.current && error instanceof DexClientError && error.problem?.code === 'CLAIM_EXPIRED') {
        setPrep(undefined);
        setSigned(undefined);
        balances.reload();
      }
      throw error;
    });
    if (!mounted.current) return;
    setNotice('Claim confirmed: ' + receipt.amounts.map((a) => a.amount + ' ' + a.instrumentId).join(', '));
    setPrep(undefined);
    setSigned(undefined);
    balances.reload();
  });
  useEffect(() => {
    onClaimActive(action.pending || !!prep);
  }, [action.pending, prep, onClaimActive]);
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
                disabled={!!prep || action.pending}
                value={values[token.instrumentId] ?? token.defaultAmount}
                onChange={(e) => {
                  setValues({ ...values, [token.instrumentId]: e.target.value });
                }}
              />
              <small id={'claim-limit-' + token.instrumentId}>Maximum per claim · {token.maxAmount}</small>
            </div>
          ))}
          {account.data !== undefined && !party && (
            <p>
              Register your party in <a href="#account">Account</a> to claim tokens.
            </p>
          )}
          {party && !wallet.session && <p>Connect your wallet in the navigation bar.</p>}
          {prep && (
            <div className="claim-review">
              <h3>Review claim</h3>
              <dl>
                <dt>Recipient</dt>
                <dd>{party?.partyId}</dd>
                <dt>Tokens</dt>
                <dd>{prep.amounts.map((a) => a.amount + ' ' + a.instrumentId).join(', ')}</dd>
              </dl>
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
            </div>
          )}
          <ErrorBanner error={action.error} />
          <Button
            className="workspace-primary"
            disabled={
              !wallet.session ||
              !party ||
              !valid ||
              action.pending ||
              (!!prep && (!keyIndex || !isKeyIndex(Number(keyIndex))))
            }
            onClick={() => void action.perform()}
          >
            {action.pending ? 'Processing…' : signed ? 'Retry signed claim' : prep ? 'Sign and claim' : 'Prepare claim'}
          </Button>
          {prep && !signed && (
            <Button
              variant="secondary"
              disabled={action.pending}
              onClick={() => {
                setPrep(undefined);
                action.clearError();
              }}
            >
              Edit claim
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
          {!party ? (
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
          {party && (
            <Button className="balance-refresh" variant="outline" onClick={balances.reload}>
              Refresh balances
            </Button>
          )}
        </Card>
      </div>
    </section>
  );
}
