import { requireRole, type Account } from '../iam/accounts.js';
import { AccessDenied, CodedFailure, Conflict, NotFound, Unavailable } from '../platform/errors.js';
import type { GovernanceLedger, GovernancePool, OperatorDecision } from './ports.js';
import type { GovernanceStore } from './store.js';

/**
 * Pauses known pools, then submits successor proposals and archives the operator's factories
 * atomically. A second snapshot pauses pools created since the first read and proposes any
 * handovers they still need.
 */
export async function proposeOperatorChange(
  store: GovernanceStore,
  ledger: GovernanceLedger,
  successor: string,
): Promise<void> {
  const pools = await ledger.snapshot();
  const [first] = pools;
  if (!first) throw new Conflict('There are no pools to transfer');
  if (pools.some((pool) => pool.currentOperator === successor)) throw new Conflict('Choose a different operator');
  await ledger.validateSuccessor(first, successor);
  await store.pause(pools);
  await ledger.proposeAll(successor);
  const added = (await ledger.snapshot()).filter((pool) => !pools.some((before) => before.poolId === pool.poolId));
  await store.pause(added.map((pool) => ({ ...pool, currentOperator: first.currentOperator })));
  if (added.some((pool) => pool.currentOperator !== successor && pool.proposal === null)) {
    await ledger.proposeAll(successor);
  }
}

/** Authorizes browser accounts before choosing the matching server-side ledger identity. */
export class GovernanceWorkflow {
  constructor(
    private readonly store: Pick<GovernanceStore, 'party' | 'catalog' | 'people' | 'pause'>,
    private readonly dvv: string,
    private readonly authority: GovernanceLedger,
    private readonly operators: ReadonlyMap<string, GovernanceLedger>,
    private readonly activeOperator: () => string,
    private readonly refreshOperator: (party: string) => Promise<void>,
    private readonly operatorReady: (operator: string) => boolean,
  ) {}

  async status(account: Account) {
    const party = await this.actor(account);
    const [pools, candidates] = await Promise.all([
      this.authority.status().then((pools) => this.store.catalog(pools)),
      this.store.people('OPERATOR'),
    ]);
    const ownsPool = pools.some((pool) => pool.currentOperator === party);
    const operating =
      account.role === 'OPERATOR' &&
      this.operatorReady(party) &&
      (ownsPool || (pools.length === 0 && party === this.activeOperator()));
    const traders = account.role === 'OPERATOR' && ownsPool ? await this.store.people('TRADER') : [];
    const visiblePools =
      account.role === 'DVV'
        ? pools
        : pools
            .filter(
              (pool) =>
                pool.currentOperator === party ||
                pool.proposal?.successor === party ||
                pool.lastDecision?.successor === party,
            )
            .map((pool) => ({
              ...pool,
              proposal: pool.proposal?.successor === party ? pool.proposal : null,
              lastDecision: pool.lastDecision?.successor === party ? pool.lastDecision : null,
            }));
    const participants = new Set([party, this.activeOperator()]);
    for (const pool of visiblePools) {
      participants.add(pool.currentOperator);
      if (pool.proposal) participants.add(pool.proposal.previousOperator);
      if (pool.lastDecision) participants.add(pool.lastDecision.previousOperator);
    }
    return {
      activeOperator: this.activeOperator(),
      operating,
      candidates: candidates.filter(
        (candidate) =>
          this.operators.has(candidate.partyId) && (account.role === 'DVV' || participants.has(candidate.partyId)),
      ),
      traders,
      pools: visiblePools.map((pool) => ({
        ...pool,
        operatorReady: this.operatorReady(pool.currentOperator),
      })),
    };
  }

  async propose(account: Account, poolId: string, successor: string): Promise<void> {
    requireRole(account, 'DVV');
    await this.actor(account);
    if (successor === this.dvv) throw new Conflict('Choose a party other than the DVV');
    if (!this.operators.has(successor)) throw new Conflict('Choose an available operator');
    const pool = await this.pool(poolId);
    if (pool.currentOperator === successor) throw new Conflict('Choose a different operator');
    await this.authority.validateSuccessor(pool, successor);
    await this.store.pause([pool]);
    await this.authority.propose(poolId, successor);
  }

  async decide(account: Account, poolId: string, action: OperatorDecision): Promise<void> {
    const party = await this.actor(account);
    if (action === 'withdraw') {
      requireRole(account, 'DVV');
      await this.pool(poolId);
      await this.authority.decide(poolId, action);
      return;
    }
    requireRole(account, 'OPERATOR');
    const ledger = this.operator(party);
    const pool = await this.pool(poolId);
    const accepted = action === 'accept' && pool.currentOperator === party && pool.proposal === null;
    if (!accepted) {
      if (!pool.proposal) throw new Conflict('No operator proposal is pending for this pool');
      if (pool.proposal.successor !== party)
        throw new CodedFailure(
          403,
          'NOMINATED_SUCCESSOR_REQUIRED',
          'Only the nominated successor may decide this pool succession',
        );
      await ledger.decide(poolId, action);
    }
    if (action === 'accept') {
      try {
        await this.refreshOperator(party);
        if (!this.operatorReady(party)) throw new Error('The selected operator is not ready');
      } catch (cause) {
        throw new Unavailable('The operator change was accepted. Activation is still retrying.', { cause });
      }
    }
  }

  async approveAccess(account: Account, poolId: string, trader: string): Promise<void> {
    requireRole(account, 'OPERATOR');
    const party = await this.actor(account);
    if ((await this.pool(poolId)).currentOperator !== party)
      throw new AccessDenied('Only the current pool operator may approve access');
    if (!this.operatorReady(party)) throw new Unavailable('The pool operator activation is still retrying.');
    const traders = await this.store.people('TRADER');
    if (!traders.some((candidate) => candidate.partyId === trader)) {
      throw new Conflict('Choose a trader with a confirmed party');
    }
    await this.operator(party).approveAccess(poolId, trader);
  }

  private async pool(poolId: string): Promise<GovernancePool> {
    const pool = (await this.authority.snapshot()).find((candidate) => candidate.poolId === poolId);
    if (!pool) throw new NotFound();
    return pool;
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
