import { cachedLoad, namedPackage, readDarManifest } from '../canton/dar.js';
import { faucetDarPath } from '../platform/config.js';

/** Uses the faucet DAR's package IDs to build the faucet and registry template IDs. Null without a faucet DAR. */
async function loadFaucetPackages() {
  if (!faucetDarPath) return null;
  const manifest = await readDarManifest(faucetDarPath);
  const faucet = namedPackage(manifest, 'canton-dex-test-faucet');
  const registry = namedPackage(manifest, 'openzeppelin-token-cip112-v1');
  return {
    faucet: faucet.template('TestTokenFaucet:TestTokenFaucet'),
    grant: faucet.template('TestTokenFaucet:TestTokenGrant'),
    receipt: faucet.template('TestTokenFaucet:TestTokenReceipt'),
    rules: registry.template('OpenZeppelin.Token.Cip112.V1.Registry:TokenRules'),
    holding: registry.template('OpenZeppelin.Token.Cip112.V1.Holding:TokenHolding'),
  };
}

/** The templates used to read the faucet, issue grants, disclose its registry and read the registry's holdings. */
export type FaucetPackages = NonNullable<Awaited<ReturnType<typeof loadFaucetPackages>>>;

/** Returns the cached faucet templates, or null when no faucet DAR is configured. A failed lookup is tried again. */
export const faucetPackages = cachedLoad(loadFaucetPackages);
