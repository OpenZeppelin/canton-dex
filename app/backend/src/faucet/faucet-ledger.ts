import {
  decimalToUnits,
  unitsToDecimal,
  type Balance,
  type FaucetClaim,
  type FaucetInstrument,
  type PartyTopology,
} from '@canton-dex/shared';
import { holdingTotals, totalHoldings, type HoldingRecord } from '../canton/holdings.js';
import { executeSubmission, prepareSubmission } from '../canton/interactive-submission.js';
import {
  activeContracts,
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
 * The test-token faucet on the ledger. The DVV signs the faucet, its grants and their receipts. The
 * operator service reads the faucet as the DVV, each trader's grants and receipts are read as that
 * trader, and the ledger is the faucet's only store.
 */
export const faucetLedger = {
  /**
   * Reads the faucet the DVV approved for this operator. With a recipient it adds that party's
   * unclaimed grants and claims, read with the trader's own rights so that no other party's are
   * fetched. Without one both lists are empty. Null when the venue has no faucet: its DAR is not
   * configured, or the ledger holds none.
   */
  async read(recipient?: { trader: Caller; party: string; isWalletLinked?: boolean }): Promise<Faucet | null> {
    const templates = await faucetPackages();
    if (!templates) return null;
    const operator = await operatorLedger.primaryParty();
    const dvv = await venueDvv(operator);
    const approved = dvv ? await operatorLedger.contracts(dvv, [templates.faucet, templates.rules]) : [];
    const fromVenue = (contract: Contract) => contract.value.issuer === dvv && contract.value.operator === operator;
    const faucet = approved.find((c) => c.templateId === templates.faucet.id && fromVenue(c));
    const rules = approved.find((c) => c.contractId === faucet?.value.rulesCid);
    if (!faucet || !rules) return null;
    let issued: Contract[] = [];
    if (recipient?.isWalletLinked) {
      // The operator observes each grant and receipt. The DEX login can differ from the wallet login.
      issued = await operatorLedger.contracts(operator, [templates.grant, templates.receipt]);
    } else if (recipient) {
      const api = ledgerForCaller(ledgerApiUrl, recipient.trader.accessToken);
      const { offset = 0 } = await api.get('/v2/state/ledger-end', { query: {} });
      issued = await activeContracts(api, recipient.party, [templates.grant, templates.receipt], offset);
    }
    const issuedToRecipient = (templateId: string): Grant[] =>
      issued
        .filter((c) => c.templateId === templateId && fromVenue(c) && c.value.recipient === recipient?.party)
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

  /**
   * Totals what a wallet-linked party holds of the faucet registry's instruments. The DEX login can
   * differ from the wallet login and then has no rights for the party, so the operator service reads
   * the registry's holdings as the DVV, which signs each of them, and keeps this party's. Holdings of
   * other registries are not included. Null when the venue has no faucet.
   *
   * The SDK's holding list is not used for this read: for a reader that is not the owner it stops at
   * the participant's list limit without saying so, and its paged variant returns only the reader's own.
   */
  async linkedBalances(party: string): Promise<Balance[] | null> {
    const templates = await faucetPackages();
    const dvv = templates && (await venueDvv(await operatorLedger.primaryParty()));
    if (!templates || !dvv) return null;
    const holdings = await operatorLedger.contracts(dvv, [templates.holding]);
    return totalHoldings(
      // `TokenHolding` stores the token standard's `HoldingView` as its one field.
      holdings.map(({ value, createdAt }) => ({ view: value.holding as HoldingRecord['view'], createdAt })),
      party,
    );
  },
};

export type FaucetLedger = typeof faucetLedger;
