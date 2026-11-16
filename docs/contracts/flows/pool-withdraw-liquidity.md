# Pool Withdraw Liquidity

## `template PoolAccess`

| Choice | Controller | Action |
| --- | --- | --- |
| **`PoolAccess_RequestLiquidityWithdrawal`** (nonconsuming) | `trader` | Reserves LP tokens for burning and authorizes receipt of base and quote. |
| **`PoolAccess_RecoverAllocations`** (nonconsuming) | `trader` | Recovers the trader's expired allocations for this pool. |

## `template Pool`

| Choice | Controller | Action |
| --- | --- | --- |
| **`Pool_SettleWithdrawals`** (nonconsuming) | `dvv` and the `venueOperator` argument | Settles a batch of withdrawals, with LP burns and base and quote payouts. |

*Note*: Payouts are proportional to the LP redeemed, and a permanent minimum of LP supply is not redeemable.

![Pool withdrawal flow](images/pool-withdraw-liquidity.png)
