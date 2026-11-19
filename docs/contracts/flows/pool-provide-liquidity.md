# Pool Provide Liquidity

## `template PoolAccess`

| Choice | Controller | Action |
| --- | --- | --- |
| **`PoolAccess_RequestLiquidityDeposit`** (nonconsuming) | `trader` | Reserves base and quote and authorizes LP receipt. |

## `template Pool`

| Choice | Controller | Action |
| --- | --- | --- |
| **`Pool_SettleDeposits`** (nonconsuming) | `dvv` and the pool's `venueOperator` | Settles a batch of deposits, with refunds and LP mints. |

*Note*: The first deposit must settle alone, and settlement returns unused base and quote to the trader.
Each queued request carries the trader's `PoolAccess`; settlement fails unless that grant is still active. Expired allocations are recovered directly through CIP-0112 `Allocation_Withdraw`, without a grant.

![Provide liquidity flow](images/pool-provide-liquidity.png)
