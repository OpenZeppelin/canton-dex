import { isDeepStrictEqual } from 'node:util';
import { isSameAmount, type PoolInstrument, type PoolProposalTerms } from '@canton-dex/shared';
import { Type } from '@sinclair/typebox';
import { Value } from '@sinclair/typebox/value';
import { ledgerTimeToleranceMs, requireObject, requireText, signingWindowMs } from '../canton/helpers.js';
import { HttpError } from '../platform/errors.js';

export const toLpSymbol = (poolId: string): `lp:${string}` => `lp:${poolId}`;
export const toPoolAccountId = (poolId: string): `pool:${string}` => `pool:${poolId}`;

export function parsePoolInstrument(token: unknown, allowEmptyId = false): PoolInstrument {
  const { admin, id } = requireObject(requireObject(token).instrument);
  return { admin: requireText(admin), id: allowEmptyId && id === '' ? id : requireText(id) };
}

export function toPoolPairKey(base: PoolInstrument, quote: PoolInstrument): string {
  const a = [base.admin, base.id];
  const b = [quote.admin, quote.id];
  return JSON.stringify(JSON.stringify(a) < JSON.stringify(b) ? [a, b] : [b, a]);
}

export function isSameProposal(left: PoolProposalTerms, right: PoolProposalTerms) {
  const { base, quote, ...settings } = left;
  const { base: otherBase, quote: otherQuote, ...otherSettings } = right;
  const isSameToken = (a: typeof base, b: typeof base) =>
    isSameAmount(a.amount, b.amount) && isDeepStrictEqual({ ...a, amount: b.amount }, b);
  return isSameToken(base, otherBase) && isSameToken(quote, otherQuote) && isDeepStrictEqual(settings, otherSettings);
}

export const minDeadlineMs = signingWindowMs + ledgerTimeToleranceMs;
export const maximumTtlMissingMessage = 'The allocation factory has no usable maximum TTL';

const registryRules = Type.Object({
  config: Type.Object({ maxTTL: Type.Object({ microseconds: Type.String({ pattern: '^[1-9][0-9]{0,18}$' }) }) }),
});

export function parseMaximumTtlMs(rules: unknown) {
  const ttlMs = Value.Check(registryRules, rules) ? Number(BigInt(rules.config.maxTTL.microseconds) / 1000n) : NaN;
  if (!Number.isSafeInteger(ttlMs)) throw new HttpError(409, maximumTtlMissingMessage);
  return ttlMs;
}
