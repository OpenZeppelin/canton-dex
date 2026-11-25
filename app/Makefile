# --- Docker ------------------------------------------------------------------

.DEFAULT_GOAL := docker-run

compose := ./scripts/compose.sh

.PHONY: docker-build docker-run docker-localnet docker-stop docker-clean docker-logs

docker-build:
	@$(compose) build

docker-run:
	@mkdir -p backend/node_modules client/node_modules client/dist frontend/node_modules
	@$(compose) --progress plain up --build --wait --wait-timeout 1200 --remove-orphans $(DOCKER_RUN_FLAGS)
	@$(compose) ps --format '{{title .Service}}: {{range .Publishers}}{{if .PublishedPort}}http://localhost:{{.PublishedPort}}{{end}}{{end}}' frontend backend

docker-localnet:
	@$(compose) up --wait --wait-timeout 600 splice database

docker-stop:
	@$(compose) down --remove-orphans

docker-clean:
	@$(compose) down --volumes --remove-orphans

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

# Build the DARs imported by the test package before linting it.
lint-contracts:
	@cd contracts && dpm install package && DAML_PACKAGE=onboarding dpm build
	@cd contracts/onboarding && dpm damlc lint
	@cd contracts/tests && dpm damlc init && dpm damlc lint
	@cd contracts && dpm damlc init && dpm damlc lint
