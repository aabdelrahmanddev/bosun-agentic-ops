# The control plane for ECS on Fargate (linux/arm64, port 8080).
#
# Built from the repository root, as the CodeBuild project runs it:
#   docker build --platform linux/arm64 -f services/control-plane/Dockerfile -t <repository>:<tag> .
#
# Stage 1 installs the workspaces the service is built from and bundles three entry points with esbuild:
# dist/server.mjs (the service), dist/seed.mjs and dist/migrate.mjs (one-off tasks with a command override).
# Stage 2 is node:24-slim with the bundles, the two WebAssembly policy engines (they load their .wasm files from
# their own folder, so they cannot be bundled), and the files the service reads at run time, in the repository's
# layout (src/assets.ts).

FROM node:24-slim AS build
WORKDIR /repo

# Manifests first, so the dependency layer is rebuilt only when a manifest or the lockfile changes. Every
# workspace's package.json is copied because `npm ci` checks the whole lockfile against them.
COPY package.json package-lock.json ./
COPY libs/contracts/package.json libs/contracts/
COPY libs/core/package.json libs/core/
COPY libs/policy-kit/package.json libs/policy-kit/
COPY services/control-plane/package.json services/control-plane/
COPY services/executor/package.json services/executor/
COPY services/interceptor/package.json services/interceptor/
COPY services/sandbox-tms/package.json services/sandbox-tms/
COPY agents/host/package.json agents/host/
COPY policies/package.json policies/
COPY evals/package.json evals/
COPY demo/package.json demo/
COPY infra/package.json infra/
COPY web/package.json web/

# The service's tree plus the root's dev dependencies (esbuild). `@bosun/agent-host` is listed only because it
# declares `@aws-sdk/client-ssm`, which the service uses but does not declare yet; nothing of the host is built.
RUN npm ci --workspace @bosun/control-plane --workspace @bosun/contracts --workspace @bosun/core \
      --workspace @bosun/policy-kit --workspace @bosun/policies --workspace @bosun/agent-host \
      --include-workspace-root --ignore-scripts --no-audit --no-fund

COPY tsconfig.base.json ./
COPY libs/contracts/tsconfig.json libs/contracts/
COPY libs/contracts/src libs/contracts/src
COPY libs/core/tsconfig.json libs/core/
COPY libs/core/src libs/core/src
COPY libs/policy-kit/tsconfig.json libs/policy-kit/
COPY libs/policy-kit/src libs/policy-kit/src
COPY policies/tsconfig.json policies/
COPY policies/src policies/src
COPY services/control-plane/tsconfig.json services/control-plane/
COPY services/control-plane/src services/control-plane/src
RUN npm run build --workspace @bosun/control-plane

FROM node:24-slim AS runtime
ENV NODE_ENV=production
WORKDIR /app

# The Amazon RDS certificate bundle: the registry connection verifies the server certificate against it. Fetched
# at build time from AWS's trust store, which AWS updates when it rotates certificate authorities.
ADD https://truststore.pki.rds.amazonaws.com/global/global-bundle.pem services/control-plane/certs/rds-global-bundle.pem

# Owned by root and only readable by the process, so the service cannot change its own code or data files.
COPY --from=build /repo/node_modules/@cedar-policy/cedar-wasm node_modules/@cedar-policy/cedar-wasm
COPY --from=build /repo/node_modules/@aws/dogwood-wasm node_modules/@aws/dogwood-wasm
COPY --from=build /repo/services/control-plane/dist services/control-plane/dist
COPY services/control-plane/migrations services/control-plane/migrations
COPY policies/freight policies/freight
COPY policies/custom-examples policies/custom-examples
COPY context context
COPY agents/sops agents/sops
RUN chmod -R a+rX /app

USER node
EXPOSE 8080
ENV PORT=8080
WORKDIR /app/services/control-plane
HEALTHCHECK --interval=30s --timeout=3s --start-period=10s --retries=3 \
  CMD ["node", "-e", "fetch('http://127.0.0.1:' + (process.env.PORT || 8080) + '/health').then((r) => process.exit(r.ok ? 0 : 1), () => process.exit(1))"]
CMD ["node", "dist/server.mjs"]
