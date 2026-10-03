# Development Docker stack

Run `make docker-run` or `docker compose -f docker/compose.dev.yaml` from the
repository root. `compose.dev.yaml` is the sole Compose entry point, explicitly
for local development, and fixes the project name to `canton-dex`.

- `backend/Dockerfile`: Compose uses the `development` target for API, bootstrap,
  tests and CLI commands. Each start installs dependencies and compiles the mounted
  `backend/`. Per-container volumes isolate `node_modules`, `dist` and generated
  types. The `runtime` and `test` targets remain available for standalone builds
  and CI.
- `frontend/Dockerfile`: development tools; Compose mounts `frontend/` and
  `client/`. Each start installs their dependencies, and Vite reads both sources.
- `contracts/Dockerfile`: Daml tools; Compose mounts `contracts/` and runs its
  current build helper, compiling a temporary copy into the DAR volume and
  regenerating `backend/src/canton/package-ids.generated.ts` through a writable
  mount of its parent directory, including when the file does not exist yet.
  The multi-package build compiles the shared delegation interface in `contracts/api/`
  before the DEX implementation; the DEX DAR includes that dependency.
- `client/`: library used by the frontend; no separate image.

## Apply changes

For backend, frontend or client source/package changes, restart the affected
service without rebuilding its image:

```sh
docker compose -f docker/compose.dev.yaml restart backend frontend
```

Vite also reloads frontend/client source changes while running. Bootstrap, tests
and CLI commands prepare the current backend sources each time they run.

For contract changes, rebuild the mounted sources, publish the DARs, then restart
the API in that order (with the stack running):

```sh
docker compose -f docker/compose.dev.yaml run --rm --no-deps contract-builder && \
docker compose -f docker/compose.dev.yaml run --rm --no-deps contract-bootstrap && \
docker compose -f docker/compose.dev.yaml restart backend
```

Package IDs are generated from DPM's JSON metadata for the built DARs and ignored
by Git. Local backend commands rebuild contracts when their sources change or
the IDs are missing. `make build-contracts` and `make test` also regenerate them;
never edit or commit `backend/src/canton/package-ids.generated.ts`.
Compose generates the file before starting the backend. For a standalone runtime
image, use `make build-backend-image`; it generates the IDs before building the
backend image. Backend CI follows the same order for runtime and test images.
Incompatible contract generations or database schemas still require an intentional
local state reset with `make docker-reset`; restarts never reset state automatically.

Dockerfile/toolchain changes require an image rebuild. Compose or environment
changes require container recreation, for example:

```sh
docker compose -f docker/compose.dev.yaml up -d --force-recreate backend frontend
```

## Paths

`compose.dev.yaml` owns service wiring, ports, healthchecks, volumes, and environment
files. Paths in it are relative to `docker/`. Each image uses its layer as the
build context and keeps a `.dockerignore` there. Use absolute host paths for extra
CLI bind mounts, such as `-v "$PWD":/workspace:ro`, to avoid resolving them under
`docker/`.

`localnet/compose.override.yaml` customizes the vendored LocalNet participant and
Keycloak. Its paths are relative to the first file in that include group,
`.deps/cn-localnet/infra/compose.yaml`. Keep the Keycloak theme's frontend assets
as directory mounts. LocalNet release archives remain in `artifacts/`.

`env/` contains local development configuration. Preserve the project name and
named volumes when reorganizing the stack; use `make docker-reset` only for an
intentional state reset.
