import { afterEach, expect, it, vi } from 'vitest';
import * as ledgerApi from '../../../src/canton/ledger.js';
import * as packageManifest from '../../../src/venue/packages.js';
import * as catalogue from '../../../src/venue/pools.js';

const OPERATOR = 'operator::1220';
const DVV = 'dvv::1220';
const templates = {
  dexId: 'dex',
  delegation: { id: 'dex:VenueDelegation:VenueDelegation', query: '#dex:VenueDelegation:VenueDelegation' },
  pool: { id: 'dex:Pool:Pool', query: '#dex:Pool:Pool' },
  config: { id: 'dex:Pool:PoolConfig', query: '#dex:Pool:PoolConfig' },
  state: { id: 'dex:Pool:PoolState', query: '#dex:Pool:PoolState' },
  access: { id: 'dex:Pool:PoolAccess', query: '#dex:Pool:PoolAccess' },
};
const actAs = (party: string) => ({ kind: { CanActAs: { value: { party } } } });
const readAs = (party: string) => ({ kind: { CanReadAs: { value: { party } } } });

afterEach(() => vi.restoreAllMocks());

it('requires a transfer of an approved pool in the same DVV snapshot before reopening a review', async () => {
  vi.spyOn(packageManifest, 'packages').mockResolvedValue(templates);
  const successor = 'successor';
  const contract = (templateId: string, contractId: string, value: Record<string, unknown>) => ({
    templateId,
    contractId,
    value: { dvv: DVV, ...value },
    createdEventBlob: 'blob',
  });
  const delegation = (operator: string) =>
    contract(templates.delegation.id, 'delegation-' + operator, { venueOperator: operator });
  const config = (operator: string, id: string) =>
    contract(templates.config.id, id, { venueOperator: operator, poolCid: 'pool-a' });
  const pool = contract(templates.pool.id, 'pool-a', {});
  const query = () => catalogue.reviewTransferred(OPERATOR, successor, ['pool-a', 'pool-b']);
  const rights = vi.spyOn(ledgerApi, 'serviceUserRights').mockResolvedValue([actAs(successor), readAs(DVV)]);
  const contracts = vi.spyOn(catalogue.operatorLedger, 'contracts');
  const original = [delegation(OPERATOR), config(OPERATOR, 'old-config')];
  const transferred = [delegation(successor), config(successor, 'new-config')];
  for (const [snapshot, expected] of [
    [[pool, ...original], false],
    [[pool, ...original, ...transferred], false],
    [[pool, ...transferred, config(successor, 'other-config')], false],
    [[pool, ...transferred, delegation('third'), config('third', 'third-config')], false],
    [[pool, ...transferred, delegation(successor)], false],
    [[pool, delegation(successor)], false],
    [[pool, ...transferred], true],
  ] as const) {
    contracts.mockResolvedValueOnce([...snapshot]);
    await expect(query()).resolves.toBe(expected);
  }
  rights.mockResolvedValue([]);
  await expect(query()).resolves.toBe(false);
  expect(contracts).toHaveBeenCalledTimes(7);
});
