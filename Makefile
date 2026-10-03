.PHONY: test docker-run docker-stop docker-reset status logs test-backend prepare-localnet

COMPOSE := docker compose -f docker/compose.dev.yaml

test:
	@./scripts/test-contracts.sh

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
