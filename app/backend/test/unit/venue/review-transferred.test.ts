import { afterEach, expect, it, vi } from 'vitest';
import * as ledgerApi from '../../../src/canton/ledger.js';
import type { Contract } from '../../../src/canton/ledger.js';
import * as packageManifest from '../../../src/venue/packages.js';
import * as catalogue from '../../../src/venue/pools.js';
import { createActAs, createContract, createReadAs } from '../../ledger-fixture.js';
import { venueTemplates } from '../../venue-fixture.js';

const OPERATOR = 'operator::1220';
const DVV = 'dvv::1220';

afterEach(() => vi.restoreAllMocks());

const successor = 'successor';
const createDelegation = (operator: string) =>
  createContract(venueTemplates.delegation.id, 'delegation-' + operator, { dvv: DVV, venueOperator: operator });
const createConfig = (operator: string, id: string) =>
  createContract(venueTemplates.config.id, id, { dvv: DVV, venueOperator: operator, poolCid: 'pool-a' });
const pool = createContract(venueTemplates.pool.id, 'pool-a', { dvv: DVV });
const original = [createDelegation(OPERATOR), createConfig(OPERATOR, 'old-config')];
const transferred = [createDelegation(successor), createConfig(successor, 'new-config')];
const query = () => catalogue.isReviewTransferred(OPERATOR, successor, ['pool-a', 'pool-b']);

/** Lets the successor read the DVV's contracts, which are `snapshot`. */
function mockSnapshot(snapshot: Contract[]) {
  vi.spyOn(packageManifest, 'loadPackages').mockResolvedValue(venueTemplates);
  const rights = vi
    .spyOn(ledgerApi, 'listServiceUserRights')
    .mockResolvedValue([createActAs(successor), createReadAs(DVV)]);
  const listContracts = vi.spyOn(catalogue.operatorLedger, 'listContracts').mockResolvedValueOnce(snapshot);
  return { rights, listContracts };
}

it('counts an approved pool as transferred when only the successor holds it', async () => {
  mockSnapshot([pool, ...transferred]);
  await expect(query()).resolves.toBe(true);
});

it.each([
  ['the first operator still holds the pool', [pool, ...original]],
  ['both operators hold the pool', [pool, ...original, ...transferred]],
  ['the successor has two configurations', [pool, ...transferred, createConfig(successor, 'other-config')]],
  [
    'a third operator holds the pool too',
    [pool, ...transferred, createDelegation('third'), createConfig('third', 'third-config')],
  ],
  ['the successor has two delegations', [pool, ...transferred, createDelegation(successor)]],
  ['the successor has no configuration', [pool, createDelegation(successor)]],
])('does not count a pool as transferred when %s', async (_case, snapshot) => {
  mockSnapshot(snapshot);
  await expect(query()).resolves.toBe(false);
});

it('reads no contracts when the successor has no rights', async () => {
  const { rights, listContracts } = mockSnapshot([pool, ...transferred]);
  rights.mockResolvedValue([]);
  await expect(query()).resolves.toBe(false);
  expect(listContracts).not.toHaveBeenCalled();
});
