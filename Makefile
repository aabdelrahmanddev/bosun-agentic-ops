# Bosun: one entry point for every routine command. STAGE is dev or demo.
STAGE ?= dev
export BOSUN_STAGE := $(STAGE)
# The harness refuses to run without a suite; this is the reference workflow's.
SUITE ?= manifest-discrepancy

.PHONY: help bootstrap doctor verify lint typecheck test test-policies build synth deploy destroy seed demo demo-reset test-integration test-e2e eval preview scan

help: ## List the commands
	@grep -E '^[a-z-]+:.*##' $(MAKEFILE_LIST) | sed -E 's/:.*## /\t/' | sort

bootstrap: ## Install dependencies and git hooks
	npm ci

doctor: ## Check AWS identity, Region services and model access with real calls; prints the results (npx tsx scripts/doctor.ts --markdown prints them as a table to paste into docs/ENVIRONMENT.md)
	npx tsx scripts/doctor.ts

verify: lint typecheck test build synth ## Everything that needs no AWS: lint, types, tests, build, synth

lint: ## Lint and format check
	npm run lint

typecheck: ## Strict type check of every package
	npm run typecheck

test: ## Unit, contract and policy tests
	npm test

test-policies: ## Allow and deny tests for every policy
	npm run test:policies

build: ## Bundle services and the web app
	npm run build

synth: ## cdk synth with cdk-nag, no AWS account needed
	npm run synth

deploy: ## Deploy every stack of the stage (creates the budget first); FROM=<step> continues from that step
	npx tsx scripts/deploy.ts $(if $(FROM),--from $(FROM))

destroy: ## Remove everything this project created in the stage
	npx tsx scripts/destroy.ts

seed: ## Seed the sandbox systems and demo tenants
	npm run seed -w @bosun/demo

demo: ## Drive the full demo lifecycle against the deployed stage
	npm run demo -w @bosun/demo

demo-reset: ## Return the stage to the state before a demo
	npm run reset -w @bosun/demo

test-integration: ## Integration tests against the deployed stage (real AWS)
	BOSUN_INTEGRATION=1 npx vitest run --project '*' -t integration

test-e2e: ## End-to-end test: the demo workflow on real models
	BOSUN_E2E=1 npx vitest run --project @bosun/demo

eval: ## Run the evaluation suite SUITE (default manifest-discrepancy) on the stage's pinned models
	npm run eval -w @bosun/evals -- --suite $(SUITE) --stage $(STAGE)

preview: ## Serve the web app against fixture data, for visual checks only
	npm run preview:fixtures -w @bosun/web

scan: ## Dependency audit and secret scan
	npm audit --omit=dev --audit-level=high
	bash scripts/secret-scan.sh --all
