import { ALLOCATION_INTERFACE_ID } from '@canton-dex/shared';
import { scanHistory } from '../canton/history.js';
import type { Transaction } from '../canton/ledger.js';
import type { Db } from '../platform/database.js';
import type { PollingServices } from '../settlements/polling.js';
import { loadPackages } from './packages.js';
import { acceptChoice, verifyPoolCreation } from './pool-authority.js';
import { operatorLedger } from './pools.js';
import {
  allocationFactory,
  findProposalCid,
  getSeedAllocations,
  hasSeedRecovery,
  loadSeedAvailability,
  withdrawChoice,
} from './seed.js';
import { listUnresolvedProposals, saveProposalProgress, type ProposalProgress, type ProposalRow } from './store.js';

const rejectChoice = 'PoolProposal_Reject';
const archiveChoice = 'Archive';
const pollIntervalMs = 5_000;

export async function findProposalClosure(tx: Transaction, row: ProposalRow, proposalCid: string) {
  const { proposal } = await loadPackages();
  const { operator, dvv } = row.terms;
  for (const event of tx.events) {
    if (!('ExercisedEvent' in event)) continue;
    const { contractId, templateId, choice, consuming, actingParties } = event.ExercisedEvent;
    if (contractId !== proposalCid || templateId !== proposal.id || !consuming) continue;
    if (choice === acceptChoice) {
      const creation = await verifyPoolCreation(tx, {
        ...row.terms,
        requestId: row.request_id,
        provider: operator,
        proposalCid,
      });
      return { status: 'CREATED', creation: JSON.stringify(creation) } as const;
    }
    if (actingParties.length === 1) {
      if (choice === rejectChoice && actingParties[0] === dvv) return { status: 'REJECTED' } as const;
      if ((choice === withdrawChoice || choice === archiveChoice) && actingParties[0] === operator)
        return { status: 'WITHDRAWN' } as const;
    }
    throw new Error('Unexpected pool proposal closure');
  }
}

/** What one pass found: changes it saved, or nothing new up to the offset a later pass can resume from. */
type ReconciliationOutcome =
  | { outcome: 'saved' }
  | { outcome: 'unchanged'; scannedUntil: number }
  | { outcome: 'waiting' };

/** Read only as the provider. A DVV decision is identified by the consumed proposal, even for an external submission. */
async function reconcileProposal(
  db: Db,
  row: ProposalRow & { revision: string },
  offset?: number,
): Promise<ReconciliationOutcome> {
  const { terms, seed_command: seed, proposal_command: publication } = row;
  const { factory, proposal, pool, config, state, receipt } = await loadPackages();
  const templates = [factory, proposal, pool, config, state, receipt].map((t) => t.query);
  const begin = offset ?? (row.proposal_cid && publication ? publication.beginOffset : seed.beginOffset);
  const changes: ProposalProgress = {};
  // Absence can close an unpublished request only after a scan started past the last possible record time.
  const needsExpiry = row.status === 'PENDING' || (!row.status && !row.command_rejected);
  const expired =
    needsExpiry && (await loadSeedAvailability(terms.settlementDeadline).catch(() => undefined))?.canRecover;
  const fundingCheck = { pending: false };
  const history = await scanHistory(
    operatorLedger,
    begin,
    () => ({ scope: 'parties', parties: [terms.operator] }),
    templates,
    () => undefined,
    {
      interfaces: [allocationFactory.query, ALLOCATION_INTERFACE_ID],
      async savePage(_begin, _end, transactions) {
        for (const tx of transactions) {
          if (!row.command_rejected && tx.commandId === seed.commandId) {
            const funding = getSeedAllocations(tx, terms);
            if (!row.base_allocation_cid && funding.baseAllocation)
              changes.base_allocation_cid = funding.baseAllocation;
            if (!row.quote_allocation_cid && funding.quoteAllocation)
              changes.quote_allocation_cid = funding.quoteAllocation;
            if (funding.outcome === 'rejected') changes.command_rejected = true;
            fundingCheck.pending = funding.outcome === 'pending';
          }
          if (publication && tx.commandId === publication.commandId && !row.proposal_cid) {
            const cid = await findProposalCid(tx, terms);
            if (!cid) throw new Error('Cannot verify the published pool proposal');
            changes.proposal_cid = cid;
            changes.status = 'PENDING';
          }
          const proposalCid = changes.proposal_cid ?? row.proposal_cid;
          if (proposalCid && (!row.status || row.status === 'PENDING' || row.status === 'EXPIRED'))
            Object.assign(changes, await findProposalClosure(tx, row, proposalCid));
          for (const side of ['base', 'quote'] as const) {
            const cid = changes[`${side}_allocation_cid`] ?? row[`${side}_allocation_cid`];
            if (cid && !row[`${side}_recovery_update_id`] && hasSeedRecovery(tx, terms, cid))
              changes[`${side}_recovery_update_id`] = tx.updateId;
          }
        }
      },
    },
  );
  const status = changes.status ?? row.status;
  if (expired && history.outcome === 'absent' && !fundingCheck.pending) {
    if (status === 'PENDING') changes.status = 'EXPIRED';
    if (!status && !row.command_rejected) changes.command_rejected = true;
  } else if (expired && history.outcome === 'incomplete' && status === 'PENDING' && row.proposal_cid) {
    const active = await operatorLedger.listContracts(terms.operator, [proposal]);
    if (active.some(({ contractId }) => contractId === row.proposal_cid)) changes.status = 'EXPIRED';
  }
  if (Object.keys(changes).length) {
    await saveProposalProgress(db, row.request_id, changes, row.revision);
    return { outcome: 'saved' };
  }
  // A pending funding or an incomplete history must be scanned again from the start.
  if (!fundingCheck.pending && history.outcome === 'absent') return { outcome: 'unchanged', scannedUntil: history.end };
  return { outcome: 'waiting' };
}

export async function reconcilePoolProposals(
  db: Db,
  onError: (error: unknown, requestId: string) => void,
  offsets = new Map<string, number>(),
) {
  const rows = await listUnresolvedProposals(db, operatorLedger.identity.userId);
  // Only reuse a completed scan while the same request revision is still open.
  const previous = new Map(offsets);
  offsets.clear();
  for (const row of rows) {
    const key = `${row.request_id}:${row.revision}`;
    try {
      const result = await reconcileProposal(db, row, previous.get(key));
      if (result.outcome === 'unchanged') offsets.set(key, result.scannedUntil);
    } catch (error) {
      onError(error, row.request_id);
    }
  }
}

export function startProposalReconciliation({ db, log }: Pick<PollingServices, 'db' | 'log'>) {
  const onError = (err: unknown, requestId?: string) => {
    log.error({ err, requestId }, 'Pool proposal reconciliation failed');
  };
  const offsets = new Map<string, number>();
  let running: Promise<void> | undefined;
  function pollProposals() {
    running ??= reconcilePoolProposals(db, onError, offsets)
      .catch(onError)
      .finally(() => {
        running = undefined;
      });
  }
  const timer = setInterval(pollProposals, pollIntervalMs);
  return async () => {
    clearInterval(timer);
    await running;
  };
}
