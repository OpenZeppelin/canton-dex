# Threat model: privacy-preserving DEX on Canton

This document lists who the venue trusts, what the contracts guarantee, what they rely on, and the attack vectors at each trust boundary. Use it to scope a security review, or to check what a deployment must provide before it holds real assets.

The [DEX design](dex.md) defines the terms. The [architecture](architecture.md) shows the integration points. For liveness failures and recovery paths, see [failure modes and recovery](dex.md#54-failure-modes-and-recovery).

## Scope

In scope: the Daml contracts, the backend, the client and frontend, and the reference deployment.

Out of scope: the internals of token registries, Canton, Splice, the identity provider and the wallets. This document states what the DEX assumes about each of them. The reference deployment runs on LocalNet with synthetic assets ([security policy](../SECURITY.md)).

## Actors

| Actor | Controls | Trusted for |
|---|---|---|
| `dvv` consortium | The party that signs every pool, pool state, receipt, access grant and delegation. It owns the reserves and administers the LP token. | Using its authority only through venue choices. Vetting packages and registry factories. Listing decisions. Replacing a failed operator. |
| Venue operator | The `venueOperator` party, the backend, its database and identity provider, and usually the venue participant. It settles and cancels through the delegation that `dvv` signs. | Screening, request order and timing, accurate quotes, timely settlement and protection of its secrets. |
| Trader or liquidity provider (LP) | A wallet key and, optionally, an own participant. | Nothing. |
| Token registry | The base, quote and LP instruments, and the code that allocates and settles them. | Correct settlement. Disclosure of its admin powers (mint, freeze, seizure) and of who sees its transactions. |
| Participant operators | The nodes that host the venue, `dvv`, traders and registries. | Correct confirmation, package vetting and availability. |
| Synchronizer | Sequencing, timestamps and message delivery. | Liveness and order. |
| Wallet | Trader keys and the signing prompt. | Key custody and an accurate display of what the trader signs. |
| Auditor (optional) | An observation-only host of `dvv`. | Checking execution and order after the fact. |

The assets are the pool reserves and LP supply, the funds locked in allocations, execution within each trader's signed bounds, the `dvv` and operator authority, the trader keys, private order flow and identity data, and the ability of each owner to exit.

## Trust boundaries

```mermaid
flowchart LR
  subgraph T[Trader]
    W[Wallet]
    BR[Browser]
  end
  subgraph V[Venue operator]
    API[Backend, database, identity provider]
    VP[Venue participant]
  end
  D[dvv hosts]
  R[Token registries]
  S[Synchronizer]
  API -- B1 code, quotes --> BR
  BR -- B2 transaction to sign --> W
  W -- B3 signed request --> VP
  API -- B4 settle, cancel, grant --> VP
  D -- B5 delegation --> VP
  VP -- B6 allocate, settle, cancel --> R
  VP & D & R -- B7 --> S
```

| Id | Boundary | What crosses | What protects it |
|---|---|---|---|
| B1 | Venue to browser | Frontend code, the checks that run before signing, quotes and reserves | Nothing independent of the venue. The wallet must check what it signs. |
| B2 | Browser to wallet | The transaction or its hash, and the text that the wallet shows | The wallet display and any check that the wallet runs itself |
| B3 | Signed request to a participant | The trader's request, which locks funds in allocations. A CIP-0103 wallet can submit through its own participant. | Daml authorization and confirmation by the trader's hosts |
| B4 | Backend to ledger | Settlement, cancellation, access grants | The delegation, Ledger API rights and the contract checks |
| B5 | `dvv` to operator | The delegation, which carries `dvv` authority into venue choices | Only `dvv` issues, hands over or revokes it |
| B6 | Venue to registry | Registry code that runs under `dvv` authority | Factories that `dvv` fixes in the pool configuration, and the listing policy |
| B7 | Nodes to synchronizer | Encrypted views, recipients and timing | The Canton protocol and confirmation thresholds |

## Security invariants

The contracts guarantee these properties for any batch that the operator submits. They hold while `dvv` keys are used only through venue choices. The [invariants document](../artifacts/03-invariants.md) lists each property with its enforcement and its test.

- **Authority.** Only `dvv` signs the pool, its configuration and state, receipts and access grants. The operator acts only through the delegation that `dvv` signs. Without an active delegation, the operator cannot settle, move reserves, mint or burn LP tokens, or replace the pool state. The operator cannot transfer or extend its own role.
- **Trader funds.** Funds move only through allocations that the trader signed. The pool never allocates or archives a trader holding. Before the settlement deadline, only settlement or a venue cancel releases an allocation. After the deadline, the trader can withdraw at the registry without the venue.
- **Signed terms.** Settlement uses only the committed allocations and their signed terms. The pool calculates each swap output from the curve and the live reserves. It skips a swap whose output is below the trader's signed `minOut`. An LP's signed bounds (maximum deposits, minimum shares, ratio band, minimum payouts) apply in the same way. A changed term, a substituted trader or a reused allocation also causes a skip.
- **Atomic settlement.** Both legs of a fill, the receipt and the pool state update settle in one Daml transaction, also across two registries. The operator cannot settle one leg. Only the factories that `dvv` sets in the pool configuration can settle a batch.
- **Access.** Every request and every settlement needs an active access grant for the trader. When the operator archives a grant, new requests and pending settlements for it fail.
- **Conservation.** A swap never decreases the product of the reserves. The fee stays in the pool. Swap outputs, withdrawal payouts and share issuance round down. Deposit costs round up. Rounding never favors the party that receives the payment.
- **Reserve integrity.** Reserves change only through settled pool legs and equal the holdings that the pool state records. A donation to the pool account does not change the share price. LP supply equals the LP holdings in circulation plus the locked seed. A withdrawal never pays more than the LP's share.
- **Venue privacy.** No venue contract or choice shows a trader the reserves, or the requests, fills or holdings of another trader. Each receipt names one trader.
- **Auditability.** The `dvv` view lets an auditor check every fill against the curve and the signed bounds. A skipped request appears in the choice result. A cancelled request carries a reason code.

## What the venue relies on

The contracts cannot enforce the items below. Each deployment must provide them.

**Canton**

- The confirming hosts of a party enforce its authority. The integrity of `dvv` and of each trader depends on who hosts the party and at which threshold.
- Canton encrypts transaction views and sends them only to informees. The synchronizer still sees routing and timing, and it can delay messages.
- The signer of an externally signed transaction checks it. The executing participant can misreport completion.

**The `dvv` consortium**

- Host `dvv` on independent nodes with a confirmation threshold above 1. Do not let a node that the operator controls submit as `dvv`.
- Use `dvv` keys only through venue choices. The contracts cannot stop a key holder from acting directly at a registry.
- Keep one active delegation. Before acceptance, check that the pool ID and the pair are unique, and pin the registry factories.
- Review each pool before acceptance, including the seed size and the opening price.
- Vet only reviewed venue packages and upgrades.

**The venue operator**

- Screen each trader before a grant, and each settlement before submission. Revoke every grant of a trader that loses approval.
- Settle requests in ledger order and serve accurate quotes.
- Protect the operator secrets, the database and the identity provider. Replace every example credential and disable the test faucet outside LocalNet.
- Keep the venue able to settle: monitor traffic, ledger history and open settlement attempts. Return funds when a pool stays paused.

**Token registries**

- Settle as CIP-0112 specifies, with no fees and no retained refunds.
- Disclose admin powers and who sees each allocation and settlement. The listing policy records this for each instrument.

**Wallets and clients**

- Show the terms that the trader signs, including limits, deadlines and instrument admins.
- Check the transaction independently of the venue, including the venue package and the `dvv` party.

## Attack vectors

**Relies on** names the layer that stops or limits each vector: the contracts, Canton, `dvv`, the operator, a registry, the wallet or an auditor.

### Operator and backend

| Vector | What limits it | Relies on |
|---|---|---|
| The operator forges a pool state or a receipt, or settles without the delegation. | Only `dvv` signs these contracts. Settlement needs the delegation. | Contracts |
| The operator changes a payout, substitutes an allocation or settles one leg. | The pool calculates outputs from the signed terms and settles all legs together. | Contracts |
| The operator settles one allocation twice, or retries a settlement that already committed. | Settlement consumes the allocation. Before a retry, the backend checks the ledger for the earlier attempt. | Contracts, operator |
| The operator orders a batch to place an affiliate's trades before and after a trader's swap. | The trader's `minOut` limits the loss. An auditor can compare the batch order with the ledger order. | Contracts, operator, auditor |
| The operator quotes from false reserves, so that the trader signs a lower `minOut`. | Each quote carries the pool state as a disclosed contract that the client can authenticate. Each receipt names the state used. | Wallet, operator |
| The operator delays, omits or cancels a valid request with a false reason. | The trader withdraws after the deadline. Each cancel records a reason that `dvv` and the auditor see. | Contracts, auditor |
| The operator grants access without screening, or keeps a grant active after approval ends. | Grants need `dvv` authority through the delegation. Screening and revocation are operator duties. | Operator |
| An attacker controls the backend host, its credentials or the database. | The attacker gets operator authority. It gets no `dvv` authority if the `dvv` credentials stay off that host. | Operator, `dvv` |
| A deployment keeps example credentials or the test faucet. | Startup configuration for each environment. | Operator |
| An account calls a route for another role, or reads the request of another account. | Each request checks the stored role and the account's party. | Operator |

### `dvv` authority and governance

| Vector | What limits it | Relies on |
|---|---|---|
| The operator or a participant administrator gets the right to submit as `dvv`. | Independent hosts and a threshold above 1. A party that controls `dvv` can move reserves and mint LP tokens outside the pool. | `dvv`, Canton |
| `dvv` issues a second delegation, or a delegation survives a handover. | A handover consumes the delegation. Uniqueness across operators is a duty of the `dvv` tooling. | Contracts, `dvv` |
| Two pools use one pool ID or one pair. | Pools with the same ID share an LP instrument, so LP tokens of one pool can redeem the reserves of the other. The tooling checks uniqueness before acceptance. | `dvv` |
| A venue upgrade changes pricing or how choices use `dvv` authority. | Hosts vet packages. Releases pass upgrade compatibility checks and a review. | `dvv`, Canton |
| An outgoing operator keeps `dvv` hosting or read rights after a handover. | A handover changes the contract observers. Hosting and user rights need a separate removal. | `dvv` |

### Registries and listing

| Vector | What limits it | Relies on |
|---|---|---|
| A hostile factory or allocation contract runs code under `dvv` authority. | `dvv` fixes the factories in the pool configuration and vets packages. A cancel checks the allocation before it calls registry code. | Contracts, `dvv` |
| A registry admin inflates supply, freezes or seizes reserves, or charges fees. | The curve cannot stop supply inflation. The listing policy is the only control. | Registry, `dvv` |
| A pool opens with a very small seed or an off-market price. | `dvv` reviews the seed before acceptance. LP bounds protect later deposits. | `dvv` |
| A registry reads the allocations and settlements of its instrument. | Each registry sets its own visibility. The listing policy records it for each instrument. | Registry |

### Client and wallet

| Vector | What limits it | Relies on |
|---|---|---|
| A compromised frontend asks the wallet to sign a different transaction with misleading text. | The checks before signing run in code that the venue serves. Only a wallet that checks the transaction itself stops this. | Wallet |
| The venue supplies a different package or `dvv` party with the same names. | The wallet pins the venue package and `dvv` from a source outside the venue. | Wallet, Canton |
| A wallet shows incomplete terms, or confuses two tokens with the same ID. | Allocation metadata repeats the signed minimums. The wallet shows the instrument admin and the limits. | Wallet |
| An injected script uses the trader's session. | Tokens stay in memory, the frontend renders data as text, and a Content Security Policy limits scripts. | Operator |

### Privacy

| Vector | What limits it | Relies on |
|---|---|---|
| The operator reads the order flow of the venue through its `dvv` read rights. | Accepted by design. The organization that settles the venue sees its order flow. | `dvv`, operator |
| The backend sees swap and liquidity amounts at quote time, before commitment. | Accepted by design. An auditor can detect trades ahead of a client order. | Operator, auditor |
| A trader reads the requests of another trader through venue contracts. | Receipts and allocations name one trader. Batch choices add no observers. | Contracts |
| Party hints or off-ledger records show identity data. | Party hints carry no legal names. Records are protected at rest. | Operator |
| The sequencer or mediator learns timing and participants. | Views are encrypted. Routing and timing stay visible. | Canton |

### Availability and exit

| Vector | What limits it | Relies on |
|---|---|---|
| The venue participant stops confirming. | A trader hosted only by the venue needs it, or another host, to withdraw after the deadline. Onboarding discloses this dependency. | Canton, operator |
| The operator pauses a pool, or a settlement attempt stays open. | A pause is an off-ledger control. Funds stay locked until the deadline unless the operator returns them. | Operator |
| The operator stops settling LP withdrawals. | `dvv` can hand the venue to another operator. If `dvv` is lost, the reserves are stranded. | `dvv` |
| The venue runs out of traffic, or its ledger history has a gap. | Monitoring stops quotes until the venue can settle again. | Operator |
| A trader submits many small requests or limits that cannot fill. | Rate limits, batch size limits and cancellation after repeated skips. | Operator |
| One trader's host does not confirm, so the batch fails. | The backend resubmits the batch without that trader. The trader withdraws after the deadline. | Operator |

### Supply chain

| Vector | What limits it | Relies on |
|---|---|---|
| A changed dependency, SDK installer or package reaches the build or a participant. | Pinned dependency versions, digests for downloaded artifacts and an approved package inventory for each participant. | Operator |
