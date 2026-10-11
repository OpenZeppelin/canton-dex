import { randomUUID } from 'node:crypto';
import { sql, type Selectable } from 'kysely';
import { Value } from 'typebox/value';
import { requireRole, type Account } from '../iam/accounts.js';
import type { PartyStatus } from '../onboarding/model.js';
import type { Db, DevFaucetClaimsTable } from '../platform/database.js';
import { numericUnits, trimmedText } from '../platform/decimal.js';
import { Conflict } from '../platform/errors.js';
import { isoInstant } from '../platform/time.js';
import { stored, storedInt, storedList, storedObject, storedText } from '../platform/stored.js';
import {
  Instrument,
  type Amount,
  type Claim,
  type Confirmation,
  type Prepared,
  type Registry,
  type Signer,
  type TestToken,
} from './model.js';
import type { TokenProgress } from './ports.js';

const IN_FLIGHT = ['SUBMITTING', 'UNRESOLVED'] as const;
const CLAIM_AMOUNTS = storedList(
  storedObject({ instrument: Instrument, symbol: storedText, decimals: storedInt, amount: storedText }),
);

function present<T>(value: T | null, column: string): T {
  if (value === null) throw new Error(`Stored faucet claim has no ${column}`);
  return value;
}

function toClaim(row: Selectable<DevFaucetClaimsTable>): Claim {
  const prepared: Prepared | null =
    row.expires_at === null
      ? null
      : {
          preparedTransaction: present(row.prepared_transaction, 'prepared_transaction'),
          preparedTransactionHash: present(row.prepared_hash, 'prepared_hash'),
          hashingSchemeVersion: present(row.hashing_scheme_version, 'hashing_scheme_version'),
          expiresAt: isoInstant(row.expires_at),
        };
  return {
    accountId: row.account_id,
    amounts: stored('faucet amounts', row.amounts, (value) => Value.Decode(CLAIM_AMOUNTS, value)),
    signature: row.signature,
    grantId: row.grant_id,
    grantCommandId: row.grant_command_id,
    grantCid: row.grant_cid,
    grantBeginOffset: row.grant_begin_offset,
    grantStatus: row.grant_status,
    preparationId: row.preparation_id,
    prepared,
    claimBeginOffset: row.claim_begin_offset,
    status: row.status,
    updateId: row.update_id,
    errorCode: row.error_code,
    error: row.error,
  };
}

/** Stores development faucet claims and reads the test-token registry configured by bootstrap. */
export class TokenStore implements TokenProgress {
  constructor(private readonly db: Db) {}

  async registry(): Promise<Registry> {
    const row = await this.db
      .selectFrom('test_token_configuration')
      .select([
        'issuer_party_id as issuerPartyId',
        'rules_id as rulesId',
        'package_id as packageId',
        'faucet_factory_id as faucetFactoryId',
        'rules_created_event_blob as rulesCreatedEventBlob',
        'synchronizer_id as synchronizerId',
      ])
      .where('id', '=', 1)
      .executeTakeFirst();
    if (!row) throw new Conflict('Test token fixtures are not initialized');
    return row;
  }

  async tokens(): Promise<TestToken[]> {
    const rows = await this.db
      .selectFrom('test_token_instruments')
      .select(['symbol', 'instrument_id', 'decimals', 'initial_claim_amount'])
      .orderBy('symbol')
      .execute();
    return rows.map((row) => ({
      symbol: row.symbol,
      instrumentId: row.instrument_id,
      decimals: row.decimals,
      initialClaimAmount: trimmedText(numericUnits(row.initial_claim_amount)),
    }));
  }

  /** Requires an approved trader with a confirmed external party and confirmed onboarding ledger steps. */
  async signer(account: Account): Promise<Signer> {
    requireRole(account, 'TRADER');
    const { rows } = await sql<{
      subject: string;
      preparation_id: string;
      prepared_party_id: string;
      public_key: string;
      public_key_fingerprint: string;
      multi_hash: string;
      synchronizer_id: string;
      party_status: PartyStatus;
      prepared_participant_id: string;
    }>`
      SELECT a.subject,o.* FROM accounts a JOIN onboardings o ON o.account_id=a.id
      WHERE a.id=${account.id} AND a.party_id=o.prepared_party_id AND o.review_decision='APPROVED'
        AND o.party_mode='external' AND o.party_status='CONFIRMED'
        AND EXISTS (SELECT 1 FROM onboarding_steps s WHERE s.onboarding_id=o.id)
        AND NOT EXISTS (SELECT 1 FROM onboarding_steps s WHERE s.onboarding_id=o.id AND s.status<>'CONFIRMED')`.execute(
      this.db,
    );
    const [row] = rows;
    if (!row) throw new Conflict('Complete onboarding before using test tokens');
    return {
      userId: row.subject,
      party: {
        preparationId: row.preparation_id,
        partyId: row.prepared_party_id,
        confirmed: true,
        publicKey: row.public_key,
        publicKeyFingerprint: row.public_key_fingerprint,
        multiHash: row.multi_hash,
        synchronizerId: row.synchronizer_id,
        status: row.party_status,
        participantId: row.prepared_participant_id,
        topologyTransactions: [],
      },
    };
  }

  /**
   * Returns the unfinished claim or creates a new one after the preceding claim completed.
   * The account lock serializes concurrent preparation requests before any grant is issued.
   */
  async initialize(accountId: string, partyId: string, amounts: readonly Amount[]): Promise<Claim> {
    return this.db.transaction().execute(async (trx) => {
      await trx.selectFrom('accounts').select('id').where('id', '=', accountId).forUpdate().executeTakeFirstOrThrow();
      const unfinished = await trx
        .selectFrom('dev_faucet_claims')
        .selectAll()
        .where('account_id', '=', accountId)
        .where('status', '<>', 'COMPLETED')
        .executeTakeFirst();
      if (unfinished) return toClaim(unfinished);
      const created = await trx
        .insertInto('dev_faucet_claims')
        .values({
          account_id: accountId,
          party_id: partyId,
          grant_id: randomUUID(),
          grant_command_id: randomUUID(),
          amounts: JSON.stringify(amounts),
        })
        .onConflict((conflict) => conflict.doNothing())
        .returningAll()
        .executeTakeFirst();
      if (!created) throw new Conflict('This party already has an unfinished test token request');
      return toClaim(created);
    });
  }

  async get(accountId: string, preparationId?: string): Promise<Claim | undefined> {
    let query = this.db.selectFrom('dev_faucet_claims').selectAll().where('account_id', '=', accountId);
    if (preparationId !== undefined) query = query.where('preparation_id', '=', preparationId);
    const row = await query
      .orderBy(sql<boolean>`status <> 'COMPLETED'`, 'desc')
      .orderBy('created_at', 'desc')
      .orderBy('grant_id', 'desc')
      .executeTakeFirst();
    return row ? toClaim(row) : undefined;
  }

  async getClaim(grantId: string): Promise<Claim | undefined> {
    const row = await this.db
      .selectFrom('dev_faucet_claims')
      .selectAll()
      .where('grant_id', '=', grantId)
      .executeTakeFirst();
    return row ? toClaim(row) : undefined;
  }

  async getExcluded(accountId: string, preparationId: string): Promise<Claim | undefined> {
    const row = await this.db
      .selectFrom('dev_faucet_excluded_preparations as e')
      .innerJoin('dev_faucet_claims as c', 'c.grant_id', 'e.grant_id')
      .selectAll('c')
      .select('e.signature as excluded_signature')
      .where('c.account_id', '=', accountId)
      .where('e.preparation_id', '=', preparationId)
      .executeTakeFirst();
    if (!row) return undefined;
    return {
      ...toClaim(row),
      preparationId,
      signature: row.excluded_signature,
      prepared: null,
      claimBeginOffset: null,
      status: 'AVAILABLE',
      updateId: null,
      errorCode: 'CLAIM_REJECTED',
      error: 'The signing request did not commit; prepare it again',
    };
  }

  async claimGrant(grantId: string, offset: bigint): Promise<boolean> {
    const result = await this.db
      .updateTable('dev_faucet_claims')
      .set({
        grant_status: 'SUBMITTING',
        grant_command_id: randomUUID(),
        grant_begin_offset: offset,
        error_code: null,
        error: null,
        updated_at: sql<string>`now()`,
      })
      .where('grant_id', '=', grantId)
      .where('grant_status', '=', 'PENDING')
      .executeTakeFirst();
    return result.numUpdatedRows === 1n;
  }

  async confirmGrant(grantId: string, commandId: string, confirmation: Confirmation): Promise<void> {
    await this.db
      .updateTable('dev_faucet_claims')
      .set({
        grant_status: 'CONFIRMED',
        grant_cid: confirmation.contractId,
        error_code: null,
        error: null,
        updated_at: sql<string>`now()`,
      })
      .where('grant_id', '=', grantId)
      .where('grant_command_id', '=', commandId)
      .where('grant_status', 'in', IN_FLIGHT)
      .execute();
  }

  async beginGrantRecovery(grantId: string, commandId: string): Promise<boolean> {
    const result = await this.db
      .updateTable('dev_faucet_claims')
      .set({ grant_status: 'UNRESOLVED', updated_at: sql<string>`now()` })
      .where('grant_id', '=', grantId)
      .where('grant_command_id', '=', commandId)
      .where('grant_status', 'in', IN_FLIGHT)
      .executeTakeFirst();
    return result.numUpdatedRows === 1n;
  }

  async unresolvedGrant(grantId: string, commandId: string): Promise<void> {
    await this.db
      .updateTable('dev_faucet_claims')
      .set({
        grant_status: 'UNRESOLVED',
        error_code: 'GRANT_UNRESOLVED',
        error: 'Checking whether the test token grant was created',
        updated_at: sql<string>`now()`,
      })
      .where('grant_id', '=', grantId)
      .where('grant_command_id', '=', commandId)
      .where('grant_status', '=', 'SUBMITTING')
      .execute();
  }

  /** Saves a confirmed grant's preparation and preserves exclusion evidence for a replaced attempt. */
  async savePreparation(grantId: string, preparationId: string, prepared: Prepared): Promise<boolean> {
    return this.db.transaction().execute(async (trx) => {
      const replaced = await trx
        .selectFrom('dev_faucet_claims')
        .selectAll()
        .where('grant_id', '=', grantId)
        .where('grant_status', '=', 'CONFIRMED')
        .where((row) =>
          row.or([
            row('status', '=', 'AVAILABLE'),
            row.and([
              row('status', '=', 'PREPARED'),
              row('signature', 'is', null),
              row('expires_at', '<=', sql<string>`now()`),
            ]),
          ]),
        )
        .forUpdate()
        .executeTakeFirst();
      if (!replaced) return false;
      const result = await trx
        .updateTable('dev_faucet_claims')
        .set({
          preparation_id: preparationId,
          signature: null,
          prepared_transaction: prepared.preparedTransaction,
          prepared_hash: prepared.preparedTransactionHash,
          hashing_scheme_version: prepared.hashingSchemeVersion,
          expires_at: prepared.expiresAt,
          status: 'PREPARED',
          error_code: null,
          error: null,
          updated_at: sql<string>`now()`,
        })
        .where('grant_id', '=', grantId)
        .where('grant_status', '=', 'CONFIRMED')
        .where((row) =>
          row.or([
            row('status', '=', 'AVAILABLE'),
            row.and([
              row('status', '=', 'PREPARED'),
              row('signature', 'is', null),
              row('expires_at', '<=', sql<string>`now()`),
            ]),
          ]),
        )
        .executeTakeFirst();
      if (result.numUpdatedRows !== 1n) return false;
      if (replaced.preparation_id !== null)
        await trx
          .insertInto('dev_faucet_excluded_preparations')
          .values({
            preparation_id: replaced.preparation_id,
            grant_id: grantId,
            signature: replaced.signature,
          })
          .execute();
      return true;
    });
  }

  async claimSubmission(grantId: string, preparationId: string, offset: bigint, signature: string): Promise<boolean> {
    const result = await this.db
      .updateTable('dev_faucet_claims')
      .set({ status: 'SUBMITTING', claim_begin_offset: offset, signature, updated_at: sql<string>`now()` })
      .where('grant_id', '=', grantId)
      .where('preparation_id', '=', preparationId)
      .where('status', '=', 'PREPARED')
      .where('expires_at', '>', sql<string>`now()`)
      .executeTakeFirst();
    return result.numUpdatedRows === 1n;
  }

  async complete(grantId: string, preparationId: string, confirmation: Confirmation): Promise<void> {
    await this.db
      .updateTable('dev_faucet_claims')
      .set({
        status: 'COMPLETED',
        update_id: confirmation.updateId,
        error_code: null,
        error: null,
        updated_at: sql<string>`now()`,
      })
      .where('grant_id', '=', grantId)
      .where('preparation_id', '=', preparationId)
      .where('status', 'in', IN_FLIGHT)
      .execute();
  }

  async rejected(grantId: string, preparationId: string): Promise<void> {
    await this.db
      .updateTable('dev_faucet_claims')
      .set({
        status: 'AVAILABLE',
        prepared_transaction: null,
        prepared_hash: null,
        hashing_scheme_version: null,
        expires_at: null,
        error_code: 'CLAIM_REJECTED',
        error: 'The previous claim did not commit; prepare a new signing request',
        updated_at: sql<string>`now()`,
      })
      .where('grant_id', '=', grantId)
      .where('preparation_id', '=', preparationId)
      .where('status', 'in', IN_FLIGHT)
      .execute();
  }

  async rejectedGrant(grantId: string, commandId: string): Promise<void> {
    await this.resetGrant(grantId, commandId, false);
  }

  async excludeGrant(grantId: string, commandId: string): Promise<void> {
    await this.resetGrant(grantId, commandId, true);
  }

  private async resetGrant(grantId: string, commandId: string, excluded: boolean): Promise<void> {
    await this.db
      .updateTable('dev_faucet_claims')
      .set({
        grant_status: 'PENDING',
        error_code: 'GRANT_REJECTED',
        error: 'The previous grant attempt did not commit; retry the request',
        updated_at: sql<string>`now()`,
      })
      .where('grant_id', '=', grantId)
      .where('grant_command_id', '=', commandId)
      .where('grant_status', 'in', excluded ? IN_FLIGHT : ['SUBMITTING'])
      .execute();
  }

  async unresolved(grantId: string, preparationId: string): Promise<void> {
    await this.db
      .updateTable('dev_faucet_claims')
      .set({
        status: 'UNRESOLVED',
        error_code: 'CLAIM_UNRESOLVED',
        error: 'Checking whether the signed test token claim committed',
        updated_at: sql<string>`now()`,
      })
      .where('grant_id', '=', grantId)
      .where('preparation_id', '=', preparationId)
      .where('status', '=', 'SUBMITTING')
      .execute();
  }
}
