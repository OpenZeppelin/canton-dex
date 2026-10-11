/**
 * Reads trader balances and manages claims from the local development faucet.
 *
 * @packageDocumentation
 */
import { randomUUID } from 'node:crypto';
import type { FastifyBaseLogger } from 'fastify';
import type { Account } from '../iam/accounts.js';
import { plainAmount, trimmedText, NUMERIC_SCALE, numericUnits } from '../platform/decimal.js';
import { Conflict, InvalidRequest, NotFound } from '../platform/errors.js';
import { clockNanos, instantText, isFuture } from '../platform/time.js';
import {
  claimPreparation,
  claimResult,
  submittingAt,
  tokenAmount,
  sameInstrument,
  type Amount,
  type Balances,
  type Claim,
  type FaucetStatusResult,
  type FaucetRequest,
  type Preparation,
  type Signer,
  type Submission,
} from './model.js';
import { GrantNotSubmitted, TokenRejected, type TokenLedger, type TokenProgress } from './ports.js';

const SIGNING_WINDOW_NANOS = 5n * 60n * 1_000_000_000n;
const GRANT_RECONCILING = 'The test token grant is being reconciled; retry after it is confirmed';

function present(claim: Claim | undefined): Claim {
  if (!claim) throw new NotFound();
  return claim;
}

/**
 * The operator grants the requested development tokens, and the trader's wallet signs
 * each claim that mints them. Grant recovery checks the issuer's history before retrying the
 * stored operator command. Claim recovery checks ledger receipts and the record-time deadline
 * before allowing a new preparation.
 */
export class TokenWorkflow {
  constructor(
    private readonly store: TokenProgress,
    private readonly ledger: TokenLedger,
    private readonly log: Pick<FastifyBaseLogger, 'warn'>,
  ) {}

  async balances(account: Account, callerToken: string): Promise<Balances> {
    return this.ledger.balances(await this.store.signer(account), callerToken);
  }

  async status(account: Account, preparationId?: string): Promise<FaucetStatusResult> {
    const signer = await this.store.signer(account);
    const claim = await this.store.get(account.id, preparationId);
    if (!claim && preparationId !== undefined) {
      const excluded = await this.store.getExcluded(account.id, preparationId);
      if (!excluded) throw new NotFound();
      return this.result(excluded);
    }
    return this.result(claim ? await this.reconcilePreparation(claim, signer, preparationId) : undefined);
  }

  async prepare(account: Account, callerToken: string, request?: FaucetRequest): Promise<Preparation> {
    const signer = await this.store.signer(account);
    const amounts = await this.amounts(request);
    let claim = await this.reconcile(await this.store.initialize(account.id, signer.party.partyId, amounts), signer);
    if (claim.status === 'COMPLETED') claim = await this.store.initialize(account.id, signer.party.partyId, amounts);
    if (!sameAmounts(claim.amounts, amounts)) {
      throw new Conflict('Complete the current test token claim before choosing other amounts');
    }
    if (claim.status === 'SUBMITTING' || claim.status === 'UNRESOLVED') {
      throw new Conflict('The signed claim is being reconciled; do not submit another claim');
    }
    claim = await this.ensureGrant(claim, signer);
    if (claim.prepared === null || !isFuture(claim.prepared.expiresAt)) {
      const expiresAt = instantText(clockNanos() + SIGNING_WINDOW_NANOS);
      const prepared = await this.ledger.prepareClaim(claim, signer, callerToken, expiresAt);
      await this.store.savePreparation(claim.grantId, randomUUID(), prepared);
      claim = present(await this.store.getClaim(claim.grantId));
    }
    if (claim.status !== 'PREPARED') throw new Conflict('The test token claim is already being submitted');
    return claimPreparation(claim, signer);
  }

  async submit(account: Account, callerToken: string, submission: Submission): Promise<FaucetStatusResult> {
    const signer = await this.store.signer(account);
    const current = await this.store.get(account.id, submission.preparationId);
    if (!current) {
      const excluded = await this.store.getExcluded(account.id, submission.preparationId);
      if (excluded) {
        requireSameSignature(excluded, submission.signature);
        return this.result(excluded);
      }
      throw new Conflict('Preparation does not belong to this test token claim');
    }
    requireSameSignature(current, submission.signature);
    if (current.status !== 'PREPARED') {
      return this.result(await this.reconcilePreparation(current, signer, submission.preparationId));
    }
    if (current.prepared === null || !isFuture(current.prepared.expiresAt)) {
      throw new Conflict('The signing request expired; prepare it again', 'PREPARATION_EXPIRED');
    }
    this.ledger.verify(current, signer, submission.signature);
    const offset = await this.ledger.ledgerEnd();
    const claim = submittingAt(current, offset);
    const preparationId = submission.preparationId;
    if (!(await this.store.claimSubmission(current.grantId, preparationId, offset, submission.signature))) {
      const claimed = present(await this.store.getClaim(current.grantId));
      if (claimed.preparationId !== preparationId) {
        throw new Conflict('The signing request was replaced; prepare it again', 'PREPARATION_MISMATCH');
      }
      requireSameSignature(claimed, submission.signature);
      if (
        claimed.signature === null &&
        claimed.status === 'PREPARED' &&
        claimed.prepared !== null &&
        !isFuture(claimed.prepared.expiresAt)
      ) {
        throw new Conflict('The signing request expired; prepare it again', 'PREPARATION_EXPIRED');
      }
      return this.result(claimed);
    }
    try {
      await this.store.complete(
        claim.grantId,
        preparationId,
        await this.ledger.claim(claim, signer, callerToken, submission.signature),
      );
    } catch (error) {
      if (error instanceof TokenRejected) {
        await this.store.rejected(claim.grantId, preparationId);
      } else {
        await this.store.unresolved(claim.grantId, preparationId);
        this.log.warn(
          { err: error, account: account.id, grant: claim.grantId },
          'Test token claim needs reconciliation',
        );
      }
    }
    return this.result(await this.forPreparation(present(await this.store.getClaim(claim.grantId)), preparationId));
  }

  private async amounts(request: FaucetRequest | undefined): Promise<readonly Amount[]> {
    const [registry, tokens] = await Promise.all([this.store.registry(), this.store.tokens()]);
    if (request === undefined) return tokens.map((token) => tokenAmount(token, registry.issuerPartyId));
    if (request.amounts.length === 0) throw new InvalidRequest('Choose at least one test token');
    const chosen = new Set<string>();
    return request.amounts.map((requested) => {
      const token = tokens.find((candidate) =>
        sameInstrument(requested.instrument, { admin: registry.issuerPartyId, id: candidate.instrumentId }),
      );
      if (!token || chosen.has(token.instrumentId)) throw new InvalidRequest('Choose each available test token once');
      chosen.add(token.instrumentId);
      const units = plainAmount(requested.amount, false);
      if (units % 10n ** BigInt(NUMERIC_SCALE - token.decimals) !== 0n)
        throw new InvalidRequest(`Amount exceeds ${token.symbol} precision`);
      return { ...tokenAmount(token, registry.issuerPartyId), amount: trimmedText(units) };
    });
  }

  private async result(claim: Claim | undefined): Promise<FaucetStatusResult> {
    const [registry, tokens] = await Promise.all([this.store.registry(), this.store.tokens()]);
    return {
      ...(claim ? claimResult(claim) : { status: 'AVAILABLE' as const, updateId: null, errorCode: null, error: null }),
      claimId: claim?.grantId ?? null,
      preparationId: claim?.preparationId ?? null,
      amounts: claim?.amounts ?? [],
      tokens: tokens.map((token) => ({
        admin: registry.issuerPartyId,
        id: token.instrumentId,
        symbol: token.symbol,
        decimals: token.decimals,
      })),
    };
  }

  private async ensureGrant(current: Claim, signer: Signer): Promise<Claim> {
    if (current.grantStatus === 'CONFIRMED') return current;
    if (current.grantStatus !== 'PENDING') return this.grantAfterFailure(current.grantId, GRANT_RECONCILING);
    if (!(await this.store.claimGrant(current.grantId, await this.ledger.ledgerEnd()))) {
      return this.grantAfterFailure(current.grantId, 'The test token grant is being prepared');
    }
    const claim = present(await this.store.getClaim(current.grantId));
    try {
      await this.store.confirmGrant(claim.grantId, claim.grantCommandId, await this.ledger.issueGrant(claim, signer));
    } catch (error) {
      if (error instanceof GrantNotSubmitted) {
        await this.store.excludeGrant(claim.grantId, claim.grantCommandId);
        return this.grantAfterFailure(claim.grantId, 'The test token grant could not be prepared; retry the request');
      }
      if (error instanceof TokenRejected) {
        await this.store.rejectedGrant(claim.grantId, claim.grantCommandId);
        return this.grantAfterFailure(claim.grantId, 'The participant rejected grant creation; retry the request');
      }
      await this.store.unresolvedGrant(claim.grantId, claim.grantCommandId);
      this.log.warn({ err: error, grant: claim.grantId }, 'Test token grant needs reconciliation');
      return this.grantAfterFailure(claim.grantId, GRANT_RECONCILING);
    }
    return present(await this.store.getClaim(claim.grantId));
  }

  private async grantAfterFailure(grantId: string, message: string): Promise<Claim> {
    const claim = present(await this.store.getClaim(grantId));
    if (claim.grantStatus === 'CONFIRMED') return claim;
    const code =
      claim.grantStatus === 'PENDING' && claim.errorCode === 'GRANT_REJECTED'
        ? 'GRANT_REJECTED'
        : claim.grantStatus === 'SUBMITTING' || claim.grantStatus === 'UNRESOLVED'
          ? 'GRANT_UNRESOLVED'
          : undefined;
    throw new Conflict(message, code);
  }

  private async reconcilePreparation(claim: Claim, signer: Signer, preparationId: string | undefined): Promise<Claim> {
    return this.forPreparation(await this.reconcile(claim, signer), preparationId);
  }

  private async forPreparation(current: Claim, preparationId: string | undefined): Promise<Claim> {
    if (preparationId !== undefined && current.preparationId !== preparationId) {
      return present(await this.store.getExcluded(current.accountId, preparationId));
    }
    return current;
  }

  private async reconcile(claim: Claim, signer: Signer): Promise<Claim> {
    if (
      (claim.grantStatus === 'SUBMITTING' || claim.grantStatus === 'UNRESOLVED') &&
      (await this.store.beginGrantRecovery(claim.grantId, claim.grantCommandId))
    ) {
      try {
        const grant = await this.ledger.recoverGrant(claim, signer);
        if (grant) await this.store.confirmGrant(claim.grantId, claim.grantCommandId, grant);
      } catch (error) {
        if (!(error instanceof GrantNotSubmitted)) throw error;
        await this.store.excludeGrant(claim.grantId, claim.grantCommandId);
      }
    }
    if ((claim.status === 'SUBMITTING' || claim.status === 'UNRESOLVED') && claim.preparationId !== null) {
      try {
        const receipt = await this.ledger.recoverClaim(claim, signer);
        if (receipt) await this.store.complete(claim.grantId, claim.preparationId, receipt);
      } catch (error) {
        if (!(error instanceof TokenRejected)) throw error;
        await this.store.rejected(claim.grantId, claim.preparationId);
      }
    }
    return present(await this.store.getClaim(claim.grantId));
  }
}

function sameAmounts(left: readonly Amount[], right: readonly Amount[]): boolean {
  return (
    left.length === right.length &&
    left.every((amount) =>
      right.some(
        (other) =>
          sameInstrument(amount.instrument, other.instrument) &&
          numericUnits(amount.amount) === numericUnits(other.amount),
      ),
    )
  );
}

function requireSameSignature(claim: Claim, signature: string): void {
  if (claim.signature !== null && claim.signature !== signature)
    throw new Conflict('This test token preparation already has a different signature', 'IDEMPOTENCY_CONFLICT');
}
