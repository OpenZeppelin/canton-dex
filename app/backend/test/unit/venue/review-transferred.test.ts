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
  access: { id: 'dex:Pool:PoolAccess', query: '#dex:Pool:PoolAccess' },
};
const createActAs = (party: string) => ({ kind: { CanActAs: { value: { party } } } });
const createReadAs = (party: string) => ({ kind: { CanReadAs: { value: { party } } } });

afterEach(() => vi.restoreAllMocks());

it('requires a transfer of an approved pool in the same DVV snapshot before reopening a review', async () => {
  vi.spyOn(packageManifest, 'loadPackages').mockResolvedValue(templates);
  const successor = 'successor';
  const createContract = (templateId: string, contractId: string, value: Record<string, unknown>) => ({
    templateId,
    contractId,
    value: { dvv: DVV, ...value },
    createdEventBlob: 'blob',
    createdAt: '2026-01-01T00:00:00Z',
  });
  const createDelegation = (operator: string) =>
    createContract(templates.delegation.id, 'delegation-' + operator, { venueOperator: operator });
  const createConfig = (operator: string, id: string) =>
    createContract(templates.config.id, id, { venueOperator: operator, poolCid: 'pool-a' });
  const pool = createContract(templates.pool.id, 'pool-a', {});
  const query = () => catalogue.isReviewTransferred(OPERATOR, successor, ['pool-a', 'pool-b']);
  const rights = vi
    .spyOn(ledgerApi, 'listServiceUserRights')
    .mockResolvedValue([createActAs(successor), createReadAs(DVV)]);
  const listContracts = vi.spyOn(catalogue.operatorLedger, 'listContracts');
  const original = [createDelegation(OPERATOR), createConfig(OPERATOR, 'old-config')];
  const transferred = [createDelegation(successor), createConfig(successor, 'new-config')];
  for (const [snapshot, expected] of [
    [[pool, ...original], false],
    [[pool, ...original, ...transferred], false],
    [[pool, ...transferred, createConfig(successor, 'other-config')], false],
    [[pool, ...transferred, createDelegation('third'), createConfig('third', 'third-config')], false],
    [[pool, ...transferred, createDelegation(successor)], false],
    [[pool, createDelegation(successor)], false],
    [[pool, ...transferred], true],
  ] as const) {
    listContracts.mockResolvedValueOnce([...snapshot]);
    await expect(query()).resolves.toBe(expected);
  }
  rights.mockResolvedValue([]);
  await expect(query()).resolves.toBe(false);
  expect(listContracts).toHaveBeenCalledTimes(7);
});
