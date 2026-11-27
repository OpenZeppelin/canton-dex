import { decimalToUnits, unitsToDecimal, type Balance } from '@canton-dex/shared';
import { requireObject, requireText, type LedgerApi } from './ledger.js';

const HOLDING_INTERFACE = '#splice-api-token-holding-v2:Splice.Api.Token.HoldingV2:Holding';

/** Totals the holdings the party owns at the ledger end, per instrument of any CIP-0112 registry. */
export async function holdingTotals(api: LedgerApi, party: string): Promise<Balance[]> {
  // Read through the typed provider: the backend's SDK instance belongs to the operator service, not to this caller.
  const { offset = 0 } = await api.get('/v2/state/ledger-end', { query: {} });
  const holdings = await api.post('/v2/state/active-contracts', {
    query: {},
    body: {
      activeAtOffset: offset,
      eventFormat: {
        filtersByParty: {
          [party]: {
            cumulative: [
              {
                identifierFilter: {
                  InterfaceFilter: { value: { interfaceId: HOLDING_INTERFACE, includeInterfaceView: true } },
                },
              },
            ],
          },
        },
      },
    },
  });
  const totals = new Map<string, { admin: string; instrumentId: string; available: bigint; locked: bigint }>();
  for (const { contractEntry } of holdings) {
    if (!contractEntry || !('JsActiveContract' in contractEntry)) continue;
    const view = requireObject(contractEntry.JsActiveContract.createdEvent.interfaceViews?.[0]?.viewValue);
    if (requireObject(view.account).owner !== party) continue;
    const instrument = requireObject(view.instrumentId);
    const admin = requireText(instrument.admin);
    const instrumentId = requireText(instrument.id);
    const key = JSON.stringify([admin, instrumentId]);
    const total = totals.get(key) ?? { admin, instrumentId, available: 0n, locked: 0n };
    total[view.lock ? 'locked' : 'available'] += decimalToUnits(requireText(view.amount));
    totals.set(key, total);
  }
  return [...totals.values()].map((total) => ({
    ...total,
    available: unitsToDecimal(total.available),
    locked: unitsToDecimal(total.locked),
  }));
}
