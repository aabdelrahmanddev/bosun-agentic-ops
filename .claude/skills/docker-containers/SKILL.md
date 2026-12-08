---
name: docker-containers
description: Change or review the container image and local compose stacks (Dockerfile, .dockerignore, docker-compose.yml, docker-compose.aws.yml) for the API/worker image that runs on ECS Fargate ARM64 — multi-stage builds, npm workspaces installs, non-root user, health checks, image size and supply-chain hygiene. Use when editing the Dockerfile or compose files, adding a runtime dependency or system package, debugging the image, or preparing for deployment.
---

# Containers

One image for API and worker (`ROLE=api|worker|all`). Build stage: `npm ci` for all workspaces, build API (esbuild
→ `packages/api/dist/main.js`) and web. Runtime stage: `npm ci --omit=dev -w @platform/api`, migrations, built
artefacts, RDS CA bundle, `USER node`, `HEALTHCHECK` → `/healthz`. Compose runs Postgres 17 + api + worker as
separate processes, like ECS.

## Rules
- Copy `package.json`s and the lockfile before sources so dependency layers cache.
- Keep `npm ci` (lockfile-exact). Runtime deps of `@platform/core` are external to the esbuild bundle, so they must
  be resolvable from the api workspace install — verify with `docker compose up --build` after adding a dependency.
- Run as non-root (`USER node`); writable paths are created and chowned explicitly.
- Fargate tasks are ARM64: build with `--platform linux/arm64` (CDK `DockerImageAsset` does) and check native modules.
- Health check must be shallow and fast (see `fastify-api` → Health).
- `.dockerignore` must exclude `node_modules`, `dist`, `cdk.out`, `.env*` (except `.env.example`), `.git`,
  `.local-aws`, `*.zip`, docs build artefacts — anything secret or large.
  Today it misses `.local-aws` (a Python venv with moto — large), `*.zip` (the ~10 MB deliverable) and `.claude`;
  add them so the build context stays small.

## Hardening (review items)
- Pin the base image by digest (`node:24-bookworm-slim@sha256:…`) and let Dependabot/Renovate bump it.
- `ADD https://…/global-bundle.pem` downloads at build time without integrity checking — add `--checksum=sha256:…`
  (BuildKit) or fetch in CI and copy.
- Scan the image (ECR enhanced scanning / Inspector, or `docker scout`/Trivy in CI).
- Set `NODE_OPTIONS=--max-old-space-size` relative to the task memory if heap pressure shows up.
- Compose files use dev-only secrets inline — never reuse those values elsewhere.

## Verify
`docker compose up --build` → http://localhost:8080 healthy, demo flow works; `docker image ls` for size;
`docker compose -f docker-compose.yml -f docker-compose.aws.yml up` for the moto-backed AWS emulation.
