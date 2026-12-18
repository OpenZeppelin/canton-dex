import { expect, it, vi } from 'vitest';
import * as dar from '../../../src/canton/dar.js';
import { loadSwapAllocationInterface } from '../../../src/swaps/swap-ledger.js';
import { loadPackages, loadRegistryPackages } from '../../../src/venue/packages.js';
import { venueTemplates } from '../../venue-fixture.js';

it('loads venue templates even when the swaps allocation interface is missing', async () => {
  const dex = { main_package_id: 'dex', packages: { dex: { name: 'dex' } } };
  using manifest = vi.spyOn(dar, 'loadDarManifest');
  manifest.mockResolvedValue(dex);

  await expect(loadPackages()).resolves.toMatchObject({ pool: venueTemplates.pool, access: venueTemplates.access });
  await expect(loadSwapAllocationInterface()).rejects.toThrow('Expected one splice-api-token-allocation-v2 package');

  manifest.mockResolvedValue({
    ...dex,
    packages: { ...dex.packages, 'allocation-pkg': { name: 'splice-api-token-allocation-v2' } },
  });
  await expect(loadSwapAllocationInterface()).resolves.toEqual(venueTemplates.allocation);
});

it('pins TokenRules to the deployed registry DAR and ignores dependencies of other DARs', async () => {
  const token = { name: 'openzeppelin-token-cip112-v1' };
  const dex = { main_package_id: 'dex', packages: { dex: { name: 'dex' }, dependency: token } };
  const registry = { main_package_id: 'registry', packages: { registry: token } };
  using manifests = vi.spyOn(dar, 'listDarManifests');
  manifests.mockResolvedValue([dex]);
  await expect(loadRegistryPackages()).rejects.toMatchObject({ status: 503 });
  manifests.mockResolvedValue([registry, { main_package_id: 'other', packages: { other: token } }]);
  await expect(loadRegistryPackages()).rejects.toMatchObject({ status: 503 });
  manifests.mockResolvedValue([dex, registry]);
  expect((await loadRegistryPackages()).rules).toEqual({
    id: 'registry:OpenZeppelin.Token.Cip112.V1.Registry:TokenRules',
    query: '#openzeppelin-token-cip112-v1:OpenZeppelin.Token.Cip112.V1.Registry:TokenRules',
  });
});
