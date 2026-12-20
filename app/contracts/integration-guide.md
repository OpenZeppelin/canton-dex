# Integration guide

What a submitter needs beyond the [README](README.md): who submits what, what each command
must disclose, how the operator prepares a batch and a cancel, and where the ledger stops and
the backend starts. The backend's obligations are the `OFF-n` list in
`artifacts/03-invariants.md`; the design rationale is in [`docs/dex.md`](../../docs/dex.md), and
the venue's components and signing paths are in [`docs/architecture.md`](../../docs/architecture.md).

## Topology

| Party | Hosting | Submits |
|---|---|---|
| `dvv` | several participants, confirmation threshold above one; confirmation permission at most on any node the backend controls | `PoolProposal_Accept`, `PoolProposal_Reject`, `PoolConfig_Update`, the creation of `PoolFactory` and `VenueDelegation`, `VenueDelegation_Revoke`, `VenueDelegation_Handover`, `VenueDelegation_AdoptPools`; each externally signed and consortium approved |
| `venueOperator` | the operator's participant, which hosts `dvv` with confirmation permission | `PoolFactory_ProposePool` and every `VenueDelegation_*` choice it controls, each as `actAs venueOperator`, `readAs dvv`; `PoolProposal_Withdraw` as the operator alone |
| trader | own participant, or an external party whose keys stay in its wallet | the three `PoolAccess_Request*` choices and `Allocation_Withdraw` after the deadline |
| registry admins | the issuers' participants | their own registry operations |

Every participant that hosts a stakeholder vets the three registries' DARs, the CIP-0112
interface DARs and `canton-dex-ri`: the DVV's hosts and the operator's node before the venue
starts, each trader's node before its first request.

The operator needs the DVV's view: the traders' grants, and after a handover the `Pool`, are
visible only to `dvv`. Hosting `dvv` on the operator's node, as in the table, gives it.
Alternatively a separate service reads as `dvv` and passes those contracts to the operator as
explicit disclosures.

## Patterns

### Disclosures per command

The venue contracts have no public observers, so every command carries the contracts it reads as
explicit disclosures.

| Command | Disclose | Read as |
|---|---|---|
| `PoolFactory_ProposePool` | nothing | `dvv`, which fetches the seed allocations as their executor |
| `PoolProposal_Accept` | the reserve registries' rules contracts, unless `dvv` reads them itself | nothing; the test suite reads as the registrars instead of disclosing |
| `PoolProposal_Reject` | nothing | nothing; the rejection reads no other contract |
| `PoolAccess_Request*` | the rules of the registries the request touches, `Pool`, `PoolConfig` | the trader alone |
| `VenueDelegation_Settle*` | the rules of the registries the batch touches, `Pool`, `PoolConfig`, the two reserve holdings of the cited `PoolState` and any locked holdings `dvv` cannot read | `dvv`, for the traders' allocations |
| `VenueDelegation_CancelRequest` | `Pool` and any locked holdings `dvv` cannot read | `dvv` |
| `VenueDelegation_GrantPoolAccess`, `_RevokePoolAccess` | nothing further; the operator observes the configuration | `dvv` |

Disclose current contracts only: a command that discloses a reserve holding a previous batch
consumed is rejected by the ledger. Serve traders the current `PoolConfig` and `PoolState` from
the ledger and never a cached, replaced one. After a handover the new operator receives `Pool`
as a disclosed contract and observes the new configurations and states directly.

If a pool uses a factory from an external registry, copy the DAR whose main package defines that
factory to `app/contracts/dars/registries/`. Create the directory if needed. Run
`make -C app docker-run` for Docker or `make -C app build-contracts` for a native backend.
The build generates a manifest for each DAR and copies both files to the backend's DAR directory.
If the factory moves to a new package, copy the new DAR and rebuild.

If the DVV can't read a factory, get its `contractId` and `templateId` from the registry admin's
disclosure. On the venue backend, list these pairs in `DEX_REGISTRY_FACTORY_DISCLOSURES` as a JSON
array. During remote-party onboarding, the backend uses the contract IDs in the active `PoolConfig`
to find the factory packages. It checks that the participants have vetted those packages and their dependencies.
Update the pair when the registry replaces the factory.

### Preparing a request

- The settlement id is `swapId`, `depositId` or `withdrawalId` of the signed terms. Store the
  request under it, with the allocation cids the request choice returned, the grant cid, the
  trader and the terms; those cids are the only ones a cancel may cite.
- The minimums ride on the receipt allocations as canonical decimal text under `minOutKey`,
  `minLpOutKey`, `minBaseOutKey` and `minQuoteOutKey`; wallets render these keys before the
  trader signs. Other keys ride through untouched: settlement compares the keys it requires and
  ignores the rest.
- Each request choice takes one holding per asset; consolidation is the wallet's.
- Deadlines are minutes. The request choice fails at or past the deadline; settlement skips the
  request as `Expired` at or past it. Keep the margin above the ledger-time tolerance plus the
  expected confirmation time.

### Settling a batch

- Each pool keeps one queue per kind in arrival order; a batch is a prefix of at most
  `maxSettlementBatchSize` requests with no allocation twice.
- Cite the latest `PoolConfig` and `PoolState` and disclose that state's two holdings. Keep one
  settlement in flight per pool; the next batch cites the `stateCid` of the previous result.
- The pool computes a swap's `amountOut` as
  `calculateSwapOutput inputDecimals outputDecimals feeBps reserveIn reserveOut amountIn`,
  folded in batch order over the reserves each settled swap leaves; a batch item carries no
  output. The pool skips an output below `minOut` as `BelowMinOut` and zero as
  `OutputNotPositive`.
- Simulate the batch first. An archived grant, allocation or holding aborts the whole batch at
  fetch; a pool-level check (backing, configuration and state match, batch shape) fails it too,
  and so does an amount that leaves the `Decimal` range: leave such a request out; the backend
  returns a swap whose input would take its reserve out of range as `limit`. Any other check on
  one request skips that request only.
- The result is a `BatchResult`: the successor `stateCid` (the cited cid when every request was
  skipped) and one `RequestOutcome` per request, in the input order: `Settled` with the receipt
  cid and the outcome, or `Skipped` with the reason.

| `SkipReason` | Cause | Backend action |
|---|---|---|
| `BelowMinOut`, `BelowMinLpOut`, `RatioOutOfBand`, `BelowMinPayout`, `OutputNotPositive` | a signed limit, or a swap output of zero, on the current state | cancel a deposit or withdrawal as `limit`; requeue a swap, and cancel it as `limit` after the retry cap |
| `ExceedsSupply` | a withdrawal above the circulating supply | cancel as `limit` |
| `Expired` | deadline reached | cancel as `deadline` |
| `AccessMismatch` | the grant names another trader, pool or DVV | cancel as `access` |
| `TermsInvalid`, `AllocationMismatch` | malformed terms, or an allocation that does not match them | cancel as `terms` |
| `TraderNotDistinct` | the trader is the DVV or the operator | cancel as `terms` |

- `meta` on the batch is read by nothing on ledger. Put the comma-separated settlement ids of
  requests left out after a trader's node failed to confirm the previous attempt under
  `excludedNoConfirmationKey`, so the exclusion is visible from the ledger.

### Cancelling a request

- `VenueDelegation_CancelRequest` wraps `Pool_CancelRequest` with the request's settlement id,
  its remaining allocation cids, a `CancelReason` and one `cancelArgs` shared by every
  allocation, into whose metadata the pool inserts the code under `cancelReasonKey`.
- A swap cites exactly its input and its receipt; a deposit or withdrawal may cite any of its
  three allocations that are still pending.
- A seed cannot be cancelled here, because its allocations bind the factory and not a pool; it
  returns only through the provider's own `Allocation_Withdraw` after its deadline.
- A cancel needs the trader's node to confirm. When it does not, the trader withdraws after the
  deadline without any venue contract.

### Updating a configuration

`PoolConfig_Update` takes the new fee and the new factories. The factories are re-validated
against each instrument's admin only when they change, which needs `PublicFetch` visibility of
the factory contracts; a fee-only update needs none. Requests made before the update settle after
it, because they bind the pool and not a factory. Serve the new configuration cid at once.

### Replacing the operator

1. Pause intake in the backend and keep every pending request.
2. `dvv` exercises `VenueDelegation_Handover` with the new operator, the current factory and the
   current configuration and state cid of every pool, taken from the DVV's own projection. The
   result lists the successor delegation, factory, and configuration and state per pool.
3. Re-key the backend to the new operator, serve the successor cids, pass on the existing grant
   cids and resume the queues in their original order; grants keep their cids and pending
   requests settle under the new operator. The new operator needs the same view of the DVV's
   contracts as the old one (see Topology), and the old one stops receiving it: unless its
   organization stays in the consortium, `dvv`'s owners remove its node from `dvv`'s hosting, or
   its disclosures stop. The handover choice changes neither. Check that `dvv`'s confirmation
   threshold still matches the consortium.
4. A pool missing from the list fails settlement with `eConfigurationAuthorityMismatch`; `dvv`
   repairs it with `VenueDelegation_AdoptPools`.

`VenueDelegation_Revoke` removes the operator without a successor: nothing settles until `dvv`
creates a new delegation. A proposal pending at a handover can no longer be accepted: `dvv`
rejects it or the operator that proposed it withdraws it.

### Drained pool

A full exit by every provider leaves the seed's reserves and `lpTokenSupply = lockedSupply`; the
pool stays priceable and deposits keep settling proportionally.

## Token Standard

The package consumes the CIP-0112 V2 allocation, allocation instruction and holding interfaces
and the V1 metadata interface, and implements none. The listing policy checks each registry for
the behaviour the contracts rely on: committed iterated allocations with `nextIterationFunding`, allocation and
settlement in one transaction, budget refund in that transaction, one merged holding per
settlement, executor cancel returning funds to the authorizer, allocations signed by the admin,
and a settlement factory that pins its own allocation template. The LP registry is the DVV's;
its transfer policy is the adopter's.

## Common mistakes

| Mistake | What happens | Fix |
|---|---|---|
| Citing the state cid of a previous batch | `ContractNotFound`; the batch is rejected | Cite the `stateCid` of the last result (`test_stale_or_foreign_state_rejected`) |
| Reusing a cid after a fully skipped batch | nothing: the state was not replaced | Read `stateCid` from every result (`test_fully_skipped_batch_keeps_state`) |
| Disclosing the holdings of a replaced state | the ledger rejects the command | Disclose the cited state's holdings |
| Including a request whose grant was revoked | the whole batch aborts at fetch | Pre-flight; cancel it as `access` (`test_revoked_grant_blocks_settlement`) |
| Settling at the deadline instant | skipped `Expired` | Keep the margin above the ledger-time tolerance (`test_expired_requests_skip_and_recover`) |
| Cancelling a swap with one leg | `eInvalidSwapAllocations` | Cite the input and the receipt (`test_swap_cancelled_as_pair`) |
| Citing a cid a request choice did not return | `eAllocationAdminNotSignatory` or `eAllocationSettlementMismatch` | Cite the stored request result (`test_cancel_refuses_foreign_allocation`) |
| Naming a factory of another admin in a proposal or update | `eAllocationFactoryAdminMismatch` or `eSettlementFactoryAdminMismatch`, at acceptance or update | Use the instrument admin's factories (`test_configuration_update_replaces_and_revalidates`) |
| Omitting a pool from a handover | its settlements fail `eConfigurationAuthorityMismatch` | `VenueDelegation_AdoptPools` (`test_adopt_recovers_pool_omitted_from_handover`) |
| Proposing a second pool with an existing `poolId` | the ledger accepts it; both share the LP instrument and account | Enforce uniqueness in the backend and the DVV's tooling (`test_duplicate_pool_id_not_prevented_on_ledger`) |
| Submitting a settlement as `dvv` or without the delegation | authorization failure | `actAs venueOperator`, `readAs dvv`, through `VenueDelegation` (`test_settle_requires_delegation`) |
