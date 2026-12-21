import type { PoolSummary } from '@canton-dex/client';
import { Card, DataTable } from '@openzeppelin/ui-components';
import { FileCode } from 'lucide-react';
import { useId } from 'react';
import { CopyableId } from './CopyableId';
import { DefinitionList } from './DefinitionList';
import { formatShortPartyId, truncateMiddle } from './helpers';
import { TokenLogo } from './TokenPair';

/** One token of the pool as the pool contract names it. */
interface PoolInstrumentRow {
  role: string;
  symbol: string;
  admin: string;
}

/**
 * The pool contract and the instrument of each of its tokens, as the venue reports them: the DVV is the registry admin
 * that issues the LP token.
 */
export function PoolTechnicalDetailsTab({ pool }: { pool: PoolSummary }) {
  const instrumentsTitleId = useId();
  const instruments: PoolInstrumentRow[] = [
    { role: 'Base token', symbol: pool.baseSymbol, admin: pool.baseAdmin },
    { role: 'Quote token', symbol: pool.quoteSymbol, admin: pool.quoteAdmin },
    { role: 'LP token', symbol: pool.lpSymbol, admin: pool.lpAdmin },
  ];

  return (
    <div className="pool-technical">
      <Card className="pool-panel">
        <h2 className="pool-panel-title">
          <FileCode aria-hidden="true" />
          Pool contract
        </h2>
        <DefinitionList
          valueClassName="min-w-0"
          rows={[
            [
              'Contract ID',
              <CopyableId
                value={pool.poolId}
                shown={truncateMiddle(pool.poolId, { headLength: 16, tailLength: 14 })}
                label="contract ID"
              />,
            ],
            [
              'DVV',
              <CopyableId value={pool.lpAdmin} shown={formatShortPartyId(pool.lpAdmin)} label="DVV party ID" />,
            ],
          ]}
        />
      </Card>
      <Card className="pool-panel">
        <h2 id={instrumentsTitleId}>Token instruments</h2>
        <DataTable<PoolInstrumentRow>
          aria-labelledby={instrumentsTitleId}
          rows={instruments}
          getRowKey={({ role }) => role}
          className="pool-table"
          columns={[
            { id: 'role', header: 'Role', cellClassName: 'pool-muted whitespace-nowrap', cell: ({ role }) => role },
            {
              id: 'instrument',
              header: 'Instrument ID',
              cell: ({ symbol }) => (
                <span className="pool-token-label">
                  <TokenLogo symbol={symbol} />
                  <span className="wrap-anywhere">{symbol}</span>
                </span>
              ),
            },
            {
              id: 'admin',
              header: 'Administrator',
              cell: ({ role, admin }) => (
                <CopyableId value={admin} shown={formatShortPartyId(admin)} label={`${role.toLowerCase()} administrator`} />
              ),
            },
          ]}
        />
      </Card>
    </div>
  );
}
