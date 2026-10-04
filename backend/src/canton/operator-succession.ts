import { randomUUID } from 'node:crypto';
import type { GovernanceLedger, GovernancePool, OperatorDecision } from '../governance/ports.js';
import { Conflict } from '../platform/errors.js';
import { access, attestation, poolConfig, venueDelegation, type PoolConfigContract } from './contracts.js';
import { record, string } from './decode.js';
import { create, created, exercise, type Command, type CreatedEvent, type Ledger } from './ledger.js';
import { CantonOnboardingLedger } from './onboarding-ledger.js';
import {
  isExactly,
  KycAttestation,
  Pool,
  PoolAccess,
  PoolConfig,
  VenueDelegation,
  VenueDelegationProposal,
  type DamlName,
} from './packages.js';

interface Configuration {
  readonly poolId: string;
  readonly event: CreatedEvent;
  readonly value: PoolConfigContract;
}

interface SuccessionPool extends Configuration {
  readonly grant: CreatedEvent | undefined;
  readonly proposal: GovernancePool['proposal'];
}

const DECISION_CHOICES = {
  accept: 'VenueDelegationProposal_Accept',
  reject: 'VenueDelegationProposal_Reject',
  withdraw: 'VenueDelegationProposal_Withdraw',
};

/** Exact application contracts signed only by this venue's authority. */
async function ownedContracts(ledger: Ledger, dvv: string, template: DamlName, offset: bigint) {
  const events = (await ledger.activeContracts(dvv, template, offset)).filter(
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

async function configurationsAt(ledger: Ledger, dvv: string, offset: bigint): Promise<Configuration[]> {
  const [pools, configs] = await Promise.all([
    ownedContracts(ledger, dvv, Pool, offset),
    ownedContracts(ledger, dvv, PoolConfig, offset),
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

function sharedOperator(configurations: readonly Configuration[]): string | undefined {
  const operator = configurations[0]?.value.venueOperator;
  if (configurations.some((config) => config.value.venueOperator !== operator)) {
    throw new Conflict('Venue pools have different operators; complete their handover before resuming');
  }
  return operator;
}

/** Resolve the runtime identity from one ledger snapshot, including before the first pool exists. */
export async function currentOperatorParty(ledger: Ledger, dvv: string, fallback: string): Promise<string> {
  return sharedOperator(await configurationsAt(ledger, dvv, await ledger.ledgerEnd())) ?? fallback;
}

/** Administrative handover; the backend pause and cancellation sweep are kept outside the ledger. */
export class CantonOperatorSuccession implements GovernanceLedger {
  constructor(
    private readonly ledger: Ledger,
    private readonly dvv: string,
  ) {}

  async configuration(poolId: string) {
    const configurations = await configurationsAt(this.ledger, this.dvv, await this.ledger.ledgerEnd());
    const configuration = configurations.find((item) => item.poolId === poolId);
    if (!configuration) throw new Conflict('Pool does not belong to this DVV');
    return configuration;
  }

  async snapshot(): Promise<GovernancePool[]> {
    const pools = await this.readPools();
    sharedOperator(pools);
    return pools.map(({ poolId, value, proposal }) => ({ poolId, currentOperator: value.venueOperator, proposal }));
  }

  async propose(poolId: string, successor: string): Promise<string> {
    await this.requireAuthority();
    const item = (await this.readPools()).find((candidate) => candidate.poolId === poolId);
    if (!item) throw new Conflict('Pool does not belong to this DVV');
    const command = this.proposalCommand(item, successor);
    if (!command && item.proposal) return item.proposal.proposalId;
    if (!command) throw new Error('Operator proposal command is missing');
    const tx = await this.ledger.submit(randomUUID(), this.dvv, [], [command]);
    return created(tx, VenueDelegationProposal).contractId;
  }

  async proposeAll(successor: string): Promise<void> {
    await this.requireAuthority();
    const pools = await this.readPools();
    if (!sharedOperator(pools)) throw new Conflict('There are no pools to hand over');
    const commands = pools.flatMap((item) => {
      const command = this.proposalCommand(item, successor);
      return command ? [command] : [];
    });
    if (commands.length > 0) await this.ledger.submit(randomUUID(), this.dvv, [], commands);
  }

  async decide(proposalId: string, action: OperatorDecision): Promise<string> {
    const item = (await this.readPools()).find((candidate) => candidate.proposal?.proposalId === proposalId);
    if (!item) throw new Conflict('Operator proposal is not active');
    const actor = await this.ledger.primaryParty();
    const tx = await this.ledger.submit(randomUUID(), actor, [this.dvv], [this.decisionCommand(item, action, actor)]);
    return tx.updateId;
  }

  async decideAll(action: OperatorDecision): Promise<void> {
    const pools = await this.readPools();
    if (pools.length === 0 || pools.some((item) => !item.proposal)) {
      throw new Conflict('Every venue pool must have an active operator proposal');
    }
    sharedOperator(pools);
    const actor = await this.ledger.primaryParty();
    const commands = pools.map((item) => this.decisionCommand(item, action, actor));
    await this.ledger.submit(randomUUID(), actor, [this.dvv], commands);
  }

  private async requireAuthority(): Promise<void> {
    if ((await this.ledger.primaryParty()) !== this.dvv) {
      throw new Conflict('Only the DVV may propose an operator successor');
    }
  }

  private async readPools(): Promise<SuccessionPool[]> {
    const offset = await this.ledger.ledgerEnd();
    const [configurations, grants, proposals] = await Promise.all([
      configurationsAt(this.ledger, this.dvv, offset),
      ownedContracts(this.ledger, this.dvv, VenueDelegation, offset),
      ownedContracts(this.ledger, this.dvv, VenueDelegationProposal, offset),
    ]);
    return configurations.map((configuration) => {
      const currentGrants = grants.filter(
        (event) => venueDelegation(event.createArgument).poolCid === configuration.poolId,
      );
      if (currentGrants.length > 1) throw new Conflict('Pool has multiple delegations; revoke the extra grants first');
      const grant = currentGrants[0];
      if (grant && venueDelegation(grant.createArgument).venueOperator !== configuration.value.venueOperator) {
        throw new Conflict('Delegation differs from the current pool operator');
      }
      const currentProposals = proposals.filter(
        (event) => record(event.createArgument, 'operator proposal').poolCid === configuration.poolId,
      );
      if (currentProposals.length > 1)
        throw new Conflict('Pool has multiple operator proposals; withdraw the extras first');
      const event = currentProposals[0];
      const value = event ? record(event.createArgument, 'operator proposal') : undefined;
      return {
        ...configuration,
        grant,
        proposal:
          event && value
            ? {
                proposalId: event.contractId,
                previousOperator: string(value.previousOperator, 'proposal previous operator'),
                successor: string(value.successor, 'proposal successor'),
              }
            : null,
      };
    });
  }

  private proposalCommand(item: SuccessionPool, successor: string): Command | undefined {
    if (successor === this.dvv || successor === item.value.venueOperator) {
      throw new Conflict('The successor must differ from the DVV and current operator');
    }
    if (item.proposal) {
      if (
        item.proposal.successor !== successor ||
        item.proposal.previousOperator !== item.value.venueOperator ||
        item.grant
      ) {
        throw new Conflict('Withdraw the existing operator proposal before proposing another successor');
      }
      return undefined;
    }
    return item.grant
      ? exercise(VenueDelegation, item.grant.contractId, 'VenueDelegation_ProposeSuccessor', { successor })
      : create(VenueDelegationProposal, {
          dvv: this.dvv,
          poolCid: item.poolId,
          previousOperator: item.value.venueOperator,
          successor,
        });
  }

  private decisionCommand(item: SuccessionPool, action: OperatorDecision, actor: string): Command {
    const proposal = item.proposal;
    if (!proposal) throw new Conflict('Operator proposal is not active');
    if (actor !== (action === 'withdraw' ? this.dvv : proposal.successor)) {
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

  /** Explicit approval by the successor; an earlier operator's KYC is never inherited. */
  async approveAccess(poolId: string, trader: string): Promise<string> {
    const operator = await this.ledger.primaryParty();
    const { value } = await this.configuration(poolId);
    if (value.venueOperator !== operator) throw new Conflict('Only the current operator may approve access');
    const onboarding = new CantonOnboardingLedger(this.ledger);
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
    const attestationId = existing?.contractId ?? (await onboarding.attest(randomUUID(), trader, [poolId])).contractId;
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
    return grant?.contractId ?? (await onboarding.grantAccess(randomUUID(), trader, poolId, attestationId)).contractId;
  }
}
