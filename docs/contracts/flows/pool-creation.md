# Pool Creation

## `template PoolFactory`

Created by `dvv`, this reusable factory is the app's only entry point for pool creation, and each proposal requires `dvv`'s approval. A handover replaces it with a factory naming the new operator; archiving it blocks acceptance of its pending proposals, which `dvv` can still reject.

- **Signatory:** `dvv`.
- **Observer:** `venueOperator`.

| Choice | Controller | Action |
| --- | --- | --- |
| **`PoolFactory_ProposePool`** (nonconsuming) | `venueOperator` | Validates the settings (pool id, distinct instruments, fee, precisions) and the seed terms, fetches the two seed allocations as `dvv` and checks them against the seed, then creates a pending `PoolProposal`. |

## The seed

Every pool is born funded. Before proposing, the seed provider, any party (the operator, `dvv` or a third party), locks the base and quote amounts in two committed allocations at the reserve registries, with `dvv` as executor, the factory as the settlement contract and a settlement id (`seedId`) encoding the pool id, both amounts and the deadline. There is no LP allocation: the seed's share count, `sqrt(base · quote)` floored to ten decimals (`initialLpSupply`), becomes the pool's `lockedSupply`, counted in the LP supply but never minted and never redeemable. Acceptance settles the seed. After a rejection or a withdrawal the seed stays locked until its deadline, when the provider withdraws it at the registries, as after a lapsed deadline.

## `template PoolProposal`

Stores the proposed settings, the seed and the factory reference.

- **Signatory:** `venueOperator`.
- **Observer:** `dvv`.

| Choice | Controller | Action |
| --- | --- | --- |
| **`PoolProposal_Accept`** | `dvv` | Consumes the proposal, checks its factory, the three registries' factories and the seed's deadline, creates `Pool` and `PoolConfig`, settles the seed into the pool account, and creates the funded `PoolState` and the seed's `LiquidityReceipt` (`LiquiditySeeded`), all atomically. Takes the reserve registries' issuer arguments (`seedArgs`) and returns the four contract ids. |
| **`PoolProposal_Reject`** | `dvv` | Consumes the proposal and touches nothing else: the seed stays locked until its deadline, when the provider recovers it. Exercising the seed allocations would run their implementations with `dvv`'s authority. |
| **`PoolProposal_Withdraw`** | `venueOperator` | Consumes the proposal; the seed stays locked until its deadline. |

Tests: `test_acceptance_seeds_and_locks_pool`, `test_proposal_checks_settings_and_seed`, `test_acceptance_checks_factory_tokens_deadline`, `test_rejection_and_withdrawal_leave_seed_until_deadline`, `test_rejection_survives_recovered_seed`, `test_reject_refuses_seed_of_self_named_admins`, `test_seed_locked_by_any_party`, `test_pending_proposal_rejected_after_handover`.

![Pool creation flow](images/pool-creation.png)

## Created pool contracts

### `template Pool`

Holds the three tokens (instrument and precision), the reserve account owned by `dvv` and `lockedSupply`. The registries' factories live in `PoolConfig`.

- **Signatory:** `dvv`.
- **Observer:** `venueOperator`, the founding operator; informational after a handover.
- **Lifecycle:** Never recreated. Remains active across settlements, configuration changes and handovers, so pending allocations, which bind its contract id, stay valid.

| Choice | Controller | Action |
| --- | --- | --- |
| **`Pool_SettleSwaps`** (nonconsuming) | `dvv` and `venueOperator` | Settles a batch of swaps in arrival order, checking each attached output against `minOut` and the curve, and returns `SwapBatchResult`. |
| **`Pool_SettleDeposits`** (nonconsuming) | `dvv` and `venueOperator` | Settles a batch of deposits in arrival order with LP minting and returns `DepositBatchResult`. |
| **`Pool_SettleWithdrawals`** (nonconsuming) | `dvv` and `venueOperator` | Settles a batch of LP redemptions in arrival order with burning and returns `WithdrawalBatchResult`. |
| **`Pool_CancelRequest`** (nonconsuming) | `dvv` and `venueOperator` | Cancels one request's remaining allocations as executor with a `CancelReason`; touches no state. |

Each settle choice takes `venueOperator`, `configCid`, `stateCid`, the queue's `requests` in arrival order and `meta`. `venueOperator` is a choice argument that `VenueDelegation` fills from its own field, so the four choices are reachable only through the delegation, where `dvv`'s authority is present; the operator submits alone, reading as `dvv`, and `dvv` never signs a batch. Each batch settles atomically and replaces `PoolState` once. A request that fails one of its own checks (grant, terms, deadline, allocations, signed limits, the curve bound) is skipped with a `SkipReason` and reported in its position in the result while the rest settle; a batch in which every request is skipped leaves the state in place. Pool-level checks (reserve backing, configuration and state match, batch shape) and archived contracts fail the batch.

### `template PoolConfig`

Stores the swap fee and the three registries' current factories. It repeats `dvv` and `venueOperator` from `Pool` because signatories and observers must come from a contract's own fields.

- **Signatory:** `dvv`.
- **Observer:** `venueOperator`, the current operator; replaced at a handover.

| Choice | Controller | Action |
| --- | --- | --- |
| **`PoolConfig_GetPool`** (nonconsuming) | `venueOperator` | Returns the `Pool` data after checking that the pool and the configuration share the same `dvv`. |
| **`PoolConfig_Update`** | `dvv` | Replaces the configuration with a new fee and factories; the factories are re-validated against each instrument's admin when they change. Returns the new contract id. |

### `template PoolState`

Tracks reserves, LP supply and one backing holding per token. It is born funded from the seed with `lpTokenSupply = lockedSupply`; every batch that settles at least one request replaces it with a funded successor that keeps one holding per reserve, and withdrawals keep the supply at or above `lockedSupply`.

- **Signatory:** `dvv`.
- **Observer:** `venueOperator`, the current operator, so the backend quotes from its own projection; replaced at a handover.
- **Lifecycle:** Replaced once per batch that settles something, and at a handover or adoption.
