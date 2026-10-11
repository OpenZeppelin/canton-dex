import type { PoolDetail } from '../../lib/api/types';
import { formatDateTime, formatFeeBps } from '../../lib/labels';
import { formatExact } from '../../lib/decimal';
import { DataList } from '../../ui/Card';
import { CopyField } from '../../ui/CopyField';
import { Disclosure } from '../../ui/Disclosure';
import { MetricNumber } from '../../ui/MetricNumber';
import { Mono } from '../../ui/Mono';
import { poolAuthorities } from './PoolProposalCard';

export function PoolReserves({
  base,
  quote,
  baseReserve,
  quoteReserve,
  feeBps,
  lpTokenSupply,
}: {
  base: string;
  quote: string;
  baseReserve: string;
  quoteReserve: string;
  feeBps: string;
  lpTokenSupply: string;
}) {
  return (
    <div className="pool-liquidity">
      <div className="pool-reserve-pair">
        <div>
          <span>{base} reserve</span>
          <strong>
            <MetricNumber value={baseReserve} />
            <small>{base}</small>
          </strong>
        </div>
        <div>
          <span>{quote} reserve</span>
          <strong>
            <MetricNumber value={quoteReserve} />
            <small>{quote}</small>
          </strong>
        </div>
      </div>
      <DataList
        variant="summary"
        items={[
          { label: 'Pool fee', value: formatFeeBps(feeBps) },
          { label: 'LP supply', value: <MetricNumber value={lpTokenSupply} /> },
        ]}
      />
    </div>
  );
}

/** Pool reserves and contract configuration. */
export function PoolDetails({ pool }: { pool: PoolDetail }) {
  const terms = pool.settings;
  return (
    <>
      <PoolReserves
        base={terms.baseInstrumentId.id}
        quote={terms.quoteInstrumentId.id}
        baseReserve={terms.baseReserve}
        quoteReserve={terms.quoteReserve}
        feeBps={terms.feeBps}
        lpTokenSupply={terms.lpTokenSupply}
      />
      <PoolContracts pool={pool} />
    </>
  );
}

export function PoolContracts({ pool }: { pool: PoolDetail }) {
  const terms = pool.settings;
  return (
    <Disclosure summary="Pool contracts and configuration">
      <CopyField label="Pool" value={pool.poolId} />
      <CopyField label="Config" value={pool.configId} />
      <CopyField label="State" value={pool.stateId} />
      <DataList
        items={[
          {
            label: 'Initial ratio',
            value: `${formatExact(terms.initialRatio)} ${terms.quoteInstrumentId.id} per ${terms.baseInstrumentId.id}`,
          },
          { label: 'LP token', value: <Mono>{terms.lpTokenInstrumentId.id}</Mono> },
          { label: 'Package', value: <Mono>{pool.packageId}</Mono> },
          { label: 'Created', value: pool.createdAt ? formatDateTime(pool.createdAt) : 'Not recorded' },
          ...poolAuthorities(terms),
        ]}
      />
    </Disclosure>
  );
}
