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

Decisions recorded: `dvv` can replace the venue operator on ledger and every operator check follows the current operator (INV-47 to INV-51, Step-Back Suggestion); `poolId` uniqueness is a backend responsibility (INV-29, OFF-19); LP supply outside the pool is a trust assumption on `dvv` (INV-3, INV-33); factories move into configuration (INV-45); swap recovery needs no grant; a request that fails any of its own checks is skipped by the contract and requeued or cancelled by the backend, and only pool-level or unexpected errors fail a batch (INV-64, OFF-34, OFF-35); served reserves are verifiable by disclosure (INV-61) and quotes are signed for attribution only (INV-62). Second round of decisions (2026-11-19): `dvv`'s authority reaches settlement only through a delegation contract and no participant submits as `dvv` for venue flows (INV-2, INV-47); the operator seeds every pool, so no configured initial ratio exists (INV-24, INV-34, OFF-37); the operator attaches each swap's output and the pool checks it against `minOut` and the curve instead of recomputing it (INV-52 to INV-54); settlement ids are per request (INV-56); metadata is compared by key, never as a whole (INV-22); pause is a backend function only (OFF-23); the auditor is not implemented, only made possible (INV-60, OFF-28). Third round (2026-11-19): the seed is settled inside `PoolProposal_Accept`, so no empty pool ever exists (INV-13, INV-24); pending requests are kept across a handover (INV-49); `PoolState` is observed by the current operator and replaced, together with `PoolConfig`, at handover (INV-7, INV-51); the cancel reason codes, the exclusion key, the signed-quote format and the skip result shape are defined (INV-58, INV-56, INV-62, INV-64); the OpenZeppelin registry is confirmed to keep traders' settlements separate (INV-8); the registry's own deadline behaviour is not relied on (INV-18); the proposal to fold the factory into the delegation and drop the operator from `Pool` was rejected, so `PoolFactory` stays a separate template replaced at handover and `Pool` keeps its shape (INV-9, INV-11, INV-47, INV-51; no open questions remain). Fourth round (2026-11-20): the seed is locked, never minted: acceptance raises `lpTokenSupply` by the seed's root and mints nothing, `Pool.lockedSupply` records it, withdrawals are bounded by the circulating supply above it, and `minimumLiquidity` is removed, so the seed can never leave the pool (INV-13, INV-24, INV-33, INV-34, INV-36, OFF-37). Fifth round (2026-11-20, during the dev's code pass): any party may lock a seed, the operator and `dvv` included, because acceptance is `dvv`'s own choice at a reviewed price and the seed is never redeemable (INV-16, INV-24, OFF-37); every allocation the venue cancels is pinned to one of the pool's token admins as signatory, because an interface choice runs the implementation's code with `dvv`'s authority (INV-58, INV-67). Sixth round (2026-12-20, PR #128, with swap batches): the pool computes each swap's output from the curve on the live reserves and the batch carries none, which reverses the second round's attached output (INV-52 to INV-55, OFF-34).

---

# Part A: On-chain invariants

## Authorization & Privacy Invariants

### INV-1: Venue state carries only dvv's signature

**Category:** Authorization/Privacy — **Status:** implemented (code stage, 2026-11-20)

**Statement:** `Pool`, `PoolConfig`, `PoolState`, the delegation (INV-47), `LiquidityReceipt` and `SwapReceipt` are signed by `dvv` alone and are created or replaced only inside `PoolProposal_Accept`, `PoolConfig_Update`, the delegation's issuance and revocation and the handover's replacement of `PoolFactory`, `PoolConfig` and `PoolState` (INV-47, INV-51), and the `Pool_Settle*` choices. No other party can bring a pool, a configuration or a reserve state into existence.

**Applies to:** the five templates' `signatory` clauses; `PoolProposal_Accept`; `settleBatch`.

**Enforcement mechanism:**
- Ledger model: `signatory dvv`; `venueOperator` is only an observer.
- Test: `test_venue_templates_need_dvv_signature` (the operator and a trader fail authorization creating every venue template, the grant included); existing `test_access_granted_by_operator_used_by_trader`, `test_settle_requires_delegation`.

**Violation scenario:** the operator's participant forges a `PoolState` with inflated reserves and settles withdrawals against it.

**Severity:** Critical

### INV-2: Settlement carries dvv's authority by delegation; dvv never signs a batch

**Category:** Authorization/Privacy — **Status:** implemented (code stage, 2026-11-20)

**Statement:** Every settlement and every early cancel is submitted by the current venue operator alone. `dvv`'s authority over the consequences (moving reserves, minting or burning LP, replacing `PoolState`, cancelling allocations as executor) comes from a contract `dvv` signed whose choice the operator controls: the delegation (INV-47). The authorizers of a choice are the exercised contract's signatories plus the choice's controllers, so the delegation choice carries `dvv`'s authority into the `Pool` choices it exercises without `dvv` submitting anything. No participant hosts `dvv` with submission rights for venue flows: the operator's participant hosts `dvv` with confirmation permission at most, as one node of the consortium, and every batch is confirmed by `dvv`'s confirmation threshold across its hosts. `dvv` submits only consortium-approved configuration transactions, externally signed (OFF-21). Neither party alone can bring about a settlement: the operator has no authority without an active delegation, and `dvv` never exercises the settle path itself.

**Applies to:** the delegation contract and its choices; the `Pool` settle and cancel choices (reached only through the delegation); `dvv`'s `PartyToParticipant` mapping (OFF-24).

**Enforcement mechanism:**
- Ledger model: `signatory dvv` on the delegation and on `Pool`; `controller venueOperator` on the delegation choices. The inner `Pool` choices name the operator as a choice-argument controller beside `dvv` (`controller dvv, venueOperator` with `venueOperator` supplied by the delegation from its own field), so the inner body is reachable only where `dvv`'s authority is present.
- Topology: `dvv` has no submission permission on the operator's participant; verified at deployment (OFF-24).
- Test: the operator alone (`submit venueOperator`) settles a batch through the delegation; `dvv` alone cannot exercise a delegation choice; a party that is not the current operator cannot; after revocation (INV-47) the old operator's submission fails; a direct exercise of a `Pool` settle choice without the delegation fails. `test_settle_requires_delegation`, `test_revoke_stops_settlement_until_new_delegation`.

**Violation scenario:** the operator's participant holds submission rights for `dvv`, so the backend can submit any command as `dvv` (registry commands against the pool account, LP mints) and the other hosts confirm it as a valid transaction; or the settle choices keep `dvv` as a submitting co-controller, so every batch needs a multi-party submission that only a node hosting both can make, which is the same topology.

**Severity:** Critical

### INV-3: dvv's registry powers are exercised only inside Pool choices

**Category:** Authorization/Privacy — **Status:** implemented on ledger; **trust assumption** for direct registry use

**Statement:** The pool account (`owner = Some dvv`), the LP mint account and the LP burn account are allocated only inside `Pool_Settle*` with `actors = [dvv]`. Outside the pool, `dvv` never submits registry commands against the pool account or the LP instrument. The dev confirmed the second half as a trust assumption: `dvv` is multi-hosted, so direct registry use would need the consortium to collude. Whoever holds `dvv`'s external signing keys is not bound by the pool choices; the control is the confirmation threshold across the consortium's nodes, so "partial settlement across registries is structurally impossible" holds only under that assumption (review L-07).

**Applies to:** `settleAsset` (pool side), `settleMint`, `settleBurn`, `validateToken`; `dvv` hosting and key custody policy (OFF-24).

**Enforcement mechanism:**
- Ledger model: the pool, mint and burn allocations run under the settle choice's authorizer set; `Pool.ensure` pins `lpToken.instrument.admin == dvv` and `account.owner == Some dvv`.
- Consumer obligation: the LP registry's admin choices (`TokenRules_OfferMint`) remain reachable by `dvv`; the test suite uses that path only as a fixture.
- Test: the tests stage documents that the fixture mint path is not available in production topology; an adopter's auditor, if one is appointed, may monitor LP holdings against `lpTokenSupply` (OFF-28).

**Violation scenario:** the consortium mints LP outside the pool and redeems it against honest providers' reserves, or moves reserves out of the pool account (caught at the next batch by INV-21, but the value is gone).

**Severity:** Critical

### INV-4: Only the current operator grants access and only the named trader uses it

**Category:** Authorization/Privacy — **Status:** implemented (code stage, 2026-11-20)

**Statement:** `PoolAccess` is signed by `dvv` and created through `VenueDelegation`, and its request choices are exercisable only by the `trader` it names. `readAs` does not confer the right to exercise. A grant whose signatory is not the pool's `dvv` is unusable (INV-15, INV-50).

**Applies to:** `PoolAccess` signatory and `controller trader` on the three request choices.

**Enforcement mechanism:**
- Ledger model: signatory and controller clauses.
- Test: existing `test_access_granted_by_operator_used_by_trader`.

**Violation scenario:** a trader mints their own grant and bypasses KYC, or the operator locks a trader's holdings on their behalf.

**Severity:** Critical

### INV-5: Every nested action is covered by its choice's authorizer set

**Category:** Authorization/Privacy — **Status:** implemented (code stage, 2026-11-20)

**Statement:** For each choice, template signatories ∪ controllers cover every `create`, `fetch` and nested `exercise` in its body. The walk is the invariant; an action outside its row fails at interpretation time.

| Choice (authorizers) | Action in body | Covering party |
|---|---|---|
| `PoolFactory_ProposePool` ({dvv, op}) | `fetch` the seed allocations (dvv executor-observer); `create PoolProposal` (sig op) | dvv, op |
| `PoolProposal_Accept` ({op, dvv}) | `fetch factoryCid` (the factory current at acceptance); `*_PublicFetch` with `actors=[dvv]`; `fetch` and settle the seed allocations with `actors=[dvv]` (`SettleBatch` per registry); `create Pool`, `PoolConfig`, `PoolState` (funded), `LiquidityReceipt` | dvv |
| `PoolProposal_Reject` ({op, dvv}) | none: the proposal is archived and no seed allocation is read or exercised (INV-24, INV-67) | dvv |
| `PoolAccess_Request*` ({dvv, trader}) | `fetch configCid` (sig dvv); `fetch poolCid` (sig dvv); `AllocationFactory_Allocate` with `actors=[trader]` | dvv, trader |
| `VenueDelegation_GrantPoolAccess` / `VenueDelegation_RevokePoolAccess` ({dvv, op}) | fetch the configuration; fetch the pool and create the grant, or fetch and archive the grant (sig dvv) | dvv, op |
| delegation choices (target, INV-2) ({dvv, op}) | `exercise poolCid Pool_Settle*` / cancel with `venueOperator = this.vo` | dvv, op |
| `Pool_Settle*` ({dvv} ∪ {op} from the delegation, INV-2) | `fetch configCid`, `fetch stateCid`; `fetch accessCid` (sig dvv); `fetch` pool holdings; `fetch` trader allocations (dvv executor-observer); pool/mint/burn `Allocate` with `actors=[dvv]`; `SettleBatch` with `actors=[dvv]`; `create` receipts; `archive`/`create PoolState` | dvv, op |
| `PoolConfig_GetPool` ({dvv, op}) | `fetch poolCid` | dvv |
| `PoolConfig_Update` ({dvv}) | `create PoolConfig` | dvv |
| cancel choice (target, INV-58) ({dvv, op}) | `Allocation_Cancel` with `actors=[dvv]` | dvv |
| handover: delegation revoke and issue, `PoolFactory`, `PoolConfig` and `PoolState` replacement (target, INV-47, INV-51) ({dvv}) | archive and `create` the successors | dvv |

**Applies to:** all public choices.

**Enforcement mechanism:**
- Ledger model: the table. A `PoolAccess` whose stakeholders exclude both settling parties cannot even be fetched inside `Pool_Settle*`, which is what makes INV-10 hold.
- Test: every happy-path script; existing `test_grant_must_match_request` (foreign DVV → `AuthorizationError`).

**Violation scenario:** a refactor moves `create LiquidityReceipt` into a trader-controlled choice; it compiles and every settlement aborts.

**Severity:** High

### INV-6: A trader's funds move only through allocations the trader signed, in full

**Category:** Authorization/Privacy — **Status:** implemented (code stage, 2026-11-20)

**Statement:** The pool never archives, transfers or allocates a trader holding. Funds are locked only by `AllocationFactory_Allocate` with `actors = [trader]` inside a `PoolAccess` choice the trader controls; locked funds move only in a settlement of that allocation, or back to the trader by cancel (INV-58) or deadline withdrawal (INV-32). Settlement takes either the computed amount within the signed budget (deposits) or the full locked amount (withdrawals and swaps), and every trader allocation settles with no next-iteration funding, so nothing remains locked and no proceeds are held back: `AllocationResult_Settled None` is asserted for the trader's allocation (review L-01).

**Applies to:** `requestDeposit`, `requestWithdrawal`, the swap request, `allocate`, `settlePair`.

**Enforcement mechanism:**
- Ledger model: `accountParties admin (basicAccount trader) == [trader]`; the registry requires the holding owner's authority.
- Runtime check: `eTraderAllocationIncomplete`; `settlePair` passes `nextIterationFunding = None` for both allocations.
- Test: existing `test_liquidity_lifecycle_mints_refunds_burns`, `test_expired_requests_skip_and_recover`; `test_access_granted_by_operator_used_by_trader` (the operator or a stranger reading the trader's contracts cannot use its grant). A settlement that leaves a successor allocation is not expressible with the OpenZeppelin registry, which creates none when `nextIterationFunding` is `None`; the pool's `Settled None` assertion covers it (tests stage, 2026-11-23).

**Violation scenario:** the operator spends a trader's holding into the pool without the trader's signature, or settles a swap partially and leaves the remainder or the proceeds locked until the deadline.

**Severity:** Critical

### INV-7: Traders have no on-ledger view of reserves, and reserves are not secret

**Category:** Authorization/Privacy — **Status:** implemented (code stage, 2026-11-20)

**Statement:** `PoolState`'s only observer is the current venue operator, so the backend quotes and runs its pre-flight from its own projection without hosting `dvv` (decision 2026-11-19; the observer is replaced at handover, INV-51). No trader is an observer and no trader-controlled choice fetches it, so no venue contract or choice exposes reserves to a trader; a trader's request divulges only `Pool` and `PoolConfig` (instruments, account, fee). That is the whole guarantee. Reserves are not secret: the operator's API serves the current reserves to screened traders with every quote (OFF-4), a trader can request the current state as a disclosed contract and verify it (INV-61), and for an instrument whose registry publishes its own stakeholder data, reserves and legs may be readable by third parties, which is a property of that registry stated per instrument by the listing policy (OFF-20). There is no way for a trader to observe `PoolConfig` from their ACS: observers are template fields, so "direct" observation would mean an observer list on `PoolConfig` or copying the values into every `PoolAccess`; both broadcast every fee change to every trader and are rejected. Disclosure stays the model (OFF-5).

**Applies to:** `PoolState` observer set; `loadPool`.

**Enforcement mechanism:**
- Privacy scope: `PoolState` stakeholders = {dvv, current operator}; `PoolAccess_Request*` informees = {dvv, trader}.
- Test: after a batch, `query @PoolState trader` and `queryContractId trader stateCid` return nothing; `query @PoolState venueOperator` returns the current state; after a handover the old operator sees no new state.

**Violation scenario:** reserves move into `Pool` or `PoolState` gains traders as observers and every reserve update is broadcast on ledger.

**Severity:** High

### INV-8: The venue adds no cross-trader leak; the operator witnesses every batch

**Category:** Authorization/Privacy — **Status:** implemented (code stage, 2026-11-20)

**Statement:** The venue adds no logic that reveals one trader's requests, legs, receipts or holdings to another trader: receipts have one trader observer, allocations are per trader, batch roots have no choice observers, and request choices fetch nothing that belongs to another trader. In `Pool_Settle*` the root informees are {dvv, venueOperator}, so the operator witnesses every allocation, leg and holding in the batch. What a registry reveals inside its own settlement nodes (who signs its holdings and allocations, who observes its settlements, whether it publishes) is that registry's property and outside the venue's control (review M-01); the listing policy records it per instrument (OFF-20).

**Applies to:** `settleRequests`, `settlePair`, `LiquidityReceipt`, `SwapReceipt`.

**Enforcement mechanism:**
- Privacy scope: receipt observers = {venueOperator, trader}; per-trader allocations; no choice observers on batch roots.
- Test: existing `test_receipts_record_each_settlement`; `test_liquidity_lifecycle_mints_refunds_burns` (after a two-provider batch each provider sees holdings of its own account only, documenting the OpenZeppelin registry's behaviour); `test_audit_reconstructs_batch_from_receipts`.

**Violation scenario:** a venue change adds a choice observer on the batch or copies another trader's amounts into a receipt.

**Severity:** High

### INV-9: The operator reads a pool only through a configuration that matches it

**Category:** Authorization/Privacy — **Status:** implemented (code stage, 2026-11-20)

**Statement:** `PoolConfig_GetPool` returns the pool only when the pool's `dvv` equals the configuration's and the configuration names that pool. The pool's operator is not compared: `Pool` is never recreated (INV-51) while the operator can change, so the current operator is checked against the configuration (INV-48), and `Pool`'s operator field, kept by decision (2026-11-19), records the founding operator and carries no authority.

**Applies to:** `PoolConfig_GetPool`, `loadConfig`.

**Enforcement mechanism:**
- Runtime check: `eConfigurationAuthorityMismatch`.
- Test: existing `test_get_pool_operator_only`, `test_get_pool_rejects_wrong_dvv`.

**Violation scenario:** a configuration created for another venue's pool routes requests.

**Severity:** Medium

### INV-10: Disclosure never grants authority or substitutes a counterpart

**Category:** Authorization/Privacy — **Status:** implemented (code stage, 2026-11-20)

**Statement:** Any venue contract or allocation may be disclosed to anyone; using one that belongs to another pool, operator, trader or settlement is rejected by a matching check (the request is skipped, INV-64, or the batch fails) or by authorization. Secrecy is never an access control.

**Applies to:** `loadPool`, `checkAccess`, `loadConfigAndState`, `checkAllocation`.

**Enforcement mechanism:**
- Runtime check: `eConfigurationPoolMismatch`, `eAccessRequestMismatch`, `eStatePoolMismatch`, `eStateAuthorityMismatch`; at settlement the skips `AccessMismatch` and `AllocationMismatch` (INV-64).
- Test: existing `test_access_requires_matching_configuration`, `test_grant_must_match_request`, `test_stale_or_foreign_state_rejected`.

**Violation scenario:** the operator disclosed another pool's richer `PoolState` and settles a withdrawal against it.

**Severity:** Critical

### INV-47: The current operator has one dvv-signed source of truth, changed only by dvv

**Category:** Authorization/Privacy — **Status:** implemented (code stage, 2026-11-20)

**Statement:** For the venue, exactly one `dvv`-signed delegation contract names the current venue operator (decided 2026-11-19: the delegation of docs/dex.md § 4.2, option B of the Step-Back Suggestion). It changes only through a consuming `dvv` choice that revokes it, followed by a new delegation; the operator cannot transfer, extend or renounce its own role, and no other party can name an operator. The emergency brake of the design is revocation without a successor, or with a successor the consortium controls. That at most one delegation is active at a time is an obligation of `dvv`'s tooling (OFF-21): the ledger has no index to enforce it, as for INV-29. Decided shape (2026-11-19; the proposal to fold the factory into the delegation and drop the operator from `Pool` was rejected): `PoolFactory` stays a separate `dvv`-signed template naming the operator and is replaced at handover; `PoolConfig` and `PoolState` name the current operator as observer and are replaced by `dvv` at handover with identical successors (INV-51); `Pool` keeps its field and observer and is never recreated.

**Applies to:** the delegation contract (settle, cancel, revoke); `PoolFactory`; the observer fields of `PoolConfig` and `PoolState`.

**Enforcement mechanism:**
- Ledger model: `signatory dvv`, `controller dvv` on the replacement choice; consuming, so there is one current value.
- Test: operator attempts the revocation → authorization failure; `dvv` revokes and issues a successor; the old delegation is archived and its cid fails at fetch.

**Violation scenario:** an operator whose keys leaked installs a successor it controls.

**Severity:** Critical

### INV-48: Every operator-gated action follows the current operator

**Category:** Authorization/Privacy — **Status:** implemented (code stage, 2026-11-20)

**Statement:** Settlement, cancel, proposal, grant issuance and revocation and configuration reads check the operator recorded by INV-47 at the moment of exercise. At the instant the operator changes, the previous operator can do nothing on the venue and the new one can do everything, without recreating `Pool`, `PoolState` or the LP instrument.

**Applies to:** the delegation's settle, cancel, grant and revoke choices, `PoolFactory_ProposePool` on the factory current after the handover, `PoolConfig_GetPool`; the observer of `PoolConfig` and `PoolState` (INV-51).

**Enforcement mechanism:**
- Ledger model: the operator is the delegation's field, passed into the inner `Pool` choices as the choice-argument controller (INV-2).
- Runtime check: the previous operator's delegation is archived, so its cid fails at fetch.
- Test: `test_handover_moves_listed_pools_and_keeps_grants` (replace the operator; the old one fails settle, propose and cancel; the new one succeeds on the same `Pool`); `test_adopt_recovers_pool_omitted_from_handover`, `test_pending_proposal_rejected_after_handover`.

**Violation scenario:** a replaced operator keeps settling batches because `Pool` still names it.

**Severity:** Critical

### INV-49: Pending requests are operator-independent

**Category:** Authorization/Privacy — **Status:** implemented (code stage, 2026-11-20)

**Statement:** Allocations bind the executor `dvv`, the pool cid and the encoded terms, never the operator. A request created before a handover is settleable after it by the new operator, provided its trader holds a grant (INV-50); otherwise it is cancelled with reason `access` (INV-58) or expires (INV-32). The venue keeps pending requests across a handover (decision 2026-11-19): intake pauses, the new operator settles the queues in their original order. Reserves and LP supply are unaffected by the handover itself.

**Applies to:** `poolSettlement` (`executors = [dvv]`, `cid = poolCid`), `checkAllocation`.

**Enforcement mechanism:**
- Type system: `SettlementInfo` carries no operator.
- Test: request, replace the operator, settle; and request, replace, revoke the grant, settlement fails on the grant check.

**Violation scenario:** a handover strands every locked request until its deadline.

**Severity:** High

### INV-50: Grants are per `dvv`

**Category:** Authorization/Privacy — **Status:** implemented (code stage, 2026-11-20)

**Statement:** An active grant issued by a former operator keeps its cid and is usable for requests and for settlement, because every check compares the grant's `dvv` with the configuration's. The new operator can revoke it through its delegation; KYC evidence does not transfer on ledger. Receipts record the operator that settled.

**Applies to:** `PoolAccess`, `loadPool`, `checkAccess`, `LiquidityReceipt.venueOperator`.

**Enforcement mechanism:**
- Runtime check: `eAccessRequestMismatch`.
- Test: existing `test_grant_must_match_request` (foreign DVV, operator-signed grant); `test_handover_moves_listed_pools_and_keeps_grants` (a grant keeps its cid across a handover and the successor revokes it; replaces the `accessSurvivesHandover` script of 494d928).

**Violation scenario:** a trader off-boarded by the new operator keeps trading on the old operator's grant.

**Severity:** Critical

### INV-51: Handover is atomic and value-neutral

**Category:** Authorization/Privacy — **Status:** implemented (code stage, 2026-11-20)

**Statement:** Replacing the operator is one `dvv` transaction (or one per pool for a large venue): revoke the delegation, create its successor, replace the `PoolFactory`, and replace each pool's `PoolConfig` and `PoolState` with identical successors naming the new operator as observer: same fee, same factories, same reserves, same holding cids, same supply. It moves no holding, changes no LP supply and exercises no registry choice; pending allocations bind the pool cid, which is unchanged, and are kept (INV-49). Receipts created before the handover keep the old operator as observer; nothing is re-signed.

**Applies to:** the revocation and issuance of the delegation; `PoolState`.

**Enforcement mechanism:**
- Ledger model: the handover transaction archives and recreates only the delegation, `PoolFactory`, `PoolConfig` and `PoolState`.
- Test: `test_handover_moves_listed_pools_and_keeps_grants` (reserves, supply and holding cids identical before and after; the successor state is observed by the new operator and not by the old; backing validates on the next batch; a batch citing the pre-handover state or configuration fails at fetch, INV-44).

**Violation scenario:** a handover that recreates `Pool` changes the pool cid and invalidates every pending allocation's `SettlementInfo`.

**Severity:** High

### INV-65: No pool is stranded by a handover

**Category:** Authorization/Privacy — **Status:** implemented (code stage, 2026-11-20)

**Statement:** The handover moves the pools it lists; a pool left out keeps a configuration and state naming a former operator and can be settled by nobody, because the new delegation's operator does not match them and the old delegation is archived. `dvv` alone repairs this with `VenueDelegation_AdoptPools`, a nonconsuming choice on the current delegation that replaces a listed pool's configuration and state with identical successors naming the delegation's operator, requiring only that both belong to `dvv` and to each other and that the operator they name changes. The handover uses the same replacement, so it no longer requires the listed pools to name the outgoing operator. Traders lose nothing while a pool is stranded: their allocations expire and are withdrawn (INV-32).

**Applies to:** `VenueDelegation_Handover`, `VenueDelegation_AdoptPools`, `adoptPool`.

**Enforcement mechanism:**
- Ledger model: `controller dvv`; `archive` and `create` of the two contracts.
- Runtime check: `eConfigurationAuthorityMismatch`, `eStatePoolMismatch`, `eStateAuthorityMismatch`, `ePoolAlreadyAdopted`.
- Test: `test_adopt_recovers_pool_omitted_from_handover`: a pool omitted from a handover cannot be settled by the new operator, is adopted by `dvv`, then settles; the operator cannot adopt; adopting twice fails.

**Violation scenario:** an incomplete handover list leaves a pool without any operator able to settle it until the consortium repairs the contracts by hand.

**Severity:** High

### INV-61: Served reserves are verifiable by the trader

**Category:** Authorization/Privacy — **Status:** implemented (code stage, 2026-11-20)

**Statement:** A trader can check that the reserves the operator served are a `dvv`-signed ledger state and not a number the operator made up. The backend serves, with every quote, the current `PoolState` as an explicitly disclosed contract beside the reserve figures (OFF-30). The trader's participant authenticates the disclosed payload against its contract id, which is a commitment to the contract's contents, so a tampered payload is rejected and a genuine one proves that a `PoolState` with those reserves existed under `dvv`'s signature. Disclosure proves authenticity, not freshness: a later batch may have replaced that state. Freshness is covered on ledger by the signed bounds enforced at settlement (INV-38, INV-39, INV-55) and, after the fact, by the receipt naming the `PoolState` the batch consumed, which the trader compares with the state they were served.

**Applies to:** `PoolState` disclosure; `LiquidityReceipt` and `SwapReceipt` (target field `stateCid : Optional (ContractId PoolState)`, the state consumed by the batch).

**Enforcement mechanism:**
- Ledger model: contract ids commit to payloads; a participant validates disclosed contracts before using them, and a trader can also cite the disclosed state in a command of their own, which fails if the state is no longer active.
- Runtime check (target): `settleRequests` writes the consumed state cid into every receipt it creates.
- Test: disclose a `PoolState`, alter a reserve figure in the disclosed payload, submit a command citing it → rejected; settle a batch and assert each receipt's `stateCid` equals the state the batch cited.

**Violation scenario:** the operator serves inflated reserves so the trader signs a loose `minOut`; without a verifiable state the trader has no way to notice before signing, and without the receipt field no way to prove it afterwards.

**Severity:** High

### INV-62: Signed quotes travel with the request, for attribution only

**Category:** Authorization/Privacy — **Status:** target (review M-02); carried on ledger, enforced off ledger

**Statement:** The backend signs every quote it serves (pool cid, state cid, reserves, fee, time) with the venue's published quote-signing key, and the wallet places the quote's hash in the request's allocation metadata under a documented key, so the quote the trader acted on is bound to the request the trader signed. The pool does not check the hash and does not compare metadata beyond the minimum keys (INV-22): the hash is carried, not enforced, and an allocation with or without it settles the same way. The backend retains the signed quotes (OFF-31). An auditor, if the adopter appoints one (OFF-28), can compare a quote's reserves with the `PoolState` the quote cites and with the state the batch consumed; the two legitimately differ when other batches settled between quote and settlement, so the comparison is a judgement under the auditor's own policy, not an equality check. That the auditor applies a sensible policy is a trust assumption on the auditor, not a venue control.

**Applies to:** the key `dex.reference.openzeppelin.com/quote-hash` (decided 2026-11-19). Its value is the lowercase hex SHA-256 of the canonical quote: a JSON object with fixed field order `version`, `poolCid`, `stateCid`, `baseReserve`, `quoteReserve`, `feeBps`, `kind` (swap, deposit or withdrawal), `direction` (swaps only), the trader's input or budgets, `quotedOut`, `quotedAt` (ISO 8601, UTC) and `signer`. The quote is signed off ledger with the venue's published quote-signing key (Ed25519), which clients pin; no ledger party key is involved. The backend retains quote, signature and hash for at least one year, configurable upward to the adopter's regulatory period, and serves the signed quote to the trader with the quote (OFF-31); OFF-28.

**Enforcement mechanism:**
- Consumer obligation: the wallet writes the key; the backend signs and retains quotes.
- Runtime check: none; INV-22 ignores the key.
- Test: `test_settlement_reads_metadata_by_key` (a receipt allocation carrying an unrelated extra key settles unchanged); a retained signed quote matching the hash in a settled allocation is the backend's check (OFF-31).

**Violation scenario:** the operator quotes stale reserves to widen the room under the trader's `minOut`; the retained signed quote is the evidence an auditor would use; nothing on ledger blocks it, and the trader's protection at settlement is `minOut` (INV-55).

**Severity:** Low (attribution only; the trader's protection is INV-55)

### INV-63: LP exit depends on operator liveness, bounded by operator replacement

**Category:** Authorization/Privacy — **Status:** trust assumption with on-ledger remedy (INV-47, INV-65, implemented)

**Statement:** Removal runs only through the current operator, so LP reserves are custodial with respect to liveness, not value: no party can take them, but an absent or refusing operator blocks withdrawals (review L-07, M-04). The bound on that dependency is `dvv`'s ability to replace the operator (INV-47): until the replacement commits, removals wait, and after it the pending withdrawal requests settle under the new operator if their traders' grants are active (INV-49, INV-50). An unrecoverable `dvv` strands LP reserves; that is the accepted residual risk of the design.

**Applies to:** `Pool_SettleWithdrawals`, the delegation's revocation and issuance, OFF-22.

**Enforcement mechanism:**
- Consumer obligation: the consortium acts within its stated SLA (OFF-22).
- Test: replace the operator with a pending withdrawal; it settles under the new operator.

**Violation scenario:** an operator stops settling withdrawals; providers cannot exit until the consortium replaces it.

**Severity:** High

## Runtime Invariants

### INV-11: Pool structure

**Category:** Runtime — **Status:** implemented (code stage, 2026-11-20)

**Statement:** A `Pool` always has two distinct traded instruments, an LP instrument distinct from both with `admin == dvv` and ten decimals, and a reserve account owned by `dvv` with no provider. `Pool` keeps its operator field and observer as today (dev decision 2026-11-19); after a handover the field records the founding operator and carries no authority, since `Pool` is never recreated (INV-51) and the current operator is read from the delegation (INV-47). The pool account never holds LP: mint legs go to the trader and burn legs to the registry's burn account.

**Applies to:** `Pool.ensure`, `settleMint`, `settleBurn`.

**Enforcement mechanism:**
- Runtime check: `ensure` (creation time; retroactive under SCU); the LP legs name `basicAccount trader`, `mintAccount`, `burnAccount` only.
- Test: `test_template_shapes_are_enforced` (`submitMustFail` creating a `Pool` with each clause violated); `test_acceptance_seeds_and_locks_pool`.

**Violation scenario:** a 6-decimal LP instrument misquantizes the locked supply and every share computation.

**Severity:** High

### INV-12: Configuration validity

**Category:** Runtime — **Status:** implemented (code stage, 2026-11-20)

**Statement:** `PoolConfig` always has `dvv /= venueOperator` and a whole-basis-point fee in [0, 10000). `PoolConfig_Update` re-validates the fee and preserves every fixed field. There is no configured initial ratio: the operator's seed deposit sets the first price from its own amounts (INV-24, INV-34, OFF-37), so the `initialRatio` field, its `ensure` clause and `eInvalidInitialRatio` are removed.

**Applies to:** `PoolConfig.ensure`, `PoolConfig_Update`, `validFee`.

**Enforcement mechanism:**
- Runtime check: `ensure`; `eInvalidFee`.
- Test: existing `test_fee_update_dvv_only`, `test_fee_update_rejects_invalid_fees`.

**Violation scenario:** a fractional or ≥100% fee breaks the swap arithmetic (INV-53).

**Severity:** High

### INV-13: Reserve-state shape

**Category:** Runtime — **Status:** implemented (code stage, 2026-11-20)

**Statement:** `PoolState` is always funded: both reserves strictly positive, supply strictly positive and at or above the pool's locked supply (INV-34), both holdings present. No empty or partially funded state exists, because the pool is born funded by the seed settled inside acceptance (INV-24) and every later state is a batch successor.

**Applies to:** `PoolState.ensure`; `PoolProposal_Accept`; the settlers' successor construction.

**Enforcement mechanism:**
- Runtime check: `ensure` (`lpTokenSupply > 0`, holdings non-optional); acceptance creates the first state from the seed's holdings with `lpTokenSupply = lockedSupply`; the withdrawal bound keeps the supply at or above `Pool.lockedSupply`; settlers only produce funded successors (INV-36, INV-54 keep reserves positive).
- Test: `test_template_shapes_are_enforced` (`submitMustFail` creating a `PoolState` with zero or negative reserves or zero supply; a missing holding is excluded by the type since r7); existing `test_acceptance_seeds_and_locks_pool`.

**Violation scenario:** an empty state accepts a deposit batch priced off nothing, or a state with a reserve and no holding makes every batch fail backing.

**Severity:** High

### INV-14: Proposal validity and factory binding

**Category:** Runtime — **Status:** implemented (code stage, 2026-11-20)

**Statement:** A proposal carries valid settings (non-empty `poolId`, distinct instruments, valid fee, precisions in [0, 10]) and the factory's `dvv`; acceptance requires the factory active with the same operator and `dvv`, and allocation and settlement factories whose admin equals the instrument admin for base, quote and LP. Acceptance also settles the seed the proposal carries (INV-24): it checks the two seed allocations against the proposal's seed terms (seed provider, both amounts, the settlement id encoding the pool id and the terms with the factory as `cid`, executor `dvv`, deadline) and the root bound, and fails on any mismatch; a proposal without a valid seed cannot become a pool.

**Applies to:** `PoolFactory_ProposePool`, `PoolProposal.ensure`, `PoolProposal_Accept`, `validateToken`.

**Enforcement mechanism:**
- Runtime check: `eFactoryAuthorityMismatch`, `eInvalidPoolSettings`, `eFactoryOperatorMismatch`, `eInvalidPrecision`, `eAllocationFactoryAdminMismatch`, `eSettlementFactoryAdminMismatch` (`eInvalidInitialRatio` goes with the field); the seed checks: `eTraderAuthorityConflict`, `eInvalidSeedAmounts`, `eInvalidAmountPrecision`, `eDuplicateAllocation`, `eSeedTooSmall`, the deadline, `eAllocationSettlementMismatch`, `eAllocationTermsMismatch`, `eAllocationAlreadyIterated`; `PoolFactory_ProposePool` runs the same checks, so a malformed seed fails before review.
- Test: existing `test_proposal_checks_settings_and_seed`, `test_acceptance_checks_factory_tokens_deadline`; `test_acceptance_checks_factory_tokens_deadline` also proves that acceptance of a hand-written proposal with an altered seed amount or a substituted provider fails on the allocation checks.

**Violation scenario:** a pool is created with a quote settlement factory from a different registry.

**Severity:** High

### INV-15: Every request and every settlement is bound to an active, matching grant

**Category:** Runtime — **Status:** implemented (code stage, 2026-11-20)

**Statement:** At request time the grant's pool equals the configuration's and the grant's `dvv` equals the configuration's. At settlement each batch item names the grant it was made under; that grant must be active and name this pool, its `dvv` and the request's trader. Archiving a grant blocks new requests and the settlement of pending ones. This applies to swaps, deposits and withdrawals alike. At settlement an active grant that does not match skips the request (INV-64); an archived grant aborts the batch at fetch, which the pre-flight prevents (OFF-34) and the resubmit rule repairs (OFF-35).

**Applies to:** `loadPool`, `checkAccess`, `LiquidityBatchRequest.accessCid` (and the swap batch item, target).

**Enforcement mechanism:**
- Runtime check: `eConfigurationPoolMismatch`, `eAccessRequestMismatch` at request; `accessMatches` → skip `AccessMismatch` at settlement; `ContractNotFound` on an archived grant.
- Test: existing `test_revoked_grant_blocks_settlement`, `test_grant_must_match_request`, `test_access_requires_matching_configuration`, `test_access_revoked_blocks_pool_only`.

**Violation scenario:** a trader whose KYC was revoked still has a deposit settle.

**Severity:** Critical

### INV-16: The trader is never dvv or the operator

**Category:** Runtime — **Status:** implemented (code stage, 2026-11-20)

**Statement:** A request or settlement whose trader is `dvv` or the current operator is rejected, at request and at settlement. The seed provider named in the proposal (INV-24, OFF-37) is not subject to this rule (dev decision 2026-11-20, r10): any party may lock a seed, the operator and `dvv` included, because the seed is settled once by `dvv`'s own acceptance at a price the consortium reviewed, never by a batch the operator submits, and it is never redeemable (INV-34), so the violation scenario below cannot arise from it.

**Applies to:** `requireTraderDistinct`, `traderDistinct`.

**Enforcement mechanism:**
- Runtime check: `eTraderAuthorityConflict` at request; skip `TraderNotDistinct` at settlement.
- Test: existing `test_deposit_terms_rejected_at_request`; `test_seed_locked_by_any_party` (an operator-locked seed is accepted and a `dvv`-locked one proposed and returned).

**Violation scenario:** the operator trades against the pool with the venue's authority on both sides of a leg.

**Severity:** High

### INV-17: Signed terms are well formed, at request and at settlement

**Category:** Runtime — **Status:** implemented (code stage, 2026-11-20)

**Statement:** Deposit terms: non-empty id, positive maxima, `minLpOut ≥ 0`, `minRatio > 0`, `maxRatio ≥ minRatio`, all quantized. Withdrawal terms: non-empty id, `lpAmount > 0`, minima ≥ 0 and quantized. Swap terms: non-empty id, a direction, `amountIn > 0` quantized to the input token, `minOut ≥ 0` quantized to the output token. Each validation runs in the request choice and again in the settler; at settlement a failing term skips the request (INV-64).

**Applies to:** `validateDepositTerms`, `validateWithdrawalTerms`, `quantized`; the swap equivalent.

**Enforcement mechanism:**
- Runtime check: the `eInvalid*` constants and `eInvalidAmountPrecision`.
- Test: existing `test_deposit_terms_rejected_at_request`, `test_withdrawal_terms_rejected_at_request`.

**Violation scenario:** an over-precise maximum makes the registry round and the recomputed spec no longer matches (INV-22).

**Severity:** High

### INV-18: Deadline semantics

**Category:** Runtime — **Status:** implemented (code stage, 2026-11-20)

**Statement:** A request is created and settled only while ledger time is strictly before `settlementDeadline`; a request whose deadline has passed at settlement is skipped (INV-64); the trader's `Allocation_Withdraw` succeeds only at or after it; the venue's cancel (INV-58) is allowed at any time before settlement. The pool owns the boundary and excludes the instant; the registry includes it. Ledger time is accurate only to the synchronizer's skew tolerance, so deadlines are minutes, not seconds (OFF-8). The pool does not rely on the registry asserting the allocation deadline at settlement; whether a registry does is registry-specific, chosen by the adopter, and not part of the venue's guarantees (dev, 2026-11-19).

**Applies to:** `validateDepositTerms`, `validateWithdrawalTerms`, swap term validation; allocation specs.

**Enforcement mechanism:**
- Runtime check: `assertWithinDeadline` at request; `expiredSkip` on `isLedgerTimeLT` at settlement (skip `Expired`); registry deadline on withdraw.
- Test: existing `test_expired_requests_skip_and_recover`, which also asserts that the deadline instant itself is expired. Candidate for `/canton-daml-props` and `/canton-daml-verify` (temporal).

**Violation scenario:** a request settles after the trader has withdrawn (double spend of the budget), or can neither settle nor be withdrawn at the boundary instant.

**Severity:** High

### INV-19: Configuration and state belong to the pool being settled, and the pool is addressed by contract id

**Category:** Runtime — **Status:** implemented (code stage, 2026-11-20)

**Statement:** The configuration cited by a batch names this pool and shares its `dvv`; the state cited names this pool and `dvv`. A stale cid fails at fetch. Every choice addresses the pool, its configuration and its state by contract id; no choice resolves a pool by contract key, so the target of a batch is explicit in the transaction and auditable, and a duplicate pool cannot be selected silently (review L-02). A key, if ever added, is an off-ledger index for the backend only.

**Applies to:** `loadConfig`, `loadConfigAndState`, every choice argument of type `ContractId Pool`.

**Enforcement mechanism:**
- Runtime check: `eConfigurationPoolMismatch`, `eConfigurationAuthorityMismatch`, `eStatePoolMismatch`, `eStateAuthorityMismatch`; `ContractNotFound`.
- Type system: no `key` clause on any template; no `*ByKey` action in any choice.
- Test: existing `test_stale_or_foreign_state_rejected`.

**Violation scenario:** two pools of the same `dvv` have their states swapped, or a batch lands on an unintended duplicate pool chosen by lookup order.

**Severity:** Critical

### INV-20: Batch shape

**Category:** Runtime — **Status:** implemented (code stage, 2026-11-20)

**Statement:** A batch contains at least one and at most a configured maximum number of requests, all of one kind, and no allocation appears twice across its requests and legs. The maximum is a deployment constant, not part of the invariant; the backend reads it (OFF-11).

**Applies to:** `validateBatch`, `maxSettlementBatchSize`.

**Enforcement mechanism:**
- Runtime check: `eInvalidBatchSize`, `eDuplicateAllocation`; the batch item types separate swaps, deposits and withdrawals.
- Test: existing `test_batch_shape_validated`.

**Violation scenario:** an allocation listed twice mints LP twice against one deposit.

**Severity:** High

### INV-21: Reserves are backed by exactly one holding each, and change only through settled legs

**Category:** Runtime — **Status:** implemented (code stage, 2026-11-20)

**Statement:** At the start and end of every batch each recorded holding belongs to the pool account, carries the pool's instrument at its precision, and its amount equals the recorded reserve. After every asset move the pool holds exactly one holding per reserve. Reserves change only through settled pool legs: `settleAsset` re-allocates exactly the recorded holding cid and backing compares that cid's amount with the reserve, so a stray holding owned by `dvv` in the pool account, however it got there, is neither merged nor counted and can never move the share price (review L-03). "Pool holdings" means the two recorded cids and nothing else. No choice reconciles a stray holding into the reserves; a choice that did would itself be a donation path and is not part of the design (review L-03).

**Applies to:** `validateBacking`, `holdingAmount`, `settleAsset`.

**Enforcement mechanism:**
- Runtime check: `eReserveNotBacked`, `eHoldingAccountMismatch`, `eHoldingInstrumentMismatch`, `eInvalidAmountPrecision`, `eReserveNotConsolidated`; the pool-side `allocate` takes only `state.baseHoldingCid` / `state.quoteHoldingCid` as inputs.
- Test: existing `test_forged_state_rejected`; `test_stray_holding_never_counted` (a holding sent to the pool account outside settlement is neither merged nor counted); the `assertBacking` fixture check in every settlement script. Candidate for `/canton-daml-props`.

**Violation scenario:** a fee-charging registry leaves the holding short; or a refactor folds every pool-account holding into the reserve and a donation inflates the share price.

**Severity:** Critical

### INV-22: Settlement moves what the trader signed, checked field by field, never by whole-metadata equality

**Category:** Runtime — **Status:** implemented (code stage, 2026-11-20)

**Statement:** Each trader allocation fetched at settlement is checked against what the batch item's terms imply: settlement info (executor `dvv`, this pool's cid, id encoding every term), authorizer account, fixed legs, funding budget, deadline, committed, never iterated. Metadata is not compared as a whole. The pool reads the documented minimum keys (`minOut`, `minLpOut`, `minBaseOut`, `minQuoteOut`) and requires each to equal the term it enforces, so the bound the wallet displayed is the bound that settles (OFF-7); every other key (the quote hash of INV-62, wallet annotations) is ignored, so wallets and backends may add metadata without breaking settlement. Both allocations in each registry batch settle completely. An altered term, substituted trader or reused allocation means the request is skipped (INV-64).

**Applies to:** `checkAllocation`, `depositId`, `withdrawalId`, `poolSettlement`, `settlePair`, `allocate`.

**Enforcement mechanism:**
- Runtime check: `eAllocationSettlementMismatch`, `eAllocationTermsMismatch`, `eAllocationAlreadyIterated`, `eTraderAllocationIncomplete`, `ePoolAllocationIncomplete`, `eUnexpectedSettlementResults`, `eAllocationIncomplete`; the `AllocationSpecification` fields compared individually and `meta` looked up by key.
- Test: existing `test_settlement_checks_terms_and_authority`, `test_grant_must_match_request`; `test_settlement_reads_metadata_by_key` (an allocation with an extra metadata key settles; one whose displayed minimum differs from the signed term is skipped).

**Violation scenario:** the backend shows the trader one `minOut` in metadata and encodes a lower one in the id, or lowers `minLpOut` in the batch item to settle at a worse rate than approved.

**Severity:** Critical

### INV-23: LP delivery is exact

**Category:** Runtime — **Status:** implemented (code stage, 2026-11-20)

**Statement:** A deposit mints exactly one LP holding to the trader equal to the computed shares; a withdrawal's burn returns no holding to either side.

**Applies to:** `settleMint`, `settleBurn`.

**Enforcement mechanism:**
- Runtime check: `eLpMintDeliveryMismatch`, `eLpMintNotConsolidated`, `eLpBurnProducedHoldings`.
- Test: existing `test_liquidity_lifecycle_mints_refunds_burns`.

**Violation scenario:** the LP registry splits or rounds the mint and supply accounting drifts (INV-33).

**Severity:** High

### INV-24: The pool is born funded: the seed settles inside acceptance

**Category:** Runtime — **Status:** implemented (code stage, 2026-11-20)

**Statement:** The proposal carries the seed: the seed provider (any party, the operator or `dvv` included, INV-16 r10) and two allocations it signed before the proposal was made, with executor `dvv`, a settlement id encoding the pool id and the seed terms (both amounts, deadline), the factory as `cid`, committed: the base and quote deposits to the pool account. There is no LP allocation, because the seed is never minted (INV-34). `PoolFactory_ProposePool` and `PoolProposal_Accept` fetch them and check them against the proposal's seed terms field by field (INV-22) and the root bound (base times quote below 10^18); acceptance takes both amounts in full and creates `Pool` with `lockedSupply` equal to the root of the product, `PoolConfig`, a `PoolState` already funded with the two holdings the seed produced and `lpTokenSupply = lockedSupply`, and a `LiquidityReceipt` with outcome `LiquiditySeeded`, all in one transaction. No empty `PoolState` ever exists and no deposit batch ever meets an empty pool. `PoolProposal_Reject` and `PoolProposal_Withdraw` archive the proposal and exercise no seed allocation: a proposal needs only its writer's signature and names its own token admins, so the admin pin of INV-67 cannot vouch for its seed, and cancelling it would run the seed's code with `dvv`'s authority (finding H-02). After a rejection or a withdrawal, or if the seed's deadline passes before acceptance, the seed provider recovers by `Allocation_Withdraw` (INV-32) and the proposal lapses; the seed's deadline bounds both how long the consortium may deliberate and how long a rejected seed stays locked.

**Applies to:** `PoolFactory_ProposePool`, `PoolProposal` (seed provider, seed terms, two allocation cids), `PoolProposal_Accept`, `PoolProposal_Reject`, `settleSeed`, `initialLpSupply`, `Pool.lockedSupply`; the `eInitialLiquidityBatch` path of `settleDepositRequest` and `minimumLiquidity` disappear.

**Enforcement mechanism:**
- Runtime check: the seed checks of INV-14, `eInitialDepositTooLarge`, `eSeedTooSmall`, `PoolState.ensure` (funded only, INV-13); the settlers never see `lpTokenSupply == 0`.
- Test: acceptance with a valid seed creates a funded state with `lpTokenSupply = lockedSupply`, the two holdings and the `LiquiditySeeded` receipt, and mints no LP holding; an altered seed amount or a substituted provider fails at proposal and at acceptance; rejection returns the seed; withdrawal leaves it until the deadline; the first deposit batch after acceptance is proportional and pays no tranche.

**Violation scenario:** a trader's deposit becomes the seed at that trader's price, or an empty pool accepts a batch priced off reserves nobody set.

**Severity:** High

### INV-52: A swap request locks exactly the input; the pool computes the output and checks it against the signed minimum

**Category:** Runtime — **Status:** implemented (code stage, 2026-11-20)

**Statement:** `PoolAccess_RequestSwap` creates, under the swap's settlement id (encoding requestId, direction, `amountIn`, `minOut`, deadline), an allocation at the input registry with a fixed sender leg of exactly `amountIn` from the trader to the pool account, and a receipt-only allocation at the output registry (`nextIterationFunding = Some empty`) carrying `minOut` in its metadata under the documented key (and, for attribution only, the quote hash, INV-62). The minimum rides on the receiving allocation, as `minLpOut`, `minBaseOut` and `minQuoteOut` do, so one rule covers all three request kinds (code stage, 2026-11-20). Executor `dvv`, `cid = poolCid`, committed, same deadline. At settlement `amountIn` is read from the allocation (the amount the trader locked) and the sender leg is for that full amount. The pool computes the output amount itself, as the reference output of INV-53 on the live reserves, and the batch item carries none (decided 2026-12-20, when swaps began to settle in batches: an output computed off ledger for a later swap of a batch is wrong whenever the pool skips an earlier swap the backend expected to settle). The pool checks the output it computed: `amountOut > 0` and `amountOut ≥ minOut` (INV-55). Both allocations settle with no next-iteration funding, so a swap never fills partially and never leaves proceeds locked (review L-01). A swap whose output fails a check is skipped (INV-64).

**Applies to:** `PoolAccess_RequestSwap`, `SwapTerms`, the swap batch item, the swap settler.

**Enforcement mechanism:**
- Runtime check: `checkAllocation` against the recomputed fields (INV-22); the two output checks in the settler; `settlePair` with `nextIterationFunding = None`.
- Test: altered `minOut`, altered direction, substituted trader → skipped; a minimum one unit above the reference → skipped; an input too small to buy one unit of the output → skipped; a minimum at or below the reference → settles for exactly the reference with both allocations `Settled None`.

**Violation scenario:** the backend attaches a smaller input leg than the trader locked and parks the remainder in a successor allocation until the deadline; or the output is a number the operator supplies, and a swap settles below the curve whenever that number was computed on reserves the batch never reached.

**Severity:** Critical

### INV-58: Early return of a rejected request is dvv-authorized, atomic, value-neutral and carries one documented reason code

**Category:** Runtime — **Status:** implemented (code stage, 2026-11-20)

**Statement:** A delegation choice (INV-2), submitted by the current operator and carrying `dvv`'s authority, cancels all remaining allocations of one request in a single transaction through CIP-0112 `Allocation_Cancel` with `actors = [dvv]`, attaching under the key `dex.reference.openzeppelin.com/cancel-reason` in `extraArgs.meta` exactly one of the codes below (decided 2026-11-19). It cites no `PoolState`, moves no reserve and changes no LP supply; the registry returns locked funds to the allocation's authorizer and releases receipt permissions. It needs no trader signature but may fail if the trader's participant does not confirm; then deadline withdrawal (INV-32) is the fallback. The venue applies no slippage threshold of its own: a request skipped for a transient cause is requeued (INV-64) and cancelled only after the retry cap (OFF-35) or for a non-transient cause (review M-02). There is no catch-all code; a cancel with any other value fails.

| Code | Cause | Decided by | Trigger |
|---|---|---|---|
| `screening` | the compliance gate rejected the party or the request | backend (OFF-14) | before any batch includes it |
| `limit` | the retry cap was exhausted after transient skips | backend (OFF-35) | the configured number of `BelowMinOut`, `BelowMinLpOut`, `RatioOutOfBand`, `BelowMinPayout` or `OutputNotPositive` skips, or a swap the backend can no longer defer whose input would overflow a reserve (OFF-34) |
| `access` | the grant is archived or mismatched | backend (OFF-2, OFF-17) | skip `AccessMismatch` or a revocation |
| `terms` | the batch item or an allocation is inconsistent with the signed terms, or the terms are malformed | backend (OFF-17) | skip `TermsInvalid` or `AllocationMismatch` |
| `deadline` | the request expired at settlement or is too near its deadline to be included | backend (OFF-8, OFF-34) | skip `Expired`, or the pre-flight margin |
| `retired` | the pool is withdrawn from service: delisting, maintenance window, incompatible-upgrade drain | backend under venue governance | a governance decision |

**Applies to:** the cancel choice on the delegation (target), `Allocation_Cancel`.

**Enforcement mechanism:**
- Ledger model: the delegation's signatory and controller (INV-2); the registry's cancel returns funds only to the authorizer.
- Runtime check: all cited allocations share the request's settlement id (so one request cannot cancel another's funds) and are signed by one of the pool's token admins (INV-67, r10); the reason code is one of the six. Completeness of the cited set is checked on ledger only for a swap, whose input and receipt are cancelled together; for a deposit or a withdrawal the pool cannot tell how many of the three allocations are still active, so passing all remaining ones is a backend obligation (OFF-17).
- Test: cancel after rejection returns both deposits and releases the LP receipt; reserves unchanged; cancel of a settled allocation fails; cancel with another request's allocation fails on the id check; cancel with a foreign implementation fails on the admin pin (`test_cancel_refuses_foreign_allocation`); an unknown code is not expressible, because `CancelReason` is a closed type (tests stage, 2026-11-23).

**Violation scenario:** an operator cancels a competitor's request to free the pool for its own; the reason code makes this visible to an auditor but not impossible, so cancel is a documented operator power.

**Severity:** High

### INV-66: The seed can be returned only by its provider

**Category:** Runtime — **Status:** implemented (code stage, 2026-11-20)

**Statement:** A pending seed's allocations bind the factory as their settlement `cid`, never a pool, so `Pool_CancelRequest`, which checks every allocation's settlement against this pool's cid, can never cancel them. `PoolProposal_Reject` exercises no seed allocation (INV-24), so a seed that acceptance does not settle returns only through the provider's own `Allocation_Withdraw` after the deadline (INV-32). The operator, who can withdraw the proposal, cannot touch the seed's funds.

**Applies to:** `seedSettlement`, `settlementForPool`, `Pool_CancelRequest`.

**Enforcement mechanism:**
- Runtime check: `eAllocationSettlementMismatch` in `cancelAllocations`, which `Pool_CancelRequest` uses.
- Test: `test_rejection_and_withdrawal_leave_seed_until_deadline`: the operator's cancel with the seed's settlement id fails; after a rejection or a withdrawal the seed stays locked and the provider recovers it at the deadline.

**Violation scenario:** the operator cancels a competitor's seed through a pool it operates and the proposal lapses.

**Severity:** Medium

### INV-67: The venue exercises an allocation only if one of the pool's token admins signed it

**Category:** Authorization — **Status:** implemented (code stage, 2026-11-20)

**Statement:** `Allocation` is an interface. Exercising `Allocation_Cancel` on a contract id runs the implementing template's code with the authority of the choice's controllers, `actors = [dvv]`, plus the template's signatories. A hostile template implementing the interface, reached through a cid the operator's backend or a proposal supplies, would run with `dvv`'s authority inside the venue's transaction: it could create a `VenueDelegation` naming the attacker, a `PoolState`, or exercise any `dvv`-controlled choice. The venue therefore cancels only a contract whose reported admin is one of the pool's instrument admins (base, quote and LP, for `Pool_CancelRequest`) and is among the contract's signatories, and whose settlement is the one the venue itself expects. A registry allocation carries its admin's signature (the OpenZeppelin `TokenAllocation` is signed by the admin and the account parties); a foreign template cannot, and naming the admin in its view is not enough. Checking only that the reported admin is a signatory, as PR #49 did, is insufficient: the view is the attacker's. The admin's own conduct stays the trust assumption of INV-45 and OFF-20. Settlement needs no pin: the pool never exercises a trader's allocation itself, it hands the cid to the configured registry's settlement factory, and the OpenZeppelin factory accepts its own template only (`pinAllocationTo @TokenAllocation`). The factory cids a proposal or a configuration update names are exercised by `dvv` as well (`PublicFetch`); they are reviewed by `dvv`'s tooling before acceptance (OFF-20) and not pinned on ledger. Canton package vetting is a second barrier, since `dvv`'s participants would have to vet the hostile package, and the venue does not rely on it. A proposal's seed cannot be pinned this way: the proposal needs only its writer's signature and names its own token admins, so any party can write one naming itself as both admins and seed it with allocations it signed. `PoolProposal_Reject` therefore exercises no seed allocation (finding H-02, INV-24).

**Applies to:** `cancelAllocations` (the only cancel path), `poolAdmins`, `Pool_CancelRequest`, `PoolProposal_Reject` (which exercises nothing).

**Enforcement mechanism:**
- Runtime check: `eAllocationAdminNotSignatory` (the reported admin is one of the pool's admins and among the signatories) and `eAllocationSettlementMismatch`, both in `requireRegistryAllocation`, which `cancelAllocations` runs on every cid before exercising it and which `Pool_CancelRequest` runs before the both-legs shape check of a swap cancel.
- Test: `test_cancel_refuses_foreign_allocation`: a self-signed foreign allocation and one impersonating the base admin are refused by the operator's cancel and left untouched by a rejection, and no delegation names the attacker afterwards; `test_reject_runs_no_seed_code`: a proposal whose writer names itself as both admins is rejected without running its seed's code. Probe (2026-11-20): with the pre-r10 check the self-signed one was cancelled and its body ran as `dvv`.
- Consumer obligation: `dvv` tooling verifies that factory cids in a proposal or a configuration update are the known registries' contracts (OFF-20).

**Violation scenario:** a trader hands the backend a cid of its own template as a pending request; the operator's cancel runs its body as `dvv` and the trader becomes a venue operator.

**Severity:** Critical

### INV-59: Cancel and settle are mutually exclusive

**Category:** Runtime — **Status:** implemented (code stage, 2026-11-20)

**Statement:** An allocation is consumed exactly once, by settlement, cancel or withdrawal. A cancelled or withdrawn request can never settle; a settled request can never be cancelled. Cancel never attaches legs, so it can never move value toward the pool.

**Applies to:** the cancel choice, `settlePair`, registry allocation lifecycle.

**Enforcement mechanism:**
- Ledger model: consumption of the allocation contract.
- Test: cancel then settle fails; settle then cancel fails.

**Violation scenario:** a race between cancel and settle double-handles a trader's funds.

**Severity:** Critical

## State Transition & Uniqueness Invariants

### INV-25: One batch, one state transition, one receipt per settled request

**Category:** State Transition/Uniqueness — **Status:** implemented (code stage, 2026-11-20)

**Statement:** A settle choice folds every request in arrival order and, when at least one settled, archives the cited `PoolState` and creates exactly one successor; a batch in which every request is skipped consumed nothing and leaves the state in place (code stage, 2026-11-20). It creates exactly one receipt per settled request carrying its `requestId`, trader, outcome and (target, INV-61) the consumed state cid. Requests skipped under INV-64 are listed in the choice result with their reason and get no receipt and no state change; a request's own failure never fails the batch. The batch is all-or-nothing only for the pool-level and unexpected failures INV-64 names: then state, holdings and allocations are untouched.

**Applies to:** `settleBatch`, `settleRequests`, `LiquidityReceipt`, `SwapReceipt`.

**Enforcement mechanism:**
- Ledger model: transaction atomicity; `archive` then one `create`.
- Test: existing `test_deposit_batch_skips_below_min_lp`, `test_withdrawal_batch_skips_below_min_payout`, `test_receipts_record_each_settlement`; `test_fully_skipped_batch_keeps_state` (a batch in which every request is skipped leaves the state in place).

**Violation scenario:** a partially applied batch updates reserves for legs that never settled.

**Severity:** Critical

### INV-26: Entry points are nonconsuming; only state, allocations, holdings and proposals are consumed

**Category:** State Transition/Uniqueness — **Status:** implemented (code stage, 2026-11-20)

**Statement:** `Pool`, `PoolConfig` (except `PoolConfig_Update`), the delegation (except its revocation), `PoolAccess` and `PoolFactory` are never consumed by requests, settlements or cancels. Each settle consumes one `PoolState`, the batch's settled allocations and the reserve holdings; each request consumes the trader's input holdings.

**Applies to:** all `nonconsuming` choices; `settleBatch`; `allocate`.

**Enforcement mechanism:**
- Ledger model: `nonconsuming`; registry consumption.
- Test: `test_replays_and_copies_cannot_duplicate_value` and `test_stale_or_foreign_state_rejected` (resubmitting an identical settle after success fails with `ContractNotFound`).

**Violation scenario:** a consuming settle makes every batch a race on the `Pool` cid.

**Severity:** High

### INV-27: A request settles at most once

**Category:** State Transition/Uniqueness — **Status:** implemented (code stage, 2026-11-20)

**Statement:** Each allocation is consumed once, appears once per batch and is un-iterated when checked, so no request contributes to two state transitions. A skipped request (INV-64) keeps its allocations and may be settled by a later batch.

**Applies to:** `validateBatch`, `checkAllocation`, `settlePair`.

**Enforcement mechanism:**
- Runtime check: `eDuplicateAllocation`, `eAllocationAlreadyIterated`; archival.
- Test: existing `test_batch_shape_validated`; `test_replays_and_copies_cannot_duplicate_value` (a settled item cited in a later batch fails with `ContractNotFound`).

**Violation scenario:** one deposit mints LP in two batches.

**Severity:** Critical

### INV-28: The reserve holdings pin the single live state of a funded pool

**Category:** State Transition/Uniqueness — **Status:** implemented (code stage, 2026-11-20)

**Statement:** Every batch consumes both reserve holdings and the successor references their replacements, so a stale, parallel or forged state fails backing. The first state is created in acceptance referencing the holdings the seed settlement produced in the same transaction (INV-24), so no state ever exists without holdings and the empty-shape caveat of earlier revisions is gone. A second state for the same pool could only be created by `dvv`'s own tooling outside the choices, which INV-3 excludes by trust assumption; the handover's replacement (INV-51) consumes the state it replaces.

**Applies to:** `settleBatch`, `validateBacking`, `PoolProposal_Accept`, the handover.

**Enforcement mechanism:**
- Ledger model: holding consumption serializes transitions.
- Test: existing `test_stale_or_foreign_state_rejected`, `test_forged_state_rejected`; `test_replays_and_copies_cannot_duplicate_value` (a copied state settles once and the original then fails on its consumed holdings).

**Violation scenario:** two states for one pool created by `dvv` tooling each accept batches under one LP instrument.

**Severity:** Critical

### INV-29: One Pool per poolId and per instrument pair

**Category:** State Transition/Uniqueness — **Status:** off-chain by decision (OFF-19)

**Statement:** For a given `dvv` at most one `Pool` exists per `poolId`, hence per LP instrument id `"lp:" <> poolId` and reserve account `"pool:" <> poolId`, and at most one per instrument pair in either order of the two instruments (review L-02). The dev decided this is enforced by the backend before proposing and by `dvv`'s tooling before accepting; `PoolProposal_Accept` keeps no creation guard. Because every choice addresses pools by contract id (INV-19), a duplicate created by mistake is a bookkeeping problem, never a silently mis-targeted batch.

**Applies to:** `PoolProposal_Accept`, `PoolFactory_ProposePool`.

**Enforcement mechanism:**
- Consumer obligation: OFF-19.
- Test: `test_duplicate_pool_id_not_prevented_on_ledger` (two accepts with one `poolId` succeed and share the LP instrument and account id), so the obligation is visible to the backend author.

**Violation scenario:** two pools share `"lp:X"`; LP from the cheap pool burns at the rich pool and drains it pro rata.

**Severity:** Critical

### INV-30: Grant lifecycle and complete revocation

**Category:** State Transition/Uniqueness — **Status:** implemented (code stage, 2026-11-20)

**Statement:** A grant is usable from creation until archival. Several grants may exist for one (`dvv`, trader, pool); revocation is complete only when none remains active (OFF-2). Archiving a grant does not touch pending allocations.

**Applies to:** `PoolAccess`, `checkAccess`.

**Enforcement mechanism:**
- Ledger model: archival by the signatory.
- Test: existing `test_access_revoked_blocks_pool_only`, which also holds two grants for one pool, revokes one and uses the other; `test_revoked_grant_blocks_settlement`.

**Violation scenario:** the operator archives one of two grants and believes the trader is off-boarded.

**Severity:** Medium

### INV-31: A proposal has exactly one terminal outcome and needs its factory to be accepted

**Category:** State Transition/Uniqueness — **Status:** implemented (code stage, 2026-11-20)

**Statement:** Accept, reject and withdraw consume the proposal. Acceptance fetches the factory and settles the seed (INV-24), so archiving the factory, which a handover does (INV-51), blocks acceptance while rejection and withdrawal stay possible: a proposal pending at a handover is rejected by `dvv`, its seed returns at its deadline, and the new operator re-proposes under the new factory. Neither rejection nor withdrawal touches the seed: both leave its allocations to their deadline (INV-24). Rejection reads no contract, so it succeeds even after the provider has recovered the seed (finding M-05).

**Applies to:** `PoolProposal`, `PoolFactory`.

**Enforcement mechanism:**
- Ledger model: consuming choices; `fetch factoryCid` on accept; reject and withdraw read and exercise nothing.
- Test: `test_rejection_and_withdrawal_leave_seed_until_deadline`; `test_pending_proposal_rejected_after_handover` (archived factory: accept fails, reject succeeds and the seed stays locked until its deadline); `test_rejection_survives_recovered_seed`.

**Violation scenario:** a pool is created, and seeded, from a proposal the consortium had retired.

**Severity:** Medium

### INV-32: Recovery after the deadline needs no venue contract and changes no venue state

**Category:** State Transition/Uniqueness — **Status:** implemented (code stage, 2026-11-20)

**Statement:** After `settlementDeadline` a trader recovers each allocation of any request kind by `Allocation_Withdraw` at the registry with their own authority; no grant, `Pool` or operator action is involved; reserves and supply are unchanged. Before the deadline the registry refuses, so the trader has no exit of their own in the settlement window; only the venue's cancel (INV-58) ends a lock early.

**Applies to:** the allocation specs (`committed = True`, `settlementDeadline`).

**Enforcement mechanism:**
- Ledger model: the trader is the authorizer; the registry gates on the deadline.
- Test: existing `test_expired_requests_skip_and_recover`, `test_access_revoked_blocks_pool_only`.

**Violation scenario:** a revoked trader's funds are unrecoverable because recovery was routed through the revoked grant.

**Severity:** Critical

### INV-56: A swap batch is priced in arrival order on live reserves and accounts for every exclusion

**Category:** State Transition/Uniqueness — **Status:** implemented (code stage, 2026-11-20)

**Statement:** `Pool_SettleSwaps` folds its requests in the order given: each swap's output is computed on the reserves left by the previous settled one, with `feeBps` read from the current configuration, and the state is replaced once. Settlement ids are per request (decided 2026-11-19 as the simplest shape, review L-05 comment): each request's allocations carry an id of their own that encodes the request's terms, with `cid = poolCid` and executor `dvv`; nothing in an allocation names a batch, so any pending request may join any later batch before its deadline, the batch's composition is the choice's argument list, visible in the transaction and in the result, and the pool settles each request with one `SettleBatch` per registry inside the batch transaction, as the liquidity code does today. It reuses the batch shape (INV-20), backing (INV-21), grant (INV-15), trader-distinct (INV-16), deadline (INV-18) and skip (INV-64) rules. A `SwapReceipt` (signatory `dvv`; observers operator and trader; `requestId`, direction, `amountIn`, `amountOut`, `settledAt`, consumed state cid) is created per settled swap. Requests the operator left out, or the settler skipped, carry their reason either in the choice result, as an on-ledger cancel (INV-58), or, for a trader whose node did not confirm the previous attempt, in the batch's `meta` under the key `dex.reference.openzeppelin.com/excluded-no-confirmation`, whose value is the comma-separated list of the excluded requests' settlement ids (decided 2026-11-19); that is the only exclusion the result cannot carry, because those requests are not in the batch. An auditor can thus account for every allocation that names the pool.

**Applies to:** `Pool_SettleSwaps`, `BatchRequest`, `SwapBatchResult`, `SwapReceipt`.

**Enforcement mechanism:**
- Ledger model: one transaction, one `PoolState` successor.
- Runtime check: shared `settleBatch` machinery.
- Test: `test_swaps_settle_sequentially_at_reference` (two swaps in one batch settle at different prices consistent with sequential application; receipts per swap); `test_skipped_request_keeps_batch_order` (a skipped swap keeps its index in the result); `test_stale_or_foreign_state_rejected` (a request created before an earlier batch settles in a later one).

**Violation scenario:** the operator reorders a batch to sandwich a large swap; the on-ledger order is what an auditor compares with the ledger order of the allocations (OFF-11).

**Severity:** High

### INV-57: A swap moves two assets and never touches LP supply

**Category:** State Transition/Uniqueness — **Status:** implemented (code stage, 2026-11-20)

**Statement:** Settling a swap is one trader-to-pool move of the input asset and one pool-to-trader move of the output asset (both through `settleAsset`), so reserves change by exactly (`+amountIn`, `−amountOut`) and `lpTokenSupply` is unchanged.

**Applies to:** the swap settler.

**Enforcement mechanism:**
- Runtime check: backing after the batch (INV-21); successor built from the two amounts only.
- Test: `lpTokenSupply` equal before and after a swap batch.

**Violation scenario:** a swap path that mints LP by mistake.

**Severity:** High

### INV-64: A request that fails one of its own checks is skipped on ledger; only pool-level or unexpected errors fail a batch

**Category:** State Transition/Uniqueness — **Status:** implemented (code stage, 2026-11-20)

**Statement:** The pool performs each request's checks before it touches any registry for that request: the signed limits (a swap's `minOut`; a deposit's `minLpOut` and ratio band; a withdrawal's minima), a positive swap output (INV-52), the request's deadline (INV-18), the match between the batch item, the fetched grant and the fetched allocations (INV-15, INV-17, INV-22) and the trader-distinct rule (INV-16). A request that fails any of them is skipped: no leg, no receipt, no reserve or supply change for it; the batch continues with the next request in arrival order; the skipped requests are returned in the choice result with their reason, and the backend requeues the ones with a transient cause and cancels the rest (OFF-34, OFF-17). The batch as a whole fails only for conditions that are not about one request or that the pool cannot intercept: the pool-level checks (backing INV-21, configuration and state match INV-19, batch shape INV-20), a contract id that is archived or unknown (a withdrawn allocation, a revoked grant, a consumed holding), a swap input that takes its reserve above the largest Decimal, and a registry choice failing inside its settlement. Those are unexpected, because the pre-flight (OFF-34) removes their causes before submission; a batch that fails for one is resubmitted without the offending request (OFF-35). A skipped request keeps its allocations locked until a later batch settles it, the backend cancels it (INV-58), or its deadline passes (INV-32).

**Result shape (decided 2026-11-19):** one outcome per input request, in the same order, and nothing else on ledger for a skipped request, because the transaction already shows its allocations untouched:

```daml
data SkipReason
  = BelowMinOut | BelowMinLpOut | RatioOutOfBand | BelowMinPayout | OutputNotPositive  -- transient: requeue
  | Expired | AccessMismatch | TermsInvalid | AllocationMismatch | TraderNotDistinct                   -- non-transient: cancel

data RequestOutcome = Settled (ContractId LiquidityReceipt) | Skipped SkipReason   -- swaps: ContractId SwapReceipt

data BatchResult = BatchResult with
  stateCid : ContractId PoolState   -- the successor
  outcomes : [RequestOutcome]       -- aligned with the input requests
```

**Applies to:** `settleRequests`, `settleDepositRequest`, `settleWithdrawalRequest`, the swap settler, `BatchResult` for liquidity and swaps.

**Enforcement mechanism:**
- Runtime check: every per-request check is a pure function of fetched active contracts, the live state and the batch item, run before that request's registry calls, so a skip has no partial effect; the fold yields `Skipped reason` for the request instead of aborting. A `fetch` of an archived contract cannot be intercepted in Daml (the app uses no exception handling), which is why archived cids abort the batch and why the pre-flight exists.
- Test: `test_skipped_request_keeps_batch_order` (a request skipped in the middle keeps its index, its allocations and its neighbours' pricing); the per-reason skips in `test_swap_output_bounded`, `test_ratio_bounds_enforced_at_settlement`, `test_grant_must_match_request`, `test_settlement_checks_terms_and_authority`, `test_expired_requests_skip_and_recover`; `test_fully_skipped_batch_keeps_state`; a batch citing an archived grant fails as a whole in `test_revoked_grant_blocks_settlement` and one with a backing mismatch in `test_forged_state_rejected`.

**Violation scenario:** one trader's tight `minOut`, or one stale batch item, fails every batch it is placed in and costs every other trader a round, as the review described.

**Severity:** High

## Economic / Conservation Invariants

All amounts are `Decimal` (`Numeric 10`). Every division names its rounding direction and who absorbs the remainder. The dev confirmed INV-33 to INV-41 on 2026-11-19.

### INV-33: LP supply accounting

**Category:** Economic/Conservation — **Status:** implemented; **trust assumption** for mints outside the pool

**Statement:** After every batch, `lpTokenSupply` equals the sum of all circulating LP holdings plus the pool's `lockedSupply`, exactly, as long as LP is minted and burned only through `settleMint` and `settleBurn` (INV-3).

**Applies to:** the deposit and withdrawal settlers, `settleMint`, `settleBurn`.

**Enforcement mechanism:**
- Runtime check: `eLpMintDeliveryMismatch`, `eLpBurnProducedHoldings`, the skip `ExceedsSupply`.
- Test: existing lifecycle balance checks; candidate for `/canton-daml-props` (conservation over random sequences); OFF-28 monitoring.

**Violation scenario:** LP minted outside the pool dilutes honest providers.

**Severity:** Critical

### INV-34: The seed is locked, never minted

**Category:** Economic/Conservation — **Status:** implemented (code stage, 2026-11-20)

**Statement:** The seed, settled inside `PoolProposal_Accept` (INV-24), sets the pool's first price from its own two amounts and raises `lpTokenSupply` by the square root of their product, rounded down to the LP precision, without minting any LP token: the amount is recorded as `Pool.lockedSupply`, has no holding and is never redeemable, so the reserves backing it, and their share of every later fee, never leave the pool. Both refunds are zero because the amounts are taken in full. Withdrawals are bounded by `lpTokenSupply - lockedSupply`, the circulating supply, so no provider, the seed provider and the operator's organization included, can drain a pool below its seed, and a pool keeps a price anchor for its whole life. The fixed `minimumLiquidity` tranche is removed: the seed is the locked supply, sized by the venue's minimum seed (OFF-37), so no trader pays a tranche, rounding in later mints stays negligible, and no dust pool is published (review L-03). The donation attack of vault designs is not the concern: reserves change only through settled legs and stray holdings are never counted (INV-21).

**Applies to:** `PoolProposal_Accept`, `settleSeed`, `Pool.lockedSupply`, `Pool.ensure`, `settleWithdrawalRequest`, `initialLpSupply`, `integerSquareRoot`; OFF-37.

**Enforcement mechanism:**
- Runtime check: `eInitialDepositTooLarge`, `eSeedTooSmall`, the skip `ExceedsSupply` against `lockedSupply`; `Pool.ensure` requires `lockedSupply > 0`; acceptance takes both seed amounts in full and calls no mint.
- Test: existing `test_initial_supply_exact_root`, `test_integer_helpers_floor`; `test_acceptance_seeds_and_locks_pool` (the seed takes both amounts in full, mints nothing, and the provider holds no LP; it replaced `initialDepositClampsToConfiguredRatio` in r7); `test_liquidity_lifecycle_mints_refunds_burns` (withdrawing the whole circulating supply leaves the seed's reserves and `lpTokenSupply = lockedSupply`); `test_withdrawal_limits_supply_and_dust` (a withdrawal above the circulating supply is skipped `ExceedsSupply`). Candidate for `/canton-daml-verify`.

**Violation scenario:** the operator's organization withdraws its seed and the pool re-prices from rounding dust, or a dust seed makes every later mint lose a visible fraction to rounding; the lock and the operator's minimum-seed obligation are the two defences.

**Severity:** High

### INV-35: Proportional issuance never dilutes existing providers

**Category:** Economic/Conservation — **Status:** implemented (code stage, 2026-11-20)

**Statement:** A deposit into a funded pool mints shares in proportion to the smaller of the two contributions measured against the reserves, takes from the depositor no more than the amounts they signed, and rounds every remainder against the depositor: shares round down, the amounts taken round up. Consequently the reserves backing each existing share never decrease because of a deposit, and a depositor can never mint shares worth more than what they paid. The exact formulas are the reference implementation's, not part of this statement.

**Applies to:** `depositAmounts` (proportional branch), `liquidityRatio`, `mulDiv`.

**Enforcement mechanism:**
- Runtime check: the skip `BelowMinLpOut` (`depositAmountsSkip`) and the rounding directions of INV-37; a positive share count implies positive amounts within the budgets, and the registry's funding budget is the backstop for the amounts taken.
- Test: property over random reserves, supply and budgets: amounts taken never exceed the budgets, reserves per share after the deposit are at least those before on both sides, and shares below `minLpOut` skip the request; existing `test_rounding_favours_pool`, `test_precision_follows_each_token`, `test_ratio_rounds_once_at_precision`. Candidate for `/canton-daml-props` and `/canton-daml-verify`.

**Violation scenario:** a rounding direction flips and a depositor mints shares worth more than paid.

**Severity:** Critical

### INV-36: Withdrawal pays at most pro rata and never empties the pool

**Category:** Economic/Conservation — **Status:** implemented (code stage, 2026-11-20)

**Statement:** A withdrawal of L shares pays each asset in proportion to L over the supply, rounded down so the pool keeps the remainder; both payouts are positive and at least the signed minima; the locked seed supply can never be redeemed. Consequently reserves stay strictly positive and at or above the seed's share, supply stays at or above `lockedSupply`, and the remaining providers' reserves per share do not decrease.

**Applies to:** `withdrawalAmounts`, `settleWithdrawalRequest`.

**Enforcement mechanism:**
- Runtime check: the skips `ExceedsSupply` (against `lockedSupply`) and `BelowMinPayout`; `PoolState.ensure`.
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
| swap output `reserveOut · amountInWithFee / (reserveIn + amountInWithFee)` (the pool, the backend's dry run and tests) | floor to output precision | pool |
| exact-output swap `amountIn` (if ever supported) | ceil to input precision | trader |

Each rounding happens once, at the final precision, from an exact rational intermediate.

**Applies to:** `liquidityRatio`, `mulDiv`, `initialLpSupply`, `validateDepositAmounts` and the reference swap math.

**Enforcement mechanism:**
- Type system: `Rounding` is total; `mulDiv` keeps an exact remainder.
- Test: existing `test_ratio_rounds_once_at_precision`, `test_ratio_large_operands_exact`, `test_ratio_bounds_enforced_at_settlement`.

**Violation scenario:** a direction flips in a refactor and INV-35, INV-36 or INV-54 silently inverts.

**Severity:** High

### INV-38: Ratio protection is exact

**Category:** Economic/Conservation — **Status:** implemented (code stage, 2026-11-20)

**Statement:** A deposit into a funded pool settles only if the pool's quote-per-base ratio at settlement lies within the signed [minRatio, maxRatio]; the seed is not a deposit request (INV-24), so every deposit request meets a funded pool and always has a ratio to compare against. The comparison is exact on the 10-decimal grid with no intermediate overflow. With INV-64 a deposit outside its bounds is skipped and requeued rather than failing the batch. These bounds are the liquidity provider's slippage protection the design review asked for (M-03); they specifically defend against a deposit being scheduled after a swap that moved the ratio, whether the move was honest drift or the operator's own trade.

**Applies to:** `validateDepositAmounts`.

**Enforcement mechanism:**
- Runtime check: the skip `RatioOutOfBand` (`depositAmountsSkip`).
- Test: existing `test_ratio_bounds_enforced_at_settlement`.

**Violation scenario:** the price moves between request and settlement and the trader deposits at a price they never approved; the share count cannot reveal a falling ratio.

**Severity:** High

### INV-39: Signed limits bound every leg

**Category:** Economic/Conservation — **Status:** implemented (code stage, 2026-11-20)

**Statement:** Deposit: base ≤ maxBaseAmount, quote ≤ maxQuoteAmount, shares ≥ minLpOut, unused budget returned in the same transaction. Withdrawal: exactly `lpAmount` burned, base ≥ minBaseOut, quote ≥ minQuoteOut. Swap: exactly `amountIn` taken, `amountOut ≥ minOut`. Minima ride in allocation metadata so the wallet shows them, and INV-22 checks each by key against the term it enforces. Together with INV-38 these are the signed bounds for liquidity providers that the design review found missing (M-03); the pool takes only the ratio-matching amounts and the registry returns the remainder.

**Applies to:** `validateDepositAmounts`, `settleWithdrawalRequest`, the swap settler, `minimumMetadata`.

**Enforcement mechanism:**
- Runtime check: the skips `BelowMinLpOut`, `BelowMinPayout`, `BelowMinOut`; registry refund via budget.
- Test: existing `test_liquidity_lifecycle_mints_refunds_burns`, `test_withdrawal_limits_supply_and_dust`, `test_settlement_checks_terms_and_authority`.

**Violation scenario:** a stale quote settles below the trader's minimum.

**Severity:** Critical

### INV-40: Arithmetic is exact within stated bounds and fails loudly outside them

**Category:** Economic/Conservation — **Status:** implemented (code stage, 2026-11-20)

**Statement:** `mulDiv` computes `amount · numerator / denominator` exactly for any Decimal-representable operands and rejects negative amounts, invalid limbs and zero denominators; `initialLpSupply` requires base · quote < 10^18. No computation overflows silently. The swap output goes through the same helpers: the denominator `reserveIn + amountInWithFee` is a Decimal sum, exact, and aborts the transaction when it leaves the Decimal range.

**Applies to:** `mulDiv` and helpers, `initialLpSupply`, the swap math.

**Enforcement mechanism:**
- Runtime check: `eInvalidPrecision`, `eNegativeMathAmount`, `eInvalidMathNumerator`, `eInvalidMathDenominator`, `eInitialDepositTooLarge`, `eSquareRootIterationLimit`.
- Test: existing `MathTests`. Candidate for `/canton-daml-verify` and `/canton-daml-props`.

**Violation scenario:** a 20-decimal intermediate overflows for large reserves and a trade is rejected or mispriced.

**Severity:** High

### INV-41: Every settled amount is quantized to its token

**Category:** Economic/Conservation — **Status:** implemented (code stage, 2026-11-20)

**Statement:** Base and quote amounts settled, refunded or recorded are multiples of 10^−decimals for their token; LP amounts are 10-decimal. Over-precise terms are rejected; computed amounts are rounded to token precision before any leg is built; holdings read back are checked.

**Applies to:** `quantized`, term validation, `holdingAmount`, `liquidityRatio decimals`.

**Enforcement mechanism:**
- Runtime check: `eInvalidAmountPrecision`.
- Test: existing `test_precision_follows_each_token`.

**Violation scenario:** a leg with more decimals than the registry supports is rounded by the registry and reserves drift from holdings.

**Severity:** High

### INV-53: Swap arithmetic, as the output the pool computes and pays

**Category:** Economic/Conservation — **Status:** implemented (code stage, 2026-11-20)

**Statement:** The reference output of a swap of `amountIn` on reserves (reserveIn, reserveOut) with fee `feeBps` is: amountInWithFee = floor_in(amountIn · (10000 − feeBps) / 10000); amountOut = floor_out(reserveOut · amountInWithFee / (reserveIn + amountInWithFee)). This is what the pool computes at settlement and pays (INV-52), what the backend's settlement dry run reproduces to predict a skip (OFF-34) and what the tests compare against. The pool books reserveIn' = reserveIn + amountIn (the full input, fee included) and reserveOut' = reserveOut − amountOut for the amount it computed, and settles the swap only when INV-55 holds. No party supplies the output, so a swap settles neither above nor below the reference. Reserves stay positive because the reference is below `reserveOut`; a zero output fails the positivity check.

**Applies to:** the swap math in `Lib` (shared by tests and documented for the backend), the swap settler.

**Enforcement mechanism:**
- Runtime check: `calculateSwapOutput` in the settler, with `mulDiv` and `RoundDown`; INV-55's bound.
- Test: vectors from exact rational arithmetic; the fee-zero case equals the pure constant-product output; a swap settles for exactly the reference on the live reserves (`test_swap_output_bounded`, `test_swaps_settle_sequentially_at_reference`); candidate for `/canton-daml-props` and `/canton-daml-verify`.

**Violation scenario:** the fee is applied to the output or omitted from the reserve update, and value leaks from providers; or the pool pays an output it did not compute, and the operator hands the fee to a trader or keeps part of a trader's output in the pool.

**Severity:** Critical

### INV-54: The constant product never decreases and fees accrue to providers

**Category:** Economic/Conservation — **Status:** implemented (code stage, 2026-11-20)

**Statement:** Every swap output the pool pays satisfies the fee-exclusive form on live reserves: (reserveIn + amountInWithFee) · (reserveOut − amountOut) ≥ reserveIn · reserveOut, with amountInWithFee = floor_in(amountIn · (10000 − feeBps) / 10000). The reference output of INV-53, the only output the pool pays (INV-52), is the largest one that satisfies it: any output one unit larger fails it, so neither the fee nor the reserves reach a trader through a generous output. The booked-reserves form (reserveIn + amountIn) · (reserveOut − amountOut) ≥ reserveIn · reserveOut follows with the fee as margin, and with `feeBps > 0` and `amountIn > 0` the booked product strictly increases. The reference output rounds down (review L-04). Because `lpTokenSupply` is unchanged by swaps (INV-57), reserves per share are non-decreasing across any sequence of swaps, deposits and withdrawals; fees accrue to providers through redemption value.

**Applies to:** the swap settler, `PoolState` successor.

**Enforcement mechanism:**
- Runtime check: the pool pays `calculateSwapOutput` on the live reserves, computed with the wide helpers (INV-40) before the request's registry calls.
- Test: `test_swap_reference_rounds_down` (the reference satisfies the bound; one unit of the output token more violates it); property over random swap sequences that the booked product never decreases; candidate for `/canton-daml-verify` (conservation proof class).

**Violation scenario:** the pool computes the output from the full input instead of the input net of the fee, giving the fee away on every swap.

**Severity:** Critical

### INV-55: minOut is the trader's own bound and the only slippage threshold the venue applies

**Category:** Economic/Conservation — **Status:** implemented (code stage, 2026-11-20)

**Statement:** At settlement the `amountOut` the pool computes is at least `minOut`, or the swap is skipped and requeued (INV-64); a swap never settles below its signed minimum. `minOut` is set by the trader from a tolerance the trader chooses (OFF-32); the venue defines no "accepted slippage" of its own, neither to drop a swap nor to cancel it (review M-02). A skipped swap changes no state; its funds return by a later settlement, by cancel after the retry cap (OFF-35), or at the deadline (INV-32).

**Applies to:** the swap settler; OFF-11, OFF-17, OFF-32, OFF-35.

**Enforcement mechanism:**
- Runtime check: the skip `BelowMinOut` in `swapOutputSkip`.
- Test: `test_swap_output_bounded` and `test_skipped_request_keeps_batch_order` (a swap whose `minOut` exceeds the computed output is skipped and listed; the same batch settles the others).

**Violation scenario:** the operator settles a swap below the signed minimum, or drops a swap under a bound of its own choosing.

**Severity:** Critical

## Composability & Upgrade Invariants

### INV-42: Requests never contend with settlement; pools are independent

**Category:** Composability/Upgrade — **Status:** implemented (code stage, 2026-11-20)

**Statement:** A request reads `PoolAccess`, `PoolConfig` and `Pool` (nonconsuming) and consumes only the trader's holdings; it never touches `PoolState`. Settlement consumes one pool's state and holdings. Requests from many traders and settlements on different pools commit in parallel; same-pool batches serialize under a single submitter (OFF-12).

**Applies to:** `PoolAccess_Request*`, `Pool_Settle*`.

**Enforcement mechanism:**
- Ledger model: contention only on consumed contracts.
- Test: existing `test_access_revoked_blocks_pool_only`; add: a request between two settlements of one pool succeeds.

**Violation scenario:** a request that fetched `PoolState` for a quote fails whenever a batch lands first and leaks reserves.

**Severity:** High

### INV-43: Retries cannot duplicate value

**Category:** Composability/Upgrade — **Status:** implemented (code stage, 2026-11-20)

**Statement:** Resubmitting a request fails because its input holding was consumed; resubmitting a settle or cancel fails because the cited state or allocations were consumed. Command deduplication (OFF-13) is a convenience, not a safety requirement.

**Applies to:** `allocate`, `settleBatch`, the cancel choice.

**Enforcement mechanism:**
- Ledger model: consumption.
- Test: `test_replays_and_copies_cannot_duplicate_value` (a replayed request and a replayed settle both fail with `ContractNotFound`); `test_stale_or_foreign_state_rejected`.

**Violation scenario:** a crash-restart double-mints LP.

**Severity:** High

### INV-44: A configuration change and a batch never interleave silently

**Category:** Composability/Upgrade — **Status:** implemented (code stage, 2026-11-20)

**Statement:** `PoolConfig_Update` consumes the configuration and the revocation consumes the delegation. A batch citing the previous configuration or delegation fails at fetch and is resubmitted against the new one; no batch is priced or authorized under a configuration replaced before it committed. Swaps read `feeBps` from the configuration they cite.

**Applies to:** `PoolConfig_Update`, `loadConfig`, the swap settler.

**Enforcement mechanism:**
- Ledger model: consumption of `PoolConfig`.
- Test: add: update the fee, settle with the old cid → `ContractNotFound`; the new one succeeds.

**Violation scenario:** a batch computes swap fees from a stale `feeBps`.

**Severity:** Medium

### INV-45: Registry factories are fixed by dvv in configuration, validated, never supplied per batch

**Category:** Composability/Upgrade — **Status:** implemented (code stage, 2026-11-20)

**Statement:** Each registry's allocation and settlement factory cids are set by `dvv` and validated to share the instrument's admin; the operator never supplies a factory per batch, so a batch cannot be routed through a factory outside the pool's pair (review L-06). Decided fix for the pinning problem: the factory cids move out of `Pool.Token` into `PoolConfig`'s variable fields; `PoolConfig_Update` (or a dedicated `dvv` choice) replaces them after re-running `validateToken`; the `Token` records used by `allocate`/`settlePair` are built at settlement from `Pool`'s instruments and precisions plus the configuration's factories. A registry that rotates its factories then needs one `dvv` configuration update, not a pool recreation, and pending allocations stay valid because they bind the pool cid. The listing policy prefers registries that sign their factory contracts with the admin, so the check rests on a signatory and not only on the interface view (OFF-20). Every listed registry must support iterated allocations with `nextIterationFunding`, allocate-and-settle in one transaction, budget refund on settlement, consolidation into one holding per re-allocation, cancel by the executor, and must not deduct fees from legs. The LP registry must expose mint and burn only to `dvv`.

**Applies to:** `Token`, `validateToken`, `PoolConfig`, `PoolConfig_Update`, `allocate`, `settlePair`, `settleAsset`.

**Enforcement mechanism:**
- Runtime check: `eAllocationFactoryAdminMismatch`, `eSettlementFactoryAdminMismatch` at creation and at every update; `eAllocationIncomplete`, `eReserveNotConsolidated`, `eReserveNotBacked` catch non-conformance at settlement.
- Type system: the settle choices take no factory argument.
- Consumer obligation: the instrument listing policy (OFF-20).
- Test: after the change, rotate a factory, update the configuration, settle a request created before the rotation; a batch item carrying a factory cid does not type-check.

**Violation scenario:** a registry upgrade replaces its factory and every pool on that instrument stops settling until recreated; or a batch books a trade into reserves through a factory of a third instrument while no pair holding moves.

**Severity:** High

### INV-46: Upgrade compatibility

**Category:** Composability/Upgrade — **Status:** target (CI gate)

**Statement:** Under Smart Contract Upgrade the package keeps its name, only appends `Optional` fields to templates, records and choice arguments (the receipt `stateCid` of INV-61 and the skip list of INV-64 are such additions), adds or removes no contract key (none exist), never changes the computed signatory values (`dvv` on venue state and `PoolAccess`; the operator on `PoolProposal`), and only appends constructors to `LiquidityOutcome` and `AssetFlow`. `ensure` clauses and choice bodies of the newest vetted version apply to pools created under older versions, so the locked-supply rule, precision rules and the account and LP instrument derivation cannot change for existing pools without a migration. The operator handover (INV-47) must be designed so that it does not change any template's signatory expression.

**Applies to:** all templates; stored data types.

**Enforcement mechanism:**
- Runtime check: none on ledger; `upgrades:` in `daml.yaml` makes `dpm build` type-check the new package against the previous DAR under the SCU rules, and `dpm upgrade-check` runs the participant's upload-time compatibility validation on a set of DARs outside a participant (see Dev Notes).
- Test: build-time gate (`upgrades:` and `dpm upgrade-check` in CI from the first released DAR on, decided 2026-11-19) plus a script that settles a request created under the previous DAR.

**Violation scenario:** a release changes `Pool.ensure` and every live pool becomes unusable.

**Severity:** Medium

### INV-60: Every settlement is auditable from dvv's projection

**Category:** Composability/Upgrade — **Status:** implemented (code stage, 2026-11-20)

**Statement:** A node hosting `dvv` with observation permission can re-derive every batch: the terms from the allocation ids and metadata (including the quote hash, INV-62), the outcome from receipts, the state transition from consecutive `PoolState`s and the receipts' consumed state cid (INV-61), the backing from the holdings, the order from the ledger order of the allocations (OFF-11), and every exclusion from the choice result's skip list, a cancel's reason code or the batch's `meta`. No off-ledger feed is required to detect a batch that violates arrival order, the curve, or a signed minimum. The venue provides these means and nothing more: the auditor party, its tooling and its observability are an adopter's addition and are not implemented here (OFF-28).

**Applies to:** `depositId`, `withdrawalId`, the swap id, `LiquidityReceipt`, `SwapReceipt`, `PoolState`, batch results and `meta`.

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
**Owner:** backend (`venue_operator` role). A `PoolAccess` is created only after the trader's KYC decision is recorded as approved and the operator selected that pool; the submission is made by the operator party alone. Protects INV-4, INV-15. **Test:** backend unit test that grant creation without an approved decision is impossible; ledger evidence (grant cid) stored with the decision.

### OFF-2: Revocation archives every grant and is confirmed from the ledger
**Owner:** backend. Revoking a trader archives all their grants across pools in one submission and marks them revoked only after the ledger shows no active grant for (`dvv`, trader, any pool). Protects INV-30. **Test:** two grants, revoke, ACS query empty.

### OFF-3: Trader keys never leave the wallet
**Owner:** client and wallet. The trader party is registered as an external party by the trader's wallet; every trader submission (requests, recovery) is prepared by the backend and signed interactively in the wallet; the backend holds no trader key and never submits as a trader. Protects INV-6. **Test:** backend configuration has no trader signing material; request flow requires a wallet signature.

### OFF-4: Reserves and configuration are served only to grant holders
**Owner:** backend API. Reserves (for client-side quoting), pair, fee and halt status are served to a trader only for pools where the trader holds an active grant; the API never serves another trader's requests, receipts or allocations. Complements INV-7, INV-8. **Test:** API authorization tests per pool and role.

### OFF-5: The backend serves the current venue contracts as disclosed contracts
**Owner:** backend. Request preparation attaches the current `PoolConfig` (and `Pool` if needed) as disclosed contracts; the backend refreshes them from the ledger and never caches a replaced configuration. A stale configuration fails on ledger (INV-44). **Test:** fee update followed by a request succeeds without manual refresh.

### OFF-6: Pool discovery shows access status truthfully
**Owner:** backend and frontend. Traders see only pools they have access to; operators and `dvv` see all pools and their status; the catalogue is refreshed from the ledger (pool, configuration, grant contracts). **Test:** catalogue reflects a grant archived out of band.

## Request preparation (client, wallet, backend)

### OFF-7: What the wallet shows is what the ledger enforces
**Owner:** client, wallet, backend. The quote shown to the trader (amounts, `minOut` or minima, ratio bounds, deadline) equals the terms encoded in the settlement id and the allocation metadata; the backend cannot alter a term after signing because INV-22 pins the id and checks the displayed minima by key. Wallets must render the documented metadata keys. **Test:** end-to-end test that the signed allocation's id decodes to the displayed terms.

### OFF-8: Deadlines are minutes, and the backend never submits against an expiring request
**Owner:** client (default), backend (policy). Default `settlementDeadline` is minutes from preparation; the backend does not include in a batch a request whose deadline is within the ledger-time tolerance of now, to avoid paying traffic for a rejection. Complements INV-18. **Test:** batch builder excludes near-deadline requests.

### OFF-10: Requests are stored keyed by their settlement id with ledger evidence
**Owner:** backend. Every request record holds the settlement id, allocation cids, grant cid, trader party and terms; status transitions (pending, skipped, settled, cancelled, expired, recovered) happen only on ledger evidence (receipt, choice result, archived allocation, cancel result). The database is a cache of the ledger, never the source of truth. Complements INV-25, INV-60, INV-64. **Test:** replaying the ledger rebuilds the request table.

### OFF-30: Every quote comes with the disclosed state it was computed from
**Owner:** backend API and client. With every quote the backend serves the current `PoolState` as an explicitly disclosed contract beside the reserve figures, and the client's participant authenticates it before the quote is shown; the client refuses a quote whose figures differ from the disclosed state. Backend side of INV-61. **Test:** the API response carries the disclosed state; a mismatched figure is rejected by the client.

### OFF-31: Quotes are signed and retained
**Owner:** backend. Every served quote is canonicalized and signed with the venue's published quote-signing key in the format of INV-62; the quote hash is written into the request's allocation metadata under `dex.reference.openzeppelin.com/quote-hash`; quote, signature and hash are retained for at least one year, configurable upward, and are available to an auditor if the adopter appoints one (OFF-28). Backend side of INV-62. **Test:** the quote hash in a settled allocation matches a retained signed quote.

### OFF-32: The trader sets the slippage tolerance and sees the bound before signing
**Owner:** frontend and client. The tolerance behind `minOut` (and behind `minLpOut`, the ratio bounds and the withdrawal minima) is chosen by the trader, with a documented default; the resulting `minOut` or minima are shown in token units next to the quoted output before the wallet signs. Complements INV-55, INV-38, INV-39 (review M-02). **Test:** UI test that the signed `minOut` equals the displayed value for the chosen tolerance.

### OFF-33: Liquidity bounds may reference a market price, not only the served reserves
**Owner:** frontend and client. The LP's ratio bounds and minima are derived from the LP's own tolerance; where an external reference price is available the client offers it as the basis, so the bounds are not only as tight as the operator's served reserves allow. Complements INV-38, INV-39 (review M-03, auditor comment). **Test:** bounds computed from a reference price differ from served-reserve bounds when the two disagree.

## Settlement operations (backend)

### OFF-11: Arrival order is ledger order, no hand-picking
**Owner:** backend. Each pool keeps one queue per family (swap, deposit, withdrawal) in arrival order, where arrival order is the ledger order in which the requests' allocations were created (record time, then offset), not the backend's receipt time, so the auditor can verify first-come-first-served from the ledger alone (review M-05). A batch is a prefix of that queue of at most the configured maximum (INV-20), cut at the size cap or at the batch interval; the next batch starts where the previous one ended. A request is left out only when the contract skips it (INV-64), the pre-flight predicts a skip (OFF-34), or the backend defers it for a non-transient cause recorded with a reason; nothing is reordered or skipped otherwise. The seed never enters a batch; it settles inside the pool's acceptance (INV-24). Complements INV-20, INV-55, INV-56, INV-64. **Test:** batch builder property tests; audit log of deferrals; order equals ledger order.

### OFF-12: One in-flight settlement per pool, always against the latest state
**Owner:** backend. At most one settle submission per pool is in flight; each cites the latest `PoolState` and `PoolConfig` the backend witnessed; a rejection is retried from current state after re-running the pre-flight. Families are independent and a blocked family does not stop the others. Complements INV-19, INV-42. **Test:** concurrent batch attempts on one pool serialize.

### OFF-13: Submissions are idempotent and crash-safe
**Owner:** backend. Every submission carries a command id and deduplication period; after a crash the backend reconciles in-flight commands from the ledger before resubmitting; an uncertain settlement is never followed by a cancel or a retry until its outcome is known. Complements INV-43. **Test:** kill-and-restart during a settle yields exactly one outcome.

### OFF-14: Every settlement passes the compliance gate
**Owner:** backend (D1). Every party and every batch is screened by the operator's compliance checks before submission; each decision is logged off ledger with its inputs; nothing with PII or screening detail is written to the ledger; a rejected request is cancelled on ledger with reason `screening` (INV-58). **Test:** screening failure yields a cancel with the documented code and no settlement.

### OFF-15: Every exclusion is accounted for
**Owner:** backend. A request that was in a queue and is not in the batch that settled its neighbours is skipped by the contract (listed in the result), deferred (recorded, funds untouched), cancelled on ledger with a reason, or reported in the batch's metadata (trader's node did not confirm). An auditor can reconcile queue, batches and reasons (INV-60, OFF-28). **Test:** reconciliation report has no unexplained request.

### OFF-16: Preview and deferral never release funds
**Owner:** backend and frontend. Previewing a batch, deferring a request or returning it to the queue changes nothing on ledger; funds leave an allocation only by settlement, by the on-ledger cancel or by the trader's withdrawal. **Test:** preview and defer produce no ledger commands.

### OFF-34: Pre-flight simulation, then requeue or cancel of what the contract skips
**Owner:** backend. Before submitting a batch the backend folds the curve and the liquidity formulas over the batch in fill order against its view of the active contracts, predicts the swap outputs the pool will compute (INV-52, INV-53), checks each request's signed limits, checks that each allocation and grant is still active and matches the request (an archived contract aborts a batch, INV-64), that the pool is not paused in the backend (OFF-23), and that the deadline margin exceeds the ledger-time tolerance plus the expected confirmation time; requests predicted to fail are left out. A swap whose input would take its reserve above the largest `Decimal` aborts a batch instead of being skipped, so the backend never submits it: it defers the swap like any other predicted skip and cancels it with `limit` once it can defer it no longer. A wrong prediction costs a skip, never a price, because the pool computes each output on the reserves it holds. One residual is accepted: when the pool skips an earlier swap the backend expected to settle, a later swap that fit only after it may overflow its reserve and abort the attempt until that swap's deadline; it needs a reserve plus input near 10^28. Requests the contract nevertheless skips (INV-64) are classified by their reason: a transient cause (a signed limit, a swap output of zero) returns the request to the head of its queue with its retry count incremented, funds untouched; a non-transient cause (grant mismatch, altered or malformed terms, expired deadline) cancels it (OFF-17). Complements INV-55, INV-64 (review L-05). **Test:** a request predicted to fail is excluded before submission; a skipped request with a transient cause reappears at the head of its queue; one with a non-transient cause is cancelled.

### OFF-35: Resubmit rule and retry cap
**Owner:** backend. A batch rejected by the ledger (an archived contract, a registry failure, a pool-level check, INV-64) is diagnosed from the error; the offending request is removed and the batch resubmitted from current state. A request skipped or excluded more than the configured cap of consecutive attempts is cancelled on ledger with reason `limit` (INV-58) and its trader is told to re-quote. Complements INV-58, INV-64 (review L-05). **Test:** a request with an unreachable `minOut` is cancelled after the cap; the others in its batches settle each round.

## Funds return and recovery

### OFF-17: Funds return automatically for the documented causes
**Owner:** backend. The operator cancels a request's remaining allocations (INV-58) when the contract skipped it for a non-transient cause (`access`, `terms`, `deadline`), when screening rejects it (`screening`), when it has hit the retry cap of OFF-35 (`limit`), or when the pool is retired (`retired`). Pending requests are kept across a handover (INV-49). A request skipped for a transient cause (a signed limit, a swap output of zero) is requeued (INV-64), not cancelled; the venue never cancels under a slippage bound of its own (review M-02). A cancel cites every allocation of the request that is still active, in one transaction: the pool enforces this only for a swap's pair, so for a deposit or a withdrawal the backend reads the three allocations from the ledger, passes those still active, and removes the request from its queue before the next batch; a partially cancelled liquidity request left in the queue aborts the batch that cites it (INV-58, INV-64). The cancellation is stored before release, performed independently of automatic settlement settings, and confirmed only when the ledger shows every allocation cancelled or recovered; an uncertain settlement is reconciled first (OFF-13). **Test:** each cause produces a cancel with its code; a single limit failure produces a requeue only.

### OFF-18: Recovery after the deadline needs no grant and is confirmed from the ledger
**Owner:** backend, client, frontend. After `settlementDeadline` the UI lists withdrawable allocations for swaps and liquidity alike; recovery is prepared per allocation and signed by the trader; no grant or operator action is required; the UI distinguishes funds returned (funded allocations) from receipt permissions released (receipt-only allocations) and marks a request recovered only when the ledger shows all its allocations consumed, including those recovered directly at a registry. Complements INV-32. **Test:** partial direct recovery followed by UI recovery of the rest.

## Pool administration and governance

### OFF-19: poolId and instrument pair are unique across the venue
**Owner:** backend (proposal) and `dvv` tooling (acceptance). The backend refuses to propose a `poolId` or an instrument pair that already exists in any pool or pending proposal, checking the pair in both orders; `dvv`'s acceptance tooling re-checks against the ledger before signing. This is the enforcement of INV-29 by decision (review L-02). **Test:** duplicate proposal rejected by the backend in either order; acceptance tooling rejects a duplicate that bypassed the backend.

### OFF-20: Listing policy vets every registry, including what it reveals
**Owner:** venue governance. Before a token is listed, its registry is checked for CIP-0112 V2 conformance (iterated allocations, allocate-and-settle in one transaction, budget refund, consolidation, executor cancel), for fee-free legs, for disclosed freeze or seizure powers, for SCU-conformant upgrades, for signing its factory contracts with its admin (INV-45), and for its visibility model: who signs and observes its holdings, allocations, cancels and settlements, and whether any of those parties publishes what it sees. The outcome is a per-instrument privacy statement that the venue publishes to traders; an instrument whose registry makes reserves, pending orders or counterparties visible beyond the venue is listed only with that statement (review M-01). The policy also states whether LP tokens of the venue's own pools may be listed as instruments (OFF-36). Complements INV-7, INV-8, INV-45. **Test:** a conformance and visibility script run against each registry on LocalNet before listing.

### OFF-21: dvv actions are consortium-approved, externally signed, never automated by the operator
**Owner:** `dvv` consortium. Pool acceptance, fee updates, factory rotation (INV-45) and the delegation's issuance and revocation (INV-47) are prepared as externally signed transactions and approved by the consortium's process; the operator backend holds no `dvv` signing authority and submits only the delegation choices (INV-2). Protects INV-1, INV-3, INV-47. **Test:** operator credentials cannot produce a `dvv` signature.

### OFF-22: Operator replacement follows a drained, atomic procedure
**Owner:** `dvv` consortium and backend. Replacement: pause intake (OFF-23); keep every pending request (INV-49); `dvv` revokes the delegation, issues the successor's and replaces each pool's configuration and state with identical successors observed by the new operator (INV-47, INV-51); the new operator receives the existing grant cids and any required disclosures (INV-50) and resumes the queues in their original order; the backend re-keys its party configuration; the old operator's credentials are revoked. `Pool` is not recreated and reserves are untouched. The consortium commits to a replacement SLA, since LP exits wait on it (INV-63). **Test:** LocalNet rehearsal of the procedure with a pending request on each path.

### OFF-23: Pause is a backend function that stops intake, not recovery
**Owner:** backend. A paused pool accepts no new requests and submits no new settlements; in-flight batches finish; cancels and deadline recoveries stay available; the halt status is published to traders. Pause exists only in the backend (decision 2026-11-19): there is no on-ledger pause flag, so the ledger does not block a settle submitted while paused; the control is that the backend is the only submitter of venue flows (INV-2, OFF-12). **Test:** paused pool rejects requests and still allows recovery; no `paused` field exists on any template.

### OFF-36: LP-token transfer policy is an adopter decision, stated with the pool's compliance policy
**Owner:** adopter (venue governance). LP tokens are ordinary registry holdings and the venue's contracts do not restrict their transfer. An adopter that runs permissioned pools decides, and documents beside the pool's compliance policy, whether the LP registry ships a transfer factory at all, restricts settlement to `dvv` as executor, or leaves LP tokens freely transferable; whether LP tokens may be listed as instruments in other pools (OFF-20); and, if the LP registry ships a freeze or seizure capability, that this is a power of the venue itself and is disclosed as such. The reference implementation ships the permissive default and documents this choice (review M-06, L-07). **Test:** the deployment checklist records the chosen policy.

### OFF-37: The operator seeds every pool through its proposal
**Owner:** venue operator organization, backend and `dvv` tooling. Before proposing, the operator organization locks the seed from any party of its choosing, the operator party itself included (INV-16, r10): the backend prepares, and the seed provider's wallet signs, the base and quote deposit allocations of INV-24, at the price the operator chooses and with at least the venue's documented minimum seed, with a deadline long enough for the consortium's review; the proposal then names the seed provider, the seed terms and the two allocations. The backend refuses to propose below the minimum and `dvv`'s tooling re-checks it before accepting, as for OFF-19. Acceptance settles the seed and locks it (INV-34): the organization forfeits the seed as its listing contribution and never receives LP for it, so a pool is listed only funded, keeps its price anchor for life, and no grant can precede the seed. If `dvv` rejects the proposal, the operator withdraws it or the seed's deadline lapses, the seed provider recovers after the deadline (INV-32) and the backend marks the proposal lapsed, so the seed's deadline should be no longer than the review needs. Replaces the first-deposit special terms with an operator obligation and answers the dust-pool risk of review L-03. **Test:** a proposal below the minimum is refused by the backend; acceptance settles and locks the seed and lists the pool; rejection leaves the seed locked until its deadline.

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
**Owner:** adopter. The venue ships no auditor. It provides the means for one to exist: observation-mode hosting of `dvv` (OFF-24), documented metadata keys and reason codes, receipts naming the consumed state (INV-61), choice results listing skipped requests (INV-64), batch `meta` for no-confirmation exclusions (INV-56) and retained signed quotes (OFF-31). An adopter that appoints an auditor builds its own observability on those means: replaying each batch's curve and comparing the outputs paid with the reference (INV-53), checking fills against signed minima, checking arrival order against the ledger order of allocations (OFF-11), reconciling exclusions (OFF-15), comparing signed quotes with cited states under a policy that allows for intervening batches (INV-62), and comparing LP holdings with `lpTokenSupply` (INV-33). The venue assumes such an auditor detects and escalates and cannot block. **Test:** none in this app beyond INV-60's reconstruction script, which shows the means exist.

### OFF-29: Activity and history show settled only with a receipt
**Owner:** backend and frontend. A request is shown as settled only when its receipt exists; as skipped only when a choice result lists it; as cancelled only when the cancel committed; as expired only after the deadline passed on ledger time; expected versus actual amounts come from the receipt's outcome. Complements INV-25, INV-60, INV-64. **Test:** UI status derived purely from ledger records.

---

## Existing Invariants (Extension Mode)

Baseline: HEAD 1871511 on `feat/daml-liquidity`. Extension: the uncommitted working tree of 2026-11-18, the decisions of 2026-11-19 that turn the operator from fixed to replaceable, the design-review items applied in revision 3, and the second round of decisions applied in revision 4.

### Preserved
- INV-1, INV-2, INV-4, INV-9, INV-11, INV-12, INV-14, INV-16, INV-20, INV-31: creation, configuration and access invariants of `PoolFactory.daml` and `Pool.daml`.
- INV-22, INV-23, INV-26, INV-27, INV-32 (registry side): allocation binding, LP delivery and consumption rules in `Lib/Tokens.daml` and `Lib/Liquidity.daml`.
- INV-35, INV-36, INV-40, INV-41: the liquidity math.

### Modified
- INV-13: `PoolState.ensure` requires both holdings and a positive supply; the withdrawal bound keeps the supply at or above `Pool.lockedSupply` (r7).
- INV-21: backing validated at batch start and end; one holding per reserve asserted after each move; stated as "reserves change only through settled legs" (r3).
- INV-6, INV-41: single holding per asset on requests (keeping one holding is the trader's own affair, no invariant); full-amount, no-successor settlement extended to swaps (r3).
- INV-32: recovery no longer passes through a `PoolAccess` choice.
- INV-37, INV-40: two-value rounding type; exact ratio bound; explicit initial root bound; swap rows (r3).
- INV-2, INV-15, INV-44, INV-46: the operator is now "the current operator" rather than a lifetime constant (decision of 2026-11-19), which the code does not yet implement; see INV-47 to INV-51 and the Step-Back Suggestion.
- INV-7, INV-8, INV-19, INV-25, INV-29, INV-34, INV-38, INV-39, INV-45, INV-54, INV-55, INV-58: reworded or extended in r3 from the design review (Revision Log).
- r4 (second round): INV-2 (delegation, no `dvv` submission), INV-12, INV-14, INV-24, INV-34, INV-37, INV-38 (no `initialRatio`; operator seed), INV-20 (configured maximum), INV-22 (metadata by key), INV-25, INV-15, INV-17, INV-18, INV-64 (any per-request failure skips), INV-35, INV-36 (stated in English), INV-52, INV-53, INV-54 (operator-attached output, fee-exclusive check), INV-56 (per-request settlement ids), INV-62, INV-60 (auditor not implemented), INV-47, INV-48, INV-51 (delegation shape). The existing batch rollback tests (`test_deposit_batch_skips_below_min_lp`, `test_withdrawal_batch_skips_below_min_payout`) assert behaviour r4 reverses and are re-targeted by the tests stage.
- r5 (third round): INV-7 (operator observes `PoolState`), INV-8 (registry confirmed), INV-9 and INV-11 (`Pool` keeps its operator field, informational after a handover; r6), INV-13 (funded only), INV-14, INV-16, INV-24, INV-28, INV-31, INV-34, INV-38 (seed settled inside acceptance), INV-18 (registry deadline not relied on), INV-47, INV-48, INV-49, INV-51 (handover keeps requests and replaces configuration and state), INV-56, INV-58, INV-62, INV-64 (keys, codes, formats, result shape), INV-46 (CI gate). OFF-11, OFF-14, OFF-17, OFF-22, OFF-31, OFF-35, OFF-37 follow. `test_acceptance_seeds_and_locks_pool` and the initial-deposit scripts are replaced by seed-in-acceptance scripts.

### New
- INV-15 (settlement-time grant check), INV-3, INV-5, INV-7, INV-8, INV-10, INV-17, INV-18, INV-24, INV-27, INV-28, INV-29, INV-30, INV-33, INV-42, INV-43, INV-45, INV-46 (stated for the first time in revision 1).
- INV-47 to INV-60 and OFF-1 to OFF-29 (revision 2: operator handover, swaps, cancel, auditability, off-chain).
- INV-61 to INV-64 and OFF-30 to OFF-36 (revision 3: verifiable reserves, signed quotes, LP exit liveness, skip-and-requeue; disclosed state with quotes, quote retention, trader-set tolerance, market-referenced LP bounds, pre-flight and requeue, retry cap, LP-token policy).
- OFF-37 (revision 4: operator seed). Removed in revision 4: OFF-9 (holding consolidation is the trader's own affair).

## Invariant Coverage Matrix

### On-chain

| Function | Invariants | Enforcement | Existing tests |
|---|---|---|---|
| `PoolFactory_ProposePool` | INV-1, INV-5, INV-14, INV-16, INV-24, INV-29, INV-48 | controller operator; `requirePoolSettings`; seed fields | `test_proposal_checks_settings_and_seed` |
| `PoolProposal_Accept` | INV-1, INV-5, INV-11 to INV-14, INV-16, INV-18, INV-22, INV-24, INV-28, INV-29, INV-31, INV-34, INV-37, INV-45 | controller `settings.dvv`; factory fetch; `validateToken`; seed settlement without mint; `Pool.lockedSupply`; funded `PoolState` | `test_acceptance_checks_factory_tokens_deadline`, `test_acceptance_seeds_and_locks_pool` |
| `PoolProposal_Reject`, `PoolProposal_Withdraw` | INV-24, INV-31, INV-66, INV-67 | consuming; controllers; no contract read or exercised | `test_rejection_and_withdrawal_leave_seed_until_deadline`, `test_rejection_survives_recovered_seed`, `test_reject_runs_no_seed_code` |
| `Pool.ensure` | INV-11, INV-34 | creation-time structure; `lockedSupply > 0` | none (add) |
| delegation choices, revocation and handover (target) | INV-1, INV-2, INV-5, INV-47 to INV-51, INV-58, INV-63 | signatory dvv; controller operator; consuming revoke; `PoolFactory`, `PoolConfig` and `PoolState` replaced at handover | `Delegation` (5) |
| `Pool_SettleSwaps` (stub → target) | INV-2, INV-5, INV-8, INV-15 to INV-22, INV-25, INV-27, INV-28, INV-37, INV-39 to INV-41, INV-43, INV-44, INV-52 to INV-57, INV-60, INV-61, INV-64 | `settleBatch` → swap settler | `SwapTests` (4) |
| `Pool_SettleDeposits` | INV-2, INV-5, INV-8, INV-15 to INV-25, INV-27, INV-28, INV-33 to INV-35, INV-37 to INV-41, INV-43, INV-44, INV-60, INV-61, INV-64 | `settleBatch` → `settleDepositRequest` | `LiquidityTests` (8), `SettlementChecks` (10) |
| `Pool_SettleWithdrawals` | INV-2, INV-5, INV-8, INV-15 to INV-23, INV-25, INV-27, INV-28, INV-33, INV-36 to INV-41, INV-43, INV-44, INV-60, INV-61, INV-63, INV-64 | `settleBatch` → `settleWithdrawalRequest` | lifecycle, batch, limits, terms, expiry scripts |
| `VenueDelegation_CancelRequest`, `Pool_CancelRequest` | INV-5, INV-6, INV-15, INV-18, INV-43, INV-58, INV-59, INV-66, INV-67 | delegation authority; `cancelAllocations`: admin pinned to the pool's token admins and among the signatories, settlement id check | `test_swap_cancelled_or_recovered`, `test_deposit_batch_skips_below_min_lp`, `test_withdrawal_batch_skips_below_min_payout`, `test_cancel_refuses_foreign_allocation` |
| `VenueDelegation_AdoptPools`, `adoptPool` | INV-1, INV-47, INV-51, INV-65 | controller dvv; identical successors | `test_adopt_recovers_pool_omitted_from_handover` |
| `PoolConfig.ensure`, `PoolConfig_Update` | INV-1, INV-12, INV-44, INV-45 | `ensure`; `eInvalidFee`; consuming; factory re-validation (target); `initialRatio` removed (target) | `test_fee_update_dvv_only`, `test_fee_update_rejects_invalid_fees` |
| `PoolConfig_GetPool` | INV-5, INV-9 | controller operator; authority match | `test_get_pool_operator_only`, `test_get_pool_rejects_wrong_dvv` |
| `PoolState.ensure`, observer, disclosure | INV-7, INV-13, INV-36, INV-53, INV-61 | funded-only structure (target); observer operator (target); disclosed-contract authentication | `test_acceptance_seeds_and_locks_pool`, `test_pool_state_hidden_from_traders` |
| `PoolAccess` (create) | INV-4, INV-30, INV-50 | signatory `dvv` | `test_access_granted_by_operator_used_by_trader` |
| `PoolAccess_RequestSwap` (stub → target) | INV-4 to INV-7, INV-15 to INV-18, INV-22, INV-26, INV-39, INV-41, INV-42, INV-43, INV-52, INV-62 | `loadPool`; swap request | `Onboarding` (3) |
| `PoolAccess_RequestLiquidityDeposit` | INV-4 to INV-7, INV-15 to INV-18, INV-22, INV-26, INV-39, INV-41, INV-42, INV-43, INV-62 | `loadPool`; `requestDeposit` | `Onboarding`, `test_deposit_terms_rejected_at_request`, lifecycle |
| `PoolAccess_RequestLiquidityWithdrawal` | same as deposit | `loadPool`; `requestWithdrawal` | `Onboarding`, `test_withdrawal_terms_rejected_at_request`, lifecycle |
| `loadPool`, `checkAccess` | INV-9, INV-10, INV-15, INV-48, INV-50 | mismatch assertions; grant fetch | access scripts |
| `loadConfig`, `loadConfigAndState` | INV-9, INV-10, INV-19 | mismatch assertions; cid addressing | `test_stale_or_foreign_state_rejected` |
| `validateBatch` | INV-20, INV-27 | size and uniqueness | `test_batch_shape_validated` |
| `validateBacking`, `holdingAmount` | INV-21, INV-28, INV-41 | holding fetch and equality on the recorded cids | `test_forged_state_rejected`, `assertBacking` |
| `settleBatch`, `settleRequests` | INV-8, INV-15, INV-16, INV-25, INV-28, INV-60, INV-61, INV-64 | fold; receipts with state cid (target); skip list (target); one state replacement | batch and receipt scripts |
| `settleDepositRequest` | INV-17, INV-24, INV-33 to INV-35, INV-38, INV-39, INV-64 | term re-validation; amounts; per-request checks before registry calls | `LiquidityTests`, `test_ratio_bounds_enforced_at_settlement` |
| `settleWithdrawalRequest` | INV-17, INV-33, INV-36, INV-39, INV-64 | term re-validation; amounts; per-request checks before registry calls | `test_withdrawal_limits_supply_and_dust`, `test_rounding_favours_pool` |
| swap settler (target) | INV-17, INV-52 to INV-57, INV-64 | the output computed from the curve and its checks (`minOut`, positivity); two `settleAsset` moves | none |
| `requestDeposit`, `requestWithdrawal`, swap request (target) | INV-6, INV-16, INV-17, INV-18, INV-22, INV-32, INV-39, INV-49, INV-52, INV-62 | `requireTraderDistinct`; validation; allocation specs with metadata keys | `Onboarding`, `SettlementChecks` |
| `depositAmounts`, `validateDepositAmounts` | INV-34, INV-35, INV-37, INV-38, INV-39 | pure math plus limit checks | clamp, rounding, precision scripts |
| `withdrawalAmounts` | INV-36, INV-37 | pure math | `test_rounding_favours_pool` |
| swap check and reference math (target) | INV-37, INV-40, INV-53, INV-54 | wide helpers; `mulDiv` with floors | none |
| `settleMint`, `settleBurn` | INV-3, INV-11, INV-22, INV-23, INV-33 | mint/burn account allocations; delivery checks | `test_liquidity_lifecycle_mints_refunds_burns` |
| `settleAsset`, `allocate`, `settlePair`, `checkAllocation` | INV-3, INV-6, INV-21, INV-22, INV-27, INV-45, INV-57, INV-59 | field comparison, metadata by key (target); `Settled None`; `singleHolding`; recorded-cid inputs only | `test_settlement_checks_terms_and_authority`, lifecycle |
| `depositId`, `withdrawalId`, swap id, `poolSettlement`, `minimumMetadata` | INV-22, INV-49, INV-52, INV-60, INV-62 | term encoding; `cid = poolCid`; `executors = [dvv]`; metadata keys | `test_settlement_checks_terms_and_authority` |
| `validateToken` | INV-14, INV-45 | admin equality via public fetch | `test_acceptance_checks_factory_tokens_deadline` |
| `liquidityRatio`, `mulDiv`, wide helpers, `integerSquareRoot`, `initialLpSupply` | INV-37, INV-40 | guards and exact arithmetic | `MathTests` (6) |
| `quantized`, `validFee` | INV-12, INV-41 | floor-equality checks | precision and fee scripts |
| `LiquidityReceipt`, `SwapReceipt` (target) | INV-1, INV-8, INV-25, INV-60, INV-61 | signatory dvv; observers operator and trader; consumed state cid (target) | `test_receipts_record_each_settlement` |

### Off-chain, by user story

| User story (docs/user-stories.md) | Off-chain invariants | On-chain counterpart |
|---|---|---|
| Request onboarding; Onboard users | OFF-1, OFF-2, OFF-3, OFF-24 | INV-4, INV-15, INV-30 |
| Request pool creation (with seed); Track; Review proposals | OFF-19, OFF-20, OFF-21, OFF-36, OFF-37 | INV-14, INV-16, INV-24, INV-29, INV-31, INV-34, INV-45 |
| View pools | OFF-4, OFF-6, OFF-30 | INV-7, INV-61 |
| Request a swap | OFF-5, OFF-7, OFF-8, OFF-10, OFF-30, OFF-31, OFF-32 | INV-52, INV-22, INV-55, INV-61, INV-62 |
| Recover an expired swap / liquidity allocations | OFF-18 | INV-32 |
| Run settlements; Review a batch before dispatch | OFF-11 to OFF-16, OFF-25, OFF-26, OFF-34, OFF-35 | INV-20, INV-24, INV-25, INV-55, INV-56, INV-64 |
| Receive funds back after rejection | OFF-17, OFF-13, OFF-35 | INV-58, INV-59 |
| Request to provide / withdraw liquidity; Watch the position | OFF-5, OFF-7, OFF-8, OFF-10, OFF-4, OFF-30, OFF-31, OFF-32, OFF-33, OFF-37 | INV-34 to INV-39, INV-61, INV-62, INV-63 |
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
- Design-review items not applied by the dev's choice (2026-11-19): reason-code sensitivity wording (M-01), `dvv` party governance and registry-package vetting statements (L-07), related-party disclosure and post-batch price publication (M-05), a consortium-member pause and a delegation expiry (M-04; the on-ledger pause is now rejected by decision), a bad-operator incident playbook (M-04 comment). Settled in r4 instead: settlement ids are per request (L-05 comment, INV-56) and the minimum seed is the operator's obligation (L-03, OFF-37).

## Dev Notes

Sync from the tests stage (2026-11-23, approved by the dev): the "Test:" lines of INV-1, 6, 8, 11, 13, 14, 18, 21, 22, 25, 26, 27, 28, 29, 30, 34, 43, 48, 50, 51, 55, 56, 58, 60, 62 and 64 now name the scripts that cover them under their `test_` names; stale prose removed (INV-25's rollback parenthetical, INV-50's folded `accessSurvivesHandover`, INV-21's helper reference); two items recorded as not expressible (INV-6's successor allocation, INV-58's unknown code). The suite is specified in `artifacts/05-tests.md`.

Dev answers of 2026-11-19, recorded in substance:
- `dvv` must be able to change the operator and all on-chain logic must follow (INV-47 to INV-51; Step-Back Suggestion).
- Invariants cover the whole app; the code that follows validates them.
- INV-29 is handled at the backend level (OFF-19). INV-3 and INV-33 are a trust assumption on the multi-hosted `dvv`. INV-45: factories move to configuration. INV-8: agreed; the venue adds no visibility and cannot affect the registry.
- Traders cannot observe `PoolConfig` directly; disclosure stays the model (INV-7, OFF-5).
- Off-ledger code comes later; off-chain invariants are the specification for it (Part B).
- Economic invariants confirmed. `initialRatio` matters only for the first deposit.
- Swap recovery needs no grant; the trader withdraws after the deadline (user story updated).
- Error convention stays `assertMsg` with Text constants.
- Design review applied as authorized: items 1 to 9, 11, 12, 14, 18, 20, 21 (as skip-and-requeue), 23 to 26, 29 of the proposal list; the rest left for a later revision (Out of Scope).

Second round of dev answers (2026-11-19), applied in r4:
- The submitting participant must not host `dvv` with submission rights; `dvv`'s authority is granted through a delegation contract so `dvv` does not sign every batch (INV-2, INV-47; Step-Back resolved as option B).
- INV-62: the quoted reserves will not equal the state at settlement when other batches ran in between; the check is a trust assumption on the auditor, not a strict comparison. Metadata is never required to be exactly equal at runtime (INV-22).
- INV-20: no fixed batch size in the invariant, only a configured maximum and the no-duplicates rule.
- The operator makes the first deposit instead of special first-deposit terms: no `initialRatio`, no clamp; the seed takes its amounts in full (INV-12, INV-14, INV-24, INV-34, INV-37, INV-38, OFF-37).
- INV-52: any output at or above `minOut` is acceptable; the executor attaches the leg after computing it; the pool checks rather than recomputes (INV-52 to INV-54). Reversed in r12: the pool computes the output.
- INV-25 and others: one failing request never fails the batch; it is discarded and re-picked by the backend; pre-flight keeps batches from failing; only unexpected errors abort (INV-64, OFF-34, OFF-35).
- INV-35 in English, not a copy of the code; invariants are written to produce tests.
- INV-53 checked against the review findings: see the answer in the final message of 2026-11-19 (L-04 rounding and the fee-exclusive bound are the operative parts).
- OFF-9 deleted: keeping one holding is the user's own affair.
- Pause is backend-only; no on-chain pause (OFF-23).
- Settlement-id question settled for the easiest shape: per request (INV-56).
- L-03 handled without contradiction: reserves change only through settled legs, stray holdings are never counted and no choice reconciles them (INV-21), the locked seed bounds share value and anchors the price (INV-34, r7), and the dust-pool policy is the operator's minimum seed (OFF-37).
- The auditor is not implemented: it may exist, the venue provides the means, and it builds its own observability (INV-60, OFF-28, INV-62).

Third round of dev answers (2026-11-19), applied in r5:
- Pending requests are kept across a handover (INV-49, OFF-17, OFF-22).
- The OpenZeppelin CIP-0112 registry keeps each trader's settlement separate, no leaks (INV-8 confirmed).
- Whether a registry asserts the deadline at settlement depends on the registry the adopter picks; the venue does not rely on it (INV-18).
- The reason codes, the exclusion key, the signed-quote format and the skip result shape were left to me and are defined in INV-58, INV-56, INV-62 and INV-64.
- The seed is settled in `PoolProposal_Accept` (INV-13, INV-24, INV-28, INV-31, INV-34, OFF-37); no empty pool ever exists.
- `upgrades:` and `dpm upgrade-check` go into CI from the first released DAR (INV-46, OFF-27).
- `PoolState` has `venueOperator` as observer (INV-7); the handover therefore replaces it, and `PoolConfig`, with identical successors (INV-51).
- Factory and `PoolConfig` under the delegation: left to me to propose. My proposal (fold the factory into the delegation, drop the operator from `Pool`) was rejected on 2026-11-19: the factory stays a separate template replaced at handover, and `Pool` keeps its shape (r6).

Fourth round of dev answers (2026-11-20), applied in r7:
- What stops the operator's organization from withdrawing its seed and emptying the pool: nothing did, the provider held ordinary shares. Decision: the seed raises `lpTokenSupply` but mints no LP; it is the pool's locked supply, recorded as `Pool.lockedSupply`, and withdrawals are bounded by the circulating supply above it (INV-13, INV-24, INV-33, INV-34, INV-36, OFF-37). The fixed `minimumLiquidity` tranche is removed as redundant; the seed needs two allocations, not three, and its receipt carries `LiquiditySeeded`.

On the disclosure question (INV-61): disclosure lets the trader verify authenticity, because the contract id commits to the payload and the participant validates a disclosed contract before use; it does not prove the state is still current. The on-ledger bounds cover the gap at settlement, and the consumed state cid on the receipt lets the trader check afterwards which state their request was priced on.

On `upgrades:` and `dpm upgrade-check`: `upgrades:` in `daml.yaml` names the previous version's DAR, and `dpm build` then type-checks the new package against it under the Smart Contract Upgrade rules (fields only appended as `Optional`, no removed fields, choices or constructors, no key added or removed, templates and interfaces kept). `dpm upgrade-check` takes a set of DARs and runs the same compatibility validation a participant performs when a DAR is uploaded, without needing a running participant; docs/dex.md § Smart Contract Upgrade Process prescribes `--both` to check the lineage in both directions. Check `dpm upgrade-check --help` on 3.7.1 for the exact flag before wiring it into CI.

## Open Questions

None. The last one, folding `PoolFactory` into the delegation and dropping the operator from `Pool`, was rejected by the dev on 2026-11-19: the factory stays a separate template replaced at handover, and `Pool` keeps its shape (INV-9, INV-11, INV-47, INV-51, Revision Log r6).

## Step-Back Suggestion (Resolved 2026-11-19)

**Target stage:** design
**Resolution:** the dev chose option B, the delegation contract, together with the rule that `dvv` never signs a batch and that no participant submits as `dvv` for venue flows (INV-2). It matches docs/dex.md § 4.2 and makes "dvv's authority is reachable only through the delegation" literally true.
**What the code-draft stage implements:** a `dvv`-signed delegation naming the operator (observer), with nonconsuming choices controlled by the operator for settling swaps, deposits and withdrawals and for the early cancel, plus a consuming `dvv` revocation; `Pool`'s settle and cancel choices take `venueOperator : Party` as a choice argument and keep `controller dvv, venueOperator`, so they are reachable only from the delegation (the only place `dvv`'s authority is present for these flows) and the body keeps the operator's authority for the grant fetch; `Pool` keeps its operator field and observer, which are informational after a handover; `PoolFactory`, `PoolConfig` and `PoolState` keep the current operator and are replaced with identical successors at handover (INV-51); `PoolAccess` keeps the operator as signatory, so grants are per operator (INV-50); `PoolConfig` drops `initialRatio` (INV-12); `PoolProposal` carries the seed and acceptance settles it (INV-24). `Pool` is never recreated, pending allocations survive and are kept across the handover (INV-49), and the tests of INV-2 and INV-47 to INV-51 replace `settlementNeedsDvvAndOperator`.
**Previously recorded alternative (not chosen):** option A, the operator as a variable `PoolConfig` field with the settle choices moved onto `PoolConfig`; per-pool handover, no new template.

## Revision Log

- **r12 (2026-12-20, PR #128):** the pool computes each swap's output. Once swaps settle in batches, an output the backend computed off ledger for a later swap is wrong whenever the pool skips an earlier swap the backend expected to settle, for example at a deadline that passes between the two, and the pool accepted any output between `minOut` and the reference. `SwapBatchRequest` drops `amountOut`, `settleSwapRequest` pays `calculateSwapOutput` on the live reserves, `swapOutputSkip` keeps `OutputNotPositive` and `BelowMinOut`, and `SkipReason` drops `OutputOffCurve`. The backend's dry run only predicts skips; a swap whose input would overflow a reserve is deferred like any other and then cancelled with `limit`, never submitted. INV-37, INV-52 to INV-56, INV-58, INV-64, OFF-28 and OFF-34 follow (`test_swap_output_bounded`).
- **r11 (2026-12-16, PR #108):** `PoolProposal_Reject` exercises no seed allocation (finding H-02): a proposal needs only its writer's signature and names its own token admins, so the admin pin of INV-67 cannot vouch for its seed. A rejected seed returns at its deadline, as after a withdrawal, and rejection succeeds after the provider has recovered the seed (finding M-05). INV-24, INV-31, INV-66, INV-67 and OFF-37 follow; INV-58 drops the `rejected` code and `seedAdmins` is removed. Coverage rows updated.
- **r10 (2026-11-20, dev's code pass):** two dev decisions. Any party may lock a seed, the operator and `dvv` included: the seed-provider sentence of INV-16 is reversed, INV-24 and OFF-37 follow, `requireSeed` and `PoolProposal.ensure` drop the distinctness check (`test_seed_locked_by_any_party`). Added INV-67: an allocation is cancelled only if its reported admin is one of the pool's token admins and signed it, because `Allocation_Cancel` runs the implementation's code with `dvv`'s authority; PR #49's check compared the reported admin with the signatories only, which a self-signed foreign template passes (probe). The pin lives in `cancelAllocations`, used by `Pool_CancelRequest` (three admins) and `PoolProposal_Reject` (two admins); INV-58 and INV-66 cite it; `dvv` tooling's review of factory cids is recorded as a consumer obligation. Coverage row for the cancel updated; the suite is 52 scripts (`PoolCreation` 5, `ForeignAllocations` 1).
- **r9 (2026-11-20):** Grants issued through `VenueDelegation` are signed by `dvv` and keep their cids across operator replacement (INV-50), superseding the per-operator grants recorded in the Step-Back Suggestion.
- **r8 (2026-11-20, code-stage review pass):** every on-chain invariant the code stage implemented is tagged implemented; INV-3, INV-29, INV-33, INV-46, INV-62 and INV-63 keep their tags. Added INV-65 (no pool is stranded by a handover: `VenueDelegation_AdoptPools`, and the handover no longer requires listed pools to name the outgoing operator) and INV-66 (the seed can be returned only by the DVV or its provider). INV-9 restated: the operator comparison is gone and `PoolConfig_GetPool` lends the fetch authority to a trader's request. INV-47 notes that single-delegation is a tooling obligation. Enforcement lines now name the skip reasons that replaced the settlement-time error constants (INV-10, INV-15, INV-18, INV-33 to INV-36, INV-38, INV-39, INV-55). Test names updated to the rewritten suite (50 scripts, all passing): `PoolCreation` (4), `Delegation` (5), `LiquidityTests` (8), `SettlementChecks` (12), `SwapTests` (4), `PoolComponents` (5), `Onboarding` (3), `MathTests` (9).
- **r7 (2026-11-20):** the dev asked what stops the operator's organization from withdrawing its seed and emptying the pool; nothing did. The seed is now locked, never minted: acceptance raises `lpTokenSupply` by the root of the seed's product and records it as `Pool.lockedSupply`; withdrawals are bounded by the circulating supply above it; `minimumLiquidity` and the seed's LP receipt allocation are removed; the seed receipt carries `LiquiditySeeded`. Edited INV-11, INV-13, INV-14, INV-24, INV-33, INV-34, INV-36, INV-46, OFF-37, the authorization table and the coverage matrix. Code-stage notes: on INV-25, a batch in which every request is skipped leaves the state in place; on INV-52, `minOut` rides on the output (receiving) allocation, consistent with the liquidity minima; on INV-54, the bound is checked as `amountOut <= reference output` computed with `mulDiv`, which is equivalent to the fee-exclusive inequality for an output on the token grid and avoids forming a product of two reserves. No open questions remain.
- **r6 (2026-11-19):** the dev rejected the proposal of r5's open question. `PoolFactory` stays a separate `dvv`-signed template and is replaced at handover with the delegation, `PoolConfig` and `PoolState` (INV-1, INV-5, INV-47, INV-48, INV-51); `Pool` keeps its operator field and observer, which carry no authority after a handover because `Pool` is never recreated (INV-9, INV-11); the seed's settlement `cid` is the factory (INV-14, INV-24); INV-31 back to the factory. No open questions remain.
- **r5 (2026-11-19):** answers to the r4 open questions. Pending requests kept across a handover (INV-49, OFF-17, OFF-22). OpenZeppelin registry confirmed for INV-8. Registry deadline behaviour not relied on (INV-18). Cancel reason key and seven codes (INV-58, OFF-14, OFF-35), exclusion key (INV-56), signed-quote key, format and retention (INV-62, OFF-31), skip result shape with `SkipReason` and per-request `RequestOutcome` (INV-64). Seed settled inside `PoolProposal_Accept`: INV-13 funded-only, INV-24 rewritten, INV-28, INV-31, INV-34, INV-38, INV-14, INV-16, OFF-11, OFF-37; the `PoolProposal` carries the seed; rejection returns it. CI gate recorded (INV-46). `PoolState` observed by the current operator (INV-7) and replaced with `PoolConfig` at handover (INV-51, INV-1, INV-28). Proposed and recorded as the single open question: fold `PoolFactory` into the delegation and drop the operator from `Pool` (INV-9, INV-11, INV-47, Step-Back). Coverage matrices and the INV-5 table updated.
- **r4 (2026-11-19):** second round of dev decisions. INV-2 rewritten: `dvv`'s authority reaches settlement only through a delegation contract, the operator submits alone, no participant hosts `dvv` with submission rights for venue flows; INV-47, INV-48, INV-51, INV-26, INV-44, INV-58, OFF-21, OFF-22, OFF-24 and the Step-Back Suggestion (resolved as option B) follow. Operator seed replaces the first-deposit special terms: INV-12 and INV-14 drop `initialRatio`, INV-24 and INV-34 rewritten, INV-37 rows, INV-38, OFF-4, OFF-11, new OFF-37. INV-20 states a configured maximum, not 20. INV-22 compares fields individually and metadata by key, never as a whole. INV-52 to INV-54: the operator attaches each swap's output; the pool checks `minOut`, positivity and the fee-exclusive constant-product bound and does not recompute; INV-53 becomes the reference computation. INV-64 widened: any per-request failure skips the request; only pool-level checks, archived contracts and registry failures abort; INV-15, INV-17, INV-18, INV-25, OFF-34, OFF-17, OFF-35 follow. INV-35 and INV-36 restated in English. INV-56 settles per-request settlement ids. INV-62 reduced to attribution, with the comparison a trust assumption on the auditor; INV-60 and OFF-28 state that the auditor is not implemented and builds its own observability. OFF-9 removed. OFF-23 and Out of Scope state that pause is backend-only. Open Questions renumbered (pause question removed; seed shape and delegation details added). Coverage matrices updated.
- **r3 (2026-11-19):** design-review items applied as authorized. Edited INV-3 (key holders), INV-6 (full-amount, no-successor settlement for swaps), INV-7 (reserves not secret, no on-ledger observer status only), INV-8 (venue adds no cross-trader leak; registry outside control), INV-19 (pool addressed by cid, never by key), INV-21 (reserves change only through settled legs; stray holdings never counted), INV-25 and INV-27 (skip list), INV-29 (both instrument orders), INV-34 (minimum tranche rationale re-based), INV-37 (swap rows, exact-output row), INV-38 and INV-39 (LP bounds as the M-03 answer), INV-45 (factories in configuration, never per batch, admin-signed factories), INV-52 (`amountIn` from funding, no next-iteration funding), INV-54 (booked-reserves form), INV-55 and INV-58 (trader's own `minOut` the only threshold; skip and requeue; cancel after the cap), INV-60 (order from ledger, state cids, quote hashes). Added INV-61 (served reserves verifiable by disclosure; receipt state cid), INV-62 (signed quotes in metadata), INV-63 (LP exit liveness bounded by operator replacement), INV-64 (skip on ledger, requeue off ledger). Edited OFF-10, OFF-11 (ledger order, cut-off rule), OFF-15, OFF-17 (requeue, cancel after cap), OFF-19 (both orders), OFF-20 (visibility check, per-instrument privacy statement, admin-signed factories, LP-token listing), OFF-22 (SLA), OFF-25, OFF-28, OFF-29. Added OFF-30 to OFF-36. Removed the Out of Scope note that the review was unavailable; listed the review items not applied.
- **r2 (2026-11-19):** whole-app scope. Added INV-47 to INV-60 (operator handover, swap request and settlement, cancel, auditability) and Part B (OFF-1 to OFF-29). Status tags on every on-chain invariant. INV-29 delegated to the backend (OFF-19); INV-3 and INV-33 marked trust assumptions; INV-7 answers the "observe PoolConfig directly" question; INV-45 carries the proposed fix; INV-12 notes `initialRatio` is first-deposit-only; INV-46 explains the build gates. Removed the resolved question on `initialRatio`. Added the Step-Back Suggestion on the handover design.
- **r1 (2026-11-19):** initial extraction from the liquidity branch, 46 invariants.
