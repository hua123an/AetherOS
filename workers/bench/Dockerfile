FROM rust:bullseye@sha256:4730e387a220a08a365c77da3096544dde214f9d796c16284d4be45438cad4a9
RUN printf '%s\n' \
      'deb https://archive.debian.org/debian bullseye main' \
      'deb https://archive.debian.org/debian-security bullseye-security main' > /etc/apt/sources.list \
    && apt-get -o Acquire::Check-Valid-Until=false update -qq \
    && apt-get install -y -qq --no-install-recommends clang cmake pkg-config libssl-dev protobuf-compiler \
    && rm -rf /var/lib/apt/lists/*
# Override the repository's macOS-specific .cargo/config.toml environment.
ENV CC=clang CXX=clang++ SDKROOT="" DEVELOPER_DIR=""
