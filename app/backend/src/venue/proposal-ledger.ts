import type { PoolInstrument, PoolProposalOptions, PoolProposalTerms } from '@canton-dex/shared';
import { ledgerTimeToleranceMs, requireObject, requireText, type JsonObject } from '../canton/helpers.js';
import type { Contract, Template } from '../canton/ledger.js';
import { loadFaucetPackages } from '../faucet/packages.js';
import { AccessDenied, HttpError } from '../platform/errors.js';
import {
  minDeadlineMs,
  parseMaximumTtlMs,
  parsePoolInstrument,
  toLpSymbol,
  toPoolAccountId,
  toPoolPairKey,
} from './helpers.js';
import { loadPackages } from './packages.js';
import { getFactoryCids, operatorLedger, parseTokenDecimals } from './pools.js';

const reviewWindowMs = 15 * 60_000;

function getProposalTokens(
  pools: readonly Contract[],
  configs: readonly Contract[],
  proposals: readonly JsonObject[],
  { operator, dvv, registryCid }: Pick<PoolProposalOptions, 'operator' | 'dvv' | 'registryCid'>,
) {
  const byPool = Map.groupBy(configs, (c) => requireText(c.value.poolCid));
  const lpIds = new Set(pools.map(({ value }) => parsePoolInstrument(value.lpToken).id));
  for (const settings of proposals) lpIds.add(toLpSymbol(requireText(settings.poolId)));
  const tokens = new Map<string, PoolProposalOptions['tokens'][number]>();
  const eligible = new Set<string>();
  for (const { contractId, value } of pools) {
    const [config, duplicate] = byPool.get(contractId) ?? [];
    if (duplicate) throw new HttpError(409, 'Ambiguous pool configuration');
    const delegated = config?.value.venueOperator === operator;
    if (delegated) {
      const factories = getFactoryCids(config, ['base', 'quote', 'lp'], ['allocationFactory', 'settlementFactory']);
      if (factories.some((cid) => cid !== registryCid)) throw new HttpError(409, 'Unrecognized token registry');
    }
    for (const token of [value.baseToken, value.quoteToken]) {
      const { admin, id } = parsePoolInstrument(token);
      if (admin !== dvv || lpIds.has(id)) continue;
      const decimals = parseTokenDecimals(token);
      const previous = tokens.get(id);
      if (previous && previous.decimals !== decimals) throw new HttpError(409, 'Ambiguous token precision');
      tokens.set(id, { admin, id, decimals });
      if (delegated) eligible.add(id);
    }
  }
  return [...tokens.values()].filter(({ id }) => eligible.has(id));
}

export async function loadDelegatedContracts(operator: string, dvv: string, templates: readonly Template[] = []) {
  const { delegation } = await loadPackages();
  const contracts = await operatorLedger.listContracts(dvv, [delegation, ...templates]);
  const getVenueContracts = (template: Template) =>
    contracts.filter((c) => c.templateId === template.id && c.value.dvv === dvv);
  const [authority, otherAuthority] = getVenueContracts(delegation);
  if (!authority || otherAuthority || authority.value.venueOperator !== operator) throw new AccessDenied();
  return { contracts, getVenueContracts };
}

/** One snapshot covers even paused pools, other operators' pools and proposals created outside the app. */
export async function loadProposalVenue(operator: string, dvv: string) {
  const [templates, registry] = await Promise.all([loadPackages(), loadFaucetPackages()]);
  if (!registry) throw new HttpError(503, 'No token registry is configured for pool proposals');
  const { factory, pool, config, proposal } = templates;
  const { contracts, getVenueContracts } = await loadDelegatedContracts(operator, dvv, [
    factory,
    pool,
    config,
    proposal,
    registry.rules,
  ]);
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
  const proposals = contracts
    .filter(
      ({ templateId, value }) =>
        templateId === proposal.id && value.factoryCid === current.contractId && value.venueOperator === operator,
    )
    .map(({ value }) => requireObject(value.settings))
    .filter((settings) => settings.dvv === dvv);
  const venue = { operator, dvv, registryCid: rules.contractId };
  const options: PoolProposalOptions = {
    ...venue,
    factoryCid: current.contractId,
    settlementDeadline: new Date(deadline).toISOString(),
    reviewUntilMs: deadline - minDeadlineMs,
    tokens: getProposalTokens(pools, getVenueContracts(config), proposals, venue),
  };
  return { options, pools, proposals };
}

export function verifyPoolAvailable(
  { options, pools, proposals }: Awaited<ReturnType<typeof loadProposalVenue>>,
  requestId: string,
  terms: Pick<PoolProposalTerms, 'base' | 'quote'>,
) {
  const pair = toPoolPairKey(terms.base, terms.quote);
  const lpId = toLpSymbol(requestId);
  const accountId = toPoolAccountId(requestId);
  const isNewLp = ({ admin, id }: PoolInstrument) => admin === options.dvv && id === lpId;
  const hasReserveConflict = (value: JsonObject) => {
    const base = parsePoolInstrument(value.baseToken);
    const quote = parsePoolInstrument(value.quoteToken);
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
  for (const settings of proposals) {
    if (settings.poolId === requestId || hasReserveConflict(settings))
      throw new HttpError(409, 'An active proposal already uses this ID, LP instrument or pair');
  }
}
