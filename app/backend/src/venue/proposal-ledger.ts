import type { PoolInstrument, PoolProposalOptions, PoolProposalTerms } from '@canton-dex/shared';
import { ledgerTimeToleranceMs, requireObject, requireText, type JsonObject } from '../canton/helpers.js';
import { listActiveContracts, type Contract, type Ledger, type Template } from '../canton/ledger.js';
import { reserveInstruments } from '../platform/config.js';
import { AccessDenied, HttpError } from '../platform/errors.js';
import {
  minDeadlineMs,
  parseMaximumTtlMs,
  parsePoolInstrument,
  toLpSymbol,
  toPoolAccountId,
  toPoolPairKey,
} from './helpers.js';
import { loadPackages, loadRegistryPackages } from './packages.js';
import { getFactoryCids, operatorLedger, parseTokenDecimals } from './pools.js';

/** How long the DVV can accept a proposal, unless the registry's maximum TTL is shorter. */
export const reviewWindowMs = 24 * 60 * 60_000;

export interface DvvSnapshot {
  ledger: Ledger;
  offset: number;
}

export function getProposalFactories(settings: JsonObject) {
  return getFactoryCids(settings, ['base', 'quote', 'lp'], ['allocationFactory', 'settlementFactory']);
}

function getProposalTokens(pools: readonly Contract[], proposals: readonly Contract[], dvv: string) {
  const tokens = new Map(reserveInstruments);
  for (const { value } of pools) {
    tokens.delete(parsePoolInstrument(value.lpToken).id);
    for (const token of [value.baseToken, value.quoteToken]) {
      const { admin, id } = parsePoolInstrument(token);
      const decimals = tokens.get(id);
      if (admin === dvv && decimals !== undefined && decimals !== parseTokenDecimals(token)) tokens.delete(id);
    }
  }
  for (const { value } of proposals) tokens.delete(toLpSymbol(requireText(requireObject(value.settings).poolId)));
  return Array.from(tokens, ([id, decimals]) => ({ admin: dvv, id, decimals }));
}

export async function loadDelegatedContracts(
  operator: string,
  dvv: string,
  templates: readonly Template[] = [],
  snapshot?: DvvSnapshot,
) {
  const { delegation } = await loadPackages();
  const requested = [delegation, ...templates];
  const contracts = snapshot
    ? await listActiveContracts(snapshot.ledger.api, dvv, requested, snapshot.offset)
    : await operatorLedger.listContracts(dvv, requested);
  const getVenueContracts = (template: Template) =>
    contracts.filter((c) => c.templateId === template.id && c.value.dvv === dvv);
  const [authority, otherAuthority] = getVenueContracts(delegation);
  if (!authority || otherAuthority || authority.value.venueOperator !== operator) throw new AccessDenied();
  return { contracts, getVenueContracts };
}

/** One snapshot covers even paused pools, other operators' pools and proposals created outside the app. */
export async function loadProposalVenue(operator: string, dvv: string, snapshot?: DvvSnapshot) {
  const [templates, registry] = await Promise.all([loadPackages(), loadRegistryPackages()]);
  const { factory, pool, proposal } = templates;
  const { contracts, getVenueContracts } = await loadDelegatedContracts(
    operator,
    dvv,
    [factory, pool, proposal, registry.rules],
    snapshot,
  );
  const [current, other] = getVenueContracts(factory);
  if (!current || other || current.value.venueOperator !== operator)
    throw new HttpError(409, 'Expected one active pool factory for this operator');
  const [rules, duplicate] = contracts.filter(
    (c) => c.templateId === registry.rules.id && requireObject(c.value.config).admin === dvv,
  );
  if (!rules || duplicate) throw new HttpError(409, 'Expected one active DVV registry');
  const ttlMs = parseMaximumTtlMs(rules.value);
  const windowMs = Math.min(reviewWindowMs, ttlMs - ledgerTimeToleranceMs);
  if (windowMs <= minDeadlineMs) throw new HttpError(409, 'The registry leaves no time for review');
  const deadline = Date.now() + windowMs;
  const pools = getVenueContracts(pool);
  const proposals = contracts.filter(
    (c) => c.templateId === proposal.id && requireObject(c.value.settings).dvv === dvv,
  );
  const currentProposals = proposals.filter(
    ({ value }) => value.factoryCid === current.contractId && value.venueOperator === operator,
  );
  const venue = { operator, dvv, registryCid: rules.contractId };
  const options: PoolProposalOptions = {
    ...venue,
    factoryCid: current.contractId,
    settlementDeadline: new Date(deadline).toISOString(),
    reviewUntilMs: deadline - minDeadlineMs,
    tokens: getProposalTokens(pools, currentProposals, dvv),
  };
  return { options, pools, proposals, currentProposals };
}

export function verifyPoolAvailable(
  { options, pools, currentProposals }: Awaited<ReturnType<typeof loadProposalVenue>>,
  requestId: string,
  terms: Pick<PoolProposalTerms, 'base' | 'quote'>,
  proposalCid?: string,
) {
  const pair = toPoolPairKey(terms.base, terms.quote);
  const lpId = toLpSymbol(requestId);
  if (reserveInstruments.has(lpId)) throw new HttpError(409, 'The LP instrument is a listed reserve');
  const accountId = toPoolAccountId(requestId);
  const isNewLp = ({ admin, id }: PoolInstrument) => admin === options.dvv && id === lpId;
  const hasReserveConflict = (value: JsonObject) => {
    // A manual proposal can use an empty instrument ID. Compare both legs even when it cannot be displayed.
    const base = parsePoolInstrument(value.baseToken, true);
    const quote = parsePoolInstrument(value.quoteToken, true);
    return isNewLp(base) || isNewLp(quote) || toPoolPairKey(base, quote) === pair;
  };
  for (const { value } of pools) {
    if (
      requireObject(value.account).id === accountId ||
      isNewLp(parsePoolInstrument(value.lpToken)) ||
      hasReserveConflict(value)
    )
      throw new HttpError(409, 'An active pool already uses this ID, LP instrument or pair');
  }
  for (const { contractId, value } of currentProposals) {
    if (contractId === proposalCid) continue;
    const settings = requireObject(value.settings);
    if (settings.poolId === requestId || hasReserveConflict(settings))
      throw new HttpError(409, 'An active proposal already uses this ID, LP instrument or pair');
  }
}
