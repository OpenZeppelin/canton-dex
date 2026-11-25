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
COPY scripts/build-contracts.sh scripts/build-contracts.sh
RUN ./scripts/build-contracts.sh

FROM base
COPY --from=build /app/build/dars /app/build/dars
CMD ["sh", "-ec", "cp /app/build/dars/* /dars/"]
