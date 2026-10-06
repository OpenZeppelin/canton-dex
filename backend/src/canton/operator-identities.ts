import type { ServiceIdentity } from '../platform/config.js';
import { ServiceCredentials } from './credentials.js';
import type { LedgerHttp } from './http.js';
import { Ledger } from './ledger.js';

/** Resolves existing operator signing identities without provisioning parties or accounts. */
export async function configuredOperatorLedgers(
  http: LedgerHttp,
  tokenUrl: URL,
  initial: Ledger,
  identities: readonly ServiceIdentity[],
): Promise<ReadonlyMap<string, Ledger>> {
  const ledgers = [
    initial,
    ...identities.map((identity) => Ledger.service(http, new ServiceCredentials(tokenUrl, identity))),
  ];
  const entries = await Promise.all(
    ledgers.map(async (ledger) => {
      const party = await ledger.primaryParty();
      if (!party) throw new Error('Configured operator identity has no primary party');
      return [party, ledger] as const;
    }),
  );
  const operators = new Map(entries);
  if (operators.size !== ledgers.length)
    throw new Error('Configured operator identities must have different primary parties');
  return operators;
}
