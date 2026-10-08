import { Banner, CardContent, LoadingButton as Button } from '@openzeppelin/ui-components';
import { Check, Coins, LoaderCircle, Signature } from 'lucide-react';
import { useEffect, useRef, useState } from 'react';
import { useDexClient, useWallet } from '../../app/runtime';
import { useAction, useAsync } from '../../app/useAsync';
import { errorCode, type FaucetPreparation, type FaucetResult, type FaucetStatus } from '../../lib/api/types';
import { formatExact } from '../../lib/decimal';
import { StatusBadge } from '../../ui/Badge';
import { Card, CardHeader } from '../../ui/Card';
import { PageHeader } from '../../ui/PageHeader';
import { EmptyState, ErrorState, Loading, RefreshFailure } from '../../ui/States';
import { TokenLogo } from '../../ui/TokenLogo';
import { walletMessage, useWalletSigner } from '../wallet/signing';
import './account-tokens.css';

/** The granted bundle, as the wallet dialog and the page both say it. */
function granted(preparation: FaucetPreparation): string {
  return preparation.amounts
    .map((amount) => `${formatExact(amount.amount, amount.decimals)} ${amount.symbol}`)
    .join(', ');
}

/** The account's development token claim, signed by its registered wallet. */
export function Faucet() {
  const client = useDexClient();
  const wallet = useWallet();
  const onboarding = useAsync((signal) => client.onboarding.mine({ signal }), [client]);
  const signer = useWalletSigner(wallet, onboarding.data?.party);
  const [prepared, setPrepared] = useState<FaucetPreparation>();
  /**
   * True from a signed claim leaving until the venue answers about it again.
   *
   * The answer that was on screen when the reply was lost is remembered, so a
   * status read that fails, or one still serving that same answer, does not
   * pass for a new one.
   */
  const [unresolved, setUnresolved] = useState(false);
  const answeredWith = useRef<FaucetResult | null>(null);
  const unresolvedNow = useRef(unresolved);
  unresolvedNow.current = unresolved;

  const faucet = useAsync((signal) => client.tokens.faucetStatus({ signal }), [client], {
    pollWhile: (result) => result.status === 'SUBMITTING' || result.status === 'UNRESOLVED' || unresolvedNow.current,
  });

  // One successful read is the venue's own answer, whatever it says, and it is
  // what ends the unknown.
  useEffect(() => {
    if (unresolved && (faucet.data ?? null) !== answeredWith.current) setUnresolved(false);
  }, [faucet.data, unresolved]);

  const prepare = useAction(() => client.tokens.prepareFaucetClaim());
  const claim = useAction(async (preparation: FaucetPreparation) => {
    const signature = await signer.sign(preparation, {
      operation: 'Test token claim',
      tokenSymbol: preparation.amounts.map((amount) => amount.symbol).join(', '),
      amount: granted(preparation),
      recipient: preparation.partyId,
    });
    try {
      return await client.tokens.submitFaucetClaim({
        preparationId: preparation.preparationId,
        signature,
      });
    } catch (cause) {
      // The signature has left. Whether the venue took it is its answer to
      // give, so the status is read again rather than a new signature asked for.
      answeredWith.current = faucet.data ?? null;
      setUnresolved(true);
      faucet.reload();
      throw cause;
    }
  });

  // A deployment without development tokens serves no faucet route.
  const offered = !(faucet.error && errorCode(faucet.error) === 'NOT_FOUND');
  const status = faucet.data?.status;
  const failure = prepare.error ?? claim.error;
  const notices = Boolean((failure && !unresolved) || unresolved || faucet.error || faucet.data?.error);

  if (onboarding.loading && onboarding.data === undefined) {
    return <Loading label="Loading your account" />;
  }
  if (onboarding.error && onboarding.data === undefined) {
    return <ErrorState error={onboarding.error} onRetry={onboarding.reload} />;
  }

  return (
    <div className="account-faucet-page fade-in">
      <PageHeader title="Faucet" description="Request test tokens for trading." />
      <Card>
        <CardHeader
          title="Test tokens"
          actions={
            offered && status ? (
              <StatusBadge
                tone={status === 'COMPLETED' ? 'success' : 'neutral'}
                label={status === 'COMPLETED' ? 'Test tokens claimed' : 'One test-token claim'}
              />
            ) : null
          }
        />

        {!offered ? (
          <EmptyState title="Faucet unavailable" description="Test tokens are not available in this environment." />
        ) : null}
        {offered && faucet.loading && !faucet.data ? <Loading label="Loading faucet" /> : null}
        {offered && status === 'COMPLETED' && !unresolved ? (
          <CardContent className="account-faucet-complete" role="status">
            <span className="account-faucet-icon account-faucet-icon-complete" aria-hidden="true">
              <Check />
            </span>
            <h3>Claim confirmed</h3>
            <p>Your one-time test-token claim is complete.</p>
          </CardContent>
        ) : null}

        {offered && (notices || hasClaimAction(status, prepared !== undefined, unresolved)) ? (
          <CardContent className="account-faucet-content">
            {/* A claim already sent explains itself below; the transport failure
                that hid its outcome is not something to act on separately. */}
            {failure && !unresolved ? (
              <Banner variant="error" size="compact" dismissible={false}>
                {walletMessage(failure)}
              </Banner>
            ) : null}

            {unresolved ? (
              <Banner variant="warning" size="compact" dismissible={false}>
                Claim sent, outcome unknown
              </Banner>
            ) : null}

            {faucet.error ? <RefreshFailure error={faucet.error} onRetry={faucet.reload} /> : null}

            {faucet.data?.error ? (
              <Banner
                variant="warning"
                title="The venue reported a problem with your claim"
                size="compact"
                dismissible={false}
              >
                {faucet.data.error}
              </Banner>
            ) : null}

            <Claim
              status={status}
              unresolved={unresolved}
              onCheck={faucet.reload}
              prepared={prepared}
              preparing={prepare.pending}
              signing={claim.pending}
              onPrepare={async () => {
                const result = await prepare.perform();
                if (result) setPrepared(result);
              }}
              onSign={async (preparation) => {
                if (!(await claim.perform(preparation))) return;
                setPrepared(undefined);
                setUnresolved(false);
                faucet.reload();
              }}
              onCancel={() => setPrepared(undefined)}
            />
          </CardContent>
        ) : null}
      </Card>
    </div>
  );
}

/** Whether the claim control has anything to offer, which is also what says
 *  whether its surrounding panel is worth rendering at all. */
function hasClaimAction(status: FaucetStatus | undefined, prepared: boolean, unresolved: boolean): boolean {
  if (unresolved) return true;
  if (status === 'COMPLETED') return false;
  return status !== undefined || prepared;
}

/** Where the account's one claim stands, and the one thing to do about it. */
function Claim({
  status,
  unresolved,
  onCheck,
  prepared,
  preparing,
  signing,
  onPrepare,
  onSign,
  onCancel,
}: {
  status: FaucetStatus | undefined;
  /** True while a sent claim has no answer, which is when nothing may be signed. */
  unresolved: boolean;
  onCheck: () => void;
  prepared: FaucetPreparation | undefined;
  preparing: boolean;
  signing: boolean;
  onPrepare: () => void;
  onSign: (preparation: FaucetPreparation) => void;
  onCancel: () => void;
}) {
  if (!hasClaimAction(status, prepared !== undefined, unresolved)) return null;

  // A second signature here could claim twice. The status on screen is the one
  // that was there before the reply went missing, so it decides nothing.
  if (unresolved) {
    return (
      <div className="account-faucet-step" role="status">
        <span className="account-faucet-icon" aria-hidden="true">
          <LoaderCircle />
        </span>
        <h3>Checking confirmation</h3>
        <p>No new signature is needed.</p>
        <Button className="account-faucet-primary" variant="secondary" onClick={onCheck}>
          Check again
        </Button>
      </div>
    );
  }

  if (status === 'SUBMITTING' || status === 'UNRESOLVED') {
    return (
      <div className="account-faucet-step" role="status">
        <span className="account-faucet-icon" aria-hidden="true">
          <LoaderCircle />
        </span>
        <h3>{status === 'SUBMITTING' ? 'Submitting' : 'Confirming'}</h3>
        <p>Waiting for the venue to confirm your claim.</p>
      </div>
    );
  }

  if (prepared) {
    return (
      <div className="account-faucet-review">
        <div className="account-faucet-step">
          <span className="account-faucet-icon" aria-hidden="true">
            <Signature />
          </span>
          <h3>Review your claim</h3>
        </div>
        <ul className="account-faucet-amounts" aria-label="Tokens to receive">
          {prepared.amounts.map((amount) => (
            <li key={`${amount.instrument.admin}/${amount.instrument.id}`}>
              <span className="account-balance-token">
                <TokenLogo symbol={amount.symbol} seed={`${amount.instrument.admin}/${amount.instrument.id}`} />
                <strong>{amount.symbol}</strong>
              </span>
              <span>{formatExact(amount.amount, amount.decimals)}</span>
            </li>
          ))}
        </ul>
        <div className="account-faucet-actions">
          <Button className="account-faucet-primary" loading={signing} onClick={() => onSign(prepared)}>
            Sign in MetaMask
          </Button>
          <Button variant="ghost" disabled={signing} onClick={onCancel}>
            Cancel
          </Button>
        </div>
      </div>
    );
  }

  return (
    <div className="account-faucet-step">
      <span className="account-faucet-icon" aria-hidden="true">
        <Coins />
      </span>
      <h3>Claim your test tokens</h3>
      <p>Review the token bundle before signing.</p>
      <Button className="account-faucet-primary" loading={preparing} onClick={onPrepare}>
        Get test tokens
      </Button>
    </div>
  );
}
