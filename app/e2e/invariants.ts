/** What a seeded pool must hold on the ledger after its scenarios, read as the venue's DVV. */
import type { PoolSummary } from '@canton-dex/client';
import { decimalToUnits } from '@canton-dex/shared';
import { expect } from 'vitest';
import { listHoldingContracts } from '../backend/src/canton/holdings.js';
import { loadPackages } from '../backend/src/venue/packages.js';
import { listVenueContracts, operatorLedger } from '../backend/src/venue/pools.js';
import { toLpSymbol, toPoolAccountId } from '../demo/pool-catalog.js';
import { toUnits } from './stack.js';

/**
 * Expects the pool's reserves to be the holdings of its account and its LP holdings to add up to the supply less the
 * pool's locked supply, which nobody holds. The DVV signs every holding of its registry, so it reads them all.
 */
export async function expectPoolHoldsItsState({
  poolId,
  lpSymbol,
  lpAdmin: dvv,
  baseSymbol,
  quoteSymbol,
}: PoolSummary) {
  const templates = await loadPackages();
  const contracts = await listVenueContracts(dvv, [templates.pool, templates.state]);
  const pool = contracts.find(({ contractId }) => contractId === poolId);
  const state = contracts.find(
    ({ templateId, value }) => templateId === templates.state.id && value.poolCid === poolId,
  );
  if (!pool || !state) throw new Error(`The pool ${poolId} has no active state`);
  const holdings = await listHoldingContracts(operatorLedger.api, dvv);
  const poolAccountId = toPoolAccountId(lpSymbol.slice(toLpSymbol('').length));
  const sumHoldingUnits = (accountId: string | undefined, instrumentId: string) =>
    holdings
      .filter(({ view }) => view.instrumentId.id === instrumentId && (!accountId || view.account.id === accountId))
      .reduce((total, { view }) => total + decimalToUnits(view.amount), 0n);
  expect({
    baseReserve: sumHoldingUnits(poolAccountId, baseSymbol),
    quoteReserve: sumHoldingUnits(poolAccountId, quoteSymbol),
    lpHeld: sumHoldingUnits(undefined, lpSymbol),
  }).toEqual({
    baseReserve: toUnits(state.value.baseReserve),
    quoteReserve: toUnits(state.value.quoteReserve),
    lpHeld: toUnits(state.value.lpTokenSupply) - toUnits(pool.value.lockedSupply),
  });
}
