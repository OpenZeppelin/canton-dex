import { randomUUID } from 'node:crypto';
import { sql, type Selectable } from 'kysely';
import type { CantonExternalParties } from '../canton/external-parties.js';
import type { OnboardingLedger } from '../canton/onboarding-ledger.js';
import { accountParty, requireRole } from '../iam/accounts.js';
import type { Caller } from '../iam/authentication.js';
import type { Db, OnboardingsTable } from '../platform/database.js';
import { HttpError, NotFound } from '../platform/errors.js';
import type { LedgerStep, Onboarding, ReviewDecision } from './model.js';
import { verifyTopology } from './signatures.js';
import { OnboardingStore, toOnboarding, type ReviewPool } from './store.js';

export type ExternalParties = Pick<CantonExternalParties, 'prepare' | 'allocate' | 'confirmed' | 'enableUser'>;
export type OnboardingIssuance = OnboardingLedger;

function owned(db: Db, id: string, caller: Caller) {
  requireRole(caller.account, 'TRADER');
  return db.selectFrom('onboardings').selectAll().where('id', '=', id).where('account_id', '=', caller.account.id);
}

function conflict(message: string): HttpError {
  return new HttpError(409, message);
}

function duplicate(error: unknown): boolean {
  return error instanceof Error && 'code' in error && error.code === '23505';
}

function requireApproval(current: Onboarding) {
  if (current.review?.decision !== 'APPROVED') throw conflict('The venue must approve this application first');
  return current.review;
}

/** Registers a trader's signed topology, then issues the reviewed pool grants in a single ledger transaction. */
export class OnboardingWorkflow {
  private readonly store: OnboardingStore;

  constructor(private readonly db: Db, private readonly parties: ExternalParties, private readonly ledger: OnboardingIssuance) {
    this.store = new OnboardingStore(db);
  }

  /** Saves the operator's decision and provisions each approved trader's own participant user. */
  review(id: string, caller: Caller, decision: ReviewDecision, operatorPools: () => Promise<readonly ReviewPool[]>) {
    return this.store.review(id, caller.account, decision, operatorPools, (trader) => this.parties.enableUser(caller, trader));
  }

  /** Creates the topology for the approved name and wallet key. An unsigned preparation expires in ten minutes. */
  prepare(id: string, caller: Caller, publicKey: string): Promise<Onboarding> {
    return this.db.transaction().execute(async (trx) => {
      const row = await owned(trx, id, caller).forUpdate().executeTakeFirst();
      if (!row) throw new NotFound();
      const current = toOnboarding(row);
      const review = requireApproval(current);
      const prior = current.party;
      if (prior && (prior.status !== 'PREPARED' || Date.parse(prior.expiresAt) > Date.now())) {
        if (prior.publicKey !== publicKey) throw conflict('A different wallet key is already prepared');
        return current;
      }
      const topology = await this.parties.prepare(caller, review.partyHint ?? current.suggestedPartyHint, publicKey);
      const updated = await trx.updateTable('onboardings').set({
        preparation_id: randomUUID(), topology: JSON.stringify(topology),
        preparation_expires_at: sql<string>`CURRENT_TIMESTAMP + interval '10 minutes'`,
      }).where('id', '=', id).returningAll().executeTakeFirstOrThrow();
      return toOnboarding(updated);
    });
  }

  /** Verifies the signature against the owner's stored topology before reserving the party or contacting Canton. */
  async submit(id: string, caller: Caller, submission: { preparationId: string; signature: string }): Promise<Onboarding> {
    try {
      await this.db.transaction().execute(async (trx) => {
        const row = await owned(trx, id, caller).forUpdate().executeTakeFirst();
        if (!row) throw new NotFound();
        const current = toOnboarding(row);
        requireApproval(current);
        const party = current.party;
        if (!party || party.preparationId !== submission.preparationId) throw conflict('This preparation is no longer current');
        if (party.status === 'PREPARED' && Date.parse(party.expiresAt) <= Date.now()) {
          throw conflict('The party preparation expired. Prepare it again before signing.');
        }
        verifyTopology(party, submission.signature);
        if (row.party_signature === null) {
          await trx.updateTable('onboardings').set({ party_signature: submission.signature }).where('id', '=', id).execute();
        }
      });
    } catch (error) {
      if (duplicate(error)) throw conflict('This party is already reserved for another application');
      throw error;
    }
    return this.getOwned(id, caller);
  }

  /** Returns the caller's application and reconciles a previously signed or issued command after a lost response. */
  async mine(caller: Caller): Promise<Onboarding | null> {
    const current = await this.store.mine(caller.account);
    return current ? this.advance(current, caller) : null;
  }

  /** Reads the owner's application, resuming the same signed registration or issuance attempt when necessary. */
  async getOwned(id: string, caller: Caller): Promise<Onboarding> {
    return this.advance(await this.store.getOwned(id, caller.account), caller);
  }

  private async advance(current: Onboarding, caller: Caller): Promise<Onboarding> {
    if (current.status === 'PARTY_SUBMITTING' || current.status === 'LEDGER_PENDING') {
      await this.db.transaction().execute(async (trx) => {
        const row = await owned(trx, current.id, caller).forUpdate().skipLocked().executeTakeFirst();
        if (!row || row.review_decision !== 'APPROVED' || row.party_signature === null || row.issuance_command_id !== null) return;
        const party = toOnboarding(row).party;
        if (!party) throw new Error('Missing signed party topology');
        if (!row.party_confirmed) {
          if (!await this.parties.confirmed(caller, party)) {
            await this.parties.allocate(caller, party, row.party_signature);
            if (!await this.parties.confirmed(caller, party)) return;
          }
          const bound = await trx.updateTable('accounts').set({ party_id: party.partyId })
            .where('id', '=', caller.account.id)
            .where((eb) => eb.or([eb('party_id', 'is', null), eb('party_id', '=', party.partyId)]))
            .returning('id').executeTakeFirst();
          if (!bound) throw conflict('This account already has a different party');
        }
        const offset = await this.ledger.ledgerEnd();
        if (!Number.isSafeInteger(offset) || offset < 0) throw new Error('Invalid issuance deduplication offset');
        await trx.updateTable('onboardings').set({
          party_confirmed: true, issuance_command_id: randomUUID(), issuance_begin_offset: String(offset),
        }).where('id', '=', current.id).execute();
      });
      current = await this.store.getOwned(current.id, caller.account);
    }
    if (current.status !== 'LEDGER_SUBMITTING') return current;
    await this.db.transaction().execute(async (trx) => {
      const row = await owned(trx, current.id, caller).forUpdate().skipLocked().executeTakeFirst();
      if (row?.ledger_steps === null && row.issuance_command_id !== null) await this.issue(trx, row);
    });
    return this.store.getOwned(current.id, caller.account);
  }

  private async issue(trx: Db, row: Selectable<OnboardingsTable>): Promise<void> {
    const current = toOnboarding(row);
    const review = requireApproval(current);
    const operator = await accountParty(trx, review.reviewedBy);
    const commandId = row.issuance_command_id;
    const offset = Number(row.issuance_begin_offset);
    if (!operator || !commandId || !current.party?.confirmed || row.issuance_begin_offset === null || !Number.isSafeInteger(offset)) {
      throw new Error('Incomplete ledger issuance claim');
    }
    try {
      const result = await this.ledger.issue(commandId, offset, operator, current.party.partyId, review.approvedPoolIds);
      const common = { status: 'CONFIRMED', commandId, updateId: result.updateId } as const;
      const steps: LedgerStep[] = [
        { ...common, key: 'attestation', issuer: operator, contractId: result.attestationId },
        ...result.grants.map((grant) => ({
          ...common, key: `access:${grant.poolId}`, issuer: grant.issuer, contractId: grant.contractId,
        })),
      ];
      await trx.updateTable('onboardings').set({ ledger_steps: JSON.stringify(steps) }).where('id', '=', row.id).execute();
    } catch (error) {
      if (!(error instanceof HttpError && error.code === 'REVIEW_AUTHORITY_CHANGED')) throw error;
      await trx.updateTable('onboardings').set({
        review_decision: null, reviewed_by: null, reviewed_at: null, approved_pools: '[]',
        issuance_command_id: null, issuance_begin_offset: null,
      }).where('id', '=', row.id).execute();
    }
  }
}
