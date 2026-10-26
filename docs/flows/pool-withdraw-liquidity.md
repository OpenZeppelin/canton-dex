# Pool Withdraw Liquidity

A `trader` redeems LP tokens for proportional base and quote reserves. Withdrawal requires KYC and `PoolAccess` from the pool's current operator, including after an [operator change](pool-swap.md#operator-succession).

## Request

| Choice | Controller | Action |
| --- | --- | --- |
| **`PoolAccess_RequestLiquidityWithdrawal`** on `PoolAccess` (nonconsuming) | `trader`. | Locks LP tokens for burning and authorizes receipt of base and quote through three CIP-0112 allocations. |

Returns a **`WithdrawalRequest` record** with the trader, pool, allocation IDs and signed terms: LP amount, `minBaseOut`, `minQuoteOut` and `settlementDeadline`.

## Settlement

| Choice | Controller | Action |
| --- | --- | --- |
| **`VenueDelegation_Settle`** on `VenueDelegation` (nonconsuming) | `venueOperator`. | Checks each trader's access and KYC, then calls `Pool_Settle` with `SettlementBatch_Withdrawal` and the grant's DVV authorization. |
| **[`Pool_Settle`](pool-swap.md#template-pool)** on `Pool` (nonconsuming) | `dvv` and the `venueOperator` argument. | For `SettlementBatch_Withdrawal`, verifies the operator in `PoolConfig`, then settles LP burns and base/quote payouts atomically against each request's signed limits and deadline. |

`SettlementBatch_Withdrawal` contains the ordered withdrawal requests; access evidence passed to `VenueDelegation_Settle` follows the same request order. The choice returns `SettlementResult_Withdrawal` with the replacement state, liquidity receipt IDs and withdrawal outcomes.

The base and quote receipt allocations carry their minimum outputs in metadata and start without transfer legs. Settlement checks these limits and supplies both full payouts; the LP burn amount is fixed at request time.

Each payout is `LP amount × reserve / total LP supply`, rounded down to the asset's precision. Only circulating LP can be redeemed: the permanent `0.0000001` LP minimum and its backing remain.

Each withdrawal uses the updated reserves, supply and holding IDs from the previous withdrawal. Settlement consolidates the remaining reserves, creates one **`LiquidityReceipt`** per request with its `LiquidityWithdrawn` outcome, and replaces `PoolState` once. If any request fails, the whole batch rolls back.

- **Receipt signatory:** `dvv`.
- **Receipt observers:** `venueOperator` and `trader`.

## Early cancellation

Before `settlementDeadline`, an identified access/KYC screening failure can return the locked LP early. The backend records a durable cancellation intent and marks the request `CANCELLING`, then submits **`VenueDelegation_CancelRequest`** as `venueOperator` using `dvv`'s existing authorization. It requires no new trader signature or current access/KYC, so revoked access does not prevent the return of funds.

The choice accepts the request's remaining allocations: one to three distinct IDs sharing this pool, settlement and authorizer, with `dvv` as sole executor. It completes **`Allocation_Cancel`** for the submitted allocations atomically with `dvv` as actor. Any remaining LP tokens return to their original owner and the base and quote receipt authorizations close. No LP is burned, no receipt is created, and reserves and `PoolState` remain unchanged. Native metadata records only `SCREENING_FAILED`, or `OPERATOR_CHANGED` after an [operator change](pool-swap.md#operator-succession).

The backend requires ledger evidence of release for all three allocations before marking the request `CANCELLED`. It combines prior native withdrawals with matching cancellations and submits only allocations without confirmed release; absence from the active contract set is not release evidence. An unknown cancellation result is recovered using the same stored command ID. If command preparation fails or the first cancellation submission is definitively rejected, it clears the intent and returns the request to `BLOCKED`, or `EXPIRED` after its deadline. A replay rejection alone does not prove that the original submission failed. An unresolved settlement must be recovered before deciding to cancel. Withdrawal minimum-output failures do not trigger this early-return path.

## Optional recovery

After `settlementDeadline`, a trader with current access and KYC from the operator that `PoolConfig` names can exercise **`PoolAccess_RecoverAllocations`** on `PoolAccess`. **`Allocation_Withdraw`** returns any still-allocated LP tokens and closes the remaining receipt authorizations. Allocations already withdrawn directly are omitted.

Diagram source: [pool-withdraw-liquidity.puml](pool-withdraw-liquidity.puml). The DEX app renders it under Docs → Daml flows.
