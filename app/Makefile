# --- Docker ------------------------------------------------------------------

.DEFAULT_GOAL := docker-run

compose := ./scripts/compose.sh

.PHONY: docker-build docker-run docker-localnet docker-stop docker-clean docker-logs

docker-build:
	@$(compose) build

docker-run:
	@$(compose) --progress plain up --build --wait --wait-timeout 1200 --remove-orphans $(DOCKER_RUN_FLAGS)
	@$(compose) ps --format '{{title .Service}}: {{range .Publishers}}{{if .PublishedPort}}http://localhost:{{.PublishedPort}}{{end}}{{end}}' frontend backend wallet-gateway

docker-localnet:
	@$(compose) -f docker/modules/stack/native.yaml run --build --rm bootstrap

docker-stop:
	@$(compose) down --remove-orphans

docker-clean:
	@$(compose) down --volumes --remove-orphans

docker-logs:
	@$(compose) logs

# --- Node workspace ----------------------------------------------------------
# One `npm ci` in this directory installs the shared, client, backend and frontend packages.
# The packages import the built output of `shared`, and the frontend that of `client`.
.PHONY: build-shared lint format
build-shared:
	@npm run build -w shared

lint: build-client
	@npx eslint . && npx prettier --check "**/*.{ts,tsx,js}"

format:
	@npm run format

# --- Backend -----------------------------------------------------------------
.PHONY: build-backend test-backend lint-backend run-backend

build-backend: build-shared
	@npm --prefix backend run build

test-backend: build-shared
	@npm --prefix backend run test

lint-backend: build-client
	@npx eslint backend shared demo e2e && npx prettier --check "{backend,shared,demo,e2e}/**/*.{ts,js}" "*.js"

run-backend: build-shared
	@npm --prefix backend run dev

# --- Client ------------------------------------------------------------------
.PHONY: build-client test-client lint-client

build-client: build-shared
	@npm --prefix client run build

test-client: build-shared
	@npm --prefix client run test

lint-client: build-shared
	@npx eslint client && npx prettier --check "client/**/*.ts"

# --- Frontend ----------------------------------------------------------------
.PHONY: build-frontend test-frontend lint-frontend run-frontend

build-frontend: build-client
	@npm --prefix frontend run build

test-frontend: build-client
	@npm --prefix frontend run test

lint-frontend: build-client
	@npx eslint frontend && npx prettier --check "frontend/**/*.{ts,tsx}"

run-frontend: build-client
	@npm --prefix frontend run dev

# --- End to end --------------------------------------------------------------
# Drives the running stack through Keycloak, the backend and Canton. Start it first with `make docker-run`.
# The scenarios read the DEX package IDs from the stack's DAR manifests, so copy them into `build/` first.
.PHONY: test-e2e
test-e2e: build-client
	@$(compose) -f docker/modules/stack/native.yaml run --rm --no-deps contracts
	@npx vitest run --root e2e

# --- Daml contracts ----------------------------------------------------------
.PHONY: build-contracts test-contracts lint-contracts

build-contracts:
	@./scripts/build-contracts.sh

test-contracts: build-contracts
	@./scripts/test-contracts.sh

# The test package imports the contract DAR when initializing its package database.
lint-contracts:
	@cd contracts && dpm install package && DAML_PACKAGE=. dpm build && DAML_PACKAGE=demo/faucet dpm build
	@cd contracts/tests && dpm damlc init && dpm damlc lint
	@cd contracts && dpm damlc lint
	@cd contracts/demo/faucet/tests && dpm damlc init && dpm damlc lint
	@cd contracts/demo/faucet && dpm damlc lint
