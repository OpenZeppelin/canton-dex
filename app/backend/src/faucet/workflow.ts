import { randomUUID } from 'node:crypto';
import {
  isGrantable,
  preparationTimeRemaining,
  type Balance,
  type FaucetClaim,
  type FaucetInstrument,
  type FaucetPreparation,
  type FaucetRequest,
  type FaucetSubmission,
  type PartyTopology,
  type WalletFaucetGrant,
} from '@canton-dex/shared';
import { verifyWalletSignature } from '../canton/party-topology.js';
import type { Caller } from '../iam/authentication.js';
import { throwTopologyError } from '../onboarding/party-topology.js';
import { ownOnboarding, verifiedPartyId } from '../onboarding/store.js';
import { requireApproval } from '../onboarding/workflow.js';
import type { Db } from '../platform/database.js';
import { HttpError } from '../platform/errors.js';
import type { FaucetLedger } from './faucet-ledger.js';

export interface FaucetServices {
  readonly db: Db;
  readonly ledger: FaucetLedger;
}

/**
 * How long a prepared claim stays signable. The claim reads the ledger time, which the participant
 * fixes at preparation, so Canton must sequence it within the synchronizer's one-minute tolerance.
 */
const SIGNING_WINDOW_MS = 45_000;

/**
 * The claim each account is signing. Only the prepared transaction lives here. Its grant and receipt
 * are on the ledger, so a restart costs the trader one more request.
 */
const preparations = new Map<string, FaucetPreparation>();

/**
 * Returns the trader's onboarding and the party the venue verified for it, by registration or by Ping.
 * The venue's approval must still stand, so a cleared or rejected review closes the faucet.
 */
async function verifiedParty(db: Db, trader: Caller) {
  const row = await ownOnboarding(db, trader.account.id).executeTakeFirst();
  if (row) requireApproval(row);
  const partyId = row && verifiedPartyId(row);
  if (!row || !partyId) throw new HttpError(409, 'Register your party before using the faucet', 'PARTY_REQUIRED');
  return { row, partyId };
}

/**
 * Returns the party the DEX registered for the trader, with the wallet key and the synchronizer its
 * topology was signed for. A wallet-linked party has none: its wallet prepares and submits the claim.
 */
async function registeredParty(db: Db, trader: Caller): Promise<PartyTopology> {
  const { row } = await verifiedParty(db, trader);
  if (!row.topology) throw new HttpError(409, 'Approve the claim with your Canton wallet', 'PARTY_REQUIRED');
  return row.topology;
}

/** Lists the instruments a trader can claim. The list is empty on a venue without a faucet. */
export async function listInstruments({ ledger }: FaucetServices): Promise<FaucetInstrument[]> {
  return (await ledger.read())?.instruments ?? [];
}

/** Has the operator replace the trader's unclaimed grant with one of these amounts, and prepares its claim. */
export async function prepareClaim(
  { db, ledger }: FaucetServices,
  trader: Caller,
  { amounts }: FaucetRequest,
): Promise<FaucetPreparation> {
  const party = await registeredParty(db, trader);
  const { faucet, grantId, grantCid } = await issueGrant(ledger, trader, party.partyId, amounts);
  const expiresAt = new Date(Date.now() + SIGNING_WINDOW_MS).toISOString();
  const { preparedTransaction, hash } = await ledger.prepareClaim(trader, party, faucet, grantCid, expiresAt);
  const preparation = { grantId, amounts, preparedTransaction, hash, expiresAt };
  preparations.set(trader.account.id, preparation);
  return preparation;
}

/** Checks the amounts against the faucet and has the operator replace the party's unclaimed grant with one of them. */
async function issueGrant(
  ledger: FaucetLedger,
  trader: Caller,
  partyId: string,
  amounts: FaucetRequest['amounts'],
  isWalletLinked = false,
) {
  const faucet = await ledger.read({ trader, party: partyId, ...(isWalletLinked && { isWalletLinked }) });
  if (!faucet) throw new HttpError(409, 'This venue has no test-token faucet', 'FAUCET_NOT_CONFIGURED');
  const requested = new Set<string>();
  for (const { instrumentId, amount } of amounts) {
    const instrument = faucet.instruments.find((candidate) => candidate.instrumentId === instrumentId);
    if (!instrument || requested.has(instrumentId) || !isGrantable(instrument, amount))
      throw new HttpError(400, `The faucet does not grant ${amount} ${instrumentId}`, 'AMOUNT_NOT_GRANTED');
    requested.add(instrumentId);
  }
  const grantId = randomUUID();
  const grantCid = await ledger.issueGrant(faucet, partyId, { grantId, amounts });
  return { faucet, grantId, grantCid };
}

/**
 * Has the operator replace the trader's unclaimed grant and returns what a CIP-0103 wallet needs to
 * claim it. The wallet prepares, signs and submits the claim, and `readClaim` reports its receipt.
 */
export async function prepareWalletGrant(
  { db, ledger }: FaucetServices,
  trader: Caller,
  { amounts }: FaucetRequest,
): Promise<WalletFaucetGrant> {
  const { row, partyId } = await verifiedParty(db, trader);
  const synchronizerId = row.topology?.synchronizerId ?? row.party_challenge?.synchronizerId;
  if (!synchronizerId) throw new HttpError(409, 'Register your party before using the faucet', 'PARTY_REQUIRED');
  const { faucet, grantId, grantCid } = await issueGrant(ledger, trader, partyId, amounts, !row.topology);
  const { templateId, contractId, createdEventBlob } = faucet.rules;
  return {
    grantId,
    amounts,
    partyId,
    synchronizerId,
    grantContractId: grantCid,
    grantTemplateId: faucet.templates.grant.id,
    registry: { templateId, contractId, createdEventBlob },
  };
}

/** Executes the claim the trader's wallet signed and answers with its on-ledger receipt. */
export async function submitClaim(
  { db, ledger }: FaucetServices,
  trader: Caller,
  { grantId, signature }: FaucetSubmission,
): Promise<FaucetClaim> {
  const party = await registeredParty(db, trader);
  const preparation = preparations.get(trader.account.id);
  if (preparation?.grantId !== grantId || preparationTimeRemaining(preparation.expiresAt, Date.now()) <= 0)
    throw new HttpError(409, 'This claim expired or was replaced. Request the tokens again.', 'CLAIM_EXPIRED');
  try {
    verifyWalletSignature(party.publicKey, preparation.hash, signature);
  } catch (error) {
    throwTopologyError(error);
  }
  let failure: unknown;
  try {
    await ledger.executeClaim(trader, party, preparation.preparedTransaction, signature);
  } catch (error) {
    failure = error;
  }
  // The receipt decides: a failure can be the lost reply, or the repeat, of a claim that Canton committed.
  const claim = (await ledger.read({ trader, party: party.partyId }))?.claims.find(
    (receipt) => receipt.grantId === grantId,
  );
  if (!claim) throw failure instanceof Error ? failure : new Error('Canton recorded no claim', { cause: failure });
  if (preparations.get(trader.account.id) === preparation) preparations.delete(trader.account.id);
  return { grantId, amounts: claim.amounts };
}

/**
 * Totals what the trader's verified party holds of each instrument. A party the DEX registered is
 * read with the trader's own rights. A wallet-linked party is read by the venue, for its own instruments.
 */
export async function readBalances({ db, ledger }: FaucetServices, trader: Caller): Promise<Balance[]> {
  const { row, partyId } = await verifiedParty(db, trader);
  if (row.topology) return ledger.balances(trader, partyId);
  const balances = await ledger.linkedBalances(partyId);
  if (!balances) throw new HttpError(409, 'This venue has no test-token faucet', 'FAUCET_NOT_CONFIGURED');
  return balances;
}

/** Reads the current trader's ledger receipt after a submission loses its reply. */
export async function readClaim(
  { db, ledger }: FaucetServices,
  trader: Caller,
  grantId: string,
): Promise<FaucetClaim | null> {
  const party = await verifiedParty(db, trader);
  const receipt = (
    await ledger.read({ trader, party: party.partyId, ...(!party.row.topology && { isWalletLinked: true }) })
  )?.claims.find((claim) => claim.grantId === grantId);
  return receipt ? { grantId, amounts: receipt.amounts } : null;
}
