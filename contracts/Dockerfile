ARG DPM_VERSION=1.1.0
ARG SDK_VERSION=3.7.1

FROM node:24-bookworm-slim@sha256:2fe369e969550cde8e867afc3fe370b260140cab4a23d467074295b42163d553 AS node

FROM ubuntu:24.04 AS dpm
RUN apt-get update && apt-get install -y --no-install-recommends curl ca-certificates \
    && rm -rf /var/lib/apt/lists/*
ARG TARGETARCH
ARG DPM_VERSION
RUN case "$TARGETARCH" in \
      amd64) checksum=bbabaab22c1573e6bf5d88c2945b04e018673b826cd4bdd698b0d8b0115ba5fd ;; \
      arm64) checksum=3da1ab2f722e4bcedac405ced53ab803b3afd14e36f7bfa32e46fa5fb278b141 ;; \
      *) printf 'Unsupported DPM architecture: %s\n' "$TARGETARCH" >&2; exit 1 ;; \
    esac \
    && curl -fsSL "https://github.com/digital-asset/dpm/releases/download/${DPM_VERSION}/dpm-${DPM_VERSION}-linux-${TARGETARCH}.tar.gz" -o /tmp/dpm.tar.gz \
    && printf '%s  /tmp/dpm.tar.gz\n' "$checksum" | sha256sum -c - \
    && tar -xzf /tmp/dpm.tar.gz -C /usr/local/bin dpm \
    && rm /tmp/dpm.tar.gz

# Startup only compiles native Daml packages. Install the exact compiler bundled
# with SDK 3.7.1 through DPM's supported component configuration, without a JVM or
# the sandbox, script runner, code generators and standalone upgrade checker.
FROM dpm AS runtime
RUN apt-get update && apt-get install -y --no-install-recommends unzip util-linux libstdc++6 libgcc-s1 \
    && rm -rf /var/lib/apt/lists/*
ARG DAMLC_VERSION=3.7.0
ARG SDK_VERSION
RUN mkdir /tmp/compiler-tools \
    && printf 'name: compiler-tools\nversion: 0.0.0\nsource: .\ncomponents:\n  - damlc:%s\n' "$DAMLC_VERSION" > /tmp/compiler-tools/daml.yaml \
    && cd /tmp/compiler-tools && dpm install package \
    && rm -rf /tmp/compiler-tools /root/.dpm/cache/oci-layout
ENV DEX_DAML_COMPILER_VERSION="${DAMLC_VERSION}"
ENV DEX_DAML_SDK_VERSION="${SDK_VERSION}"
ENV DEX_DAML_TOOLCHAIN_VERSION="sdk-${SDK_VERSION}/dpm-${DPM_VERSION}/damlc-${DAMLC_VERSION}"
COPY --from=node /usr/local/bin/node /usr/local/bin/node
WORKDIR /workspace

# Keep the full SDK for the `contract-builder make test-contracts` command and
# release tools, including the JVM script runner and participant upgrade checks.
FROM eclipse-temurin:21-jdk-jammy AS full
RUN apt-get update && apt-get install -y --no-install-recommends ca-certificates unzip libgmp10 make util-linux \
    && rm -rf /var/lib/apt/lists/*
ARG DPM_VERSION
ARG SDK_VERSION
COPY --from=dpm /usr/local/bin/dpm /usr/local/bin/dpm
# Keep expanded SDK components and its index/manifests. OCI download blobs are a
# second copy of those tools and are unnecessary for offline builds and tests.
# Remove them in the install layer so they are never exported into the image.
RUN dpm install "$SDK_VERSION" \
    && rm -rf /root/.dpm/cache/oci-layout
ENV DEX_DAML_TOOLCHAIN_VERSION="sdk-${SDK_VERSION}/dpm-${DPM_VERSION}"
COPY --from=node /usr/local/bin/node /usr/local/bin/node
WORKDIR /workspace
