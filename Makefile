.PHONY: build-contracts package-ids build-backend-image test docker-run docker-stop docker-reset status logs test-backend prepare-localnet

COMPOSE := docker compose -f docker/compose.dev.yaml

test:
	@./contracts/scripts/build-contracts.sh --test

build-contracts:
	@./contracts/scripts/build-contracts.sh

# Include directories so removing a contract source also invalidates the build.
CONTRACT_INPUTS := $(shell find contracts -name .daml -prune -o -print)

build/dars/.built: $(CONTRACT_INPUTS)
	@./contracts/scripts/build-contracts.sh

package-ids: build/dars/.built
	@test -f backend/src/canton/package-ids.generated.ts || ./contracts/scripts/build-contracts.sh

build-backend-image:
	@docker build -t canton-dex-daml-tools:3.5.7 contracts
	@mkdir -p build/dars
	@docker run --rm -v "$(CURDIR)":/workspace -w /workspace canton-dex-daml-tools:3.5.7 make build-contracts
	@docker build --target runtime -t canton-dex-backend:local backend

docker-run:
	@$(COMPOSE) build contract-builder backend frontend
	@$(COMPOSE) up -d --wait --wait-timeout 1200 frontend
	@$(COMPOSE) run --rm --no-deps \
		-v "$(CURDIR)/docker/env/bootstrap.env":/app/keycloak.env:ro \
		-e DEX_KEYCLOAK_URL=http://keycloak:8082 \
		frontend node --env-file=/app/keycloak.env scripts/provision-keycloak.mjs
	@printf '\nFrontend: http://localhost:5180\nBackend: http://localhost:18080\nKeycloak: http://localhost:18082\n'

docker-stop:
	@$(COMPOSE) down

docker-reset:
	@./scripts/dex-reset.sh

status:
	@$(COMPOSE) ps

logs:
	@$(COMPOSE) logs --tail=100 -f frontend backend contract-builder

test-backend:
	@./scripts/test-backend.sh all

LOCALNET_VERSION := v0.3.0
LOCALNET_SHA256 := 5fcc0f5f55aaa298fa29d6571abe5038a1ad0c84d771c5d0274621d5e91897cf
LOCALNET_ARCHIVE := docker/artifacts/cn-localnet-$(LOCALNET_VERSION).tar.gz
LOCALNET_DIR := .deps/cn-localnet

docker-run docker-stop status logs: prepare-localnet

prepare-localnet:
	@./scripts/prepare-localnet.sh "$(LOCALNET_ARCHIVE)" "$(LOCALNET_SHA256)" "$(LOCALNET_DIR)"
