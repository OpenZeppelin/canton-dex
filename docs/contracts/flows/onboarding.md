# Onboarding

## `template PoolAccess`

`PoolAccess` is the trader's main entry point to the pool, following the [Vault Access pattern](https://github.com/Moonsong-Labs/canton-vaults/tree/main/patterns/01-vault-access).
The operator creates one per trader and pool once the trader has passed KYC off-ledger, so the grant is the on-ledger record of that approval.
Approved traders use its choices to request swaps, deposit or withdraw liquidity, and recover expired allocations while the grant remains active.

- **Signatory:** `venueOperator`.
- **Observer:** `trader`.

*Note*: All choices validate pool access and the current operator.

| Choice | Controller | Action |
| --- | --- | --- |
| **`PoolAccess_RequestSwap`** (nonconsuming) | `trader` | Creates swap input and receipt allocations. |
| **`PoolAccess_RequestLiquidityDeposit`** (nonconsuming) | `trader` | Creates base and quote deposit allocations and an LP receipt allocation. |
| **`PoolAccess_RequestLiquidityWithdrawal`** (nonconsuming) | `trader` | Locks LP and authorizes receipt of base and quote. |
| **`PoolAccess_RecoverAllocations`** (nonconsuming) | `trader` | Recovers expired allocations belonging to this trader and pool. |

Each choice receives a `PoolConfig` and checks that its pool and operator match `PoolAccess`.

Archiving a `PoolAccess` blocks further requests for that pool. Revoking a trader entirely means archiving each of their grants.

![Onboarding flow](images/onboarding.png)
