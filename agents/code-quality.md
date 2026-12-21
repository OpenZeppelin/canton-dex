# Code quality

## Naming

Use these words for these things in identifiers, comments and docs.

| Term | Meaning | Do not call it |
| --- | --- | --- |
| application | What a trader submits: legal name, country, documents. | |
| onboarding | The record that follows an application through review, party and pool access. | application, request |
| Snap wallet | MetaMask with the Canton Snap. | Canton wallet |
| CIP-0103 wallet | A browser extension or Wallet Gateway that speaks CIP-0103. | Canton wallet, party wallet |
| create a party | What a trader without a party asks for. A Snap wallet's party is registered. A CIP-0103 wallet creates its own party, which the DEX then links. | |
| register a party | The venue allocates a new party from a topology the Snap wallet signed: prepare, sign, submit. | |
| link a party | The DEX attaches a party held by a CIP-0103 wallet, new or existing, after a Ping proves control: challenge, Ping, confirm. | |
| verified party | The account's party once it is registered or linked. | confirmed, bound |
| liquidity request | A deposit request or a withdrawal request: what the two kinds share, from the quote to the allocations Canton locks. Inside `liquidity-requests/` and the code it shares, a bare "request" means a liquidity request. | |
| deposit request | A trader's request to add both tokens to a pool. Canton locks the funds for settlement after the trader authorizes the request. | |
| recorded request | A liquidity request whose choice Canton recorded in the ledger history, with the three allocations it returned. The DEX finds it after the trader's call or by its own check. | confirmed request, confirmation |
| settlement | The operator's transaction that consumes the allocations of recorded requests of one pool and moves their funds through it, or skips a request and leaves its funds locked. | |
| settlement attempt | One command ID under which the backend settles up to `MAX_SETTLEMENT_ATTEMPT_SIZE` recorded requests of one kind and one pool in arrival order, stopping before an older request of the other kind, with the ledger offset it checks the history from. A pool has at most one open attempt. It closes committed, when its command commits, or rejected, when a request's grant ended or one of its allocations was archived while its deadline was far enough away that the pool had to read it; a rejected attempt returns its other requests to the queue. | batch |
| settlement dry run | The backend's off-ledger run of the pool's deadline and amount checks over the requests of a new attempt, in arrival order, against the pool liquidity, before it opens the attempt. | simulation, preview |
| deferred request | A recorded request the settlement dry run left out of an attempt because the pool would skip it for a reason the pool state can change. It returns to the queue at its retry time, up to `MAX_SETTLEMENT_DEFERRALS` times. After that, or when its retry would leave less than one deferral period before its deadline, the pool settles or skips it. A request with an amount that leaves the Daml `Decimal` range at the pool state (`OutOfRange`) would abort the attempt. A liquidity request then has neither limit: it returns to the queue at each retry time until its amounts fit or its deadline passes, when the pool skips it as expired. A swap has both limits, and after them the backend cancels it with `Limit` instead of sending it to the pool. | |
| request result | What a closed attempt records for one of its requests: settled with its receipt, skipped with the pool's reason, or the rejection that aborted the attempt. | |
| fund return | Cancelling, with the documented reason its result maps to, the allocations still active of a request whose result is not settled, so the trader gets the tokens back before the deadline. | refund |
| settlement pass | One run of the settlement engine for one pool under the pool's lock: it opens or resumes a settlement attempt and submits it. | |
| paused pool | A pool the operator paused. The backend records its requests but opens no settlement attempt and starts no fund return for them until the operator resumes it, and gives no quote or first preparation for a new request. Any other pool runs. | frozen, suspended |
| pool liquidity | What a settlement reads and changes of a pool: the reserves and LP supply of its pool state, its locked supply and the precision of each token. | |
| spot price | Quote tokens per base token, from the pool's current reserves. | current price |
| pool state | The pool's current `PoolState` contract: its reserves, LP supply and reserve holdings. Every settlement replaces it. | |
| swap snapshot | The pool data a trader uses to price a swap locally. The venue reports the current reserves, disclosed pool state, fee, precision of each token, deadline range and its own clock, which the settlement deadline follows. Screens call it pool data. | pool snapshot |
| swap direction | Which pool token the trader pays: `BaseToQuote` or `QuoteToBase`. | |
| swap quote | The estimated output, minimum output and fee for the trader's chosen input, direction and tolerance. | |
| swap review | The swap quote the trader checks before signing, priced again on a fresh swap snapshot with the settlement deadline fixed. | |
| swap authorization | The pool access grant, command disclosures, token identifiers and deadline range needed by the trader's wallet to authorize a swap. | |
| swap request | A trader's signed terms and the two allocations Canton created for them. The input locks the tokens the trader pays. The output authorizes receipt of the other token. | |
| maximum TTL | The longest time from the ledger's current time to a settlement deadline that a token's allocation factory accepts (`maxTTL`). | |
| deadline range | The shortest and longest settlement deadline a trader may choose, measured from the swap snapshot: the signing window plus the ledger time tolerance, up to the shorter maximum TTL of the two tokens less that tolerance. | deadline limits |
| withdrawal request | A trader's request to redeem LP tokens of a pool. Canton locks the LP tokens for settlement after the trader authorizes the request. | redemption |
| redemption | What an LP amount redeems to at the current reserves: one payout per pool token, each rounded down to its token's precision. | withdrawal quote, withdrawal request |
| tolerance | How far below its estimate a payout may settle, in basis points. The trader chooses it. | slippage |
| position | What a trader's LP tokens of one pool stand for: the LP amount, the share of the pool and what it redeems to today. | stake, LP balance |
| pool proposal | The operator's request to create a pool: the pair, the seed and the fee, published as a `PoolProposal` that the DVV accepts or rejects. It is `UNPUBLISHED` until Canton confirms it, or `REFUSED` when Canton refused its funding or publication. | pool request |
| seed | The two amounts that open a proposed pool and set its opening price. The operator locks them in two allocations before publishing the proposal; an accepted pool keeps them for good and mints no LP for them. | initial deposit, seed funds |
| review window | How long the DVV can accept a pool proposal: a day from the operator's review, unless the registry's maximum TTL is shorter, less the signing window and the ledger time tolerance. | acceptance window |
| seed recovery | The operator's withdrawal of one seed allocation after the seed deadline, when the pool was not created. | refund |
| proposal withdrawal | The operator's `PoolProposal_Withdraw` of an expired pool proposal, which frees its pair. It is not a withdrawal request. | retraction |

- Use one word per concept. Add a term to this table before you introduce a new one.
- A name that belongs to one wallet kind or one party path says which: `SnapWallet`, `connectCip103`, `confirmPartyChallenge`.
- A client method has the same name as the backend workflow function behind its route.
- A function name is a verb with its object: `resumeChallenge`, not `resume`. A bare verb is fine for a method whose owner names the object: `wallet.connect()`.
- Start a name with `use` only for a React hook.
- Do not give an existing name a new meaning. Choose a name that was never used, so stale callers fail to compile.
- Route paths, stored values and column names keep their spelling. Renaming them is an API or schema change and goes in its own pull request.

### Verbs

A function name starts with a verb, and the verb says what kind of work the function does.

| Verb | The function | Example |
| --- | --- | --- |
| `get` | Returns a value that is already in memory. It does no I/O and is never async. | `getVerifiedPartyId(row)` |
| `load` | Reads one thing from the database, the ledger, a file or the network. | `loadAccountParty(db, accountId)` |
| `list` | Reads several things and returns an array. | `listPartyMappings(endpoint, party, synchronizer)` |
| `find` | Searches for a match and says when there is none: `undefined`, `null` or an `absent` outcome. | `findIssuance(request, templates)` |
| `require` | Returns the thing, or throws when it is missing or not allowed. | `requireVerifiedParty(db, trader)` |
| `is`, `has` | Returns a boolean. | `isReviewTransferred(reviewer, successor, poolIds)` |
| `ensure` | Creates the thing unless it already exists. | `ensureWalletUser(services, trader)` |
| `create` | Builds a new object in memory. | `createGatewayWallet(rpcUrl)` |
| `select` | Returns a query that the caller executes. | `selectOwnOnboarding(db, accountId)` |
| `save`, `insert`, `mark`, `clear` | Changes stored state: the database, or session storage in the browser. | `saveReview(db, id, operatorId, decision)` |
| `parse`, `to`, `format` | Converts a value without I/O. `parse` takes a value whose shape is not trusted. | `parseChallenge(row)` |
| `verify` | Checks a value and throws when it is invalid. | `verifyWalletSignature(publicKey, hash, signature)` |

- Do not use `read`, `fetch` or `retrieve`. Pick `get`, `load`, `list` or `find`.
- A domain verb is fine when no row fits: `registerParty`, `issueAccess`, `approvePing`, `computeSigningIdentity`.
- An event handler starts with `on`: `onDisconnected`.
- React components and hooks keep React's conventions: `PartySetup`, `useAsync`.
- A name that a library dictates keeps its spelling: `getAccessToken` on the Wallet SDK's token provider.

## Files

- A helper that does not depend on the logic of the file around it lives in the `helpers.ts` of that folder: `requireText` in `canton/helpers.ts`, `isRecord` in `wallets/helpers.ts`. Look there before you write a helper, and keep one copy of each.
- A file is named after what it exports: `createGatewayWallet` lives in `gateway-wallet.ts`.

## Duplication

- A message is written once. Give it a name and import it: `sessionExpiredMessage`, `createReviewAuthorityChangedError()`.
- One question has one function. Reuse or extend the helper that answers it; do not add a second one.
- When code must tell variants apart, one function does it and returns the variant's name: `getPartyPath(row)`. Do not test for a field to guess the variant.
- Values that travel together are one type: `IssuanceRequest`, not five parameters repeated in three signatures.

## Types and values

- A function that does not change an array argument declares it `readonly T[]`: `findHolding(candidates: readonly HoldingCandidate[], …)`. Keep `T[]` only where the array goes on to a library that asks for a mutable one.
- Compare amounts with `isSameAmount(left, right)`. Never compare decimal text with `===`: `'1.0'` and `'1'` are the same amount.
- Copy an array instead of changing it: `toSorted`, `toReversed`, `toSpliced`, `with`. Change an array in place only when the function owns it and means to, such as a queue it drains with `splice(0)`.
- A string with a fixed format gets a template literal type, and one `to…` function builds it: `SettlementId<'deposit'>` is `` `deposit:${string}` ``, from `toDepositSettlementId`.

## Control flow

- An error that replaces another passes it on as its cause: `new HttpError(503, message, code, { cause: error })`. The response shows only the message.
- A function that can end in more than one way returns a union of named outcomes: `'verified' | 'pending' | 'failed'`, or `{ outcome: 'delegated'; pools } | { outcome: 'not-delegated' }` when an outcome carries data. Do not add a marker string to another type, and do not let `null` or `undefined` carry a meaning the name does not state.

## Constants

- A duration or a size has a name that ends in its unit: `requestTimeoutMs`, `HISTORY_PAGE_SIZE`, `CLOCK_TOLERANCE_SECONDS`. Do not pass a bare number to a call.
- A name that belongs to a protocol (a Daml choice or template, a wallet provider ID, an event name) is defined once and imported. Define it next to the adapter that speaks the protocol, or in `shared` when more than one package uses it: `FAUCET_CLAIM_CHOICE`.
- Mark code that exists only until another feature lands with `TEMPORARY(<feature>)` in its comment: `// TEMPORARY(deposit flow): delete once traders can deposit through the DEX.` Name the feature as its series names it, so a search lists what to delete when it lands.
- Mark a workaround for a dependency version with `UPGRADE(<dependency> <version>)` in its comment: `// UPGRADE(wallet-sdk 1.7): its internal.submit omits deduplicationPeriod.` Name the dependency as its package or image is named, so a search lists what to check when the version changes.
