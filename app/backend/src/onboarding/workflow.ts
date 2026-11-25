import { randomUUID } from 'node:crypto';
import type { FastifyBaseLogger } from 'fastify';
import type { Selectable } from 'kysely';
import type { CantonExternalParties } from '../canton/external-parties.js';
import type { Issuance, OnboardingLedger } from '../canton/onboarding-ledger.js';
import { accountParty, requireRole } from '../iam/accounts.js';
import type { Caller } from '../iam/authentication.js';
import type { Db, OnboardingsTable } from '../platform/database.js';
import { HttpError, NotFound } from '../platform/errors.js';
import type { LedgerStep, Onboarding, ReviewDecision } from './model.js';
import { verifyTopology } from './signatures.js';
import { toOnboarding, type OnboardingStore, type ReviewPool } from './store.js';

export type ExternalParties = Pick<CantonExternalParties, 'prepare' | 'allocate' | 'confirmed' | 'enableUser'>;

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
  constructor(
    private readonly db: Db,
    private readonly parties: ExternalParties,
    private readonly ledger: OnboardingLedger,
    private readonly store: OnboardingStore,
    private readonly log?: Pick<FastifyBaseLogger, 'warn'>,
  ) {}

  /** Saves the authenticated operator's decision after checking the pools they may approve. */
  review(id: string, caller: Caller, decision: ReviewDecision, operatorPools: () => Promise<readonly ReviewPool[]>) {
    return this.store.review(id, caller.account, decision, operatorPools);
  }

  /** Creates the topology for the approved name and wallet key. An unsigned preparation expires in ten minutes. */
  async prepare(id: string, caller: Caller, publicKey: string): Promise<Onboarding> {
    const row = await owned(this.db, id, caller).executeTakeFirst();
    if (!row) throw new NotFound();
    const current = toOnboarding(row);
    const review = requireApproval(current);
    const prior = current.party;
    if (prior && prior.status !== 'REJECTED' && (prior.status !== 'PREPARED' || Date.parse(prior.expiresAt) > Date.now())) {
      if (prior.publicKey !== publicKey) throw conflict('A different wallet key is already prepared');
      return current;
    }
    await this.parties.enableUser(caller.account);
    const topology = await this.parties.prepare(caller, review.partyHint ?? current.suggestedPartyHint, publicKey);
    const updated = await this.db.updateTable('onboardings').set({
      preparation_id: randomUUID(), topology: JSON.stringify(topology), registration_failure: null,
      preparation_expires_at: new Date(Date.now() + 10 * 60_000).toISOString(),
    }).where('id', '=', id).where('party_signature', 'is', null).where('review_decision', '=', 'APPROVED')
      .where('reviewed_at', '=', row.reviewed_at)
      .where('preparation_id', row.preparation_id === null ? 'is' : '=', row.preparation_id)
      .returningAll().executeTakeFirst();
    if (updated) return toOnboarding(updated);
    const winner = await this.store.getOwned(id, caller.account);
    requireApproval(winner);
    if (winner.party?.publicKey !== publicKey) throw conflict('Another request changed this preparation');
    return winner;
  }

  /** Accepts the original signature, or explicitly retries the exact claim already saved for this preparation. */
  async submit(id: string, caller: Caller, submission: { preparationId: string; signature?: string }): Promise<Onboarding> {
    let attempt: number | undefined;
    try {
      await this.db.transaction().execute(async (trx) => {
        const row = await owned(trx, id, caller).forUpdate().executeTakeFirst();
        if (!row) throw new NotFound();
        const current = toOnboarding(row);
        requireApproval(current);
        const party = current.party;
        if (!party || party.preparationId !== submission.preparationId) throw conflict('This preparation is no longer current');
        if (party.status === 'CONFLICT' || party.status === 'REJECTED') throw conflict('This party preparation was rejected');
        if (party.status === 'PREPARED' && Date.parse(party.expiresAt) <= Date.now()) {
          throw conflict('The party preparation expired. Prepare it again before signing.');
        }
        if (submission.signature) verifyTopology(party, submission.signature);
        if (party.status === 'CONFIRMED' || party.status === 'SUBMITTING') return;
        const signature = row.party_signature ?? submission.signature;
        if (!signature) throw new HttpError(400, 'Sign the prepared topology before submitting it');
        // A legacy signed row may already have reached Canton before its server restarted.
        attempt = row.party_signature === null ? 1 : (row.registration_attempts ?? 1) + 1;
        await trx.updateTable('onboardings').set({
          party_signature: signature, registration_attempts: attempt, registration_failure: null,
        }).where('id', '=', id).execute();
      });
    } catch (error) {
      if (duplicate(error)) throw conflict('This party is already reserved for another application');
      throw error;
    }
    return this.advance(await this.store.getOwned(id, caller.account), caller, attempt, submission.preparationId);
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

  private async advance(current: Onboarding, caller: Caller, attempt?: number, preparationId?: string): Promise<Onboarding> {
    if (!['PARTY_SUBMITTING', 'PARTY_UNRESOLVED', 'LEDGER_PENDING', 'LEDGER_SUBMITTING', 'LEDGER_UNRESOLVED'].includes(current.status)) {
      return current;
    }
    let row = await owned(this.db, current.id, caller).executeTakeFirstOrThrow();
    if (!row.party_confirmed && row.party_signature && row.preparation_id && row.review_decision === 'APPROVED') {
      const dispatch = preparationId === row.preparation_id && attempt === row.registration_attempts ? attempt : undefined;
      await this.register(caller, row, dispatch);
      row = await owned(this.db, current.id, caller).executeTakeFirstOrThrow();
    }
    if (!row.party_confirmed || row.review_decision !== 'APPROVED' || row.ledger_steps) return toOnboarding(row);

    let dispatch = preparationId === row.preparation_id;
    if (!row.issuance_command_id) {
      const pending = this.db.updateTable('onboardings').where('id', '=', row.id).where('issuance_command_id', 'is', null)
        .where('review_decision', '=', 'APPROVED').where('reviewed_at', '=', row.reviewed_at);
      let offset: number;
      try {
        offset = await this.ledger.ledgerEnd();
      } catch (error) {
        this.warn(row.id, 'Capturing the issuance offset', error);
        await pending.set({ issuance_unresolved: true }).execute();
        return this.store.getOwned(row.id, caller.account);
      }
      if (!Number.isSafeInteger(offset) || offset < 0) throw new Error('Invalid issuance deduplication offset');
      const claimed = await pending.set({
        issuance_command_id: randomUUID(), issuance_begin_offset: String(offset), issuance_unresolved: false,
      }).returningAll().executeTakeFirst();
      if (!claimed) return this.store.getOwned(row.id, caller.account);
      row = claimed;
      dispatch = true;
    }
    await this.issue(row, dispatch);
    return this.store.getOwned(row.id, caller.account);
  }

  /** Polls only read evidence. A claimant can dispatch the exact signed topology saved before its first attempt. */
  private async register(caller: Caller, row: Selectable<OnboardingsTable>, attempt?: number): Promise<void> {
    const party = toOnboarding(row).party;
    if (!party || !row.party_signature) throw new Error('Missing signed party topology');
    if (party.status === 'CONFLICT' || party.status === 'REJECTED') return;
    // Compare-and-set the attempt so late errors cannot undo confirmation or release a retried claim.
    const pending = this.db.updateTable('onboardings').where('id', '=', row.id).where('preparation_id', '=', party.preparationId)
      .where('party_confirmed', '=', false).where('party_signature', 'is not', null)
      .where('registration_attempts', row.registration_attempts === null ? 'is' : '=', row.registration_attempts)
      .where((eb) => eb.or([eb('registration_failure', 'is', null), eb('registration_failure', '=', 'UNRESOLVED')]));
    let allocating = false;
    try {
      let confirmed = await this.parties.confirmed(caller, party);
      if (!confirmed && attempt !== undefined) {
        allocating = true;
        await this.parties.allocate(caller, party, row.party_signature);
        allocating = false;
        confirmed = await this.parties.confirmed(caller, party);
      }
      if (!confirmed) {
        await pending.set({ registration_failure: 'UNRESOLVED' }).execute();
        return;
      }
    } catch (error) {
      this.warn(row.id, 'Confirming party registration', error);
      if (allocating && attempt === 1 && error instanceof HttpError && error.code === 'PARTY_ALLOCATION_REJECTED') {
        await pending.set({ registration_failure: 'REJECTED', party_signature: null, registration_attempts: null }).execute();
      } else if (error instanceof HttpError && error.code === 'PARTY_TOPOLOGY_CHANGED') {
        await pending.set({ registration_failure: 'CONFLICT' }).execute();
      } else {
        await pending.set({ registration_failure: 'UNRESOLVED' }).execute();
      }
      return;
    }
    await this.db.transaction().execute(async (trx) => {
      const confirmed = await trx.updateTable('onboardings').set({ party_confirmed: true, registration_failure: null })
        .where('id', '=', row.id).where('preparation_id', '=', party.preparationId).where('party_confirmed', '=', false)
        .where('party_signature', 'is not', null)
        .where((eb) => eb.or([eb('registration_failure', 'is', null), eb('registration_failure', '=', 'UNRESOLVED')]))
        .returning('id').executeTakeFirst();
      if (!confirmed) return;
      const bound = await trx.updateTable('accounts').set({ party_id: party.partyId }).where('id', '=', caller.account.id)
        .where((eb) => eb.or([eb('party_id', 'is', null), eb('party_id', '=', party.partyId)]))
        .returning('id').executeTakeFirst();
      if (!bound) throw conflict('This account already has a different party');
    });
  }

  private warn(onboardingId: string, operation: string, error: unknown) {
    this.log?.warn({ onboardingId, operation, code: error instanceof HttpError ? error.code : undefined }, 'Onboarding needs reconciliation');
  }

  private async issue(row: Selectable<OnboardingsTable>, dispatch: boolean): Promise<void> {
    const current = toOnboarding(row);
    const review = requireApproval(current);
    const operator = await accountParty(this.db, review.reviewedBy);
    const commandId = row.issuance_command_id;
    const offset = Number(row.issuance_begin_offset);
    if (!operator || !commandId || !current.party?.confirmed || row.issuance_begin_offset === null || !Number.isSafeInteger(offset)) {
      throw new Error('Incomplete ledger issuance claim');
    }
    const pending = this.db.updateTable('onboardings').where('id', '=', row.id)
      .where('issuance_command_id', '=', commandId).where('ledger_steps', 'is', null);
    let result: Issuance | undefined;
    try {
      result = dispatch
        ? await this.ledger.issue(commandId, offset, operator, current.party.partyId, review.approvedPoolIds, async (through) => {
          if (!Number.isSafeInteger(through) || through < offset) throw new Error('Invalid checked issuance offset');
          const saved = await pending.where('issuance_begin_offset', '<=', String(through))
            .set({ issuance_begin_offset: String(through) }).returning('id').executeTakeFirst();
          if (!saved) throw conflict('This issuance claim has changed');
        })
        : await this.ledger.recover(commandId, offset, operator, current.party.partyId, review.approvedPoolIds);
    } catch (error) {
      if (error instanceof HttpError && error.code === 'REVIEW_AUTHORITY_CHANGED') {
        await pending.set({
          review_decision: null, reviewed_by: null, reviewed_at: null, approved_pools: '[]',
          issuance_command_id: null, issuance_begin_offset: null, issuance_unresolved: false,
        }).execute();
        return;
      }
      this.warn(row.id, 'Confirming pool access', error);
    }
    if (!result?.attestationId) {
      await pending.set({ issuance_unresolved: true }).execute();
      return;
    }
    const confirmed = { status: 'CONFIRMED', commandId, updateId: result.updateId } as const;
    const steps: LedgerStep[] = [
      { ...confirmed, key: 'attestation', issuer: operator, contractId: result.attestationId },
      ...result.grants.map((grant) => ({
        ...confirmed, key: `access:${grant.poolId}`, issuer: grant.issuer, contractId: grant.contractId,
      })),
    ];
    await pending.set({ ledger_steps: JSON.stringify(steps), issuance_unresolved: false }).execute();
  }
}
