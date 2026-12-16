# Application structure

The application lives in `app/`. The contract build generates backend package IDs under `app/dist/backend/`.

| Under `app/` | Responsibility |
| --- | --- |
| `backend/` | Fastify API |
| `shared/` | API schemas, types and helpers used across packages |
| `client/` | TypeScript API client and wallet connections |
| `frontend/` | React UI |
| `contracts/` | Daml contracts and Daml Script tests |
| `demo/` | Demo bootstrap and identities, and the `AddPool` choice that seeds an extra pool for an end-to-end scenario |
| `docker/` | Compose modules for LocalNet and the application stack |
| `scripts/` | Contract build, test and deployment scripts, plus LocalNet and Compose helpers |
| `e2e/` | End-to-end tests |

Define API schemas and types once in `app/shared/` and reuse them across the backend, client and frontend. When two packages need the same rule, define one helper in `app/shared/` and import it from the package entry point that exports it. For example, the backend and frontend use `getRegistrationPartyHint` to select the party name for registration.

## Client wallets

For CIP-0103 wallets, use `@canton-network/dapp-sdk` in `app/client/src/wallets/`. Its picker connects users to compatible browser extensions or remote Wallet Gateways. Use the connected wallet to list the parties it exposes and request transaction signing and submission. [Canton dApp SDK](https://github.com/canton-network/wallet/blob/main/sdk/dapp-sdk/README.md)

The existing MetaMask Canton Snap integration in `snap-wallet.ts` uses MetaMask’s Snap API.

## Backend

Under `app/backend/src/`, place code by responsibility.

- `canton/` holds protocol operations another Canton app could reuse, including ledger access, command construction, history, signatures and topology. Reuse `@canton-dex/shared/topology` for shared checks.
  - Use the official Wallet SDK (`@canton-network/wallet-sdk`) for every Canton primitive it supports. Start with its high-level API. If it cannot preserve the required behavior, use the SDK’s typed `LedgerProvider` where available. Use direct Canton APIs only for operations the SDK cannot cover.
- `iam/` owns authentication, accounts and DEX Ledger API users.
- `venue/` owns the operator connection, DEX templates, delegations and pools, and the operator's pause of a pool. The settlement attempts and fund returns leave out a paused pool through `isPoolRunning`; a settlement pass that already runs when the pool is paused finishes.
  - The ledger accepts two pools with one `poolId`, and they then share one LP instrument and account (`app/contracts/README.md`). Code that proposes a pool, and the DVV's tooling before it accepts one, refuses a `poolId`, LP instrument or instrument pair, in either order, that an active pool or a pending proposal of the same DVV already uses, except the demo `AddPool`, which an end-to-end scenario uses. Code that reads pools treats two pools that share an LP instrument as a fault: it attributes the LP balance to neither.
- `onboarding/` owns applications, reviews, party registration and pool access issuance. It uses `canton/` to build an exercise command, chooses `VenueDelegation_GrantPoolAccess` and maps protocol failures to HTTP errors.
- `liquidity-requests/` owns what deposit and withdrawal requests share: the pool snapshot, the trader's command on their grant, the quote, prepare, submit and reconcile workflow, signing and execution, the allocations in the ledger history, the stored preparation and where Canton recorded the request, the background recording of each kind, the settlement attempts it takes from the recorded requests (up to `MAX_SETTLEMENT_ATTEMPT_SIZE` of one kind per attempt), the settlement dry run of each kind and the deferred requests it leaves out, each request's result, the fund return of those that did not settle, the polling that runs the three passes, and the operator's paged list. A request kind's feature adds its quote, terms, holdings, ledger adapter and store, its pool checks for the settlement dry run, and binds its settlement choice and polling.
- `deposits/` owns deposit quotes and requests, which Canton records with both tokens locked. The operator lists requests for delegated pools.
- `settlements/` processes settlement attempts by pool and checks the ledger before retrying an interrupted submission. Liquidity requests take turns with eligible single-swap attempts. Before opening a liquidity attempt, the engine uses `dry-run.ts` to check each request against the pool state and leaves out the requests the store defers. The swap queue retries deferred swaps when the pool state or configuration changes. Each request records the command ID of its settlement attempt. The `settlements` table stores attempts for all request kinds and allows at most one open attempt per pool.
- `withdrawals/` owns withdrawal requests: a trader quotes a withdrawal for a pool they can access, then signs it with the Snap wallet or approves it in their CIP-0103 wallet, and Canton locks one LP holding for settlement. The operator lists those of the delegated pools.
- `positions/` owns a trader's positions: the LP tokens they hold in each pool, with the pool share and what they redeem to at the current reserves.
- `swaps/` returns a swap snapshot to traders with an active grant for that pool. The trader's browser prices the swap locally with `calculateSwapQuote` from `@canton-dex/client`. `swap-ledger.ts` reads the pool and the allocation factories' maximum TTL. At authorization, a CIP-0103 wallet sends the amounts to its participant (the venue's participant in the Gateway demo). With Snap, the DEX receives the amounts to prepare the transaction. Settlement runs the same pricing formula against current reserves and records the payout. After the deadline, the trader can withdraw any allocation still open even if the grant was revoked.
- `platform/` owns configuration, the database connection, table types and HTTP error handling. The SQL schema lives in `app/backend/db/schema.sql`. The backend runs it at startup with `ensureSchema`, so each statement skips what already exists: `CREATE TABLE IF NOT EXISTS`, `CREATE INDEX IF NOT EXISTS`. It describes the current tables only, without steps that change a database an older backend created.

### Fastify files

Fastify’s TypeScript starter uses `src/app.ts`, `src/plugins/`, `src/routes/` and `test/`. The official Fastify demo groups a resource’s endpoints in a route plugin such as `src/routes/api/users/index.ts`. [CLI starter](https://github.com/fastify/fastify-cli/tree/main/templates/app-ts) · [Demo user routes](https://github.com/fastify/demo/blob/main/src/routes/api/users/index.ts)

The DEX equivalent of the testing guide’s `app.js` is `platform/server.ts`, where `createApp` builds the app and installs plugins and global hooks. The guide’s `server.js` maps to `main.ts`, which calls `listen` and handles shutdown. Tests can call `app.inject()` without opening a port. [Fastify 5 testing guide](https://fastify.dev/docs/v5.12.x/Guides/Testing/#separating-concerns-makes-testing-easy)

### DEX feature files

Keep related endpoints in `<feature>/route.ts` and call its registration function explicitly from `createApp`. Add other files as needed. Keep feature-specific ledger code alongside them, as in `onboarding/onboarding-ledger.ts`.

Skip feature-level `model.ts` files. Keep backend-only types and helpers with the code that owns them. A feature's store maps database rows to shared API types. Rules that throw HTTP errors stay in the backend.

| Feature file | Responsibility |
| --- | --- |
| `route.ts` | Register Fastify routes with their TypeBox schemas and `config.access`. Handlers call the workflow or a query for a simple read. |
| `workflow.ts` | Coordinate use cases, business authorization and state transitions. |
| `store.ts` | Own feature SQL. Keep writes that must be atomic in the same transaction. |

Backend unit tests live in `app/backend/test/unit/`. Preserve existing test paths when reorganizing source files.
