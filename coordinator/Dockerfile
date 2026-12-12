# ---------------------------------------------------------------------------
# Rust mesh coordinator  --  multi-stage production build
# ---------------------------------------------------------------------------

# Base images are pinned by digest. To update: `docker buildx imagetools
# inspect <image:tag>` and copy the new digest here. The CI workflow
# (.github/workflows/ci.yml) uses the same Rust version.

# ---- build stage ---------------------------------------------------------
# smoltcp (the gateway's TCP/IP stack) needs Rust 1.91 or newer
FROM rust:1.94-alpine@sha256:77237dd363a0b127bb5ef532c2d64c0deb380b738e43a9c4bdac73398d6d0a08 AS build

RUN apk add --no-cache musl-dev pkgconfig openssl-dev openssl-libs-static

WORKDIR /build

# Copy manifests first for layer caching
COPY Cargo.toml Cargo.lock ./
COPY crates/coord-core/Cargo.toml crates/coord-core/Cargo.toml
COPY crates/coord-noise/Cargo.toml crates/coord-noise/Cargo.toml
COPY crates/coord-proto/Cargo.toml crates/coord-proto/Cargo.toml
COPY crates/coord-netmap/Cargo.toml crates/coord-netmap/Cargo.toml
COPY crates/coord-acl/Cargo.toml crates/coord-acl/Cargo.toml
COPY crates/coord-store/Cargo.toml crates/coord-store/Cargo.toml
COPY crates/coord-api/Cargo.toml crates/coord-api/Cargo.toml
COPY crates/coord-derp/Cargo.toml crates/coord-derp/Cargo.toml
COPY crates/coord-gateway/Cargo.toml crates/coord-gateway/Cargo.toml
COPY crates/coord-federation/Cargo.toml crates/coord-federation/Cargo.toml
COPY crates/coord-server/Cargo.toml crates/coord-server/Cargo.toml

# Create stub lib.rs files so cargo can resolve the workspace
RUN for d in crates/*/; do mkdir -p "$d/src" && echo "" > "$d/src/lib.rs"; done && \
    mkdir -p crates/coord-server/src && echo "fn main() {}" > crates/coord-server/src/main.rs

# Pre-build dependencies (cached unless Cargo.toml/lock change)
RUN cargo build --release --locked --package coord-server 2>/dev/null || true

# Copy real source and migrations
COPY crates/ crates/
COPY migrations/ migrations/
COPY migrations_sqlite/ migrations_sqlite/

# Build the real binary
# Touch real sources so cargo does not reuse the stub-lib artifacts above
# (COPY preserves older mtimes, which cargo would treat as up to date).
RUN find crates -name "*.rs" -exec touch {} + && \
    cargo build --release --locked --package coord-server

# ---- runtime stage -------------------------------------------------------
FROM alpine:3.24@sha256:f59abe656b692d901e184be3445e084786602108599d2a51d229c0f5a48c71bf

RUN apk add --no-cache tini ca-certificates \
    && mkdir -p /var/lib/coordinator \
    && addgroup -S coord && adduser -S -G coord -H coord \
    && chown coord:coord /var/lib/coordinator

# The bin target is named "coordinator" (crates/coord-server/Cargo.toml [[bin]])
COPY --from=build /build/target/release/coordinator /usr/local/bin/coord-server

EXPOSE 9443

USER coord

ENTRYPOINT ["/sbin/tini", "--"]
CMD ["coord-server"]
