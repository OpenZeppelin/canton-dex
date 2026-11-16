# Pool Provide Liquidity

## `template PoolAccess`

| Choice | Controller | Action |
| --- | --- | --- |
| **`PoolAccess_RequestLiquidityDeposit`** (nonconsuming) | `trader` | Reserves base and quote and authorizes LP receipt. |
| **`PoolAccess_RecoverAllocations`** (nonconsuming) | `trader` | Recovers the trader's expired allocations for this pool. |

## `template Pool`

| Choice | Controller | Action |
| --- | --- | --- |
| **`Pool_SettleDeposits`** (nonconsuming) | `dvv` and the `venueOperator` argument | Settles a batch of deposits, with refunds and LP mints. |

*Note*: The first deposit must settle alone, and settlement returns unused base and quote to the trader.

![Provide liquidity flow](images/pool-provide-liquidity.png)
