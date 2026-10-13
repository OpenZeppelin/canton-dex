import { randomUUID } from 'node:crypto';
import type {
  GovernanceDecision,
  GovernanceLedger,
  GovernancePool,
  GovernancePoolStatus,
  OperatorDecision,
} from '../governance/ports.js';
import { Conflict } from '../platform/errors.js';
import {
  access,
  attestation,
  sameAccess,
  sameAttestation,
  poolConfig,
  venueDelegation,
  type PoolConfigContract,
  type Access,
  type Attestation,
} from './contracts.js';
import { record, string } from './decode.js';
import type { components } from './generated/ledger-api.js';
import { LedgerRejected } from './http.js';
import {
  create,
  createdEvents,
  exercise,
  exercisedEvents,
  type ActiveContractOptions,
  type Command,
  type CreatedEvent,
  type Ledger,
  type Transaction,
} from './ledger.js';
import {
  isExactly,
  DEX_PACKAGE_ID,
  KycAttestation,
  Pool,
  PoolAccess,
  PoolConfig,
  PoolFactory,
  VenueDelegation,
  VenueDelegationProposal,
  type DamlName,
} from './packages.js';

type Schemas = components['schemas'];

interface Configuration {
  readonly poolId: string;
  readonly event: CreatedEvent;
  readonly value: PoolConfigContract;
}

interface SuccessionPool extends Configuration {
  readonly grant: CreatedEvent | undefined;
  readonly proposals: NonNullable<GovernancePool['proposal']>[];
}

interface DecisionProposal {
  readonly poolId: string;
  readonly previousOperator: string;
  readonly successor: string;
}

interface GovernanceSnapshot {
  readonly offset: bigint;
  readonly pools: readonly GovernancePoolStatus[];
  readonly proposals: ReadonlyMap<string, DecisionProposal>;
  readonly decisions: ReadonlyMap<string, GovernanceDecision>;
}

const STATUS_CONTRACTS = { includeCreatedEventBlob: false } as const;

export interface AccessSubmission {
  readonly attestationCommandId: string;
  readonly accessCommandId: string;
  submit(commandId: string, commands: readonly Command[]): Promise<Transaction>;
}

const DECISION_CHOICES = {
  accept: 'VenueDelegationProposal_Accept',
  reject: 'VenueDelegationProposal_Reject',
  withdraw: 'VenueDelegationProposal_Withdraw',
};

const DECISION_ACTIONS = new Map(
  Object.entries(DECISION_CHOICES).map(([action, choice]) => [choice, action as OperatorDecision]),
);

/** Finds each pool's latest decision from proposal creations and consuming choices in ledger order. */
function latestDecisions(
  history: readonly Transaction[],
  dvv: string,
  previous: GovernanceSnapshot | undefined,
): Map<string, GovernanceDecision> {
  const proposals = new Map(previous?.proposals);
  const decisions = new Map(previous?.decisions);
  for (const tx of history) {
    for (const event of createdEvents(tx)) {
      if (!isExactly(event.templateId, VenueDelegationProposal)) continue;
      const value = record(event.createArgument, 'operator proposal');
      if (value.dvv !== dvv || event.signatories.length !== 1 || event.signatories[0] !== dvv) continue;
      proposals.set(event.contractId, {
        poolId: string(value.poolCid, 'proposal pool'),
        previousOperator: string(value.previousOperator, 'proposal previous operator'),
        successor: string(value.successor, 'proposal successor'),
      });
    }
    for (const event of exercisedEvents(tx)) {
      if (!isExactly(event.templateId, VenueDelegationProposal) || !event.consuming) continue;
      const action = DECISION_ACTIONS.get(event.choice);
      const proposal = proposals.get(event.contractId);
      proposals.delete(event.contractId);
      if (!action || !proposal) continue;
      const actor = action === 'withdraw' ? dvv : proposal.successor;
      if (event.actingParties.length !== 1 || event.actingParties[0] !== actor) continue;
      decisions.set(proposal.poolId, {
        proposalId: event.contractId,
        action,
        previousOperator: proposal.previousOperator,
        successor: proposal.successor,
        actor,
        decidedAt: tx.recordTime,
      });
    }
  }
  return decisions;
}

/** Returns contracts from the exact template package, with this DVV as their sole signatory. */
export async function venueContracts(
  ledger: Ledger,
  dvv: string,
  template: DamlName,
  offset: bigint,
  options: ActiveContractOptions = {},
) {
  const events = (await ledger.activeContracts(dvv, template, offset, options)).filter(
    (event) =>
      isExactly(event.templateId, template) &&
      record(event.createArgument, template.entity).dvv === dvv &&
      event.signatories.length === 1 &&
      event.signatories[0] === dvv,
  );
  if (new Set(events.map((event) => event.contractId)).size !== events.length) {
    throw new Conflict('The ledger snapshot contains duplicate venue contracts');
  }
  return events;
}

export async function venueConfigurations(
  ledger: Ledger,
  dvv: string,
  offset: bigint,
  options: ActiveContractOptions = {},
): Promise<Configuration[]> {
  const [pools, configs] = await Promise.all([
    venueContracts(ledger, dvv, Pool, offset, options),
    venueContracts(ledger, dvv, PoolConfig, offset, options),
  ]);
  const configurations = configs.map((event) => ({ event, value: poolConfig(event.createArgument) }));
  return pools.map((event) => {
    const poolId = event.contractId;
    const current = configurations.filter((config) => config.value.poolCid === poolId);
    const [config] = current;
    if (current.length !== 1 || !config) throw new Conflict('Each pool must have one current configuration');
    return { poolId, ...config };
  });
}

/**
 * Consumes and recreates the configuration with the same fee. Competing structural changes built
 * from that configuration conflict, so only one can commit.
 */
export function configurationGuard(configuration: Configuration): Command {
  return exercise(PoolConfig, configuration.event.contractId, 'PoolConfig_Update', {
    newFeeBps: configuration.value.feeBps,
  });
}

function sharedOperator(configurations: readonly Configuration[]): string | undefined {
  const operator = configurations[0]?.value.venueOperator;
  if (configurations.some((config) => config.value.venueOperator !== operator)) {
    throw new Conflict('Venue pools have different operators; complete their handover before resuming');
  }
  return operator;
}

/**
 * Ledger operations for operator handover and access approval. Governance pauses pools in PostgreSQL,
 * and the settlement workflow cancels queued requests.
 */
export class CantonOperatorSuccession implements GovernanceLedger {
  private statusSnapshot: { readonly offset: bigint; readonly read: Promise<GovernanceSnapshot> } | undefined;
  private completedStatus: GovernanceSnapshot | undefined;
  private statusSequence = 0;
  private publishedStatusSequence = 0;

  constructor(
    private readonly ledger: Ledger,
    private readonly dvv: string,
  ) {}

  async configuration(poolId: string) {
    const configurations = await venueConfigurations(this.ledger, this.dvv, await this.ledger.ledgerEnd());
    const configuration = configurations.find((item) => item.poolId === poolId);
    if (!configuration) throw new Conflict('Pool does not belong to this DVV');
    return configuration;
  }

  async snapshot(): Promise<GovernancePool[]> {
    const pools = await this.readPools(undefined, undefined, STATUS_CONTRACTS);
    return pools.map(({ poolId, value, proposals }) => ({
      poolId,
      currentOperator: value.venueOperator,
      proposal: proposals[0] ?? null,
    }));
  }

  /** Keep completed decisions visible after their proposals leave the active contract set. */
  async status(): Promise<GovernancePoolStatus[]> {
    const sequence = ++this.statusSequence;
    const offset = await this.ledger.ledgerEnd();
    // A delayed earlier ledger-end response must not reset a newer cursor as if it were a rollback.
    if (sequence < this.publishedStatusSequence && this.statusSnapshot?.offset !== offset) {
      return [...(await this.readStatus(offset, undefined)).pools];
    }
    if (sequence >= this.publishedStatusSequence) this.publishedStatusSequence = sequence;
    if (
      (this.statusSnapshot !== undefined && offset < this.statusSnapshot.offset) ||
      (this.completedStatus !== undefined && offset < this.completedStatus.offset)
    ) {
      this.statusSnapshot = undefined;
      this.completedStatus = undefined;
    }
    const cached = this.statusSnapshot;
    let previous = this.completedStatus;
    if (cached !== undefined || previous !== undefined) {
      const readable = await this.ledger.canReadAs([this.dvv]);
      if (this.statusSnapshot !== cached || (cached === undefined && this.completedStatus !== previous)) {
        // Another read advanced or reset the cursor while checking rights. Read this caller's
        // snapshot independently without joining histories or replacing the newer cache entry.
        return [...(await this.readStatus(offset, undefined)).pools];
      }
      if (!readable) {
        if (sequence < this.publishedStatusSequence) return [...(await this.readStatus(offset, undefined)).pools];
        this.statusSnapshot = undefined;
        this.completedStatus = undefined;
        previous = undefined;
      }
    }
    if (this.statusSnapshot?.offset === offset) return [...(await this.statusSnapshot.read).pools];
    if (sequence < this.publishedStatusSequence) return [...(await this.readStatus(offset, undefined)).pools];
    const read = this.readStatus(offset, previous);
    const snapshot = { offset, read };
    this.statusSnapshot = snapshot;
    try {
      const result = await read;
      if (this.statusSnapshot === snapshot) this.completedStatus = result;
      return [...result.pools];
    } catch (error) {
      if (this.statusSnapshot === snapshot) this.statusSnapshot = undefined;
      throw error;
    }
  }

  /** Active contracts and completed decisions are immutable at this exact ledger offset. */
  private async readStatus(offset: bigint, previous: GovernanceSnapshot | undefined): Promise<GovernanceSnapshot> {
    const pools = await this.readPools(offset, undefined, STATUS_CONTRACTS);
    const history =
      pools.length === 0
        ? []
        : (await this.ledger.templateHistory(previous?.offset ?? 0n, this.dvv, VenueDelegationProposal, offset))
            .transactions;
    const decisions = latestDecisions(
      history.filter((tx) => tx.offset <= offset),
      this.dvv,
      previous,
    );
    const poolIds = new Set(pools.map((pool) => pool.poolId));
    for (const poolId of decisions.keys()) {
      if (!poolIds.has(poolId)) decisions.delete(poolId);
    }
    // Retain only active proposal metadata and one decision per current pool, never raw history.
    const proposals = new Map<string, DecisionProposal>();
    for (const pool of pools) {
      for (const proposal of pool.proposals) {
        proposals.set(proposal.proposalId, {
          poolId: pool.poolId,
          previousOperator: proposal.previousOperator,
          successor: proposal.successor,
        });
      }
    }
    const status = pools.map(({ poolId, value, grant, proposals }) => ({
      poolId,
      currentOperator: value.venueOperator,
      proposal: proposals[0] ?? null,
      delegated: grant !== undefined,
      lastDecision: decisions.get(poolId) ?? null,
    }));
    return { offset, pools: status, proposals, decisions };
  }

  /** Checks successor topology by preparing a proposal transaction without submitting it. */
  async validateSuccessor(pool: GovernancePool, successor: string): Promise<void> {
    await this.requireAuthority();
    const request: Schemas['JsPrepareSubmissionRequest'] = {
      userId: this.ledger.userId,
      commandId: randomUUID(),
      commands: [
        create(VenueDelegationProposal, {
          dvv: this.dvv,
          poolCid: pool.poolId,
          previousOperator: pool.currentOperator,
          successor,
        }),
      ],
      actAs: [this.dvv],
      readAs: [],
      synchronizerId: await this.ledger.singleSynchronizer(),
      packageIdSelectionPreference: [DEX_PACKAGE_ID],
      hashingSchemeVersion: 'HASHING_SCHEME_VERSION_V3',
    };
    try {
      await this.ledger.call('POST', '/v2/interactive-submission/prepare', 30_000, { body: request });
    } catch (error) {
      if (error instanceof LedgerRejected && (error.status === 400 || error.code === 'UNKNOWN_INFORMEES')) {
        throw new Conflict('Choose a valid party on this synchronizer');
      }
      throw error;
    }
  }

  /**
   * Proposes a successor for one pool, revoking any active delegation and leaving PoolFactory permissions unchanged.
   */
  async propose(poolId: string, successor: string): Promise<void> {
    await this.requireAuthority();
    const [pool] = await this.readPools(undefined, poolId);
    if (!pool) throw new Conflict('Pool does not belong to this DVV');
    const commands = this.proposalCommands(pool, successor);
    if (commands.length > 0) await this.submitChange(this.dvv, [], commands);
  }

  /** Accepts or rejects as the successor, or withdraws as the DVV, for one pool. */
  async decide(poolId: string, action: OperatorDecision): Promise<void> {
    if (action === 'withdraw') await this.requireAuthority();
    const [pool] = await this.readPools(undefined, poolId);
    if (!pool) throw new Conflict('Pool does not belong to this DVV');
    const actor = await this.ledger.primaryParty();
    if (action === 'accept' && pool.proposals.length === 0 && pool.value.venueOperator === actor && pool.grant) {
      return;
    }
    if (action === 'withdraw') {
      if (pool.proposals.length === 0) throw new Conflict('There are no operator proposals to withdraw');
      await this.submitChange(
        this.dvv,
        [],
        pool.proposals.map((proposal) =>
          exercise(VenueDelegationProposal, proposal.proposalId, DECISION_CHOICES.withdraw, {}),
        ),
      );
      return;
    }
    if (pool.proposals.length !== 1) throw new Conflict('The pool must have exactly one active operator proposal');
    await this.submitChange(actor, [this.dvv], [this.decisionCommand(pool, action, actor)]);
  }

  async proposeAll(successor: string): Promise<void> {
    await this.requireAuthority();
    const offset = await this.ledger.ledgerEnd();
    const [pools, factories] = await Promise.all([
      this.readPools(offset),
      venueContracts(this.ledger, this.dvv, PoolFactory, offset),
    ]);
    const operator = sharedOperator(pools);
    if (!operator) throw new Conflict('There are no pools to hand over');
    const commands = pools.flatMap((item) => this.proposalCommands(item, successor));
    commands.push(
      ...factories
        .filter((event) => record(event.createArgument, 'PoolFactory').venueOperator === operator)
        .map((event) => exercise(PoolFactory, event.contractId, 'Archive', {})),
    );
    if (commands.length > 0) await this.submitChange(this.dvv, [], commands);
  }

  async decideAll(action: OperatorDecision): Promise<void> {
    if (action === 'withdraw') {
      await this.requireAuthority();
      const proposals = await venueContracts(
        this.ledger,
        this.dvv,
        VenueDelegationProposal,
        await this.ledger.ledgerEnd(),
      );
      if (proposals.length === 0) throw new Conflict('There are no operator proposals to withdraw');
      await this.submitChange(
        this.dvv,
        [],
        proposals.map((event) => exercise(VenueDelegationProposal, event.contractId, DECISION_CHOICES.withdraw, {})),
      );
      return;
    }
    const pools = await this.readPools();
    if (pools.length === 0 || pools.some((item) => item.proposals.length !== 1)) {
      throw new Conflict('Every venue pool must have exactly one active operator proposal');
    }
    sharedOperator(pools);
    const actor = await this.ledger.primaryParty();
    const commands = pools.map((item) => this.decisionCommand(item, action, actor));
    await this.submitChange(actor, [this.dvv], commands);
  }

  private async submitChange(actor: string, readers: readonly string[], commands: readonly Command[]): Promise<void> {
    try {
      await this.ledger.submit(randomUUID(), actor, readers, commands);
    } catch (error) {
      if (error instanceof LedgerRejected && (error.status === 409 || error.code === 'CONTRACT_NOT_FOUND')) {
        throw new Conflict('Pool authority changed. Refresh and try again.');
      }
      throw error;
    }
  }

  private async requireAuthority(): Promise<void> {
    if ((await this.ledger.primaryParty()) !== this.dvv) {
      throw new Conflict('Only the DVV may propose an operator successor');
    }
  }

  private async readPools(
    atOffset?: bigint,
    poolId?: string,
    options: ActiveContractOptions = {},
  ): Promise<SuccessionPool[]> {
    const offset = atOffset ?? (await this.ledger.ledgerEnd());
    const [configurations, grants, proposals] = await Promise.all([
      venueConfigurations(this.ledger, this.dvv, offset, options),
      venueContracts(this.ledger, this.dvv, VenueDelegation, offset, options),
      venueContracts(this.ledger, this.dvv, VenueDelegationProposal, offset, options),
    ]);
    return configurations
      .filter((configuration) => poolId === undefined || configuration.poolId === poolId)
      .map((configuration) => {
        const currentGrants = grants.filter(
          (event) => venueDelegation(event.createArgument).poolCid === configuration.poolId,
        );
        if (currentGrants.length > 1)
          throw new Conflict('Pool has multiple delegations; revoke the extra grants first');
        const grant = currentGrants[0];
        if (grant && venueDelegation(grant.createArgument).venueOperator !== configuration.value.venueOperator) {
          throw new Conflict('Delegation differs from the current pool operator');
        }
        const currentProposals = proposals.filter(
          (event) => record(event.createArgument, 'operator proposal').poolCid === configuration.poolId,
        );
        return {
          ...configuration,
          grant,
          proposals: currentProposals
            .sort((a, b) => a.contractId.localeCompare(b.contractId))
            .map((event) => {
              const value = record(event.createArgument, 'operator proposal');
              return {
                proposalId: event.contractId,
                previousOperator: string(value.previousOperator, 'proposal previous operator'),
                successor: string(value.successor, 'proposal successor'),
              };
            }),
        };
      });
  }

  private proposalCommands(item: SuccessionPool, successor: string): Command[] {
    if (successor === this.dvv || successor === item.value.venueOperator) {
      throw new Conflict('The successor must differ from the DVV and current operator');
    }
    if (item.proposals.length > 1)
      throw new Conflict('Withdraw the existing operator proposals before proposing another successor');
    const proposal = item.proposals[0];
    if (proposal) {
      if (proposal.successor !== successor || proposal.previousOperator !== item.value.venueOperator || item.grant) {
        throw new Conflict('Withdraw the existing operator proposal before proposing another successor');
      }
      return [];
    }
    const command = item.grant
      ? exercise(VenueDelegation, item.grant.contractId, 'VenueDelegation_ProposeSuccessor', { successor })
      : create(VenueDelegationProposal, {
          dvv: this.dvv,
          poolCid: item.poolId,
          previousOperator: item.value.venueOperator,
          successor,
        });
    return [configurationGuard(item), command];
  }

  private decisionCommand(item: SuccessionPool, action: Exclude<OperatorDecision, 'withdraw'>, actor: string): Command {
    const proposal = item.proposals[0];
    if (!proposal) throw new Conflict('Operator proposal is not active');
    if (actor !== proposal.successor) {
      throw new Conflict('This identity cannot decide the operator proposal');
    }
    if (action === 'accept' && (proposal.previousOperator !== item.value.venueOperator || item.grant)) {
      throw new Conflict('The proposal must replace the current operator after its delegation is revoked');
    }
    return exercise(
      VenueDelegationProposal,
      proposal.proposalId,
      DECISION_CHOICES[action],
      action === 'accept' ? { configCid: item.event.contractId } : {},
    );
  }

  /**
   * Reuses or creates the current operator's KYC attestation for this trader and pool, then grants
   * access. Attestations issued by earlier operators are excluded.
   */
  async approveAccess(poolId: string, trader: string, submission?: AccessSubmission): Promise<string> {
    const operator = await this.ledger.primaryParty();
    const { value } = await this.configuration(poolId);
    if (value.venueOperator !== operator) throw new Conflict('Only the current operator may approve access');
    const issue = async (commandId: string, template: DamlName, argument: Access | Attestation): Promise<string> => {
      const commands = [create(template, argument)];
      const tx = submission
        ? await submission.submit(commandId, commands)
        : await this.ledger.submit(commandId, operator, [], commands);
      const events = createdEvents(tx).filter((event) => isExactly(event.templateId, template));
      const [event] = events;
      if (
        events.length !== 1 ||
        !event ||
        event.signatories.length !== 1 ||
        event.signatories[0] !== operator ||
        !event.observers.includes(trader) ||
        !('pools' in argument
          ? sameAttestation(argument, attestation(event.createArgument))
          : sameAccess(argument, access(event.createArgument)))
      ) {
        throw new Error('Unexpected access approval transaction');
      }
      return event.contractId;
    };
    const attestations = await this.ledger.activeContracts(operator, KycAttestation);
    const existing = attestations.find((event) => {
      const value = attestation(event.createArgument);
      return (
        isExactly(event.templateId, KycAttestation) &&
        value.venueOperator === operator &&
        value.trader === trader &&
        value.pools.includes(poolId)
      );
    });
    const attestationId =
      existing?.contractId ??
      (await issue(submission?.attestationCommandId ?? randomUUID(), KycAttestation, {
        venueOperator: operator,
        trader,
        pools: [poolId],
      }));
    const accesses = await this.ledger.activeContracts(operator, PoolAccess);
    const grant = accesses.find((event) => {
      const value = access(event.createArgument);
      return (
        isExactly(event.templateId, PoolAccess) &&
        value.venueOperator === operator &&
        value.trader === trader &&
        value.poolCid === poolId &&
        value.attestationCid === attestationId
      );
    });
    return (
      grant?.contractId ??
      (await issue(submission?.accessCommandId ?? randomUUID(), PoolAccess, {
        venueOperator: operator,
        trader,
        poolCid: poolId,
        attestationCid: attestationId,
      }))
    );
  }
}
