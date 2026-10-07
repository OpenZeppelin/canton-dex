# Onboarding

## `template KycAttestation`

Records that a trader passed the operator's KYC checks for the listed pools.

- **Signatory:** `venueOperator`.
- **Observer:** `trader`.

## `template PoolAccess`

Gives an approved trader visibility of `PoolAccess` and authority to call its choices, following the [Vault Access pattern](https://github.com/Moonsong-Labs/canton-vaults/tree/main/patterns/01-vault-access).
This contract authorizes swaps, deposits, [liquidity withdrawals](pool-withdraw-liquidity.md) and expired-allocation recovery while access and KYC remain active.

- **Signatory:** `venueOperator`.
- **Observer:** `trader`.

| Choice | Controller | Action |
| --- | --- | --- |
| **`PoolAccess_RequestSwap`** (nonconsuming) | `trader`. | Validates KYC, pool access and the current operator; creates swap input and receipt allocations. |
| **`PoolAccess_RequestLiquidityDeposit`** (nonconsuming) | `trader`. | Validates KYC, pool access and the current operator; creates base and quote deposit allocations and an LP receipt allocation. |
| **`PoolAccess_RequestLiquidityWithdrawal`** (nonconsuming) | `trader`. | Validates KYC and the current operator; locks LP and authorizes receipt of base and quote. |
| **`PoolAccess_RecoverAllocations`** (nonconsuming) | `trader`. | Validates KYC and the current operator; recovers expired allocations belonging to this trader and pool. |

Each choice takes the pool's current `PoolConfig` and requires that it names the operator that issued this access.

The reviewing operator can approve only pools it currently operates. The backend confirms the party's registration before issuing `KycAttestation` and then one `PoolAccess` per approved pool with that operator's identity. Onboarding completes after all contracts are confirmed. After an [operator change](pool-swap.md#operator-succession), the successor issues both contracts again for each trader it approves.

Diagram source: [onboarding.puml](onboarding.puml). The DEX app renders it under Dev -> Docs -> Daml flows.
