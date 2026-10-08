# Integration tests

The suite exercises `@canton-dex/client` against a real backend, Keycloak, PostgreSQL and Canton. Traders use external parties and sign with ephemeral keys.

## Organization

- `scenarios/<feature>/*.test.ts`: short Vitest cases grouped by feature, with happy paths first.
- `tools/actions/`: public client operations and authorized ledger interventions.
- `tools/assertions/`: checks for balances, persisted state and ledger effects.
- `tools/support/`: fixtures, actor contexts, authentication, signing, SQL and ledger access, decimal arithmetic and polling.
- `runtime/`: Docker setup, provisioning, execution, cleanup and log redaction.

Each file gets its own backend, database and actors. Canton, PostgreSQL and Keycloak start once per invocation and are shared across files. The runner removes its resources after execution and saves sanitized logs and JUnit results in `.artifacts/`.

## Run

From the repository root, with Docker Engine 25+, Compose 2.27+, Make and tar:

```sh
make test-integration
bash integration/runtime/run.sh --list
make test-integration SCENARIO=feature
make test-integration SCENARIO=feature-case
```

Replace `feature` with a folder name and `case` with the filename before `.test.ts`. Docker provides Node 24 and the build dependencies.

The full command has a five-minute budget, including setup and cleanup.

## Add a case or scenario

1. Add a case to an existing file when it can reuse the setup. For a different initial state, create `scenarios/<feature>/<case>.test.ts`. Names must start with a lowercase letter and use lowercase letters, digits or hyphens.
2. Give each test one clear outcome and a direct title. Start with the happy path, then add a few useful corner cases. Use `withContext` for isolated actors or hooks for shared fixtures; a test must not rely on another test running first.
3. Keep business actions and expected outcomes visible in the case. Put fixture data, signing and direct ledger interventions in helpers. Use `tools/assertions/` for read-only SQL and ledger evidence, exact amounts and bounded polling. Check the specific error message as well as its HTTP status.
4. Run the selected file or feature, then the full suite. The runner discovers new files automatically; Make and CI need no registration changes.

Use `completeTogether` for independent setup operations so their waits overlap and all operations finish before cleanup. Keep network and ledger calls real, and derive expected results independently of production calculations.
