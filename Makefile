SHELL := bash
.SHELLFLAGS := -euo pipefail -c
.DEFAULT_GOAL := help
COMPOSE := docker compose
PORT = $(shell sed -n 's/^OVXA_DASHBOARD_PORT=//p' .env 2>/dev/null)
TEST_DB_PORT = $(or $(shell sed -n 's/^OVXA_TEST_DB_PORT=//p' .env 2>/dev/null),55433)
TEST_DB := postgres://postgres:postgres@localhost:$(TEST_DB_PORT)

.PHONY: help setup dev stop restart migrate seed reset-local test test-integration test-e2e test-mystery-shopper mystery-shopper lint format build check doctor demo logs api-client

help: ## Show this list
	@grep -hE '^[a-z0-9-]+:.*## ' $(MAKEFILE_LIST) | sed 's/:.*## /\t/' | expand -t 20

setup: ## Create .env with random secrets and install packages
	@./scripts/setup.sh

.env:
	@./scripts/setup.sh

dev: .env ## Build and start everything
	@$(COMPOSE) up --detach --build --wait
	@echo
	@echo "Dashboard:   http://localhost:$(PORT)"
	@echo "Sign in as:  demo@ovxa.local, password $$(sed -n 's/^OVXA_DEMO_PASSWORD=//p' .env)"
	@echo "Next:        make demo"

stop: ## Stop everything and keep the data
	@$(COMPOSE) --profile test --profile tools down

restart: ## Restart the running services
	@$(COMPOSE) restart api travel worker dashboard

migrate: .env ## Apply database migrations
	@$(COMPOSE) run --rm --build migrate

seed: .env ## Create the demo organization and users if they do not exist
	@$(COMPOSE) run --rm seed

reset-local: ## Delete all local data and start again. Asks first; YES=1 skips the question
	@if [ "$(YES)" != 1 ]; then read -r -p "Delete the local OVXA database and recordings? Type yes: " answer; [ "$$answer" = yes ]; fi
	@$(COMPOSE) --profile test --profile tools down --volumes
	@$(MAKE) dev

demo: ## Run a real browser experiment. REPETITIONS=n for more sessions
	@$(COMPOSE) run --rm demo

mystery-shopper: ## Test the simulated shop's service agent from outside and write mystery-report/report.html
	@pnpm --filter @ovxa/mystery-shopper demo

logs: ## Follow logs. SERVICE=api for one service
	@$(COMPOSE) logs --follow --tail 200 $(SERVICE)

doctor: ## Check tools, configuration, ports and services
	@./scripts/doctor.sh

test: ## Unit tests, without services
	cargo test --workspace --lib --bins
	pnpm test

test-integration: ## API, scheduler, isolation and travel app tests on a disposable PostgreSQL
	@$(COMPOSE) --profile test up --detach --wait test-postgres
	@docker compose exec -T test-postgres psql -U postgres -qc 'DROP DATABASE IF EXISTS travel_test WITH (FORCE)' -c 'CREATE DATABASE travel_test'
	OVXA_TEST_DATABASE_URL=$(TEST_DB)/postgres cargo test -p ovxa-api --test integration
	TRAVEL_TEST_DATABASE_URL=$(TEST_DB)/travel_test pnpm exec vitest run lab/test-applications
	@$(COMPOSE) --profile test rm --stop --force test-postgres

test-e2e: ## Dashboard tests in a browser. Needs make dev
	OVXA_DASHBOARD_URL=http://localhost:$(PORT) OVXA_DEMO_PASSWORD=$$(sed -n 's/^OVXA_DEMO_PASSWORD=//p' .env) pnpm test:e2e

test-mystery-shopper: ## Check that the shopper finds every planted defect. Needs Chromium, no services
	OVXA_BROWSER_TESTS=1 pnpm exec vitest run lab/mystery-shopper

lint: ## rustfmt, clippy, ESLint and Prettier
	cargo fmt --check
	cargo clippy --workspace --all-targets -- -D warnings
	pnpm lint
	pnpm format:check

format: ## Format all code
	cargo fmt
	pnpm format

build: .env ## Build the container images
	@$(COMPOSE) build

api-client: ## Regenerate the OpenAPI document and the TypeScript client
	cargo run --quiet -p ovxa -- openapi > packages/api-client/openapi.json
	pnpm --filter @ovxa/api-client generate

check: lint test ## Everything that runs without services: lint, types, tests, API contract
	pnpm typecheck
	@$(MAKE) api-client
	@git diff --exit-code -- packages/api-client || { echo "The API changed. Commit the regenerated client."; exit 1; }
