import type { DexClient } from '@canton-dex/client';
import { Button, Card } from '@openzeppelin/ui-components';
import { RotateCw } from 'lucide-react';
import { useId } from 'react';
import { ErrorBanner } from '../../app/async';
import { formatGroupedAmount } from '../pools/helpers';
import { BalanceName } from './BalanceName';
import './faucet.css';
import { useNamedBalances } from './namedBalances';

export const balanceLabels = {
  refresh: 'Refresh balances',
  loading: 'Loading balances…',
  empty: 'No token holdings.',
  unregistered: 'Balances appear after party registration.',
} as const;

/**
 * The verified party's balance of each token, in a card per token, other tokens before LP tokens. The balances load on
 * mount, on a refresh and when the document shows again, with no poll. A failed read hides the balances until a read
 * succeeds. Key the component by the party, so the balances of one party never show for another.
 */
export function AccountBalances({ client, partyId }: { client: DexClient; partyId: string | null }) {
  const headingId = useId();
  const balances = useNamedBalances(client, partyId !== null);
  return (
    <section aria-labelledby={headingId} className="venue-workspace">
      <div className="account-balances-header">
        <h2 id={headingId}>Balances</h2>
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
      ) : balances.error ? null : !balances.data ? (
        <p role="status">{balanceLabels.loading}</p>
      ) : balances.data.length ? (
        <div className="account-balances">
          {balances.data.map((balance) => (
            <Card
              key={JSON.stringify([balance.admin, balance.instrumentId])}
              className="workspace-card account-balance"
            >
              <h3 title={balance.identity}>
                <BalanceName balance={balance} />
              </h3>
              <dl>
                <div>
                  <dt>Available</dt>
                  <dd className="account-balance-available">{formatGroupedAmount(balance.available)}</dd>
                </div>
                <div>
                  <dt>Locked</dt>
                  <dd>{formatGroupedAmount(balance.locked)}</dd>
                </div>
              </dl>
            </Card>
          ))}
        </div>
      ) : (
        <p>{balanceLabels.empty}</p>
      )}
    </section>
  );
}
