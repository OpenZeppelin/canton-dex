import { TokenStandardService } from '@canton-network/core-token-standard-service';
import { decimalToUnits, unitsToDecimal, type Balance } from '@canton-dex/shared';
import type { CallerSdk } from './ledger.js';

/**
 * Totals the holdings the party owns at the ledger end, per instrument of any CIP-0112 registry.
 * A holding whose lock has expired counts as available.
 */
export async function holdingTotals(sdk: CallerSdk, party: string): Promise<Balance[]> {
  const holdings = await sdk.token.v2.utxos.list({ partyId: party, includeLocked: true });
  const totals = new Map<string, { admin: string; instrumentId: string; available: bigint; locked: bigint }>();
  for (const holding of holdings) {
    const { account, instrumentId, amount } = holding.interfaceViewValue;
    if (account.owner !== party) continue;
    const key = JSON.stringify([instrumentId.admin, instrumentId.id]);
    const total = totals.get(key) ?? {
      admin: instrumentId.admin,
      instrumentId: instrumentId.id,
      available: 0n,
      locked: 0n,
    };
    total[TokenStandardService.isHoldingLocked(holding) ? 'locked' : 'available'] += decimalToUnits(amount);
    totals.set(key, total);
  }
  return [...totals.values()].map((total) => ({
    ...total,
    available: unitsToDecimal(total.available),
    locked: unitsToDecimal(total.locked),
  }));
}
