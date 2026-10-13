FROM node:24-bookworm-slim@sha256:2fe369e969550cde8e867afc3fe370b260140cab4a23d467074295b42163d553
ENV DEX_TOOLCHAIN_ID=node-24-bookworm-slim-2fe369e969550cde8e867afc3fe370b260140cab4a23d467074295b42163d553

# Native HTTP probes avoid starting Node for every Docker healthcheck.
RUN apt-get update \
    && apt-get install -y --no-install-recommends curl \
    && rm -rf /var/lib/apt/lists/*

# Compose mounts the local projects. Only Linux dependencies live in volumes.
RUN mkdir -p /app/client/node_modules /app/frontend/node_modules /prepared /home/node/.npm \
    && chown -R node:node /app /prepared /home/node/.npm
USER node
WORKDIR /app/frontend

EXPOSE 5180
CMD ["sh", "scripts/dev-start.sh"]
