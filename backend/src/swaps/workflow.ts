/**
 * Exposes swap quotes, signed requests, withdrawals and activity through WalletWorkflow.
 *
 * @remarks
 * Converts shared wallet responses to the swap API shapes. WalletWorkflow checks ownership and
 * signed preparations, rechecks pool access and reconciles submissions from ledger evidence.
 * Its ledger port supplies pricing and transaction preparation.
 *
 * @packageDocumentation
 */
import type { Account } from '../iam/accounts.js';
import { swapView, type WalletPreparation } from '../operations/wallet-model.js';
import type { WalletWorkflow } from '../operations/wallet-workflow.js';
import type { Activity, Preparation, PrepareInput, QuoteInput, Submission } from './model.js';

function view(prepared: WalletPreparation<'swap'>): Preparation {
  const { family: _family, requestId, recoveryEffects: _effects, action, ...fields } = prepared;
  return { ...fields, swapId: requestId, action: action === 'SUBMIT' ? 'SUBMIT' : 'WITHDRAW' };
}

/** Maps shared request IDs and recovery actions to the swap API fields. */
export class SwapWorkflow {
  constructor(private readonly requests: WalletWorkflow) {}
  quote(caller: Account, token: string, input: QuoteInput) {
    return this.requests.quote({ family: 'swap', input }, caller, token);
  }
  async prepare(caller: Account, token: string, input: PrepareInput) {
    return view(await this.requests.prepare({ family: 'swap', input }, caller, token));
  }
  async submit(caller: Account, token: string, input: Submission) {
    return swapView(await this.requests.accept('swap', 'SUBMIT', null, caller, token, input));
  }
  async get(id: string, caller: Account) {
    return swapView(await this.requests.get('swap', id, caller));
  }
  async activity(caller: Account, limit: number, cursor: string | null, status: string | null): Promise<Activity> {
    const page = await this.requests.activity('swap', caller, limit, cursor, status);
    return { ...page, items: page.items.map(swapView) };
  }
  async prepareWithdrawal(id: string, caller: Account, token: string) {
    return view(await this.requests.reclaim('swap', id, caller, token));
  }
  async withdraw(id: string, caller: Account, token: string, input: Submission) {
    return swapView(await this.requests.accept('swap', 'RECOVER', id, caller, token, input));
  }
  reconcile() {
    return this.requests.reconcile('swap');
  }
}
