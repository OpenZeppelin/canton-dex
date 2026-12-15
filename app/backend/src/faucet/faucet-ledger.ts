import {
  FAUCET_CLAIM_CHOICE,
  type Balance,
  type FaucetClaim,
  type FaucetInstrument,
  type PartyTopology,
} from '@canton-dex/shared';
import { listHoldingTotals, sumHoldings, type HoldingRecord } from '../canton/holdings.js';
import { executeSubmission, prepareSubmission } from '../canton/interactive-submission.js';
import {
  listActiveContracts,
  createExerciseCommand,
  createLedgerForCaller,
  createSdkForCaller,
  type Contract,
} from '../canton/ledger.js';
import type { Caller } from '../iam/authentication.js';
import { findPartyReader } from '../iam/ledger-user.js';
import { ledgerApiUrl } from '../platform/config.js';
import { operatorLedger, loadSynchronizerId, loadVenueDvv, parseTokenDecimals } from '../venue/pools.js';
import { loadFaucetPackages, type FaucetPackages } from './packages.js';
import { requireList, requireObject, requireText, parseDecimal } from '../canton/helpers.js';

const WITHDRAW_CHOICE = 'TestTokenGrant_Withdraw';
const ISSUE_GRANT_CHOICE = 'TestTokenFaucet_IssueGrant';

/** A registered party with the key of the Snap wallet that signs for it. */
type SnapParty = Pick<PartyTopology, 'partyId' | 'publicKey'>;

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

/**
 * The test-token faucet on the ledger. The DVV signs the faucet, its grants and their receipts. The
 * operator service reads the faucet as the DVV, each trader's grants and receipts are read as that
 * trader, and the ledger is the faucet's only store.
 */
export const faucetLedger = {
  /** Loads the synchronizer a CIP-0103 wallet submits its claim to. */
  loadSynchronizerId,

  /**
   * Reads the faucet the DVV approved for this operator. With a recipient it adds that party's
   * unclaimed grants and claims, read with the trader's own rights so that no other party's are
   * fetched. Without one both lists are empty. Null when the venue has no faucet: its DAR is not
   * configured, or the ledger holds none.
   */
  async loadFaucet(recipient?: { trader: Caller; party: string; isWalletLinked?: boolean }): Promise<Faucet | null> {
    const templates = await loadFaucetPackages();
    if (!templates) return null;
    const operator = await operatorLedger.loadPrimaryParty();
    const dvv = await loadVenueDvv(operator);
    const approved = dvv ? await operatorLedger.listContracts(dvv, [templates.faucet, templates.rules]) : [];
    const isFromVenue = (contract: Contract) => contract.value.issuer === dvv && contract.value.operator === operator;
    const faucet = approved.find((c) => c.templateId === templates.faucet.id && isFromVenue(c));
    const rules = approved.find((c) => c.contractId === faucet?.value.rulesCid);
    if (!faucet || !rules) return null;
    let issued: Contract[] = [];
    if (recipient) {
      const api = recipient.isWalletLinked
        ? await findPartyReader(recipient.trader, recipient.party)
        : createLedgerForCaller(ledgerApiUrl, recipient.trader.accessToken);
      if (api) {
        const { offset = 0 } = await api.get('/v2/state/ledger-end', { query: {} });
        issued = await listActiveContracts(api, recipient.party, [templates.grant, templates.receipt], offset);
      } else {
        // The DEX login is not the wallet's user. The operator observes every recipient's grants and receipts.
        issued = await operatorLedger.listContracts(operator, [templates.grant, templates.receipt]);
      }
    }
    const getIssuedToRecipient = (templateId: string): Grant[] =>
      issued
        .filter((c) => c.templateId === templateId && isFromVenue(c) && c.value.recipient === recipient?.party)
        .map((c) => ({
          contractId: c.contractId,
          grantId: requireText(c.value.grantId),
          amounts: requireList(c.value.amounts).map((entry) => {
            const { instrumentId, amount } = requireObject(entry);
            return { instrumentId: requireText(instrumentId), amount: parseDecimal(amount) };
          }),
        }));
    return {
      templates,
      operator,
      contractId: faucet.contractId,
      rules,
      instruments: requireList(faucet.value.instruments).map((entry): FaucetInstrument => {
        const { instrumentId, defaultAmount, maxAmount } = requireObject(entry);
        return {
          instrumentId: requireText(instrumentId),
          decimals: parseTokenDecimals(entry),
          defaultAmount: parseDecimal(defaultAmount),
          maxAmount: parseDecimal(maxAmount),
        };
      }),
      grants: getIssuedToRecipient(templates.grant.id),
      claims: getIssuedToRecipient(templates.receipt.id),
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
        ...faucet.grants.map(({ contractId }) =>
          createExerciseCommand(templates.grant, contractId, WITHDRAW_CHOICE, {}),
        ),
        createExerciseCommand(templates.faucet, faucet.contractId, ISSUE_GRANT_CHOICE, {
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
  async prepareClaim(trader: Caller, party: SnapParty, faucet: Faucet, grantCid: string, expiresAt: string) {
    const claim = createExerciseCommand(faucet.templates.grant, grantCid, FAUCET_CLAIM_CHOICE, {});
    return prepareSubmission(
      createLedgerForCaller(ledgerApiUrl, trader.accessToken),
      await loadSynchronizerId(),
      party,
      [claim],
      [faucet.rules],
      expiresAt,
    );
  },

  /** Executes a prepared claim with the wallet's signature and waits for Canton to commit it. */
  executeClaim(trader: Caller, party: SnapParty, preparedTransaction: string, signature: string) {
    return executeSubmission(
      createLedgerForCaller(ledgerApiUrl, trader.accessToken),
      party,
      preparedTransaction,
      signature,
    );
  },

  /** Totals the holdings the party owns, of any CIP-0112 registry, read with the trader's own rights. */
  async listBalances(trader: Caller, party: string): Promise<Balance[]> {
    return listHoldingTotals(await createSdkForCaller(ledgerApiUrl, trader.accessToken), party);
  },

  /**
   * Totals what a wallet-linked party holds. When the DEX login is also the wallet's user, the trader's
   * own rights read the party's holdings of any registry. Otherwise the login has no rights for the
   * party, so the operator service reads the faucet registry's holdings as the DVV, which signs each of
   * them, and keeps this party's; holdings of other registries are then not included, and the result is
   * null when the venue has no faucet.
   *
   * The SDK's holding list is not used for the DVV's read: for a reader that is not the owner it stops at
   * the participant's list limit without saying so, and its paged variant returns only the reader's own.
   */
  async listLinkedBalances(trader: Caller, party: string): Promise<Balance[] | null> {
    if (await findPartyReader(trader, party)) return faucetLedger.listBalances(trader, party);
    const templates = await loadFaucetPackages();
    const dvv = templates && (await loadVenueDvv(await operatorLedger.loadPrimaryParty()));
    if (!templates || !dvv) return null;
    const holdings = await operatorLedger.listContracts(dvv, [templates.holding]);
    return sumHoldings(
      // `TokenHolding` stores the token standard's `HoldingView` as its one field.
      holdings.map(({ value, createdAt, signatories }) => ({
        view: value.holding as HoldingRecord['view'],
        createdAt,
        signatories,
      })),
      party,
    );
  },
};

export type FaucetLedger = typeof faucetLedger;
