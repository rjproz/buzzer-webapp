# syntax=docker/dockerfile:1
# Build target: linux/amd64. The image is built entirely from the Rust port;
# no Node.js runtime is shipped.

FROM rust:1-bookworm AS builder
WORKDIR /app
COPY Cargo.toml Cargo.lock ./
COPY src ./src
RUN --mount=type=cache,target=/app/target,sharing=locked \
    --mount=type=cache,target=/usr/local/cargo/registry,sharing=locked \
    cargo build --release --locked \
    && cp target/release/buzzer-app /app/buzzer-app

FROM debian:bookworm-slim AS runner
WORKDIR /app
RUN apt-get update \
  && apt-get install -y --no-install-recommends ca-certificates curl \
  && rm -rf /var/lib/apt/lists/* \
  && useradd --system --uid 1000 --create-home --shell /usr/sbin/nologin app

COPY --from=builder /app/buzzer-app /usr/local/bin/buzzer-app
COPY app/public ./public

USER app

ENV HOST=0.0.0.0
ENV PORT=6101
ENV PUBLIC_DIR=/app/public
EXPOSE 6101

HEALTHCHECK --interval=30s --timeout=3s --start-period=5s --retries=3 \
  CMD curl -fsS "http://127.0.0.1:${PORT:-6101}/healthz" >/dev/null || exit 1

CMD ["buzzer-app"]
