# --- Docker ------------------------------------------------------------------

.DEFAULT_GOAL := docker-run

compose := ./scripts/compose.sh

.PHONY: docker-build docker-run docker-localnet docker-stop docker-logs

docker-build:
	@$(compose) build

docker-run:
	@mkdir -p backend/node_modules client/node_modules client/dist frontend/node_modules
	@$(compose) --progress plain up --build --remove-orphans --no-attach keycloak --no-attach nginx-keycloak --no-attach postgres $(DOCKER_RUN_FLAGS)

docker-localnet:
	@$(compose) up --wait --wait-timeout 600 splice

docker-stop:
	@$(compose) down --remove-orphans

docker-logs:
	@$(compose) logs

# --- Backend -----------------------------------------------------------------
.PHONY: build-backend test-backend lint-backend run-backend

build-backend:
	@npm --prefix backend run build

test-backend:
	@npm --prefix backend run test

lint-backend:
	@npm --prefix backend run lint

run-backend:
	@npm --prefix backend run dev

# --- Client ------------------------------------------------------------------
.PHONY: build-client test-client lint-client

build-client:
	@npm --prefix client run build

test-client:
	@npm --prefix client run test

lint-client:
	@npm --prefix client run lint

# --- Frontend ----------------------------------------------------------------
.PHONY: build-frontend test-frontend lint-frontend run-frontend

build-frontend: build-client
	@npm --prefix frontend run build

test-frontend: build-client
	@npm --prefix frontend run test

lint-frontend: build-client
	@npm --prefix frontend run lint

run-frontend: build-client
	@npm --prefix frontend run dev

# --- Daml contracts ----------------------------------------------------------
.PHONY: build-contracts test-contracts lint-contracts

build-contracts:
	@./scripts/build-contracts.sh

test-contracts: build-contracts
	@./scripts/test-contracts.sh

# The test package imports the contract DAR when initializing its package database.
lint-contracts:
	@cd contracts && dpm install package && DAML_PACKAGE=. dpm build
	@cd contracts/tests && dpm damlc init && dpm damlc lint
	@cd contracts && dpm damlc lint
