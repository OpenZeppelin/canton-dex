FROM node:26.13.1-bookworm-slim@sha256:5df79989ed685e09f0a98019db4cebfb22fb9df1a53c0161664a011f7ff6b0f1 AS base

FROM base AS build
RUN apt-get update && apt-get install -y --no-install-recommends ca-certificates curl git libgmp10 unzip \
    && rm -rf /var/lib/apt/lists/*
WORKDIR /app
COPY contracts/daml.yaml contracts/daml.yaml
RUN sdk=$(awk '/^sdk-version:/ {print $2}' contracts/daml.yaml) \
    && curl -fsSL https://get.digitalasset.com/install/install.sh -o /tmp/install-dpm.sh \
    && TERM=xterm sh /tmp/install-dpm.sh "${sdk:?sdk-version missing}" \
    && rm /tmp/install-dpm.sh
ENV PATH="/root/.dpm/bin:${PATH}"
COPY contracts contracts
COPY scripts/build-contracts.sh scripts/generate-package-ids.js scripts/
RUN ./scripts/build-contracts.sh

FROM build AS demo-build
WORKDIR /app/demo
COPY demo/daml.yaml ./
COPY demo/daml daml
RUN dpm build && dpm damlc inspect-dar .daml/dist/*.dar --json > .daml/dist/manifest.json

FROM base AS demo-js
WORKDIR /app
COPY package.json package-lock.json tsconfig.base.json ./
COPY shared shared
COPY client/package.json client/
COPY frontend/package.json frontend/
COPY backend/package.json backend/tsconfig.json backend/
RUN npm ci --no-audit --no-fund
COPY backend/src backend/src
COPY demo/*.ts demo/tsconfig.json demo/
# The demo compiles together with the backend modules it imports, into dist/demo and dist/backend.
RUN npm run build -w shared && npx tsc -p demo/tsconfig.json && npm prune --omit=dev --no-audit --no-fund

FROM eclipse-temurin:21-jre-jammy@sha256:a8bff88f760e87e0c8844f8461f807c203fd5e8f78c951c843024647e965eaf5 AS jre

FROM base AS demo
WORKDIR /app
COPY --from=demo-js /app/package.json ./
COPY --from=demo-js /app/node_modules node_modules
COPY --from=demo-js /app/shared shared
COPY --from=demo-js /app/dist ./
COPY --from=jre /opt/java/openjdk /opt/java/openjdk
ENV PATH="/opt/java/openjdk/bin:${PATH}"
COPY --from=build /root/.dpm/cache/components/daml-script/*/daml-script-binary_distribute.jar /opt/daml/script-runner.jar
COPY --from=build /root/.dpm/cache/components/daml-script/*/LICENSE /opt/daml/LICENSE
COPY --from=build /app/build/dars/*.json build/dars/
COPY --from=build /app/build/demo-dars/*.json build/demo-dars/
COPY --from=demo-build /app/demo/.daml/dist demo/.daml/dist
WORKDIR /app/demo
CMD ["node", "/app/demo/main.js"]

FROM base AS contracts
COPY --from=build /app/build/dars /app/build/dars
COPY --from=build /app/build/demo-dars /app/build/demo-dars
COPY --from=build /app/dist/backend /app/dist/backend
CMD ["sh", "-ec", "cp /app/build/dars/* /dars/ && cp /app/build/demo-dars/* /demo-dars/"]
