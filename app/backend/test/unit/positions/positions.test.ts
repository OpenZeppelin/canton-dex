import type { Balance, PoolSummary, Position } from '@canton-dex/shared';
import { beforeEach, describe, expect, it } from 'vitest';
import { createReviewablePool, hasDatabase, toSubject, useOnboardingApp } from '../onboarding/harness.js';

const bitcoinPool: PoolSummary = {
  ...createReviewablePool('bitcoin-pool'),
  baseDecimals: 6,
  quoteDecimals: 6,
  reserves: {
    baseReserve: '104.333334',
    quoteReserve: '313',
    lpTokenSupply: '180.7106342562',
    lockedSupply: '173.2050807568',
  },
};
const goldPool: PoolSummary = {
  ...createReviewablePool('gold-pool'),
  reserves: { baseReserve: '250', quoteReserve: '250', lpTokenSupply: '250', lockedSupply: '100' },
};
const unavailablePool = createReviewablePool('unavailable-pool');
const lp = (poolId: string, available: string, locked = '0', admin = 'dvv'): Balance => ({
  admin,
  instrumentId: `lp:${poolId}`,
  available,
  locked,
  largestUnlocked: available,
});
const bitcoinPosition: Position = {
  poolId: 'bitcoin-pool',
  lpAvailable: '7.5055534994',
  lpLocked: '0',
  share: '0.0415335463',
  redemption: { baseAmount: '4.333333', quoteAmount: '12.999999' },
};

describe.skipIf(!hasDatabase)('positions', () => {
  const t = useOnboardingApp();
  const { faucet, listTraderPools, request, registerSigner } = t;
  const list = (trader: string) => request(trader, 'GET', '/v1/positions');

  beforeEach(() => {
    listTraderPools.mockResolvedValue([bitcoinPool, goldPool, unavailablePool]);
  });

  it('answers 401 to an anonymous request and 403 to an operator', async () => {
    expect((await t.requestAnonymously('GET', '/v1/positions')).statusCode).toBe(401);
    expect((await list('operator')).statusCode).toBe(403);
    expect(listTraderPools).not.toHaveBeenCalled();
  });

  it('needs the trader’s verified party before reading holdings', async () => {
    const response = await list('position-visitor');
    expect(response.statusCode).toBe(409);
    expect(response.json()).toMatchObject({ code: 'PARTY_REQUIRED' });
    expect(faucet.listBalances).not.toHaveBeenCalled();
  });

  it.each([
    ['one holding', [lp('bitcoin-pool', '7.5055534994')], [bitcoinPosition]],
    [
      'a locked part',
      [lp('bitcoin-pool', '5', '2.5055534994')],
      [{ ...bitcoinPosition, lpAvailable: '5', lpLocked: '2.5055534994' }],
    ],
    [
      'two pools',
      [lp('gold-pool', '50'), lp('bitcoin-pool', '7.5055534994')],
      [
        bitcoinPosition,
        {
          poolId: 'gold-pool',
          lpAvailable: '50',
          lpLocked: '0',
          share: '0.2',
          redemption: { baseAmount: '50', quoteAmount: '50' },
        },
      ],
    ],
    ['no lp', [{ admin: 'dvv', instrumentId: 'dCBTC', available: '1000', locked: '0', largestUnlocked: '1000' }], []],
    ['an empty holding', [lp('bitcoin-pool', '0')], []],
    ['no pool state', [lp('unavailable-pool', '3')], []],
    ['another registry', [lp('bitcoin-pool', '7.5055534994', '0', 'other-registry')], []],
  ] as const)('lists the position for %s', async (label, balances, expected) => {
    const holder = toSubject('position-holder', label);
    const signer = await registerSigner(holder);
    faucet.listBalances.mockResolvedValue([...balances]);
    const response = await list(holder);
    expect(response.statusCode).toBe(200);
    expect(response.json()).toEqual(expected);
    expect(faucet.listBalances).toHaveBeenCalledExactlyOnceWith(
      expect.objectContaining({ accessToken: expect.any(String) as string }),
      signer.partyId,
    );
  });

  it('lists no position for pools that share one LP instrument and keeps the other pools', async () => {
    const twinPool = { ...goldPool, poolId: 'twin-pool', lpSymbol: bitcoinPool.lpSymbol };
    listTraderPools.mockResolvedValue([bitcoinPool, twinPool, goldPool]);
    const holder = toSubject('position-holder', 'shared lp instrument');
    await registerSigner(holder);
    faucet.listBalances.mockResolvedValue([lp('bitcoin-pool', '7.5055534994'), lp('gold-pool', '50')]);
    const response = await list(holder);
    expect(response.statusCode).toBe(200);
    expect(response.json<Position[]>().map(({ poolId }) => poolId)).toEqual(['gold-pool']);
  });
});
