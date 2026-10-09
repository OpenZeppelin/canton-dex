# Integration tests

The suite exercises `@canton-dex/client` against a real backend, Keycloak, PostgreSQL and Canton. Traders use external parties and sign with ephemeral keys.

## Organization

- `scenarios/<feature>/*.test.ts`: short Vitest cases grouped by feature, with happy paths first.
- `tools/actions/`: public client operations and authorized ledger interventions.
- `tools/assertions/`: checks for balances, persisted state and ledger effects.
- `tools/support/`: fixtures, actor contexts, authentication, signing, SQL and ledger access, decimal arithmetic and polling.
- `runtime/`: Docker setup, provisioning, execution, cleanup and log redaction.

Each file gets its own backend, database and actors. Canton, PostgreSQL and Keycloak start once per invocation and are shared across files. The runner prints Vitest output with secrets removed and deletes its temporary files and Docker resources.

Bootstrap prepares service identities, token registries and the pool factory. Scenarios create their own pools through the client. Setup must show which pools and traders are needed, which pools receive liquidity, and which resources the cases share.

The funded demo pools created by `make docker-run` are outside this suite.

## Run

From the repository root, with Docker Engine 25+, Compose 2.27+, Make and tar:

```sh
make test-integration
bash integration/runtime/run.sh --list
make test-integration SCENARIO=feature
make test-integration SCENARIO=feature-case
```

Replace `feature` with a folder name and `case` with the filename before `.test.ts`. Docker provides Node 24 and the build dependencies.

## Add a case or scenario

1. Add a case to an existing file when it can reuse the setup. For a different initial state, create `scenarios/<feature>/<case>.test.ts`. Names must start with a lowercase letter and use lowercase letters, digits or hyphens.
2. Give each test one clear outcome and a direct title. Start with the happy path, then add a few useful corner cases. Open one context per file and create only the resources its cases use. Pass pool IDs explicitly to trader helpers; a test must not rely on another test running first.
3. Keep business actions and expected outcomes visible in the case. Put fixture data, signing and direct ledger interventions in helpers. Use `tools/assertions/` for read-only SQL and ledger evidence, exact amounts and bounded polling. Check the specific error message as well as its HTTP status.
4. Run the selected file or feature, then the full suite. The runner discovers new files automatically; Make and CI need no registration changes.

Use `completeTogether` for independent setup operations so their waits overlap and all operations finish before cleanup. Keep network and ledger calls real, and derive expected results independently of production calculations.
