# Pool Swap

## `template PoolAccess`

| Choice | Controller | Action |
| --- | --- | --- |
| **`PoolAccess_RequestSwap`** (nonconsuming) | `trader` | Reserves input tokens and authorizes output receipt. |
| **`PoolAccess_RecoverAllocations`** (nonconsuming) | `trader` | Recovers the trader's expired allocations for this pool. |

## `template Pool`

| Choice | Controller | Action |
| --- | --- | --- |
| **`Pool_SettleSwaps`** (nonconsuming) | `dvv` and `venueOperator` | Settles an ordered batch of swaps and creates swap receipts. |

*Note*: Each swap uses the reserves left by the previous swap; any failure rolls back the whole batch. Backend steps show the intended orchestration, which is not implemented in this branch.

![Pool swap flow](images/pool-swap.png)
