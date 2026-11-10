# Pool Creation

## `template PoolFactory`

Created by `dvv`, this reusable factory is the app's only entry point for pool creation, and each proposal requires `dvv`'s approval. Archiving it blocks acceptance of its pending proposals.

- **Signatory:** `dvv`.
- **Observer:** `venueOperator`.

| Choice | Controller | Action |
| --- | --- | --- |
| **`PoolFactory_ProposePool`** (nonconsuming) | `venueOperator` | Validates settings and creates a pending `PoolProposal`. |

## `template PoolProposal`

Stores the proposed settings and factory reference.

- **Signatory:** `venueOperator`.
- **Observer:** `dvv`.

| Choice | Controller | Action |
| --- | --- | --- |
| **`PoolProposal_Accept`** | `dvv` | Consumes the pending proposal, checks its pool factory, token factories and initial ratio, and creates `Pool`, `PoolConfig` and `PoolState` atomically. Returns their contract IDs. |
| **`PoolProposal_Reject`** | `dvv` | Rejects and archives the pending proposal. |
| **`PoolProposal_Withdraw`** | `venueOperator` | Withdraws and archives the operator's pending proposal. |

![Pool creation flow](images/pool-creation.png)

## Created pool contracts

### `template Pool`

- **Signatory:** `dvv`.
- **Observer:** `venueOperator`.
- **Lifecycle:** Remains active across settlements and configuration changes.

| Choice | Controller | Action |
| --- | --- | --- |
| **`Pool_SettleSwaps`** (nonconsuming) | `dvv` and the `venueOperator` argument | Settles an ordered batch of [swaps](https://github.com/OpenZeppelin/canton-dex/blob/b9044c3782a41a4e41d894f2f0dcbe623f2af614/docs/flows/pool-swap.md) and returns `SwapBatchResult`. |
| **`Pool_SettleDeposits`** (nonconsuming) | `dvv` and the `venueOperator` argument | Settles an ordered batch of [deposits with LP minting](https://github.com/OpenZeppelin/canton-dex/blob/b9044c3782a41a4e41d894f2f0dcbe623f2af614/docs/flows/pool-provide-liquidity.md) and returns `AddLiquidityBatchResult`. |
| **`Pool_SettleWithdrawals`** (nonconsuming) | `dvv` and the `venueOperator` argument | Settles an ordered batch of [LP redemptions with burning](https://github.com/OpenZeppelin/canton-dex/blob/b9044c3782a41a4e41d894f2f0dcbe623f2af614/docs/flows/pool-withdraw-liquidity.md) and returns `WithdrawLiquidityBatchResult`. |

Each choice takes `venueOperator`, `configCid`, `stateCid` and `requests` for its operation; swaps also take `batchId`. Each batch settles atomically and replaces `PoolState` once.

All three choices require authorization from both `dvv` and the operator named by `PoolConfig`, without changing `dvv`'s permissions on the token registries. As pool signatory and sole allocation executor, `dvv` authorizes the native token effects within each choice.

### `template PoolConfig`

Stores the pool's operator, swap fee and initial ratio.

- **Signatory:** `dvv`.
- **Observer:** `venueOperator`.

| Choice | Controller | Action |
| --- | --- | --- |
| **`PoolConfig_GetPool`** (nonconsuming) | `venueOperator` | Returns the `Pool` data after checking that the pool and configuration share the same `dvv`. |
| **`PoolConfig_Update`** | `dvv` | Replaces the configuration with a new fee, preserving the operator and initial ratio. Returns the new contract ID. |

### `template PoolState`

Tracks reserves, their backing holding IDs and total LP supply. All amounts start at zero, with no holdings. The first [settled deposit](https://github.com/OpenZeppelin/canton-dex/blob/b9044c3782a41a4e41d894f2f0dcbe623f2af614/docs/flows/pool-provide-liquidity.md) creates the reserve holdings.

- **Signatory:** `dvv`.
- **Observers:** none.
- **Lifecycle:** Replaced once per swap batch or liquidity settlement.
