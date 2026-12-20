# Venue Delegation

## `template VenueDelegation`

Carries `dvv`'s authority to the current venue operator. `dvv` creates one per venue, naming the operator; the operator settles, cancels, grants and revokes through this contract alone, and `dvv` never submits a batch. The `Pool` settle and cancel choices name the operator as a choice argument beside `dvv`, which only this contract fills, so they are reachable from nowhere else. Exactly one delegation is meant to be active per venue; the ledger holds no index for that, so `dvv`'s tooling keeps it.

- **Signatory:** `dvv`.
- **Observer:** `venueOperator`.

| Choice | Controller | Action |
| --- | --- | --- |
| **`VenueDelegation_GrantPoolAccess`** (nonconsuming) | `venueOperator` | Creates a `PoolAccess` for a trader and the configuration's pool. |
| **`VenueDelegation_RevokePoolAccess`** (nonconsuming) | `venueOperator` | Archives a grant of the configuration's pool, whoever issued it. |
| **`VenueDelegation_SettleSwaps`**, **`_SettleDeposits`**, **`_SettleWithdrawals`** (nonconsuming) | `venueOperator` | Exercise the matching `Pool` choice with this delegation's operator; the operator named in the batch is replaced. |
| **`VenueDelegation_CancelRequest`** (nonconsuming) | `venueOperator` | Exercises `Pool_CancelRequest` with this delegation's operator. |
| **`VenueDelegation_Revoke`** | `dvv` | Archives the delegation. Pools, states and pending allocations are untouched; nothing settles until `dvv` creates a new delegation. |
| **`VenueDelegation_Handover`** | `dvv` | In one transaction replaces the delegation, the factory and each listed pool's configuration and state with identical successors naming the new operator. Returns their contract ids. |
| **`VenueDelegation_AdoptPools`** (nonconsuming) | `dvv` | Replaces the configuration and state of pools naming another operator with successors naming this delegation's operator: the repair for a pool left out of a handover. |

*Notes*:

- A handover is value-neutral: it moves no holding, changes no supply and exercises no registry choice. `Pool` is never recreated, so pending allocations, which bind its contract id, stay valid and settle under the new operator; grants are signed by `dvv` and keep their contract ids. A batch citing a pre-handover configuration or state fails at fetch. The previous operator can no longer settle, cancel, grant, revoke or propose.
- A proposal pending at a handover can no longer be accepted, because its factory is archived; `dvv` rejects it, and the seed returns at its deadline.
- A pool omitted from the handover list is settleable by nobody until `dvv` adopts it; its traders' allocations expire and are withdrawn meanwhile.

Tests: `test_settle_requires_delegation`, `test_revoke_stops_settlement_until_new_delegation`, `test_handover_moves_listed_pools_and_keeps_grants`, `test_adopt_recovers_pool_omitted_from_handover`, `test_pending_proposal_rejected_after_handover`.

The venue's operating states and who moves between them: [architecture, risk management](../../architecture.md#7-risk-management).

![Venue delegation flow](images/venue-delegation.png)
