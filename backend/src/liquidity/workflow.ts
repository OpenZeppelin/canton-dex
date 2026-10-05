/**
 * Coordinates wallet-authorized liquidity deposits, withdrawals and recovery.
 *
 * @remarks
 * This facade preserves deposit and withdrawal response shapes. The shared WalletWorkflow
 * validates ownership, fresh wallet authorization, signed preparations and recovery evidence.
 * Liquidity-specific permissions, funding legs and LP calculations remain behind their ports.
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

/** Public LP DTOs over the wallet request protocol. */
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
