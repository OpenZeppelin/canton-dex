# Canton DEX backend

Node.js 24 / TypeScript API for DEX workflows, Canton ledger commands and PostgreSQL persistence.

Use the [root README](../README.md#prerequisites) for prerequisites and [Quickstart](../README.md#quickstart) to run the stack. [Docker development](../docker/README.md#apply-changes) covers source changes and contract refreshes.

## Layout

- `src/main.ts` wires the server, stores, per-operator ledger contexts and recovery workers.
- Business modules contain HTTP routes, workflows, stores and ledger ports.
- `src/canton/` implements ledger ports and owns Ledger API wire types.
- `src/platform/` provides HTTP handling, configuration, database connections and workers.
- `src/iam/` authenticates callers and checks route access.
- `db/schema.sql` defines the base schema. In [database.ts](src/platform/database.ts), `Database` describes its tables and `Db` is the `Kysely<Database>` connection type.

Keep module dependencies acyclic and generated Ledger API types inside `canton/`. `npm run lint --prefix backend` checks these boundaries.

## Token integration

Bootstrap creates two registries from the unmodified OpenZeppelin CIP-0112 token
package: the issuer's registry for synthetic USDC, BTC and ETH, and the DVV's
registry for LP tokens. Both use `OpenZeppelin.Token.Cip112.V1.Registry.TokenRules`
with a `config` payload. The [dependency manifest](../contracts/dars/manifest.yaml)
pins the source commit, DAR checksums and package IDs. See
[token dependencies](../contracts/dars/README.md) for build and license details.

The DEX contracts use Token Standard V2 factories and interface views for asset
movement. The application faucet composes `TokenRules_OfferMint` and
`TransferInstruction_Accept` inside one claim transaction, authorized by the
issuer's grant and the recipient's signature. A receipt records the completed
claim for recovery. The upstream token packages contain no DEX-specific changes.

Registry identity and factory contract IDs are persisted. Bootstrap rejects a
changed token package ID for an existing configuration; it does not migrate
holdings, pools or pending requests. Use the isolated integration runner to test
a new package generation, and follow the [state compatibility guidance](../docker/README.md#token-package-compatibility)
before changing an existing development stack.

## Market data

Authenticated callers can read `/v1/pools/:poolId/market` and its paginated `/market/history`. These responses contain pool aggregates from confirmed venue settlements, with coverage and price freshness. The backend saves current snapshots every 30 seconds, including when no browser is open. USD fees and fee APR estimates use current instrument prices; stale or missing prices and unknown recorded fees leave the affected values unavailable.

External pricing requires exact Canton instrument mappings and a CoinGecko API key. Different issuers can register the same symbol, so mappings identify both `admin` and `id`:

```json
[{ "instrument": { "admin": "issuer::namespace", "id": "BTC" }, "coinId": "bitcoin" }]
```

CoinGecko's `demo` plan uses its free API for real market prices. A faucet token named `BTC` must not be mapped to Bitcoin based on its symbol.

| Environment variable           | Setting                                                                                                         |
| ------------------------------ | --------------------------------------------------------------------------------------------------------------- |
| `DEX_MARKET_PRICE_MAPPINGS`    | JSON mappings in the format above; duplicate instruments and more than 515 distinct CoinGecko IDs are rejected. |
| `DEX_MARKET_COINGECKO_API_KEY` | Required with nonempty mappings; supply it through secret configuration.                                        |
| `DEX_MARKET_COINGECKO_PLAN`    | `demo` by default, or `pro`.                                                                                    |
| `DEX_MARKET_PRICE_MAX_AGE_MS`  | Maximum provider observation age: `300000` by default, from `60000` to `86400000` milliseconds.                 |

USD estimates require configured CoinGecko prices. Without a price source, USD values stay unavailable. Fixed prices are limited to tests. Existing `development-fixture` price rows retain their provenance in the database and are excluded from current calculations.

For an existing compatible development database, apply the new market tables through bootstrap and recreate the API to pick up the pricing configuration. Bootstrap preserves existing data:

```sh
docker compose -f docker/compose.dev.yaml run --rm --no-deps contract-bootstrap
docker compose -f docker/compose.dev.yaml up -d --no-deps --force-recreate backend
```

## Commands

Run these from the repository root.

| Command                               | What it does                                                             |
| ------------------------------------- | ------------------------------------------------------------------------ |
| `make build-backend`                  | Builds the backend.                                                      |
| `npm run typecheck --prefix backend`  | Checks source and test types.                                            |
| `npm run lint --prefix backend`       | Checks code and module dependencies.                                     |
| `npm test --prefix backend`           | Runs unit tests.                                                         |
| `make test-integration`               | Runs client-to-ledger integration scenarios in an isolated Docker stack. |
| `make test-integration SCENARIO=swap` | Runs the complete swap feature.                                          |

Build and typecheck regenerate Ledger API types; unit tests refresh contract package IDs. These commands build contracts when their sources change or package IDs are missing, so they also need the local contract tools. Never edit or commit `src/canton/package-ids.generated.ts`; edit `src/canton/ledger-api/openapi.yaml` to change generated Ledger API types.

## Tests

[vitest.config.ts](vitest.config.ts) discovers `test/unit/**/*.test.ts`. Put backend unit tests there; tests under `src/` are not discovered. Shared unit helpers live in `test/support/`.

Run one unit test file:

```sh
npm test --prefix backend -- test/unit/iam/authentication.test.ts
```

Client-to-ledger tests are grouped by feature in [integration/scenarios/](../integration/scenarios/). `make test-integration` checks real client actions against SQL and Canton in its own stack, including backend restart. `SCENARIO=swap` selects that whole feature; `SCENARIO=swap-lifecycle` selects its lifecycle file. See [execution and limits](../docker/README.md#integration-tests).

## Add an endpoint

1. Add the handler to the owning module's routes file and register it in [main.ts](src/main.ts).
2. Check `accessRule` in [iam/authentication.ts](src/iam/authentication.ts). If no existing rule covers the path, add a narrow rule for its allowed callers. Rules match in order; keep specific paths before broader ones and preserve the final `denyAll`.
3. Pass `requireCaller(request).account` to the workflow. Keep account ownership, current operator and pool access checks in the domain workflow.
4. Test anonymous callers (`401`), the wrong role (`403`) and an authorized caller. Also test domain restrictions, such as another account's resource or a former operator.

Registering a handler alone does not grant access: an unmatched path returns `401` for anonymous callers and `403` for authenticated callers.

For example, [pool access routes](src/governance/access-routes.ts) use `TRADER` rules for `/v1/pool-access` and `/v1/pools/:poolId/access-requests`, before the authenticated pool catalogue rule. Review routes inherit the `/v1/admin` operator rule. [PoolAccessWorkflow](src/governance/access.ts) also checks the caller's configured identity readiness and verifies that it is the selected pool's current operator before accepting a decision. See [authentication tests](test/unit/iam/authentication.test.ts) and the [pool lifecycle integration test](../integration/scenarios/pool/lifecycle.test.ts).

Throw [InvalidRequest](src/platform/errors.ts) for invalid input, or use `invalidBody()` for an invalid body. The shared [error handler](src/platform/server.ts) maps it to a `400` Problem Details response with code `INVALID_REQUEST` through [problems.ts](src/platform/problems.ts). For a known invalid field, pass its path as the second argument or wrap its parser with `validateField(field, parser)`. These errors include `field` and the validation message; messages must describe the constraint without echoing credentials or submitted values. Unclassified validation failures retain the generic detail.
