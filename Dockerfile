# One image for the API and the worker (ROLE=api | worker | all). The web app is built into the same image and
# served by the API for local/compose use; in AWS it is served from S3 + CloudFront instead.

FROM node:24-bookworm-slim AS build
WORKDIR /app
COPY package.json package-lock.json tsconfig.base.json ./
COPY packages/core/package.json packages/core/
COPY packages/api/package.json packages/api/
COPY packages/web/package.json packages/web/
COPY packages/infra/package.json packages/infra/
RUN npm ci --no-audit --no-fund
COPY packages/core packages/core
COPY packages/api packages/api
COPY packages/web packages/web
RUN npm run build -w @platform/api && npm run build -w @platform/web

FROM node:24-bookworm-slim AS runtime
ENV NODE_ENV=production \
    PORT=8080 \
    HOST=0.0.0.0 \
    MIGRATIONS_DIR=/app/db/migrations \
    WEB_DIST=/app/packages/web/dist \
    NODE_EXTRA_CA_CERTS=/etc/ssl/certs/rds-global-bundle.pem
WORKDIR /app
# Amazon RDS / Aurora CA bundle, so DB_SSL=true verifies the database certificate.
ADD --chmod=644 https://truststore.pki.rds.amazonaws.com/global/global-bundle.pem /etc/ssl/certs/rds-global-bundle.pem
COPY package.json package-lock.json ./
COPY packages/core/package.json packages/core/
COPY packages/api/package.json packages/api/
COPY packages/web/package.json packages/web/
COPY packages/infra/package.json packages/infra/
# Runtime dependencies of the API (and of @platform/core, which the bundle inlines but whose deps stay external).
RUN npm ci --omit=dev --no-audit --no-fund -w @platform/api && npm cache clean --force
COPY db/migrations db/migrations
COPY --from=build /app/packages/api/dist packages/api/dist
COPY --from=build /app/packages/web/dist packages/web/dist
RUN mkdir -p /data/objects && chown node:node /data/objects
USER node
EXPOSE 8080
HEALTHCHECK --interval=15s --timeout=3s --retries=5 CMD node -e "fetch('http://127.0.0.1:'+(process.env.PORT||8080)+'/healthz').then(r=>process.exit(r.ok?0:1)).catch(()=>process.exit(1))"
CMD ["node", "--enable-source-maps", "packages/api/dist/main.js"]
