# Daml SDK tools for building and testing the contracts. DPM needs a JDK; no application
# code runs in this image.
FROM node:24-bookworm-slim@sha256:2fe369e969550cde8e867afc3fe370b260140cab4a23d467074295b42163d553 AS node
FROM eclipse-temurin:21-jdk-jammy
RUN apt-get update && apt-get install -y --no-install-recommends curl ca-certificates unzip libgmp10 make \
    && rm -rf /var/lib/apt/lists/*
ARG DPM_VERSION=3.5.7
RUN curl -fsSL https://get.digitalasset.com/install/install.sh -o /tmp/install-dpm.sh \
    && TERM=xterm sh /tmp/install-dpm.sh "$DPM_VERSION" \
    && rm /tmp/install-dpm.sh
ENV PATH="/root/.dpm/bin:${PATH}"
COPY --from=node /usr/local/bin/node /usr/local/bin/node
WORKDIR /workspace
