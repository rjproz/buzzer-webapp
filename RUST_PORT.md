# Rust port

Buzzer is now a single Rust binary (`axum` + `tokio-tungstenite`). The Docker
image builds only the Rust crate at the repo root; no Node.js runtime is
shipped. The frontend in `app/public/` is served unchanged.

## Layout

- `Cargo.toml` / `Cargo.lock` / `src/main.rs` — HTTP server (static files,
  dynamic `index.html` rendering, cookies, robots/sitemap, health, CSP nonce)
  and the WebSocket server (rooms, clock sync, buzz ranking, heartbeat, sweeper).
- `src/rooms.rs` — room store, cookie identity, presence, rounds, ranking and
  the clock-sample math from `app/src/time.js`.
- `app/Dockerfile` — multi-stage `rust:1-bookworm` -> `debian:bookworm-slim`,
  same port `6101`, healthcheck via `/healthz`.
- `app/src/*.js` — legacy Node reference, not shipped or run.

## Parity verification

- The Node e2e suite (7 tests: subpath redirects/assets, SEO tags/canonical/
  robots/sitemap, `X-Forwarded-Prefix`, origin rejection on WS handshake, cookie
  seat identity, clock-sync gating, buzz ranking/presence/isolation) passes
  unchanged against the Rust binary (test harness only replaced `createApp`
  with a process launcher).
- The Node unit suite (25 tests) still passes against the Node reference.
- HTTP parity: `/`, `/?code=...`, `/buzzerapp/`, `X-Forwarded-Prefix` (+host +
  proto), `/index.html`, `/robots.txt`, `/sitemap.xml` are byte-identical after
  normalizing the per-request nonce and port; headers/status match for the rest.

## Environment

`HOST` (0.0.0.0), `PORT` (6101), `PUBLIC_DIR` (default `public`, image sets
`/app/public`), `ALLOWED_ORIGINS`, `ALLOW_ANY_ORIGIN`, `WS_PATH`.
