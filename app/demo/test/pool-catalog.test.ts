import { describe, expect, it } from 'vitest';
import { createDemoPoolSpecs, getSeededPoolCatalog, getOperatorFunds } from '../pool-catalog.js';

const catalog = { pools: createDemoPoolSpecs('demo'), templateId: 'pool', dvv: 'venue', seedComplete: true };
const contracts = catalog.pools.map(({ poolId, baseInstrumentId, quoteInstrumentId }) => ({
  contractId: `#${baseInstrumentId}`,
  templateId: catalog.templateId,
  value: {
    lpToken: { instrument: { id: `lp:${poolId}` } },
    baseToken: { instrument: { id: baseInstrumentId, admin: catalog.dvv } },
    quoteToken: { instrument: { id: quoteInstrumentId, admin: catalog.dvv } },
  },
}));

describe('demo pool catalog on restart', () => {
  it('preserves both funded pools when the journal is complete', () => {
    expect(getSeededPoolCatalog(contracts, catalog)).toEqual({ outcome: 'funded', poolIds: ['#dCBTC', '#deXAU'] });
  });

  it.each(['dCBTC', 'deXAU'])('rejects a completed journal missing %s/cUSDC', (missing) => {
    const active = contracts.filter((pool) => pool.contractId !== `#${missing}`);
    expect(() => getSeededPoolCatalog(active, catalog)).toThrow(
      `Incomplete demo pool catalog. Missing: ${missing}/cUSDC`,
    );
  });

  it.each([
    ['retired', true],
    ['unfunded', false],
  ] as const)('treats an empty catalog as %s', (outcome, seedComplete) => {
    expect(getSeededPoolCatalog([], { ...catalog, seedComplete })).toEqual({ outcome, poolIds: [] });
  });
});

describe('demo operator funds', () => {
  it('holds the largest demo reserve of each token', () => {
    expect(getOperatorFunds()).toEqual([
      { instrumentId: 'dCBTC', amount: '10' },
      { instrumentId: 'cUSDC', amount: '1000000' },
      { instrumentId: 'deXAU', amount: '250' },
    ]);
  });
});
