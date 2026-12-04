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

- Use one word per concept. Add a term to this table before you introduce a new one.
- A name that belongs to one wallet kind or one party path says which: `SnapWallet`, `connectCip103`, `confirmPartyChallenge`.
- A client method that changes state has the same name as the backend workflow function behind its route.
- A function name is a verb with its object: `resumeChallenge`, not `resume`. A bare verb is fine for a method whose owner names the object: `wallet.connect()`.
- Start a name with `use` only for a React hook.
- Do not give an existing name a new meaning. Choose a name that was never used, so stale callers fail to compile.
- Route paths, stored values and column names keep their spelling. Renaming them is an API or schema change and goes in its own pull request.
