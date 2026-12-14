import type { DexClient } from '@canton-dex/client';
import { useEffect, useId, useRef } from 'react';
import { accountActivityHash } from '../../app/helpers';
import { SwapActivity } from '../pools/SwapActivity';

export function AccountActivity({ client }: { client: DexClient }) {
  const headingId = useId();
  const heading = useRef<HTMLHeadingElement>(null);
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
      <SwapActivity client={client} />
    </section>
  );
}
