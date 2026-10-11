import type { ReactNode } from 'react';
import type { InstrumentId } from '../../lib/api/types';
import { formatExact } from '../../lib/decimal';
import { formatFeeBps } from '../../lib/labels';
import { Card, CardHeader, DataList } from '../../ui/Card';
import { Mono } from '../../ui/Mono';
import { TokenPair } from '../../ui/TokenLogo';

export function PoolSetupSummary({
  name,
  base,
  quote,
  feeBps,
  initialRatio,
  proposedBy,
  children,
}: {
  name: string;
  base?: InstrumentId;
  quote?: InstrumentId;
  feeBps: string;
  initialRatio?: string;
  proposedBy?: string;
  children?: ReactNode;
}) {
  const pair = base && quote ? `${base.id} / ${quote.id}` : undefined;
  return (
    <Card className="pool-setup-summary">
      <CardHeader title="Pool summary" />
      <div className="pool-setup-summary-body">
        {base && quote ? (
          <TokenPair
            tokens={[base, quote].map((instrument) => ({
              symbol: instrument.id,
              seed: `${instrument.admin}:${instrument.id}`,
            }))}
          />
        ) : null}
        <div>
          <h3>{name.trim() || pair || 'Choose a token pair'}</h3>
          {pair && pair !== name.trim() ? <p className="pool-context-note">{pair}</p> : null}
        </div>
        <DataList
          variant="summary"
          items={[
            { label: 'Pool type', value: 'Constant product' },
            {
              label: 'Fee',
              value: feeBps.trim() ? formatFeeBps(feeBps.trim()) : 'Set a fee',
            },
            ...(proposedBy ? [{ label: 'Proposer', value: <Mono>{proposedBy}</Mono> }] : []),
            ...(initialRatio && base && quote
              ? [
                  {
                    label: 'Initial price',
                    value: `${formatExact(initialRatio)} ${quote.id} per ${base.id}`,
                  },
                ]
              : []),
          ]}
        />
        {children ? <div className="pool-setup-context">{children}</div> : null}
      </div>
    </Card>
  );
}
