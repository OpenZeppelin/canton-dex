# Threat model: privacy-preserving DEX on Canton

This threat model defines the scope of the security review and penetration tests for the DEX reference implementation.

- What does the DEX protect? See sections 1 to 4.
- What can go wrong? See section 5.
- Which controls limit the risk? See the Control and Status columns in section 5 and the assumptions in section 6.
- Which controls still need work? See section 7.

This source review covers commit `b1b1974`. `INV-n` (ledger) and `OFF-n` (off ledger) refer to [the invariants](../artifacts/03-invariants.md). See the [architecture](dex.md) and [contract flows](contracts/flows/) for the design. **Unverified** marks claims that the repository cannot confirm. Attack scenarios describe possible outcomes.

## 1. Scope

### 1.1 System summary

Each constant-product pool trades two CIP-0112 tokens. The party `dvv` owns the reserves and administers the liquidity provider (LP) token. It signs every venue contract except `PoolProposal`, which the operator signs. The operator runs the backend. Its party, `venueOperator`, uses `VenueDelegation` for settlement and cancellation. `dvv` signs the delegation and need not submit batches.

After approval and party verification, the operator issues a `PoolAccess` grant. The trader exercises a `PoolAccess_Request*` choice to lock funds in CIP-0112 allocations with `dvv` as executor. For Snap requests, the backend prepares the transaction. The wallet signs its hash and the backend submits it. A CIP-0103 wallet submits through its participant, which can belong to the venue. The pool calculates payouts from the signed terms and live reserves. After `settlementDeadline`, the trader can exercise `Allocation_Withdraw` at the registry without a grant (INV-32, TM-46).

### 1.2 In scope

| Component | Path | Security role |
|---|---|---|
| Daml contracts | [`app/contracts/daml`](../app/contracts/daml) | [`Pool.daml`](../app/contracts/daml/Pool.daml), [`VenueDelegation.daml`](../app/contracts/daml/VenueDelegation.daml), and [`PoolFactory.daml`](../app/contracts/daml/PoolFactory.daml) control pool creation, authority and settlement. Registry calls use [`Lib/Tokens.daml`](../app/contracts/daml/Lib/Tokens.daml). [`Lib/Math.daml`](../app/contracts/daml/Lib/Math.daml) and [`Lib/Liquidity.daml`](../app/contracts/daml/Lib/Liquidity.daml) calculate amounts. [`Lib/Swap.daml`](../app/contracts/daml/Lib/Swap.daml) defines swap terms. |
| Backend | [`app/backend`](../app/backend) | Holds operator credentials. Manages onboarding, grants, quotes, batches, cancellations and pauses. Prepares and submits Snap transactions. Optionally accepts pools as `dvv`. See [`schema.sql`](../app/backend/db/schema.sql). |
| Shared checks | [`app/shared`](../app/shared) | Checks Snap transactions and topology before signing. See [`prepared-request.ts`](../app/shared/src/prepared-request.ts), [`prepared-claim.ts`](../app/shared/src/prepared-claim.ts), [`topology.ts`](../app/shared/src/topology.ts). |
| Client and frontend | [`app/client`](../app/client), [`app/frontend`](../app/frontend) | Wallet adapters (MetaMask Snap, CIP-0103 extension, Wallet Gateway), Keycloak login, tolerance selection and display of quoted limits. |
| Deployment and CI | [`app/docker`](../app/docker), [`app/scripts`](../app/scripts), [`app/demo`](../app/demo), [`app/.env.example`](../app/.env.example), [`.github/workflows`](../.github/workflows) | LocalNet topology, identities and rights, default configuration, package upload, build gates. |

### 1.3 Out of scope

- The internals of token registries, Splice, Canton, Keycloak and the wallets. Sections 3 and 6 state what the DEX assumes about them.
- Cross-synchronizer settlement and external price oracles. `loadSynchronizerId` uses the configured synchronizer or requires a single connected synchronizer.
- The test-token faucet ([`faucet.md`](faucet.md)), except where its default configuration reaches a deployment (TM-35).
- Production hosting, including TLS, network policy, secret storage and backups. [`SECURITY.md`](../SECURITY.md) limits the repository to development and tests with synthetic assets.

### 1.4 Reference deployment

The ratings assume a fresh LocalNet deployment unless a row specifies another configuration.

- `ensureParties` in [`Bootstrap.daml`](../app/demo/daml/Bootstrap.daml) allocates or reuses a local `dvv` on the venue participant. The assumed single host and confirmation threshold of 1 are **unverified**. The design requires independent hosts and a threshold above 1 (INV-2, OFF-24).
- The operator service user has `CanActAs` operator, `CanReadAs dvv` and `IdentityProviderAdmin` (`ensureOperatorUser` in [`identities.ts`](../app/demo/identities.ts)).
- The backend enables its `dvv` client only with both `DEX_DVV_CLIENT_ID` and `DEX_DVV_CLIENT_SECRET`. The default stack supplies neither. `requirePoolAuthority` checks the client's Ledger API rights (TM-5).
- `isRegistrationOf` requires one confirming host and threshold 1 at Snap registration. The backend uses the venue participant. A linked party can have several hosts. After admission checks, [`admitParty`](../app/backend/src/onboarding/party-admission.ts) returns `venue` if the venue participant can confirm, even with other hosts.
- The demo [Wallet Gateway configuration](../app/demo/wallets.ts) uses the venue participant and a SQLite signing store. It enables Wallet Kernel and participant signing. `ensureWalletProvisioner` grants the provisioner `IdentityProviderAdmin`.
- In the demo, `dvv` also administers the traded test tokens and the LP instrument in one registry.
- [`config.ts`](../app/backend/src/platform/config.ts) loads `.env.local`, `.env` and `.env.example` in that order when present. The example supplies defaults for missing settings. [`compose.sh`](../app/scripts/compose.sh) also loads the example.

## 2. Assets

| Id | Asset | Where it lives | Property | Threats |
|---|---|---|---|---|
| A1 | Pool reserves | `PoolState` references two holdings in the `dvv` account `pool:<poolId>` | Integrity, availability | TM-1, TM-6, TM-8, TM-12 to TM-14, TM-17, TM-19, TM-55, TM-57, TM-61 |
| A2 | LP supply and LP holdings | `PoolState.lpTokenSupply`, `Pool.lockedSupply` and LP holdings with 10 decimals (INV-11) | Integrity | TM-6, TM-11, TM-13, TM-17, TM-18, TM-54, TM-55 |
| A3 | Trader and seed funds in flight | Committed allocations until settlement, cancellation or withdrawal | Integrity, availability | TM-2, TM-9 to TM-11, TM-13, TM-15, TM-16, TM-46, TM-47, TM-51, TM-55 |
| A4 | Fair execution | The curve, the signed bounds, batch order and timing, the reserves served with a quote | Integrity | TM-14, TM-20 to TM-26, TM-43 |
| A5 | `dvv` authority | `dvv` keys and hosting, `dvv` Ledger API rights, the `DVV` login | Integrity | TM-3, TM-5, TM-8 to TM-10, TM-34, TM-55, TM-57, TM-60 to TM-62 |
| A6 | Operator authority | `VenueDelegation`, the operator client secret, the operator service rights | Integrity | TM-1, TM-3, TM-4, TM-7, TM-34 to TM-36, TM-60, TM-62, TM-63 |
| A7 | Trader signing authority | Snap, extension or Gateway signing provider | Integrity | TM-40 to TM-45, TM-56, TM-60 |
| A8 | Private data | Pending requests, fills, holdings, applications, account and party links | Confidentiality | TM-27 to TM-33, TM-37 to TM-39, TM-42, TM-59 |
| A9 | Liveness and exit | Settlement, cancellation, fund return, recovery, LP withdrawal | Availability | TM-18, TM-19, TM-25, TM-46 to TM-54, TM-56, TM-58 |
| A10 | Off-ledger records | Queue, settlement attempts, reviews, party proofs, preparations in Postgres | Integrity | TM-37 to TM-39, TM-49, TM-50 |

## 3. Actors and trust

Check four kinds of authority separately. An API role permits access to an HTTP route. A Ledger API right lets a user act or read as a party. A Daml choice specifies the required authorizers. Party hosting determines which participants can confirm and how many must agree.

| Actor | What it controls | What it can do | Trusted for |
|---|---|---|---|
| `dvv` consortium | Party `dvv`, its hosts and the optional `DVV` login | Accept or reject proposals. Set fees and factories. Issue, revoke or hand over the delegation. Adopt pools. Use registry powers directly as LP admin and executor. | Restrict registry actions to venue choices (INV-3, INV-33). Vet packages and factories (OFF-20, OFF-27). Replace a failed operator (INV-63). |
| Venue operator (party) | `venueOperator`, `VenueDelegation` | Propose pools. Grant or revoke access, settle and cancel through the delegation. Select requests, order and submission time. The delegation requires authorized allocations. It cannot change the pricing formula or mint arbitrary LP amounts. | Ledger order (OFF-11), screening (OFF-1, OFF-14), accurate quotes (OFF-30) and timely settlement. |
| Operator backend and its administrators | Backend host, Postgres, Keycloak, venue participant and user rights | The service reads as `dvv` and submits signed Snap transactions. Administrators control logins, account roles, party links, hosting and Ledger API rights. | Protect secrets and records. Keep `dvv` submission rights off the operator node (OFF-24). |
| Trader and LP | Wallet account and, optionally, a participant | Submit requests, queue many requests under one grant and withdraw expired allocations. A trader who controls a confirming participant can withhold confirmation. | Nothing. |
| Token registry admin | Base, quote and LP registries | Supply registry implementations for allocation, settlement, cancellation and factory queries. Admin powers and visibility depend on the registry (TM-10 to TM-12, TM-31). | CIP-0112 conformance, fee-free transfers and disclosure of admin powers and visibility (OFF-20). |
| Participant operators | Venue, trader, `dvv` and registry nodes | Read the ledger views of hosted parties. Vet packages. Confirm, reject or delay submissions where permissions allow. | Correct confirmation and sufficient available hosts to meet each threshold. |
| Synchronizer | Sequencer and mediator | Sequence and timestamp messages. Delay or drop messages. Observe routing data (TM-33). | Liveness and ordering. Canton encrypts transaction views (P-2). |
| Wallet | Snap `npm:@chainsafe/canton-snap`, CIP-0103 wallets | Sign a hash (Snap), or prepare, sign and submit through its participant (CIP-0103). | Key custody (OFF-3) and accurate display of terms (OFF-7). |
| Auditor (optional) | Observation-only host of `dvv` | Read the `dvv` view and report violations. Cannot block transactions. | Confidentiality of the `dvv` view (OFF-28). The adopter supplies the auditor. |
| External attacker | Access to exposed services or the supply chain | Phish, steal tokens, exploit API or dependency bugs, use leaked defaults. | Nothing. |

## 4. Trust boundaries and data flow

```mermaid
flowchart LR
  subgraph T[Trader]
    W[Wallet: Snap, CIP-0103]
    BR[Browser: frontend and client]
    TN[Own participant, optional]
  end
  subgraph V[Venue operator]
    FE[Frontend server]
    API[Backend API]
    DB[(Postgres)]
    KC[Keycloak]
    VP[Venue participant: operator, local dvv, Snap traders]
  end
  DN[dvv co-hosts, target]
  RG[Registries]
  S[Synchronizer]
  FE -- B1 code --> BR
  BR -- B2 JWT, signatures --> API
  KC -- tokens --> BR
  BR -- B3 hash or commands --> W
  W -- B4 CIP-0103 submit --> TN
  W -- B4 venue-hosted wallet --> VP
  API -- B4 Snap execute, B5 rights --> VP
  API --> DB
  VP -- B6 propose --> DN
  DN -- B6 accept, B7 delegate --> VP
  VP -- B8 allocate, settle, cancel, withdraw --> RG
  TN -- B8 allocate or withdraw --> RG
  W -. B9 hosting .-> VP
  W -. B9 hosting .-> TN
  VP & TN & DN & RG -- B10 --> S
```

| Id | Boundary | What crosses | What checks it | Evidence of completion |
|---|---|---|---|---|
| B1 | Venue server to browser | Frontend and client code, including the checks of prepared transactions | Nothing independent of the venue (TM-40, TM-41) | None. |
| B2 | Browser to backend API | Keycloak JWT and signatures to the API. Reserves, quotes and preparations to the browser. | [`jwtVerify`](../app/backend/src/iam/authentication.ts) checks RS256, issuer, audience, subject and expiry. `registerAuthentication` checks the stored role and denies undeclared access. | Postgres stores reviews, preparations and party proofs. Ledger actions require separate authority. |
| B3 | Client to wallet | Snap receives a key index, a 32-byte transaction hash and display text. Registration uses a topology multihash. CIP-0103 receives commands and disclosures. | `verifyPrepared*` checks the Snap payload and hash in the browser. `verifyLiquidityCommand` checks disclosure IDs and templates. | `verifySignedHash` checks the Snap signature against the saved hash. The CIP-0103 adapter checks the grant on the wallet's participant. |
| B4 | Submission to a participant | The backend calls [`executeAndWait`](../app/backend/src/canton/interactive-submission.ts) for Snap. A CIP-0103 wallet submits through its participant. | Daml authorization and confirmation by the required hosts. | A committed `PoolAccess_Request*` result identifies the allocations. |
| B5 | Backend to venue participant | Trader token for Snap requests, operator token for venue actions and optional `dvv` token for acceptance. | Ledger API rights, `loadVenueDvv` and `requirePoolAuthority` (TM-5). | `settlements` stores the command ID and starting offset before each attempt. Ledger history establishes the outcome. |
| B6 | Operator to `dvv` (listing) | `PoolProposal` with seed allocations and `PoolProposal_Accept` with `seedArgs`. | `PoolProposal_Accept` checks the factory, operator and `dvv`, validates tokens and settles the seed (INV-14, INV-24). | `Pool`, `PoolConfig`, `PoolState` and a seed receipt from one transaction. |
| B7 | `dvv` to operator | `VenueDelegation` carries `dvv` authority into `Pool_Settle*`, `Pool_CancelRequest` and grant choices. | The operator controls these delegation choices. `loadConfig` and `delegatedConfig` check the operator for settlement and grants. Cancellation reads no configuration. | A batch returns one outcome per request and one receipt per fill. `settleBatch` replaces `PoolState` once if any request settles. |
| B8 | Venue and trader to registry | `dvv` acts on factory queries, pool allocations, settlement and cancellation. Traders authorize their allocations and withdraw after expiry. | `validateToken` checks factory admins. `requireRegistryAllocation` checks contracts before cancellation. `settlePair` requires `AllocationResult_Settled None` for both allocations per asset. | One holding per reserve. `settleMint` verifies the exact LP holding. `cancelAllocations` requires `AllocationResult_Cancelled`. |
| B9 | Trader to hosting participant | Permission to confirm for the party. | Snap registration checks the venue host and package vetting. `admitParty` checks hosting for linked parties and package vetting when remote hosts exist. | The effective `PartyToParticipant` mapping. |
| B10 | Participants to synchronizer | Encrypted views, recipients, timing | Canton protocol and confirmation thresholds | Record time and participant-local offset. |

## 5. Threats

**Layer** identifies the control owner or mechanism. **Ledger** means Daml. **Canton** means protocol or topology. **Backend** and **Client** identify application code. **Ops** covers deployment and CI. **Policy** covers governance and listing decisions. **None** means no control.

**Status** describes the current control. **Mitigated** means it blocks the attack under the stated assumptions. **Partial** means it limits the attack. **Open** means a required control is missing. **Accepted** means the design accepts the risk (section 6).

Ratings describe the remaining impact. **High** covers lost reserves or LP backing, payments outside signed limits, compromised party authority or blocked recovery after expiry. **Medium** covers losses within signed limits, temporary locks, disrupted settlement, compliance failures or disclosure of private data. **Low** covers delays, traffic costs and disclosure of nonsecret data.

### 5.1 Authorization and delegation

| Id | Attack | Impact | Control | Layer | Status |
|---|---|---|---|---|---|
| TM-1 | The operator forges a `PoolState` or receipt, or calls `Pool_Settle*` directly on a disclosed pool. | Inflated reserves let withdrawals drain the pool. A false receipt misreports a fill. | `dvv` signs the pool, configuration, state, receipts, grants and delegation (INV-1). `VenueDelegation` supplies the `dvv` authority the operator needs for settlement (INV-2, INV-5). `validateBacking` checks the state before each batch and the successor when a request settles (INV-21). | Ledger | Mitigated unless the operator controls `dvv` (TM-55). |
| TM-2 | A trader forges a grant, uses another trader's grant or substitutes a foreign configuration. The operator tries to spend a trader's holdings. | Unscreened access or spending without consent. | `dvv` signs `PoolAccess`. Only `trader` controls requests. `loadPool` checks the pool and `dvv`. `PoolConfig_GetPool` also checks `dvv`. `accessMatches` checks the pool, `dvv` and trader (INV-4, INV-9, INV-15). `allocate` uses `accountParties` for the authorizer (INV-6). | Ledger | Mitigated. |
| TM-3 | `dvv` issues two delegations. One survives revocation or handover of the other. | The remaining operator can cancel pending requests across the venue. | `Pool_CancelRequest` reads no configuration. `loadConfig` and `delegatedConfig` check the operator for settlement and grants (INV-48). `loadDelegatedContracts` requires one venue delegation for proposals. `loadSettlementPool` requires one for the submitting operator. | Ledger, Backend | Partial (Medium). `dvv` must enforce uniqueness across operators (INV-47). |
| TM-4 | A trader retains a second grant or a grant from before a handover. | The ledger still allows requests and settlement after approval ends. | `VenueDelegation_RevokePoolAccess` archives one grant. `accessMatches` accepts any active matching grant at settlement. Grants survive handover (INV-30, INV-50). | Ledger | Open (Medium). `requireVerifiedParty` checks approval for new trade requests. The backend lacks a revocation workflow (OFF-2). |
| TM-5 | An attacker controls a `DVV` login linked to `dvv`, or changes the role and party link in Postgres. | With the optional client, one account can accept eligible pools without consortium approval. | `requireVenueDvv` checks the party link. `loadVenueDvv` in submission mode rejects operator rights to act as `dvv`. `requirePoolAuthority` requires the primary party `dvv` and only `CanActAs dvv`. `config.ts` requires separate client IDs and secrets. [`acceptPoolProposal`](../app/backend/src/venue/workflow.ts) rechecks eligibility (TM-8). | Backend | Open (High) when enabled. OFF-21 requires external approval and signing. |
| TM-6 | `dvv` accepts a duplicate `poolId`. Both pools use account `pool:<poolId>` and instrument `lp:<poolId>`. | LP tokens from one pool redeem reserves in the other (`test_duplicate_pool_id_lets_shares_redeem_across_pools`). | At proposal and acceptance, [`verifyPoolAvailable`](../app/backend/src/venue/proposal-ledger.ts) checks IDs, LP instruments and both pair orders against pools and current proposals. The `pool_proposals_open_pair` index reserves the pair (OFF-19). | Backend | Partial (High). The ledger permits duplicates (INV-29). All acceptance tools must check uniqueness. |
| TM-7 | The operator grants access without screening or settles for a trader who becomes restricted. | Compliance breach. | `reviewOnboarding` rejects self-review. `issueAccess` requires recorded approval and a confirmed party. The demo simulates documents. `VenueDelegation_GrantPoolAccess` requires no screening evidence. | Backend | Partial (Medium). The backend neither screens settlements nor sends the `Screening` cancellation reason (OFF-1, OFF-14). |

### 5.2 Listing and external dependencies

| Id | Attack | Impact | Control | Layer | Status |
|---|---|---|---|---|---|
| TM-8 | A proposal or `PoolConfig_Update` names a hostile registry factory. `validateToken` calls `AllocationFactory_PublicFetch` and `SettlementFactory_PublicFetch` as `dvv` before checking the returned admins. | A hostile factory could use `dvv` authority to issue an unauthorized delegation. | `PoolProposal_Accept` matches the operator and `dvv` against the live `PoolFactory`. It reads no delegation. [`listProposalReviews`](../app/backend/src/venue/pool-authority.ts) checks `hasFactoryOrigin` and the operator's seed. It issues a `reviewId` only if all factory IDs also match the configured registry. | Ledger, Backend, Canton | Partial (High). `dvv` must vet packages and pin factories on both paths (OFF-20). |
| TM-9 | A trader or proposer supplies a hostile `Allocation` contract ID for cancellation or rejection. | Foreign code could create a `VenueDelegation` for the attacker. | Before `Allocation_Cancel`, `requireRegistryAllocation` checks the settlement and requires the reported admin to be a pool token admin and signatory. `PoolProposal_Reject` calls no seed code (INV-67, [`ForeignAllocations.daml`](../app/contracts/tests/daml/ForeignAllocations.daml)). | Ledger | Mitigated if admins sign only trusted implementations. |
| TM-10 | The operator supplies crafted `tokenArgs` or `cancelArgs`. The `dvv` submitter controls `seedArgs`. | A registry could use the wrong context or disclose data under `dvv` authority. | The backend supplies `EMPTY_EXTRA_ARGS`. The venue forwards `ExtraArgs` without validating the context. `cancelAllocations` sets the reason key even if `cancelArgs` specifies another value. | Backend, Policy | Partial (Low). Registry handling of nonempty arguments is **unverified** (OFF-20). |
| TM-11 | A registry charges a fee, keeps a refund or underpays a trader. | The trader can receive less than the receipt or signed minimum specifies. | `validateBacking` checks reserve holdings. `settleMint` verifies LP delivery (INV-21, INV-23). `settleAsset` ignores the trader's returned holdings. | Ledger, Policy | Accepted (High per token). Registry fees and refunds are **unverified**. The venue lacks the OFF-20 listing policy. |
| TM-12 | A registry admin inflates supply and trades it into the pool, or freezes or seizes reserves. | The admin can drain the other reserve through swaps or halt settlement. | The curve prices quantities. `validateBacking` detects missing or mismatched holdings at settlement (INV-21). It cannot stop supply inflation. In the demo, `dvv` administers both tokens. | Ledger, Policy | Accepted (High per token). Registry powers are **unverified** (OFF-20). |
| TM-13 | The operator proposes a tiny seed or an off-market ratio. A proposal can also fail after the provider locks the seed. | Distorted opening price, rounding losses for early LPs or locked seed funds. | [`getPoolProposalError`](../app/shared/src/api/pool-proposals.ts) checks positivity, precision and upper limits. `dvv` accepts the opening price and settles the seed without minting LP (INV-24, INV-34). Seed allocations reference the factory, so a pool cannot cancel them. Only the provider can recover an unsettled seed after expiry (INV-66). | Ledger, Backend | Partial (Medium). No economic minimum (OFF-37). |

### 5.3 Settlement and pricing

| Id | Attack | Impact | Control | Layer | Status |
|---|---|---|---|---|---|
| TM-14 | The operator tries to change the swap payout, ignore earlier fills or give the fee to the trader. | LPs lose value. | `settleSwapRequest` calls `calculateSwapOutput` using the reserves left by preceding fills. It rounds the net input and output down, adds the full input to reserves and preserves LP supply (INV-52 to INV-54, INV-57). The batch specifies no payout. | Ledger | Mitigated. |
| TM-15 | The operator substitutes an allocation, reduces the input or minimum, reuses an allocation from an earlier iteration or tries to settle only one leg. | Payment without delivery or settlement outside signed terms. | `allocationMismatch` checks the settlement with its encoded terms, all specification fields and only the required metadata keys. It requires `numIterations == 0` (INV-17, INV-22). `settleBatch` commits both legs, receipts and the state change together (INV-25, INV-57). | Ledger | Mitigated within venue choices. See TM-11 and TM-55. |
| TM-16 | A batch repeats an allocation. A crash causes a retry, or cancellation races with settlement. | Double payout or double mint. | `validateBatch` accepts 1 to 20 requests and rejects duplicate allocations. Consumed contracts fail at fetch (INV-20, INV-27, INV-43, INV-59). The engine saves the command ID, calls [`findSettlement`](../app/backend/src/settlements/settlement-engine.ts) before retrying and uses offset deduplication for settlement attempts (OFF-13). | Ledger, Backend | Mitigated. |
| TM-17 | A sender donates to the pool account. An operator cites copied or foreign state. A depositor exploits mixed token precisions. | Incorrect share prices or excess LP tokens. | `PoolState` requires positive reserves and supply (INV-13). `loadConfigAndState` checks the pool. Only the two recorded holdings count. Checks cover account, instrument, precision and amount. A copy cannot reuse spent holdings (INV-19, INV-21, INV-28, INV-41). Shares and payouts round down. Costs round up. The burn limit excludes `lockedSupply` (INV-35 to INV-37). | Ledger | Mitigated. |
| TM-18 | An LP holds so few shares that one payout rounds to zero. | The LP cannot redeem that amount at the current reserves. | `withdrawalAmountsSkip` requires two positive payouts (`test_withdrawal_limits_supply_and_dust`). | Ledger | Accepted (Low). |
| TM-19 | A swap input takes a reserve outside the `Decimal` range. | The attempt aborts and can fail again until expiry. | `mulDiv` rounds as specified or fails (INV-40). `deferSwapRequests` defers a predicted `OutOfRange` swap and schedules `Limit` cancellation when deferral ends. | Ledger, Backend | Accepted (Low). An unexpected earlier skip can still cause overflow (OFF-34). |
| TM-20 | `dvv` raises `feeBps` or rotates a factory while swaps wait. | A trader can pay a higher fee if the output still meets `minOut`. A replacement factory might reject pending allocations (**unverified**). | `PoolConfig_Update` replaces the configuration and validates changed factories. `validFee` requires 0 to 9999 whole basis points. Requests disclose the configuration (OFF-5). Settlement reads the active configuration. Allocations bind to the pool (INV-12, INV-44, INV-45). | Ledger | Accepted (Medium). |

### 5.4 Ordering, timing and MEV

| Id | Attack | Impact | Control | Layer | Status |
|---|---|---|---|---|---|
| TM-21 | The operator grants an affiliate access and reads pending swaps as `dvv`. It places the affiliate's buy and sell around a trader's swap in one batch. | The affiliate can profit while the trader receives as little as `minOut`. | `traderDistinct` excludes only `dvv` and the current operator (INV-16). `settleRequests` follows the supplied order. The pool enforces `minOut` (INV-55, INV-56). The backend must enforce ledger order (OFF-11). | Ledger, Policy | Accepted (Medium). An auditor can compare batch order with ledger order (OFF-28). |
| TM-22 | The operator overstates the input reserve or understates the output reserve in a quote. `calculateSwapQuote` can then produce a lower `minOut` for the same tolerance. | A lower minimum permits worse fills (TM-21, TM-23). The trader lacks a signed record of the quote. | [`isSwapSnapshotFor`](../app/shared/src/api/swaps.ts) checks schema, pool ID, deadline range and matching state IDs. It never decodes `disclosedState` to verify reserves. The backend reads the fee from `PoolConfig`. Liquidity quotes include `stateCid` without the state payload. Batch receipts identify the consumed state (INV-61). | Client | Open (Medium). No independent check or signed quotes (INV-62, OFF-30, OFF-31). |
| TM-23 | The backend delays a signed Snap request or selects when to settle it. Near expiry, the participant's ledger time can cause a skip and `Deadline` cancellation. | The operator can choose favorable execution times or exclude a valid order. | [`prepareSnapRequest`](../app/backend/src/liquidity-requests/request-ledger.ts) sets `maxRecordTime` to 45 seconds from preparation or the earlier settlement deadline. `verifyPreparedSwap` checks expiry. `isSwapDeadlineInRange` uses the venue's deadline range. The client sets no independent 45-second cap. `expiredSkip` skips settlement at or after the deadline (INV-18). | Client, Ledger, Backend | Accepted (Medium). The dry run uses `Date.now()` without the OFF-8 margin. See P-3. |
| TM-24 | Liquidity requests queue by `created_at` then `id`. A deposit can settle after a price-moving swap. | The LP deposits at a worse ratio. | The signed ratio band and `minLpOut` limit the loss (INV-38, INV-39). Eligible swaps follow `ledger_offset` and `node_id`. Expired swaps get cancellation priority. `withSettlementTurn` alternates swaps and liquidity when both are ready. | Ledger, Backend | Partial (Medium). Liquidity lacks ledger ordering (OFF-11). |
| TM-25 | The operator omits a request from every batch. | Funds stay locked until expiry. | The trader can withdraw after the deadline (INV-32, TM-46). The backend records skips, deferrals and cancellations. Deferral leaves funds locked (OFF-16). Both settlement adapters send empty batch `meta`, so they omit reports of missing confirmation (INV-56, OFF-15). | Ledger, Backend | Accepted (Medium). |
| TM-26 | The operator cancels a competitor's valid request under a false reason. | The trader loses the fill. | `Pool_CancelRequest` accepts one of six codes. `cancelAllocations` records the reason for `dvv` to see. Cancellation returns the cited funds atomically without changing reserves or LP supply (INV-58, TM-51). | Ledger | Accepted (Low). The ledger cannot verify the reason. |

### 5.5 Privacy and data leakage

| Id | Attack | Impact | Control | Layer | Status |
|---|---|---|---|---|---|
| TM-27 | The operator service reads venue requests, allocations and receipts as `dvv`. Venue participant administrators can also read the views of hosted Snap parties. | The operator organization can see order flow and hosted traders' other holdings. | The service manages Ledger API users in the DEX realm with `IdentityProviderAdmin`. [Snap registration](../app/backend/src/onboarding/external-parties.ts) checks that realm. The full scope of rights the service can grant is **unverified**. | None | Accepted (Medium, D-2). |
| TM-28 | A `TRADER` account without a party or grant calls `GET /v1/pools`. | Polling reveals changes to reserves, supply and spot prices across the venue. | [`listTraderPools`](../app/backend/src/venue/pools.ts) returns every pool, including its pair and pause status. It sets `hasPoolAccess` without filtering. The swap snapshot requires a grant. INV-7 treats reserves as nonsecret. | Backend | Open (Low). OFF-4 and OFF-6 require restricted access. |
| TM-29 | Snap swap preparation and liquidity quotes disclose amounts to the backend before commitment. | An insider can trade ahead of an order, even if the trader abandons it. | `approveCip103Swap` sends swap amounts through the wallet to its participant. The venue can operate that participant. | Client | Accepted (Medium). |
| TM-30 | `getSuggestedPartyHint` derives the suggested Snap party name from the applicant's legal name. The linking Ping includes account and application IDs. | A reader can recognize a name or correlate the Ping with account records. | The operator can edit the hint. The application stores simulated document metadata off ledger. | Backend | Open (Medium). |
| TM-31 | A registry admin or observer reads allocations and settlements for its token. | The registry may learn reserves, counterparties and order flow. | The registry determines who sees each leg (INV-8). OFF-20 requires a published privacy statement per instrument. | Policy | Accepted (Medium). The venue supplies no statement. Registry visibility is **unverified**. |
| TM-32 | A trader tries to read another trader's requests or fills through venue contracts. | Disclosure of private orders. | Each receipt names one trader and the operator as observers. Each request has separate trader allocations. Batch choices add no observers. The trader receives no batch `meta` through those choices (INV-8). [`SwapTests.daml`](../app/contracts/tests/daml/SwapTests.daml) checks receipt isolation. | Ledger | Mitigated for venue contracts. See TM-31 for registry visibility. |
| TM-33 | The sequencer observes routing and timing. The mediator receives [informee messages](https://docs.canton.network/global-synchronizer/reference/observability-configuration). | Traffic patterns may identify batch times and participating nodes. | Canton encrypts transaction views (P-2). Exact message sizes and recipient details visible in this deployment are **unverified**. | Canton | Accepted (Low). |

### 5.6 Off-ledger backend and API

| Id | Attack | Impact | Control | Layer | Status |
|---|---|---|---|---|---|
| TM-34 | An attacker controls the backend host or obtains its service credentials. | The attacker can act as the operator. With the optional `dvv` credentials, the attacker can submit as `dvv` outside the acceptance API (TM-55). | The backend requires a separate `dvv` client and secret. The reference stack uses environment variables for secrets. | Backend | Open (High). OFF-21 requires external signing. |
| TM-35 | A deployment inherits `KEYCLOAK_ADMIN_PASSWORD=admin`, the operator secret, the database password or `DEX_FAUCET_DAR` from `.env.example`. | Public credentials or unintended issuance of test tokens. | `config.ts` and `compose.sh` both load defaults. `loadFaucet` needs a readable DAR, an active faucet for `dvv` and the operator, and matching registry rules. Each grant has a maximum. The faucet sets no lifetime cap. | Ops | Open (High) outside LocalNet. |
| TM-36 | A caller uses another role's route or steals an `OPERATOR` session. | A stolen session can authorize reviews, grants, pauses and proposals for that operator. | `registerAuthentication` denies routes without `access` and reads `accounts` on each request. New accounts start as `TRADER`. [Liquidity requests](../app/backend/src/liquidity-requests/route.ts), [positions](../app/backend/src/positions/route.ts) and [faucet](../app/backend/src/faucet/route.ts) actions require `TRADER`. Pool request lists require `OPERATOR` and delegated access. | Backend | Partial (Medium). A valid stolen token permits actions under the account's current role. |
| TM-37 | A trader supplies another account's request or allocation ID. | Unauthorized access to another trader's request. | Swap history, status and recovery require authentication. `requireAccountParty` reads the account's registered or linked party. `requireOwnSwapLeg` checks ownership for recovery without a grant. `requireStoredRequest` checks the saved liquidity request against the account. | Backend | Mitigated. |
| TM-38 | A trader links another party or replays a Ping. | Access to that party's activity or grants. | `challengeParty` and `confirmPartyChallenge` require a time-limited challenge for an approved application. [`findPing`](../app/backend/src/canton/ping.ts) checks template, signer, responder, challenge, synchronizer, offset and record time. `admitParty` checks hosting. With remote hosts, it also checks threshold and package vetting. `accounts.party_id` is unique. | Backend, Canton | Mitigated at linking. The proof establishes control at that time. |
| TM-39 | An attacker reads or alters Postgres records for applications, links, roles, reviews, pauses, preparations or results. Recovery URLs carry allocation IDs. | Identity and order data leak. Forged records can affect grants, `dvv` acceptance (TM-5) or displayed results. | Compose publishes Postgres on loopback. The backend reads committed choice results and then trusts saved outcomes (OFF-10, OFF-29). `createApp` enables logging. | Ops, Backend | Open (Medium, High with TM-5). Encryption at rest, log contents and retention are **unverified**. |

### 5.7 Client and wallet

| Id | Attack | Impact | Control | Layer | Status |
|---|---|---|---|---|---|
| TM-40 | A compromised page supplies a different transaction hash to [`canton_signHash`](../app/client/src/wallets/snap-wallet.ts) with misleading operation, recipient and amount text. | The trader can authorize loss of every holding the key controls. | `verifyPrepared*` checks the root, inputs, terms and recomputed hash in venue-served code. The adapter sends the Snap `keyIndex`, the hash and display data. It omits the transaction. See [Canton signing guidance](https://docs.canton.network/overview/reference/external-party). | Client | Open (High). The page controls the checks. |
| TM-41 | The backend supplies a different package with matching template names, its own `dvv` and a matching pool. | A trader may sign for an unintended venue. | The client checks package consistency against `grantTemplateId`. The Snap path reads `dvv` from the supplied pool. The [CIP-0103 adapter](../app/client/src/wallets/cip103-wallet.ts) checks the grant's pool ID and trader. Neither independently pins the package or `dvv`. `listMissingVettedPackages` checks remote vetting during admission. The venue vets packages for Snap registrations. | Client, Canton | Open (High if hosts vet the substitute). Independent package checks can block it. |
| TM-42 | An injected script runs in the DEX frontend. | The script can use the trader's session and issue wallet prompts (TM-40). | The [Keycloak adapter](https://www.keycloak.org/securing-apps/javascript-adapter) specifies in-memory token storage. The frontend never writes these tokens to browser storage. The frontend renders application fields as React text. The client rejects API redirects. The DEX frontend configures no Content Security Policy (CSP). | Client | Open (Medium). |
| TM-43 | A wallet omits limits or confuses tokens with the same ID. Snap metadata omits token admins, deposit ratio bounds and liquidity deadlines. | A trader may approve the wrong token or unexpected terms. | Settlement IDs encode bounds and deadlines. Allocation metadata repeats output minima, including `dex.reference.openzeppelin.com/min-out-amount` for swaps (INV-22). `findHolding` checks owner, account, admin and instrument. Daml allows zero minima. | Client, Policy | Partial (Medium). The frontend shows limits (OFF-32). Wallet displays are **unverified** (OFF-7). |
| TM-44 | A registration adds a host, changes permissions or substitutes a key. | Loss of control of the party. | `signTopology` checks the party hint and key fingerprint. `verifyPreparedTopology` checks the hash, wallet key, single host, confirmation permission and thresholds of 1. | Client | Mitigated for extra hosts and changed permissions. The venue supplies the expected host ID. |
| TM-45 | A trader selects a false Gateway or starts another request after an approval timeout. | Disclosure to the wrong provider or duplicate requests. The demo relies on venue signing infrastructure. | The [Gateway adapter](../app/client/src/wallets/gateway-wallet.ts) checks the login origin against the selected Gateway, the popup source and the session. `createApprovalReply` matches the command ID. The adapter tracks pending approvals by endpoint, user, network and command. | Client, Ops | Partial (Medium). A timeout leaves the outcome unknown. |

### 5.8 Availability, contention and recovery

| Id | Attack | Impact | Control | Layer | Status |
|---|---|---|---|---|---|
| TM-46 | The venue participant stops confirming. Snap traders depend on it as their sole host at registration. | Traders can lose access to funds past the deadline. | INV-32 allows registry withdrawal without a grant. [`prepareSwapRecovery`](../app/backend/src/swaps/recovery.ts) prepares Snap withdrawals for individual swap allocations. The API lacks liquidity recovery. After five failed liquidity returns (`FUND_RETURN_MAX_FAILURES`), the backend stops retrying. | Canton, Backend | Open (High). Independent exit requires a submission path and enough confirming hosts without the venue (OFF-18). |
| TM-47 | The operator pauses a pool. `isPoolRunning` excludes it from settlement, swap cancellation (including `Deadline`) and liquidity return queues. | Funds can stay locked until expiry. | `verifyRunningPool` blocks new [swap snapshots and authorizations](../app/backend/src/swaps/workflow.ts), liquidity quotes and first preparations. Prepared requests and work in progress can still commit. The ledger has no pause. Registry recovery remains possible (INV-32). | Backend | Open (Medium). OFF-23 requires cancellation during a pause. |
| TM-48 | A batch fetches an archived grant or allocation. A registry fails or too few hosts confirm for a trader. | The entire attempt fails. Other traders wait and retries cost traffic. | `settleRequests` skips individual mismatches. Missing contracts, registry errors and overflow can abort a batch (INV-64). The [dry run](../app/backend/src/settlements/dry-run.ts) checks deadlines and amounts. It omits grant and allocation checks. After a proven rejection, the backend can isolate inactive contracts and requeue other requests. | Ledger, Backend | Partial (Medium). Unresolved failures keep the attempt open (OFF-34, OFF-35). |
| TM-49 | The backend cannot establish the outcome of an open attempt. `settlements_open_pool` permits one open attempt per pool across all three request kinds. | New batches and swap cancellations stop for that pool. | The engine checks history through the rejection offset before closing a rejected attempt (OFF-13). Liquidity fund returns run separately. | Backend | Open (Medium). OFF-12 requires independent queues and at most one settlement submission in flight per pool. |
| TM-50 | Pruning removes unread history. Separately, a trader submits a liquidity request without a backend preparation. | Discovery misses requests. Traders may have to recover funds after expiry. | [Swap discovery](../app/backend/src/swaps/discovery.ts) saves pages and a cursor per `dvv`. If `scanHistory` returns `incomplete`, discovery logs the error and retries after 30 seconds. Liquidity polling checks only stored preparations. | Backend | Open (Medium). A history gap blocks cursor progress without suspending quotes (OFF-25). |
| TM-51 | After a committed `RatioOutOfBand` or `BelowMinLpOut` skip, the backend schedules cancellation via `return_funds_after`. A cancellation can omit active liquidity allocations. | The LP loses queue priority. A partial return leaves funds locked. A later batch aborts if it fetches a cancelled allocation. | `Pool_CancelRequest` checks completeness only for swaps. [`returnRequestFunds`](../app/backend/src/liquidity-requests/settlement-ledger.ts) checks all three liquidity allocations and submits the active ones together (INV-58). | Ledger, Backend | Open (Medium). OFF-17 and OFF-34 require requeueing transient skips. |
| TM-52 | A trader with a grant submits many tiny requests or sets unreachable limits. | Queue delays and traffic costs for the operator. | The API limits request rates. `validateBatch` caps batches at 20. Daml request choices leave `PoolState` unread, so they avoid contention with settlement (INV-42). After `BelowMinOut` or `OutputNotPositive` at three distinct `(stateCid, configCid)` pairs, the backend schedules `Limit` cancellation ([`MAX_DEFERRED_PRICES`](../app/backend/src/swaps/settlement-store.ts)). A configuration change counts. | Ledger, Backend | Partial (Low). Dry-run deferrals have a separate limit for swaps. |
| TM-53 | Traffic runs out or the sequencer delays submissions past the deadline. | Settlement stalls. After expiry, traders can withdraw any allocations the operator has yet to cancel. | LocalNet configures automatic traffic purchases in [`app.conf`](../app/docker/modules/localnet/conf/splice/app-provider/app.conf). The backend lacks balance monitoring and automatic intake suspension (OFF-26). | Canton, Ops | Accepted (Medium). |
| TM-54 | The operator stops settling withdrawals. | LPs cannot redeem shares. Registry recovery only returns their locked LP tokens. | `dvv` can hand over the delegation or revoke it and issue another. A new operator can settle unexpired requests with active grants once `dvv` transfers the pools (INV-47, INV-49, INV-63, INV-65). | Ledger, Policy | Accepted (Medium). Permanent loss of `dvv` can strand reserves (High). |

### 5.9 Topology and infrastructure

| Id | Attack | Impact | Control | Layer | Status |
|---|---|---|---|---|---|
| TM-55 | Whoever controls `dvv` can mint LP, move reserves or settle one leg outside `Pool`. A participant administrator on a submission host can grant `CanActAs dvv`. | Loss of reserves and LP value. `settleWithdrawalRequest` accepts even externally minted LP tokens up to `lpTokenSupply - lockedSupply` with a valid grant. A later request above the remaining circulating supply gets `ExceedsSupply`. | OFF-24 requires independent `dvv` hosts, threshold above 1 and no operator-controlled submission host (INV-2, INV-3). `VenueDelegation_Revoke` stops that delegation only. | Canton, Policy | Open (High) on the assumed LocalNet topology. D-3 accepts consortium collusion. |
| TM-56 | Enough confirming hosts approve an invalid transaction or reject a valid one. [Canton's trust model](https://docs.canton.network/overview/reference/external-party) includes invalid external signatures. | The venue participant alone can compromise integrity or block a Snap trader at threshold 1. | Snap registration requires a single confirming host. Independent hosts with a threshold above 1 reduce this risk (P-1). | Canton | Accepted (High for Snap traders). Protocol enforcement is **unverified** in this repository. |

### 5.10 Upgrade and handover

| Id | Attack | Impact | Control | Layer | Status |
|---|---|---|---|---|---|
| TM-57 | A new DAR changes an `ensure` clause, computed signatories or choice logic that uses `dvv` authority. | Existing contracts may fail at runtime. Compatible choices can change pricing. | Canton checks [upgrade compatibility](https://docs.canton.network/appdev/deep-dives/smart-contract-upgrade). Hosts must vet packages. [`daml.yaml`](../app/contracts/daml.yaml) lacks `upgrades:` and [`contracts.yaml`](../.github/workflows/contracts.yaml) omits `dpm upgrade-check`. | Ops, Canton | Open (Medium). INV-46 and OFF-27 require the checks from the first released DAR. |
| TM-58 | A handover omits a pool or fails to transfer its queue. | Settlement stops for that pool. Requests can expire. | `VenueDelegation_AdoptPools` lets `dvv` transfer omitted pools (INV-65). `Pool` keeps its contract ID. Unexpired requests with matching grants remain valid (INV-49, INV-50). | Ledger, Ops | Partial (Medium). The contracts do not transfer queues or credentials (OFF-22). |
| TM-59 | The outgoing operator keeps `dvv` hosting or `CanReadAs dvv` after handover. | It can continue reading new activity visible to `dvv`. | `VenueDelegation_Handover` changes observers on listed configurations and states. Receipts retain the settling operator. The founding operator observes `Pool`, whose nonconsuming choices give that observer no batch access (INV-26). | Ledger, Ops | Open (Medium). Hosting and user rights require separate removal (OFF-22, OFF-24). |
| TM-63 | An operator tries to appoint its own successor or reuse its delegation after handover. | Unauthorized control of settlement, grants and cancellations. | Only `dvv` controls `VenueDelegation_Handover`. It consumes the delegation and factory and replaces listed configurations and states atomically. Acceptance fails for proposals tied to that factory (INV-31, INV-47, INV-48, INV-51). See [`Delegation.daml`](../app/contracts/tests/daml/Delegation.daml). | Ledger | Mitigated for the consumed delegation. See TM-3 for duplicates. |

### 5.11 Supply chain and operations

| Id | Attack | Impact | Control | Layer | Status |
|---|---|---|---|---|---|
| TM-60 | A tampered dependency reaches the contracts, services or signing checks. | Untrusted code can run under venue authority or change wallet checks. | Splice dependencies specify a commit. Actions specify commit hashes. Docker builds use `npm ci` and `package-lock.json`. Dependabot covers Actions only. Demo and faucet manifests select the registry DAR by release tag without a digest. | Ops | Partial (High). CI and [`contracts.Dockerfile`](../app/docker/modules/stack/contracts.Dockerfile) run a downloaded SDK installer without checking its digest. |
| TM-61 | An unintended DAR enters the directory that [`deploy-contracts.sh`](../app/scripts/deploy-contracts.sh) uploads. | The participant receives an unintended package. | [`build-contracts.sh`](../app/scripts/build-contracts.sh) places the DEX and registry DARs in `build/dars` and the faucet DAR in `build/demo-dars`. The demo builds its bootstrap DAR separately. | Ops | Partial (Medium). The uploader accepts every `*.dar` file in the directory without an approved inventory (OFF-27). |
| TM-62 | A deployment copies demo privileges or interrupts bootstrap while the seeder can act as `dvv`, the operator and a trader. | Temporary rights persist. Mounted source changes can run immediately. | [`revokePendingRights`](../app/demo/main.ts) uses `demo.seed_journal.pending_rights` during cleanup and on the next bootstrap. `clearSeederRights` handles operator and `dvv` rights. Compose publishes the application ports on loopback. | Ops | Accepted for LocalNet. The stack uses `npm run dev`, mounted sources and internal HTTP. |

## 6. Accepted risks and trust assumptions

### 6.1 Platform assumptions (Canton)

These assumptions follow the linked Canton documentation. Runtime behavior on a deployed network is **unverified**.

- **P-1. Confirming hosts enforce party authority.** A threshold of hosts can approve or reject. A silent host blocks approval only if the other hosts cannot meet the threshold. Observation-only hosts see the party's view and cannot confirm. See [Canton's trust model](https://docs.canton.network/overview/learn/trust-model) and [multi-hosting](https://docs.canton.network/appdev/deep-dives/multi-hosting) (TM-46, TM-55, TM-56).
- **P-2. The DEX relies on the synchronizer for liveness and ordering.** It can delay or drop messages. Encryption protects transaction views. Routing data can still reveal activity (TM-33, TM-53).
- **P-3. [Ledger time can differ from record time](https://docs.canton.network/global-synchronizer/reference/error-codes).** The submitting participant assigns ledger time within the synchronizer's tolerance. [`helpers.ts`](../app/backend/src/canton/helpers.ts) assumes 60 seconds. The configured tolerance is **unverified** (TM-23).
- **P-4. [Explicit disclosure](https://docs.canton.network/appdev/deep-dives/explicit-contract-disclosure) lets a participant authenticate a contract.** An authentic payload can describe a state that a batch has already replaced. Disclosure grants no authority (INV-10, INV-61).
- **P-5. The signer must check the transaction independently.** Verify the decoded terms and recompute the hash before signing. An [executing participant](https://docs.canton.network/overview/reference/external-party) can misreport completion or ignore `maxRecordTime` (TM-23). See [external signing](https://docs.canton.network/appdev/deep-dives/external-signing-transactions) (TM-40, TM-41).
- **P-6. Participant operators vet packages.** Compatibility checks cannot establish that the choice logic preserves pricing or uses delegated authority correctly (TM-8, TM-57).

### 6.2 Application assumptions (DEX)

- **D-1. The operator controls order and timing.** It sees pending requests (TM-21 to TM-26). Signed limits protect the agreed amounts. The client offers no external market price for liquidity limits (OFF-33). The adopter can appoint an auditor to check order and execution (INV-60, OFF-28).
- **D-2. The venue organization can read the venue's order flow.** The service reads as `dvv`. Participant administrators can also read the views of other hosted parties (TM-27).
- **D-3. The consortium protects `dvv` authority.** `Pool` choices cannot restrict direct registry actions (INV-3, INV-33). Collusion at or above the confirmation threshold can put reserves at risk (TM-55).
- **D-4. LP redemption depends on the operator.** If the operator stops, `dvv` must restore settlement or replace the operator (INV-63, TM-54).
- **D-5. The venue relies on each registry** for correct settlement, refunds, fee-free transfers and disclosure of admin powers and visibility (TM-10 to TM-12, TM-31). OFF-20 specifies the required listing policy.
- **D-6. Compliance depends on the operator.** Ledger choices check grants without checking the screening decision (TM-4, TM-7).
- **D-7. The registry determines LP transferability.** Venue contracts impose no transfer restriction. If the registry permits a transfer, a recipient without a grant cannot redeem through the pool. The adopter sets transfer and listing policy (OFF-36).
- **D-8. An accepted seed earns no redeemable shares.** It increases locked supply without minting LP tokens. The provider forfeits the seed as the listing contribution (INV-34, OFF-37).

## 7. Open items for the security review

Each item identifies an owner, a control to prevent, detect or recover from a failure, and the evidence needed to close it.

| Id | Gap | Threats | Owner | Required control | Closing evidence |
|---|---|---|---|---|---|
| OI-1 | LocalNet assumes one `dvv` host. The optional client can act as `dvv`. | TM-5, TM-34, TM-55 | `dvv` consortium | **Prevent** single-host control. Use independent hosts and a threshold of at least 2. Limit the venue node to confirmation or observation. Use an externally signed `dvv` party and remove the backend `dvv` client (OFF-21, OFF-24). | Effective `PartyToParticipant` mapping and service rights on each `dvv` host. |
| OI-2 | The venue serves the signing checks, package ID and `dvv` identity. | TM-40 to TM-43 | Client and wallet | **Prevent** substitution. Verify the transaction in the signer. Pin the DEX package ID and `dvv` independently. Show token admins, deadlines and limits. Add a frontend CSP. | A signer rejects altered terms or an untrusted package under a tampered frontend. Wallet tests verify displayed terms. |
| OI-3 | The client trusts quoted figures. The venue does not sign quotes. | TM-22 | Backend, client and wallet | **Prevent** false quotes. Have the trader's participant authenticate `PoolState` and `PoolConfig` before display. Compare the pool, reserves and fee with the quote (OFF-30). **Detect** discrepancies. Sign and retain quotes for at least one year. Put `dex.reference.openzeppelin.com/quote-hash` in allocation metadata (INV-62, OFF-31). | The client rejects mismatched figures. The allocation's quote hash matches a retained signed quote. Signing alone cannot prevent TM-21. |
| OI-4 | Snap traders depend on the venue for confirmation and exit. | TM-46, TM-56 | Adopter and backend | **Prevent** single-host control with independent hosts and a threshold of at least 2. Disclose any remaining dependence at onboarding. **Recover** through an independent submission path and enough hosts to confirm without the venue. Add liquidity recovery (OFF-18). | Effective topology and a recovery test for each allocation type with the venue offline. |
| OI-5 | Example credentials and the faucet path can reach a deployment. | TM-35 | Backend and operations | **Prevent** nonlocal launches from loading `.env.example` through the backend or Compose. Refuse missing or example secrets and a configured faucet outside LocalNet. | Startup tests reject each configuration. |
| OI-6 | The backend lacks grant revocation. | TM-4 | Backend | **Prevent** further use. Exercise `VenueDelegation_RevokePoolAccess` for every grant of the trader in one submission (OFF-2). | A test issues two grants, revokes both and confirms that the ledger shows none. |
| OI-7 | The ledger has no venue-wide uniqueness check or factory allowlist. Checks in external tools are **unverified**. | TM-3, TM-6, TM-8 | `dvv` consortium | **Prevent** conflicting authority. Require every `dvv` tool to pin factories (OFF-20), check `poolId` and pair uniqueness (OFF-19) and enforce one delegation (INV-47). | Tests reject a foreign factory, duplicate ID, reversed pair or second delegation. |
| OI-8 | Pauses block returns. Liquidity skips trigger returns. The dry run lacks a deadline margin. | TM-23, TM-47, TM-51 | Backend | **Recover** funds during pauses (OFF-23). **Prevent** early cancellation by requeueing transient skips (OFF-17). Exclude requests within the time tolerance plus expected confirmation time (OFF-8, OFF-34). | Unit tests cover each case. |
| OI-9 | Queue order, exclusion records and blocked attempts differ from OFF-11, OFF-12 and OFF-15. | TM-24, TM-25, TM-48, TM-49 | Backend | **Prevent** reordering. Queue liquidity in ledger order. Reconcile uncertain outcomes before retry. Allow at most one settlement submission in flight per pool. **Detect** exclusions with `dex.reference.openzeppelin.com/excluded-no-confirmation` (INV-56). | Tests verify order and exclusions. Deposits proceed while the swap queue stays blocked with no submission in flight. |
| OI-10 | CI lacks upgrade compatibility checks. | TM-57 | Release | **Prevent** incompatible releases. Set `upgrades:` in `daml.yaml` and run `dpm upgrade-check` in CI (INV-46). | CI rejects an incompatible package. An upgrade test settles a pending request. |
| OI-11 | History gaps do not stop quotes. The backend does not monitor traffic balances. | TM-50, TM-53 | Backend operations | **Detect** incomplete history and suspend quotes (OFF-25). Monitor traffic and pause intake when the balance cannot cover a batch (OFF-26). | LocalNet tests show an alert and the corresponding pause for each case. |
| OI-12 | The catalogue and party identifiers disclose data. | TM-28, TM-30 | Backend | **Prevent** disclosure. Show each trader only pools where that trader has an active grant (OFF-4, OFF-6). Omit legal names from party hints and account and application IDs from Pings. | API tests cover each role. Party hints and Ping payloads omit identity data. |
| OI-13 | No listing policy, economic minimum seed or settlement screening. | TM-7, TM-10 to TM-13, TM-31 | Venue governance | **Prevent** unsafe listings and unscreened settlement. Check each registry and publish its visibility rules (OFF-20). Enforce a minimum seed (OFF-37). Screen each settlement and cancel failures with `Screening` (OFF-14). | Registry conformance reports, published statements and tests for small seeds and screening failures. |
| OI-14 | Handover does not transfer queues or remove administrative access. | TM-54, TM-58, TM-59 | `dvv` consortium and backend | **Recover** pending queues in order. **Prevent** further access. Revoke outgoing credentials, `dvv` hosting and read rights (OFF-22, OFF-24). | A handover rehearsal verifies queue order, topology and user rights. |
| OI-15 | Package verification and dependency monitoring have gaps. | TM-60, TM-61 | Release | **Prevent** unapproved deployments. Verify the SDK installer, pin the registry DAR by digest, add npm to Dependabot and deploy from an approved inventory (OFF-27). | CI checks digests. The participant's packages match the inventory. |

Start the penetration tests with operator authority. Check how `Pool` and `VenueDelegation` handle invalid inputs, including skips and failed transactions. Test route permissions and account ownership separately. Check that each wallet path rejects terms that differ from the trader's review.
