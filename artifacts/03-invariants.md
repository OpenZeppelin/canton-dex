---
stage: invariants
project: canton-dex
mode: extension
extends: app/contracts/daml (HEAD 1871511 on feat/daml-liquidity plus the uncommitted working tree of 2026-11-18)
status: draft
revision: 3
timestamp: 2026-11-19
author: igingu
previous_stage: null
tags: [canton, daml, cip-0112, amm, liquidity, swap, dvv, pool-access, operator-handover, backend, design-review, sdk-3.7.1, lf-2.4]
---

# canton-dex — Invariants

## Summary

The app is a venue-operated constant-product DEX on Canton. On ledger it is a template package: one `Pool` per instrument pair signed by a multi-hosted `dvv`, a `PoolConfig` and `PoolState` beside it, a `PoolAccess` grant per trader signed by the current venue operator, a `PoolFactory`/`PoolProposal` pair for creation, and receipts. Every asset movement rides CIP-0112 V2 allocations settled inside `Pool` choices that `dvv` and the operator control together. Off ledger, a backend owned by the operator onboards traders, quotes, prepares requests, batches settlements in arrival order and returns rejected funds. The organizing principle is that authority is concentrated in `dvv`'s signature and reachable only through `Pool` choices; every number the pool pays or mints is recomputed on ledger from signed terms and reconciled against the registry holdings before and after each batch; and everything the ledger cannot enforce is stated as an off-chain invariant with a named owner.

The artifact covers the whole app, not only the liquidity branch. Each on-chain invariant carries a status: **implemented** (enforced by the current code), **target** (required by the design, by a decision recorded here, or by the M1 design review, not yet coded), or **trust assumption** (holds by the consortium's conduct, not by the ledger). Off-chain invariants are numbered `OFF-n` and are the specification for the backend, client and wallet work that follows.

Design sources (no `stage: design` artifact exists): `docs/dex.md`, `docs/user-stories.md`, `docs/contracts/flows/*.md`, the dev's answers of 2026-11-19 in Dev Notes, and the findings and comment threads of the "Canton Network M1 - #01 - Reference Implementations Design Review" (M-01 to M-06, L-01 to L-09), applied as authorized by the dev on 2026-11-19 (Revision Log).

Decisions recorded: `dvv` can replace the venue operator on ledger and every check follows the current operator (INV-47 to INV-51, Step-Back Suggestion); `poolId` uniqueness is a backend responsibility (INV-29, OFF-19); LP supply outside the pool is a trust assumption on `dvv` (INV-3, INV-33); factories move into configuration (INV-45); swap recovery needs no grant; a request that fails its signed limits is skipped by the contract and requeued by the backend (INV-64, OFF-34, OFF-35); served reserves are verifiable by disclosure (INV-61) and quotes are signed (INV-62).

---

# Part A: On-chain invariants

## Authorization & Privacy Invariants

### INV-1: Venue state carries only dvv's signature

**Category:** Authorization/Privacy — **Status:** implemented

**Statement:** `Pool`, `PoolConfig`, `PoolState`, `LiquidityReceipt` and `SwapReceipt` are signed by `dvv` alone and are created or replaced only inside `PoolProposal_Accept`, `PoolConfig_Update`, the operator-replacement choice (INV-47) and the `Pool_Settle*` choices. No other party can bring a pool, a configuration or a reserve state into existence.

**Applies to:** the five templates' `signatory` clauses; `PoolProposal_Accept`; `settleBatch`.

**Enforcement mechanism:**
- Ledger model: `signatory dvv`; `venueOperator` is only an observer.
- Test: `submitMustFail` for the operator and a trader creating each template; existing `onlyOperatorGrantsAndOnlyTraderUsesAccess`, `settlementNeedsDvvAndOperator`.

**Violation scenario:** the operator's participant forges a `PoolState` with inflated reserves and settles withdrawals against it.

**Severity:** Critical

### INV-2: Settlement needs dvv and the current operator together

**Category:** Authorization/Privacy — **Status:** implemented (operator currency: target, INV-48)

**Statement:** `Pool_SettleSwaps`, `Pool_SettleDeposits` and `Pool_SettleWithdrawals` require the authority of `dvv` and of the venue operator current at submission time. Neither alone can move reserves, mint or burn LP, or replace `PoolState`. `dvv` is multi-hosted above threshold one, so every batch is confirmed by that threshold of nodes.

**Applies to:** the three settle choices' controllers (today `controller dvv, venueOperator` from `Pool`'s field).

**Enforcement mechanism:**
- Ledger model: two controllers; the submitting participant hosts both with submission rights.
- Test: existing `settlementNeedsDvvAndOperator`.

**Violation scenario:** a compromised operator settles unilaterally, or one `dvv` host settles without the consortium.

**Severity:** Critical

### INV-3: dvv's registry powers are exercised only inside Pool choices

**Category:** Authorization/Privacy — **Status:** implemented on ledger; **trust assumption** for direct registry use

**Statement:** The pool account (`owner = Some dvv`), the LP mint account and the LP burn account are allocated only inside `Pool_Settle*` with `actors = [dvv]`. Outside the pool, `dvv` never submits registry commands against the pool account or the LP instrument. The dev confirmed the second half as a trust assumption: `dvv` is multi-hosted, so direct registry use would need the consortium to collude. Whoever holds `dvv`'s external signing keys is not bound by the pool choices; the control is the confirmation threshold across the consortium's nodes, so "partial settlement across registries is structurally impossible" holds only under that assumption (review L-07).

**Applies to:** `settleAsset` (pool side), `settleMint`, `settleBurn`, `validateToken`; `dvv` hosting and key custody policy (OFF-24).

**Enforcement mechanism:**
- Ledger model: the pool, mint and burn allocations run under the settle choice's authorizer set; `Pool.ensure` pins `lpToken.instrument.admin == dvv` and `account.owner == Some dvv`.
- Consumer obligation: the LP registry's admin choices (`TokenRules_OfferMint`) remain reachable by `dvv`; the test suite uses that path only as a fixture.
- Test: the tests stage documents that the fixture mint path is not available in production topology; the auditor monitors LP holdings against `lpTokenSupply` (OFF-28).

**Violation scenario:** the consortium mints LP outside the pool and redeems it against honest providers' reserves, or moves reserves out of the pool account (caught at the next batch by INV-21, but the value is gone).

**Severity:** Critical

### INV-4: Only the current operator grants access and only the named trader uses it

**Category:** Authorization/Privacy — **Status:** implemented

**Statement:** `PoolAccess` is created only by its `venueOperator` signatory, and its request choices are exercisable only by the `trader` it names. `readAs` does not confer the right to exercise. A grant whose signatory is not the current operator is unusable (INV-15, INV-50).

**Applies to:** `PoolAccess` signatory and `controller trader` on the three request choices.

**Enforcement mechanism:**
- Ledger model: signatory and controller clauses.
- Test: existing `onlyOperatorGrantsAndOnlyTraderUsesAccess`.

**Violation scenario:** a trader mints their own grant and bypasses KYC, or the operator locks a trader's holdings on their behalf.

**Severity:** Critical

### INV-5: Every nested action is covered by its choice's authorizer set

**Category:** Authorization/Privacy — **Status:** implemented

**Statement:** For each choice, template signatories ∪ controllers cover every `create`, `fetch` and nested `exercise` in its body. The walk is the invariant; an action outside its row fails at interpretation time.

| Choice (authorizers) | Action in body | Covering party |
|---|---|---|
| `PoolFactory_ProposePool` ({dvv, op}) | `create PoolProposal` (sig op) | op |
| `PoolProposal_Accept` ({op, dvv}) | `fetch factoryCid`; `*_PublicFetch` with `actors=[dvv]`; `create Pool`, `PoolConfig`, `PoolState` | dvv |
| `PoolAccess_Request*` ({op, trader}) | `fetch configCid` (obs op); `PoolConfig_GetPool` (controller op) → `fetch poolCid`; `AllocationFactory_Allocate` with `actors=[trader]` | op, trader |
| `Pool_Settle*` ({dvv, op}) | `fetch configCid`, `fetch stateCid`; `fetch accessCid` (sig op); `fetch` pool holdings; `fetch` trader allocations (dvv executor-observer); pool/mint/burn `Allocate` with `actors=[dvv]`; `SettleBatch` with `actors=[dvv]`; `create` receipts; `archive`/`create PoolState` | dvv, op |
| `PoolConfig_GetPool` ({dvv, op}) | `fetch poolCid` | dvv |
| `PoolConfig_Update` ({dvv}) | `create PoolConfig` | dvv |
| cancel choice (target, INV-58) ({dvv, op}) | `Allocation_Cancel` with `actors=[dvv]` | dvv |
| operator replacement (target, INV-47) ({dvv}) | consuming `create` of the successor | dvv |

**Applies to:** all public choices.

**Enforcement mechanism:**
- Ledger model: the table. A `PoolAccess` signed by a foreign operator cannot even be fetched inside `Pool_Settle*`, which is what makes INV-10 hold.
- Test: every happy-path script; existing `accessGrantMustMatchRequest` (foreign operator → `AuthorizationError`).

**Violation scenario:** a refactor moves `create LiquidityReceipt` into a trader-controlled choice; it compiles and every settlement aborts.

**Severity:** High

### INV-6: A trader's funds move only through allocations the trader signed, in full

**Category:** Authorization/Privacy — **Status:** implemented (liquidity); target (swaps, INV-52)

**Statement:** The pool never archives, transfers or allocates a trader holding. Funds are locked only by `AllocationFactory_Allocate` with `actors = [trader]` inside a `PoolAccess` choice the trader controls; locked funds move only in a settlement of that allocation, or back to the trader by cancel (INV-58) or deadline withdrawal (INV-32). Settlement takes either the computed amount within the signed budget (deposits) or the full locked amount (withdrawals and swaps), and every trader allocation settles with no next-iteration funding, so nothing remains locked and no proceeds are held back: `AllocationResult_Settled None` is asserted for the trader's allocation (review L-01).

**Applies to:** `requestDeposit`, `requestWithdrawal`, the swap request, `allocate`, `settlePair`.

**Enforcement mechanism:**
- Ledger model: `accountParties admin (basicAccount trader) == [trader]`; the registry requires the holding owner's authority.
- Runtime check: `eTraderAllocationIncomplete`; `settlePair` passes `nextIterationFunding = None` for both allocations.
- Test: existing `lifecycleMintsRefundsAndBurns`, `expiredRequestsCannotSettle`; add: operator or dvv attempting a request with a trader holding fails authorization; add for swaps: a settlement that leaves a successor allocation is rejected.

**Violation scenario:** the operator spends a trader's holding into the pool without the trader's signature, or settles a swap partially and leaves the remainder or the proceeds locked until the deadline.

**Severity:** Critical

### INV-7: Traders have no on-ledger view of reserves, and reserves are not secret

**Category:** Authorization/Privacy — **Status:** implemented

**Statement:** `PoolState` has no observers and no trader-controlled choice fetches it, so no venue contract or choice exposes reserves to a trader; a trader's request divulges only `Pool` and `PoolConfig` (instruments, account, fee, initial ratio). That is the whole guarantee. Reserves are not secret: the operator's API serves the current reserves to screened traders with every quote (OFF-4), a trader can request the current state as a disclosed contract and verify it (INV-61), and for an instrument whose registry publishes its own stakeholder data, reserves and legs may be readable by third parties, which is a property of that registry stated per instrument by the listing policy (OFF-20). There is no way for a trader to observe `PoolConfig` from their ACS: observers are template fields, so "direct" observation would mean an observer list on `PoolConfig` or copying the values into every `PoolAccess`; both broadcast every fee change to every trader and are rejected. Disclosure stays the model (OFF-5).

**Applies to:** `PoolState` observer set; `loadPool`.

**Enforcement mechanism:**
- Privacy scope: `PoolState` stakeholders = {dvv}; `PoolAccess_Request*` informees = {op, trader}.
- Test: after a batch, `query @PoolState trader` and `queryContractId trader stateCid` return nothing.

**Violation scenario:** reserves move into `Pool` or `PoolState` gains traders as observers and every reserve update is broadcast on ledger.

**Severity:** High

### INV-8: The venue adds no cross-trader leak; the operator witnesses every batch

**Category:** Authorization/Privacy — **Status:** implemented for venue contracts; registry behaviour outside the venue's control

**Statement:** The venue adds no logic that reveals one trader's requests, legs, receipts or holdings to another trader: receipts have one trader observer, allocations are per trader, batch roots have no choice observers, and request choices fetch nothing that belongs to another trader. In `Pool_Settle*` the root informees are {dvv, venueOperator}, so the operator witnesses every allocation, leg and holding in the batch. What a registry reveals inside its own settlement nodes (who signs its holdings and allocations, who observes its settlements, whether it publishes) is that registry's property and outside the venue's control (review M-01); the listing policy records it per instrument (OFF-20).

**Applies to:** `settleRequests`, `settlePair`, `LiquidityReceipt`, `SwapReceipt`.

**Enforcement mechanism:**
- Privacy scope: receipt observers = {venueOperator, trader}; per-trader allocations; no choice observers on batch roots.
- Test: existing `receiptsRecordEachSettlement`; add: after a two-trader batch, `query @H.Holding alice` shows no pool-account or bob-owned holding (documents the registry's behaviour for the OpenZeppelin registry).

**Violation scenario:** a venue change adds a choice observer on the batch or copies another trader's amounts into a receipt.

**Severity:** High

### INV-9: The operator reads a pool only through a configuration that matches it

**Category:** Authorization/Privacy — **Status:** implemented

**Statement:** `PoolConfig_GetPool` returns the pool only when the pool's `dvv` and operator equal the configuration's.

**Applies to:** `PoolConfig_GetPool`, `loadConfig`.

**Enforcement mechanism:**
- Runtime check: `eConfigurationAuthorityMismatch`.
- Test: existing `operatorReadsPool`, `getPoolRejectsWrongAuthority`.

**Violation scenario:** a configuration created for another venue's pool routes requests.

**Severity:** Medium

### INV-10: Disclosure never grants authority or substitutes a counterpart

**Category:** Authorization/Privacy — **Status:** implemented

**Statement:** Any venue contract or allocation may be disclosed to anyone; using one that belongs to another pool, operator, trader or settlement is rejected by a matching check or by authorization. Secrecy is never an access control.

**Applies to:** `loadPool`, `checkAccess`, `loadConfigAndState`, `checkAllocation`.

**Enforcement mechanism:**
- Runtime check: `eConfigurationPoolMismatch`, `eAccessRequestMismatch`, `eAccessPoolMismatch`, `eAccessTraderMismatch`, `eStatePoolMismatch`, `eStateAuthorityMismatch`, `eAllocationSettlementMismatch`, `eAllocationTermsMismatch`.
- Test: existing `accessRequiresMatchingConfiguration`, `accessGrantMustMatchRequest`, `staleOrForeignStateIsRejected`.

**Violation scenario:** the operator disclosed another pool's richer `PoolState` and settles a withdrawal against it.

**Severity:** Critical

### INV-47: The current operator has one dvv-signed source of truth, changed only by dvv

**Category:** Authorization/Privacy — **Status:** target (dev decision 2026-11-19)

**Statement:** For each pool (or for the venue, depending on the design chosen in the Step-Back Suggestion) exactly one `dvv`-signed contract names the current venue operator. It changes only through a consuming choice controlled by `dvv`; the operator cannot transfer, extend or renounce its own role, and no other party can name an operator. The emergency brake of the design (`dvv` revoking the operator) is this same choice applied with no successor, or with a successor the consortium controls.

**Applies to:** the operator field on `PoolConfig` (option A) or a `VenueDelegation` contract (option B); `PoolFactory`.

**Enforcement mechanism:**
- Ledger model: `signatory dvv`, `controller dvv` on the replacement choice; consuming, so there is one current value.
- Test: operator attempts the replacement choice → authorization failure; `dvv` replaces and the old contract is archived.

**Violation scenario:** an operator whose keys leaked installs a successor it controls.

**Severity:** Critical

### INV-48: Every operator-gated action follows the current operator

**Category:** Authorization/Privacy — **Status:** target

**Statement:** Settlement, cancel, proposal, grant usage and configuration reads check the operator recorded by INV-47 at the moment of exercise. At the instant the operator changes, the previous operator can do nothing on the venue and the new one can do everything, without recreating `Pool`, `PoolState` or the LP instrument.

**Applies to:** `Pool_Settle*`, the cancel choice, `PoolFactory_ProposePool`, `loadPool`, `checkAccess`, `PoolConfig_GetPool`.

**Enforcement mechanism:**
- Ledger model: the operator is a controller resolved from the current contract (field or choice argument validated against it).
- Runtime check: `eAccessRequestMismatch` (grant's operator ≠ current); the previous operator's `PoolConfig`/delegation is archived, so its cid fails at fetch.
- Test: replace the operator; the old one fails settle, propose and cancel; the new one succeeds on the same `Pool` and `PoolState`.

**Violation scenario:** a replaced operator keeps settling batches because `Pool` still names it.

**Severity:** Critical

### INV-49: Pending requests are operator-independent

**Category:** Authorization/Privacy — **Status:** target

**Statement:** Allocations bind the executor `dvv`, the pool cid and the encoded terms, never the operator. A request created before a handover is settleable after it by the new operator, provided its trader holds a grant from the new operator (INV-50); otherwise it is cancelled (INV-58) or expires (INV-32). Reserves and LP supply are unaffected by the handover itself.

**Applies to:** `poolSettlement` (`executors = [dvv]`, `cid = poolCid`), `checkAllocation`.

**Enforcement mechanism:**
- Type system: `SettlementInfo` carries no operator.
- Test: request, replace the operator, re-grant, settle; and request, replace, no re-grant, settlement fails on the grant check.

**Violation scenario:** a handover strands every locked request until its deadline.

**Severity:** High

### INV-50: Grants are per operator

**Category:** Authorization/Privacy — **Status:** implemented check; target semantics

**Statement:** A grant signed by a former operator is unusable for requests and for settlement, because every check compares the grant's `venueOperator` with the current operator. The new operator re-grants access; KYC evidence does not transfer on ledger. Receipts record the operator that settled.

**Applies to:** `PoolAccess`, `loadPool`, `checkAccess`, `LiquidityReceipt.venueOperator`.

**Enforcement mechanism:**
- Runtime check: `eAccessRequestMismatch`.
- Test: existing `accessGrantMustMatchRequest` (foreign operator); add the post-handover variant.

**Violation scenario:** a trader off-boarded by the new operator keeps trading on the old operator's grant.

**Severity:** Critical

### INV-51: Handover is atomic and value-neutral

**Category:** Authorization/Privacy — **Status:** target

**Statement:** Replacing the operator is one `dvv` transaction per contract it touches (configuration or delegation, and the factory). It consumes no `PoolState`, moves no holding and changes no LP supply. Receipts created before the handover keep the old operator as observer; nothing is re-signed.

**Applies to:** the replacement choice(s); `PoolState`.

**Enforcement mechanism:**
- Ledger model: the replacement choice body creates only the successor contract.
- Test: reserves, supply and holdings identical before and after; backing validates on the next batch.

**Violation scenario:** a handover that recreates `Pool` changes the pool cid and invalidates every pending allocation's `SettlementInfo`.

**Severity:** High

### INV-61: Served reserves are verifiable by the trader

**Category:** Authorization/Privacy — **Status:** implemented (disclosure mechanism); target (receipt field)

**Statement:** A trader can check that the reserves the operator served are a `dvv`-signed ledger state and not a number the operator made up. The backend serves, with every quote, the current `PoolState` as an explicitly disclosed contract beside the reserve figures (OFF-30). The trader's participant authenticates the disclosed payload against its contract id, which is a commitment to the contract's contents, so a tampered payload is rejected and a genuine one proves that a `PoolState` with those reserves existed under `dvv`'s signature. Disclosure proves authenticity, not freshness: a later batch may have replaced that state. Freshness is covered on ledger by the signed bounds enforced at settlement (INV-38, INV-39, INV-55) and, after the fact, by the receipt naming the `PoolState` the batch consumed, which the trader compares with the state they were served.

**Applies to:** `PoolState` disclosure; `LiquidityReceipt` and `SwapReceipt` (target field `stateCid : Optional (ContractId PoolState)`, the state consumed by the batch).

**Enforcement mechanism:**
- Ledger model: contract ids commit to payloads; a participant validates disclosed contracts before using them, and a trader can also cite the disclosed state in a command of their own, which fails if the state is no longer active.
- Runtime check (target): `settleRequests` writes the consumed state cid into every receipt it creates.
- Test: disclose a `PoolState`, alter a reserve figure in the disclosed payload, submit a command citing it → rejected; settle a batch and assert each receipt's `stateCid` equals the state the batch cited.

**Violation scenario:** the operator serves inflated reserves so the trader signs a loose `minOut`; without a verifiable state the trader has no way to notice before signing, and without the receipt field no way to prove it afterwards.

**Severity:** High

### INV-62: Signed quotes travel with the request

**Category:** Authorization/Privacy — **Status:** target (review M-02)

**Statement:** The backend signs every quote it serves (pool cid, state cid, reserves, fee, time) with the operator party's key, and the quote's hash is placed in the request's allocation metadata under a documented key. The hash is therefore part of the terms the trader signs and the pool pins at settlement (INV-22). The backend retains the signed quotes (OFF-31); the auditor compares each quote's reserves with the `PoolState` active at the quoted time and with the batch that settled the request, so a quote that misrepresented reserves is attributable to the operator.

**Applies to:** `minimumMetadata` (one more key), `checkAllocation`, the request choices, OFF-31.

**Enforcement mechanism:**
- Runtime check: metadata equality inside the `AllocationSpecification` comparison (`eAllocationTermsMismatch`), already implemented for the minimum keys.
- Consumer obligation: the backend signs and retains quotes; the auditor verifies.
- Test: a request whose quote hash was altered in the batch item fails the spec comparison; an auditor script recomputes a quote hash from retained data and matches the allocation.

**Violation scenario:** the operator quotes stale reserves to widen the room under the trader's `minOut`; the signed quote is the evidence that it did.

**Severity:** Medium (detects and attributes, does not block)

### INV-63: LP exit depends on operator liveness, bounded by operator replacement

**Category:** Authorization/Privacy — **Status:** trust assumption with on-ledger remedy (target, INV-47)

**Statement:** Removal runs only through the current operator, so LP reserves are custodial with respect to liveness, not value: no party can take them, but an absent or refusing operator blocks withdrawals (review L-07, M-04). The bound on that dependency is `dvv`'s ability to replace the operator (INV-47): until the replacement commits, removals wait, and after it the pending withdrawal requests settle under the new operator once their traders are re-granted (INV-49, INV-50). An unrecoverable `dvv` strands LP reserves; that is the accepted residual risk of the design.

**Applies to:** `Pool_SettleWithdrawals`, the operator replacement choice, OFF-22.

**Enforcement mechanism:**
- Consumer obligation: the consortium acts within its stated SLA (OFF-22).
- Test: replace the operator with a pending withdrawal; it settles under the new operator after a re-grant.

**Violation scenario:** an operator stops settling withdrawals; providers cannot exit until the consortium replaces it.

**Severity:** High

## Runtime Invariants

### INV-11: Pool structure

**Category:** Runtime — **Status:** implemented

**Statement:** A `Pool` always has two distinct traded instruments, an LP instrument distinct from both with `admin == dvv` and ten decimals, and a reserve account owned by `dvv` with no provider. The pool account never holds LP: mint legs go to the trader and burn legs to the registry's burn account.

**Applies to:** `Pool.ensure`, `settleMint`, `settleBurn`.

**Enforcement mechanism:**
- Runtime check: `ensure` (creation time; retroactive under SCU); the LP legs name `basicAccount trader`, `mintAccount`, `burnAccount` only.
- Test: `submitMustFail` creating a `Pool` with each clause violated.

**Violation scenario:** a 6-decimal LP instrument misquantizes `minimumLiquidity` and every share computation.

**Severity:** High

### INV-12: Configuration validity

**Category:** Runtime — **Status:** implemented

**Statement:** `PoolConfig` always has `dvv /= venueOperator`, a whole-basis-point fee in [0, 10000) and a positive initial ratio. `PoolConfig_Update` re-validates the fee and preserves every fixed field. `initialRatio` matters only for the first deposit and is immutable; after the first deposit it is dead configuration.

**Applies to:** `PoolConfig.ensure`, `PoolConfig_Update`, `validFee`.

**Enforcement mechanism:**
- Runtime check: `ensure`; `eInvalidFee`.
- Test: existing `dvvUpdatesFee`, `invalidFeesPreserveConfiguration`.

**Violation scenario:** a fractional or ≥100% fee breaks the swap arithmetic (INV-53).

**Severity:** High

### INV-13: Reserve-state shape

**Category:** Runtime — **Status:** implemented

**Statement:** `PoolState` is either empty (reserves 0, supply 0, no holdings) or funded (both reserves > 0, supply ≥ `minimumLiquidity`, both holdings present). No partially funded state exists.

**Applies to:** `PoolState.ensure`; the settlers' successor construction.

**Enforcement mechanism:**
- Runtime check: `ensure`; settlers only produce funded successors (INV-36, INV-53 keep reserves > 0).
- Test: `submitMustFail` creating a `PoolState` with one reserve zero or a missing holding; existing `proposalCreatesEmptyPool`.

**Violation scenario:** a state with a reserve and no holding makes every batch fail backing.

**Severity:** High

### INV-14: Proposal validity and factory binding

**Category:** Runtime — **Status:** implemented

**Statement:** A proposal carries valid settings (non-empty `poolId`, distinct instruments, valid fee, precisions in [0, 10]) and the factory's `dvv`; acceptance requires the factory active with the same operator and `dvv`, a positive initial ratio, and allocation and settlement factories whose admin equals the instrument admin for base, quote and LP.

**Applies to:** `PoolFactory_ProposePool`, `PoolProposal.ensure`, `PoolProposal_Accept`, `validateToken`.

**Enforcement mechanism:**
- Runtime check: `eFactoryAuthorityMismatch`, `eInvalidPoolSettings`, `eFactoryOperatorMismatch`, `eInvalidInitialRatio`, `eInvalidPrecision`, `eAllocationFactoryAdminMismatch`, `eSettlementFactoryAdminMismatch`.
- Test: existing `creationRequiresApprovedActorsAndValidSettings`, `acceptanceChecksFactoryAndTokenAdmins`.

**Violation scenario:** a pool is created with a quote settlement factory from a different registry.

**Severity:** High

### INV-15: Every request and every settlement is bound to an active, matching grant

**Category:** Runtime — **Status:** implemented

**Statement:** At request time the grant's pool equals the configuration's and the grant's operator equals the current operator. At settlement each batch item names the grant it was made under; that grant must be active and name this pool, the current operator and the request's trader. Archiving a grant blocks new requests and the settlement of pending ones. This applies to swaps, deposits and withdrawals alike.

**Applies to:** `loadPool`, `checkAccess`, `LiquidityBatchRequest.accessCid` (and the swap batch item, target).

**Enforcement mechanism:**
- Runtime check: `eConfigurationPoolMismatch`, `eAccessRequestMismatch`, `eAccessPoolMismatch`, `eAccessTraderMismatch`, `ContractNotFound` on an archived grant.
- Test: existing `revokedAccessBlocksSettlement`, `accessGrantMustMatchRequest`, `accessRequiresMatchingConfiguration`, `traderUsesPoolUntilAccessIsRevoked`.

**Violation scenario:** a trader whose KYC was revoked still has a deposit settle.

**Severity:** Critical

### INV-16: The trader is never dvv or the operator

**Category:** Runtime — **Status:** implemented

**Statement:** A request or settlement whose trader is `dvv` or the current operator is rejected, at request and at settlement.

**Applies to:** `requireTraderDistinct`.

**Enforcement mechanism:**
- Runtime check: `eTraderAuthorityConflict`.
- Test: existing `invalidDepositTermsAreRejected`.

**Violation scenario:** the operator trades against the pool with the venue's authority on both sides of a leg.

**Severity:** High

### INV-17: Signed terms are well formed, at request and at settlement

**Category:** Runtime — **Status:** implemented (liquidity); target (swap terms)

**Statement:** Deposit terms: non-empty id, positive maxima, `minLpOut ≥ 0`, `minRatio > 0`, `maxRatio ≥ minRatio`, all quantized. Withdrawal terms: non-empty id, `lpAmount > 0`, minima ≥ 0 and quantized. Swap terms: non-empty id, a direction, `amountIn > 0` quantized to the input token, `minOut ≥ 0` quantized to the output token. Each validation runs in the request choice and again in the settler.

**Applies to:** `validateDepositTerms`, `validateWithdrawalTerms`, `quantized`; the swap equivalent.

**Enforcement mechanism:**
- Runtime check: the `eInvalid*` constants and `eInvalidAmountPrecision`.
- Test: existing `invalidDepositTermsAreRejected`, `invalidWithdrawalTermsAreRejected`.

**Violation scenario:** an over-precise maximum makes the registry round and the recomputed spec no longer matches (INV-22).

**Severity:** High

### INV-18: Deadline semantics

**Category:** Runtime — **Status:** implemented

**Statement:** A request is created and settled only while ledger time is strictly before `settlementDeadline`; the trader's `Allocation_Withdraw` succeeds only at or after it; the venue's cancel (INV-58) is allowed at any time before settlement. The pool owns the boundary and excludes the instant; the registry includes it. Ledger time is accurate only to the synchronizer's skew tolerance, so deadlines are minutes, not seconds (OFF-8).

**Applies to:** `validateDepositTerms`, `validateWithdrawalTerms`, swap term validation; allocation specs.

**Enforcement mechanism:**
- Runtime check: `assertWithinDeadline liquiditySettlementDeadlineLabel`; registry deadline on withdraw.
- Test: existing `expiredRequestsCannotSettle`. Candidate for `/canton-daml-props` and `/canton-daml-verify` (temporal).

**Violation scenario:** a request settles after the trader has withdrawn (double spend of the budget), or can neither settle nor be withdrawn at the boundary instant.

**Severity:** High

### INV-19: Configuration and state belong to the pool being settled, and the pool is addressed by contract id

**Category:** Runtime — **Status:** implemented

**Statement:** The configuration cited by a batch names this pool and shares its `dvv`; the state cited names this pool and `dvv`. A stale cid fails at fetch. Every choice addresses the pool, its configuration and its state by contract id; no choice resolves a pool by contract key, so the target of a batch is explicit in the transaction and auditable, and a duplicate pool cannot be selected silently (review L-02). A key, if ever added, is an off-ledger index for the backend only.

**Applies to:** `loadConfig`, `loadConfigAndState`, every choice argument of type `ContractId Pool`.

**Enforcement mechanism:**
- Runtime check: `eConfigurationPoolMismatch`, `eConfigurationAuthorityMismatch`, `eStatePoolMismatch`, `eStateAuthorityMismatch`; `ContractNotFound`.
- Type system: no `key` clause on any template; no `*ByKey` action in any choice.
- Test: existing `staleOrForeignStateIsRejected`.

**Violation scenario:** two pools of the same `dvv` have their states swapped, or a batch lands on an unintended duplicate pool chosen by lookup order.

**Severity:** Critical

### INV-20: Batch shape

**Category:** Runtime — **Status:** implemented (liquidity); target (swaps reuse it)

**Statement:** A batch contains 1 to 20 requests of one kind, and no allocation appears twice across its requests and legs.

**Applies to:** `validateBatch`, `maxSettlementBatchSize`.

**Enforcement mechanism:**
- Runtime check: `eInvalidBatchSize`, `eDuplicateAllocation`; the batch item types separate swaps, deposits and withdrawals.
- Test: existing `batchShapeIsValidated`.

**Violation scenario:** an allocation listed twice mints LP twice against one deposit.

**Severity:** High

### INV-21: Reserves are backed by exactly one holding each, and change only through settled legs

**Category:** Runtime — **Status:** implemented

**Statement:** At the start and end of every batch each recorded holding belongs to the pool account, carries the pool's instrument at its precision, and its amount equals the recorded reserve. After every asset move the pool holds exactly one holding per reserve. Reserves change only through settled pool legs: `settleAsset` re-allocates exactly the recorded holding cid and backing compares that cid's amount with the reserve, so a stray holding owned by `dvv` in the pool account, however it got there, is neither merged nor counted and can never move the share price (review L-03). "Pool holdings" means the two recorded cids and nothing else.

**Applies to:** `validateBacking`, `holdingAmount`, `settleAsset`.

**Enforcement mechanism:**
- Runtime check: `eReserveNotBacked`, `eHoldingAccountMismatch`, `eHoldingInstrumentMismatch`, `eInvalidAmountPrecision`, `eReserveNotConsolidated`; the pool-side `allocate` takes only `state.baseHoldingCid` / `state.quoteHoldingCid` as inputs.
- Test: existing `forgedStateIsRejected`, `assertBacking`; add: transfer an extra holding into the pool account, settle a batch, assert reserves and share price unchanged and the stray holding untouched. Candidate for `/canton-daml-props`.

**Violation scenario:** a fee-charging registry leaves the holding short; or a refactor folds every pool-account holding into the reserve and a donation inflates the share price.

**Severity:** Critical

### INV-22: Settlement moves exactly what the trader signed

**Category:** Runtime — **Status:** implemented (liquidity); target (swaps, INV-52)

**Statement:** Each trader allocation fetched at settlement equals, field for field, the specification recomputed from the batch item's terms: settlement info (executor `dvv`, this pool's cid, id encoding every term), authorizer account, fixed legs, funding budget, deadline, metadata (minimum keys and, once INV-62 lands, the quote hash), committed, never iterated. Both allocations in each registry batch settle completely. Any altered term, substituted trader or reused allocation is rejected.

**Applies to:** `checkAllocation`, `depositId`, `withdrawalId`, `poolSettlement`, `settlePair`, `allocate`.

**Enforcement mechanism:**
- Runtime check: `eAllocationSettlementMismatch`, `eAllocationTermsMismatch`, `eAllocationAlreadyIterated`, `eTraderAllocationIncomplete`, `ePoolAllocationIncomplete`, `eUnexpectedSettlementResults`, `eAllocationIncomplete`.
- Type system: `AllocationSpecification` equality.
- Test: existing `settlementChecksTermsAndAuthority`, `accessGrantMustMatchRequest`.

**Violation scenario:** the operator lowers `minLpOut` in the batch item to settle at a worse rate than approved.

**Severity:** Critical

### INV-23: LP delivery is exact

**Category:** Runtime — **Status:** implemented

**Statement:** A deposit mints exactly one LP holding to the trader equal to the computed shares; a withdrawal's burn returns no holding to either side.

**Applies to:** `settleMint`, `settleBurn`.

**Enforcement mechanism:**
- Runtime check: `eLpMintDeliveryMismatch`, `eLpMintNotConsolidated`, `eLpBurnProducedHoldings`.
- Test: existing `lifecycleMintsRefundsAndBurns`.

**Violation scenario:** the LP registry splits or rounds the mint and supply accounting drifts (INV-33).

**Severity:** High

### INV-24: The first deposit settles alone and within the root bound

**Category:** Runtime — **Status:** implemented

**Statement:** When `lpTokenSupply == 0` the deposit must be the only request of its batch, and its clamped base times quote must stay below 10^18 (each side below 10^14).

**Applies to:** `settleDepositRequest`, `initialLpSupply`.

**Enforcement mechanism:**
- Runtime check: `eInitialLiquidityBatch`, `eInitialDepositTooLarge`.
- Test: existing `depositBatchRollsBackAndSettles`, `invalidMathInputsFail`.

**Violation scenario:** a second request in the initial batch is priced off reserves the initial deposit has not set.

**Severity:** High

### INV-52: A swap request locks exactly the input and pre-approves the output

**Category:** Runtime — **Status:** target

**Statement:** `PoolAccess_RequestSwap` creates, under the swap's settlement id (encoding requestId, direction, `amountIn`, `minOut`, deadline), an allocation at the input registry with a fixed sender leg of exactly `amountIn` from the trader to the pool account, carrying `minOut` (and the quote hash, INV-62) in its metadata under documented keys, and a receipt-only allocation at the output registry (`nextIterationFunding = Some empty`) with the same metadata. Executor `dvv`, `cid = poolCid`, committed, same deadline. At settlement `amountIn` is read from the allocation (the amount the trader locked), the sender leg is for that full amount, the output leg is for the computed `amountOut`, and both allocations settle with no next-iteration funding, so a swap never fills partially and never leaves proceeds locked (review L-01). Both allocations are checked field for field (INV-22).

**Applies to:** `PoolAccess_RequestSwap`, `SwapTerms`, `SwapRequest`, the swap settler.

**Enforcement mechanism:**
- Runtime check: `checkAllocation` against the recomputed spec; `eAllocationTermsMismatch`; `settlePair` with `nextIterationFunding = None`.
- Test: altered `minOut`, altered direction, substituted trader → mismatch; happy path settles with both allocations `Settled None`.

**Violation scenario:** the backend attaches a smaller input leg than the trader locked and parks the remainder in a successor allocation until the deadline.

**Severity:** Critical

### INV-58: Early return of a rejected request is dvv-authorized, atomic and value-neutral

**Category:** Runtime — **Status:** target (user story "Receive funds back after rejection")

**Statement:** A `Pool` choice controlled by `dvv` and the current operator cancels all remaining allocations of one request in a single transaction through CIP-0112 `Allocation_Cancel` with `actors = [dvv]`, attaching an enumerated reason code under a documented key in `extraArgs.meta`. It cites no `PoolState`, moves no reserve and changes no LP supply; the registry returns locked funds to the allocation's authorizer and releases receipt permissions. It needs no trader signature but may fail if the trader's participant does not confirm; then deadline withdrawal (INV-32) is the fallback. The venue applies no slippage threshold of its own: a request that fails its signed limit is skipped and requeued (INV-64), and cancelled only after the retry cap (OFF-35) or for a non-transient cause (screening, revoked grant, operator replacement) (review M-02).

**Applies to:** the cancel choice (target), `Allocation_Cancel`.

**Enforcement mechanism:**
- Ledger model: controller `dvv, venueOperator`; the registry's cancel returns funds only to the authorizer.
- Runtime check: all cited allocations share the request's settlement id (so one request cannot cancel another's funds); the reason code is one of the documented set.
- Test: cancel after rejection returns both deposits and releases the LP receipt; reserves unchanged; cancel of a settled allocation fails; cancel with a foreign allocation fails on the id check.

**Violation scenario:** an operator cancels a competitor's request to free the pool for its own; the reason code and the auditor make this visible but not impossible, so cancel is a documented operator power.

**Severity:** High

### INV-59: Cancel and settle are mutually exclusive

**Category:** Runtime — **Status:** target

**Statement:** An allocation is consumed exactly once, by settlement, cancel or withdrawal. A cancelled or withdrawn request can never settle; a settled request can never be cancelled. Cancel never attaches legs, so it can never move value toward the pool.

**Applies to:** the cancel choice, `settlePair`, registry allocation lifecycle.

**Enforcement mechanism:**
- Ledger model: consumption of the allocation contract.
- Test: cancel then settle fails; settle then cancel fails.

**Violation scenario:** a race between cancel and settle double-handles a trader's funds.

**Severity:** Critical

## State Transition & Uniqueness Invariants

### INV-25: One batch, one state transition, one receipt per settled request

**Category:** State Transition/Uniqueness — **Status:** implemented (liquidity); target (swaps, skip list)

**Statement:** A settle choice archives the cited `PoolState` and creates exactly one successor after folding every request in arrival order, and creates exactly one receipt per settled request carrying its `requestId`, trader, outcome and (target, INV-61) the consumed state cid. Requests skipped under INV-64 are listed in the choice result with their reason and get no receipt and no state change. For every other failure the batch is all-or-nothing: state, holdings and allocations are untouched.

**Applies to:** `settleBatch`, `settleRequests`, `LiquidityReceipt`, `SwapReceipt`.

**Enforcement mechanism:**
- Ledger model: transaction atomicity; `archive` then one `create`.
- Test: existing `depositBatchRollsBackAndSettles`, `withdrawalBatchRollsBackAndSettles`, `receiptsRecordEachSettlement`; add the skip-list case (INV-64).

**Violation scenario:** a partially applied batch updates reserves for legs that never settled.

**Severity:** Critical

### INV-26: Entry points are nonconsuming; only state, allocations, holdings and proposals are consumed

**Category:** State Transition/Uniqueness — **Status:** implemented

**Statement:** `Pool`, `PoolConfig` (except `PoolConfig_Update` and the operator replacement), `PoolAccess` and `PoolFactory` are never consumed by requests, settlements or cancels. Each settle consumes one `PoolState`, the batch's settled allocations and the reserve holdings; each request consumes the trader's input holdings.

**Applies to:** all `nonconsuming` choices; `settleBatch`; `allocate`.

**Enforcement mechanism:**
- Ledger model: `nonconsuming`; registry consumption.
- Test: add: resubmitting an identical settle after success fails with `ContractNotFound`.

**Violation scenario:** a consuming settle makes every batch a race on the `Pool` cid.

**Severity:** High

### INV-27: A request settles at most once

**Category:** State Transition/Uniqueness — **Status:** implemented

**Statement:** Each allocation is consumed once, appears once per batch and is un-iterated when checked, so no request contributes to two state transitions. A skipped request (INV-64) keeps its allocations and may be settled by a later batch.

**Applies to:** `validateBatch`, `checkAllocation`, `settlePair`.

**Enforcement mechanism:**
- Runtime check: `eDuplicateAllocation`, `eAllocationAlreadyIterated`; archival.
- Test: existing `batchShapeIsValidated`; add: cite a settled item in a later batch → failure.

**Violation scenario:** one deposit mints LP in two batches.

**Severity:** Critical

### INV-28: The reserve holdings pin the single live state of a funded pool

**Category:** State Transition/Uniqueness — **Status:** implemented; **trust assumption** for the empty shape

**Statement:** Every batch consumes both reserve holdings and the successor references their replacements, so a stale, parallel or forged state fails backing. The ledger does not enforce one `PoolState` per pool for the empty shape; `dvv` creates `PoolState` only in `PoolProposal_Accept` and `settleBatch`.

**Applies to:** `settleBatch`, `validateBacking`.

**Enforcement mechanism:**
- Ledger model: holding consumption serializes transitions.
- Test: existing `staleOrForeignStateIsRejected`, `forgedStateIsRejected`; add: a copied state settles once and the original then fails on its consumed holding.

**Violation scenario:** two states for one pool each accept an initial deposit under one LP instrument.

**Severity:** Critical

### INV-29: One Pool per poolId and per instrument pair

**Category:** State Transition/Uniqueness — **Status:** off-chain by decision (OFF-19)

**Statement:** For a given `dvv` at most one `Pool` exists per `poolId`, hence per LP instrument id `"lp:" <> poolId` and reserve account `"pool:" <> poolId`, and at most one per instrument pair in either order of the two instruments (review L-02). The dev decided this is enforced by the backend before proposing and by `dvv`'s tooling before accepting; `PoolProposal_Accept` keeps no creation guard. Because every choice addresses pools by contract id (INV-19), a duplicate created by mistake is a bookkeeping problem, never a silently mis-targeted batch.

**Applies to:** `PoolProposal_Accept`, `PoolFactory_ProposePool`.

**Enforcement mechanism:**
- Consumer obligation: OFF-19.
- Test: a documented scenario showing two accepts with one `poolId` succeed on ledger, so the obligation is visible to the backend author.

**Violation scenario:** two pools share `"lp:X"`; LP from the cheap pool burns at the rich pool and drains it pro rata.

**Severity:** Critical

### INV-30: Grant lifecycle and complete revocation

**Category:** State Transition/Uniqueness — **Status:** implemented

**Statement:** A grant is usable from creation until archival. Several grants may exist for one (operator, trader, pool); revocation is complete only when none remains active (OFF-2). Archiving a grant does not touch pending allocations.

**Applies to:** `PoolAccess`, `checkAccess`.

**Enforcement mechanism:**
- Ledger model: archival by the signatory.
- Test: existing `traderUsesPoolUntilAccessIsRevoked`; add: two grants, archive one, the other still works.

**Violation scenario:** the operator archives one of two grants and believes the trader is off-boarded.

**Severity:** Medium

### INV-31: A proposal has exactly one terminal outcome and needs its factory to be accepted

**Category:** State Transition/Uniqueness — **Status:** implemented

**Statement:** Accept, reject and withdraw consume the proposal; acceptance fetches the factory, so archiving the factory blocks acceptance while rejection and withdrawal stay possible.

**Applies to:** `PoolProposal`, `PoolFactory`.

**Enforcement mechanism:**
- Ledger model: consuming choices; `fetch factoryCid`.
- Test: existing `proposalsCanBeRejectedOrWithdrawn`; add: archived factory → accept fails, reject succeeds.

**Violation scenario:** a pool is created from a proposal the consortium had retired.

**Severity:** Medium

### INV-32: Recovery after the deadline needs no venue contract and changes no venue state

**Category:** State Transition/Uniqueness — **Status:** implemented

**Statement:** After `settlementDeadline` a trader recovers each allocation of any request kind by `Allocation_Withdraw` at the registry with their own authority; no grant, `Pool` or operator action is involved; reserves and supply are unchanged. Before the deadline the registry refuses, so the trader has no exit of their own in the settlement window; only the venue's cancel (INV-58) ends a lock early.

**Applies to:** the allocation specs (`committed = True`, `settlementDeadline`).

**Enforcement mechanism:**
- Ledger model: the trader is the authorizer; the registry gates on the deadline.
- Test: existing `expiredRequestsCannotSettle`, `traderUsesPoolUntilAccessIsRevoked`.

**Violation scenario:** a revoked trader's funds are unrecoverable because recovery was routed through the revoked grant.

**Severity:** Critical

### INV-56: A swap batch is priced in arrival order on live reserves and accounts for every exclusion

**Category:** State Transition/Uniqueness — **Status:** target

**Statement:** `Pool_SettleSwaps` folds its requests in the order given: each swap is priced on the reserves left by the previous settled one, with `feeBps` read from the current configuration, and the state is replaced once. It reuses the batch shape (INV-20), backing (INV-21), grant (INV-15), trader-distinct (INV-16), deadline (INV-18) and skip (INV-64) rules. A `SwapReceipt` (signatory `dvv`; observers operator and trader; `requestId`, direction, `amountIn`, `amountOut`, `settledAt`, consumed state cid) is created per settled swap. Requests the operator left out, or the settler skipped, carry their reason either in the choice result, as an on-ledger cancel (INV-58), or in the batch's `meta` under a documented key, so an auditor can account for every allocation that names the batch's pool.

**Applies to:** `Pool_SettleSwaps`, `BatchRequest`, `SwapBatchResult`, `SwapReceipt`.

**Enforcement mechanism:**
- Ledger model: one transaction, one `PoolState` successor.
- Runtime check: shared `settleBatch` machinery.
- Test: two swaps in one batch settle at different prices consistent with sequential application; receipts per swap; skipped swap listed in the result.

**Violation scenario:** the operator reorders a batch to sandwich a large swap; the on-ledger order is what the auditor compares with the ledger order of the allocations (OFF-11).

**Severity:** High

### INV-57: A swap moves two assets and never touches LP supply

**Category:** State Transition/Uniqueness — **Status:** target

**Statement:** Settling a swap is one trader-to-pool move of the input asset and one pool-to-trader move of the output asset (both through `settleAsset`), so reserves change by exactly (`+amountIn`, `−amountOut`) and `lpTokenSupply` is unchanged.

**Applies to:** the swap settler.

**Enforcement mechanism:**
- Runtime check: backing after the batch (INV-21); successor built from the two amounts only.
- Test: `lpTokenSupply` equal before and after a swap batch.

**Violation scenario:** a swap path that mints LP by mistake.

**Severity:** High

### INV-64: A request that fails its signed limits is skipped on ledger and requeued off ledger

**Category:** State Transition/Uniqueness — **Status:** target (dev decision 2026-11-19 on review L-05)

**Statement:** When a settler finds that a request fails a signed-limit check against live state (a swap's `minOut`; a deposit's `minLpOut` or ratio bounds; a withdrawal's `minBaseOut` or `minQuoteOut`), it skips the request before touching any registry: no leg, no receipt, no reserve or supply change for that request. The batch continues with the next request in arrival order, and the skipped requests are returned in the choice result with their reason, for the backend to requeue (OFF-34) and the auditor to account for. Every other failure (grant, terms, allocation mismatch, deadline, backing, batch shape) still fails the whole batch, because it indicates a malformed submission that the pre-flight should have caught. A skipped request keeps its allocations locked until a later batch settles it, the retry cap cancels it (OFF-35), or its deadline passes (INV-32).

**Applies to:** `settleRequests`, `settleDepositRequest`, `settleWithdrawalRequest`, the swap settler, `LiquidityBatchResult` / `SwapBatchResult` (target field: skipped requests with reasons).

**Enforcement mechanism:**
- Runtime check: the limit checks are pure functions of the live state and the signed terms and run before any registry call, so a skip has no partial effect; the fold returns `Left reason` for the request instead of aborting.
- Test: a batch with a failing-`minOut` swap (or an out-of-bounds deposit) in the middle settles the others, lists the skipped one with its reason, and leaves its allocations active; a batch with a revoked grant still fails as a whole.

**Violation scenario:** one trader's tight `minOut` fails every batch it is placed in and costs every other trader a round, as the review described.

**Severity:** High

## Economic / Conservation Invariants

All amounts are `Decimal` (`Numeric 10`). Every division names its rounding direction and who absorbs the remainder. The dev confirmed INV-33 to INV-41 on 2026-11-19.

### INV-33: LP supply accounting

**Category:** Economic/Conservation — **Status:** implemented; **trust assumption** for mints outside the pool

**Statement:** After every batch, `lpTokenSupply` equals the sum of all circulating LP holdings plus `minimumLiquidity`, exactly, as long as LP is minted and burned only through `settleMint` and `settleBurn` (INV-3).

**Applies to:** the deposit and withdrawal settlers, `settleMint`, `settleBurn`.

**Enforcement mechanism:**
- Runtime check: `eLpMintDeliveryMismatch`, `eLpBurnProducedHoldings`, `eWithdrawalExceedsCirculatingSupply`.
- Test: existing lifecycle balance checks; candidate for `/canton-daml-props` (conservation over random sequences); OFF-28 monitoring.

**Violation scenario:** LP minted outside the pool dilutes honest providers.

**Severity:** Critical

### INV-34: Initial issuance

**Category:** Economic/Conservation — **Status:** implemented

**Statement:** For the first deposit: base = min(maxBase, floor_base(maxQuote / initialRatio)), quote = ceil_quote(base · initialRatio), supply = floor_10(sqrt(base · quote)), the trader receives supply − `minimumLiquidity`, both refunds ≥ 0. The locked tranche never has a holding and is never redeemable. Its purpose is not the donation attack of vault designs, which cannot occur here because reserves change only through settled legs and stray holdings are never counted (INV-21); it bounds the value of one share so that rounding in later mints stays negligible, and it makes a dust pool with negligible liquidity unattractive to create (review L-03).

**Applies to:** `depositAmounts` (initial), `initialLpSupply`, `integerSquareRoot`, `minimumLiquidity`.

**Enforcement mechanism:**
- Runtime check: `validateDepositAmounts`, `eInitialDepositTooLarge`, `eWithdrawalExceedsCirculatingSupply`.
- Test: existing `initialDepositClampsToConfiguredRatio`, `initialSupplyIsExactRoot`, `integerHelpersFloorExactly`. Candidate for `/canton-daml-verify`.

**Violation scenario:** a first depositor creates a dust pool whose share value makes every later mint lose a visible fraction to rounding.

**Severity:** High

### INV-35: Proportional issuance never dilutes existing providers

**Category:** Economic/Conservation — **Status:** implemented

**Statement:** With reserves (B, Q) and supply S: shares = min(floor_10(maxBase · S / B), floor_10(maxQuote · S / Q)); base = ceil_base(shares · B / S); quote = ceil_quote(shares · Q / S). Hence base ≤ maxBase, quote ≤ maxQuote, and (B + base)/(S + shares) ≥ B/S and (Q + quote)/(S + shares) ≥ Q/S. The depositor absorbs every rounding remainder.

**Applies to:** `depositAmounts` (proportional), `liquidityRatio`, `mulDiv`.

**Enforcement mechanism:**
- Runtime check: `eDepositSignedLimits`, `eBelowMinimumOutput`.
- Test: existing `roundingFavoursThePool`, `precisionFollowsEachToken`, `ratiosRoundOnceAtTokenPrecision`. Candidate for `/canton-daml-props` and `/canton-daml-verify`.

**Violation scenario:** floored costs let a depositor mint shares worth more than paid.

**Severity:** Critical

### INV-36: Withdrawal pays at most pro rata and never empties the pool

**Category:** Economic/Conservation — **Status:** implemented

**Statement:** For L shares: base = floor_base(L · B / S), quote = floor_quote(L · Q / S); both positive and at least the signed minima; L ≤ S − `minimumLiquidity`. Reserves per share do not decrease for the remaining providers; reserves stay strictly positive; supply stays at or above the locked minimum. The pool keeps every remainder.

**Applies to:** `withdrawalAmounts`, `settleWithdrawalRequest`.

**Enforcement mechanism:**
- Runtime check: `eWithdrawalExceedsCirculatingSupply`, `eBelowMinimumOutput`; `PoolState.ensure`.
- Test: existing `roundingFavoursThePool`, `withdrawalLimitsAreEnforced`, `lifecycleMintsRefundsAndBurns`. Candidate for `/canton-daml-props` and `/canton-daml-verify`.

**Violation scenario:** payouts rounded up let the last provider take more than the pool holds.

**Severity:** Critical

### INV-37: Every division has a stated direction

**Category:** Economic/Conservation — **Status:** implemented (liquidity rows); target (swap rows)

| Computation | Direction | Who absorbs the remainder |
|---|---|---|
| initial base clamp `maxQuote / initialRatio` | floor to base precision | depositor |
| initial quote `base · initialRatio` | ceil to quote precision | depositor |
| initial supply `sqrt(base · quote)` | floor to 10 decimals | pool (unissued value) |
| proportional shares `max · S / reserve` | floor to 10 decimals | depositor |
| proportional costs `shares · reserve / S` | ceil to token precision | depositor |
| withdrawal payouts `L · reserve / S` | floor to token precision | pool |
| ratio bound comparison `reserve · ratio` | exact on the 10-decimal grid (ceil lower, floor upper) | nobody |
| swap `amountInWithFee = amountIn · (10000 − feeBps) / 10000` | floor to input precision | trader (pays a dust-larger fee) |
| swap `amountOut = reserveOut · amountInWithFee / (reserveIn + amountInWithFee)` | floor to output precision | pool |
| exact-output swap `amountIn` (if ever supported) | ceil to input precision | trader |

Each rounding happens once, at the final precision, from an exact rational intermediate.

**Applies to:** `liquidityRatio`, `mulDiv`, `initialLpSupply`, `validateDepositAmounts`, the swap math.

**Enforcement mechanism:**
- Type system: `Rounding` is total; `mulDiv` keeps an exact remainder.
- Test: existing `ratiosRoundOnceAtTokenPrecision`, `largeOperandsStayExact`, `ratioBoundsAreEnforcedAtSettlement`.

**Violation scenario:** a direction flips in a refactor and INV-35, INV-36 or INV-54 silently inverts.

**Severity:** High

### INV-38: Ratio protection is exact

**Category:** Economic/Conservation — **Status:** implemented

**Statement:** A deposit settles only if the pool's quote-per-base ratio at settlement lies within the signed [minRatio, maxRatio]; for an empty pool the ratio compared is `initialRatio`. The comparison is exact on the 10-decimal grid with no intermediate overflow. With INV-64 a deposit outside its bounds is skipped and requeued rather than failing the batch. These bounds are the liquidity provider's slippage protection the design review asked for (M-03); they specifically defend against a deposit being scheduled after a swap that moved the ratio, whether the move was honest drift or the operator's own trade.

**Applies to:** `validateDepositAmounts`.

**Enforcement mechanism:**
- Runtime check: `eDepositRatioBounds`.
- Test: existing `ratioBoundsAreEnforcedAtSettlement`.

**Violation scenario:** the price moves between request and settlement and the trader deposits at a price they never approved; the share count cannot reveal a falling ratio.

**Severity:** High

### INV-39: Signed limits bound every leg

**Category:** Economic/Conservation — **Status:** implemented (liquidity); target (swap `minOut`, INV-55)

**Statement:** Deposit: base ≤ maxBaseAmount, quote ≤ maxQuoteAmount, shares ≥ minLpOut, unused budget returned in the same transaction. Withdrawal: exactly `lpAmount` burned, base ≥ minBaseOut, quote ≥ minQuoteOut. Swap: exactly `amountIn` taken, `amountOut ≥ minOut`. Minima ride in allocation metadata so the wallet shows them and INV-22 pins them. Together with INV-38 these are the signed bounds for liquidity providers that the design review found missing (M-03); the pool takes only the ratio-matching amounts and the registry returns the remainder.

**Applies to:** `validateDepositAmounts`, `settleWithdrawalRequest`, the swap settler, `minimumMetadata`.

**Enforcement mechanism:**
- Runtime check: `eDepositSignedLimits`, `eBelowMinimumOutput`; registry refund via budget.
- Test: existing `lifecycleMintsRefundsAndBurns`, `withdrawalLimitsAreEnforced`, `settlementChecksTermsAndAuthority`.

**Violation scenario:** a stale quote settles below the trader's minimum.

**Severity:** Critical

### INV-40: Arithmetic is exact within stated bounds and fails loudly outside them

**Category:** Economic/Conservation — **Status:** implemented

**Statement:** `mulDiv` computes `amount · numerator / denominator` exactly for any Decimal-representable operands and rejects negative amounts, invalid limbs and zero denominators; `initialLpSupply` requires base · quote < 10^18. No computation overflows silently. The swap formula must use the same helper (its denominator `reserveIn + amountInWithFee` is a Decimal sum, exact).

**Applies to:** `mulDiv` and helpers, `initialLpSupply`, the swap math.

**Enforcement mechanism:**
- Runtime check: `eInvalidPrecision`, `eNegativeMathAmount`, `eInvalidMathNumerator`, `eInvalidMathDenominator`, `eInitialDepositTooLarge`, `eSquareRootIterationLimit`.
- Test: existing `MathTests`. Candidate for `/canton-daml-verify` and `/canton-daml-props`.

**Violation scenario:** a 20-decimal intermediate overflows for large reserves and a trade is rejected or mispriced.

**Severity:** High

### INV-41: Every settled amount is quantized to its token

**Category:** Economic/Conservation — **Status:** implemented

**Statement:** Base and quote amounts settled, refunded or recorded are multiples of 10^−decimals for their token; LP amounts are 10-decimal. Over-precise terms are rejected; computed amounts are rounded to token precision before any leg is built; holdings read back are checked.

**Applies to:** `quantized`, term validation, `holdingAmount`, `liquidityRatio decimals`.

**Enforcement mechanism:**
- Runtime check: `eInvalidAmountPrecision`.
- Test: existing `precisionFollowsEachToken`.

**Violation scenario:** a leg with more decimals than the registry supports is rounded by the registry and reserves drift from holdings.

**Severity:** High

### INV-53: Swap arithmetic

**Category:** Economic/Conservation — **Status:** target (docs/dex.md § The AMM Math)

**Statement:** For a swap of `amountIn` with reserves (reserveIn, reserveOut) and fee `feeBps`: amountInWithFee = floor_in(amountIn · (10000 − feeBps) / 10000); amountOut = floor_out(reserveOut · amountInWithFee / (reserveIn + amountInWithFee)). The successor state has reserveIn' = reserveIn + amountIn (the full input, fee included) and reserveOut' = reserveOut − amountOut. By construction amountOut < reserveOut, so reserves stay positive; amountOut is 0 only when the input is dust, and a zero output fails `minOut` or the positivity check.

**Applies to:** the swap math in `Lib`, the swap settler.

**Enforcement mechanism:**
- Runtime check: `mulDiv` with `RoundDown`; positivity assertion on `amountOut`.
- Test: vectors from exact rational arithmetic; the fee-zero case equals the pure constant-product output; candidate for `/canton-daml-props` and `/canton-daml-verify`.

**Violation scenario:** the fee is applied to the output or omitted from the reserve update, and value leaks from providers.

**Severity:** Critical

### INV-54: The constant product never decreases and fees accrue to providers

**Category:** Economic/Conservation — **Status:** target

**Statement:** The invariant the settler may assert is stated on the booked reserves: (reserveIn + amountIn) · (reserveOut − amountOut) ≥ reserveIn · reserveOut, which holds with the fee's margin to spare and is robust to the floor on `amountOut` (review L-04). The fee-exclusive form (reserveIn + amountInWithFee) · (reserveOut − amountOut) ≥ reserveIn · reserveOut also holds, exactly because `amountOut` is floored (INV-37); a nearest-rounding implementation would break it on roughly half of all swaps, so the rounding direction is part of this invariant. With `feeBps > 0` and `amountIn > 0` the booked product strictly increases. Because `lpTokenSupply` is unchanged by swaps (INV-57), reserves per share are non-decreasing across any sequence of swaps, deposits and withdrawals; fees accrue to providers through redemption value.

**Applies to:** the swap settler, `PoolState` successor.

**Enforcement mechanism:**
- Runtime check: implied by the floor on `amountOut`; the settler may assert the booked-reserves form as a cheap tripwire.
- Test: property over random swap sequences; candidate for `/canton-daml-verify` (conservation proof class).

**Violation scenario:** a rounding error lets a round-trip swap extract value.

**Severity:** Critical

### INV-55: minOut is the trader's own bound and the only slippage threshold the venue applies

**Category:** Economic/Conservation — **Status:** target

**Statement:** At settlement `amountOut ≥ minOut`, or the swap is skipped and requeued (INV-64); a swap never settles below its signed minimum. `minOut` is set by the trader from a tolerance the trader chooses (OFF-32); the venue defines no "accepted slippage" of its own, neither to drop a swap nor to cancel it (review M-02). A skipped swap changes no state; its funds return by a later settlement, by cancel after the retry cap (OFF-35), or at the deadline (INV-32).

**Applies to:** the swap settler; OFF-11, OFF-17, OFF-32, OFF-35.

**Enforcement mechanism:**
- Runtime check: `eBelowMinimumOutput` semantics inside the settler, turned into a skip rather than an abort.
- Test: a swap whose `minOut` exceeds the computed output is skipped and listed; the same batch settles the others.

**Violation scenario:** the operator settles a swap below the signed minimum, or drops a swap under a bound of its own choosing.

**Severity:** Critical

## Composability & Upgrade Invariants

### INV-42: Requests never contend with settlement; pools are independent

**Category:** Composability/Upgrade — **Status:** implemented

**Statement:** A request reads `PoolAccess`, `PoolConfig` and `Pool` (nonconsuming) and consumes only the trader's holdings; it never touches `PoolState`. Settlement consumes one pool's state and holdings. Requests from many traders and settlements on different pools commit in parallel; same-pool batches serialize under a single submitter (OFF-12).

**Applies to:** `PoolAccess_Request*`, `Pool_Settle*`.

**Enforcement mechanism:**
- Ledger model: contention only on consumed contracts.
- Test: existing `traderUsesPoolUntilAccessIsRevoked`; add: a request between two settlements of one pool succeeds.

**Violation scenario:** a request that fetched `PoolState` for a quote fails whenever a batch lands first and leaks reserves.

**Severity:** High

### INV-43: Retries cannot duplicate value

**Category:** Composability/Upgrade — **Status:** implemented

**Statement:** Resubmitting a request fails because its input holding was consumed; resubmitting a settle or cancel fails because the cited state or allocations were consumed. Command deduplication (OFF-13) is a convenience, not a safety requirement.

**Applies to:** `allocate`, `settleBatch`, the cancel choice.

**Enforcement mechanism:**
- Ledger model: consumption.
- Test: add: replay a successful request and a successful settle; both fail with `ContractNotFound`.

**Violation scenario:** a crash-restart double-mints LP.

**Severity:** High

### INV-44: A configuration change and a batch never interleave silently

**Category:** Composability/Upgrade — **Status:** implemented (fee); target (operator, factories)

**Statement:** `PoolConfig_Update` and the operator replacement consume the configuration. A batch citing the previous configuration fails at fetch and is resubmitted against the new one; no batch is priced or authorized under a configuration replaced before it committed. Swaps read `feeBps` from the configuration they cite.

**Applies to:** `PoolConfig_Update`, `loadConfig`, the swap settler.

**Enforcement mechanism:**
- Ledger model: consumption of `PoolConfig`.
- Test: add: update the fee, settle with the old cid → `ContractNotFound`; the new one succeeds.

**Violation scenario:** a batch computes swap fees from a stale `feeBps`.

**Severity:** Medium

### INV-45: Registry factories are fixed by dvv in configuration, validated, never supplied per batch

**Category:** Composability/Upgrade — **Status:** implemented (validation at creation); target (configuration field and update)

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

**Statement:** Under Smart Contract Upgrade the package keeps its name, only appends `Optional` fields to templates, records and choice arguments (the receipt `stateCid` of INV-61 and the skip list of INV-64 are such additions), adds or removes no contract key (none exist), never changes the computed signatory values (`dvv` on venue state; the operator on `PoolAccess` and `PoolProposal`), and only appends constructors to `LiquidityOutcome` and `AssetFlow`. `ensure` clauses and choice bodies of the newest vetted version apply to pools created under older versions, so `minimumLiquidity`, precision rules and the account and LP instrument derivation cannot change for existing pools without a migration. The operator handover (INV-47) must be designed so that it does not change any template's signatory expression.

**Applies to:** all templates; stored data types.

**Enforcement mechanism:**
- Runtime check: none on ledger; `upgrades:` in `daml.yaml` makes `dpm build` type-check the new package against the previous DAR under the SCU rules, and `dpm upgrade-check` runs the participant's upload-time compatibility validation on a set of DARs outside a participant (see Dev Notes).
- Test: build-time gate plus a script that settles a request created under the previous DAR.

**Violation scenario:** a release changes `Pool.ensure` and every live pool becomes unusable.

**Severity:** Medium

### INV-60: Every settlement is auditable from dvv's projection

**Category:** Composability/Upgrade — **Status:** implemented (liquidity); target (swaps, exclusions, state cids)

**Statement:** A node hosting `dvv` with observation permission can re-derive every batch: the terms from the allocation ids and metadata (including the quote hash, INV-62), the outcome from receipts, the state transition from consecutive `PoolState`s and the receipts' consumed state cid (INV-61), the backing from the holdings, the order from the ledger order of the allocations (OFF-11), and every exclusion from the choice result's skip list, a cancel's reason code or the batch's `meta`. No off-ledger feed is required to detect a batch that violates arrival order, the curve, or a signed minimum.

**Applies to:** `depositId`, `withdrawalId`, the swap id, `LiquidityReceipt`, `SwapReceipt`, `PoolState`, batch results and `meta`.

**Enforcement mechanism:**
- Privacy scope: `dvv` is a stakeholder of every venue contract and an executor-observer of every allocation.
- Test: a script acting as `dvv` reconstructs a batch's outcomes from receipts and ids alone and compares them with the settler's result.

**Violation scenario:** an exclusion recorded only in the operator's database cannot be challenged.

**Severity:** Medium

---

# Part B: Off-chain invariants

These hold in the backend, client and wallet. Each names its owner and the on-chain invariant it protects or complements. They are the specification for the off-chain work; none is enforceable by the ledger.

## Onboarding and access

### OFF-1: A grant exists only for a KYC-approved trader and pool
**Owner:** backend (`venue_operator` role). A `PoolAccess` is created only after the trader's KYC decision is recorded as approved and the operator selected that pool; the submission is made by the operator party alone. Protects INV-4, INV-15. **Test:** backend unit test that grant creation without an approved decision is impossible; ledger evidence (grant cid) stored with the decision.

### OFF-2: Revocation archives every grant and is confirmed from the ledger
**Owner:** backend. Revoking a trader archives all their grants across pools in one submission and marks them revoked only after the ledger shows no active grant for (operator, trader, any pool). Protects INV-30. **Test:** two grants, revoke, ACS query empty.

### OFF-3: Trader keys never leave the wallet
**Owner:** client and wallet. The trader party is registered as an external party by the trader's wallet; every trader submission (requests, recovery) is prepared by the backend and signed interactively in the wallet; the backend holds no trader key and never submits as a trader. Protects INV-6. **Test:** backend configuration has no trader signing material; request flow requires a wallet signature.

### OFF-4: Reserves and configuration are served only to grant holders
**Owner:** backend API. Reserves (for client-side quoting), pair, fee, initial ratio and halt status are served to a trader only for pools where the trader holds an active grant; the API never serves another trader's requests, receipts or allocations. Complements INV-7, INV-8. **Test:** API authorization tests per pool and role.

### OFF-5: The backend serves the current venue contracts as disclosed contracts
**Owner:** backend. Request preparation attaches the current `PoolConfig` (and `Pool` if needed) as disclosed contracts; the backend refreshes them from the ledger and never caches a replaced configuration. A stale configuration fails on ledger (INV-44). **Test:** fee update followed by a request succeeds without manual refresh.

### OFF-6: Pool discovery shows access status truthfully
**Owner:** backend and frontend. Traders see only pools they have access to; operators and `dvv` see all pools and their status; the catalogue is refreshed from the ledger (pool, configuration, grant contracts). **Test:** catalogue reflects a grant archived out of band.

## Request preparation (client, wallet, backend)

### OFF-7: What the wallet shows is what the ledger enforces
**Owner:** client, wallet, backend. The quote shown to the trader (amounts, `minOut` or minima, ratio bounds, deadline) equals the terms encoded in the settlement id and the allocation metadata; the backend cannot alter a term after signing because INV-22 pins the id. Wallets must render the documented metadata keys. **Test:** end-to-end test that the signed allocation's id decodes to the displayed terms.

### OFF-8: Deadlines are minutes, and the backend never submits against an expiring request
**Owner:** client (default), backend (policy). Default `settlementDeadline` is minutes from preparation; the backend does not include in a batch a request whose deadline is within the ledger-time tolerance of now, to avoid paying traffic for a rejection. Complements INV-18. **Test:** batch builder excludes near-deadline requests.

### OFF-9: Inputs are consolidated before a request
**Owner:** client. The client merges the trader's holdings so each request supplies one holding per asset of sufficient amount; the backend rejects a preparation with insufficient single-holding balance. Complements INV-6. **Test:** fragmented balance triggers a merge step.

### OFF-10: Requests are stored keyed by their settlement id with ledger evidence
**Owner:** backend. Every request record holds the settlement id, allocation cids, grant cid, trader party and terms; status transitions (pending, skipped, settled, cancelled, expired, recovered) happen only on ledger evidence (receipt, choice result, archived allocation, cancel result). The database is a cache of the ledger, never the source of truth. Complements INV-25, INV-60, INV-64. **Test:** replaying the ledger rebuilds the request table.

### OFF-30: Every quote comes with the disclosed state it was computed from
**Owner:** backend API and client. With every quote the backend serves the current `PoolState` as an explicitly disclosed contract beside the reserve figures, and the client's participant authenticates it before the quote is shown; the client refuses a quote whose figures differ from the disclosed state. Backend side of INV-61. **Test:** the API response carries the disclosed state; a mismatched figure is rejected by the client.

### OFF-31: Quotes are signed and retained
**Owner:** backend. Every served quote (pool cid, state cid, reserves, fee, time) is signed with the operator party's key; the quote hash is written into the request's allocation metadata under the documented key; signed quotes are retained for the auditor's retention period and served to the auditor on request. Backend side of INV-62. **Test:** the quote hash in a settled allocation matches a retained signed quote.

### OFF-32: The trader sets the slippage tolerance and sees the bound before signing
**Owner:** frontend and client. The tolerance behind `minOut` (and behind `minLpOut`, the ratio bounds and the withdrawal minima) is chosen by the trader, with a documented default; the resulting `minOut` or minima are shown in token units next to the quoted output before the wallet signs. Complements INV-55, INV-38, INV-39 (review M-02). **Test:** UI test that the signed `minOut` equals the displayed value for the chosen tolerance.

### OFF-33: Liquidity bounds may reference a market price, not only the served reserves
**Owner:** frontend and client. The LP's ratio bounds and minima are derived from the LP's own tolerance; where an external reference price is available the client offers it as the basis, so the bounds are not only as tight as the operator's served reserves allow. Complements INV-38, INV-39 (review M-03, auditor comment). **Test:** bounds computed from a reference price differ from served-reserve bounds when the two disagree.

## Settlement operations (backend)

### OFF-11: Arrival order is ledger order, no hand-picking
**Owner:** backend. Each pool keeps one queue per family (swap, deposit, withdrawal) in arrival order, where arrival order is the ledger order in which the requests' allocations were created (record time, then offset), not the backend's receipt time, so the auditor can verify first-come-first-served from the ledger alone (review M-05). A batch is a prefix of that queue of at most 20 requests, cut at the size cap or at the batch interval; the next batch starts where the previous one ended. A request is left out only when the contract skips it (INV-64), the pre-flight predicts a skip (OFF-34), or the backend defers it for a non-transient cause recorded with a reason; nothing is reordered or skipped otherwise. The initial deposit is batched alone. Complements INV-20, INV-24, INV-55, INV-56, INV-64. **Test:** batch builder property tests; audit log of deferrals; order equals ledger order.

### OFF-12: One in-flight settlement per pool, always against the latest state
**Owner:** backend. At most one settle submission per pool is in flight; each cites the latest `PoolState` and `PoolConfig` the backend witnessed; a rejection is retried from current state after re-running the pre-flight. Families are independent and a blocked family does not stop the others. Complements INV-19, INV-42. **Test:** concurrent batch attempts on one pool serialize.

### OFF-13: Submissions are idempotent and crash-safe
**Owner:** backend. Every submission carries a command id and deduplication period; after a crash the backend reconciles in-flight commands from the ledger before resubmitting; an uncertain settlement is never followed by a cancel or a retry until its outcome is known. Complements INV-43. **Test:** kill-and-restart during a settle yields exactly one outcome.

### OFF-14: Every settlement passes the compliance gate
**Owner:** backend (D1). Every party and every batch is screened by the operator's compliance checks before submission; each decision is logged off ledger with its inputs; nothing with PII or screening detail is written to the ledger; a rejected request is cancelled on ledger with an enumerated reason code (INV-58). **Test:** screening failure yields a cancel with the documented code and no settlement.

### OFF-15: Every exclusion is accounted for
**Owner:** backend. A request that was in a queue and is not in the batch that settled its neighbours is skipped by the contract (listed in the result), deferred (recorded, funds untouched), cancelled on ledger with a reason, or reported in the batch's metadata (trader's node did not confirm). The auditor can reconcile queue, batches and reasons (INV-60, OFF-28). **Test:** reconciliation report has no unexplained request.

### OFF-16: Preview and deferral never release funds
**Owner:** backend and frontend. Previewing a batch, deferring a request or returning it to the queue changes nothing on ledger; funds leave an allocation only by settlement, by the on-ledger cancel or by the trader's withdrawal. **Test:** preview and defer produce no ledger commands.

### OFF-34: Pre-flight simulation, then requeue of what the contract skips
**Owner:** backend. Before submitting a batch the backend folds the curve and the liquidity formulas over the batch in fill order against its view of the active contracts, checks each request's signed limits, checks that each allocation is still active and committed, that the instrument is not paused, and that the deadline margin exceeds the ledger-time tolerance plus the expected confirmation time; requests predicted to fail are left out. Requests the contract nevertheless skips (INV-64) are returned to the head of their queue with their retry count incremented, funds untouched. Complements INV-55, INV-64 (review L-05). **Test:** a request predicted to fail is excluded before submission; a skipped request reappears at the head of its queue.

### OFF-35: Resubmit rule and retry cap
**Owner:** backend. A batch rejected by the ledger is diagnosed from the error; the offending request is removed and the batch resubmitted from current state. A request skipped or excluded more than the configured cap of consecutive attempts is cancelled on ledger with the reason `limit-not-met` (INV-58) and its trader is told to re-quote. Complements INV-58, INV-64 (review L-05). **Test:** a request with an unreachable `minOut` is cancelled after the cap; the others in its batches settle each round.

## Funds return and recovery

### OFF-17: Funds return automatically for the documented causes
**Owner:** backend. The operator cancels a request's remaining allocations (INV-58) when a request fails the grant check, when the operator is replaced and the venue policy is to clear pending requests, when screening rejects it, or when it has hit the retry cap of OFF-35. A request that merely failed its signed limit is skipped and requeued (INV-64), not cancelled; the venue never cancels under a slippage bound of its own (review M-02). The cancellation is stored before release, performed independently of automatic settlement settings, and confirmed only when the ledger shows every allocation cancelled or recovered; an uncertain settlement is reconciled first (OFF-13). **Test:** each cause produces a cancel with its code; a single limit failure produces a requeue only.

### OFF-18: Recovery after the deadline needs no grant and is confirmed from the ledger
**Owner:** backend, client, frontend. After `settlementDeadline` the UI lists withdrawable allocations for swaps and liquidity alike; recovery is prepared per allocation and signed by the trader; no grant or operator action is required; the UI distinguishes funds returned (funded allocations) from receipt permissions released (receipt-only allocations) and marks a request recovered only when the ledger shows all its allocations consumed, including those recovered directly at a registry. Complements INV-32. **Test:** partial direct recovery followed by UI recovery of the rest.

## Pool administration and governance

### OFF-19: poolId and instrument pair are unique across the venue
**Owner:** backend (proposal) and `dvv` tooling (acceptance). The backend refuses to propose a `poolId` or an instrument pair that already exists in any pool or pending proposal, checking the pair in both orders; `dvv`'s acceptance tooling re-checks against the ledger before signing. This is the enforcement of INV-29 by decision (review L-02). **Test:** duplicate proposal rejected by the backend in either order; acceptance tooling rejects a duplicate that bypassed the backend.

### OFF-20: Listing policy vets every registry, including what it reveals
**Owner:** venue governance. Before a token is listed, its registry is checked for CIP-0112 V2 conformance (iterated allocations, allocate-and-settle in one transaction, budget refund, consolidation, executor cancel), for fee-free legs, for disclosed freeze or seizure powers, for SCU-conformant upgrades, for signing its factory contracts with its admin (INV-45), and for its visibility model: who signs and observes its holdings, allocations, cancels and settlements, and whether any of those parties publishes what it sees. The outcome is a per-instrument privacy statement that the venue publishes to traders; an instrument whose registry makes reserves, pending orders or counterparties visible beyond the venue is listed only with that statement (review M-01). The policy also states whether LP tokens of the venue's own pools may be listed as instruments (OFF-36). Complements INV-7, INV-8, INV-45. **Test:** a conformance and visibility script run against each registry on LocalNet before listing.

### OFF-21: dvv actions are consortium-approved, externally signed, never automated by the operator
**Owner:** `dvv` consortium. Pool acceptance, fee updates, factory rotation (INV-45) and operator replacement (INV-47) are prepared as externally signed transactions and approved by the consortium's process; the operator backend holds no `dvv` signing authority and only submits the two-party settle and cancel choices. Protects INV-1, INV-3, INV-47. **Test:** operator credentials cannot produce a `dvv` signature.

### OFF-22: Operator replacement follows a drained, atomic procedure
**Owner:** `dvv` consortium and backend. Replacement: pause intake (OFF-23); settle or cancel pending requests per policy (INV-49, OFF-17); `dvv` exercises the replacement choice(s) (INV-47, INV-51); the new operator re-grants access to approved traders (INV-50); the backend re-keys its party configuration; the old operator's credentials are revoked. Nothing is recreated and reserves are untouched. The consortium commits to a replacement SLA, since LP exits wait on it (INV-63). **Test:** LocalNet rehearsal of the procedure with a pending request on each path.

### OFF-23: Pause stops intake, not recovery
**Owner:** backend. A paused pool accepts no new requests and submits no new settlements; in-flight batches finish; cancels and deadline recoveries stay available; the halt status is published to traders. **Test:** paused pool rejects requests and still allows recovery.

### OFF-36: LP-token transfer policy is an adopter decision, stated with the pool's compliance policy
**Owner:** adopter (venue governance). LP tokens are ordinary registry holdings and the venue's contracts do not restrict their transfer. An adopter that runs permissioned pools decides, and documents beside the pool's compliance policy, whether the LP registry ships a transfer factory at all, restricts settlement to `dvv` as executor, or leaves LP tokens freely transferable; whether LP tokens may be listed as instruments in other pools (OFF-20); and, if the LP registry ships a freeze or seizure capability, that this is a power of the venue itself and is disclosed as such. The reference implementation ships the permissive default and documents this choice (review M-06, L-07). **Test:** the deployment checklist records the chosen policy.

## Operations and security

### OFF-24: Key custody matches the party topology
**Owner:** all organizations. Operator party keys live on the operator's participant only; `dvv` is hosted across the consortium's nodes above threshold one with no single node able to confirm alone; trader keys stay in wallets (OFF-3); the auditor node, if any, has observation permission only. Protects INV-1, INV-2, INV-3. **Test:** topology inspection at deployment; threshold verified on `PartyToParticipant`.

### OFF-25: Ledger ingestion is idempotent and the backend's view is at most one batch behind
**Owner:** backend. ACS and transaction ingestion is idempotent and resumable from offsets; reserves served to clients come from the latest `PoolState` the backend witnessed; a backend that falls behind pauses quoting rather than serving stale reserves. Complements OFF-4, OFF-12, OFF-30. **Test:** replay from an earlier offset yields the same tables.

### OFF-26: Traffic is funded and monitored
**Owner:** backend operations. Validator top-up is configured, balance is monitored, intake is paused when the balance cannot cover a batch. **Test:** alerting on balance thresholds.

### OFF-27: Packages are vetted by the consortium and upgrades follow the SCU process
**Owner:** `dvv` consortium and release engineering. Every `dvv` host vets only audited venue DARs; releases keep the `upgrades:` lineage and pass `dpm upgrade-check`; rollouts define the meaning of each new `Optional` field for existing pools, drain pending allocations where needed, and move clients to by-package-name identifiers. Protects INV-46. **Test:** CI gate; LocalNet rollout rehearsal.

### OFF-28: The auditor replays every batch
**Owner:** auditor (optional). From its own `dvv` projection the auditor re-derives each batch's curve, checks each fill against its signed minimum, checks arrival order against the ledger order of the allocations (OFF-11), reconciles exclusions (OFF-15), compares signed quotes with the states they cite (OFF-31) and compares LP holdings with `lpTokenSupply` (INV-33). It detects and escalates; it cannot block. **Test:** auditor tool run against LocalNet batches with an injected violation.

### OFF-29: Activity and history show settled only with a receipt
**Owner:** backend and frontend. A request is shown as settled only when its receipt exists; as skipped only when a choice result lists it; as cancelled only when the cancel committed; as expired only after the deadline passed on ledger time; expected versus actual amounts come from the receipt's outcome. Complements INV-25, INV-60, INV-64. **Test:** UI status derived purely from ledger records.

---

## Existing Invariants (Extension Mode)

Baseline: HEAD 1871511 on `feat/daml-liquidity`. Extension: the uncommitted working tree of 2026-11-18, the decisions of 2026-11-19 that turn the operator from fixed to replaceable, and the design-review items applied in revision 3.

### Preserved
- INV-1, INV-2, INV-4, INV-9, INV-11, INV-12, INV-14, INV-16, INV-20, INV-31: creation, configuration and access invariants of `PoolFactory.daml` and `Pool.daml`.
- INV-22, INV-23, INV-26, INV-27, INV-32 (registry side): allocation binding, LP delivery and consumption rules in `Lib/Tokens.daml` and `Lib/Liquidity.daml`.
- INV-35, INV-36, INV-40, INV-41: the liquidity math.

### Modified
- INV-13: `PoolState.ensure` requires both holdings and `supply ≥ minimumLiquidity` in the funded shape.
- INV-21: backing validated at batch start and end; one holding per reserve asserted after each move; stated as "reserves change only through settled legs" (r3).
- INV-6, INV-41: single holding per asset on requests; consolidation is the trader's job (OFF-9); full-amount, no-successor settlement extended to swaps (r3).
- INV-32: recovery no longer passes through a `PoolAccess` choice.
- INV-37, INV-40: two-value rounding type; exact ratio bound; explicit initial root bound; swap rows (r3).
- INV-2, INV-15, INV-44, INV-46: the operator is now "the current operator" rather than a lifetime constant (decision of 2026-11-19), which the code does not yet implement; see INV-47 to INV-51 and the Step-Back Suggestion.
- INV-7, INV-8, INV-19, INV-25, INV-29, INV-34, INV-38, INV-39, INV-45, INV-54, INV-55, INV-58: reworded or extended in r3 from the design review (Revision Log).

### New
- INV-15 (settlement-time grant check), INV-3, INV-5, INV-7, INV-8, INV-10, INV-17, INV-18, INV-24, INV-27, INV-28, INV-29, INV-30, INV-33, INV-42, INV-43, INV-45, INV-46 (stated for the first time in revision 1).
- INV-47 to INV-60 and OFF-1 to OFF-29 (revision 2: operator handover, swaps, cancel, auditability, off-chain).
- INV-61 to INV-64 and OFF-30 to OFF-36 (revision 3: verifiable reserves, signed quotes, LP exit liveness, skip-and-requeue; disclosed state with quotes, quote retention, trader-set tolerance, market-referenced LP bounds, pre-flight and requeue, retry cap, LP-token policy).

## Invariant Coverage Matrix

### On-chain

| Function | Invariants | Enforcement | Existing tests |
|---|---|---|---|
| `PoolFactory_ProposePool` | INV-1, INV-5, INV-14, INV-29, INV-48 | controller operator; `requirePoolSettings` | `creationRequiresApprovedActorsAndValidSettings` |
| `PoolProposal_Accept` | INV-1, INV-5, INV-11 to INV-14, INV-29, INV-31, INV-45 | controller `settings.dvv`; factory fetch; `validateToken`; `ensure` of created templates | `proposalCreatesEmptyPool`, `acceptanceChecksFactoryAndTokenAdmins` |
| `PoolProposal_Reject`, `PoolProposal_Withdraw` | INV-31 | consuming; controllers | `proposalsCanBeRejectedOrWithdrawn` |
| `Pool.ensure` | INV-11 | creation-time structure | none (add) |
| `Pool_SettleSwaps` (stub → target) | INV-2, INV-5, INV-8, INV-15 to INV-22, INV-25, INV-27, INV-28, INV-37, INV-39 to INV-41, INV-43, INV-44, INV-52 to INV-57, INV-60, INV-61, INV-64 | `settleBatch` → swap settler | `settlementNeedsDvvAndOperator` only |
| `Pool_SettleDeposits` | INV-2, INV-5, INV-8, INV-15 to INV-25, INV-27, INV-28, INV-33 to INV-35, INV-37 to INV-41, INV-43, INV-44, INV-60, INV-61, INV-64 | `settleBatch` → `settleDepositRequest` | `LiquidityTests` (8), `SettlementChecks` (10) |
| `Pool_SettleWithdrawals` | INV-2, INV-5, INV-8, INV-15 to INV-23, INV-25, INV-27, INV-28, INV-33, INV-36 to INV-41, INV-43, INV-44, INV-60, INV-61, INV-63, INV-64 | `settleBatch` → `settleWithdrawalRequest` | lifecycle, batch, limits, terms, expiry scripts |
| cancel choice (target) | INV-5, INV-6, INV-15, INV-18, INV-43, INV-58, INV-59 | controller dvv + operator; `Allocation_Cancel` with id check | none |
| operator replacement (target) | INV-1, INV-47, INV-48, INV-49, INV-50, INV-51, INV-63 | consuming dvv choice | none |
| `PoolConfig.ensure`, `PoolConfig_Update` | INV-1, INV-12, INV-44, INV-45 | `ensure`; `eInvalidFee`; consuming; factory re-validation (target) | `dvvUpdatesFee`, `invalidFeesPreserveConfiguration` |
| `PoolConfig_GetPool` | INV-5, INV-9 | controller operator; authority match | `operatorReadsPool`, `getPoolRejectsWrongAuthority` |
| `PoolState.ensure`, `PoolState` disclosure | INV-13, INV-36, INV-53, INV-61 | creation-time structure; disclosed-contract authentication | `proposalCreatesEmptyPool` |
| `PoolAccess` (create) | INV-4, INV-30, INV-50 | signatory operator | `onlyOperatorGrantsAndOnlyTraderUsesAccess` |
| `PoolAccess_RequestSwap` (stub → target) | INV-4 to INV-7, INV-15 to INV-18, INV-22, INV-26, INV-39, INV-41, INV-42, INV-43, INV-52, INV-62 | `loadPool`; swap request | `Onboarding` (3) |
| `PoolAccess_RequestLiquidityDeposit` | INV-4 to INV-7, INV-15 to INV-18, INV-22, INV-26, INV-39, INV-41, INV-42, INV-43, INV-62 | `loadPool`; `requestDeposit` | `Onboarding`, `invalidDepositTermsAreRejected`, lifecycle |
| `PoolAccess_RequestLiquidityWithdrawal` | same as deposit | `loadPool`; `requestWithdrawal` | `Onboarding`, `invalidWithdrawalTermsAreRejected`, lifecycle |
| `loadPool`, `checkAccess` | INV-9, INV-10, INV-15, INV-48, INV-50 | mismatch assertions; grant fetch | access scripts |
| `loadConfig`, `loadConfigAndState` | INV-9, INV-10, INV-19 | mismatch assertions; cid addressing | `staleOrForeignStateIsRejected` |
| `validateBatch` | INV-20, INV-27 | size and uniqueness | `batchShapeIsValidated` |
| `validateBacking`, `holdingAmount` | INV-21, INV-28, INV-41 | holding fetch and equality on the recorded cids | `forgedStateIsRejected`, `assertBacking` |
| `settleBatch`, `settleRequests` | INV-8, INV-15, INV-16, INV-25, INV-28, INV-60, INV-61, INV-64 | fold; receipts with state cid (target); skip list (target); one state replacement | batch and receipt scripts |
| `settleDepositRequest` | INV-17, INV-24, INV-33 to INV-35, INV-38, INV-39, INV-64 | term re-validation; amounts; limit checks before registry calls | `LiquidityTests`, `ratioBoundsAreEnforcedAtSettlement` |
| `settleWithdrawalRequest` | INV-17, INV-33, INV-36, INV-39, INV-64 | term re-validation; amounts; limit checks before registry calls | `withdrawalLimitsAreEnforced`, `roundingFavoursThePool` |
| swap settler (target) | INV-17, INV-53 to INV-57, INV-64 | swap math; `minOut` skip; two `settleAsset` moves | none |
| `requestDeposit`, `requestWithdrawal`, swap request (target) | INV-6, INV-16, INV-17, INV-18, INV-22, INV-32, INV-39, INV-49, INV-52, INV-62 | `requireTraderDistinct`; validation; allocation specs with metadata keys | `Onboarding`, `SettlementChecks` |
| `depositAmounts`, `validateDepositAmounts` | INV-34, INV-35, INV-37, INV-38, INV-39 | pure math plus limit checks | clamp, rounding, precision scripts |
| `withdrawalAmounts` | INV-36, INV-37 | pure math | `roundingFavoursThePool` |
| swap math (target) | INV-37, INV-40, INV-53, INV-54 | `mulDiv` with floors | none |
| `settleMint`, `settleBurn` | INV-3, INV-11, INV-22, INV-23, INV-33 | mint/burn account allocations; delivery checks | `lifecycleMintsRefundsAndBurns` |
| `settleAsset`, `allocate`, `settlePair`, `checkAllocation` | INV-3, INV-6, INV-21, INV-22, INV-27, INV-45, INV-57, INV-59 | spec equality; `Settled None`; `singleHolding`; recorded-cid inputs only | `settlementChecksTermsAndAuthority`, lifecycle |
| `depositId`, `withdrawalId`, swap id, `poolSettlement`, `minimumMetadata` | INV-22, INV-49, INV-52, INV-60, INV-62 | term encoding; `cid = poolCid`; `executors = [dvv]`; metadata keys | `settlementChecksTermsAndAuthority` |
| `validateToken` | INV-14, INV-45 | admin equality via public fetch | `acceptanceChecksFactoryAndTokenAdmins` |
| `liquidityRatio`, `mulDiv`, wide helpers, `integerSquareRoot`, `initialLpSupply` | INV-37, INV-40 | guards and exact arithmetic | `MathTests` (6) |
| `quantized`, `validFee` | INV-12, INV-41 | floor-equality checks | precision and fee scripts |
| `LiquidityReceipt`, `SwapReceipt` (target) | INV-1, INV-8, INV-25, INV-60, INV-61 | signatory dvv; observers operator and trader; consumed state cid (target) | `receiptsRecordEachSettlement` |

### Off-chain, by user story

| User story (docs/user-stories.md) | Off-chain invariants | On-chain counterpart |
|---|---|---|
| Request onboarding; Onboard users | OFF-1, OFF-2, OFF-3, OFF-24 | INV-4, INV-15, INV-30 |
| Request pool creation; Track; Review proposals | OFF-19, OFF-20, OFF-21, OFF-36 | INV-14, INV-29, INV-31, INV-45 |
| View pools | OFF-4, OFF-6, OFF-30 | INV-7, INV-61 |
| Request a swap | OFF-5, OFF-7, OFF-8, OFF-9, OFF-10, OFF-30, OFF-31, OFF-32 | INV-52, INV-22, INV-55, INV-61, INV-62 |
| Recover an expired swap / liquidity allocations | OFF-18 | INV-32 |
| Run settlements; Review a batch before dispatch | OFF-11 to OFF-16, OFF-25, OFF-26, OFF-34, OFF-35 | INV-20, INV-24, INV-25, INV-55, INV-56, INV-64 |
| Receive funds back after rejection | OFF-17, OFF-13, OFF-35 | INV-58, INV-59 |
| Request to provide / withdraw liquidity; Watch the position | OFF-5, OFF-7, OFF-8, OFF-9, OFF-10, OFF-4, OFF-30, OFF-31, OFF-32, OFF-33 | INV-34 to INV-39, INV-61, INV-62, INV-63 |
| Check activity and history; Venue activity | OFF-10, OFF-29 | INV-25, INV-60 |
| Pause and resume a pool | OFF-23 | none (see Open Questions) |
| Replace the venue operator | OFF-22, OFF-21 | INV-47 to INV-51, INV-63 |
| (not a story) packages, vetting, auditor | OFF-27, OFF-28 | INV-46, INV-60 |

## Out of Scope

- Venue-level pause flag on ledger: the user story places pause in the backend (OFF-23); an on-ledger `paused` field on `PoolConfig` is an option recorded in Open Questions, not an invariant.
- Cross-synchronizer reassignment: the design assumes one synchronizer.
- Registry-internal behaviour (freeze, seizure, supply inflation by a registry admin, what a registry's settlement nodes reveal): delegated to the listing policy (OFF-20).
- LP-token transferability on ledger: an adopter decision (OFF-36), not a venue contract restriction.
- Traffic cost figures and app rewards accounting: operational (OFF-26).
- Protocol-fee switch, TWAP oracle, alternative curves, uniform clearing price per batch: extension points or product changes outside this app.
- Design-review items not applied by the dev's choice (2026-11-19): per-request versus per-batch settlement-id clarification (review L-05 comment), reason-code sensitivity wording (M-01), `dvv` party governance and registry-package vetting statements (L-07), related-party disclosure to the auditor and post-batch price publication (M-05), a consortium-member pause and a delegation expiry (M-04), dust-pool listing policy (L-03), a bad-operator incident playbook (M-04 comment). They remain in the proposal list in the vault for a later revision.

## Dev Notes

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

On the disclosure question (INV-61): disclosure lets the trader verify authenticity, because the contract id commits to the payload and the participant validates a disclosed contract before use; it does not prove the state is still current. The on-ledger bounds cover the gap at settlement, and the consumed state cid on the receipt lets the trader check afterwards which state their request was priced on.

On `upgrades:` and `dpm upgrade-check`: `upgrades:` in `daml.yaml` names the previous version's DAR, and `dpm build` then type-checks the new package against it under the Smart Contract Upgrade rules (fields only appended as `Optional`, no removed fields, choices or constructors, no key added or removed, templates and interfaces kept). `dpm upgrade-check` takes a set of DARs and runs the same compatibility validation a participant performs when a DAR is uploaded, without needing a running participant; docs/dex.md § Smart Contract Upgrade Process prescribes `--both` to check the lineage in both directions. Check `dpm upgrade-check --help` on 3.7.1 for the exact flag before wiring it into CI.

## Open Questions

1. Operator handover shape: configuration-field (option A) or delegation contract (option B); see the Step-Back Suggestion. Also: does the venue policy keep pending requests across a handover (re-grant then settle) or clear them (cancel)? OFF-17 and OFF-22 allow both.
2. INV-8: confirm against the OpenZeppelin registry's source where output holdings are created in `SettleBatch`, then add the two-trader privacy query test.
3. INV-18: confirm the registry asserts the allocation deadline at settlement as well as at withdrawal.
4. INV-58: define the documented metadata key and the enumerated reason codes (screening, limit-not-met after the retry cap, access-revoked, operator-replaced, no-confirmation).
5. INV-56: define the batch `meta` key for exclusions and whether `batchId` is part of the swap settlement id.
6. INV-62: define the quote hash key, the signed-quote format and the retention period.
7. INV-64: the result shape for skipped requests (per-request `Either reason outcome` versus a separate list) and whether a skipped request should also produce a lightweight on-ledger record for the auditor beyond the choice result.
8. OFF-23: should pause also exist on ledger as an `Optional` `paused` flag on `PoolConfig`, so that a settle under a paused configuration fails regardless of backend state?
9. INV-46: add `upgrades:` and `dpm upgrade-check` to the build once a first DAR is released.
10. The operator's backend needs reserves to quote (OFF-4) but `PoolState` has no observers (INV-7); in the minimal deployment the operator hosts `dvv` and sees it. If an operator does not host `dvv`, decide between `observer venueOperator` on `PoolState` (reserves visible to the operator, consistent with "the operator sees everything") and reading reserves from witnessed batch results.

## Step-Back Suggestion (Optional)

**Target stage:** design
**Severity:** Recommended — improves quality (Critical for the handover decision to be implementable)
**Issue:** The dev decided that `dvv` can replace the venue operator and that all on-chain logic follows. The current code fixes the operator as a field of `Pool`, `PoolConfig`, `PoolFactory` and as the signatory of `PoolAccess` and `PoolProposal`, and the docs describe archive-and-recreate. Replacing the operator today would recreate `Pool`, which changes the pool cid and invalidates every pending allocation (they bind `cid = poolCid`).
**Current workaround:** INV-47 to INV-51 state the target behaviour independently of the mechanism, and the existing checks (`access.venueOperator == config.venueOperator`) already give "grants are per operator" for free once the operator is read from a replaceable contract.
**Why step-back would be better:** two shapes are coherent and the choice affects the API, the tests and the backend:
- **Option A, configuration field.** `venueOperator` becomes a variable field of `PoolConfig`; `Pool` drops its operator and observer; the three settle choices and the cancel choice move to `PoolConfig` (nonconsuming, `controller dvv, venueOperator`) and fetch `Pool` under `dvv`'s authority; `PoolConfig_ReplaceOperator` (consuming, `controller dvv`) is the handover; `PoolFactory` gets the same choice. Per-pool handover, no new template.
- **Option B, delegation contract.** As docs/dex.md § 4.2: `VenueDelegation` (signatory `dvv`, observer operator) whose nonconsuming choices, controlled by the operator, exercise `Pool` choices that become `controller dvv` only; `VenueDelegation_Revoke` and a new delegation are the handover. Venue-wide handover in one contract, matches the published design, and makes "dvv's authority is reachable only through delegation" literally true. `PoolConfig`'s observer must then be dropped or also follow the delegation.
Either way `Pool` and `PoolState` are never recreated, pending allocations survive, and grants are re-issued. The design stage should pick one, update docs/dex.md § 4, the flow pages and the operator user story accordingly.

The dev decides whether to act on this. This is a suggestion, not a blocker.

## Revision Log

- **r3 (2026-11-19):** design-review items applied as authorized. Edited INV-3 (key holders), INV-6 (full-amount, no-successor settlement for swaps), INV-7 (reserves not secret, no on-ledger observer status only), INV-8 (venue adds no cross-trader leak; registry outside control), INV-19 (pool addressed by cid, never by key), INV-21 (reserves change only through settled legs; stray holdings never counted), INV-25 and INV-27 (skip list), INV-29 (both instrument orders), INV-34 (minimum tranche rationale re-based), INV-37 (swap rows, exact-output row), INV-38 and INV-39 (LP bounds as the M-03 answer), INV-45 (factories in configuration, never per batch, admin-signed factories), INV-52 (`amountIn` from funding, no next-iteration funding), INV-54 (booked-reserves form), INV-55 and INV-58 (trader's own `minOut` the only threshold; skip and requeue; cancel after the cap), INV-60 (order from ledger, state cids, quote hashes). Added INV-61 (served reserves verifiable by disclosure; receipt state cid), INV-62 (signed quotes in metadata), INV-63 (LP exit liveness bounded by operator replacement), INV-64 (skip on ledger, requeue off ledger). Edited OFF-10, OFF-11 (ledger order, cut-off rule), OFF-15, OFF-17 (requeue, cancel after cap), OFF-19 (both orders), OFF-20 (visibility check, per-instrument privacy statement, admin-signed factories, LP-token listing), OFF-22 (SLA), OFF-25, OFF-28, OFF-29. Added OFF-30 to OFF-36. Removed the Out of Scope note that the review was unavailable; listed the review items not applied.
- **r2 (2026-11-19):** whole-app scope. Added INV-47 to INV-60 (operator handover, swap request and settlement, cancel, auditability) and Part B (OFF-1 to OFF-29). Status tags on every on-chain invariant. INV-29 delegated to the backend (OFF-19); INV-3 and INV-33 marked trust assumptions; INV-7 answers the "observe PoolConfig directly" question; INV-45 carries the proposed fix; INV-12 notes `initialRatio` is first-deposit-only; INV-46 explains the build gates. Removed the resolved question on `initialRatio`. Added the Step-Back Suggestion on the handover design.
- **r1 (2026-11-19):** initial extraction from the liquidity branch, 46 invariants.
