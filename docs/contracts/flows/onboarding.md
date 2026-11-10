# Onboarding

## `template KycAttestation`

Records that a trader passed the operator's KYC checks for the listed pools.

- **Signatory:** `venueOperator`.
- **Observer:** `trader`.

## `template PoolAccess`

`PoolAccess` is the trader's main entry point to the pool, following the [Vault Access pattern](https://github.com/Moonsong-Labs/canton-vaults/tree/main/patterns/01-vault-access).
Approved traders use its choices to request swaps, deposit or withdraw liquidity, and recover expired allocations while their access and KYC remain active.

- **Signatory:** `venueOperator`.
- **Observer:** `trader`.

*Note*: All choices validate KYC, pool access and the current operator.

| Choice | Controller | Action |
| --- | --- | --- |
| **`PoolAccess_RequestSwap`** (nonconsuming) | `trader` | Creates swap input and receipt allocations. |
| **`PoolAccess_RequestLiquidityDeposit`** (nonconsuming) | `trader` | Creates base and quote deposit allocations and an LP receipt allocation. |
| **`PoolAccess_RequestLiquidityWithdrawal`** (nonconsuming) | `trader` | Locks LP and authorizes receipt of base and quote. |
| **`PoolAccess_RecoverAllocations`** (nonconsuming) | `trader` | Recovers expired allocations belonging to this trader and pool. |

Each choice receives a `PoolConfig` and checks that its pool and operator match `PoolAccess`.

The operator can approve a trader's access to the actions defined in `PoolAccess`, only for pools it operates.
As a safeguard, the operator can archive `PoolAccess` to immediately block further requests through it if a problem arises.

![Onboarding flow](images/onboarding.png)
