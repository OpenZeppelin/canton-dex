import { TokenStandardService } from '@canton-network/core-token-standard-service';
import { EventFilterBySetup } from '@canton-network/core-ledger-client-types';
import { HOLDING_INTERFACE_ID_V2, HoldingV2 } from '@canton-network/core-token-standard-v2';
import { decimalToUnits, unitsToDecimal, type Balance } from '@canton-dex/shared';
import { listActiveEvents, type LedgerApi, type CallerSdk } from './ledger.js';

type SdkHolding = Awaited<ReturnType<CallerSdk['token']['v2']['utxos']['list']>>[number];

/**
 * The token standard's view of a holding, when its contract was created (a relative lock counts from then)
 * and who signed it.
 */
export interface HoldingRecord {
  readonly view: SdkHolding['interfaceViewValue'];
  readonly createdAt: string;
  readonly signatories: readonly string[];
}

/** Lists holdings visible to this authorized reader, preserving contract IDs for allocation. */
export async function listHoldingContracts(api: LedgerApi, reader: string, signedBy?: string) {
  const eventFormat = EventFilterBySetup({ partyId: reader, interfaceIds: [HOLDING_INTERFACE_ID_V2], verbose: true });
  const events = await listActiveEvents(api, await api.loadLedgerEnd(), eventFormat);
  return events.flatMap(({ contractId, createdAt, interfaceViews, signatories }) => {
    if (signedBy && !signatories.includes(signedBy)) return [];
    const [view] = interfaceViews ?? [];
    if (!view?.viewValue || view.viewStatus.code !== 0) return [];
    const holding = HoldingV2.HoldingView.decoder.run(view.viewValue);
    return holding.ok ? [{ contractId, createdAt, view: holding.result }] : [];
  });
}

/**
 * Totals the owner's holdings among these, per instrument. A holding whose lock has expired counts as
 * available. A registry admin signs every holding it issues, so a holding whose view names an admin who
 * did not sign it was created by someone else and is left out.
 */
export function sumHoldings(holdings: readonly HoldingRecord[], owner: string): Balance[] {
  const totals = new Map<string, { admin: string; instrumentId: string; available: bigint; locked: bigint }>();
  for (const { view, createdAt, signatories } of holdings) {
    const { account, instrumentId, amount, lock } = view;
    if (account.owner !== owner || !signatories.includes(instrumentId.admin)) continue;
    const key = JSON.stringify([instrumentId.admin, instrumentId.id]);
    const total = totals.get(key) ?? {
      admin: instrumentId.admin,
      instrumentId: instrumentId.id,
      available: 0n,
      locked: 0n,
    };
    total[TokenStandardService.checkLock(lock, createdAt) ? 'locked' : 'available'] += decimalToUnits(amount);
    totals.set(key, total);
  }
  return [...totals.values()].map((total) => ({
    ...total,
    available: unitsToDecimal(total.available),
    locked: unitsToDecimal(total.locked),
  }));
}

/** Totals the holdings the party owns at the ledger end, per instrument of any CIP-0112 registry, read as that party. */
export async function loadHoldingTotals(sdk: CallerSdk, party: string): Promise<Balance[]> {
  const holdings = await sdk.token.v2.utxos.list({ partyId: party, includeLocked: true });
  return sumHoldings(
    holdings.map(({ interfaceViewValue, activeContract }) => ({
      view: interfaceViewValue,
      createdAt: activeContract.createdEvent.createdAt,
      signatories: activeContract.createdEvent.signatories,
    })),
    party,
  );
}
