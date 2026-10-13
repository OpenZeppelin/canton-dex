import { Banner, CardContent, LoadingButton as Button } from '@openzeppelin/ui-components';
import { LoaderCircle, Signature } from 'lucide-react';
import { useEffect, useRef, useState } from 'react';
import { useDexClient, useWallet } from '../../app/runtime';
import { pollingInterval } from '../../app/polling';
import { useAction, useAsync, useLive } from '../../app/useAsync';
import { useWalletConnection } from '../../app/walletConnection';
import {
  errorCode,
  venueErrorCode,
  type FaucetPreparation,
  type FaucetResult,
  type PrepareFaucetClaimInput,
  type RegisteredInstrument,
  type SubmitSignatureInput,
} from '../../lib/api/types';
import { formatExact, fractionDigits, isLedgerDecimal, isZero, parseDecimal } from '../../lib/decimal';
import { StatusBadge } from '../../ui/Badge';
import { Card, CardHeader } from '../../ui/Card';
import { TextControl } from '../../ui/Field';
import { PageHeader } from '../../ui/PageHeader';
import { EmptyState, ErrorState, Loading, RefreshFailure } from '../../ui/States';
import { TokenLogo } from '../../ui/TokenLogo';
import { AMOUNT_FORMAT_ERROR } from '../swap/terms';
import { SigningWindowExpired, walletMessage, useWalletSigner } from '../wallet/signing';
import { WalletAction } from '../wallet/WalletAction';
import { CLAIM_DID_NOT_COMPLETE, faucetVenueMessage, PREPARING_TEST_TOKENS } from './faucetMessages';
import './account-tokens.css';

const DEFAULT_CLAIM_AMOUNTS: Readonly<Record<string, string>> = {
  BTC: '100',
  ETH: '1000',
  USDC: '1000000',
};

function tokenKey(token: RegisteredInstrument): string {
  return `${token.admin}/${token.id}`;
}

function amountProblem(raw: string, token: RegisteredInstrument): string | undefined {
  const text = raw.trim();
  if (text === '') return;
  if (!isLedgerDecimal(text)) return AMOUNT_FORMAT_ERROR;
  if (fractionDigits(parseDecimal(text)!) > token.decimals) {
    return `${token.symbol} has ${token.decimals} decimal places.`;
  }
}

/** The exact amounts the venue prepared, also shown in the wallet's prompt. */
function granted(preparation: FaucetPreparation): string {
  return preparation.amounts
    .map((amount) => `${formatExact(amount.amount, amount.decimals)} ${amount.symbol}`)
    .join(', ');
}

function resolved(result: FaucetResult, input: SubmitSignatureInput): boolean {
  return (
    result.preparationId === input.preparationId &&
    (result.status === 'COMPLETED' || (result.status === 'AVAILABLE' && result.errorCode === 'CLAIM_REJECTED'))
  );
}

/** Custom test-token requests, each confirmed before another claim is signed. */
export function Faucet() {
  const client = useDexClient();
  const wallet = useWallet();
  const { ready: walletReady } = useWalletConnection();
  const live = useLive();
  const onboarding = useAsync((signal) => client.onboarding.mine({ signal }), [client]);
  const signer = useWalletSigner(wallet, onboarding.data?.party);
  const [values, setValues] = useState<Record<string, string>>({});
  const [prepared, setPrepared] = useState<FaucetPreparation>();
  const preparedNow = useRef<FaucetPreparation | undefined>(undefined);
  const [reviewing, setReviewing] = useState(false);
  const [submission, setSubmission] = useState<SubmitSignatureInput>();
  const submissionNow = useRef(submission);
  const [unknown, setUnknown] = useState(false);
  const [notice, setNotice] = useState<string>();

  function rememberPreparation(preparation: FaucetPreparation | undefined) {
    preparedNow.current = preparation;
    setPrepared(preparation);
    if (!preparation) setReviewing(false);
  }

  const faucet = useAsync(
    (signal) => {
      const preparationId = submissionNow.current?.preparationId ?? preparedNow.current?.preparationId;
      return client.tokens.faucetStatus(preparationId ? { preparationId } : undefined, { signal });
    },
    [client],
    {
      pollWhile: (result) =>
        result.status === 'SUBMITTING' ||
        result.status === 'UNRESOLVED' ||
        submissionNow.current !== undefined ||
        preparedNow.current !== undefined,
      intervalMs: (result) =>
        pollingInterval(
          result?.status === 'SUBMITTING' || result?.status === 'UNRESOLVED' || submissionNow.current !== undefined,
        ),
    },
  );

  function finishSubmission(result: FaucetResult, input: SubmitSignatureInput) {
    if (submissionNow.current?.preparationId !== input.preparationId || !resolved(result, input)) return;
    submissionNow.current = undefined;
    setSubmission(undefined);
    setUnknown(false);
    rememberPreparation(undefined);
    if (result.errorCode === 'CLAIM_REJECTED') setNotice(CLAIM_DID_NOT_COMPLETE);
    claim.clearError();
    faucet.reload();
  }

  function retireUnsigned(result: FaucetResult): boolean {
    const preparation = preparedNow.current;
    if (submissionNow.current || !preparation || result.preparationId !== preparation.preparationId) return false;
    if (
      result.status !== 'COMPLETED' &&
      result.status !== 'SUBMITTING' &&
      result.status !== 'UNRESOLVED' &&
      result.errorCode !== 'CLAIM_REJECTED'
    )
      return false;
    rememberPreparation(undefined);
    if (result.errorCode === 'CLAIM_REJECTED') {
      setNotice(
        Date.parse(preparation.expiresAt) <= Date.now()
          ? faucetVenueMessage('PREPARATION_EXPIRED')
          : CLAIM_DID_NOT_COMPLETE,
      );
    }
    claim.clearError();
    faucet.reload();
    return true;
  }

  const prepare = useAction(async (input: PrepareFaucetClaimInput) => {
    if (!walletReady || submissionNow.current) return;
    try {
      const preparation = await client.tokens.prepareFaucetClaim(input);
      if (live()) rememberPreparation(preparation);
      return preparation;
    } finally {
      if (live()) faucet.reload();
    }
  });
  const claim = useAction(async (preparation?: FaucetPreparation) => {
    setNotice(undefined);
    let input = submissionNow.current;
    if (!input) {
      if (!walletReady || !preparation) return;
      const current = await client.tokens.faucetStatus({ preparationId: preparation.preparationId });
      if (!live()) return;
      if (retireUnsigned(current)) return;
      if (current.preparationId !== preparation.preparationId || current.status !== 'PREPARED') {
        throw new Error('Could not confirm this claim. Check again.');
      }
      let signature;
      try {
        signature = await signer.sign(preparation, {
          operation: 'Test token claim',
          tokenSymbol: preparation.amounts.map((amount) => amount.symbol).join(', '),
          amount: granted(preparation),
          recipient: preparation.partyId,
        });
      } catch (cause) {
        if (live() && cause instanceof SigningWindowExpired) {
          rememberPreparation(undefined);
        }
        throw cause;
      }
      if (!live()) return;
      input = { preparationId: preparation.preparationId, signature };
      // A retry resends the held signature and never opens another wallet prompt.
      submissionNow.current = input;
      setSubmission(input);
      rememberPreparation(undefined);
    }
    setUnknown(false);
    try {
      const result = await client.tokens.submitFaucetClaim(input);
      if (live()) finishSubmission(result, input);
      return result;
    } catch (cause) {
      if (live()) {
        const code = venueErrorCode(cause);
        if (code === 'PREPARATION_EXPIRED' || code === 'PREPARATION_MISMATCH') {
          submissionNow.current = undefined;
          setSubmission(undefined);
        } else setUnknown(true);
      }
      throw cause;
    } finally {
      if (live()) faucet.reload();
    }
  });

  useEffect(() => {
    if (claim.pending || !faucet.data) return;
    if (submission) finishSubmission(faucet.data, submission);
    else if (prepared) retireUnsigned(faucet.data);
  }, [faucet.data, submission, prepared, claim.pending]);

  const offered = !(
    faucet.error &&
    errorCode(faucet.error) === 'NOT_FOUND' &&
    submissionNow.current === undefined &&
    preparedNow.current === undefined
  );
  const status = faucet.data?.status;
  const failure = prepare.error ?? claim.error;
  const failureText =
    failure instanceof SigningWindowExpired
      ? faucetVenueMessage('PREPARATION_EXPIRED')
      : failure
        ? (faucetVenueMessage(venueErrorCode(failure)) ?? walletMessage(failure))
        : undefined;
  const tokens = faucet.data?.tokens ?? [];
  const activeAmounts =
    prepared?.amounts ?? (status !== 'COMPLETED' && faucet.data?.claimId ? faucet.data.amounts : undefined);
  const amountOf = (token: RegisteredInstrument) =>
    activeAmounts
      ? (activeAmounts.find((amount) => amount.instrument.admin === token.admin && amount.instrument.id === token.id)
          ?.amount ?? '')
      : (values[tokenKey(token)] ?? DEFAULT_CLAIM_AMOUNTS[token.symbol] ?? '');
  const amounts = tokens.flatMap((token) => {
    const amount = amountOf(token).trim();
    const parsed = parseDecimal(amount);
    return amount !== '' && parsed && !isZero(parsed)
      ? [{ instrument: { admin: token.admin, id: token.id }, amount }]
      : [];
  });
  const invalid = tokens.some((token) => amountProblem(amountOf(token), token) !== undefined);
  const busy = prepare.pending || claim.pending;
  const waiting = submission !== undefined || status === 'SUBMITTING' || status === 'UNRESOLVED';
  const preparingGrant = waiting && !submission && faucet.data?.preparationId === null;
  const statusError = faucet.data?.error ? (faucetVenueMessage(faucet.data.errorCode) ?? faucet.data.error) : undefined;
  const preparationFailureExplained =
    prepare.error === failure && preparingGrant && venueErrorCode(failure) === 'GRANT_UNRESOLVED';

  if (onboarding.loading && onboarding.data === undefined) return <Loading label="Loading your account" />;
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
            offered && status === 'COMPLETED' && !waiting && !prepared ? (
              <StatusBadge tone="success" label="Claim confirmed" />
            ) : null
          }
        />
        {!offered ? (
          <EmptyState title="Faucet unavailable" description="Test tokens are not available in this environment." />
        ) : null}
        {offered && faucet.loading && !faucet.data ? <Loading label="Loading faucet" /> : null}
        {offered ? (
          <CardContent className="account-faucet-content">
            {failure && !unknown && !preparationFailureExplained ? (
              <Banner variant="error" size="compact" dismissible={false}>
                {failureText}
              </Banner>
            ) : null}
            {notice ? (
              <Banner variant="warning" size="compact" dismissible={false}>
                {notice}
              </Banner>
            ) : null}
            {unknown ? (
              <Banner variant="warning" size="compact" dismissible={false}>
                Claim sent, outcome unknown
              </Banner>
            ) : null}
            {faucet.error ? <RefreshFailure error={faucet.error} onRetry={faucet.reload} /> : null}
            {statusError &&
            statusError !== failureText &&
            !(notice && faucet.data?.errorCode === 'CLAIM_REJECTED') &&
            !waiting ? (
              <Banner variant="warning" size="compact" dismissible={false}>
                {statusError}
              </Banner>
            ) : null}
            {waiting ? (
              <div className="account-faucet-step" role="status">
                <span className="account-faucet-icon" aria-hidden="true">
                  <LoaderCircle />
                </span>
                <h3>
                  {preparingGrant
                    ? PREPARING_TEST_TOKENS
                    : unknown
                      ? 'Checking confirmation'
                      : status === 'SUBMITTING'
                        ? 'Submitting'
                        : 'Confirming'}
                </h3>
                <p>
                  {preparingGrant
                    ? 'Waiting for the venue to prepare your claim.'
                    : 'Waiting for the venue to confirm your claim.'}
                </p>
                <Button className="account-faucet-primary" variant="secondary" disabled={busy} onClick={faucet.reload}>
                  Check again
                </Button>
                {unknown && submission ? (
                  <Button className="account-faucet-primary" loading={claim.pending} onClick={() => claim.perform()}>
                    Retry claim
                  </Button>
                ) : null}
              </div>
            ) : prepared && reviewing ? (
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
                  <WalletAction
                    className="account-faucet-primary"
                    aria-label="Connect wallet to sign the test token claim"
                    disabled={busy}
                  >
                    <Button
                      className="account-faucet-primary"
                      loading={claim.pending}
                      onClick={() => claim.perform(prepared)}
                    >
                      Sign in MetaMask
                    </Button>
                  </WalletAction>
                  <Button variant="ghost" disabled={busy} onClick={() => setReviewing(false)}>
                    Back
                  </Button>
                </div>
              </div>
            ) : tokens.length > 0 ? (
              <form
                className="account-faucet-form"
                onSubmit={async (event) => {
                  event.preventDefault();
                  if (invalid || amounts.length === 0 || busy) return;
                  setNotice(undefined);
                  claim.clearError();
                  const result = await prepare.perform({ amounts });
                  if (live() && result) {
                    setReviewing(true);
                  }
                }}
              >
                {tokens.map((token) => (
                  <div className="account-faucet-amount-field" key={tokenKey(token)}>
                    <span className="account-balance-token">
                      <TokenLogo symbol={token.symbol} seed={tokenKey(token)} />
                      <strong>{token.symbol}</strong>
                    </span>
                    <TextControl
                      label={`${token.symbol} amount`}
                      hideLabel
                      inputMode="decimal"
                      placeholder="0.00"
                      value={amountOf(token)}
                      readOnly={activeAmounts !== undefined}
                      disabled={busy}
                      error={amountProblem(amountOf(token), token)}
                      onChange={(event) => {
                        const amount = event.target.value;
                        setValues((current) => ({ ...current, [tokenKey(token)]: amount }));
                      }}
                    />
                  </div>
                ))}
                <WalletAction
                  className="account-faucet-primary"
                  aria-label="Connect wallet to get test tokens"
                  disabled={busy || invalid || amounts.length === 0}
                >
                  <Button
                    className="account-faucet-primary"
                    type="submit"
                    loading={prepare.pending}
                    disabled={invalid || amounts.length === 0}
                  >
                    {activeAmounts ? 'Review claim' : 'Get test tokens'}
                  </Button>
                </WalletAction>
              </form>
            ) : null}
          </CardContent>
        ) : null}
      </Card>
    </div>
  );
}
