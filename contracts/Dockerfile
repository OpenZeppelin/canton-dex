# Daml SDK tools for building and testing the contracts. DPM needs a JDK; no application
# code runs in this image.
FROM eclipse-temurin:21-jdk-jammy
RUN apt-get update && apt-get install -y --no-install-recommends curl ca-certificates unzip libgmp10 make util-linux \
    && rm -rf /var/lib/apt/lists/*
ARG DPM_VERSION=3.5.7
# Keep expanded SDK components and its index/manifests. OCI download blobs are a
# second copy of those tools and are unnecessary for offline builds and tests.
# Remove them in the install layer so they are never exported into the image.
RUN curl -fsSL https://get.digitalasset.com/install/install.sh -o /tmp/install-dpm.sh \
    && TERM=xterm sh /tmp/install-dpm.sh "$DPM_VERSION" \
    && rm -rf /root/.dpm/cache/oci-layout \
    && rm /tmp/install-dpm.sh
ENV PATH="/root/.dpm/bin:${PATH}"
ENV DEX_DAML_TOOLCHAIN_VERSION="${DPM_VERSION}"
WORKDIR /workspace
