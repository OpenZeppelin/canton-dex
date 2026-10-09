/**
 * Exposes liquidity deposits, withdrawals, recovery and positions through WalletWorkflow.
 *
 * @remarks
 * Converts shared wallet responses to the liquidity API shapes. WalletWorkflow checks ownership
 * and signed preparations, rechecks pool access and reconciles submissions from ledger evidence.
 * Its ledger port supplies LP calculations, allocation preparation and recovery effects.
 *
 * @packageDocumentation
 */
import type { Account } from '../iam/accounts.js';
import { liquidityView, type WalletFamily, type WalletPreparation } from '../operations/wallet-model.js';
import type { WalletWorkflow } from '../operations/wallet-workflow.js';
import type { Submission } from '../swaps/model.js';
import type {
  Activity,
  DepositQuoteInput,
  Kind,
  Preparation,
  PrepareDepositInput,
  PrepareWithdrawalInput,
  WithdrawalQuoteInput,
} from './model.js';

function family(kind: Kind): Exclude<WalletFamily, 'swap'> {
  return kind === 'DEPOSIT' ? 'deposit' : 'withdraw';
}
function view(prepared: WalletPreparation<'deposit' | 'withdraw'>): Preparation {
  const { family: _family, ...fields } = prepared;
  return fields;
}

/** Maps deposit and withdrawal request kinds to their wallet request families. */
export class LiquidityWorkflow {
  constructor(private readonly requests: WalletWorkflow) {}
  quoteDeposit(caller: Account, token: string, input: DepositQuoteInput) {
    return this.requests.quote({ family: 'deposit', input }, caller, token);
  }
  quoteWithdrawal(caller: Account, token: string, input: WithdrawalQuoteInput) {
    return this.requests.quote({ family: 'withdraw', input }, caller, token);
  }
  async prepareDeposit(caller: Account, token: string, input: PrepareDepositInput) {
    return view(await this.requests.prepare({ family: 'deposit', input }, caller, token));
  }
  async prepareWithdrawal(caller: Account, token: string, input: PrepareWithdrawalInput) {
    return view(await this.requests.prepare({ family: 'withdraw', input }, caller, token));
  }
  async submit(kind: Kind, caller: Account, token: string, input: Submission) {
    return liquidityView(await this.requests.accept(family(kind), 'SUBMIT', null, caller, token, input));
  }
  async get(id: string, kind: Kind, caller: Account) {
    return liquidityView(await this.requests.get(family(kind), id, caller));
  }
  async activity(
    caller: Account,
    kind: Kind,
    limit: number,
    cursor: string | null,
    status: string | null,
  ): Promise<Activity> {
    const page = await this.requests.activity(family(kind), caller, limit, cursor, status);
    return { ...page, items: page.items.map(liquidityView) };
  }
  positions(caller: Account, token: string) {
    return this.requests.positions(caller, token);
  }
  async prepareRecovery(id: string, kind: Kind, caller: Account, token: string) {
    return view(await this.requests.reclaim(family(kind), id, caller, token));
  }
  async recover(id: string, kind: Kind, caller: Account, token: string, input: Submission) {
    return liquidityView(await this.requests.accept(family(kind), 'RECOVER', id, caller, token, input));
  }
  reconcile() {
    return this.requests.reconcile('liquidity');
  }
}
