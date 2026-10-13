FROM node:24-bookworm-slim@sha256:2fe369e969550cde8e867afc3fe370b260140cab4a23d467074295b42163d553 AS base
WORKDIR /app

FROM base AS development
ENV NODE_ENV=development
ENV DEX_TOOLCHAIN_ID=node-24-bookworm-slim-2fe369e969550cde8e867afc3fe370b260140cab4a23d467074295b42163d553
# Native HTTP probes avoid starting Node for every Docker healthcheck.
RUN apt-get update \
    && apt-get install -y --no-install-recommends curl \
    && rm -rf /var/lib/apt/lists/*

# The source and startup script come from the development Compose bind mount.
# Writable outputs are private volumes for each container.
RUN mkdir -p node_modules dist src/canton/generated /home/node/.npm /prepared/backend \
    && chown -R node:node /app /home/node/.npm /prepared
USER node
EXPOSE 8080
ENTRYPOINT ["sh", "/app/scripts/dev-entrypoint.sh"]

FROM base AS dependencies
COPY package.json package-lock.json ./
RUN npm ci --no-audit --no-fund

FROM dependencies AS build
COPY tsconfig.json tsconfig.build.json ./
COPY src ./src
COPY db ./db
RUN npm run build && npm prune --omit=dev

FROM base AS runtime
ENV NODE_ENV=production
COPY --from=build /app/package.json ./
COPY --from=build /app/node_modules ./node_modules
COPY --from=build /app/dist ./dist
COPY --from=build /app/db ./db
USER node
EXPOSE 8080
CMD ["node", "dist/main.js"]
