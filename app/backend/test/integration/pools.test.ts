import { describe, expect, it, vi } from 'vitest';
import * as packageManifest from '../../src/venue/packages.js';
import * as catalogue from '../../src/venue/pools.js';
import { findOrCreateAccount } from '../../src/iam/store.js';
import { actAs, hasDatabase, ledgerReader, readAs, templates, useOnboardingApp } from './harness.js';

describe.skipIf(!hasDatabase)('operator pools', () => {
  const t = useOnboardingApp();
  const { issuer } = t;

  it('lists delegated pools only for operators', async () => {
    const trader = await t.request('trader', 'GET', '/v1/pools');
    expect(trader.statusCode).toBe(200);
    expect(trader.json()).toEqual([]);
    expect(t.operatorPools).not.toHaveBeenCalled();

    const pools = [{ poolId: 'pool', name: 'BASE/QUOTE' }];
    t.operatorPools.mockResolvedValueOnce(pools);
    const operator = await t.request('operator', 'GET', '/v1/pools');
    expect(operator.statusCode).toBe(200);
    expect(operator.json()).toEqual(pools);
  });

  it.each([
    ['active', [{ poolId: 'pool', name: 'BASE/QUOTE' }]],
    ['active without pools', []],
    ['revoked', null],
    ['handed over', null],
  ] as const)('scopes eligible pools to the venue while delegation is %s', async (state, expected) => {
    const account = await findOrCreateAccount(t.db, issuer, 'operator', 'Operator');
    const ledger = catalogue.operatorLedger;
    const reader = await ledgerReader();
    vi.spyOn(ledger, 'sdk').mockResolvedValue(await reader.sdk());
    const rights = vi
      .spyOn(reader.provider, 'request')
      .mockResolvedValue({ rights: [actAs('operator'), readAs('operator'), readAs('dvv')] });
    const { delegation, pool, config } = templates;
    vi.spyOn(packageManifest, 'packages').mockResolvedValue(templates);
    vi.spyOn(ledger, 'primaryParty').mockResolvedValue('operator');
    const contract = (contractId: string, templateId: string, value: Record<string, unknown>) => ({
      contractId,
      templateId,
      value,
      createdEventBlob: 'blob',
    });
    const venue = { dvv: 'dvv', venueOperator: 'operator' };
    const contracts = vi.spyOn(ledger, 'contracts').mockResolvedValue([
      contract('other-delegation', delegation.id, { ...venue, dvv: 'other-dvv' }),
      ...(state === 'revoked'
        ? []
        : [
            contract('delegation', delegation.id, {
              ...venue,
              venueOperator: state === 'handed over' ? 'successor' : 'operator',
            }),
          ]),
      contract('pool', pool.id, {
        dvv: 'dvv',
        baseToken: { instrument: { id: 'BASE' } },
        quoteToken: { instrument: { id: 'QUOTE' } },
      }),
      ...(state === 'active without pools' ? [] : [contract('config', config.id, { ...venue, poolCid: 'pool' })]),
    ]);
    const list = () => catalogue.operatorPools(t.db, { account, accessToken: 'verified-test-token' });
    expect(await list()).toEqual(expected);
    expect(contracts).toHaveBeenCalledExactlyOnceWith('dvv', [delegation, pool, config]);
    if (state === 'active') {
      for (const readers of [['operator'], ['dvv', 'other-dvv']]) {
        rights.mockResolvedValueOnce({ rights: [actAs('operator'), ...readers.map(readAs)] });
        await expect(list()).rejects.toMatchObject({ status: 503 });
      }
      expect(contracts).toHaveBeenCalledTimes(1);
    }
  });
});
