import { expect, it } from 'vitest';

it('imports the built package through its public entry point', async () => {
  await expect(import('@canton-dex/client')).resolves.toBeDefined();
});
