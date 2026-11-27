# Application structure

The application lives in `app/`. The root `backend/` contains generated package IDs.

| Under `app/` | Responsibility |
| --- | --- |
| `backend/` | Fastify API |
| `shared/` | API schemas, types and topology checks shared across packages |
| `client/` | TypeScript API client and wallet connections |
| `frontend/` | React UI |
| `contracts/` | Daml contracts and Daml Script tests |
| `demo/` | Demo bootstrap and identities |
| `docker/` | Compose modules for LocalNet and the application stack |
| `scripts/` | Contract build, test and deployment scripts, plus LocalNet and Compose helpers |
| `e2e/` | End-to-end tests |

## Backend

Under `app/backend/src/`, place code by responsibility.

- `canton/` holds protocol operations another Canton app could reuse, including ledger access, command construction, history, signatures and topology. Prefer the Wallet SDK when it supports the complete operation. Reuse `@canton-dex/shared/topology` for shared checks.
- `iam/` owns authentication, accounts and DEX Ledger API users.
- `venue/` owns the operator connection, DEX templates, delegations and pools.
- `onboarding/` owns applications, reviews, party registration and pool access issuance. It uses `canton/` to build an exercise command, chooses `VenueDelegation_GrantPoolAccess` and maps protocol failures to HTTP errors.
- `platform/` owns configuration, the database connection, table types and HTTP error handling. The SQL schema lives in `app/backend/db/schema.sql`.

### Fastify files

Fastify’s TypeScript starter uses `src/app.ts`, `src/plugins/`, `src/routes/` and `test/`. The official Fastify demo groups a resource’s endpoints in a route plugin such as `src/routes/api/users/index.ts`. [CLI starter](https://github.com/fastify/fastify-cli/tree/main/templates/app-ts) · [Demo user routes](https://github.com/fastify/demo/blob/main/src/routes/api/users/index.ts)

The DEX equivalent of the testing guide’s `app.js` is `platform/server.ts`, where `createApp` builds the app and installs plugins and global hooks. The guide’s `server.js` maps to `main.ts`, which calls `listen` and handles shutdown. Tests can call `app.inject()` without opening a port. [Fastify 5 testing guide](https://fastify.dev/docs/v5.12.x/Guides/Testing/#separating-concerns-makes-testing-easy)

### DEX feature files

Keep related endpoints in `<feature>/route.ts` and call its registration function explicitly from `createApp`. Add other files as needed. Keep feature-specific ledger code alongside them, as in `onboarding/onboarding-ledger.ts`.

| Feature file | Responsibility |
| --- | --- |
| `route.ts` | Register Fastify routes with their TypeBox schemas and `config.access`. Handlers call the workflow or a query for a simple read. |
| `workflow.ts` | Coordinate use cases, business authorization and state transitions. |
| `store.ts` | Own feature SQL. Keep writes that must be atomic in the same transaction. |
| `model.ts` | Define internal types, mappings and pure rules. |

Backend tests live in `app/backend/test/unit/` and `app/backend/test/integration/`. Preserve existing test paths when reorganizing source files.
