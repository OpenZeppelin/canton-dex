# Copyright (c) 2026, Digital Asset (Switzerland) GmbH and/or its affiliates. All rights reserved.
# SPDX-License-Identifier: 0BSD

.DEFAULT_GOAL := help

export MODULES_DIR := $(CURDIR)/docker/modules
export LOCALNET_DIR := $(MODULES_DIR)/localnet

compose := docker compose --project-directory . \
	--env-file .env $(addprefix --env-file ,$(wildcard .env.local)) \
	--env-file docker/modules/localnet/compose.env \
	--env-file docker/modules/localnet/env/common.env \
	--env-file docker/modules/keycloak/compose.env \
	-f docker/modules/localnet/compose.yaml -f docker/modules/localnet/resource-constraints.yaml \
	-f docker/modules/keycloak/compose.yaml -f docker/modules/keycloak/resource-constraints.yaml

.PHONY: help setup config compose-config start stop status logs

help:
	@echo 'LocalNet targets: help, setup, config (alias: compose-config), start, stop, status, logs'

setup:
	@$(compose) config --quiet

config compose-config:
	@$(compose) config

start:
	@$(compose) up -d --wait --wait-timeout 600 --remove-orphans

stop:
	@$(compose) down --remove-orphans

status:
	@$(compose) ps $(if $(FORMAT),--format "$(FORMAT)")

logs:
	@$(compose) logs
