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
	@bash ./scripts/docker-run.sh

docker-stop:
	@$(COMPOSE) down

docker-reset:
	@./scripts/dex-reset.sh

status:
	@$(COMPOSE) ps

logs:
	@$(COMPOSE) logs --tail=100 -f frontend backend contract-runtime-builder

test-backend:
	@./scripts/test-backend.sh all

LOCALNET_VERSION := v0.4.0
LOCALNET_SHA256 := a75f3022fa154e5cc455a9fdde7089e15903a8f013b5ac5c4a50dc273f1a65ce
LOCALNET_ARCHIVE := docker/artifacts/cn-localnet-$(LOCALNET_VERSION).tar.gz
LOCALNET_DIR := .deps/cn-localnet

docker-run docker-stop status logs: prepare-localnet

prepare-localnet:
	@./scripts/prepare-localnet.sh "$(LOCALNET_ARCHIVE)" "$(LOCALNET_SHA256)" "$(LOCALNET_DIR)"
