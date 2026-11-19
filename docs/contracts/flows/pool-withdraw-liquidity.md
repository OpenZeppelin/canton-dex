# Pool Withdraw Liquidity

## `template PoolAccess`

| Choice | Controller | Action |
| --- | --- | --- |
| **`PoolAccess_RequestLiquidityWithdrawal`** (nonconsuming) | `trader` | Reserves LP tokens for burning and authorizes receipt of base and quote. |

## `template Pool`

| Choice | Controller | Action |
| --- | --- | --- |
| **`Pool_SettleWithdrawals`** (nonconsuming) | `dvv` and the pool's `venueOperator` | Settles a batch of withdrawals, with LP burns and base and quote payouts. |

*Note*: Payouts are proportional to the LP redeemed, and a permanent minimum of LP supply is not redeemable.
Each queued request carries the trader's `PoolAccess`; settlement fails unless that grant is still active. Expired allocations are recovered directly through CIP-0112 `Allocation_Withdraw`, without a grant.

![Pool withdrawal flow](images/pool-withdraw-liquidity.png)
