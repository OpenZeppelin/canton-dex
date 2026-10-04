import { requireRole, type Account } from '../iam/accounts.js';
import { AccessDenied, Conflict, Unavailable } from '../platform/errors.js';
import type { GovernanceLedger, OperatorDecision } from './ports.js';
import type { GovernanceStore } from './store.js';

/** Authorizes browser accounts before choosing the matching server-side ledger identity. */
export class GovernanceWorkflow {
  constructor(
    private readonly store: GovernanceStore,
    private readonly dvv: string,
    private readonly authority: GovernanceLedger,
    private readonly operators: ReadonlyMap<string, GovernanceLedger>,
    private readonly activeOperator: () => string,
    private readonly refreshOperator: () => Promise<void>,
  ) {}

  async status(account: Account) {
    await this.actor(account);
    const [pools, candidates, traders] = await Promise.all([
      this.authority.snapshot().then((pools) => this.store.catalog(pools)),
      this.store.people('OPERATOR'),
      this.store.people('TRADER'),
    ]);
    return {
      activeOperator: this.activeOperator(),
      candidates: candidates.filter((candidate) => this.operators.has(candidate.partyId)),
      traders,
      pools,
    };
  }

  async propose(account: Account, successor: string): Promise<void> {
    requireRole(account, 'DVV');
    await this.actor(account);
    if (!this.operators.has(successor)) throw new Conflict('Choose a configured successor');
    const pools = await this.authority.snapshot();
    if (pools.length === 0) throw new Conflict('There are no pools to transfer');
    if (pools.some((pool) => pool.currentOperator === successor)) {
      throw new Conflict('Choose a different operator');
    }
    await this.store.pause(pools);
    await this.authority.proposeAll(successor);
  }

  async decide(account: Account, action: OperatorDecision): Promise<void> {
    const party = await this.actor(account);
    if (action === 'withdraw') {
      requireRole(account, 'DVV');
      await this.authority.decideAll(action);
      return;
    }
    requireRole(account, 'OPERATOR');
    const ledger = this.operator(party);
    const pools = await ledger.snapshot();
    const accepted =
      action === 'accept' &&
      pools.length > 0 &&
      pools.every((pool) => pool.currentOperator === party && pool.proposal === null);
    if (!accepted) await ledger.decideAll(action);
    if (action === 'accept') {
      try {
        await this.refreshOperator();
      } catch (cause) {
        throw new Unavailable('The operator change was accepted. Activation is still retrying.', { cause });
      }
    }
  }

  async approveAccess(account: Account, poolId: string, trader: string): Promise<void> {
    requireRole(account, 'OPERATOR');
    const party = await this.actor(account);
    if (party !== this.activeOperator()) throw new AccessDenied('Only the active operator may approve access');
    const traders = await this.store.people('TRADER');
    if (!traders.some((candidate) => candidate.partyId === trader)) {
      throw new Conflict('Choose a trader with a confirmed party');
    }
    await this.operator(party).approveAccess(poolId, trader);
  }

  private operator(party: string): GovernanceLedger {
    const ledger = this.operators.get(party);
    if (!ledger) throw new AccessDenied('The account has no operator identity');
    return ledger;
  }

  private async actor(account: Account): Promise<string> {
    const party = await this.store.party(account.id);
    if (party === null) throw new AccessDenied('The account has no confirmed party');
    if (account.role === 'DVV' && party === this.dvv) return party;
    if (account.role === 'OPERATOR' && this.operators.has(party)) return party;
    throw new AccessDenied('The account has no governance authority');
  }
}
