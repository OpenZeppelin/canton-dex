import type { Account } from '../iam/accounts.js';
import type {
  WalletActivity,
  WalletConfirmation,
  WalletFamily,
  WalletObservation,
  WalletPending,
  WalletQuote,
  WalletQuoteOperation,
  WalletQuoteRecord,
  WalletRequest,
  WalletSigning,
  WalletTermsOperation,
  Positions,
} from './wallet-model.js';

/** Definite ledger proof that a wallet command did not commit. */
export class WalletRejected extends Error {
  constructor(
    readonly code: string,
    message: string,
  ) {
    super(message);
  }
}

export type WalletObservations = ReadonlyMap<string, PromiseSettledResult<WalletConfirmation | undefined>>;

/** Prepares participant transactions; recovery reads evidence without resubmitting wallet commands. */
export interface WalletLedger {
  offset(): Promise<bigint>;
  requireAccess(caller: Account, poolId: string): Promise<void>;
  quote<I extends WalletQuoteOperation>(
    operation: I,
    quoteId: string,
    caller: Account,
    accessToken: string,
  ): Promise<WalletQuote<I['family']>>;
  prepare(
    operation: WalletTermsOperation,
    requestId: string,
    commandId: string,
    caller: Account,
    accessToken: string,
  ): Promise<WalletSigning>;
  verify(signing: WalletSigning, signature: string, caller: Account): Promise<void>;
  submit<F extends WalletFamily>(
    pending: WalletPending<F>,
    caller: Account,
    accessToken: string,
  ): Promise<WalletConfirmation<F>>;
  recover<F extends WalletFamily>(pending: WalletPending<F>): Promise<WalletConfirmation<F> | undefined>;
  /** Observes the complete tracked family at a fresh snapshot, or an explicitly bounded earlier end. */
  observeMany(
    family: 'swap' | 'liquidity',
    pending: readonly WalletObservation[],
    requestedEnd?: bigint,
  ): Promise<WalletObservations>;
  prepareRecovery<F extends WalletFamily>(
    commandId: string,
    request: WalletRequest<F>,
    caller: Account,
    accessToken: string,
  ): Promise<WalletSigning>;
  executeRecovery<F extends WalletFamily>(
    pending: WalletPending<F>,
    caller: Account,
    accessToken: string,
  ): Promise<WalletConfirmation<F>>;
  positions(caller: Account, accessToken: string): Promise<Positions>;
}

/** Admission, durable dispatch and observed progress for all wallet request families. */
export interface WalletProgress {
  saveQuote(record: WalletQuoteRecord, caller: Account): Promise<void>;
  quote<F extends WalletFamily>(family: F, id: string, caller: Account): Promise<WalletQuote<F>>;
  preparedQuote<F extends WalletFamily>(
    family: F,
    quoteId: string,
    caller: Account,
  ): Promise<WalletPending<F> | undefined>;
  savePreparation<I extends WalletTermsOperation>(
    operation: I,
    requestId: string,
    preparationId: string,
    commandId: string,
    quoteId: string,
    caller: Account,
    signing: WalletSigning,
  ): Promise<WalletPending<I['family']>>;
  latestRecovery<F extends WalletFamily>(
    family: F,
    requestId: string,
    caller: Account,
  ): Promise<WalletPending<F> | undefined>;
  saveRecovery<F extends WalletFamily>(
    family: F,
    requestId: string,
    preparationId: string,
    commandId: string,
    caller: Account,
    signing: WalletSigning,
    clock: () => bigint,
  ): Promise<WalletPending<F>>;
  begin(
    preparationId: string,
    caller: Account,
    signature: string,
    offset: bigint,
    clock: () => bigint,
  ): Promise<boolean>;
  confirm(preparationId: string, confirmation: WalletConfirmation): Promise<void>;
  uncertain(preparationId: string): Promise<void>;
  rejected(preparationId: string, failure: WalletRejected): Promise<void>;
  hasProgress(family: 'swap' | 'liquidity'): Promise<boolean>;
  unresolved(family?: 'swap' | 'liquidity', poolIds?: readonly string[]): Promise<WalletPending[]>;
  tracked(family?: 'swap' | 'liquidity', poolIds?: readonly string[]): Promise<WalletObservation[]>;
  pendingOwned<F extends WalletFamily>(family: F, id: string, caller: Account): Promise<WalletPending<F>>;
  owned<F extends WalletFamily>(family: F, id: string, caller: Account): Promise<WalletRequest<F>>;
  activity<F extends WalletFamily>(
    family: F,
    caller: Account,
    limit: number,
    cursor: string | null,
    status: string | null,
  ): Promise<WalletActivity<F>>;
}
