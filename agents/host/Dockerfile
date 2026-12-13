# The generic agent host for Amazon Bedrock AgentCore Runtime (linux/arm64, port 8080).
#
# Built from the repository root, as the CodeBuild project runs it:
#   docker build --platform linux/arm64 -f agents/host/Dockerfile -t <repository>:<tag> .
#
# Stage 1 installs the three workspaces the host is built from and bundles it with esbuild into one file.
# Stage 2 installs AWS Distro for OpenTelemetry from its own lockfile (agents/host/otel).
# Stage 3 is node:24-slim with that file and the ADOT packages only: no dev dependencies, no sources.

# Both stages take linux/arm64 from the build command's --platform flag; the CodeBuild project runs on an ARM64
# image, so nothing is emulated.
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

# Only the host's dependency tree, plus the root's dev dependencies for esbuild. No install scripts run.
RUN npm ci --workspace @bosun/agent-host --workspace @bosun/contracts --workspace @bosun/core \
      --include-workspace-root --ignore-scripts --no-audit --no-fund

COPY tsconfig.base.json ./
COPY libs/contracts/tsconfig.json libs/contracts/
COPY libs/contracts/src libs/contracts/src
COPY libs/core/tsconfig.json libs/core/
COPY libs/core/src libs/core/src
COPY agents/host/tsconfig.json agents/host/
COPY agents/host/src agents/host/src
RUN npm run build --workspace @bosun/agent-host

# ADOT is preloaded with --require, never bundled. It registers the tracer provider and the exporter that
# AgentCore Runtime configures through its OTEL_* variables; the host's spans and the Strands SDK's spans reach
# it through @opentelemetry/api, whose global registration is shared across copies of the same major version.
# Its automatic instrumentation of libraries patches require() and so does not see the ESM bundle; the spans
# that matter here are opened explicitly (src/tracing.ts) and by Strands.
FROM node:24-slim AS otel
WORKDIR /otel
COPY agents/host/otel/package.json agents/host/otel/package-lock.json ./
RUN npm ci --omit=dev --ignore-scripts --no-audit --no-fund

FROM node:24-slim AS runtime
ENV NODE_ENV=production
WORKDIR /app
# Owned by root and only readable by the process, so the agent's process cannot change its own code.
COPY --from=otel /otel/node_modules ./node_modules
COPY --from=build /repo/agents/host/dist/server.mjs /repo/agents/host/dist/server.mjs.LEGAL.txt ./
USER node
EXPOSE 8080
HEALTHCHECK --interval=30s --timeout=3s --start-period=10s --retries=3 \
  CMD ["node", "-e", "fetch('http://127.0.0.1:' + (process.env.PORT || 8080) + '/ping').then((r) => process.exit(r.ok ? 0 : 1), () => process.exit(1))"]
CMD ["node", "--require", "@aws/aws-distro-opentelemetry-node-autoinstrumentation/register", "server.mjs"]
