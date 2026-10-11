import type { Account } from '../iam/accounts.js';
import type { Amount, Balances, Claim, Confirmation, Prepared, Registry, Signer, TestToken } from './model.js';

/** Definite proof that a test-token command has no effect. */
export class TokenRejected extends Error {}

/** Ledger evidence or a durable preparation failure proves the grant command cannot commit. */
export class GrantNotSubmitted extends Error {}

/** Reads balances and executes the operator's grant and the trader's signed claim. */
export interface TokenLedger {
  ledgerEnd(): Promise<bigint>;
  issueGrant(claim: Claim, signer: Signer): Promise<Confirmation>;
  /**
   * Finds the committed grant or retries its stored command. Throws GrantNotSubmitted when
   * ledger evidence or a durable preparation failure proves the command cannot commit;
   * returns undefined while the outcome is unknown.
   */
  recoverGrant(claim: Claim, signer: Signer): Promise<Confirmation | undefined>;
  prepareClaim(claim: Claim, signer: Signer, callerToken: string, expiresAt: string): Promise<Prepared>;
  claim(claim: Claim, signer: Signer, callerToken: string, signature: string): Promise<Confirmation>;
  /** The claim's committed effect, or undefined while the outcome stays unknown. */
  recoverClaim(claim: Claim, signer: Signer): Promise<Confirmation | undefined>;
  balances(signer: Signer, callerToken: string): Promise<Balances>;
  /** Validates a wallet signature before any durable submission work. */
  verify(claim: Claim, signer: Signer, signature: string): void;
}

/** Stores faucet claims and conditionally updates the current grant or signing attempt. */
export interface TokenProgress {
  registry(): Promise<Registry>;
  tokens(): Promise<readonly TestToken[]>;
  signer(account: Account): Promise<Signer>;
  initialize(accountId: string, partyId: string, amounts: readonly Amount[]): Promise<Claim>;
  get(accountId: string, preparationId?: string): Promise<Claim | undefined>;
  getExcluded(accountId: string, preparationId: string): Promise<Claim | undefined>;
  getClaim(grantId: string): Promise<Claim | undefined>;
  claimGrant(grantId: string, offset: bigint): Promise<boolean>;
  confirmGrant(grantId: string, commandId: string, confirmation: Confirmation): Promise<void>;
  beginGrantRecovery(grantId: string, commandId: string): Promise<boolean>;
  unresolvedGrant(grantId: string, commandId: string): Promise<void>;
  savePreparation(grantId: string, preparationId: string, prepared: Prepared): Promise<boolean>;
  claimSubmission(grantId: string, preparationId: string, offset: bigint, signature: string): Promise<boolean>;
  complete(grantId: string, preparationId: string, confirmation: Confirmation): Promise<void>;
  rejected(grantId: string, preparationId: string): Promise<void>;
  rejectedGrant(grantId: string, commandId: string): Promise<void>;
  /** Reset an uncertain grant only after proof that its command cannot commit. */
  excludeGrant(grantId: string, commandId: string): Promise<void>;
  unresolved(grantId: string, preparationId: string): Promise<void>;
}
