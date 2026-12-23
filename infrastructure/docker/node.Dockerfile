# syntax=docker/dockerfile:1
# Targets: travel, dashboard, worker.
FROM node:22-bookworm-slim AS base
WORKDIR /src
RUN npm install --global pnpm@10.28.0

FROM base AS manifests
COPY package.json pnpm-lock.yaml pnpm-workspace.yaml tsconfig.base.json ./
COPY packages/api-client/package.json packages/api-client/
COPY lab/agent-adapters/package.json lab/agent-adapters/
COPY lab/browser-runner/package.json lab/browser-runner/
COPY lab/mystery-shopper/package.json lab/mystery-shopper/
COPY lab/test-applications/shop/package.json lab/test-applications/shop/
COPY lab/test-applications/travel/package.json lab/test-applications/travel/
COPY apps/dashboard/package.json apps/dashboard/

FROM manifests AS travel-install
RUN --mount=type=cache,target=/root/.local/share/pnpm/store \
    pnpm install --frozen-lockfile --prod --filter @ovxa/travel-demo
COPY lab/test-applications/travel lab/test-applications/travel

FROM manifests AS worker-install
RUN --mount=type=cache,target=/root/.local/share/pnpm/store \
    pnpm install --frozen-lockfile --prod --filter "@ovxa/browser-runner..."
COPY packages/api-client packages/api-client
COPY lab/agent-adapters lab/agent-adapters
COPY lab/browser-runner lab/browser-runner

FROM manifests AS dashboard-build
RUN --mount=type=cache,target=/root/.local/share/pnpm/store \
    pnpm install --frozen-lockfile --filter "@ovxa/dashboard..."
COPY packages/api-client packages/api-client
COPY apps/dashboard apps/dashboard
# Next.js bakes rewrites into the build, so the address is a build argument.
ARG OVXA_API_URL=http://api:4000
RUN OVXA_API_URL=$OVXA_API_URL NEXT_TELEMETRY_DISABLED=1 pnpm --filter @ovxa/dashboard build

# Package managers are not needed at run time, and bring vulnerable dependencies.
FROM node:22-bookworm-slim AS runtime
RUN rm -rf /usr/local/lib/node_modules /opt/yarn-* \
    /usr/local/bin/npm /usr/local/bin/npx /usr/local/bin/corepack /usr/local/bin/yarn /usr/local/bin/yarnpkg

FROM runtime AS travel
COPY --from=travel-install /src /src
WORKDIR /src/lab/test-applications/travel
USER node
EXPOSE 4100 4101
CMD ["node", "--import", "tsx", "src/main.ts"]

FROM runtime AS dashboard
WORKDIR /app
COPY --from=dashboard-build /src/apps/dashboard/.next/standalone ./
COPY --from=dashboard-build /src/apps/dashboard/.next/static apps/dashboard/.next/static
USER node
ENV NODE_ENV=production HOSTNAME=0.0.0.0 PORT=3000
EXPOSE 3000
CMD ["node", "apps/dashboard/server.js"]

# The tag must match the playwright version in lab/browser-runner/package.json.
FROM mcr.microsoft.com/playwright:v1.63.0-noble AS worker
COPY --from=worker-install /src /src
WORKDIR /src/lab/browser-runner
USER pwuser
CMD ["node", "--import", "tsx", "src/main.ts"]
