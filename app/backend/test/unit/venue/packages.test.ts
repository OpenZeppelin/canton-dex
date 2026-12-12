import { expect, it, vi } from 'vitest';
import * as dar from '../../../src/canton/dar.js';
import { loadSwapAllocationInterface } from '../../../src/swaps/swap-ledger.js';
import { loadPackages } from '../../../src/venue/packages.js';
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
