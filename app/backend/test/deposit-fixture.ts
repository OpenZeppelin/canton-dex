import { toDepositSettlementId, toDepositTerms, type DepositPreparation, type DepositQuote } from '@canton-dex/shared';
import type { StoredRequestPreparation } from '../src/platform/database.js';
import { vi } from 'vitest';
import * as holdings from '../src/canton/holdings.js';
import * as packages from '../src/venue/packages.js';
import * as venue from '../src/venue/pools.js';
import { createContract } from './ledger-fixture.js';
import { venueTemplates } from './venue-fixture.js';

export const depositPoolId = 'operator-pool';
export const stateCid = 'state-1';
export const reserves = { baseReserve: '100', quoteReserve: '300', lpTokenSupply: '150' };
/** The pool state a settlement dry run reads from the venue `mockDepositVenue` mocks. */
export const settlementPool = { ...reserves, lockedSupply: '10', baseDecimals: 6, quoteDecimals: 6 };
function createDepositQuote(poolId: string): DepositQuote {
  const baseAmount = '2';
  return {
    input: { poolId, side: 'base', amount: baseAmount, slippageBps: 50 },
    stateCid: 'quoted-state',
    baseAmount,
    quoteAmount: '6',
    expectedLpAmount: '3',
    baseDecimals: 6,
    quoteDecimals: 6,
    minLpOut: '2.985',
    minRatio: '2.985',
    maxRatio: '3.015',
    settlementDeadline: '2026-12-04T11:30:00.000Z',
  };
}
export const depositTerms = toDepositTerms('deposit-1', createDepositQuote(depositPoolId));
export const allocations = { baseAllocation: 'base', quoteAllocation: 'quote', lpAllocation: 'lp' };

/** The trader's command on their grant, as every request kind stores it. */
export function createRequestCommand(grantContractId: string) {
  return {
    partyId: 'trader',
    grantTemplateId: venueTemplates.access.id,
    grantContractId,
    configCid: 'quoted-config',
    disclosedContracts: [],
    synchronizerId: 'sync',
  };
}

export function createStoredDepositPreparation(
  requestId: string,
  poolId: string,
  grantContractId = 'grant',
): StoredRequestPreparation<DepositPreparation, 'deposit'> {
  const quote = createDepositQuote(poolId);
  return {
    beginOffset: 4,
    settlementId: toDepositSettlementId(toDepositTerms(requestId, quote)),
    preparation: {
      outcome: 'prepared',
      wallet: 'cip103',
      requestId,
      quote,
      command: createRequestCommand(grantContractId),
      instruments: { base: { admin: 'issuer', id: 'A' }, quote: { admin: 'issuer', id: 'B' } },
    },
  };
}

export function mockDepositReader() {
  vi.spyOn(packages, 'loadPackages').mockResolvedValue(venueTemplates);
  vi.spyOn(venue, 'loadVenueDvv').mockResolvedValue('dvv');
  vi.spyOn(venue, 'loadSubmittingVenueDvv').mockResolvedValue('dvv');
  vi.spyOn(venue.operatorLedger, 'loadPrimaryParty').mockResolvedValue('operator');
}

export const createDepositHolding = (
  contractId: string,
  id: string,
  amount: string,
  owner = 'trader',
  lock: holdings.HoldingRecord['view']['lock'] = null,
) => ({
  contractId,
  createdAt: '2026-01-01T00:00:00Z',
  signatories: ['issuer', owner],
  view: {
    account: { owner, provider: null, id: '' },
    instrumentId: { admin: 'issuer', id },
    amount,
    lock,
    meta: { values: {} },
  },
});

/** The two deposit instruments share a registry, so only one factory needs disclosing. */
export function mockDepositVenue(trader = 'trader', states = [stateCid]) {
  mockDepositReader();
  const listHoldings = vi
    .spyOn(holdings, 'listHoldingContracts')
    .mockResolvedValue(['A', 'B'].map((id) => createDepositHolding(id, id, '10', trader)));
  const parties = { dvv: 'dvv', venueOperator: 'operator' };
  const payload = { ...parties, poolCid: depositPoolId };
  const factory = { allocationFactory: 'rules', settlementFactory: 'settlement-rules' };
  const token = (id: string) => ({ instrument: { admin: 'issuer', id }, decimals: '6' });
  const pair = {
    baseToken: token('A'),
    quoteToken: token('B'),
    lpToken: { instrument: { admin: 'dvv', id: `lp:${depositPoolId}` }, decimals: '10' },
  };
  const factories = { base: factory, quote: factory, lp: factory };
  const config = createContract(venueTemplates.config.id, 'config', { ...payload, factories, feeBps: '30.0' });
  vi.spyOn(venue.operatorLedger, 'listContracts').mockResolvedValue([
    createContract(venueTemplates.delegation.id, 'delegation', parties),
    createContract(venueTemplates.pool.id, depositPoolId, { ...parties, ...pair, lockedSupply: '10' }),
    createContract(venueTemplates.access.id, 'access', { ...payload, trader }),
    config,
    ...states.map((id) =>
      createContract(venueTemplates.state.id, id, {
        ...payload,
        ...reserves,
        baseHoldingCid: 'reserve-base',
        quoteHoldingCid: 'reserve-quote',
      }),
    ),
  ]);
  const rules = createContract('registry:Rules:Rules', 'rules', {});
  const lookup = vi.spyOn(venue.operatorLedger.api, 'post').mockResolvedValue({ created: { createdEvent: rules } });
  return { listHoldings, lookup, config };
}
