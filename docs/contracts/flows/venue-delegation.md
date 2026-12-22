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

The contracts also let `dvv` move the venue to another operator (`VenueDelegation_Handover`, `VenueDelegation_AdoptPools`); the reference backend does not support it yet.

Tests: `test_settle_requires_delegation`, `test_revoke_stops_settlement_until_new_delegation`.

The venue's operating states and who moves between them: [architecture, risk management](../../architecture.md#7-risk-management).

![Venue delegation flow](images/venue-delegation.png)
