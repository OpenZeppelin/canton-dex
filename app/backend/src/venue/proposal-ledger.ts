import type { PoolInstrument, PoolProposalOptions, PoolProposalTerms } from '@canton-dex/shared';
import { ledgerTimeToleranceMs, requireObject, requireText, type JsonObject } from '../canton/helpers.js';
import { listActiveContracts, type Contract, type Ledger, type Template } from '../canton/ledger.js';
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

export interface DvvSnapshot {
  ledger: Ledger;
  offset: number;
}

export function getProposalFactories(config: Contract) {
  return getFactoryCids(config, ['base', 'quote', 'lp'], ['allocationFactory', 'settlementFactory']);
}

function getProposalTokens(
  pools: readonly Contract[],
  configs: readonly Contract[],
  proposals: readonly Contract[],
  { operator, dvv, registryCid }: Pick<PoolProposalOptions, 'operator' | 'dvv' | 'registryCid'>,
) {
  const byPool = Map.groupBy(configs, (c) => requireText(c.value.poolCid));
  const lpIds = new Set(pools.map(({ value }) => parsePoolInstrument(value.lpToken).id));
  for (const { value } of proposals) lpIds.add(toLpSymbol(requireText(requireObject(value.settings).poolId)));
  const tokens = new Map<string, PoolProposalOptions['tokens'][number]>();
  const eligible = new Set<string>();
  for (const { contractId, value } of pools) {
    const [config, duplicate] = byPool.get(contractId) ?? [];
    if (duplicate) throw new HttpError(409, 'Ambiguous pool configuration');
    const delegated = config?.value.venueOperator === operator;
    if (delegated) {
      const factories = getProposalFactories(config);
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
  const [templates, registry] = await Promise.all([loadPackages(), loadFaucetPackages()]);
  if (!registry) throw new HttpError(503, 'No token registry is configured for pool proposals');
  const { factory, pool, config, proposal } = templates;
  const { contracts, getVenueContracts } = await loadDelegatedContracts(
    operator,
    dvv,
    [factory, pool, config, proposal, registry.rules],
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
  proposalCid?: string,
) {
  const pair = toPoolPairKey(terms.base, terms.quote);
  const lpId = toLpSymbol(requestId);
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
  for (const { contractId, value } of proposals) {
    if (contractId === proposalCid) continue;
    const settings = requireObject(value.settings);
    if (settings.poolId === requestId || hasReserveConflict(settings))
      throw new HttpError(409, 'An active proposal already uses this ID, LP instrument or pair');
  }
}
