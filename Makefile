.PHONY: build-contracts build-backend build-frontend test-contracts docker-run docker-stop docker-reset logs test-integration

COMPOSE := docker compose -f docker/compose.dev.yaml

test-contracts:
	@./contracts/scripts/build-contracts.sh --test

build-contracts:
	@./contracts/scripts/build-contracts.sh

build-backend:
	@npm run build --prefix backend

build-frontend:
	@npm run build --prefix client
	@npm run build --prefix frontend

# Include directories so removing a contract source also invalidates the build.
CONTRACT_INPUTS := $(shell find contracts -name .daml -prune -o -print)

build/dars/.built: $(CONTRACT_INPUTS)
	@./contracts/scripts/build-contracts.sh

backend/src/canton/package-ids.generated.ts: build/dars/.built
	@test -f "$@" || ./contracts/scripts/build-contracts.sh

docker-run:
	@bash ./scripts/docker-run.sh

docker-stop:
	@./scripts/prepare-localnet.sh
	@$(COMPOSE) down

docker-reset:
	@./scripts/dex-reset.sh

logs:
	@./scripts/prepare-localnet.sh
	@$(COMPOSE) logs --tail=100 -f frontend backend contract-runtime-builder

test-integration:
	@./integration/runtime/run.sh "$(SCENARIO)"
