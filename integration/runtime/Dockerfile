FROM node:24-bookworm-slim@sha256:2fe369e969550cde8e867afc3fe370b260140cab4a23d467074295b42163d553
WORKDIR /workspace/client
COPY client/package.json client/package-lock.json ./
# Client prepare runs after its source has been copied and dependencies installed.
RUN npm ci --ignore-scripts --no-audit --no-fund
COPY client/ ./
RUN npm run build
WORKDIR /workspace/integration
COPY integration/package.json integration/package-lock.json ./
RUN npm ci --no-audit --no-fund
COPY integration/tsconfig.json integration/vitest.config.ts ./
COPY integration/scenarios/ ./scenarios/
COPY integration/tools/ ./tools/
COPY integration/runtime/*.ts integration/runtime/redact.mjs ./runtime/
RUN npm run typecheck
CMD ["npm", "test"]
