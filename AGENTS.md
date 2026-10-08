# Canton DEX

Reference DEX on Canton: React UI → TypeScript HTTP client → Node/TypeScript backend → Daml contracts.
Start with `README.md` for setup; `docs/user-stories.md` and `docs/flows/` describe intended behavior.

## Architecture

- `contracts/`: Daml ledger rules and settlement; `tests/` contains DEX Daml Script tests, `faucet/` local test tokens with their own tests in `faucet/tests/`.
- `backend/`: Node 24 / TypeScript API, workflows and PostgreSQL persistence (`src/`, `test/`, base schema in `db/schema.sql`). Business modules expose ledger ports; `canton/` implements them over the JSON Ledger API. Keep Ledger API wire and generated types inside `canton/` and module dependencies acyclic; `npm run lint` checks these rules.
- `client/`: typed HTTP API client (`@canton-dex/client`), consumed by the frontend.
- `frontend/`: React / Vite app and trader wallet signing through MetaMask Flask; operator commands run through the backend.
- `integration/`: client-to-ledger feature tests in `scenarios/`, reusable client actions, signing and SQL/ledger assertions in `tools/`, and the isolated Docker runner in `runtime/`.
- Each buildable layer owns its `Dockerfile` and `.dockerignore`: `backend/`, `frontend/`, and `contracts/`. The client is a library consumed by the frontend.
- `docker/compose.dev.yaml`: the Compose base for local development and the integration overlay. It mounts the current sources; backend and bootstrap validate cached dependencies and compilation on every start, rebuilding on changed inputs. Preparation services run alongside infrastructure and publish immutable seeds; consumers keep writable outputs private. Contract startup builds and caches only runtime DARs; the contract test command still builds the full suite. Restart the affected service for source/package changes; recreate it for Compose/environment changes. `docker/env/`, `docker/localnet/`, and `docker/keycloak/` hold environment configuration; `scripts/` holds bootstrap tooling. See `docker/README.md` for contract refresh and path rules.

## Tests

Run commands from the repo root. Local prerequisites: Make, Node 24, DPM/SDK 3.5.7 and Java 21 on `PATH` for contracts and backend builds (DPM needs a JDK).
Install JS dependencies in order: `npm ci --prefix client && npm ci --prefix frontend && npm ci --prefix backend`.
For the layer-specific Docker commands below, first run `make docker-run` (Docker Engine 25+, Compose 2.27+, Make and tar). `make test-integration` starts its own stack and needs no development stack.

| Layer        | Local                                                                                              | Docker services                                                                                                                        |
| ------------ | -------------------------------------------------------------------------------------------------- | -------------------------------------------------------------------------------------------------------------------------------------- |
| Contracts    | `make test-contracts`                                                                              | `docker compose -f docker/compose.dev.yaml run --rm --no-deps -v "$PWD":/workspace -w /workspace contract-builder make test-contracts` |
| Backend unit | `npm run typecheck --prefix backend && npm run lint --prefix backend && npm test --prefix backend` | `docker compose -f docker/compose.dev.yaml run --rm --no-deps backend npm test`                                                        |
| Client       | `npm test --prefix client`                                                                         | `docker compose -f docker/compose.dev.yaml exec -w /app/client frontend npm test`                                                      |
| Frontend     | `npm test --prefix frontend`                                                                       | `docker compose -f docker/compose.dev.yaml exec frontend npm test`                                                                     |

- Client-to-ledger integration: `make test-integration`; one feature: `make test-integration SCENARIO=swap`; one file: `make test-integration SCENARIO=swap-lifecycle`; list selectors: `bash integration/runtime/run.sh --list`. Selectors are derived from feature folders under `integration/scenarios/` and file stems (for example, `scenarios/pool/lifecycle.test.ts` becomes `pool-lifecycle`). Canton, PostgreSQL and Keycloak each start once and serve eight worker lanes by default (`INTEGRATION_WORKERS` accepts 1–16); each file has its own DEX database, backend and party namespace. The full command has a five-minute budget; verify timing on the target runner. See `docker/README.md#integration-tests` for execution and limits. The restart feature stops/starts only its isolated backend.
- Run checks for changed layers; for TypeScript also use `npm run typecheck --prefix client`, `make build-backend` and `make build-frontend` (client, then frontend). CI commands live in `.github/workflows/`.
- Contract builds and tests use a temporary copy of `contracts/`, so Daml sources stay unchanged; `contract-runtime-builder` compiles and caches startup DARs with the native compiler, while `contract-builder` retains the full SDK for tests.
- Backend build, typecheck, dev and unit-test commands automatically build contracts when their sources change or `backend/src/canton/package-ids.generated.ts` is missing. The file is derived from DPM's JSON package metadata and ignored by Git; never edit or commit it. `make build-contracts` and `make test-contracts` also regenerate it. Docker publishes IDs with its immutable DAR generation and copies them before backend compilation; dependency preparation runs in parallel with contracts. Backend CI generates IDs before compiling its runtime image.
- `npm run generate --prefix backend` creates the Ledger API types in `backend/src/canton/generated/` from the participant's captured OpenAPI, `backend/src/canton/ledger-api/openapi.yaml`; edit sources, not generated files.
- Stop with `make docker-stop`. For an intentional state reset use `make docker-reset`; it preserves caches and volumes. Do not use `docker compose -f docker/compose.dev.yaml down --volumes` for a local reset.
