# AGENTS.md

## What this is

- Single-process Rust app (`axum` + `tokio-tungstenite`): HTTP + WebSockets on one port, no database, no bundler. The frontend (`app/public/`) is dependency-free vanilla JS/CSS and is shipped unchanged. The production image is built entirely from the Rust crate at the repo root; there is no Node.js runtime in the image.
- Rust runtime code is in `src/` (`main.rs` = HTTP/static/WS, `rooms.rs` = rooms + clock math). `app/src/*.js` is the legacy Node reference, kept for parity checks only. `app/public/` is the frontend served by the Rust server. Root scripts build/deploy it. See `RUST_PORT.md`.
- Room state is in memory. A server restart loses all sessions. It is deliberately single-instance; do not add multi-replica guidance without sticky sessions + shared state.

## Commands

```bash
cargo build --release
PUBLIC_DIR="$PWD/app/public" HOST=0.0.0.0 PORT=6101 ./target/release/buzzer-app

# Legacy Node reference (not shipped):
cd app && npm install && npm start   # 0.0.0.0:6101
npm test                             # node --test against the Node reference
```

```bash
# from repo root
./build.sh                # linux/amd64 image -> build/{tar.gz,run.sh,documentation.md,IMAGE_TAG}
./build/run.sh            # POSIX sh; loads image, removes old container, runs detached
```

- `build.sh` needs Docker; it uses buildx when available and falls back to `docker build` + `save`. `run.sh` is copied from `scripts/run.sh` and must stay POSIX `/bin/sh`.
- To test without touching a running `buzzer-app` container:
  ```bash
  CONTAINER=buzzer-app-test HOST_PORT=6102 ./build/run.sh
  ```
- Subpath hosting is provided by the reverse proxy with
  `proxy_set_header X-Forwarded-Prefix /buzzerapp;`. `run.sh` takes no mount-path arguments.
- Health check: `curl http://127.0.0.1:6101/healthz`.

## Architecture

- `src/main.rs` — HTTP/static serving, dynamic `index.html` rendering, cookies, WebSocket protocol, CSP nonce, health, graceful shutdown. It reads `app/public/index.html` at startup, so restart after editing the template. Env: `HOST`, `PORT`, `PUBLIC_DIR`, `ALLOWED_ORIGINS`, `ALLOW_ANY_ORIGIN`, `WS_PATH`.
- `src/rooms.rs` — `Room`/`RoomStore`, cookie identity, presence, rounds, ranking, cleanup, NTP-style clock offset (`time.js` merged here). No persistence.
- Legacy reference: `app/src/server.js`, `app/src/rooms.js`, `app/src/time.js`.
- `app/public/app.js` — vanilla client: reconnect, clock-sync gating, buzz capture, combined players/rank list, wake lock, dialogs.
- `app/public/index.html` — **template**, not a static page. The server replaces `__SITE_URL__`, `__SITE_URL_JSON__`, `__BASE_HREF__`, `__BASE_LOCKED__`, `__CSP_NONCE__`, `__ROBOTS_CONTENT__` per request. Do not hardcode/remove these placeholders or bypass the server for HTML.
- WebSocket origin check defaults to same-origin, comparing `Origin` to `Host`/`X-Forwarded-Host`. Tests send no `Origin`. Use `ALLOWED_ORIGINS`/`ALLOW_ANY_ORIGIN` only for trusted deployments.
- `app/test/e2e.test.js` uses a real HTTP cookie + WebSocket client. `TestClient` auto-answers timesync; pass `{ syncClock: false }` to test the unsynced path.
- `documentation.md` is the operator guide and is copied into `build/` by `build.sh`. Do not hand-edit `build/run.sh` or `build/documentation.md`; edit the root sources and rebuild.

## Invariants — do not “fix” these

- **Ranking is strictly local click time**: `clickAt + clockOffset`. Server arrival time is never used to reorder buzzes. Do not reintroduce latency clamps or fall back to arrival time. This is intentional, even though a modified client can lie.
- **Identity is cookie + room**: `buzzer_uid` (HttpOnly) identifies host and player. One player seat per cookie per room. The typed name is display-only; rejoining with a new name renames that seat. Do not key players by name or reintroduce host/player tokens.
- **Host code is exactly 6 digits**, chosen by the host; players join with it. Codes are numeric and leading zeroes are valid.
- **Round semantics**: `newRound()` clears buzzes, increments `roundId`, and **locks**. `unlock()` only unlocks; `lock()` only locks. There is no “Clear standings” action. Do not add auto-lock after the first buzz.
- **`roundId` is an invisible fence**: it rejects stale buzzes and resets the client; it is not displayed. Do not remove it or add a round counter to the UI.
- **Cleanup is host-absence only**: host absent > `HOST_GRACE_MS` (30 min) deletes the room even if players are connected. Player seats expire after `PLAYER_GRACE_MS` (5 min). There is no all-empty room TTL.
- **Host/URI independence**: domain comes from `Host` / `X-Forwarded-Host`; mount path comes from `X-Forwarded-Prefix` set by the reverse proxy (or the request path when no proxy prefix is present). Do not add mount-path arguments or environment options, hardcode a domain, or reintroduce `PUBLIC_URL`.
- **Port 6101** is the default in server, Dockerfile, runner, docs, and examples. Change all of them together.
- **CSP**: `script-src 'self'` plus a per-request nonce; `base-uri 'self'`. Keep the inline JSON-LD and base-normalizer nonce in sync with the header.
- **UI shape**: room bar is at the bottom; session code appears in the top nav; RTT/ping is not displayed; combined “Players & buzz order” list puts buzzed players first in server rank order, then waiting players. Buzzed vs waiting rows use distinct styling. Screen wake lock is requested only while in a session and visible.

## Script gotchas

- `scripts/run.sh` is POSIX `sh`: no `pipefail`, `[[ ]]`, arrays, or bash-only syntax.
- `build.sh` strips CRLF (`tr -d '\r'`) when copying the runner/docs; keep sources LF.
- Do not edit generated `build/` artifacts. `.gitignore` excludes image archives and `app/node_modules/`.

## Verification expectations

- Run `npm test` for logic/protocol changes. There is no lint, typecheck, or CI step. There is no browser test suite, so UI changes need manual/HTML inspection plus `node --check public/app.js`.
- For build/deploy changes, run `./build.sh`, verify `build/run.sh` with `sh -n` and Ubuntu dash if possible, and exercise a separate test container/port.
- Preserve the deliberate ~900 ms late-packet test in `test/e2e.test.js`; it proves a late-arriving earlier click still wins.
