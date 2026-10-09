import {
  AccessApprovalFailed,
  AccessApprovalObsolete,
  type AccessApproval,
  type PoolAccessLedger,
} from '../governance/access.js';
import { Conflict } from '../platform/errors.js';
import { access, attestation, sameAccess } from './contracts.js';
import { record } from './decode.js';
import { currentPoolAccess } from './pools.js';
import { createdEvents, type Ledger } from './ledger.js';
import { OperatorCommands, PreparationFailed } from './operator-commands.js';
import { CantonOperatorSuccession, venueConfigurations } from './operator-succession.js';
import { isExactly, KycAttestation, PoolAccess } from './packages.js';
import type { CommandJournal } from '../operations/commands.js';
import type { FastifyBaseLogger } from 'fastify';

/**
 * Reads current pool access from active KYC and access contracts. Approvals use the reviewing
 * operator's command journal and require current pool ownership before new work is submitted.
 */
export class CantonPoolAccess implements PoolAccessLedger {
  constructor(
    private readonly authority: Ledger,
    private readonly dvv: string,
    private readonly operators: ReadonlyMap<string, Ledger>,
    private readonly commands: CommandJournal,
    private readonly log: Pick<FastifyBaseLogger, 'warn'>,
  ) {}

  offset(): Promise<bigint> {
    return this.authority.ledgerEnd();
  }

  async operator(poolId: string): Promise<string> {
    const operator = (await this.poolOperators([poolId])).get(poolId);
    if (operator === undefined) throw new Conflict('The pool is no longer active');
    return operator;
  }

  async poolOperators(poolIds: readonly string[]): Promise<ReadonlyMap<string, string>> {
    if (poolIds.length === 0) return new Map();
    const configs = await venueConfigurations(this.authority, this.dvv, await this.offset());
    const operators = new Map(configs.map((config) => [config.poolId, config.value.venueOperator]));
    const requested = new Map<string, string>();
    for (const poolId of poolIds) {
      const operator = operators.get(poolId);
      if (operator === undefined) throw new Conflict('The pool is no longer active');
      requested.set(poolId, operator);
    }
    return requested;
  }

  async current(trader: string, poolIds: readonly string[]): Promise<ReadonlyMap<string, boolean>> {
    const offset = await this.offset();
    const configs = await venueConfigurations(this.authority, this.dvv, offset);
    const result = new Map<string, boolean>();
    for (const operator of new Set(
      configs.filter((config) => poolIds.includes(config.poolId)).map((config) => config.value.venueOperator),
    )) {
      const ledger = this.operators.get(operator);
      if (!ledger) throw new Error('Pool operator has no configured ledger identity');
      const [grants, attestations] = await Promise.all([
        ledger.activeContracts(operator, PoolAccess, offset),
        ledger.activeContracts(operator, KycAttestation, offset),
      ]);
      for (const config of configs.filter(
        (config) => config.value.venueOperator === operator && poolIds.includes(config.poolId),
      )) {
        result.set(
          config.poolId,
          currentPoolAccess(grants, attestations, trader, operator, config.poolId) !== undefined,
        );
      }
    }
    return result;
  }

  async approve(request: AccessApproval): Promise<void> {
    const ledger = this.operators.get(request.operator);
    if (!ledger) throw new Error('Access reviewer has no configured ledger identity');
    const history = await ledger.transactions(request.beginOffset, request.operator);
    // The grant's creation confirms this approval even if the grant was later revoked.
    if (
      history.some(
        (tx) =>
          tx.commandId === request.accessCommandId &&
          createdEvents(tx).some((event) => {
            if (!isExactly(event.templateId, PoolAccess)) return false;
            const grant = access(event.createArgument);
            return (
              grant.trader === request.trader &&
              grant.poolCid === request.poolId &&
              grant.venueOperator === request.operator
            );
          }),
      )
    )
      return;
    if ((await this.operator(request.poolId)) !== request.operator) throw new AccessApprovalObsolete();
    if ((await this.current(request.trader, [request.poolId])).get(request.poolId)) return;
    const commands = new OperatorCommands(ledger, this.commands, this.log);
    try {
      const saved = await commands.find(request.accessCommandId, 'pool-access');
      const active = await ledger.activeContracts(request.operator, KycAttestation);
      if (saved) {
        const expected = access(record(saved.commands[0]?.CreateCommand, 'saved access command').createArguments);
        const kyc = active.find(
          (event) => isExactly(event.templateId, KycAttestation) && event.contractId === expected.attestationCid,
        );
        if (!kyc) throw new AccessApprovalFailed('KYC was revoked before access was granted. Request access again.');
        const value = attestation(kyc.createArgument);
        if (
          value.trader !== request.trader ||
          value.venueOperator !== request.operator ||
          !value.pools.includes(request.poolId)
        ) {
          throw new Error('Stored access approval KYC differs from the request');
        }
        const tx = await ledger.submitStored(saved);
        if (
          !createdEvents(tx).some(
            (event) => isExactly(event.templateId, PoolAccess) && sameAccess(access(event.createArgument), expected),
          )
        ) {
          throw new Error('Unexpected access approval transaction');
        }
        return;
      }
      const issued = history
        .filter((tx) => tx.commandId === request.attestationCommandId)
        .flatMap(createdEvents)
        .filter((event) => isExactly(event.templateId, KycAttestation));
      if (issued.some((event) => !active.some((current) => current.contractId === event.contractId))) {
        throw new AccessApprovalFailed('KYC was revoked before access was granted. Request access again.');
      }
      await commands.find(request.attestationCommandId, 'pool-access');
      await new CantonOperatorSuccession(ledger, this.dvv).approveAccess(request.poolId, request.trader, {
        ...request,
        submit: (commandId, payload) =>
          commands.submit(commandId, 'pool-access', () =>
            Promise.resolve(ledger.storedCommands(commandId, request.operator, [], payload, request.beginOffset, [])),
          ),
      });
    } catch (error) {
      if (error instanceof PreparationFailed)
        throw new AccessApprovalFailed('The access approval could not be prepared. Request access again.');
      throw error;
    }
  }
}
