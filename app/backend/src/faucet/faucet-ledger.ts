import { randomUUID } from 'node:crypto';
import {
  decimalToUnits,
  unitsToDecimal,
  type Balance,
  type FaucetClaim,
  type FaucetInstrument,
  type PartyTopology,
} from '@canton-dex/shared';
import { exercise, ledgerForCaller, requireList, requireObject, requireText, type Contract } from '../canton/ledger.js';
import { ledgerSignature, signingIdentity } from '../canton/party-topology.js';
import type { Caller } from '../iam/authentication.js';
import { ledgerApiUrl } from '../platform/config.js';
import { faucetPackages, type FaucetPackages } from '../venue/packages.js';
import { operatorLedger, venueDvv } from '../venue/pools.js';

const HOLDING_INTERFACE = '#splice-api-token-holding-v2:Splice.Api.Token.HoldingV2:Holding';
const HASHING_SCHEME = 'HASHING_SCHEME_VERSION_V3';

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
   * base64 hash the wallet signs; the participant refuses the transaction after `expiresAt`.
   */
  async prepareClaim(trader: Caller, party: PartyTopology, faucet: Faucet, grantCid: string, expiresAt: string) {
    const { templates, rules } = faucet;
    const { preparedTransaction, preparedTransactionHash } = await ledgerForCaller(
      ledgerApiUrl,
      trader.accessToken,
    ).post('/v2/interactive-submission/prepare', {
      body: {
        commandId: randomUUID(),
        commands: [exercise(templates.grant, grantCid, 'TestTokenGrant_Claim', {})],
        actAs: [party.partyId],
        disclosedContracts: [
          { templateId: rules.templateId, contractId: rules.contractId, createdEventBlob: rules.createdEventBlob },
        ],
        // The participant requires both the party's synchronizer and an explicit, empty package preference.
        synchronizerId: party.synchronizerId,
        packageIdSelectionPreference: [],
        hashingSchemeVersion: HASHING_SCHEME,
        maxRecordTime: expiresAt,
      },
    });
    return { preparedTransaction, hash: preparedTransactionHash };
  },

  /** Executes a prepared claim with the wallet's signature and waits for Canton to commit it. */
  async executeClaim(trader: Caller, party: PartyTopology, preparedTransaction: string, signature: string) {
    const { algorithm, fingerprint } = await signingIdentity(party.publicKey);
    await ledgerForCaller(ledgerApiUrl, trader.accessToken).post('/v2/interactive-submission/executeAndWait', {
      body: {
        preparedTransaction,
        partySignatures: {
          signatures: [{ party: party.partyId, signatures: [ledgerSignature(algorithm, signature, fingerprint)] }],
        },
        // The participant requires the field; `Empty` selects its configured maximum.
        deduplicationPeriod: { Empty: {} },
        submissionId: randomUUID(),
        hashingSchemeVersion: HASHING_SCHEME,
      },
    });
  },

  /** Totals the holdings the party owns, of any CIP-0112 registry, read with the trader's own rights. */
  async balances(trader: Caller, party: string): Promise<Balance[]> {
    const api = ledgerForCaller(ledgerApiUrl, trader.accessToken);
    const { offset = 0 } = await api.get('/v2/state/ledger-end', { query: {} });
    const holdings = await api.post('/v2/state/active-contracts', {
      query: {},
      body: {
        activeAtOffset: offset,
        eventFormat: {
          filtersByParty: {
            [party]: {
              cumulative: [
                {
                  identifierFilter: {
                    InterfaceFilter: { value: { interfaceId: HOLDING_INTERFACE, includeInterfaceView: true } },
                  },
                },
              ],
            },
          },
        },
      },
    });
    const totals = new Map<string, { admin: string; instrumentId: string; available: bigint; locked: bigint }>();
    for (const { contractEntry } of holdings) {
      if (!contractEntry || !('JsActiveContract' in contractEntry)) continue;
      const view = requireObject(contractEntry.JsActiveContract.createdEvent.interfaceViews?.[0]?.viewValue);
      if (requireObject(view.account).owner !== party) continue;
      const instrument = requireObject(view.instrumentId);
      const admin = requireText(instrument.admin);
      const instrumentId = requireText(instrument.id);
      const key = JSON.stringify([admin, instrumentId]);
      const total = totals.get(key) ?? { admin, instrumentId, available: 0n, locked: 0n };
      total[view.lock ? 'locked' : 'available'] += decimalToUnits(requireText(view.amount));
      totals.set(key, total);
    }
    return [...totals.values()].map((total) => ({
      ...total,
      available: unitsToDecimal(total.available),
      locked: unitsToDecimal(total.locked),
    }));
  },
};

export type FaucetLedger = typeof faucetLedger;
