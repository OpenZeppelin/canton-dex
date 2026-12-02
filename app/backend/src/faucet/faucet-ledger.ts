import {
  decimalToUnits,
  unitsToDecimal,
  type Balance,
  type FaucetClaim,
  type FaucetInstrument,
  type PartyTopology,
} from '@canton-dex/shared';
import { holdingTotals } from '../canton/holdings.js';
import { executeSubmission, prepareSubmission } from '../canton/interactive-submission.js';
import {
  exercise,
  ledgerForCaller,
  requireList,
  requireObject,
  requireText,
  sdkForCaller,
  type Contract,
} from '../canton/ledger.js';
import type { Caller } from '../iam/authentication.js';
import { ledgerApiUrl } from '../platform/config.js';
import { operatorLedger, venueDvv } from '../venue/pools.js';
import { faucetPackages, type FaucetPackages } from './packages.js';

/** An unclaimed grant or the receipt of a claimed one. */
type Grant = FaucetClaim & Pick<Contract, 'contractId'>;

/** The faucet the DVV approved for the operator, with what it holds for one recipient. */
export interface Faucet {
  readonly templates: FaucetPackages;
  readonly operator: string;
  readonly contractId: string;
  /** The registry the faucet mints at. Every claim discloses it. */
  readonly rules: Contract;
  readonly instruments: FaucetInstrument[];
  readonly grants: Grant[];
  readonly claims: Grant[];
}

/** Reads a `Decimal` payload field, written without its trailing zeros. */
function readDecimal(value: unknown): string {
  return unitsToDecimal(decimalToUnits(requireText(value)));
}

/**
 * The test-token faucet on the ledger. The DVV signs the faucet, its grants and their receipts, so the
 * operator service reads them as the DVV and the ledger is the faucet's only store.
 */
export const faucetLedger = {
  /**
   * Reads the faucet the DVV approved for this operator, with the recipient's unclaimed grants and
   * claims, at one offset. Without a recipient both lists are empty. Null when the venue has no
   * faucet: its DAR is not configured, or the ledger holds none.
   */
  async read(recipient?: string): Promise<Faucet | null> {
    const templates = await faucetPackages();
    if (!templates) return null;
    const operator = await operatorLedger.primaryParty();
    const dvv = await venueDvv(operator);
    const contracts = dvv ? await operatorLedger.contracts(dvv, Object.values(templates)) : [];
    const fromVenue = (contract: Contract) => contract.value.issuer === dvv && contract.value.operator === operator;
    const faucet = contracts.find((c) => c.templateId === templates.faucet.id && fromVenue(c));
    const rules = contracts.find((c) => c.contractId === faucet?.value.rulesCid);
    if (!faucet || !rules) return null;
    const issuedToRecipient = (templateId: string): Grant[] =>
      contracts
        .filter((c) => c.templateId === templateId && fromVenue(c) && c.value.recipient === recipient)
        .map((c) => ({
          contractId: c.contractId,
          grantId: requireText(c.value.grantId),
          amounts: requireList(c.value.amounts).map((entry) => {
            const { instrumentId, amount } = requireObject(entry);
            return { instrumentId: requireText(instrumentId), amount: readDecimal(amount) };
          }),
        }));
    return {
      templates,
      operator,
      contractId: faucet.contractId,
      rules,
      instruments: requireList(faucet.value.instruments).map((entry): FaucetInstrument => {
        const { instrumentId, decimals, defaultAmount, maxAmount } = requireObject(entry);
        return {
          instrumentId: requireText(instrumentId),
          decimals: Number(requireText(decimals)),
          defaultAmount: readDecimal(defaultAmount),
          maxAmount: readDecimal(maxAmount),
        };
      }),
      grants: issuedToRecipient(templates.grant.id),
      claims: issuedToRecipient(templates.receipt.id),
    };
  },

  /**
   * Replaces the recipient's unclaimed grants with one grant of these amounts, in one operator
   * transaction, and returns its contract ID. The ledger rejects amounts outside the DVV's approval.
   */
  async issueGrant(faucet: Faucet, recipient: string, grant: FaucetClaim): Promise<string> {
    const { templates } = faucet;
    const { events } = await operatorLedger.submit(
      [faucet.operator],
      [],
      [
        ...faucet.grants.map(({ contractId }) => exercise(templates.grant, contractId, 'TestTokenGrant_Withdraw', {})),
        exercise(templates.faucet, faucet.contractId, 'TestTokenFaucet_IssueGrant', {
          recipient,
          grantId: grant.grantId,
          requestedAmounts: grant.amounts,
        }),
      ],
    );
    const [contractId] = events.flatMap((event) =>
      'CreatedEvent' in event && event.CreatedEvent.templateId === templates.grant.id
        ? [event.CreatedEvent.contractId]
        : [],
    );
    if (!contractId) throw new Error('The grant transaction created no grant');
    return contractId;
  },

  /**
   * Prepares the trader's claim of a grant with the trader's own Ledger API rights. The registry is
   * disclosed, since the trader is not one of its stakeholders. Returns the transaction and the
   * base64 hash the wallet signs. The participant refuses the transaction after `expiresAt`.
   */
  prepareClaim(trader: Caller, party: PartyTopology, faucet: Faucet, grantCid: string, expiresAt: string) {
    const claim = exercise(faucet.templates.grant, grantCid, 'TestTokenGrant_Claim', {});
    return prepareSubmission(
      ledgerForCaller(ledgerApiUrl, trader.accessToken),
      party,
      [claim],
      [faucet.rules],
      expiresAt,
    );
  },

  /** Executes a prepared claim with the wallet's signature and waits for Canton to commit it. */
  executeClaim(trader: Caller, party: PartyTopology, preparedTransaction: string, signature: string) {
    return executeSubmission(ledgerForCaller(ledgerApiUrl, trader.accessToken), party, preparedTransaction, signature);
  },

  /** Totals the holdings the party owns, of any CIP-0112 registry, read with the trader's own rights. */
  async balances(trader: Caller, party: string): Promise<Balance[]> {
    return holdingTotals(await sdkForCaller(ledgerApiUrl, trader.accessToken), party);
  },
};

export type FaucetLedger = typeof faucetLedger;
