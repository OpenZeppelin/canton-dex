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
| **`PoolProposal_Accept`** | `dvv` | Consumes the pending proposal, checks its pool factory, token factories and initial ratio, and creates `Pool`, `PoolConfig`, `PoolState` and `VenueDelegation` atomically. Returns their contract IDs. |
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
| **`Pool_SettleSwaps`** (nonconsuming) | `dvv` and `venueOperator` | Settles a batch of swaps in arrival order and returns `SwapBatchResult`. |
| **`Pool_SettleDeposits`** (nonconsuming) | `dvv` and `venueOperator` | Settles a batch of deposits in arrival order with LP minting and returns `AddLiquidityBatchResult`. |
| **`Pool_SettleWithdrawals`** (nonconsuming) | `dvv` and `venueOperator` | Settles a batch of LP redemptions in arrival order with burning and returns `WithdrawLiquidityBatchResult`. |

Each choice takes `configCid`, `stateCid` and the queue's `requests` in arrival order. Swaps also take `batchId`. Each batch settles atomically and replaces `PoolState` once. The operator may defer a pending request only when a transient check such as `minOut` fails.

Direct settlement requires both `dvv` and the pool's configured `venueOperator`. For delegated settlement, `VenueDelegation` supplies both parties' authority in the same transaction. The multi-hosted `dvv` remains the sole allocation executor.

### `template VenueDelegation`

- **Signatories:** `dvv` and the pool's configured `venueOperator`.

| Choice | Controller | Action |
| --- | --- | --- |
| **`VenueDelegation_Execute`** (nonconsuming) | `authorization.actor` | Checks the operator's venue-wide grant, then settles a batch or cancels one pending swap. |
| **`VenueDelegation_Revoke`** | `dvv` | Archives this pool's delegation. The same grant can still authorize operations on other pools. |

`dvv` issues the venue-wide `AuthorizationGrant` separately. To rotate the delegated operator, it revokes the old grant and issues one to the successor. Existing pools keep their contract IDs.

### `template PoolConfig`

Stores the swap fee and initial ratio. It repeats `dvv` and `venueOperator` from `Pool` because signatories and observers must come from a contract's own fields.

- **Signatory:** `dvv`.
- **Observer:** `venueOperator`.

| Choice | Controller | Action |
| --- | --- | --- |
| **`PoolConfig_GetPool`** (nonconsuming) | `venueOperator` | Returns the `Pool` data after checking that the pool and configuration share the same `dvv` and `venueOperator`. |
| **`PoolConfig_Update`** | `dvv` | Replaces the configuration with a new fee, preserving the operator and initial ratio. Returns the new contract ID. |

### `template PoolState`

Tracks reserves, one backing holding per token and total LP supply. All amounts start at zero with no holdings. The first settled deposit creates both holdings, and every later settlement merges into them, so each reserve is always backed by exactly one holding.

- **Signatory:** `dvv`.
- **Observers:** none.
- **Lifecycle:** Replaced once per swap batch or liquidity settlement.
