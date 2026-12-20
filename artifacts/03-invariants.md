---
stage: invariants
project: canton-dex
mode: extension
extends: app/contracts/daml (HEAD 1871511 on feat/daml-liquidity plus the uncommitted working tree of 2026-11-18)
status: draft
revision: 12
timestamp: 2026-12-20
author: igingu
previous_stage: null
tags: [canton, daml, cip-0112, amm, liquidity, swap, dvv, pool-access, operator-handover, backend, design-review, sdk-3.7.1, lf-2.4]
---

# canton-dex — Invariants

## Summary

The app is a venue-operated constant-product DEX on Canton. On ledger it is a template package: one `Pool` per instrument pair signed by a multi-hosted `dvv`, a `PoolConfig` and `PoolState` beside it, a `PoolAccess` grant per trader signed by `dvv`, a `PoolFactory`/`PoolProposal` pair for creation, and receipts. Every asset movement rides CIP-0112 V2 allocations settled inside `Pool` choices reached through a `dvv`-signed delegation the operator controls; `dvv` never signs a batch. Off ledger, a backend owned by the operator onboards traders, quotes, prepares requests, batches settlements in arrival order and returns rejected funds. The organizing principle is that authority over reserves is concentrated in `dvv`'s signature and reachable only through `Pool` choices; every amount the pool pays or mints is either recomputed on ledger from signed terms (liquidity) or checked on ledger against the signed bound and the curve (swap outputs), and reserves are reconciled against the registry holdings before and after each batch; and everything the ledger cannot enforce is stated as an off-chain invariant with a named owner.

The artifact covers the whole app, not only the liquidity branch. Each on-chain invariant carries a status: **implemented** (enforced by the current code), **target** (required by the design, by a decision recorded here, or by the M1 design review, not yet coded), or **trust assumption** (holds by the consortium's conduct, not by the ledger). Off-chain invariants are numbered `OFF-n` and are the specification for the backend, client and wallet work that follows.

Design sources (no `stage: design` artifact exists): `docs/dex.md`, `docs/user-stories.md`, `docs/contracts/flows/*.md`, the dev's answers of 2026-11-19 in Dev Notes, and the findings and comment threads of the "Canton Network M1 - #01 - Reference Implementations Design Review" (M-01 to M-06, L-01 to L-09), applied as authorized by the dev on 2026-11-19 (Revision Log).


---

# Part A: On-chain invariants

## Authorization & Privacy Invariants

### INV-1: Venue state carries only dvv's signature

**Category:** Authorization/Privacy — **Status:** implemented (code stage, 2026-11-20)

**Statement:** `Pool`, `PoolConfig`, `PoolState`, the delegation (INV-47), `LiquidityReceipt` and `SwapReceipt` are signed by `dvv` alone and are created or replaced only inside `PoolProposal_Accept`, `PoolConfig_Update`, the delegation's issuance and revocation and the handover's replacement of `PoolFactory`, `PoolConfig` and `PoolState` (INV-47, INV-51), and the `Pool_Settle*` choices. No other party can bring a pool, a configuration or a reserve state into existence.

**Enforcement mechanism:**
- Ledger model: `signatory dvv`; `venueOperator` is only an observer.
- Test: `test_venue_templates_need_dvv_signature` (the operator and a trader fail authorization creating every venue template, the grant included); existing `test_access_granted_by_operator_used_by_trader`, `test_settle_requires_delegation`.

**Violation scenario:** the operator's participant forges a `PoolState` with inflated reserves and settles withdrawals against it.

**Severity:** Critical

### INV-2: Settlement carries dvv's authority by delegation; dvv never signs a batch

**Category:** Authorization/Privacy — **Status:** implemented (code stage, 2026-11-20)

**Statement:** Every settlement and every early cancel is submitted by the current venue operator alone. `dvv`'s authority over the consequences (moving reserves, minting or burning LP, replacing `PoolState`, cancelling allocations as executor) comes from a contract `dvv` signed whose choice the operator controls: the delegation (INV-47). The authorizers of a choice are the exercised contract's signatories plus the choice's controllers, so the delegation choice carries `dvv`'s authority into the `Pool` choices it exercises without `dvv` submitting anything. No participant hosts `dvv` with submission rights for venue flows: the operator's participant hosts `dvv` with confirmation permission at most, as one node of the consortium, and every batch is confirmed by `dvv`'s confirmation threshold across its hosts. `dvv` submits only consortium-approved configuration transactions, externally signed (OFF-21). Neither party alone can bring about a settlement: the operator has no authority without an active delegation, and `dvv` never exercises the settle path itself.

**Enforcement mechanism:**
- Ledger model: `signatory dvv` on the delegation and on `Pool`; `controller venueOperator` on the delegation choices. The inner `Pool` choices name the operator as a choice-argument controller beside `dvv` (`controller dvv, venueOperator` with `venueOperator` supplied by the delegation from its own field), so the inner body is reachable only where `dvv`'s authority is present.
- Topology: `dvv` has no submission permission on the operator's participant; verified at deployment (OFF-24).
- Test: the operator alone (`submit venueOperator`) settles a batch through the delegation; `dvv` alone cannot exercise a delegation choice; a party that is not the current operator cannot; after revocation (INV-47) the old operator's submission fails; a direct exercise of a `Pool` settle choice without the delegation fails. `test_settle_requires_delegation`, `test_revoke_stops_settlement_until_new_delegation`.

**Violation scenario:** the operator's participant holds submission rights for `dvv`, so the backend can submit any command as `dvv` (registry commands against the pool account, LP mints) and the other hosts confirm it as a valid transaction; or the settle choices keep `dvv` as a submitting co-controller, so every batch needs a multi-party submission that only a node hosting both can make, which is the same topology.

**Severity:** Critical

### INV-3: dvv's registry powers are exercised only inside Pool choices

**Category:** Authorization/Privacy — **Status:** implemented on ledger; **trust assumption** for direct registry use

**Statement:** The pool account (`owner = Some dvv`), the LP mint account and the LP burn account are allocated only inside `Pool_Settle*` with `actors = [dvv]`. Outside the pool, `dvv` never submits registry commands against the pool account or the LP instrument. The dev confirmed the second half as a trust assumption: `dvv` is multi-hosted, so direct registry use would need the consortium to collude. Whoever holds `dvv`'s external signing keys is not bound by the pool choices; the control is the confirmation threshold across the consortium's nodes, so "partial settlement across registries is structurally impossible" holds only under that assumption (review L-07).

**Enforcement mechanism:**
- Ledger model: the pool, mint and burn allocations run under the settle choice's authorizer set; `Pool.ensure` pins `lpToken.instrument.admin == dvv` and `account.owner == Some dvv`.
- Consumer obligation: the LP registry's admin choices (`TokenRules_OfferMint`) remain reachable by `dvv`; the test suite uses that path only as a fixture.
- Test: the tests stage documents that the fixture mint path is not available in production topology; an adopter's auditor, if one is appointed, may monitor LP holdings against `lpTokenSupply` (OFF-28).

**Violation scenario:** the consortium mints LP outside the pool and redeems it against honest providers' reserves, or moves reserves out of the pool account (caught at the next batch by INV-21, but the value is gone).

**Severity:** Critical

### INV-4: Only the current operator grants access and only the named trader uses it

**Category:** Authorization/Privacy — **Status:** implemented (code stage, 2026-11-20)

**Statement:** `PoolAccess` is signed by `dvv` and created through `VenueDelegation`, and its request choices are exercisable only by the `trader` it names. `readAs` does not confer the right to exercise. A grant whose signatory is not the pool's `dvv` is unusable (INV-15, INV-50).

**Enforcement mechanism:**
- Ledger model: signatory and controller clauses.
- Test: existing `test_access_granted_by_operator_used_by_trader`.

**Violation scenario:** a trader mints their own grant and bypasses KYC, or the operator locks a trader's holdings on their behalf.

**Severity:** Critical

### INV-5: Every nested action is covered by its choice's authorizer set

**Category:** Authorization/Privacy — **Status:** implemented (code stage, 2026-11-20)

**Statement:** For each choice, template signatories ∪ controllers cover every `create`, `fetch` and nested `exercise` in its body. The walk is the invariant; an action outside its row fails at interpretation time.

**Enforcement mechanism:**
- Ledger model: the table. A `PoolAccess` whose stakeholders exclude both settling parties cannot even be fetched inside `Pool_Settle*`, which is what makes INV-10 hold.
- Test: every happy-path script; existing `test_grant_must_match_request` (foreign DVV → `AuthorizationError`).

**Violation scenario:** a refactor moves `create LiquidityReceipt` into a trader-controlled choice; it compiles and every settlement aborts.

**Severity:** High

### INV-6: A trader's funds move only through allocations the trader signed, in full

**Category:** Authorization/Privacy — **Status:** implemented (code stage, 2026-11-20)

**Statement:** The pool never archives, transfers or allocates a trader holding. Funds are locked only by `AllocationFactory_Allocate` with `actors = [trader]` inside a `PoolAccess` choice the trader controls; locked funds move only in a settlement of that allocation, or back to the trader by cancel (INV-58) or deadline withdrawal (INV-32). Settlement takes either the computed amount within the signed budget (deposits) or the full locked amount (withdrawals and swaps), and every trader allocation settles with no next-iteration funding, so nothing remains locked and no proceeds are held back: `AllocationResult_Settled None` is asserted for the trader's allocation (review L-01).

**Enforcement mechanism:**
- Ledger model: `accountParties admin (basicAccount trader) == [trader]`; the registry requires the holding owner's authority.
- Test: existing `test_liquidity_lifecycle_mints_refunds_burns`, `test_expired_requests_skip_and_recover`; `test_access_granted_by_operator_used_by_trader` (the operator or a stranger reading the trader's contracts cannot use its grant). A settlement that leaves a successor allocation is not expressible with the OpenZeppelin registry, which creates none when `nextIterationFunding` is `None`; the pool's `Settled None` assertion covers it (tests stage, 2026-11-23).

**Violation scenario:** the operator spends a trader's holding into the pool without the trader's signature, or settles a swap partially and leaves the remainder or the proceeds locked until the deadline.

**Severity:** Critical

### INV-7: Traders have no on-ledger view of reserves, and reserves are not secret

**Category:** Authorization/Privacy — **Status:** implemented (code stage, 2026-11-20)

**Statement:** `PoolState`'s only observer is the current venue operator, so the backend quotes and runs its pre-flight from its own projection without hosting `dvv` (decision 2026-11-19; the observer is replaced at handover, INV-51). No trader is an observer and no trader-controlled choice fetches it, so no venue contract or choice exposes reserves to a trader; a trader's request divulges only `Pool` and `PoolConfig` (instruments, account, fee). That is the whole guarantee. Reserves are not secret: the operator's API serves each pool's reserves to every signed-in account (OFF-4), a trader can request the current state as a disclosed contract and verify it (INV-61), and for an instrument whose registry publishes its own stakeholder data, reserves and legs may be readable by third parties, which is a property of that registry stated per instrument by the listing policy (OFF-20). There is no way for a trader to observe `PoolConfig` from their ACS: observers are template fields, so "direct" observation would mean an observer list on `PoolConfig` or copying the values into every `PoolAccess`; both broadcast every fee change to every trader and are rejected. Disclosure stays the model (OFF-5).

**Enforcement mechanism:**
- Privacy scope: `PoolState` stakeholders = {dvv, current operator}; `PoolAccess_Request*` informees = {dvv, trader}.
- Test: after a batch, `query @PoolState trader` and `queryContractId trader stateCid` return nothing; `query @PoolState venueOperator` returns the current state; after a handover the old operator sees no new state.

**Violation scenario:** reserves move into `Pool` or `PoolState` gains traders as observers and every reserve update is broadcast on ledger.

**Severity:** High

### INV-8: The venue adds no cross-trader leak; the operator witnesses every batch

**Category:** Authorization/Privacy — **Status:** implemented (code stage, 2026-11-20)

**Statement:** The venue adds no logic that reveals one trader's requests, legs, receipts or holdings to another trader: receipts have one trader observer, allocations are per trader, batch roots have no choice observers, and request choices fetch nothing that belongs to another trader. In `Pool_Settle*` the root informees are {dvv, venueOperator}, so the operator witnesses every allocation, leg and holding in the batch. What a registry reveals inside its own settlement nodes (who signs its holdings and allocations, who observes its settlements, whether it publishes) is that registry's property and outside the venue's control (review M-01); the listing policy records it per instrument (OFF-20).

**Enforcement mechanism:**
- Privacy scope: receipt observers = {venueOperator, trader}; per-trader allocations; no choice observers on batch roots.
- Test: existing `test_receipts_record_each_settlement`; `test_liquidity_lifecycle_mints_refunds_burns` (after a two-provider batch each provider sees holdings of its own account only, documenting the OpenZeppelin registry's behaviour); `test_audit_reconstructs_batch_from_receipts`.

**Violation scenario:** a venue change adds a choice observer on the batch or copies another trader's amounts into a receipt.

**Severity:** High

### INV-9: The operator reads a pool only through a configuration that matches it

**Category:** Authorization/Privacy — **Status:** implemented (code stage, 2026-11-20)

**Statement:** `PoolConfig_GetPool` returns the pool only when the pool's `dvv` equals the configuration's and the configuration names that pool. The pool's operator is not compared: `Pool` is never recreated (INV-51) while the operator can change, so the current operator is checked against the configuration (INV-48), and `Pool`'s operator field, kept by decision (2026-11-19), records the founding operator and carries no authority.

**Enforcement mechanism:**
- Test: existing `test_get_pool_operator_only`, `test_get_pool_rejects_wrong_dvv`.

**Violation scenario:** a configuration created for another venue's pool routes requests.

**Severity:** Medium

### INV-10: Disclosure never grants authority or substitutes a counterpart

**Category:** Authorization/Privacy — **Status:** implemented (code stage, 2026-11-20)

**Statement:** Any venue contract or allocation may be disclosed to anyone; using one that belongs to another pool, operator, trader or settlement is rejected by a matching check (the request is skipped, INV-64, or the batch fails) or by authorization. Secrecy is never an access control.

**Enforcement mechanism:**
- Test: existing `test_access_requires_matching_configuration`, `test_grant_must_match_request`, `test_stale_or_foreign_state_rejected`.

**Violation scenario:** the operator disclosed another pool's richer `PoolState` and settles a withdrawal against it.

**Severity:** Critical

### INV-47: The current operator has one dvv-signed source of truth, changed only by dvv

**Category:** Authorization/Privacy — **Status:** implemented (code stage, 2026-11-20)

**Statement:** For the venue, exactly one `dvv`-signed delegation contract names the current venue operator (decided 2026-11-19: the delegation of docs/dex.md § 4.2, option B of the Step-Back Suggestion). It changes only through a consuming `dvv` choice that revokes it, followed by a new delegation; the operator cannot transfer, extend or renounce its own role, and no other party can name an operator. The emergency brake of the design is revocation without a successor, or with a successor the consortium controls. That at most one delegation is active at a time is an obligation of `dvv`'s tooling (OFF-21): the ledger has no index to enforce it, as for INV-29. Decided shape (2026-11-19; the proposal to fold the factory into the delegation and drop the operator from `Pool` was rejected): `PoolFactory` stays a separate `dvv`-signed template naming the operator and is replaced at handover; `PoolConfig` and `PoolState` name the current operator as observer and are replaced by `dvv` at handover with identical successors (INV-51); `Pool` keeps its field and observer and is never recreated.

**Enforcement mechanism:**
- Ledger model: `signatory dvv`, `controller dvv` on the replacement choice; consuming, so there is one current value.
- Test: operator attempts the revocation → authorization failure; `dvv` revokes and issues a successor; the old delegation is archived and its cid fails at fetch.

**Violation scenario:** an operator whose keys leaked installs a successor it controls.

**Severity:** Critical

### INV-48: Every operator-gated action follows the current operator

**Category:** Authorization/Privacy — **Status:** implemented (code stage, 2026-11-20)

**Statement:** Settlement, cancel, proposal, grant issuance and revocation and configuration reads check the operator recorded by INV-47 at the moment of exercise. At the instant the operator changes, the previous operator can do nothing on the venue and the new one can do everything, without recreating `Pool`, `PoolState` or the LP instrument.

**Enforcement mechanism:**
- Ledger model: the operator is the delegation's field, passed into the inner `Pool` choices as the choice-argument controller (INV-2).
- Test: `test_handover_moves_listed_pools_and_keeps_grants` (replace the operator; the old one fails settle, propose and cancel; the new one succeeds on the same `Pool`); `test_adopt_recovers_pool_omitted_from_handover`, `test_pending_proposal_rejected_after_handover`.

**Violation scenario:** a replaced operator keeps settling batches because `Pool` still names it.

**Severity:** Critical

### INV-49: Pending requests are operator-independent

**Category:** Authorization/Privacy — **Status:** implemented (code stage, 2026-11-20)

**Statement:** Allocations bind the executor `dvv`, the pool cid and the encoded terms, never the operator. A request created before a handover is settleable after it by the new operator, provided its trader holds a grant (INV-50); otherwise it is cancelled with reason `access` (INV-58) or expires (INV-32). The venue keeps pending requests across a handover (decision 2026-11-19): intake pauses, the new operator settles the queues in their original order. Reserves and LP supply are unaffected by the handover itself.

**Enforcement mechanism:**
- Test: `test_handover_moves_listed_pools_and_keeps_grants` (a request made before the handover settles under the new operator, which can then revoke the grant).

**Violation scenario:** a handover strands every locked request until its deadline.

**Severity:** High

### INV-50: Grants are per `dvv`

**Category:** Authorization/Privacy — **Status:** implemented (code stage, 2026-11-20)

**Statement:** An active grant issued by a former operator keeps its cid and is usable for requests and for settlement, because every check compares the grant's `dvv` with the configuration's. The new operator can revoke it through its delegation; KYC evidence does not transfer on ledger. Receipts record the operator that settled.

**Enforcement mechanism:**
- Test: existing `test_grant_must_match_request` (foreign DVV, operator-signed grant); `test_handover_moves_listed_pools_and_keeps_grants` (a grant keeps its cid across a handover and the successor revokes it; replaces the `accessSurvivesHandover` script of 494d928).

**Violation scenario:** a trader off-boarded by the new operator keeps trading on the old operator's grant.

**Severity:** Critical

### INV-51: Handover is atomic and value-neutral

**Category:** Authorization/Privacy — **Status:** implemented (code stage, 2026-11-20)

**Statement:** Replacing the operator is one `dvv` transaction (or one per pool for a large venue): revoke the delegation, create its successor, replace the `PoolFactory`, and replace each pool's `PoolConfig` and `PoolState` with identical successors naming the new operator as observer: same fee, same factories, same reserves, same holding cids, same supply. It moves no holding, changes no LP supply and exercises no registry choice; pending allocations bind the pool cid, which is unchanged, and are kept (INV-49). Receipts created before the handover keep the old operator as observer; nothing is re-signed.

**Enforcement mechanism:**
- Ledger model: the handover transaction archives and recreates only the delegation, `PoolFactory`, `PoolConfig` and `PoolState`.
- Test: `test_handover_moves_listed_pools_and_keeps_grants` (reserves, supply and holding cids identical before and after; the successor state is observed by the new operator and not by the old; backing validates on the next batch; a batch citing the pre-handover state or configuration fails at fetch, INV-44).

**Violation scenario:** a handover that recreates `Pool` changes the pool cid and invalidates every pending allocation's `SettlementInfo`.

**Severity:** High

### INV-65: No pool is stranded by a handover

**Category:** Authorization/Privacy — **Status:** implemented (code stage, 2026-11-20)

**Statement:** The handover moves the pools it lists; a pool left out keeps a configuration and state naming a former operator and can be settled by nobody, because the new delegation's operator does not match them and the old delegation is archived. `dvv` alone repairs this with `VenueDelegation_AdoptPools`, a nonconsuming choice on the current delegation that replaces a listed pool's configuration and state with identical successors naming the delegation's operator, requiring only that both belong to `dvv` and to each other and that the operator they name changes. The handover uses the same replacement, so it no longer requires the listed pools to name the outgoing operator. Traders lose nothing while a pool is stranded: their allocations expire and are withdrawn (INV-32).

**Enforcement mechanism:**
- Ledger model: `controller dvv`; `archive` and `create` of the two contracts.
- Test: `test_adopt_recovers_pool_omitted_from_handover`: a pool omitted from a handover cannot be settled by the new operator, is adopted by `dvv`, then settles; the operator cannot adopt; adopting twice fails.

**Violation scenario:** an incomplete handover list leaves a pool without any operator able to settle it until the consortium repairs the contracts by hand.

**Severity:** High

### INV-61: Served reserves are verifiable by the trader

**Category:** Authorization/Privacy — **Status:** implemented (code stage, 2026-11-20)

**Statement:** A trader can check that the reserves the operator served are a `dvv`-signed ledger state and not a number the operator made up. The backend serves, with the data for a swap quote, the current `PoolState` as an explicitly disclosed contract beside the reserve figures (OFF-30). A participant authenticates a disclosed payload against its contract id, which is a commitment to the contract's contents, so a tampered payload is rejected and a genuine one proves that a `PoolState` with those reserves existed under `dvv`'s signature. Disclosure proves authenticity, not freshness: a later batch may have replaced that state. Freshness is covered on ledger by the signed bounds enforced at settlement (INV-38, INV-39, INV-55) and, after the fact, by the receipt naming the `PoolState` the batch consumed, which the trader compares with the state they were served.

**Enforcement mechanism:**
- Ledger model: contract ids commit to payloads; a participant validates disclosed contracts before using them, and a trader can also cite the disclosed state in a command of their own, which fails if the state is no longer active.
- Test: `test_receipts_record_each_settlement` (each receipt's `stateCid` is the state the batch cited). The rejection of a tampered disclosed payload is the participant's own check and has no script.

**Violation scenario:** the operator serves inflated reserves so the trader signs a loose `minOut`; without a verifiable state the trader has no way to notice before signing, and without the receipt field no way to prove it afterwards.

**Severity:** High

### INV-63: LP exit depends on operator liveness, bounded by operator replacement

**Category:** Authorization/Privacy — **Status:** trust assumption with on-ledger remedy (INV-47, INV-65, implemented)

**Statement:** Removal runs only through the current operator, so LP reserves are custodial with respect to liveness, not value: no party can take them, but an absent or refusing operator blocks withdrawals (review L-07, M-04). The bound on that dependency is `dvv`'s ability to replace the operator (INV-47): until the replacement commits, removals wait, and after it the pending withdrawal requests settle under the new operator if their traders' grants are active (INV-49, INV-50). An unrecoverable `dvv` strands LP reserves; that is the accepted residual risk of the design.

**Enforcement mechanism:**
- Consumer obligation: the consortium acts within its stated SLA (OFF-22).
- Test: `test_handover_moves_listed_pools_and_keeps_grants` (a request pending at the handover settles under the new operator).

**Violation scenario:** an operator stops settling withdrawals; providers cannot exit until the consortium replaces it.

**Severity:** High

## Runtime Invariants

### INV-11: Pool structure

**Category:** Runtime — **Status:** implemented (code stage, 2026-11-20)

**Statement:** A `Pool` always has two distinct traded instruments, an LP instrument distinct from both with `admin == dvv` and ten decimals, and a reserve account owned by `dvv` with no provider. `Pool` keeps its operator field and observer as today (dev decision 2026-11-19); after a handover the field records the founding operator and carries no authority, since `Pool` is never recreated (INV-51) and the current operator is read from the delegation (INV-47). The pool account never holds LP: mint legs go to the trader and burn legs to the registry's burn account.

**Enforcement mechanism:**
- Test: `test_template_shapes_are_enforced` (`submitMustFail` creating a `Pool` with each clause violated); `test_acceptance_seeds_and_locks_pool`.

**Violation scenario:** a 6-decimal LP instrument misquantizes the locked supply and every share computation.

**Severity:** High

### INV-12: Configuration validity

**Category:** Runtime — **Status:** implemented (code stage, 2026-11-20)

**Statement:** `PoolConfig` always has `dvv /= venueOperator` and a whole-basis-point fee in [0, 10000). `PoolConfig_Update` re-validates the fee and preserves every fixed field. There is no configured initial ratio: the seed sets the first price from its own amounts (INV-24, INV-34, OFF-37).

**Enforcement mechanism:**
- Test: existing `test_fee_update_dvv_only`, `test_fee_update_rejects_invalid_fees`.

**Violation scenario:** a fractional or ≥100% fee breaks the swap arithmetic (INV-53).

**Severity:** High

### INV-13: Reserve-state shape

**Category:** Runtime — **Status:** implemented (code stage, 2026-11-20)

**Statement:** `PoolState` is always funded: both reserves strictly positive, supply strictly positive and at or above the pool's locked supply (INV-34), both holdings present. No empty or partially funded state exists, because the pool is born funded by the seed settled inside acceptance (INV-24) and every later state is a batch successor.

**Enforcement mechanism:**
- Test: `test_template_shapes_are_enforced` (`submitMustFail` creating a `PoolState` with zero or negative reserves or zero supply; a missing holding is excluded by the type since r7); existing `test_acceptance_seeds_and_locks_pool`.

**Violation scenario:** an empty state accepts a deposit batch priced off nothing, or a state with a reserve and no holding makes every batch fail backing.

**Severity:** High

### INV-14: Proposal validity and factory binding

**Category:** Runtime — **Status:** implemented (code stage, 2026-11-20)

**Statement:** A proposal carries valid settings (non-empty `poolId`, distinct instruments, valid fee, precisions in [0, 10]) and the factory's `dvv`; acceptance requires the factory active with the same operator and `dvv`, and allocation and settlement factories whose admin equals the instrument admin for base, quote and LP. Acceptance also settles the seed the proposal carries (INV-24): it checks the two seed allocations against the proposal's seed terms (seed provider, both amounts, the settlement id encoding the pool id and the terms with the factory as `cid`, executor `dvv`, deadline) and the root bound, and fails on any mismatch; a proposal without a valid seed cannot become a pool.

**Enforcement mechanism:**
- Test: existing `test_proposal_checks_settings_and_seed`, `test_acceptance_checks_factory_tokens_deadline`; `test_acceptance_checks_factory_tokens_deadline` also proves that acceptance of a hand-written proposal with an altered seed amount or a substituted provider fails on the allocation checks.

**Violation scenario:** a pool is created with a quote settlement factory from a different registry.

**Severity:** High

### INV-15: Every request and every settlement is bound to an active, matching grant

**Category:** Runtime — **Status:** implemented (code stage, 2026-11-20)

**Statement:** At request time the grant's pool equals the configuration's and the grant's `dvv` equals the configuration's. At settlement each batch item names the grant it was made under; that grant must be active and name this pool, its `dvv` and the request's trader. Archiving a grant blocks new requests and the settlement of pending ones. This applies to swaps, deposits and withdrawals alike. At settlement an active grant that does not match skips the request (INV-64); an archived grant aborts the batch at fetch, which the pre-flight prevents (OFF-34) and the resubmit rule repairs (OFF-35).

**Enforcement mechanism:**
- Test: existing `test_revoked_grant_blocks_settlement`, `test_grant_must_match_request`, `test_access_requires_matching_configuration`, `test_access_revoked_blocks_pool_only`.

**Violation scenario:** a trader whose KYC was revoked still has a deposit settle.

**Severity:** Critical

### INV-16: The trader is never dvv or the operator

**Category:** Runtime — **Status:** implemented (code stage, 2026-11-20)

**Statement:** A request or settlement whose trader is `dvv` or the current operator is rejected, at request and at settlement. The seed provider named in the proposal (INV-24, OFF-37) is not subject to this rule (dev decision 2026-11-20, r10): any party may lock a seed, the operator and `dvv` included, because the seed is settled once by `dvv`'s own acceptance at a price the consortium reviewed, never by a batch the operator submits, and it is never redeemable (INV-34), so the violation scenario below cannot arise from it.

**Enforcement mechanism:**
- Test: existing `test_deposit_terms_rejected_at_request`; `test_seed_locked_by_any_party` (an operator-locked seed is accepted and a `dvv`-locked one proposed and returned).

**Violation scenario:** the operator trades against the pool with the venue's authority on both sides of a leg.

**Severity:** High

### INV-17: Signed terms are well formed, at request and at settlement

**Category:** Runtime — **Status:** implemented (code stage, 2026-11-20)

**Statement:** Deposit terms: non-empty id, positive maxima, `minLpOut ≥ 0`, `minRatio > 0`, `maxRatio ≥ minRatio`, all quantized. Withdrawal terms: non-empty id, `lpAmount > 0`, minima ≥ 0 and quantized. Swap terms: non-empty id, a direction, `amountIn > 0` quantized to the input token, `minOut ≥ 0` quantized to the output token. Each validation runs in the request choice and again in the settler; at settlement a failing term skips the request (INV-64).

**Enforcement mechanism:**
- Test: existing `test_deposit_terms_rejected_at_request`, `test_withdrawal_terms_rejected_at_request`.

**Violation scenario:** an over-precise maximum makes the registry round and the recomputed spec no longer matches (INV-22).

**Severity:** High

### INV-18: Deadline semantics

**Category:** Runtime — **Status:** implemented (code stage, 2026-11-20)

**Statement:** A request is created and settled only while ledger time is strictly before `settlementDeadline`; a request whose deadline has passed at settlement is skipped (INV-64); the trader's `Allocation_Withdraw` succeeds only at or after it; the venue's cancel (INV-58) is allowed at any time before settlement. The pool owns the boundary and excludes the instant; the registry includes it. Ledger time is accurate only to the synchronizer's skew tolerance, so deadlines are minutes, not seconds (OFF-8). The pool does not rely on the registry asserting the allocation deadline at settlement; whether a registry does is registry-specific, chosen by the adopter, and not part of the venue's guarantees (dev, 2026-11-19).

**Enforcement mechanism:**
- Test: existing `test_expired_requests_skip_and_recover`, which also asserts that the deadline instant itself is expired. Candidate for `/canton-daml-props` and `/canton-daml-verify` (temporal).

**Violation scenario:** a request settles after the trader has withdrawn (double spend of the budget), or can neither settle nor be withdrawn at the boundary instant.

**Severity:** High

### INV-19: Configuration and state belong to the pool being settled, and the pool is addressed by contract id

**Category:** Runtime — **Status:** implemented (code stage, 2026-11-20)

**Statement:** The configuration cited by a batch names this pool and shares its `dvv`; the state cited names this pool and `dvv`. A stale cid fails at fetch. Every choice addresses the pool, its configuration and its state by contract id; no choice resolves a pool by contract key, so the target of a batch is explicit in the transaction and auditable, and a duplicate pool cannot be selected silently (review L-02). A key, if ever added, is an off-ledger index for the backend only.

**Enforcement mechanism:**
- Test: existing `test_stale_or_foreign_state_rejected`.

**Violation scenario:** two pools of the same `dvv` have their states swapped, or a batch lands on an unintended duplicate pool chosen by lookup order.

**Severity:** Critical

### INV-20: Batch shape

**Category:** Runtime — **Status:** implemented (code stage, 2026-11-20)

**Statement:** A batch contains at least one and at most a configured maximum number of requests, all of one kind, and no allocation appears twice across its requests and legs. The maximum is a deployment constant, not part of the invariant; the backend reads it (OFF-11).

**Enforcement mechanism:**
- Test: existing `test_batch_shape_validated`.

**Violation scenario:** an allocation listed twice mints LP twice against one deposit.

**Severity:** High

### INV-21: Reserves are backed by exactly one holding each, and change only through settled legs

**Category:** Runtime — **Status:** implemented (code stage, 2026-11-20)

**Statement:** At the start and end of every batch each recorded holding belongs to the pool account, carries the pool's instrument at its precision, and its amount equals the recorded reserve. After every asset move the pool holds exactly one holding per reserve. Reserves change only through settled pool legs: every move re-allocates exactly the recorded holding and the backing check compares its amount with the reserve, so a stray holding owned by `dvv` in the pool account, however it got there, is neither merged nor counted and can never move the share price (review L-03). "Pool holdings" means the two recorded cids and nothing else. No choice reconciles a stray holding into the reserves; a choice that did would itself be a donation path and is not part of the design (review L-03).

**Enforcement mechanism:**
- Test: existing `test_forged_state_rejected`; `test_stray_holding_never_counted` (a holding sent to the pool account outside settlement is neither merged nor counted); the `assertBacking` fixture check in every settlement script. Candidate for `/canton-daml-props`.

**Violation scenario:** a fee-charging registry leaves the holding short; or a refactor folds every pool-account holding into the reserve and a donation inflates the share price.

**Severity:** Critical

### INV-22: Settlement moves what the trader signed, checked field by field, never by whole-metadata equality

**Category:** Runtime — **Status:** implemented (code stage, 2026-11-20)

**Statement:** Each trader allocation fetched at settlement is checked against what the batch item's terms imply: settlement info (executor `dvv`, this pool's cid, id encoding every term), authorizer account, fixed legs, funding budget, deadline, committed, never iterated. Metadata is not compared as a whole. The pool reads the documented minimum keys (`minOutKey`, `minLpOutKey`, `minBaseOutKey`, `minQuoteOutKey`) and requires each to equal the term it enforces, so the bound the wallet displayed is the bound that settles (OFF-7); every other key (a wallet's own annotations, for example) is ignored, so wallets and backends may add metadata without breaking settlement. Both allocations in each registry batch settle completely. An altered term, substituted trader or reused allocation means the request is skipped (INV-64).

**Enforcement mechanism:**
- Test: existing `test_settlement_checks_terms_and_authority`, `test_grant_must_match_request`; `test_settlement_reads_metadata_by_key` (an allocation with an extra metadata key settles; one whose displayed minimum differs from the signed term is skipped).

**Violation scenario:** the backend shows the trader one `minOut` in metadata and encodes a lower one in the id, or lowers `minLpOut` in the batch item to settle at a worse rate than approved.

**Severity:** Critical

### INV-23: LP delivery is exact

**Category:** Runtime — **Status:** implemented (code stage, 2026-11-20)

**Statement:** A deposit mints exactly one LP holding to the trader equal to the computed shares; a withdrawal's burn returns no holding to either side.

**Enforcement mechanism:**
- Test: existing `test_liquidity_lifecycle_mints_refunds_burns`.

**Violation scenario:** the LP registry splits or rounds the mint and supply accounting drifts (INV-33).

**Severity:** High

### INV-24: The pool is born funded: the seed settles inside acceptance

**Category:** Runtime — **Status:** implemented (code stage, 2026-11-20)

**Statement:** The proposal carries the seed: the seed provider (any party, the operator or `dvv` included, INV-16 r10) and two allocations it signed before the proposal was made, with executor `dvv`, a settlement id encoding the pool id and the seed terms (both amounts, deadline), the factory as `cid`, committed: the base and quote deposits to the pool account. There is no LP allocation, because the seed is never minted (INV-34). `PoolFactory_ProposePool` and `PoolProposal_Accept` fetch them and check them against the proposal's seed terms field by field (INV-22) and the root bound (base times quote below 10^18); acceptance takes both amounts in full and creates `Pool` with `lockedSupply` equal to the root of the product, `PoolConfig`, a `PoolState` already funded with the two holdings the seed produced and `lpTokenSupply = lockedSupply`, and a `LiquidityReceipt` with outcome `LiquiditySeeded`, all in one transaction. No empty `PoolState` ever exists and no deposit batch ever meets an empty pool. `PoolProposal_Reject` and `PoolProposal_Withdraw` archive the proposal and exercise no seed allocation: a proposal needs only its writer's signature and names its own token admins, so the admin pin of INV-67 cannot vouch for its seed, and cancelling it would run the seed's code with `dvv`'s authority (finding H-02). After a rejection or a withdrawal, or if the seed's deadline passes before acceptance, the seed provider recovers by `Allocation_Withdraw` (INV-32) and the proposal lapses; the seed's deadline bounds both how long the consortium may deliberate and how long a rejected seed stays locked.

**Enforcement mechanism:**
- Test: acceptance with a valid seed creates a funded state with `lpTokenSupply = lockedSupply`, the two holdings and the `LiquiditySeeded` receipt, and mints no LP holding; an altered seed amount or a substituted provider fails at proposal and at acceptance; rejection and withdrawal both leave the seed locked until its deadline; the first deposit batch after acceptance is proportional and pays no tranche.

**Violation scenario:** a trader's deposit becomes the seed at that trader's price, or an empty pool accepts a batch priced off reserves nobody set.

**Severity:** High

### INV-52: A swap request locks exactly the input; the operator attaches the output and the pool checks it

**Category:** Runtime — **Status:** implemented (code stage, 2026-11-20)

**Statement:** `PoolAccess_RequestSwap` creates, under the swap's settlement id (encoding requestId, direction, `amountIn`, `minOut`, deadline), an allocation at the input registry with a fixed sender leg of exactly `amountIn` from the trader to the pool account, and a receipt-only allocation at the output registry (`nextIterationFunding = Some empty`) carrying `minOut` in its metadata under the documented key. The minimum rides on the receiving allocation, as `minLpOut`, `minBaseOut` and `minQuoteOut` do, so one rule covers all three request kinds (code stage, 2026-11-20). Executor `dvv`, `cid = poolCid`, committed, same deadline. At settlement `amountIn` comes from the batch item's terms, and the allocation's fixed leg must equal it. The output amount is attached by the operator in the batch item, computed off ledger from the curve; the pool does not require it to equal the reference output exactly but checks it: `amountOut > 0`, `amountOut ≥ minOut` (INV-55), on the output token's grid, and at most the reference output on live reserves (INV-54). Both allocations settle with no next-iteration funding, so a swap never fills partially and never leaves proceeds locked (review L-01). A swap whose attached output fails a check is skipped (INV-64).

**Enforcement mechanism:**
- Test: altered `minOut`, altered direction, substituted trader → skipped; attached output below `minOut` → skipped; attached output above the curve → skipped; attached output equal to the reference → settles with both allocations `Settled None`; attached output between `minOut` and the reference → settles and the pool keeps the difference.

**Violation scenario:** the backend attaches a smaller input leg than the trader locked and parks the remainder in a successor allocation until the deadline; or attaches an output above the curve and hands the fee, or the reserves, to a trader.

**Severity:** Critical

### INV-58: Early return of a rejected request is dvv-authorized, atomic, value-neutral and carries one documented reason code

**Category:** Runtime — **Status:** implemented (code stage, 2026-11-20)

**Statement:** A delegation choice (INV-2), submitted by the current operator and carrying `dvv`'s authority, cancels all remaining allocations of one request in a single transaction through CIP-0112 `Allocation_Cancel` with `actors = [dvv]`, attaching under the key `dex.reference.openzeppelin.com/cancel-reason` in `extraArgs.meta` exactly one of the codes below (decided 2026-11-19). It cites no `PoolState`, moves no reserve and changes no LP supply; the registry returns locked funds to the allocation's authorizer and releases receipt permissions. It needs no trader signature but may fail if the trader's participant does not confirm; then deadline withdrawal (INV-32) is the fallback. The venue applies no slippage threshold of its own: a request skipped for a transient cause may be retried (INV-64, OFF-35) and is cancelled otherwise (review M-02). There is no catch-all code; a cancel with any other value fails.

| Code | Cause | Decided by | Trigger |
|---|---|---|---|
| `screening` | the compliance gate rejected the party or the request | backend (OFF-14) | before any batch includes it |
| `limit` | a signed limit or the curve bound was missed and the request is not retried further | backend (OFF-35) | a `BelowMinOut`, `BelowMinLpOut`, `RatioOutOfBand`, `BelowMinPayout`, `OutputOffCurve`, `OutputNotPositive` or `ExceedsSupply` skip |
| `access` | the grant is archived or mismatched | backend (OFF-2, OFF-17) | skip `AccessMismatch` or a revocation |
| `terms` | the batch item or an allocation is inconsistent with the signed terms, or the terms are malformed | backend (OFF-17) | skip `TermsInvalid`, `AllocationMismatch` or `TraderNotDistinct` |
| `deadline` | the request reached its deadline | backend (OFF-8, OFF-34) | skip `Expired`, or the deadline reached before submission |
| `retired` | the pool is withdrawn from service: delisting, maintenance window, incompatible-upgrade drain | backend under venue governance | a governance decision |

**Enforcement mechanism:**
- Ledger model: the delegation's signatory and controller (INV-2); the registry's cancel returns funds only to the authorizer.
- Test: cancel after rejection returns both deposits and releases the LP receipt; reserves unchanged; cancel of a settled allocation fails; cancel with another request's allocation fails on the id check; cancel with a foreign implementation fails on the admin pin (`test_cancel_refuses_foreign_allocation`); a swap is cancelled only as a pair (`test_swap_cancelled_as_pair`); an unknown code is not expressible, because `CancelReason` is a closed type (tests stage, 2026-11-23).

**Violation scenario:** an operator cancels a competitor's request to free the pool for its own; the reason code makes this visible to an auditor but not impossible, so cancel is a documented operator power.

**Severity:** High

### INV-66: The seed can be returned only by its provider

**Category:** Runtime — **Status:** implemented (code stage, 2026-11-20)

**Statement:** A pending seed's allocations bind the factory as their settlement `cid`, never a pool, so `Pool_CancelRequest`, which checks every allocation's settlement against this pool's cid, can never cancel them. `PoolProposal_Reject` exercises no seed allocation (INV-24), so a seed that acceptance does not settle returns only through the provider's own `Allocation_Withdraw` after the deadline (INV-32). The operator, who can withdraw the proposal, cannot touch the seed's funds.

**Enforcement mechanism:**
- Test: `test_rejection_and_withdrawal_leave_seed_until_deadline`: the operator's cancel with the seed's settlement id fails; after a rejection or a withdrawal the seed stays locked and the provider recovers it at the deadline.

**Violation scenario:** the operator cancels a competitor's seed through a pool it operates and the proposal lapses.

**Severity:** Medium

### INV-67: The venue exercises an allocation only if one of the pool's token admins signed it

**Category:** Authorization — **Status:** implemented (code stage, 2026-11-20)

**Statement:** `Allocation` is an interface. Exercising `Allocation_Cancel` on a contract id runs the implementing template's code with the authority of the choice's controllers, `actors = [dvv]`, plus the template's signatories. A hostile template implementing the interface, reached through a cid the operator's backend or a proposal supplies, would run with `dvv`'s authority inside the venue's transaction: it could create a `VenueDelegation` naming the attacker, a `PoolState`, or exercise any `dvv`-controlled choice. The venue therefore cancels only a contract whose reported admin is one of the pool's instrument admins (base, quote and LP, for `Pool_CancelRequest`) and is among the contract's signatories, and whose settlement is the one the venue itself expects. A registry allocation carries its admin's signature (the OpenZeppelin `TokenAllocation` is signed by the admin and the account parties); a foreign template cannot, and naming the admin in its view is not enough. Checking only that the reported admin is a signatory, as PR #49 did, is insufficient: the view is the attacker's. The admin's own conduct stays the trust assumption of INV-45 and OFF-20. Settlement needs no pin: the pool never exercises a trader's allocation itself, it hands the cid to the configured registry's settlement factory, and the OpenZeppelin factory accepts its own template only (`pinAllocationTo @TokenAllocation`). The factory cids a proposal or a configuration update names are exercised by `dvv` as well (`PublicFetch`); they are reviewed by `dvv`'s tooling before acceptance (OFF-20) and not pinned on ledger. Canton package vetting is a second barrier, since `dvv`'s participants would have to vet the hostile package, and the venue does not rely on it. A proposal's seed cannot be pinned this way: the proposal needs only its writer's signature and names its own token admins, so any party can write one naming itself as both admins and seed it with allocations it signed. `PoolProposal_Reject` therefore exercises no seed allocation (finding H-02, INV-24).

**Enforcement mechanism:**
- Test: `test_cancel_refuses_foreign_allocation`: a self-signed foreign allocation and one impersonating the base admin are refused by the operator's cancel and left untouched by a rejection, and no delegation names the attacker afterwards; `test_reject_runs_no_seed_code`: a proposal whose writer names itself as both admins is rejected without running its seed's code. Probe (2026-11-20): with the pre-r10 check the self-signed one was cancelled and its body ran as `dvv`.
- Consumer obligation: `dvv` tooling verifies that factory cids in a proposal or a configuration update are the known registries' contracts (OFF-20).

**Violation scenario:** a trader hands the backend a cid of its own template as a pending request; the operator's cancel runs its body as `dvv` and the trader becomes a venue operator.

**Severity:** Critical

### INV-59: Cancel and settle are mutually exclusive

**Category:** Runtime — **Status:** implemented (code stage, 2026-11-20)

**Statement:** An allocation is consumed exactly once, by settlement, cancel or withdrawal. A cancelled or withdrawn request can never settle; a settled request can never be cancelled. Cancel never attaches legs, so it can never move value toward the pool.

**Enforcement mechanism:**
- Ledger model: consumption of the allocation contract.
- Test: cancel then settle fails; settle then cancel fails.

**Violation scenario:** a race between cancel and settle double-handles a trader's funds.

**Severity:** Critical

## State Transition & Uniqueness Invariants

### INV-25: One batch, one state transition, one receipt per settled request

**Category:** State Transition/Uniqueness — **Status:** implemented (code stage, 2026-11-20)

**Statement:** A settle choice folds every request in arrival order and, when at least one settled, archives the cited `PoolState` and creates exactly one successor; a batch in which every request is skipped consumed nothing and leaves the state in place (code stage, 2026-11-20). It creates exactly one receipt per settled request carrying its `requestId`, trader, outcome and the consumed state cid (INV-61). Requests skipped under INV-64 are listed in the choice result with their reason and get no receipt and no state change; a request's own failure never fails the batch. The batch is all-or-nothing only for the pool-level and unexpected failures INV-64 names: then state, holdings and allocations are untouched.

**Enforcement mechanism:**
- Ledger model: transaction atomicity; `archive` then one `create`.
- Test: existing `test_deposit_batch_skips_below_min_lp`, `test_withdrawal_batch_skips_below_min_payout`, `test_receipts_record_each_settlement`; `test_fully_skipped_batch_keeps_state` (a batch in which every request is skipped leaves the state in place).

**Violation scenario:** a partially applied batch updates reserves for legs that never settled.

**Severity:** Critical

### INV-26: Entry points are nonconsuming; only state, allocations, holdings and proposals are consumed

**Category:** State Transition/Uniqueness — **Status:** implemented (code stage, 2026-11-20)

**Statement:** `Pool`, `PoolConfig` (except `PoolConfig_Update`), the delegation (except its revocation), `PoolAccess` and `PoolFactory` are never consumed by requests, settlements or cancels. Each settle consumes one `PoolState`, the batch's settled allocations and the reserve holdings; each request consumes the trader's input holdings.

**Enforcement mechanism:**
- Ledger model: `nonconsuming`; registry consumption.
- Test: `test_replays_and_copies_cannot_duplicate_value` and `test_stale_or_foreign_state_rejected` (resubmitting an identical settle after success fails with `ContractNotFound`).

**Violation scenario:** a consuming settle makes every batch a race on the `Pool` cid.

**Severity:** High

### INV-27: A request settles at most once

**Category:** State Transition/Uniqueness — **Status:** implemented (code stage, 2026-11-20)

**Statement:** Each allocation is consumed once, appears once per batch and is un-iterated when checked, so no request contributes to two state transitions. A skipped request (INV-64) keeps its allocations and may be settled by a later batch.

**Enforcement mechanism:**
- Test: existing `test_batch_shape_validated`; `test_replays_and_copies_cannot_duplicate_value` (a settled item cited in a later batch fails with `ContractNotFound`).

**Violation scenario:** one deposit mints LP in two batches.

**Severity:** Critical

### INV-28: The reserve holdings pin the single live state of a funded pool

**Category:** State Transition/Uniqueness — **Status:** implemented (code stage, 2026-11-20)

**Statement:** Every batch consumes both reserve holdings and the successor references their replacements, so a stale, parallel or forged state fails backing. The first state is created in acceptance referencing the holdings the seed settlement produced in the same transaction (INV-24), so no state ever exists without holdings and the empty-shape caveat of earlier revisions is gone. A second state for the same pool could only be created by `dvv`'s own tooling outside the choices, which INV-3 excludes by trust assumption; the handover's replacement (INV-51) consumes the state it replaces.

**Enforcement mechanism:**
- Ledger model: holding consumption serializes transitions.
- Test: existing `test_stale_or_foreign_state_rejected`, `test_forged_state_rejected`; `test_replays_and_copies_cannot_duplicate_value` (a copied state settles once and the original then fails on its consumed holdings).

**Violation scenario:** two states for one pool created by `dvv` tooling each accept batches under one LP instrument.

**Severity:** Critical

### INV-29: One Pool per poolId and per instrument pair

**Category:** State Transition/Uniqueness — **Status:** off-chain by decision (OFF-19)

**Statement:** For a given `dvv` at most one `Pool` exists per `poolId`, hence per LP instrument id `"lp:" <> poolId` and reserve account `"pool:" <> poolId`, and at most one per instrument pair in either order of the two instruments (review L-02). The dev decided this is enforced by the backend before proposing and by `dvv`'s tooling before accepting; `PoolProposal_Accept` keeps no creation guard. Because every choice addresses pools by contract id (INV-19), a duplicate created by mistake is a bookkeeping problem, never a silently mis-targeted batch.

**Enforcement mechanism:**
- Consumer obligation: OFF-19.
- Test: `test_duplicate_pool_id_not_prevented_on_ledger` (two accepts with one `poolId` succeed and share the LP instrument and account id) and `test_duplicate_pool_id_lets_shares_redeem_across_pools` (shares minted by one such pool redeem against the other's reserves), so the obligation is visible to the backend author.

**Violation scenario:** two pools share `"lp:X"`; LP from the cheap pool burns at the rich pool and drains it pro rata.

**Severity:** Critical

### INV-30: Grant lifecycle and complete revocation

**Category:** State Transition/Uniqueness — **Status:** implemented (code stage, 2026-11-20)

**Statement:** A grant is usable from creation until archival. Several grants may exist for one (`dvv`, trader, pool); revocation is complete only when none remains active (OFF-2). Archiving a grant does not touch pending allocations.

**Enforcement mechanism:**
- Ledger model: archival by the signatory.
- Test: existing `test_access_revoked_blocks_pool_only`, which also holds two grants for one pool, revokes one and uses the other; `test_revoked_grant_blocks_settlement`.

**Violation scenario:** the operator archives one of two grants and believes the trader is off-boarded.

**Severity:** Medium

### INV-31: A proposal has exactly one terminal outcome and needs its factory to be accepted

**Category:** State Transition/Uniqueness — **Status:** implemented (code stage, 2026-11-20)

**Statement:** Accept, reject and withdraw consume the proposal. Acceptance fetches the factory and settles the seed (INV-24), so archiving the factory, which a handover does (INV-51), blocks acceptance while rejection and withdrawal stay possible: a proposal pending at a handover is rejected by `dvv`, its seed returns at its deadline, and the new operator re-proposes under the new factory. Neither rejection nor withdrawal touches the seed: both leave its allocations to their deadline (INV-24). Rejection reads no contract, so it succeeds even after the provider has recovered the seed (finding M-05).

**Enforcement mechanism:**
- Ledger model: consuming choices; `fetch factoryCid` on accept; reject and withdraw read and exercise nothing.
- Test: `test_rejection_and_withdrawal_leave_seed_until_deadline`; `test_pending_proposal_rejected_after_handover` (archived factory: accept fails, reject succeeds and the seed stays locked until its deadline); `test_rejection_survives_recovered_seed`.

**Violation scenario:** a pool is created, and seeded, from a proposal the consortium had retired.

**Severity:** Medium

### INV-32: Recovery after the deadline needs no venue contract and changes no venue state

**Category:** State Transition/Uniqueness — **Status:** implemented (code stage, 2026-11-20)

**Statement:** After `settlementDeadline` a trader recovers each allocation of any request kind by `Allocation_Withdraw` at the registry with their own authority; no grant, `Pool` or operator action is involved; reserves and supply are unchanged. Before the deadline the registry refuses, so the trader has no exit of their own in the settlement window; only the venue's cancel (INV-58) ends a lock early.

**Enforcement mechanism:**
- Ledger model: the trader is the authorizer; the registry gates on the deadline.
- Test: existing `test_expired_requests_skip_and_recover`, `test_access_revoked_blocks_pool_only`.

**Violation scenario:** a revoked trader's funds are unrecoverable because recovery was routed through the revoked grant.

**Severity:** Critical

### INV-56: A swap batch is priced in arrival order on live reserves and accounts for every exclusion

**Category:** State Transition/Uniqueness — **Status:** implemented (code stage, 2026-11-20)

**Statement:** `Pool_SettleSwaps` folds its requests in the order given: each swap's attached output is checked on the reserves left by the previous settled one, with `feeBps` read from the current configuration, and the state is replaced once. Settlement ids are per request (decided 2026-11-19 as the simplest shape, review L-05 comment): each request's allocations carry an id of their own that encodes the request's terms, with `cid = poolCid` and executor `dvv`; nothing in an allocation names a batch, so any pending request may join any later batch before its deadline, the batch's composition is the choice's argument list, visible in the transaction and in the result, and the pool settles each request with one `SettleBatch` per registry inside the batch transaction, as the liquidity code does today. It reuses the batch shape (INV-20), backing (INV-21), grant (INV-15), trader-distinct (INV-16), deadline (INV-18) and skip (INV-64) rules. A `SwapReceipt` (signatory `dvv`; observers operator and trader; `requestId`, direction, `amountIn`, `amountOut`, `settledAt`, consumed state cid) is created per settled swap. A request the settler skipped carries its reason in the choice result, and a request the operator returns carries it in the on-ledger cancel (INV-58).

**Enforcement mechanism:**
- Ledger model: one transaction, one `PoolState` successor.
- Test: `test_swaps_settle_sequentially_at_reference` (two swaps in one batch settle at different prices consistent with sequential application; receipts per swap); `test_skipped_request_keeps_batch_order` (a skipped swap keeps its index in the result); `test_stale_or_foreign_state_rejected` (a request created before an earlier batch settles in a later one).

**Violation scenario:** the operator reorders a batch to sandwich a large swap; the on-ledger order is what an auditor compares with the ledger order of the allocations (OFF-11).

**Severity:** High

### INV-57: A swap moves two assets and never touches LP supply

**Category:** State Transition/Uniqueness — **Status:** implemented (code stage, 2026-11-20)

**Statement:** Settling a swap is one trader-to-pool move of the input asset and one pool-to-trader move of the output asset, so reserves change by exactly (`+amountIn`, `−amountOut`) and `lpTokenSupply` is unchanged.

**Enforcement mechanism:**
- Test: `lpTokenSupply` equal before and after a swap batch.

**Violation scenario:** a swap path that mints LP by mistake.

**Severity:** High

### INV-64: A request that fails one of its own checks is skipped on ledger; only pool-level or unexpected errors fail a batch

**Category:** State Transition/Uniqueness — **Status:** implemented (code stage, 2026-11-20)

**Statement:** The pool performs each request's checks before it touches any registry for that request: the signed limits (a swap's `minOut`; a deposit's `minLpOut` and ratio band; a withdrawal's minima), the curve bound on an attached swap output (INV-54), the request's deadline (INV-18), the match between the batch item, the fetched grant and the fetched allocations (INV-15, INV-17, INV-22) and the trader-distinct rule (INV-16). A request that fails any of them is skipped: no leg, no receipt, no reserve or supply change for it; the batch continues with the next request in arrival order; the skipped requests are returned in the choice result with their reason, and the backend retries them or returns their funds (OFF-34, OFF-17). The batch as a whole fails only for conditions that are not about one request or that the pool cannot intercept: the pool-level checks (backing INV-21, configuration and state match INV-19, batch shape INV-20), a contract id that is archived or unknown (a withdrawn allocation, a revoked grant, a consumed holding), and a registry choice failing inside its settlement. Those are unexpected, because the pre-flight (OFF-34) removes their causes before submission; a batch that fails for one is resubmitted without the offending request (OFF-35). A skipped request keeps its allocations locked until a later batch settles it, the backend cancels it (INV-58), or its deadline passes (INV-32).

**Enforcement mechanism:**
- Test: `test_skipped_request_keeps_batch_order` (a request skipped in the middle keeps its index, its allocations and its neighbours' pricing); the per-reason skips in `test_swap_output_bounded`, `test_ratio_bounds_enforced_at_settlement`, `test_grant_must_match_request`, `test_settlement_checks_terms_and_authority`, `test_expired_requests_skip_and_recover`; `test_fully_skipped_batch_keeps_state`; a batch citing an archived grant fails as a whole in `test_revoked_grant_blocks_settlement` and one with a backing mismatch in `test_forged_state_rejected`.

**Violation scenario:** one trader's tight `minOut`, or one stale batch item, fails every batch it is placed in and costs every other trader a round, as the review described.

**Severity:** High

## Economic / Conservation Invariants

All amounts are `Decimal` (`Numeric 10`). Every division names its rounding direction and who absorbs the remainder. The dev confirmed INV-33 to INV-41 on 2026-11-19.

### INV-33: LP supply accounting

**Category:** Economic/Conservation — **Status:** implemented; **trust assumption** for mints outside the pool

**Statement:** After every batch, `lpTokenSupply` equals the sum of all circulating LP holdings plus the pool's `lockedSupply`, exactly, as long as LP is minted and burned only by settlement (INV-3).

**Enforcement mechanism:**
- Test: existing lifecycle balance checks; candidate for `/canton-daml-props` (conservation over random sequences); OFF-28 monitoring.

**Violation scenario:** LP minted outside the pool dilutes honest providers.

**Severity:** Critical

### INV-34: The seed is locked, never minted

**Category:** Economic/Conservation — **Status:** implemented (code stage, 2026-11-20)

**Statement:** The seed, settled inside `PoolProposal_Accept` (INV-24), sets the pool's first price from its own two amounts and raises `lpTokenSupply` by the square root of their product, rounded down to the LP precision, without minting any LP token: the amount is recorded as `Pool.lockedSupply`, has no holding and is never redeemable, so the reserves backing it, and their share of every later fee, never leave the pool. Both refunds are zero because the amounts are taken in full. Withdrawals are bounded by `lpTokenSupply - lockedSupply`, the circulating supply, so no provider, the seed provider and the operator's organization included, can drain a pool below its seed, and a pool keeps a price anchor for its whole life. The seed is the locked supply, so no trader pays a tranche and rounding in later mints stays negligible; no minimum seed is enforced, and keeping dust pools off the venue is part of `dvv`'s review before acceptance (OFF-37, review L-03). The donation attack of vault designs is not the concern: reserves change only through settled legs and stray holdings are never counted (INV-21).

**Enforcement mechanism:**
- Test: existing `test_initial_supply_exact_root`, `test_integer_helpers_floor`; `test_acceptance_seeds_and_locks_pool` (the seed takes both amounts in full, mints nothing, and the provider holds no LP; it replaced `initialDepositClampsToConfiguredRatio` in r7); `test_liquidity_lifecycle_mints_refunds_burns` (withdrawing the whole circulating supply leaves the seed's reserves and `lpTokenSupply = lockedSupply`); `test_withdrawal_limits_supply_and_dust` (a withdrawal above the circulating supply is skipped `ExceedsSupply`). Candidate for `/canton-daml-verify`.

**Violation scenario:** the operator's organization withdraws its seed and the pool re-prices from rounding dust, or a dust seed makes every later mint lose a visible fraction to rounding; the lock and the operator's minimum-seed obligation are the two defences.

**Severity:** High

### INV-35: Proportional issuance never dilutes existing providers

**Category:** Economic/Conservation — **Status:** implemented (code stage, 2026-11-20)

**Statement:** A deposit into a funded pool mints shares in proportion to the smaller of the two contributions measured against the reserves, takes from the depositor no more than the amounts they signed, and rounds every remainder against the depositor: shares round down, the amounts taken round up. Consequently the reserves backing each existing share never decrease because of a deposit, and a depositor can never mint shares worth more than what they paid. The exact formulas are the reference implementation's, not part of this statement.

**Enforcement mechanism:**
- Test: property over random reserves, supply and budgets: amounts taken never exceed the budgets, reserves per share after the deposit are at least those before on both sides, and shares below `minLpOut` skip the request; existing `test_rounding_favours_pool`, `test_precision_follows_each_token`, `test_ratio_rounds_once_at_precision`. Candidate for `/canton-daml-props` and `/canton-daml-verify`.

**Violation scenario:** a rounding direction flips and a depositor mints shares worth more than paid.

**Severity:** Critical

### INV-36: Withdrawal pays at most pro rata and never empties the pool

**Category:** Economic/Conservation — **Status:** implemented (code stage, 2026-11-20)

**Statement:** A withdrawal of L shares pays each asset in proportion to L over the supply, rounded down so the pool keeps the remainder; both payouts are positive and at least the signed minima; the locked seed supply can never be redeemed. Consequently reserves stay strictly positive and at or above the seed's share, supply stays at or above `lockedSupply`, and the remaining providers' reserves per share do not decrease.

**Enforcement mechanism:**
- Test: existing `test_rounding_favours_pool`, `test_withdrawal_limits_supply_and_dust`, `test_liquidity_lifecycle_mints_refunds_burns`. Candidate for `/canton-daml-props` and `/canton-daml-verify`.

**Violation scenario:** payouts rounded up let the last provider take more than the pool holds.

**Severity:** Critical

### INV-37: Every division has a stated direction

**Category:** Economic/Conservation — **Status:** implemented (code stage, 2026-11-20)

| Computation | Direction | Who absorbs the remainder |
|---|---|---|
| seed supply `sqrt(base · quote)` | floor to 10 decimals | pool (unissued value) |
| proportional shares `max · S / reserve` | floor to 10 decimals | depositor |
| proportional costs `shares · reserve / S` | ceil to token precision | depositor |
| withdrawal payouts `L · reserve / S` | floor to token precision | pool |
| ratio bound comparison `reserve · ratio` | exact on the 10-decimal grid (ceil lower, floor upper) | nobody |
| swap `amountInWithFee = amountIn · (10000 − feeBps) / 10000` | floor to input precision | trader (pays a dust-larger fee) |
| reference swap output `reserveOut · amountInWithFee / (reserveIn + amountInWithFee)` (backend and tests) | floor to output precision | pool |
| on-ledger swap check `amountOut ≤ reference output`, on the output grid | exact comparison | nobody |
| exact-output swap `amountIn` (if ever supported) | ceil to input precision | trader |

Each rounding happens once, at the final precision, from an exact rational intermediate.

**Enforcement mechanism:**
- Test: existing `test_ratio_rounds_once_at_precision`, `test_ratio_large_operands_exact`, `test_ratio_bounds_enforced_at_settlement`.

**Violation scenario:** a direction flips in a refactor and INV-35, INV-36 or INV-54 silently inverts.

**Severity:** High

### INV-38: Ratio protection is exact

**Category:** Economic/Conservation — **Status:** implemented (code stage, 2026-11-20)

**Statement:** A deposit into a funded pool settles only if the pool's quote-per-base ratio at settlement lies within the signed [minRatio, maxRatio]; the seed is not a deposit request (INV-24), so every deposit request meets a funded pool and always has a ratio to compare against. The comparison is exact on the 10-decimal grid with no intermediate overflow. With INV-64 a deposit outside its bounds is skipped rather than failing the batch. These bounds are the liquidity provider's slippage protection the design review asked for (M-03); they specifically defend against a deposit being scheduled after a swap that moved the ratio, whether the move was honest drift or the operator's own trade.

**Enforcement mechanism:**
- Test: existing `test_ratio_bounds_enforced_at_settlement`.

**Violation scenario:** the price moves between request and settlement and the trader deposits at a price they never approved; the share count cannot reveal a falling ratio.

**Severity:** High

### INV-39: Signed limits bound every leg

**Category:** Economic/Conservation — **Status:** implemented (code stage, 2026-11-20)

**Statement:** Deposit: base ≤ maxBaseAmount, quote ≤ maxQuoteAmount, shares ≥ minLpOut, unused budget returned in the same transaction. Withdrawal: exactly `lpAmount` burned, base ≥ minBaseOut, quote ≥ minQuoteOut. Swap: exactly `amountIn` taken, `amountOut ≥ minOut`. Minima ride in allocation metadata so the wallet shows them, and INV-22 checks each by key against the term it enforces. Together with INV-38 these are the signed bounds for liquidity providers that the design review found missing (M-03); the pool takes only the ratio-matching amounts and the registry returns the remainder.

**Enforcement mechanism:**
- Test: existing `test_liquidity_lifecycle_mints_refunds_burns`, `test_withdrawal_limits_supply_and_dust`, `test_settlement_checks_terms_and_authority`.

**Violation scenario:** a stale quote settles below the trader's minimum.

**Severity:** Critical

### INV-40: Arithmetic is exact within stated bounds and fails loudly outside them

**Category:** Economic/Conservation — **Status:** implemented (code stage, 2026-11-20)

**Statement:** Every multiplication followed by a division is computed exactly for any Decimal-representable operands and rounded once, and invalid operands (a negative amount, a zero denominator) fail. The seed's root requires base · quote < 10^18. No computation overflows silently. The on-ledger swap check and the reference swap formula use the same arithmetic.

**Enforcement mechanism:**
- Test: existing `MathTests`, among them `test_wide_arithmetic_exact` and `test_math_invalid_inputs_fail`. Candidate for `/canton-daml-verify` and `/canton-daml-props`.

**Violation scenario:** a 20-decimal intermediate overflows for large reserves and a trade is rejected or mispriced.

**Severity:** High

### INV-41: Every settled amount is quantized to its token

**Category:** Economic/Conservation — **Status:** implemented (code stage, 2026-11-20)

**Statement:** Base and quote amounts settled, refunded or recorded are multiples of 10^−decimals for their token; LP amounts are 10-decimal. Over-precise terms are rejected; computed amounts are rounded to token precision before any leg is built; holdings read back are checked.

**Enforcement mechanism:**
- Test: existing `test_precision_follows_each_token`.

**Violation scenario:** a leg with more decimals than the registry supports is rounded by the registry and reserves drift from holdings.

**Severity:** High

### INV-53: Swap arithmetic, as the reference the pool checks against

**Category:** Economic/Conservation — **Status:** implemented (code stage, 2026-11-20)

**Statement:** The reference output of a swap of `amountIn` on reserves (reserveIn, reserveOut) with fee `feeBps` is: amountInWithFee = floor_in(amountIn · (10000 − feeBps) / 10000); amountOut = floor_out(reserveOut · amountInWithFee / (reserveIn + amountInWithFee)). This is what the backend computes and attaches (INV-52) and what the tests compare against. The pool recomputes it at settlement only to bound the attached amount; it books reserveIn' = reserveIn + amountIn (the full input, fee included) and reserveOut' = reserveOut − amountOut for the attached amount, and accepts the amount only when INV-54 and INV-55 hold. Any attached output at or below the reference and at or above `minOut` is accepted; the difference between the reference and a smaller attached output stays in the pool, which is measurable from the receipts (INV-60). Reserves stay positive because the check caps the output below `reserveOut`; a zero output fails the positivity check.

**Enforcement mechanism:**
- Test: vectors from exact rational arithmetic; the fee-zero case equals the pure constant-product output; a batch item carrying the reference output settles; one carrying more is skipped; candidate for `/canton-daml-props` and `/canton-daml-verify`.

**Violation scenario:** the fee is applied to the output or omitted from the reserve update, and value leaks from providers; or the pool accepts an output above the reference and the operator hands the fee to a trader.

**Severity:** Critical

### INV-54: The constant product never decreases and fees accrue to providers

**Category:** Economic/Conservation — **Status:** implemented (code stage, 2026-11-20)

**Statement:** The pool accepts an attached swap output only if it is on the output token's grid and at most the reference output of INV-53 on live reserves. That is the fee-exclusive form (reserveIn + amountInWithFee) · (reserveOut − amountOut) ≥ reserveIn · reserveOut, with amountInWithFee = floor_in(amountIn · (10000 − feeBps) / 10000), checked without forming a product of two reserves: the reference output satisfies it, and any output one unit larger fails it, so the operator cannot hand the fee or the reserves to a trader by attaching a generous output. The booked-reserves form (reserveIn + amountIn) · (reserveOut − amountOut) ≥ reserveIn · reserveOut follows with the fee as margin, and with `feeBps > 0` and `amountIn > 0` the booked product strictly increases. The reference output rounds down, so it always passes; a backend that rounded to nearest would see about half its swaps skipped (review L-04), which is the correct outcome. Because `lpTokenSupply` is unchanged by swaps (INV-57), reserves per share are non-decreasing across any sequence of swaps, deposits and withdrawals; fees accrue to providers through redemption value.

**Enforcement mechanism:**
- Test: the reference output passes; reference plus one unit of the output token fails; property over random swap sequences that the booked product never decreases; candidate for `/canton-daml-verify` (conservation proof class).

**Violation scenario:** the pool checks only the booked-reserves form, and the operator attaches outputs up to the fee-free amount, giving the fee away on every swap.

**Severity:** Critical

### INV-55: minOut is the trader's own bound and the only slippage threshold the venue applies

**Category:** Economic/Conservation — **Status:** implemented (code stage, 2026-11-20)

**Statement:** At settlement the attached `amountOut ≥ minOut`, or the swap is skipped (INV-64); a swap never settles below its signed minimum. `minOut` is set by the trader from a tolerance the trader chooses (OFF-32); the venue defines no "accepted slippage" of its own, neither to drop a swap nor to cancel it (review M-02). A skipped swap changes no state; its funds return by a later settlement, by an early cancel (OFF-35), or at the deadline (INV-32).

**Enforcement mechanism:**
- Test: `test_swap_output_bounded` and `test_skipped_request_keeps_batch_order` (a swap whose `minOut` exceeds the attached output is skipped and listed; the same batch settles the others).

**Violation scenario:** the operator settles a swap below the signed minimum, or drops a swap under a bound of its own choosing.

**Severity:** Critical

## Composability & Upgrade Invariants

### INV-42: Requests never contend with settlement; pools are independent

**Category:** Composability/Upgrade — **Status:** implemented (code stage, 2026-11-20)

**Statement:** A request reads `PoolAccess`, `PoolConfig` and `Pool` (nonconsuming) and consumes only the trader's holdings; it never touches `PoolState`. Settlement consumes one pool's state and holdings. Requests from many traders and settlements on different pools commit in parallel; same-pool batches serialize under a single submitter (OFF-12).

**Enforcement mechanism:**
- Ledger model: contention only on consumed contracts.
- Test: existing `test_access_revoked_blocks_pool_only`; add: a request between two settlements of one pool succeeds.

**Violation scenario:** a request that fetched `PoolState` for a quote fails whenever a batch lands first and leaks reserves.

**Severity:** High

### INV-43: Retries cannot duplicate value

**Category:** Composability/Upgrade — **Status:** implemented (code stage, 2026-11-20)

**Statement:** Resubmitting a request fails because its input holding was consumed; resubmitting a settle or cancel fails because the cited state or allocations were consumed. Command deduplication (OFF-13) is a convenience, not a safety requirement.

**Enforcement mechanism:**
- Ledger model: consumption.
- Test: `test_replays_and_copies_cannot_duplicate_value` (a replayed request and a replayed settle both fail with `ContractNotFound`); `test_stale_or_foreign_state_rejected`.

**Violation scenario:** a crash-restart double-mints LP.

**Severity:** High

### INV-44: A configuration change and a batch never interleave silently

**Category:** Composability/Upgrade — **Status:** implemented (code stage, 2026-11-20)

**Statement:** `PoolConfig_Update` consumes the configuration and the revocation consumes the delegation. A batch citing the previous configuration or delegation fails at fetch and is resubmitted against the new one; no batch is priced or authorized under a configuration replaced before it committed. Swaps read `feeBps` from the configuration they cite.

**Enforcement mechanism:**
- Ledger model: consumption of `PoolConfig`.
- Test: `test_configuration_update_replaces_and_revalidates` (an update consumes the old configuration and the new one settles).

**Violation scenario:** a batch computes swap fees from a stale `feeBps`.

**Severity:** Medium

### INV-45: Registry factories are fixed by dvv in configuration, validated, never supplied per batch

**Category:** Composability/Upgrade — **Status:** implemented (code stage, 2026-11-20)

**Statement:** Each registry's allocation and settlement factory cids are set by `dvv` and validated to share the instrument's admin; the operator never supplies a factory per batch, so a batch cannot be routed through a factory outside the pool's pair (review L-06). The factory cids live in `PoolConfig`, which `dvv` replaces with `PoolConfig_Update` after re-validating them; settlement combines them with `Pool`'s instruments. A registry that rotates its factories then needs one `dvv` configuration update, not a pool recreation, and pending allocations stay valid because they bind the pool cid. The listing policy prefers registries that sign their factory contracts with the admin, so the check rests on a signatory and not only on the interface view (OFF-20). Every listed registry must support iterated allocations, allocate-and-settle in one transaction, budget refund on settlement, consolidation into one holding per re-allocation, cancel by the executor, and must not deduct fees from legs. The LP registry must expose mint and burn only to `dvv`.

**Enforcement mechanism:**
- Consumer obligation: the instrument listing policy (OFF-20).
- Test: `test_configuration_update_replaces_and_revalidates` (new factories are re-validated and a request made before the update settles after it); a batch item carrying a factory cid does not type-check.

**Violation scenario:** a registry upgrade replaces its factory and every pool on that instrument stops settling until recreated; or a batch books a trade into reserves through a factory of a third instrument while no pair holding moves.

**Severity:** High

### INV-46: Upgrade compatibility

**Category:** Composability/Upgrade — **Status:** target (CI gate)

**Statement:** Under Smart Contract Upgrade the package keeps its name, only appends `Optional` fields to templates, records and choice arguments (the receipt `stateCid` of INV-61 and the skip list of INV-64 are such additions), adds or removes no contract key (none exist), never changes the computed signatory values (`dvv` on venue state and `PoolAccess`; the operator on `PoolProposal`), and only appends constructors to `LiquidityOutcome` and `AssetFlow`. `ensure` clauses and choice bodies of the newest vetted version apply to pools created under older versions, so the locked-supply rule, precision rules and the account and LP instrument derivation cannot change for existing pools without a migration. The operator handover (INV-47) must be designed so that it does not change any template's signatory expression.

**Enforcement mechanism:**
- Test: build-time gate (`upgrades:` and `dpm upgrade-check` in CI from the first released DAR on, decided 2026-11-19) plus a script that settles a request created under the previous DAR.

**Violation scenario:** a release changes `Pool.ensure` and every live pool becomes unusable.

**Severity:** Medium

### INV-60: Every settlement is auditable from dvv's projection

**Category:** Composability/Upgrade — **Status:** implemented (code stage, 2026-11-20)

**Statement:** A node hosting `dvv` with observation permission can re-derive every batch: the terms from the allocation ids and metadata, the outcome from receipts, the state transition from consecutive `PoolState`s and the receipts' consumed state cid (INV-61), the backing from the holdings, the order from the ledger order of the allocations (OFF-11), and every exclusion from the choice result's skip list, a cancel's reason code or the batch's `meta`. No off-ledger feed is required to detect a batch that violates arrival order, the curve, or a signed minimum. The venue provides these means and nothing more: the auditor party, its tooling and its observability are an adopter's addition and are not implemented here (OFF-28).

**Enforcement mechanism:**
- Privacy scope: `dvv` is a stakeholder of every venue contract and an executor-observer of every allocation.
- Test: `test_audit_reconstructs_batch_from_receipts` (a script acting as `dvv` reconstructs a batch's outcomes from receipts and ids alone and compares them with the settler's result; this verifies that the means exist, not an auditor); `test_receipts_record_each_settlement`.

**Violation scenario:** an exclusion recorded only in the operator's database cannot be challenged.

**Severity:** Medium

---

# Part B: Off-chain invariants

These hold in the backend, client and wallet. Each names its owner and the on-chain invariant it protects or complements. They are the specification for the off-chain work; none is enforceable by the ledger.

## Onboarding and access

### OFF-1: A grant exists only for a KYC-approved trader and pool
**Owner:** backend (`OPERATOR` role). A `PoolAccess` is created only after the trader's KYC decision is recorded as approved and the operator selected that pool; the submission is made by the operator party alone. Protects INV-4, INV-15. **Test:** backend unit test that grant creation without an approved decision is impossible; ledger evidence (grant cid) stored with the decision.

### OFF-2: Revocation archives every grant and is confirmed from the ledger
**Owner:** backend. Revoking a trader archives all their grants across pools in one submission and marks them revoked only after the ledger shows no active grant for (`dvv`, trader, any pool). Protects INV-30. **Test:** two grants, revoke, ACS query empty.

### OFF-3: Trader keys never leave the wallet
**Owner:** client and wallet. The trader party is registered as an external party by the trader's wallet; every trader submission (requests, recovery) is prepared by the backend and signed interactively in the wallet; the backend holds no trader key and never submits as a trader. Protects INV-6. **Test:** backend configuration has no trader signing material; request flow requires a wallet signature.

### OFF-4: Pool figures are served to signed-in accounts, quote data to grant holders
**Owner:** backend API. Each pool's pair, reserves and pause status are served to every signed-in account: reserves are not secret (INV-7). A pool's quote data (the fee, the deadline range and the disclosed state) is served only to a trader that holds an active grant for it; the API never serves another trader's requests, receipts or allocations. Complements INV-7, INV-8. **Test:** API authorization tests per pool and role.

### OFF-5: The backend serves the current venue contracts as disclosed contracts
**Owner:** backend. Request preparation attaches the current `PoolConfig` (and `Pool` if needed) as disclosed contracts; the backend refreshes them from the ledger and never caches a replaced configuration. A stale configuration fails on ledger (INV-44). **Test:** fee update followed by a request succeeds without manual refresh.

### OFF-6: Pool discovery shows access status truthfully
**Owner:** backend and frontend. Traders see every pool with their own access status; an operator sees the pools of its delegation and `dvv` all its pools; the list is read from the ledger (pool, state and grant contracts). **Test:** the list reflects a grant archived out of band.

## Request preparation (client, wallet, backend)

### OFF-7: What the wallet shows is what the ledger enforces
**Owner:** client, wallet, backend. The quote shown to the trader (amounts, `minOut` or minima, ratio bounds, deadline) equals the terms encoded in the settlement id and the allocation metadata; the backend cannot alter a term after signing because INV-22 pins the id and checks the displayed minima by key. Wallets must render the documented metadata keys. **Test:** end-to-end test that the signed allocation's id decodes to the displayed terms.

### OFF-8: Deadlines are minutes, and a request past its deadline never settles
**Owner:** client (default), backend (policy). `settlementDeadline` is minutes from preparation. A request that reaches its deadline does not settle: the pool skips it as expired (INV-18) and the backend returns its funds (OFF-17). Complements INV-18. **Test:** an expired request is skipped and its funds are returned.

### OFF-10: Requests are stored with their settlement id and ledger evidence
**Owner:** backend. Every request record holds the settlement id, allocation cids, grant cid, trader party and terms; status transitions (pending, skipped, settled, cancelled, expired, recovered) happen only on ledger evidence (receipt, choice result, archived allocation, cancel result). The database is a cache of the ledger, never the source of truth. Complements INV-25, INV-60, INV-64. **Test:** replaying the ledger rebuilds the request table.

### OFF-30: A quote names the state it was computed from
**Owner:** backend API and client. With the data for a swap quote the backend serves the current `PoolState` as an explicitly disclosed contract beside the reserve figures, so the figures can be checked against it; a deposit or withdrawal quote carries that state's contract id. The client checks that the disclosed contract is the state the quote names. Backend side of INV-61. **Test:** the API response carries the disclosed state.

### OFF-32: The trader sets the slippage tolerance and sees the bound before signing
**Owner:** frontend and client. The tolerance behind `minOut` (and behind `minLpOut`, the ratio bounds and the withdrawal minima) is chosen by the trader, with a documented default; the resulting `minOut` or minima are shown in token units next to the quoted output before the wallet signs. Complements INV-55, INV-38, INV-39 (review M-02). **Test:** UI test that the signed `minOut` equals the displayed value for the chosen tolerance.

## Settlement operations (backend)

### OFF-11: Arrival order, no hand-picking
**Owner:** backend. Each pool keeps one queue per family (swap, deposit, withdrawal) in arrival order. A batch is a prefix of that queue of at most the configured maximum (INV-20); the next batch starts where the previous one ended. A request is left out only when the contract skips it (INV-64) or the pre-flight predicts a skip (OFF-34); nothing is reordered or skipped otherwise. The seed never enters a batch; it settles inside the pool's acceptance (INV-24). Complements INV-20, INV-55, INV-56, INV-64. **Test:** a batch keeps the order of its queue.

### OFF-12: One in-flight settlement per pool, always against the latest state
**Owner:** backend. At most one settle submission per pool is in flight; each cites the latest `PoolState` and `PoolConfig` the backend witnessed; a rejection is retried from current state after re-running the pre-flight. Complements INV-19, INV-42. **Test:** concurrent batch attempts on one pool serialize.

### OFF-13: Submissions are idempotent and crash-safe
**Owner:** backend. Every submission carries a command id and deduplication period; after a crash the backend reconciles in-flight commands from the ledger before resubmitting; an uncertain settlement is never followed by a cancel or a retry until its outcome is known. Complements INV-43. **Test:** kill-and-restart during a settle yields exactly one outcome.

### OFF-14: A venue's own compliance checks run before submission
**Owner:** backend (D1). Who may trade is decided at onboarding and recorded as the grant (OFF-1). A venue that also screens individual requests runs the check before a batch is submitted, logs each decision off ledger with its inputs, writes nothing with PII or screening detail to the ledger, and returns a rejected request with reason `screening` (INV-58). **Test:** a screening failure yields a cancel with the documented code and no settlement.

### OFF-16: Holding a request back never releases funds
**Owner:** backend. Leaving a request out of a batch or deferring it changes nothing on ledger; funds leave an allocation only by settlement, by the on-ledger cancel or by the trader's withdrawal. **Test:** a deferral produces no ledger command.

### OFF-34: Pre-flight simulation before every batch
**Owner:** backend. Before submitting a batch the backend runs the pool's state-dependent checks off ledger over the batch in fill order, computes the swap outputs it will attach (INV-52), and leaves out the requests the pool would skip. A request left out, or skipped by the contract (INV-64), is retried or has its funds returned (OFF-17, OFF-35). Complements INV-55, INV-64 (review L-05). **Test:** a request predicted to fail is excluded before submission.

### OFF-35: Resubmit rule and retry cap
**Owner:** backend. A batch rejected by the ledger (an archived contract, a registry failure, a pool-level check, INV-64) is submitted again from current state without the request that can no longer settle. A request that keeps missing its signed limits is retried at most three times and is then cancelled on ledger with reason `limit` (INV-58). Complements INV-58, INV-64 (review L-05). **Test:** a request with an unreachable `minOut` is cancelled after the cap; the others in its batches settle.

## Funds return and recovery

### OFF-17: Funds return automatically for the documented causes
**Owner:** backend. The operator cancels a request's remaining allocations (INV-58) when the request cannot settle: the contract skipped it for a non-transient cause (`access`, `terms`, `deadline`), or it missed its signed limits and is not retried further (`limit`, OFF-35). The codes `screening` and `retired` are reserved for a venue's own compliance checks (OFF-14) and for a retired pool. Pending requests are kept across a handover (INV-49). The venue never cancels under a slippage bound of its own (review M-02). A cancel cites every allocation of the request that is still active, in one transaction: the pool enforces this only for a swap's pair, so for a deposit or a withdrawal the backend reads the three allocations from the ledger and passes those still active (INV-58, INV-64). The return is confirmed only when the ledger shows every allocation cancelled or recovered; an uncertain settlement is reconciled first (OFF-13). **Test:** each cause produces a cancel with its code.

### OFF-18: Recovery after the deadline needs no grant and is confirmed from the ledger
**Owner:** backend, client, frontend. After `settlementDeadline` the UI lists the withdrawable allocations of a swap; recovery is prepared per allocation and signed by the trader; no grant or operator action is required. For a deposit or a withdrawal request the same withdrawal is the trader's right at the registry (INV-32). A request is marked recovered only when the ledger shows its allocations consumed, including those recovered directly at a registry. Complements INV-32. **Test:** recovery of a swap after its deadline; a direct recovery at a registry is recognised.

## Pool administration and governance

### OFF-19: poolId and instrument pair are unique across the venue
**Owner:** backend (proposal) and `dvv` tooling (acceptance). The backend refuses to propose a `poolId` or an instrument pair that already exists in any pool or pending proposal, checking the pair in both orders; `dvv`'s acceptance tooling re-checks against the ledger before signing. This is the enforcement of INV-29 by decision (review L-02). **Test:** duplicate proposal rejected by the backend in either order; acceptance tooling rejects a duplicate that bypassed the backend.

### OFF-20: Listing policy vets every registry, including what it reveals
**Owner:** venue governance. Before a token is listed, its registry is checked for CIP-0112 V2 conformance (iterated allocations, allocate-and-settle in one transaction, budget refund, consolidation, executor cancel), for fee-free legs, for disclosed freeze or seizure powers, for SCU-conformant upgrades, for signing its factory contracts with its admin (INV-45), and for its visibility model: who signs and observes its holdings, allocations, cancels and settlements, and whether any of those parties publishes what it sees. The outcome is a per-instrument privacy statement that the venue publishes to traders; an instrument whose registry makes reserves, pending orders or counterparties visible beyond the venue is listed only with that statement (review M-01). The policy also states whether LP tokens of the venue's own pools may be listed as instruments (OFF-36). Complements INV-7, INV-8, INV-45. **Test:** a conformance and visibility script run against each registry on LocalNet before listing.

### OFF-21: dvv actions are consortium-approved, externally signed, never automated by the operator
**Owner:** `dvv` consortium. Pool acceptance, fee updates, factory rotation (INV-45) and the delegation's issuance and revocation (INV-47) are prepared as externally signed transactions and approved by the consortium's process; the operator backend holds no `dvv` signing authority and submits only the delegation choices (INV-2). Protects INV-1, INV-3, INV-47. **Test:** operator credentials cannot produce a `dvv` signature.

### OFF-22: Operator replacement follows a drained, atomic procedure
**Owner:** `dvv` consortium and backend. Replacement: pause intake (OFF-23); keep every pending request (INV-49); `dvv` revokes the delegation, issues the successor's and replaces each pool's configuration and state with identical successors observed by the new operator (INV-47, INV-51); the new operator receives the existing grant cids and any required disclosures (INV-50) and resumes the queues in their original order; the backend re-keys its party configuration; the old operator's credentials are revoked. `Pool` is not recreated and reserves are untouched. The consortium commits to a replacement SLA, since LP exits wait on it (INV-63). **Test:** LocalNet rehearsal of the procedure with a pending request on each path.

### OFF-23: Pause is a backend function that stops intake and settlement
**Owner:** backend. A paused pool accepts no new requests, and the backend submits no new settlement and starts no fund return for it; in-flight batches finish; a trader's own withdrawal after the deadline is unaffected (INV-32); the pause status is served with the pool list. Pause exists only in the backend (decision 2026-11-19): there is no on-ledger pause flag, so the ledger does not block a settle submitted while paused; the control is that the backend is the only submitter of venue flows (INV-2, OFF-12). **Test:** a paused pool rejects new requests; no `paused` field exists on any template.

### OFF-36: LP-token transfer policy is an adopter decision, stated with the pool's compliance policy
**Owner:** adopter (venue governance). LP tokens are ordinary registry holdings and the venue's contracts do not restrict their transfer. An adopter that runs permissioned pools decides, and documents beside the pool's compliance policy, whether the LP registry ships a transfer factory at all, restricts settlement to `dvv` as executor, or leaves LP tokens freely transferable; whether LP tokens may be listed as instruments in other pools (OFF-20); and, if the LP registry ships a freeze or seizure capability, that this is a power of the venue itself and is disclosed as such. The reference implementation ships the permissive default and documents this choice (review M-06, L-07). **Test:** the deployment checklist records the chosen policy.

### OFF-37: The operator seeds every pool through its proposal
**Owner:** venue operator organization, backend and `dvv` tooling. Before proposing, the backend locks the seed from the operator's own holdings (the contracts accept a seed from any party, INV-16): the base and quote deposit allocations of INV-24, at the price the operator chooses, with a deadline long enough for the consortium's review; the proposal then names the seed provider, the seed terms and the two allocations. No minimum seed is enforced: keeping dust pools off the venue is part of `dvv`'s review before acceptance (review L-03). Acceptance settles the seed and locks it (INV-34): the organization forfeits the seed as its listing contribution and never receives LP for it, so a pool is listed only funded, keeps its price anchor for life, and no grant can precede the seed. If `dvv` rejects the proposal, the operator withdraws it or the seed's deadline lapses, the seed provider recovers after the deadline (INV-32) and the backend marks the proposal lapsed, so the seed's deadline should be no longer than the review needs. Replaces the first-deposit special terms with an operator obligation. **Test:** acceptance settles and locks the seed and lists the pool; rejection leaves the seed locked until its deadline.

## Operations and security

### OFF-24: Key custody matches the party topology
**Owner:** all organizations. Operator party keys live on the operator's participant only; `dvv` is hosted across the consortium's nodes above threshold one with no single node able to confirm alone, and with submission permission on no participant a venue backend controls: the operator's node hosts `dvv` with confirmation permission at most (INV-2); trader keys stay in wallets (OFF-3); an auditor node, if any, has observation permission only. Protects INV-1, INV-2, INV-3. **Test:** topology inspection at deployment; threshold verified on `PartyToParticipant`.

### OFF-25: Ledger ingestion is idempotent and the backend's view is at most one batch behind
**Owner:** backend. ACS and transaction ingestion is idempotent and resumable from offsets; reserves served to clients come from the latest `PoolState` the backend witnessed; a backend that falls behind pauses quoting rather than serving stale reserves. Complements OFF-4, OFF-12, OFF-30. **Test:** replay from an earlier offset yields the same tables.

### OFF-26: Traffic is funded and monitored
**Owner:** backend operations. Validator top-up is configured, balance is monitored, intake is paused when the balance cannot cover a batch. **Test:** alerting on balance thresholds.

### OFF-27: Packages are vetted by the consortium and upgrades follow the SCU process
**Owner:** `dvv` consortium and release engineering. Every `dvv` host vets only audited venue DARs; releases keep the `upgrades:` lineage and pass `dpm upgrade-check`; rollouts define the meaning of each new `Optional` field for existing pools, drain pending allocations where needed, and move clients to by-package-name identifiers. Protects INV-46. **Test:** CI gate; LocalNet rollout rehearsal.

### OFF-28: An auditor is an adopter's addition; the venue provides the means, not the auditor
**Owner:** adopter. The venue ships no auditor. It provides the means for one to exist: observation-mode hosting of `dvv` (OFF-24), documented metadata keys and reason codes, receipts naming the consumed state (INV-61), choice results listing skipped requests (INV-64) and batch `meta` for no-confirmation exclusions (INV-56). An adopter that appoints an auditor builds its own observability on those means: replaying each batch's curve and comparing attached outputs with the reference (INV-53), checking fills against signed minima, checking arrival order against the ledger order of allocations (OFF-11), and comparing LP holdings with `lpTokenSupply` (INV-33). The venue assumes such an auditor detects and escalates and cannot block. **Test:** none in this app beyond INV-60's reconstruction script, which shows the means exist.

### OFF-29: Activity and history show settled only with a receipt
**Owner:** backend and frontend. A request is shown as settled only when its receipt exists; as skipped only when a choice result lists it; as cancelled only when the cancel committed; as expired only after the deadline passed on ledger time; expected versus actual amounts come from the receipt's outcome. Complements INV-25, INV-60, INV-64. **Test:** UI status derived purely from ledger records.

---

## Invariant Coverage Matrix

### By user story

| User story (docs/user-stories.md) | Off-chain invariants | On-chain counterpart |
|---|---|---|
| Request onboarding; Onboard users | OFF-1, OFF-2, OFF-3, OFF-24 | INV-4, INV-15, INV-30 |
| Request pool creation (with seed); Track; Review proposals | OFF-19, OFF-20, OFF-21, OFF-36, OFF-37 | INV-14, INV-16, INV-24, INV-29, INV-31, INV-34, INV-45 |
| View pools | OFF-4, OFF-6, OFF-30 | INV-7, INV-61 |
| Request a swap | OFF-5, OFF-7, OFF-8, OFF-10, OFF-30, OFF-32 | INV-52, INV-22, INV-55, INV-61 |
| Recover an expired swap | OFF-18 | INV-32 |
| Settlement (automatic, no user action) | OFF-11 to OFF-14, OFF-16, OFF-25, OFF-26, OFF-34, OFF-35 | INV-20, INV-24, INV-25, INV-55, INV-56, INV-64 |
| Receive funds back when a request cannot settle | OFF-17, OFF-13, OFF-35 | INV-58, INV-59 |
| Request to provide / withdraw liquidity; Watch the position | OFF-5, OFF-7, OFF-8, OFF-10, OFF-4, OFF-30, OFF-32, OFF-37 | INV-34 to INV-39, INV-61, INV-63 |
| Check activity and history; Venue activity | OFF-10, OFF-29 | INV-25, INV-60 |
| Pause and resume a pool | OFF-23 | none, by decision (no on-ledger pause) |
| Replace the venue operator | OFF-22, OFF-21 | INV-47 to INV-51, INV-63 |
| (not a story) packages, vetting, an adopter's auditor | OFF-27, OFF-28 | INV-46, INV-60 |

## Out of Scope

- An on-ledger pause: decided 2026-11-19 that pausing is a backend function only (OFF-23); no template carries a `paused` field.
- An auditor implementation: the venue provides the means for one (INV-60, OFF-28) and assumes an adopter builds its own observability; nothing here specifies, tests or operates an auditor.
- Cross-synchronizer reassignment: the design assumes one synchronizer.
- Registry-internal behaviour (freeze, seizure, supply inflation by a registry admin, what a registry's settlement nodes reveal): delegated to the listing policy (OFF-20).
- LP-token transferability on ledger: an adopter decision (OFF-36), not a venue contract restriction.
- Traffic cost figures and app rewards accounting: operational (OFF-26).
- Protocol-fee switch, TWAP oracle, alternative curves, uniform clearing price per batch: extension points or product changes outside this app.
- Design-review items not applied by the dev's choice (2026-11-19): reason-code sensitivity wording (M-01), `dvv` party governance and registry-package vetting statements (L-07), related-party disclosure and post-batch price publication (M-05), a consortium-member pause and a delegation expiry (M-04; the on-ledger pause is now rejected by decision), a bad-operator incident playbook (M-04 comment). Settled in r4 instead: settlement ids are per request (L-05 comment, INV-56) and keeping dust pools off the venue is part of `dvv`'s review before acceptance (L-03, OFF-37).

## Revision Log

- **r13 (2026-12-20):** the document states properties, not code: the lists of functions and error constants, the authorizer table and the result-type listing are gone, as are the extension-mode notes, the function-level coverage matrix, the dev notes and the step-back record. OFF-15 and OFF-33 are removed: nothing in the contracts or the backend implements them.
- **r12 (2026-12-20):** accuracy pass against the code; INV-62 and OFF-31 retired.
- Revisions r1 to r11 (2026-11-19 to 2026-12-16) are in the git history of this file.
