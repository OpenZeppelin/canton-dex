import { FAUCET_GRANT_MODULE, FAUCET_GRANT_TEMPLATE } from '@canton-dex/shared';
import { requireNamedPackage, loadDarManifest } from '../canton/dar.js';
import { faucetDarPath } from '../platform/config.js';
import { createCachedLoader } from '../canton/helpers.js';
import { TOKEN_REGISTRY_PACKAGE, TOKEN_RULES_TEMPLATE } from '../venue/packages.js';

/** Uses the faucet DAR's package IDs to build the faucet and registry template IDs. Null without a faucet DAR. */
async function loadFaucetPackagesUncached() {
  if (!faucetDarPath) return null;
  const manifest = await loadDarManifest(faucetDarPath);
  const faucet = requireNamedPackage(manifest, 'canton-dex-test-faucet');
  const registry = requireNamedPackage(manifest, TOKEN_REGISTRY_PACKAGE);
  return {
    faucet: faucet.getTemplate('TestTokenFaucet:TestTokenFaucet'),
    grant: faucet.getTemplate(`${FAUCET_GRANT_MODULE}:${FAUCET_GRANT_TEMPLATE}`),
    receipt: faucet.getTemplate('TestTokenFaucet:TestTokenReceipt'),
    rules: registry.getTemplate(TOKEN_RULES_TEMPLATE),
    holding: registry.getTemplate('OpenZeppelin.Token.Cip112.V1.Holding:TokenHolding'),
  };
}

/** The templates used to read the faucet, issue grants, disclose its registry and read the registry's holdings. */
export type FaucetPackages = NonNullable<Awaited<ReturnType<typeof loadFaucetPackagesUncached>>>;

/** Returns the cached faucet templates, or null when no faucet DAR is configured. A failed lookup is tried again. */
export const loadFaucetPackages = createCachedLoader(loadFaucetPackagesUncached);
