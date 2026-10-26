# Pool Provide Liquidity

An approved `trader` supplies liquidity through `PoolAccess` issued by the pool's current operator during [onboarding](onboarding.md) or after an [operator change](pool-swap.md#operator-succession).

## Request

| Choice | Controller | Action |
| --- | --- | --- |
| **`PoolAccess_RequestLiquidityDeposit`** on `PoolAccess` (nonconsuming) | `trader`. | Checks current access and KYC; allocates base and quote funding and authorizes LP receipt through CIP-0112. |

Returns a **`DepositRequest` record** with the trader, pool, three allocation IDs and signed terms: deposit mode, maximum base and quote amounts, `minLpOut`, ratio bounds and `settlementDeadline`. No LP tokens are minted at request time.

The allocations start without transfer legs: base and quote reserve the maximum amounts, and the LP receipt metadata carries `minLpOut`. Settlement transfers only the accepted deposits, returns unused funding, and mints the full LP output.

## Settlement

| Choice | Controller | Action |
| --- | --- | --- |
| **`VenueDelegation_Settle`** on `VenueDelegation` (nonconsuming) | `venueOperator`. | Checks each provider's access and KYC, then calls `Pool_Settle` with `SettlementBatch_Deposit` and the grant's DVV authorization. |
| **[`Pool_Settle`](pool-swap.md#template-pool)** on `Pool` (nonconsuming) | `dvv` and the `venueOperator` argument. | For `SettlementBatch_Deposit`, verifies the operator in `PoolConfig`, then settles deposits, refunds and LP mints atomically against each request's signed limits. |

`SettlementBatch_Deposit` contains the ordered deposit requests; access evidence passed to `VenueDelegation_Settle` follows the same request order. The choice returns `SettlementResult_Deposit` with the replacement state, liquidity receipt IDs and deposit outcomes.

- **`InitializeOnly`:** Settles individually using the initial ratio set by `dvv`. Total LP supply is `sqrt(accepted base × accepted quote)`, rounded down to 10 decimals. The trader receives this supply minus `0.0000001` LP, which remains permanently unredeemable and has no holding.
- **`Proportional`:** Uses the current reserves and LP supply. LP issuance rounds down; accepted token amounts round up to their precision. Unused amounts return to the trader.

Each deposit uses the updated reserves, supply and holding IDs from the previous deposit. Settlement consolidates each reserve into one holding in `baseAccount` or `quoteAccount`, creates one receipt per request and replaces `PoolState` once. If any request fails, the whole batch rolls back. The permanent minimum keeps reserves backed after all circulating LP is redeemed; the pool never returns to initialization.

## `template LiquidityReceipt`

Shared with [LP withdrawal](pool-withdraw-liquidity.md). Records the request ID, pool, trader, settlement time and a `LiquidityDeposited` outcome containing accepted amounts, refunds and LP tokens delivered.

- **Signatory:** `dvv`.
- **Observers:** `venueOperator` and `trader`.

## Early cancellation

Before `settlementDeadline`, an identified access/KYC screening failure can release a funded deposit early. The backend records a durable cancellation intent and marks the request `CANCELLING`, then submits **`VenueDelegation_CancelRequest`** as `venueOperator` using `dvv`'s existing authorization. It requires no new trader signature or current access/KYC, so revoked access does not prevent the return of funds.

The choice accepts the request's remaining allocations: one to three distinct IDs sharing this pool, settlement and authorizer, with `dvv` as sole executor. It completes **`Allocation_Cancel`** for the submitted allocations atomically with `dvv` as actor. Any remaining base and quote funding return to their original owner and the LP receipt authorization closes. No LP is minted, no receipt is created, and reserves and `PoolState` remain unchanged. Native metadata records only `SCREENING_FAILED`, or `OPERATOR_CHANGED` after an [operator change](pool-swap.md#operator-succession).

The backend requires ledger evidence of release for all three allocations before marking the request `CANCELLED`. It combines prior native withdrawals with matching cancellations and submits only allocations without confirmed release; absence from the active contract set is not release evidence. An unknown cancellation result is recovered using the same stored command ID. If command preparation fails or the first cancellation submission is definitively rejected, it clears the intent and returns the request to `BLOCKED`, or `EXPIRED` after its deadline. A replay rejection alone does not prove that the original submission failed. An unresolved settlement must be recovered before deciding to cancel. Deposit minimum-output or ratio failures do not trigger this early-return path.

## Optional recovery

After `settlementDeadline`, the trader can exercise **`PoolAccess_RecoverAllocations`** on `PoolAccess` to withdraw the remaining allocations through **`Allocation_Withdraw`**. It requires current KYC and `PoolAccess` from the operator that `PoolConfig` names; allocations already withdrawn directly are omitted.

Diagram source: [pool-provide-liquidity.puml](pool-provide-liquidity.puml). The DEX app renders it under Docs → Daml flows.
