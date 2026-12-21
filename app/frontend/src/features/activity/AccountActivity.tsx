import type { DexClient } from '@canton-dex/client';
import { Tabs, TabsContent, TabsList, TabsTrigger } from '@openzeppelin/ui-components';
import { useEffect, useId, useRef, useState } from 'react';
import { accountActivityHash } from '../../app/helpers';
import { useTabFade } from '../../app/tabFade';
import { useWalletConnection } from '../../app/walletConnection';
import { SwapActivity } from '../pools/SwapActivity';
import { RecordedActivity, activityTabs } from './RecordedActivity';

const recordedKinds = ['deposit', 'withdrawal', 'claim'] as const;

/**
 * The trader's own swaps, deposits, withdrawals and faucet claims, each in a tab with the table of the operator's
 * requests. The views of an account start again for another account.
 */
export function AccountActivity({ client }: { client: DexClient }) {
  const { identity } = useWalletConnection();
  const headingId = useId();
  const heading = useRef<HTMLHeadingElement>(null);
  const [tab, setTab] = useState('swaps');
  const { panel, selectTab } = useTabFade(tab, setTab);
  useEffect(() => {
    const focusOnLink = () => {
      if (window.location.hash === accountActivityHash) heading.current?.focus();
    };
    focusOnLink();
    window.addEventListener('hashchange', focusOnLink);
    return () => {
      window.removeEventListener('hashchange', focusOnLink);
    };
  }, []);
  return (
    <section id={accountActivityHash.slice(1)} aria-labelledby={headingId} className="venue-workspace">
      <h2 id={headingId} ref={heading} tabIndex={-1}>
        Activity
      </h2>
      <Tabs value={tab} onValueChange={selectTab} className="pool-detail-tabs">
        <TabsList aria-label="Activity" className="pool-subtabs">
          <TabsTrigger value="swaps" className="pool-subtab">
            Swaps
          </TabsTrigger>
          {recordedKinds.map((kind) => (
            <TabsTrigger key={kind} value={kind} className="pool-subtab">
              {activityTabs[kind].tab}
            </TabsTrigger>
          ))}
        </TabsList>
        <div ref={panel}>
          {/* Keep the swaps mounted so a withdrawal survives a tab change. A hidden tab reads nothing on its own. */}
          <TabsContent value="swaps" forceMount hidden={tab !== 'swaps'} className="pool-tab-panel">
            <SwapActivity key={identity} client={client} active={tab === 'swaps'} />
          </TabsContent>
          {recordedKinds.map((kind) => (
            <TabsContent key={kind} value={kind} className="pool-tab-panel">
              <RecordedActivity key={identity} client={client} kind={kind} />
            </TabsContent>
          ))}
        </div>
      </Tabs>
    </section>
  );
}
