import { randomUUID } from 'node:crypto';
import { describe, expect, it, vi } from 'vitest';
import { requireRole, type Account } from '../../../src/iam/accounts.js';
import { Conflict, InvalidRequest } from '../../../src/platform/errors.js';
import type {
  Balances,
  Amount,
  Claim,
  Confirmation,
  Prepared,
  Registry,
  Signer,
  TestToken,
} from '../../../src/tokens/model.js';
import { GrantNotSubmitted, TokenRejected, type TokenLedger, type TokenProgress } from '../../../src/tokens/ports.js';
import { TokenWorkflow } from '../../../src/tokens/workflow.js';

const SILENT_LOG = { warn: () => undefined };
const TOKEN = 'caller-token';
const TRADER: Account = {
  id: randomUUID(),
  issuer: 'issuer',
  subject: 'subject',
  displayName: 'Trader',
  role: 'TRADER',
};

function inFiveMinutes(): string {
  return new Date(Date.now() + 300_000).toISOString();
}

class Ledger implements TokenLedger {
  grants = 0;
  preparations = 0;
  claims = 0;
  loseGrantResponse = false;
  loseClaimResponse = false;
  rejectClaim = false;
  provenMissingClaim = false;
  grantNotSubmitted = false;
  rejectGrant = false;
  beforeGrantRejection: (() => Promise<void>) | undefined;
  recoveredGrant: Confirmation | undefined;
  recoveredClaim: Confirmation | undefined;
  submittedClaim: Claim | undefined;
  preparedClaim: Claim | undefined;
  afterLedgerEnd: (() => void) | undefined;
  verifications = 0;

  ledgerEnd(): Promise<bigint> {
    this.afterLedgerEnd?.();
    this.afterLedgerEnd = undefined;
    return Promise.resolve(100n);
  }

  async issueGrant(): Promise<Confirmation> {
    this.grants += 1;
    if (this.grantNotSubmitted) throw new GrantNotSubmitted('Command was not prepared');
    if (this.rejectGrant) {
      await this.beforeGrantRejection?.();
      throw new TokenRejected('Grant creation was rejected');
    }
    if (this.loseGrantResponse) throw new Error('response lost');
    return { contractId: 'grant', updateId: 'grant-update' };
  }

  recoverGrant(): Promise<Confirmation | undefined> {
    if (this.grantNotSubmitted) return Promise.reject(new GrantNotSubmitted('Command was not prepared'));
    return Promise.resolve(this.recoveredGrant);
  }

  prepareClaim(claim: Claim, _signer: Signer, _token: string, expiresAt: string): Promise<Prepared> {
    this.preparations += 1;
    this.preparedClaim = claim;
    return Promise.resolve({
      preparedTransaction: 'transaction',
      preparedTransactionHash: 'hash',
      hashingSchemeVersion: 3,
      expiresAt,
    });
  }

  claim(claim: Claim): Promise<Confirmation> {
    this.claims += 1;
    this.submittedClaim = claim;
    if (this.rejectClaim) return Promise.reject(new TokenRejected('Rejected before submission'));
    if (this.loseClaimResponse) return Promise.reject(new Error('response lost'));
    return Promise.resolve({ contractId: 'receipt', updateId: 'claim-update' });
  }

  recoverClaim(): Promise<Confirmation | undefined> {
    if (this.provenMissingClaim) {
      return Promise.reject(new TokenRejected('Deadline passed with complete empty history'));
    }
    return Promise.resolve(this.recoveredClaim);
  }

  balances(): Promise<Balances> {
    return Promise.resolve({ balances: [], asOfOffset: 100n });
  }

  verify(claim: Claim, _signer: Signer, signature: string): void {
    this.verifications += 1;
    if (signature !== 'valid' && signature !== 'other-valid') throw new InvalidRequest('Invalid signature');
    if (Date.parse(claim.prepared?.expiresAt ?? '') <= Date.now()) throw new Conflict('Preparation expired');
  }
}

/** Keeps unfinished and completed claims for workflow tests. */
class MemoryStore implements TokenProgress {
  current: Claim | undefined;
  history: Claim[] = [];
  excluded = new Map<string, Claim>();
  beforeGetClaim: (() => Promise<void>) | undefined;
  afterClaimSubmission: (() => Promise<void>) | undefined;

  private claim(): Claim {
    if (!this.current) throw new Error('No claim');
    return this.current;
  }

  registry(): Promise<Registry> {
    return Promise.resolve({
      issuerPartyId: 'issuer',
      rulesId: 'rules',
      packageId: 'package',
      faucetFactoryId: 'factory',
      rulesCreatedEventBlob: 'blob',
      synchronizerId: 'sync',
    });
  }

  tokens(): Promise<readonly TestToken[]> {
    return Promise.resolve([
      { symbol: 'USDC', instrumentId: 'USDC', decimals: 6, initialClaimAmount: '10000' },
      { symbol: 'BTC', instrumentId: 'BTC', decimals: 8, initialClaimAmount: '0.1' },
    ]);
  }

  signer(account: Account): Promise<Signer> {
    requireRole(account, 'TRADER');
    return Promise.resolve({
      userId: account.subject,
      party: {
        preparationId: randomUUID(),
        partyId: 'trader',
        confirmed: true,
        publicKey: 'public-key',
        publicKeyFingerprint: 'fingerprint',
        multiHash: 'hash',
        synchronizerId: 'sync',
        status: 'CONFIRMED',
        participantId: 'participant',
        topologyTransactions: [],
      },
    });
  }

  initialize(accountId: string, _partyId: string, amounts: readonly Amount[]): Promise<Claim> {
    if (this.current?.status === 'COMPLETED') {
      this.history.push(this.current);
      this.current = undefined;
    }
    this.current ??= {
      accountId,
      amounts,
      signature: null,
      grantId: randomUUID(),
      grantCommandId: randomUUID(),
      grantCid: null,
      grantBeginOffset: null,
      grantStatus: 'PENDING',
      preparationId: null,
      prepared: null,
      claimBeginOffset: null,
      status: 'AVAILABLE',
      updateId: null,
      errorCode: null,
      error: null,
    };
    return Promise.resolve(this.current);
  }

  get(accountId: string, preparationId?: string): Promise<Claim | undefined> {
    if (preparationId === undefined)
      return Promise.resolve(this.current?.accountId === accountId ? this.current : undefined);
    return Promise.resolve(
      [this.current, ...this.history].find(
        (claim) => claim?.accountId === accountId && claim.preparationId === preparationId,
      ),
    );
  }

  async getClaim(grantId: string): Promise<Claim | undefined> {
    const callback = this.beforeGetClaim;
    this.beforeGetClaim = undefined;
    await callback?.();
    return [this.current, ...this.history].find((claim) => claim?.grantId === grantId);
  }

  getExcluded(accountId: string, preparationId: string): Promise<Claim | undefined> {
    const claim = this.excluded.get(preparationId);
    return Promise.resolve(claim?.accountId === accountId ? claim : undefined);
  }

  claimGrant(grantId: string, offset: bigint): Promise<boolean> {
    const claim = this.claim();
    if (claim.grantId !== grantId || claim.grantStatus !== 'PENDING') return Promise.resolve(false);
    this.current = {
      ...claim,
      grantCommandId: randomUUID(),
      grantCid: null,
      grantBeginOffset: offset,
      grantStatus: 'SUBMITTING',
      preparationId: null,
      prepared: null,
      claimBeginOffset: null,
      status: 'AVAILABLE',
      updateId: null,
      errorCode: null,
      error: null,
    };
    return Promise.resolve(true);
  }

  confirmGrant(grantId: string, commandId: string, confirmation: Confirmation): Promise<void> {
    const claim = this.claim();
    if (
      claim.grantId !== grantId ||
      claim.grantCommandId !== commandId ||
      (claim.grantStatus !== 'SUBMITTING' && claim.grantStatus !== 'UNRESOLVED')
    )
      return Promise.resolve();
    this.current = {
      ...claim,
      grantCid: confirmation.contractId,
      grantStatus: 'CONFIRMED',
      updateId: null,
      errorCode: null,
      error: null,
    };
    return Promise.resolve();
  }

  async beginGrantRecovery(grantId: string, commandId: string): Promise<boolean> {
    const claim = this.claim();
    if (
      claim.grantId !== grantId ||
      claim.grantCommandId !== commandId ||
      (claim.grantStatus !== 'SUBMITTING' && claim.grantStatus !== 'UNRESOLVED')
    ) {
      return false;
    }
    await this.unresolvedGrant(grantId, commandId);
    return true;
  }

  unresolvedGrant(grantId: string, commandId: string): Promise<void> {
    const claim = this.claim();
    if (claim.grantId !== grantId || claim.grantCommandId !== commandId || claim.grantStatus !== 'SUBMITTING')
      return Promise.resolve();
    this.current = {
      ...claim,
      grantCid: null,
      grantStatus: 'UNRESOLVED',
      preparationId: null,
      prepared: null,
      claimBeginOffset: null,
      status: 'AVAILABLE',
      updateId: null,
      errorCode: 'GRANT_UNRESOLVED',
      error: 'Checking grant',
    };
    return Promise.resolve();
  }

  savePreparation(grantId: string, preparationId: string, prepared: Prepared): Promise<boolean> {
    const claim = this.claim();
    if (
      claim.grantId !== grantId ||
      claim.grantStatus !== 'CONFIRMED' ||
      (claim.status !== 'AVAILABLE' &&
        !(
          claim.status === 'PREPARED' &&
          claim.signature === null &&
          Date.parse(claim.prepared?.expiresAt ?? '') <= Date.now()
        ))
    )
      return Promise.resolve(false);
    const replaced = this.claim();
    if (replaced.preparationId !== null)
      this.excluded.set(replaced.preparationId, {
        ...replaced,
        prepared: null,
        claimBeginOffset: null,
        status: 'AVAILABLE',
        updateId: null,
        errorCode: 'CLAIM_REJECTED',
        error: 'The signing request did not commit; prepare it again',
      });
    this.current = {
      ...this.claim(),
      preparationId,
      prepared,
      signature: null,
      claimBeginOffset: null,
      status: 'PREPARED',
      updateId: null,
      errorCode: null,
      error: null,
    };
    return Promise.resolve(true);
  }

  async claimSubmission(grantId: string, preparationId: string, offset: bigint, signature: string): Promise<boolean> {
    const claim = this.claim();
    if (
      claim.grantId !== grantId ||
      claim.status !== 'PREPARED' ||
      claim.preparationId !== preparationId ||
      Date.parse(claim.prepared?.expiresAt ?? '') <= Date.now()
    )
      return false;
    this.current = {
      ...claim,
      claimBeginOffset: offset,
      status: 'SUBMITTING',
      signature,
      updateId: null,
      errorCode: null,
      error: null,
    };
    const callback = this.afterClaimSubmission;
    this.afterClaimSubmission = undefined;
    await callback?.();
    return true;
  }

  complete(grantId: string, preparationId: string, confirmation: Confirmation): Promise<void> {
    if (this.matchesPending(grantId, preparationId)) this.state('COMPLETED', confirmation.updateId);
    return Promise.resolve();
  }

  rejected(grantId: string, preparationId: string): Promise<void> {
    if (this.matchesPending(grantId, preparationId)) {
      this.current = {
        ...this.claim(),
        prepared: null,
        status: 'AVAILABLE',
        updateId: null,
        errorCode: 'CLAIM_REJECTED',
        error: 'Rejected',
      };
    }
    return Promise.resolve();
  }

  rejectedGrant(grantId: string, commandId: string): Promise<void> {
    this.resetGrant(grantId, commandId, false);
    return Promise.resolve();
  }

  excludeGrant(grantId: string, commandId: string): Promise<void> {
    this.resetGrant(grantId, commandId, true);
    return Promise.resolve();
  }

  private resetGrant(grantId: string, commandId: string, neverSubmitted: boolean): void {
    const claim = this.claim();
    const resettable = claim.grantStatus === 'SUBMITTING' || (neverSubmitted && claim.grantStatus === 'UNRESOLVED');
    if (!resettable || claim.grantId !== grantId || claim.grantCommandId !== commandId) return;
    this.current = {
      ...claim,
      grantCid: null,
      grantStatus: 'PENDING',
      preparationId: null,
      prepared: null,
      claimBeginOffset: null,
      status: 'AVAILABLE',
      updateId: null,
      errorCode: 'GRANT_REJECTED',
      error: 'Rejected',
    };
  }

  unresolved(grantId: string, preparationId: string): Promise<void> {
    if (this.matchesPending(grantId, preparationId) && this.claim().status === 'SUBMITTING')
      this.state('UNRESOLVED', null);
    return Promise.resolve();
  }

  private matchesPending(grantId: string, preparationId: string): boolean {
    const claim = this.claim();
    return (
      claim.grantId === grantId &&
      claim.preparationId === preparationId &&
      (claim.status === 'SUBMITTING' || claim.status === 'UNRESOLVED')
    );
  }

  private state(status: Claim['status'], updateId: string | null): void {
    this.current = { ...this.claim(), status, updateId, errorCode: null, error: null };
  }
}

function fixture() {
  const store = new MemoryStore();
  const ledger = new Ledger();
  return { store, ledger, workflow: new TokenWorkflow(store, ledger, SILENT_LOG) };
}

describe('token workflow', () => {
  it('shows the configured test instruments before the first claim', async () => {
    const { workflow } = fixture();
    expect(await workflow.status(TRADER)).toMatchObject({
      status: 'AVAILABLE',
      claimId: null,
      preparationId: null,
      amounts: [],
      tokens: [
        { admin: 'issuer', id: 'USDC', symbol: 'USDC', decimals: 6 },
        { admin: 'issuer', id: 'BTC', symbol: 'BTC', decimals: 8 },
      ],
    });
  });

  it('preserves chosen amounts across a repeated preparation and exposes them for reloads', async () => {
    const { store, ledger, workflow } = fixture();
    const first = await workflow.prepare(TRADER, TOKEN, {
      amounts: [
        { instrument: { admin: 'issuer', id: 'USDC' }, amount: '125.000000' },
        { instrument: { admin: 'issuer', id: 'BTC' }, amount: '0.00000001' },
      ],
    });
    const repeated = await workflow.prepare(TRADER, TOKEN, {
      amounts: [
        { instrument: { admin: 'issuer', id: 'BTC' }, amount: '0.0000000100' },
        { instrument: { admin: 'issuer', id: 'USDC' }, amount: '125' },
      ],
    });
    expect(repeated).toEqual(first);
    expect(first.amounts.map(({ amount }) => amount)).toEqual(['125', '0.00000001']);
    expect(await workflow.status(TRADER, first.preparationId)).toMatchObject({
      claimId: store.current?.grantId,
      preparationId: first.preparationId,
      amounts: first.amounts,
    });
    expect(ledger.grants).toBe(1);
    expect(ledger.preparations).toBe(1);
  });

  it.each(['0', '-1', '1e3', '01', '0.0000001', '0.00000000001', '10000000000000000000000000000'])(
    'rejects unrepresentable USDC amount %s without issuing a grant',
    async (amount) => {
      const { ledger, workflow } = fixture();
      await expect(
        workflow.prepare(TRADER, TOKEN, { amounts: [{ instrument: { admin: 'issuer', id: 'USDC' }, amount }] }),
      ).rejects.toBeInstanceOf(InvalidRequest);
      expect(ledger.grants).toBe(0);
    },
  );

  it('rejects unavailable or repeated instruments and empty selections before issuing a grant', async () => {
    const { ledger, workflow } = fixture();
    for (const amounts of [
      [],
      [{ instrument: { admin: 'another-issuer', id: 'USDC' }, amount: '1' }],
      [{ instrument: { admin: 'issuer', id: 'UNKNOWN' }, amount: '1' }],
      [
        { instrument: { admin: 'issuer', id: 'USDC' }, amount: '1' },
        { instrument: { admin: 'issuer', id: 'USDC' }, amount: '2' },
      ],
    ])
      await expect(workflow.prepare(TRADER, TOKEN, { amounts })).rejects.toBeInstanceOf(InvalidRequest);
    expect(ledger.grants).toBe(0);
  });

  it('keeps the unfinished grant immutable when another amount is requested', async () => {
    const { ledger, workflow } = fixture();
    const first = await workflow.prepare(TRADER, TOKEN, {
      amounts: [{ instrument: { admin: 'issuer', id: 'USDC' }, amount: '7' }],
    });
    await expect(
      workflow.prepare(TRADER, TOKEN, { amounts: [{ instrument: { admin: 'issuer', id: 'USDC' }, amount: '8' }] }),
    ).rejects.toBeInstanceOf(Conflict);
    expect((await workflow.status(TRADER)).amounts).toEqual(first.amounts);
    expect(ledger.grants).toBe(1);
  });

  it('allows multiple selected claims and safely replays a previous submission during a newer claim', async () => {
    const { store, ledger, workflow } = fixture();
    const first = await workflow.prepare(TRADER, TOKEN, {
      amounts: [{ instrument: { admin: 'issuer', id: 'USDC' }, amount: '3.25' }],
    });
    const firstInput = { preparationId: first.preparationId, signature: 'valid' };
    const completed = await workflow.submit(TRADER, TOKEN, firstInput);
    const second = await workflow.prepare(TRADER, TOKEN, {
      amounts: [{ instrument: { admin: 'issuer', id: 'BTC' }, amount: '2' }],
    });
    const secondClaimId = store.current?.grantId;
    expect(secondClaimId).not.toBe(completed.claimId);
    expect(second.amounts).toMatchObject([{ instrument: { id: 'BTC' }, amount: '2' }]);
    expect(await workflow.submit(TRADER, TOKEN, firstInput)).toEqual(completed);
    expect(store.current).toMatchObject({
      grantId: secondClaimId,
      preparationId: second.preparationId,
      status: 'PREPARED',
    });
    await expect(workflow.submit(TRADER, TOKEN, { ...firstInput, signature: 'other-valid' })).rejects.toMatchObject({
      code: 'IDEMPOTENCY_CONFLICT',
    });
    expect(ledger.claims).toBe(1);
    await workflow.submit(TRADER, TOKEN, { preparationId: second.preparationId, signature: 'valid' });
    expect(ledger.grants).toBe(2);
    expect(ledger.claims).toBe(2);
    expect((await workflow.status(TRADER, first.preparationId)).claimId).toBe(completed.claimId);
  });

  it('serializes concurrent preparation and signature submissions without creating another grant or mint', async () => {
    const { ledger, workflow } = fixture();
    const preparations = await Promise.allSettled([workflow.prepare(TRADER, TOKEN), workflow.prepare(TRADER, TOKEN)]);
    const successful = preparations.filter((result) => result.status === 'fulfilled');
    expect(successful.length).toBeGreaterThanOrEqual(1);
    expect(new Set(successful.map((result) => result.value.preparationId)).size).toBe(1);
    expect(ledger.grants).toBe(1);
    const preparation = await workflow.prepare(TRADER, TOKEN);
    const results = await Promise.allSettled([
      workflow.submit(TRADER, TOKEN, { preparationId: preparation.preparationId, signature: 'valid' }),
      workflow.submit(TRADER, TOKEN, { preparationId: preparation.preparationId, signature: 'other-valid' }),
    ]);
    expect(results.filter(({ status }) => status === 'rejected')).toHaveLength(1);
    expect(ledger.claims).toBe(1);
  });

  it('expires time-dependent claims and prepares the same grant again without minting twice', async () => {
    vi.useFakeTimers();
    try {
      const now = Date.parse('2026-01-01T00:00:00Z');
      vi.setSystemTime(now);
      const { store, ledger, workflow } = fixture();
      const first = await workflow.prepare(TRADER, TOKEN);
      const grantId = store.current?.grantId;
      expect(Date.parse(first.expiresAt)).toBe(now + 45_000);

      vi.setSystemTime(now + 45_000);
      await expect(
        workflow.submit(TRADER, TOKEN, { preparationId: first.preparationId, signature: 'valid' }),
      ).rejects.toMatchObject({ code: 'PREPARATION_EXPIRED' });
      expect(store.current?.signature).toBeNull();
      expect(ledger.claims).toBe(0);

      const next = await workflow.prepare(TRADER, TOKEN);
      expect(next.preparationId).not.toBe(first.preparationId);
      expect(Date.parse(next.expiresAt)).toBe(now + 90_000);
      expect(store.current?.grantId).toBe(grantId);
      expect(ledger.grants).toBe(1);
      expect(ledger.preparations).toBe(2);
      await expect(
        workflow.submit(TRADER, TOKEN, { preparationId: next.preparationId, signature: 'valid' }),
      ).resolves.toMatchObject({ status: 'COMPLETED', claimId: grantId });
      expect(ledger.claims).toBe(1);
    } finally {
      vi.useRealTimers();
    }
  });

  it('gives a definite expired-preparation response before accepting any signature', async () => {
    const { store, ledger, workflow } = fixture();
    const preparation = await workflow.prepare(TRADER, TOKEN);
    if (!store.current?.prepared) throw new Error('No preparation');
    store.current = { ...store.current, prepared: { ...store.current.prepared, expiresAt: '2020-01-01T00:00:00Z' } };
    await expect(
      workflow.submit(TRADER, TOKEN, { preparationId: preparation.preparationId, signature: 'valid' }),
    ).rejects.toMatchObject({ code: 'PREPARATION_EXPIRED' });
    expect(store.current.signature).toBeNull();
    expect(ledger.claims).toBe(0);
  });

  it('reports an expiry during the ledger-offset read without accepting the signature', async () => {
    const { store, ledger, workflow } = fixture();
    const preparation = await workflow.prepare(TRADER, TOKEN);
    ledger.afterLedgerEnd = () => {
      if (!store.current?.prepared) throw new Error('No preparation');
      store.current = { ...store.current, prepared: { ...store.current.prepared, expiresAt: '2020-01-01T00:00:00Z' } };
    };
    await expect(
      workflow.submit(TRADER, TOKEN, { preparationId: preparation.preparationId, signature: 'valid' }),
    ).rejects.toMatchObject({ code: 'PREPARATION_EXPIRED' });
    expect(store.current?.signature).toBeNull();
    expect(store.current?.status).toBe('PREPARED');
    expect(ledger.claims).toBe(0);
  });

  it('returns a completed legacy claim after its deadline without verifying a new signature', async () => {
    const { store, ledger, workflow } = fixture();
    const preparation = await workflow.prepare(TRADER, TOKEN);
    const input = { preparationId: preparation.preparationId, signature: 'valid' };
    const completed = await workflow.submit(TRADER, TOKEN, input);
    if (!store.current?.prepared) throw new Error('No preparation');
    store.current = {
      ...store.current,
      signature: null,
      prepared: { ...store.current.prepared, expiresAt: '2020-01-01T00:00:00Z' },
    };
    expect(await new TokenWorkflow(store, ledger, SILENT_LOG).submit(TRADER, TOKEN, input)).toEqual(completed);
    expect(ledger.verifications).toBe(1);
    expect(ledger.claims).toBe(1);
  });

  it('reconciles a legacy uncertain claim after restart and permits a new amount only after proof', async () => {
    const { store, ledger, workflow } = fixture();
    const preparation = await workflow.prepare(TRADER, TOKEN);
    ledger.loseClaimResponse = true;
    const input = { preparationId: preparation.preparationId, signature: 'valid' };
    await workflow.submit(TRADER, TOKEN, input);
    if (!store.current?.prepared) throw new Error('No preparation');
    store.current = {
      ...store.current,
      signature: null,
      prepared: { ...store.current.prepared, expiresAt: '2020-01-01T00:00:00Z' },
    };
    const restarted = new TokenWorkflow(store, ledger, SILENT_LOG);
    expect((await restarted.submit(TRADER, TOKEN, input)).status).toBe('UNRESOLVED');
    await expect(
      restarted.prepare(TRADER, TOKEN, { amounts: [{ instrument: { admin: 'issuer', id: 'BTC' }, amount: '10' }] }),
    ).rejects.toBeInstanceOf(Conflict);
    expect(ledger.grants).toBe(1);
    ledger.recoveredClaim = { contractId: 'receipt', updateId: 'claim-update' };
    const fresh = await restarted.prepare(TRADER, TOKEN, {
      amounts: [{ instrument: { admin: 'issuer', id: 'BTC' }, amount: '10' }],
    });
    expect(fresh.amounts).toMatchObject([{ instrument: { id: 'BTC' }, amount: '10' }]);
    expect(ledger.verifications).toBe(1);
    expect(ledger.grants).toBe(2);
    expect(ledger.claims).toBe(1);
  });

  it('keeps excluded signed preparations discoverable after another browser renews the claim', async () => {
    const { store, ledger, workflow } = fixture();
    const original = await workflow.prepare(TRADER, TOKEN);
    const input = { preparationId: original.preparationId, signature: 'valid' };
    ledger.rejectClaim = true;
    expect((await workflow.submit(TRADER, TOKEN, input)).status).toBe('AVAILABLE');
    const renewed = await workflow.prepare(TRADER, TOKEN);
    expect(renewed.preparationId).not.toBe(original.preparationId);
    const excluded = await workflow.status(TRADER, original.preparationId);
    expect(excluded).toMatchObject({
      status: 'AVAILABLE',
      errorCode: 'CLAIM_REJECTED',
      preparationId: original.preparationId,
      amounts: original.amounts,
    });
    expect(await workflow.submit(TRADER, TOKEN, input)).toEqual(excluded);
    await expect(workflow.submit(TRADER, TOKEN, { ...input, signature: 'other-valid' })).rejects.toMatchObject({
      code: 'IDEMPOTENCY_CONFLICT',
    });
    expect(store.current?.preparationId).toBe(renewed.preparationId);
    expect(store.current?.status).toBe('PREPARED');
    expect(ledger.claims).toBe(1);
  });

  it('records exclusion for an unsigned expired preparation without excluding an uncertain submission', async () => {
    const { store, ledger, workflow } = fixture();
    const original = await workflow.prepare(TRADER, TOKEN);
    if (!store.current?.prepared) throw new Error('No preparation');
    store.current = { ...store.current, prepared: { ...store.current.prepared, expiresAt: '2020-01-01T00:00:00Z' } };
    const renewed = await workflow.prepare(TRADER, TOKEN);
    expect(await workflow.status(TRADER, original.preparationId)).toMatchObject({
      status: 'AVAILABLE',
      errorCode: 'CLAIM_REJECTED',
      preparationId: original.preparationId,
    });
    ledger.loseClaimResponse = true;
    await workflow.submit(TRADER, TOKEN, { preparationId: renewed.preparationId, signature: 'valid' });
    const uncertainPreparation = store.current.prepared;
    if (!uncertainPreparation) throw new Error('No preparation');
    store.current = { ...store.current, prepared: { ...uncertainPreparation, expiresAt: '2020-01-01T00:00:00Z' } };
    expect(
      await store.savePreparation(store.current.grantId, randomUUID(), {
        ...uncertainPreparation,
        expiresAt: inFiveMinutes(),
      }),
    ).toBe(false);
    expect(store.excluded.has(renewed.preparationId)).toBe(false);
    expect((await workflow.status(TRADER, renewed.preparationId)).status).toBe('UNRESOLVED');
    expect(ledger.claims).toBe(1);
  });

  it('keeps an anchored status on its original preparation when renewal races its read', async () => {
    const { store, ledger, workflow } = fixture();
    const original = await workflow.prepare(TRADER, TOKEN);
    if (!store.current?.prepared) throw new Error('No preparation');
    const prepared = store.current.prepared;
    const grantId = store.current.grantId;
    store.current = { ...store.current, prepared: { ...prepared, expiresAt: '2020-01-01T00:00:00Z' } };
    const replacementId = randomUUID();
    store.beforeGetClaim = async () => {
      await store.savePreparation(grantId, replacementId, prepared);
    };
    expect(await workflow.status(TRADER, original.preparationId)).toMatchObject({
      status: 'AVAILABLE',
      errorCode: 'CLAIM_REJECTED',
      preparationId: original.preparationId,
    });
    expect(store.current.preparationId).toBe(replacementId);
    expect(ledger.claims).toBe(0);
  });

  it('returns the rejected original submission when another browser renews before its reply', async () => {
    const { store, ledger, workflow } = fixture();
    const original = await workflow.prepare(TRADER, TOKEN);
    if (!store.current?.prepared) throw new Error('No preparation');
    const prepared = store.current.prepared;
    const grantId = store.current.grantId;
    const replacementId = randomUUID();
    ledger.rejectClaim = true;
    store.beforeGetClaim = async () => {
      await store.savePreparation(grantId, replacementId, prepared);
    };
    const input = { preparationId: original.preparationId, signature: 'valid' };
    const rejected = await workflow.submit(TRADER, TOKEN, input);
    expect(rejected).toMatchObject({
      status: 'AVAILABLE',
      errorCode: 'CLAIM_REJECTED',
      preparationId: original.preparationId,
    });
    expect(store.current.preparationId).toBe(replacementId);
    expect(store.current.status).toBe('PREPARED');
    expect(await workflow.submit(TRADER, TOKEN, input)).toEqual(rejected);
    expect(ledger.claims).toBe(1);
    expect(ledger.verifications).toBe(1);
  });

  it('a repeated preparation and submission do not mint twice', async () => {
    const { ledger, workflow } = fixture();
    const first = await workflow.prepare(TRADER, TOKEN);
    const repeated = await workflow.prepare(TRADER, TOKEN);
    expect(repeated).toEqual(first);
    expect(ledger.grants).toBe(1);
    expect(ledger.preparations).toBe(1);
    const submission = { preparationId: first.preparationId, signature: 'valid' };
    expect((await workflow.submit(TRADER, TOKEN, submission)).status).toBe('COMPLETED');
    expect((await workflow.submit(TRADER, TOKEN, submission)).status).toBe('COMPLETED');
    expect(ledger.claims).toBe(1);
    const next = await workflow.prepare(TRADER, TOKEN);
    expect(next.preparationId).not.toBe(first.preparationId);
    expect(ledger.grants).toBe(2);
    expect(ledger.claims).toBe(1);
  });

  it('a lost claim response is recovered without resubmission', async () => {
    const { ledger, workflow } = fixture();
    const preparation = await workflow.prepare(TRADER, TOKEN);
    ledger.loseClaimResponse = true;
    const submission = { preparationId: preparation.preparationId, signature: 'valid' };
    expect((await workflow.submit(TRADER, TOKEN, submission)).status).toBe('UNRESOLVED');
    await expect(workflow.prepare(TRADER, TOKEN)).rejects.toBeInstanceOf(Conflict);
    expect((await workflow.submit(TRADER, TOKEN, submission)).status).toBe('UNRESOLVED');
    expect(ledger.claims).toBe(1);
    ledger.recoveredClaim = { contractId: 'receipt', updateId: 'claim-update' };
    expect((await workflow.status(TRADER)).status).toBe('COMPLETED');
    expect((await workflow.status(TRADER)).updateId).toBe('claim-update');
    expect(ledger.claims).toBe(1);
  });

  it('an uncertain grant is never issued again', async () => {
    const { ledger, workflow } = fixture();
    ledger.loseGrantResponse = true;
    await expect(workflow.prepare(TRADER, TOKEN)).rejects.toMatchObject({ code: 'GRANT_UNRESOLVED' });
    expect((await workflow.status(TRADER)).status).toBe('UNRESOLVED');
    await expect(workflow.prepare(TRADER, TOKEN)).rejects.toMatchObject({ code: 'GRANT_UNRESOLVED' });
    expect(ledger.grants).toBe(1);
    ledger.recoveredGrant = { contractId: 'grant', updateId: 'grant-update' };
    await workflow.prepare(TRADER, TOKEN);
    expect(ledger.grants).toBe(1);
    expect(ledger.preparations).toBe(1);
  });

  it('a malformed signature does not claim the submission or call the ledger', async () => {
    const { store, ledger, workflow } = fixture();
    const preparation = await workflow.prepare(TRADER, TOKEN);
    await expect(
      workflow.submit(TRADER, TOKEN, { preparationId: preparation.preparationId, signature: 'invalid' }),
    ).rejects.toBeInstanceOf(InvalidRequest);
    expect(store.current?.status).toBe('PREPARED');
    expect(ledger.claims).toBe(0);
  });

  it('a foreign preparation does not change the claim', async () => {
    const { store, ledger, workflow } = fixture();
    await workflow.prepare(TRADER, TOKEN);
    await expect(
      workflow.submit(TRADER, TOKEN, { preparationId: randomUUID(), signature: 'valid' }),
    ).rejects.toBeInstanceOf(Conflict);
    expect(store.current?.status).toBe('PREPARED');
    expect(ledger.claims).toBe(0);
  });

  it('a definitive claim rejection allows a fresh preparation', async () => {
    const { ledger, workflow } = fixture();
    const preparation = await workflow.prepare(TRADER, TOKEN);
    ledger.rejectClaim = true;
    const rejected = await workflow.submit(TRADER, TOKEN, {
      preparationId: preparation.preparationId,
      signature: 'valid',
    });
    expect(rejected.status).toBe('AVAILABLE');
    ledger.rejectClaim = false;
    const fresh = await workflow.prepare(TRADER, TOKEN);
    expect(fresh.preparationId).not.toBe(preparation.preparationId);
    expect(ledger.grants).toBe(1);
    const completed = await workflow.submit(TRADER, TOKEN, { preparationId: fresh.preparationId, signature: 'valid' });
    expect(completed.status).toBe('COMPLETED');
  });

  it('a proven expired claim without effect allows a fresh wallet signature', async () => {
    const { ledger, workflow } = fixture();
    const original = await workflow.prepare(TRADER, TOKEN);
    ledger.loseClaimResponse = true;
    await workflow.submit(TRADER, TOKEN, { preparationId: original.preparationId, signature: 'valid' });
    ledger.provenMissingClaim = true;
    expect((await workflow.status(TRADER)).status).toBe('AVAILABLE');
    const fresh = await workflow.prepare(TRADER, TOKEN);
    expect(fresh.preparationId).not.toBe(original.preparationId);
    expect(ledger.grants).toBe(1);
  });

  it('a recovery started before a late rejection keeps the original grant attempt', async () => {
    const { store, ledger, workflow } = fixture();
    ledger.loseGrantResponse = true;
    await expect(workflow.prepare(TRADER, TOKEN)).rejects.toBeInstanceOf(Conflict);
    const original = store.current;
    if (!original) throw new Error('No claim');
    await workflow.status(TRADER);
    await store.rejectedGrant(original.grantId, original.grantCommandId);
    expect(store.current?.grantStatus).toBe('UNRESOLVED');
    expect(store.current?.grantCommandId).toBe(original.grantCommandId);
    expect(ledger.grants).toBe(1);
    ledger.grantNotSubmitted = true;
    expect((await workflow.status(TRADER)).status).toBe('AVAILABLE');
    ledger.loseGrantResponse = false;
    ledger.grantNotSubmitted = false;
    await workflow.prepare(TRADER, TOKEN);
    expect(ledger.grants).toBe(2);
    expect(store.current?.grantCommandId).not.toBe(original.grantCommandId);
  });

  it('a grant preparation failure allows another attempt without reconciliation', async () => {
    const { store, ledger, workflow } = fixture();
    ledger.grantNotSubmitted = true;
    await expect(workflow.prepare(TRADER, TOKEN)).rejects.toMatchObject({ code: 'GRANT_REJECTED' });
    expect(store.current?.grantStatus).toBe('PENDING');
    ledger.grantNotSubmitted = false;
    await workflow.prepare(TRADER, TOKEN);
    expect(ledger.grants).toBe(2);
    expect(ledger.preparations).toBe(1);
  });

  it('reports a definite grant rejection with its persisted retryable code', async () => {
    const { store, ledger, workflow } = fixture();
    ledger.rejectGrant = true;
    await expect(workflow.prepare(TRADER, TOKEN)).rejects.toMatchObject({ code: 'GRANT_REJECTED' });
    expect(store.current).toMatchObject({ grantStatus: 'PENDING', errorCode: 'GRANT_REJECTED' });
    ledger.rejectGrant = false;
    await workflow.prepare(TRADER, TOKEN);
    expect(ledger.grants).toBe(2);
  });

  it('reports a late grant rejection as unresolved when recovery retained the original attempt', async () => {
    const { store, ledger, workflow } = fixture();
    ledger.rejectGrant = true;
    ledger.beforeGrantRejection = async () => {
      await workflow.status(TRADER);
    };
    await expect(workflow.prepare(TRADER, TOKEN)).rejects.toMatchObject({ code: 'GRANT_UNRESOLVED' });
    expect(store.current).toMatchObject({ grantStatus: 'UNRESOLVED', errorCode: 'GRANT_UNRESOLVED' });
    expect(ledger.grants).toBe(1);
  });

  it('continues the original preparation on a concurrently confirmed grant after a stale rejection', async () => {
    const { store, ledger, workflow } = fixture();
    ledger.rejectGrant = true;
    ledger.recoveredGrant = { contractId: 'grant', updateId: 'grant-update' };
    ledger.beforeGrantRejection = async () => {
      await workflow.status(TRADER);
    };
    const preparation = await workflow.prepare(TRADER, TOKEN);
    expect(store.current).toMatchObject({ grantStatus: 'CONFIRMED', errorCode: null });
    expect(store.current?.preparationId).toBe(preparation.preparationId);
    expect(store.current?.status).toBe('PREPARED');
    expect(ledger.grants).toBe(1);
    expect(ledger.preparations).toBe(1);
    expect(ledger.preparedClaim?.grantCid).toBe('grant');
  });

  it('continues the same preparation when a lost grant CAS reveals a confirmed grant', async () => {
    const { store, ledger, workflow } = fixture();
    const competingClaimGrant = store.claimGrant.bind(store);
    store.claimGrant = async (grantId, offset) => {
      await competingClaimGrant(grantId, offset);
      if (!store.current) throw new Error('No claim');
      await store.confirmGrant(grantId, store.current.grantCommandId, {
        contractId: 'concurrently-confirmed-grant',
        updateId: 'concurrent-grant-update',
      });
      return false;
    };
    const preparation = await workflow.prepare(TRADER, TOKEN);
    expect(store.current).toMatchObject({ preparationId: preparation.preparationId, status: 'PREPARED' });
    expect(ledger.preparedClaim?.grantCid).toBe('concurrently-confirmed-grant');
    expect(ledger.grants).toBe(0);
    expect(ledger.preparations).toBe(1);
  });

  it.each(['SUCCESS', 'REJECTED', 'UNKNOWN'] as const)(
    'a replaced preparation cannot be executed or changed by an earlier submission (%s)',
    async (outcome) => {
      const { store, ledger, workflow } = fixture();
      const original = await workflow.prepare(TRADER, TOKEN);
      const current = store.current;
      if (!current) throw new Error('No claim');
      const originalPrepared = current.prepared;
      const grantId = current.grantId;
      const replacementId = randomUUID();
      const replacementPrepared: Prepared = {
        preparedTransaction: 'replacement-transaction',
        preparedTransactionHash: 'replacement-hash',
        hashingSchemeVersion: 3,
        expiresAt: inFiveMinutes(),
      };
      store.afterClaimSubmission = async () => {
        await store.rejected(grantId, original.preparationId);
        await store.savePreparation(grantId, replacementId, replacementPrepared);
        await store.claimSubmission(grantId, replacementId, 200n, 'valid');
      };
      ledger.rejectClaim = outcome === 'REJECTED';
      ledger.loseClaimResponse = outcome === 'UNKNOWN';

      const result = await workflow.submit(TRADER, TOKEN, {
        preparationId: original.preparationId,
        signature: 'valid',
      });

      expect(ledger.submittedClaim?.preparationId).toBe(original.preparationId);
      expect(ledger.submittedClaim?.prepared).toEqual(originalPrepared);
      expect(ledger.submittedClaim?.claimBeginOffset).toBe(100n);
      expect(result).toMatchObject({
        status: 'AVAILABLE',
        errorCode: 'CLAIM_REJECTED',
        preparationId: original.preparationId,
      });
      expect(store.current?.preparationId).toBe(replacementId);
      expect(store.current?.prepared).toEqual(replacementPrepared);
      expect(store.current?.claimBeginOffset).toBe(200n);
      expect(store.current?.status).toBe('SUBMITTING');
      expect(store.current?.updateId).toBeNull();
      expect(store.current?.errorCode).toBeNull();
    },
  );
});
