/**
 * A CIP-0103 wallet as the suite drives it: the trader's own Ledger API user acts as their party and submits the
 * commands the venue prepared, as a Wallet Gateway with the participant as signing provider does. The DEX only checks
 * what reaches the ledger, so it takes the same path as with a real wallet.
 */
import { randomUUID } from 'node:crypto';
import type { HoldingCandidate, PartyChallenge, PoolSummary } from '@canton-dex/client';
import {
  createLiquidityExercise,
  createPingArguments,
  FAUCET_CLAIM_CHOICE,
  findHolding,
  HOLDING_INTERFACE_ID,
  REQUEST_LIQUIDITY_DEPOSIT_CHOICE,
  REQUEST_LIQUIDITY_WITHDRAWAL_CHOICE,
  selectDepositHoldings,
  toDepositTerms,
  toWithdrawalTerms,
  verifyDepositCommand,
  verifyWithdrawalCommand,
  type DepositQuote,
  type FaucetRequest,
  type WithdrawalQuote,
} from '@canton-dex/shared';
import { expect } from 'vitest';
import { loadVenueSynchronizer, operatorLedger } from '../backend/src/venue/pools.js';
import {
  approveTrader,
  createScenarioFunding,
  createUniqueHint,
  realm,
  requestLedger,
  waitUntil,
  type Session,
  type SubmittedRequest,
} from './stack.js';

/** A trader whose party a CIP-0103 wallet holds and the DEX linked. */
export interface Cip103Trader extends Session {
  readonly partyId: string;
}

interface Cip103WalletCommands {
  commandId: string;
  partyId: string;
  synchronizerId: string;
  commands: readonly object[];
  disclosedContracts?: readonly object[];
}

/** Submits the commands as the wallet does, with the trader's token, and waits for Canton to commit them. */
async function submitAsCip103Wallet(
  trader: Session,
  { commandId, partyId, synchronizerId, commands, disclosedContracts = [] }: Cip103WalletCommands,
) {
  await requestLedger(trader, '/v2/commands/submit-and-wait', {
    commandId,
    userId: trader.subject,
    actAs: [partyId],
    synchronizerId,
    commands,
    disclosedContracts,
  });
}

/** Creates a party for the trader's wallet: the participant allocates it for the trader's own Ledger API user. */
export async function allocateCip103Party(trader: Session) {
  const { userId } = await trader.client.onboarding.ensureWalletUser();
  const synchronizerId = await loadVenueSynchronizer(await operatorLedger.loadPrimaryParty());
  const { partyDetails } = await requestLedger<{ partyDetails: { party: string } }>(trader, '/v2/parties', {
    partyIdHint: createUniqueHint(),
    identityProviderId: realm,
    userId,
    synchronizerId,
  });
  return partyDetails.party;
}

/** Answers the venue's challenge with the Ping the wallet creates as the party. */
export const answerPartyChallenge = (trader: Session, partyId: string, challenge: PartyChallenge) =>
  submitAsCip103Wallet(trader, {
    commandId: challenge.preparationId,
    partyId,
    synchronizerId: challenge.synchronizerId,
    commands: [
      {
        CreateCommand: {
          templateId: challenge.templateId,
          createArguments: createPingArguments(partyId, challenge.operator, challenge.challenge),
        },
      },
    ],
  });

/** Confirms the challenge once the venue's history scan reaches the Ping, which until then answers PARTY_PROOF_PENDING. */
export const confirmPartyChallengeOncePinged = (
  trader: Session,
  onboardingId: string,
  { preparationId }: PartyChallenge,
) =>
  waitUntil(async () => {
    const onboarding = await trader.client.onboarding.confirmPartyChallenge(onboardingId, { preparationId });
    expect(onboarding.status).toBe('COMPLETED');
    return onboarding;
  });

/** Approves a trader for the pool and links a party their CIP-0103 wallet creates: challenge, Ping, confirm. */
export async function linkCip103Trader(operator: Session, poolId: string): Promise<Cip103Trader> {
  const { trader, id } = await approveTrader(operator, poolId);
  const partyId = await allocateCip103Party(trader);
  const challenge = await trader.client.onboarding.challengeParty(id, { partyId });
  await answerPartyChallenge(trader, partyId, challenge);
  await confirmPartyChallengeOncePinged(trader, id, challenge);
  return { ...trader, partyId };
}

/** The holdings the wallet reads for its party. */
async function listCip103Holdings(trader: Cip103Trader): Promise<HoldingCandidate[]> {
  const { offset } = await requestLedger<{ offset: number }>(trader, '/v2/state/ledger-end');
  const entries = await requestLedger<ActiveHolding[]>(trader, '/v2/state/active-contracts', {
    activeAtOffset: offset,
    eventFormat: {
      verbose: true,
      filtersByParty: {
        [trader.partyId]: {
          cumulative: [
            {
              identifierFilter: {
                InterfaceFilter: { value: { interfaceId: HOLDING_INTERFACE_ID, includeInterfaceView: true } },
              },
            },
          ],
        },
      },
    },
  });
  return entries.flatMap(({ contractEntry }) => {
    const created = contractEntry?.JsActiveContract?.createdEvent;
    const view = created?.interfaceViews?.[0]?.viewValue;
    if (!created || !view) return [];
    const { account, instrumentId, amount, lock } = view;
    return [
      {
        contractId: created.contractId,
        account: { owner: account.owner, provider: account.provider ?? null, id: account.id },
        instrumentId,
        amount,
        locked: lock !== null && lock !== undefined,
      },
    ];
  });
}

interface ActiveHolding {
  contractEntry?: {
    JsActiveContract?: {
      createdEvent: {
        contractId: string;
        interfaceViews?: {
          viewValue?: {
            account: { owner: string; provider?: string | null; id: string };
            instrumentId: { admin: string; id: string };
            amount: string;
            lock?: unknown;
          };
        }[];
      };
    };
  };
}

const noCip103PreparationMessage = 'The venue returned no CIP-0103 preparation';
const createHoldingMissingError = (instrumentId: string) =>
  new Error(`The wallet holds no single holding that covers the ${instrumentId} the request locks`);

/** Claims test tokens through a wallet grant the operator issues for the trader's party. */
export async function claimCip103Grant(trader: Cip103Trader, request: FaucetRequest) {
  const grant = await trader.client.faucet.prepareWalletGrant(request);
  await submitAsCip103Wallet(trader, {
    commandId: grant.grantId,
    partyId: grant.partyId,
    synchronizerId: grant.synchronizerId,
    disclosedContracts: [grant.registry],
    commands: [
      {
        ExerciseCommand: {
          templateId: grant.grantTemplateId,
          contractId: grant.grantContractId,
          choice: FAUCET_CLAIM_CHOICE,
          choiceArgument: {},
        },
      },
    ],
  });
  return grant;
}

/** Prepares the deposit, checks the venue's command, and approves it with holdings that cover the budgets. */
export async function submitCip103Deposit(trader: Cip103Trader, quote: DepositQuote): Promise<SubmittedRequest> {
  const requestId = randomUUID();
  const preparation = await trader.client.depositRequests.prepareDeposit(requestId, quote);
  if (preparation.outcome !== 'prepared' || preparation.wallet !== 'cip103')
    throw new Error(noCip103PreparationMessage);
  verifyDepositCommand(preparation, quote, trader.partyId);
  const terms = toDepositTerms(requestId, quote);
  const selection = selectDepositHoldings(
    await listCip103Holdings(trader),
    trader.partyId,
    preparation.instruments,
    terms,
  );
  if (selection.outcome !== 'selected') throw createHoldingMissingError(selection.instrumentId);
  await submitAsCip103Wallet(trader, {
    commandId: requestId,
    partyId: trader.partyId,
    synchronizerId: preparation.command.synchronizerId,
    disclosedContracts: preparation.command.disclosedContracts,
    commands: [
      createLiquidityExercise(preparation.command, REQUEST_LIQUIDITY_DEPOSIT_CHOICE, terms, selection.holdings),
    ],
  });
  return { trader, kind: 'deposit', requestId };
}

/** Prepares the withdrawal, checks the venue's command, and approves it with an LP holding that covers it. */
export async function submitCip103Withdrawal(trader: Cip103Trader, quote: WithdrawalQuote): Promise<SubmittedRequest> {
  const requestId = randomUUID();
  const preparation = await trader.client.withdrawalRequests.prepareWithdrawal(requestId, quote);
  if (preparation.outcome !== 'prepared' || preparation.wallet !== 'cip103')
    throw new Error(noCip103PreparationMessage);
  verifyWithdrawalCommand(preparation, quote, trader.partyId);
  const terms = toWithdrawalTerms(requestId, quote);
  const lpHoldingCid = findHolding(
    await listCip103Holdings(trader),
    trader.partyId,
    preparation.lpInstrument,
    terms.lpAmount,
  );
  if (!lpHoldingCid) throw createHoldingMissingError(preparation.lpInstrument.id);
  await submitAsCip103Wallet(trader, {
    commandId: requestId,
    partyId: trader.partyId,
    synchronizerId: preparation.command.synchronizerId,
    disclosedContracts: preparation.command.disclosedContracts,
    commands: [
      createLiquidityExercise(preparation.command, REQUEST_LIQUIDITY_WITHDRAWAL_CHOICE, terms, { lpHoldingCid }),
    ],
  });
  return { trader, kind: 'withdrawal', requestId };
}

/** Funds the CIP-0103 trader for the pool's scenarios through a wallet grant. */
export const fundCip103Trader = (trader: Cip103Trader, pool: PoolSummary) =>
  claimCip103Grant(trader, { amounts: createScenarioFunding(pool) });
