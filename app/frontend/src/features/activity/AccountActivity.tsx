import type { DexClient } from '@canton-dex/client';
import { Tabs, TabsContent, TabsList, TabsTrigger } from '@openzeppelin/ui-components';
import { useEffect, useId, useRef, useState } from 'react';
import { accountActivityHash } from '../../app/helpers';
import { useTabFade } from '../../app/tabFade';
import { SwapActivity } from '../pools/SwapActivity';
import { RecordedActivity, activityTabs } from './RecordedActivity';

const recordedKinds = ['deposit', 'withdrawal', 'claim'] as const;

export function AccountActivity({ client }: { client: DexClient }) {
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
      <Tabs value={tab} onValueChange={selectTab}>
        <TabsList aria-label="Activity">
          <TabsTrigger value="swaps">Swaps</TabsTrigger>
          {recordedKinds.map((kind) => (
            <TabsTrigger key={kind} value={kind}>
              {activityTabs[kind].tab}
            </TabsTrigger>
          ))}
        </TabsList>
        <div ref={panel}>
          {/* Keep the swaps mounted so a withdrawal survives a tab change. */}
          <TabsContent value="swaps" forceMount hidden={tab !== 'swaps'}>
            <SwapActivity client={client} />
          </TabsContent>
          {recordedKinds.map((kind) => (
            <TabsContent key={kind} value={kind}>
              <RecordedActivity client={client} kind={kind} />
            </TabsContent>
          ))}
        </div>
      </Tabs>
    </section>
  );
}
