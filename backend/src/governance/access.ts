import { Mutex } from 'async-mutex';
import type { FastifyBaseLogger } from 'fastify';
import { requireRole, type Account } from '../iam/accounts.js';
import { AccessDenied, Conflict, NotFound } from '../platform/errors.js';

export type AccessRequestStatus = 'PENDING' | 'APPROVING' | 'APPROVED' | 'REJECTED' | 'FAILED';

export interface AccessRequest {
  readonly error?: string;
  readonly id: string;
  readonly poolId: string;
  readonly trader: string;
  readonly displayName: string;
  readonly status: AccessRequestStatus;
  readonly createdAt: string;
  readonly updatedAt: string;
}

export interface AccessApproval extends AccessRequest {
  readonly operator: string;
  readonly attestationCommandId: string;
  readonly accessCommandId: string;
  readonly beginOffset: bigint;
}

/** Reads access and operator snapshots from the ledger and submits persisted access approvals. */
export interface PoolAccessLedger {
  /**
   * Checks each requested active pool for the trader's access grant from its current operator and
   * that operator's linked active KYC attestation. Reads all contracts at one ledger offset.
   */
  current(trader: string, poolIds: readonly string[]): Promise<ReadonlyMap<string, boolean>>;
  /** Resolve every requested pool at one offset; missing pools fail the entire read. */
  poolOperators(poolIds: readonly string[]): Promise<ReadonlyMap<string, string>>;
  operator(poolId: string): Promise<string>;
  offset(): Promise<bigint>;
  approve(request: AccessApproval): Promise<void>;
}

export class AccessApprovalFailed extends Error {}

export class AccessApprovalObsolete extends AccessApprovalFailed {
  constructor() {
    super('The reviewing operator changed. Request access again.');
  }
}

export interface AccessProgress {
  party(accountId: string): Promise<string | null>;
  trader(accountId: string): Promise<string | null>;
  pools(): Promise<string[]>;
  list(accountId?: string): Promise<AccessRequest[]>;
  request(account: Account, poolId: string, trader: string): Promise<AccessRequest>;
  get(id: string): Promise<AccessRequest>;
  decide(id: string, action: 'approve' | 'reject', operator: string, offset: bigint): Promise<AccessRequest>;
  pending(): Promise<AccessApproval[]>;
  finish(id: string, status: 'APPROVED' | 'FAILED', error?: string): Promise<void>;
}

/** Submits and recovers ledger grants only after persisting an operator approval of a trader request. */
export class PoolAccessWorkflow {
  private readonly reconciliation = new Mutex();

  constructor(
    private readonly store: AccessProgress,
    private readonly ledger: PoolAccessLedger,
    private readonly isOperatorReady: (party: string) => boolean,
    private readonly log: Pick<FastifyBaseLogger, 'warn'>,
  ) {}

  async access(account: Account) {
    requireRole(account, 'TRADER');
    const [party, pools, requests] = await Promise.all([
      this.store.party(account.id),
      this.store.pools(),
      this.store.list(account.id),
    ]);
    const access = party === null ? new Map<string, boolean>() : await this.ledger.current(party, pools);
    return pools.map((poolId) => ({
      poolId,
      hasAccess: access.get(poolId) ?? false,
      request: requests.find((request) => request.poolId === poolId) ?? null,
    }));
  }

  async request(account: Account, poolId: string): Promise<AccessRequest> {
    requireRole(account, 'TRADER');
    const trader = await this.store.trader(account.id);
    if (trader === null) throw new Conflict('Complete onboarding before requesting pool access');
    if (!(await this.store.pools()).includes(poolId)) throw new NotFound();
    if ((await this.ledger.current(trader, [poolId])).get(poolId))
      throw new Conflict('You already have access to this pool');
    return this.store.request(account, poolId, trader);
  }

  async requests(account: Account): Promise<AccessRequest[]> {
    const operator = await this.operator(account);
    const requests = await this.store.list();
    const poolOperators = await this.ledger.poolOperators([...new Set(requests.map((request) => request.poolId))]);
    return requests.filter((request) => poolOperators.get(request.poolId) === operator);
  }

  async decide(account: Account, id: string, action: 'approve' | 'reject'): Promise<AccessRequest> {
    const operator = await this.operator(account);
    const request = await this.store.get(id);
    if ((await this.ledger.operator(request.poolId)) !== operator) {
      throw new AccessDenied('Only the current pool operator may decide access');
    }
    return this.store.decide(id, action, operator, await this.ledger.offset());
  }

  reconcile(): Promise<void> {
    return this.reconciliation.runExclusive(async () => {
      for (const request of await this.store.pending()) {
        try {
          await this.ledger.approve(request);
          await this.store.finish(request.id, 'APPROVED');
        } catch (error) {
          if (error instanceof AccessApprovalFailed) await this.store.finish(request.id, 'FAILED', error.message);
          else this.log.warn({ err: error, request: request.id }, 'Pool access approval is awaiting confirmation');
        }
      }
    });
  }

  private async operator(account: Account): Promise<string> {
    requireRole(account, 'OPERATOR');
    const party = await this.store.party(account.id);
    if (party === null || !this.isOperatorReady(party))
      throw new AccessDenied('The account has no configured operator identity');
    return party;
  }
}
