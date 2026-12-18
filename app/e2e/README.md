# End-to-end scenarios

Each scenario drives the running stack as its users do (Keycloak login, the client SDK, a Snap or CIP-0103 wallet) and checks what they see and what the ledger records. Run them with `make test-e2e` on a stack started with `make docker-run`. It first copies the stack's DAR manifests into `build/`, where the scenarios read the DEX package IDs. A stack whose demo package lacks the `AddPool` choice needs `make docker-clean` first.

A scenario that settles seeds a pool of its own and, when it ends, pauses it, checks that its holdings match its state, and archives it. A paused pool gives no quote or first preparation, so a scenario that holds requests signs them before the pause and submits them after it. Scenarios run concurrently and two files run in parallel; the backend restart runs alone, after them. The headings follow the sections of `docs/user-stories.md`.

## Onboarding (`onboarding.e2e.test.ts`)

| Scenario                          | Given                                               | When                                                                                                                  | Then                                                                                       |
| --------------------------------- | --------------------------------------------------- | --------------------------------------------------------------------------------------------------------------------- | ------------------------------------------------------------------------------------------ |
| Roles                             | No token, a trader, the operator                    | Each calls routes of another role                                                                                     | 401 without a token, 403 across roles, including the pause and the request lists           |
| Application rules                 | A new trader                                        | They apply with valid and invalid documents                                                                           | The backend accepts exactly what the shared schema accepts                                 |
| Review                            | An application                                      | The operator approves pools                                                                                           | Only delegated pools; one review is saved                                                  |
| Rejection                         | A rejected trader                                   | They try to register a party                                                                                          | Refused                                                                                    |
| Party registration                | An approved trader with an Ed25519 or secp256k1 key | They prepare, sign and submit                                                                                         | Canton hosts the party, the trader's user acts as it and the grant exists                  |
| Registration conflicts            | A preparation                                       | The trader retries, uses another key, a bad key, a forged topology or a wrong signature, or another trader interferes | Same preparation for the same key; each misuse refused; the right signature still accepted |
| Existing party                    | A party already on the synchronizer                 | Another account prepares it under the same name and key                                                               | 409 `PARTY_ALREADY_EXISTS`; another key registers                                          |
| Linking a CIP-0103 party          | An approved trader whose wallet created a party     | They ask for a challenge and confirm before and after the Ping                                                        | Pending until the Ping; then the party is verified and the pool granted                    |
| Linking a party one cannot act as | A party another account linked                      | A trader asks for a challenge on it                                                                                   | Their Ping is refused, the link stays pending, and they can discard it                     |

## Pool discovery (`onboarding.e2e.test.ts`)

| Scenario               | Given            | When                                              | Then                                                              |
| ---------------------- | ---------------- | ------------------------------------------------- | ----------------------------------------------------------------- |
| Demo prices and access | The seeded venue | The operator, Bob and a new trader list the pools | Each sees both demo prices; only the operator and Bob have access |

## Provide liquidity (`provide-liquidity.e2e.test.ts`)

| Scenario                        | Given                               | When                                                                       | Then                                                                                                             |
| ------------------------------- | ----------------------------------- | -------------------------------------------------------------------------- | ---------------------------------------------------------------------------------------------------------------- |
| Deposit                         | A funded trader                     | They deposit                                                               | The operator lists it settled at the quote; balances, position and the ledger receipt agree                      |
| Withdrawal                      | A trader with LP                    | They withdraw half                                                         | Payouts at the quote and in the receipt; the LP supply drops by the LP burned; position shrinks                  |
| CIP-0103 deposit and withdrawal | A linked, funded trader             | Their wallet submits both                                                  | The backend records them on its own and settles them at their quotes, with receipts; the Snap submit answers 403 |
| Bob's CIP-0103 withdrawal       | Bob's seeded position               | Bob quotes and prepares a withdrawal                                       | Prepared for his wallet, listed for the operator, and nothing locked until the wallet approves                   |
| Lost response                   | A signed deposit                    | The submit response is lost                                                | The deposit settles; a repeated prepare or submit answers with it; an unknown ID is 404                          |
| Wallet executes alone           | A signed deposit                    | The Snap wallet executes it on Canton itself                               | The backend records it on its own and settles it at the quote                                                    |
| Refusals                        | A trader                            | Wrong signature, reused ID, pool without access, altered or outdated quote | 400, 409, 403, 409 `*_QUOTE_CHANGED`; the right signature is still accepted                                      |
| Unsigned requests               | A prepared deposit and withdrawal   | The trader never signs                                                     | Both expire, a later prepare answers expired, and nothing is locked                                              |
| Double spend                    | Two deposits over the same holdings | Both are submitted                                                         | The first settles; the second stays pending and expires                                                          |

## Settlement (`settlement.e2e.test.ts`)

| Scenario                            | Given                                                       | When                                                                                | Then                                                                                                                                                      |
| ----------------------------------- | ----------------------------------------------------------- | ----------------------------------------------------------------------------------- | --------------------------------------------------------------------------------------------------------------------------------------------------------- |
| One attempt                         | Two deposits recorded while paused                          | The operator resumes                                                                | Both settle in the same transaction, each within its limits                                                                                               |
| Paused pool and arrival order       | Deposit, withdrawal, deposit recorded while paused          | Traders and the operator look, then the operator resumes                            | Queued, funds and LP locked, the pool shows paused; pausing twice or an unknown pool behave; a new quote is refused; then three attempts in arrival order |
| Deferral                            | A withdrawal moves the price, then a zero-tolerance deposit | The operator resumes                                                                | The deposit is deferred, then skipped; its funds return                                                                                                   |
| Expired deposit and trader recovery | A deposit with a short deadline, paused                     | The trader withdraws the base allocation before and after the deadline, then resume | Refused before; allowed after, freeing the base; the pool skips the deposit as expired and the cUSDC returns                                              |
| Expired withdrawal                  | A withdrawal with a short deadline, paused                  | The deadline passes, then resume                                                    | The pool skips it as expired and the LP returns                                                                                                           |
| Rejected attempt                    | Two deposits; the venue cancels one's allocation            | The operator resumes                                                                | That deposit is not settled (`allocation-archived`), its funds return; the other settles in a new attempt                                                 |

## Venue monitoring and management (`settlement-restart.e2e.test.ts`)

| Scenario        | Given                             | When                 | Then                                          |
| --------------- | --------------------------------- | -------------------- | --------------------------------------------- |
| Backend restart | A queued deposit in a paused pool | The backend restarts | Still paused and queued; settles once resumed |

## Swaps (`swap-quote.e2e.test.ts`, `swap-requests.e2e.test.ts`)

| Scenario    | Given                             | When                                                  | Then                                                                             |
| ----------- | --------------------------------- | ----------------------------------------------------- | -------------------------------------------------------------------------------- |
| Swap review | A trader with a grant to one pool | They read the swap snapshot and price both directions | Only the granted pool answers; the quote stays local and the ledger is unchanged |
| One attempt | Opposite swaps in a paused pool   | The operator resumes the pool                         | Both settle in one update with separate receipts and payouts priced in order     |

## Demo tooling: test-token faucet (`faucet.e2e.test.ts`)

The faucet is demo tooling outside the user stories.

| Scenario       | Given             | When                                                       | Then                                                                                |
| -------------- | ----------------- | ---------------------------------------------------------- | ----------------------------------------------------------------------------------- |
| Snap claim     | A verified trader | They claim, after the wallet checks the preparation        | Forged preparations fail the check; the signed claim mints and shows in the balance |
| Claim limits   | A verified trader | They ask for more than granted, or submit a replaced claim | 400 `AMOUNT_NOT_GRANTED`; 409 `CLAIM_EXPIRED`; the newest claim mints               |
| CIP-0103 claim | A linked trader   | They claim through a wallet grant, and try the Snap claim  | The grant mints; the Snap claim answers 409 `PARTY_REQUIRED`                        |

## Not covered here

- A party hosted on another participant: LocalNet exposes one participant.
- A request that expires at settlement after the default ten-minute window: the expiry scenarios use a short deadline instead.
- A fund return held by a pause: the gap between an attempt closing and its fund return is too short to pause in; `backend/test/unit/liquidity-requests/fund-return.test.ts` covers it.
- Operator handover and pool creation: not built.
