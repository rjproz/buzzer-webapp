# Buzzer

A dark, responsive, real-time quiz buzzer built with Node.js and raw WebSockets.

Multiple rooms run independently on the same server. A host chooses a 6-digit room code,
players join with that code, and everyone can see who is connected, reconnecting, or gone.
Buzz order is ranked by the moment each player actually tapped — normalised to the server
clock and shown in each player's local timezone.

For deployment, subpath proxy setup, troubleshooting, and the full guide, see
[documentation.md](documentation.md).

## Features

- **Cookie identity** — the server issues one anonymous `HttpOnly` cookie per browser the
  first time the app is loaded. No accounts, no tokens, no client-side identity code.
- **Host-chosen 6-digit room codes** — the host enters the code; players use the same code.
  The same cookie is recognised as the host when it reconnects.
- **Player rejoin** — a player is identified by `cookie + room code` only.
  One browser gets one player seat per room. The typed name is a display name: leaving,
  changing the name, and rejoining the same room renames the same seat instead of creating
  a second player.
- **Presence for everyone** — host and players see a combined **Players & buzz order**
  list with `online` / `reconnecting` states. A player drop is visible to the host and
  other players; a host drop is visible in the card header and room bar.
- **Fair click times** — ranking uses each device's own click instant, normalised to a
  common clock. Network arrival time never changes the order, so a slow first click still
  beats a fast later click. The host and players see each buzz's local click time and how
  far it was after the first buzz.
- **Host controls** — lock/unlock buzzers, start a new round (which clears and locks),
  kick players, and end the room. Locking is a hard cutoff.
- **Auto-reconnect** — exponential backoff with jitter, heartbeat detection, immediate retry
  on network/tab recovery, and a full state snapshot on resume.
- **Dark, mobile-first UI** — large circular buzz button, safe-area support, reduced-motion
  support, and a desktop layout with host controls + combined buzz order/presence.
- **Screen wake lock** — while in a host or player session, the browser is asked to keep the
  screen awake as long as the page is visible. Unsupported browsers degrade silently.
- **Host/URI independent** — no hardcoded host, port, or domain. The WebSocket URL is derived
  from the current page, so root hosting, subpaths, LAN IPs, HTTPS, and tunnels all work.

## Requirements

- Node.js 20+ (22 LTS recommended)
- Docker (only for the deployment image)

## Run locally

```bash
cd app
npm install
npm start
# open http://localhost:6101
```

The server binds `0.0.0.0:6101` by default so other devices on the LAN can connect.

## How a session works

1. The host opens the app, enters a 6-digit code (for example `482913`), and clicks
   **Create / resume room**. The server creates the room and remembers this browser's cookie
   as its host. If the same cookie enters the same code again, it resumes as host.
2. The host shares the invite link (or just the code). The link is built from the current URL,
   so it works on localhost, a LAN IP, a domain, or behind a tunnel.
3. Players enter the code and a name. The server binds that browser's cookie to one seat in
   that room. Returning to the same room with the same browser always resumes that seat; a
   new name just renames it. A different browser gets a different seat. A second tab using
   the same cookie supersedes the previous connection, so only one player connection is
   active from that browser/room.
4. The host presses **Unlock buzzers** to start a round. Buzzes are ranked by the local
   click instant each device captured; network arrival order is ignored. Each accepted buzz
   gets a rank, the time since the first buzz, and its local click time.
5. **New round** clears the standings and locks the buzzers. Press **Unlock buzzers** when
   you are ready to accept answers. **Lock buzzers** freezes the current round without
   clearing it. Locking is a hard cutoff.
6. If a player disconnects, their row shows `reconnecting`; their seat is kept for 5 minutes.
   If the host disconnects, the room is removed 30 minutes later even if players remain
   connected. If the host returns before then, the timer resets.

### Host identity and cookies

Identity is a single `buzzer_uid` cookie:

- `HttpOnly` — page JavaScript cannot read or alter it.
- `SameSite=Lax`, `Path=/`, one-year expiry.
- Marked `Secure` automatically when the request arrived over HTTPS
  (`X-Forwarded-Proto: https` or a TLS socket).

Because the cookie is scoped to the origin, rejoin works when the app is accessed through the
same scheme/host/port (or the same reverse-proxy hostname). Opening the app on a different
hostname is a different identity to the browser — that is standard cookie behaviour. If a host
clears cookies or switches browsers, they can still create/resume a room only if the cookie
is the one recorded as host; otherwise the code is considered taken. This is intentional:
the host identity is the cookie, not a shareable token.

The WebSocket upgrade reads the same cookie automatically. The fallback for non-browser
clients is an ephemeral guest identity; store cookies in such clients to preserve rejoin.

For players, the same cookie in the same room always maps to one seat. Changing the display
name when rejoining renames that seat instead of creating a new player. A second tab using
the same cookie/room supersedes the previous connection, so only one player connection is
active from that browser in that room.

## How click times are ranked

Wall-clock strings from different devices are not comparable: timezones and device clock
skew differ. Buzzer does not compare local strings. It does this instead:

1. On connect, and periodically, the server runs an NTP-style exchange:
   `t1` (server send), `t2`/`t3` (client receive/send), `t4` (server receive).
   It derives `rtt` and `offset = serverClock - clientClock`.
2. On tap, the client sends the raw `Date.now()` captured at `pointerdown`, plus its IANA
   timezone name.
3. The server applies the measured offset: `clickServer = clickAt + offset`.
4. Ranking uses `clickServer` only. The packet's arrival time is **never** used to reorder
   buzzes. Exact ties are broken deterministically by player id, not by arrival.
5. Standings update when a late packet arrives: a late first click moves to the top.
6. The host and player UIs display each buzz's click instant in that player's timezone
   (`14:32:05.221 · Asia/Kolkata`) and its offset from the first buzz (`first`, `+0.234s`).

### What this means

- A player who clicked first wins even if their packet arrives last, provided the room is
  still unlocked and the buzz belongs to the current round.
- **Host lock is a hard cutoff.** If the host locks before a packet arrives, that buzz is
  rejected even if its local click happened first. The same applies when a new round starts.
- **No auto-lock after the first buzz.** Locking on the first arriving buzz would defeat
  late-packet fairness. New round locking is a separate, explicit host action.
- **Clock sync is required.** The buzz button stays disabled until the current connection
  has a fresh clock sample. If the sample is missing, the server rejects the buzz instead
  of silently falling back to arrival time.
- **This is intentionally not secure/server-authoritative.** A manipulated client can claim
  an earlier click. The trade-off was chosen so network jitter cannot decide the winner.
  The server still enforces the room, round, lock, one-buzz-per-player, and rate limits.

## SEO and sharing

The server renders `index.html` with request-aware SEO tags:

- Title and description.
- Keywords, author, creator, publisher, and copyright.
- Open Graph and Twitter card metadata.
- 1200×630 `og-image.png` social preview.
- `WebApplication` JSON-LD with a per-request CSP nonce.
- Canonical, `og:url`, and image URLs derived from the actual request host and base path.
- `X-Forwarded-Prefix` from the reverse proxy determines the subpath.
- `robots.txt` and `sitemap.xml` generated per request.
- Invite URLs with `?code=` are marked `noindex, nofollow` and disallowed in `robots.txt`.
- SVG/PNG favicons, Apple touch icon, web manifest, and Windows browser config.

If the proxy strips the subpath, send `X-Forwarded-Prefix: /buzzerapp` from
nginx. The domain is always derived from the request.

## Configuration

| Variable | Default | Meaning |
| --- | --- | --- |
| `PORT` | `6101` | HTTP + WebSocket port inside the container/process |
| `HOST` | `0.0.0.0` | Bind address |
| `WS_PATH` | *(any path)* | Optional WebSocket path restriction |
| `ALLOWED_ORIGINS` | *(same-origin)* | Optional comma-separated origin allow-list |
| `ALLOW_ANY_ORIGIN` | *(off)* | Set to `1` to disable the same-origin WebSocket check |

`build/run.sh` also accepts:

| Variable | Default | Meaning |
| --- | --- | --- |
| `HOST_PORT` | `6101` | Port published on the Docker host |
| `CONTAINER_PORT` | `6101` | Port inside the container |
| `CONTAINER` | `buzzer-app` | Container name |
| `IMAGE` | `buzzer-app:latest` | Image tag to run |

## Build for amd64 Linux

From the repository root:

```bash
./build.sh
```

This requires Docker with buildx (Docker Desktop includes it). It builds the image with
`--platform linux/amd64`, writes a loadable archive, and copies the runner and docs:

```
build/
├── buzzer-app-linux-amd64.tar.gz
├── run.sh
├── documentation.md
└── IMAGE_TAG
```

Copy the whole `build/` folder to the amd64 Linux host, then:

```bash
cd build
./run.sh
```

For a subpath such as `https://example.com/buzzerapp`, configure nginx with
`proxy_set_header X-Forwarded-Prefix /buzzerapp;` and run `./run.sh` normally.
The domain is detected from each request.

`run.sh`:

1. changes into its own directory, so it works from anywhere;
2. `docker load`s the bundled image;
3. removes an existing `buzzer-app` container if present;
4. starts a new detached container and returns immediately.

```bash
HOST_PORT=8080 ./run.sh                 # publish on 8080 instead
./run.sh                                # default: http://<host>:6101
```

`run.sh` is POSIX `/bin/sh` compatible, so all of these work on Ubuntu:

```bash
./run.sh
bash run.sh
sh run.sh
```

See `documentation.md` for the full deployment and usage guide.

The image contains no hostname, port, or public URL. Any hostname, LAN IP, reverse proxy,
or tunnel that reaches the published port will work.

## Reverse proxy / HTTPS

The app uses the same origin for HTTP and WebSocket and automatically uses `wss://` when the
page is loaded over HTTPS. A typical nginx block:

```nginx
server {
    listen 443 ssl;
    server_name buzzer.example.com;

    location / {
        proxy_pass http://127.0.0.1:6101;
        proxy_http_version 1.1;
        proxy_set_header Upgrade $http_upgrade;
        proxy_set_header Connection "upgrade";
        proxy_set_header Host $host;
        proxy_set_header X-Forwarded-Proto $scheme;
        proxy_set_header X-Forwarded-Host $host;
        proxy_read_timeout 3600s;
    }
}
```

Caddy:

```
buzzer.example.com {
    reverse_proxy 127.0.0.1:6101
}
```

Subpath hosting also works. Run the container normally with `./run.sh`, and configure nginx
to proxy `/buzzerapp/` to the app root while forwarding the external prefix:

```nginx
location = /buzzerapp/ws {
    proxy_pass http://127.0.0.1:6101/ws;
    proxy_http_version 1.1;
    proxy_set_header Upgrade $http_upgrade;
    proxy_set_header Connection "upgrade";
    proxy_set_header Host $host;
    proxy_set_header X-Forwarded-Proto $scheme;
    proxy_set_header X-Forwarded-Host $host;
    proxy_read_timeout 3600s;
}

location = /buzzerapp {
    proxy_pass http://127.0.0.1:6101/;
    proxy_set_header Host $host;
    proxy_set_header X-Forwarded-Proto $scheme;
    proxy_set_header X-Forwarded-Host $host;
    proxy_set_header X-Forwarded-Prefix /buzzerapp;
}

location ^~ /buzzerapp/ {
    proxy_pass http://127.0.0.1:6101/;
    proxy_set_header Host $host;
    proxy_set_header X-Forwarded-Proto $scheme;
    proxy_set_header X-Forwarded-Host $host;
    proxy_set_header X-Forwarded-Prefix /buzzerapp;
}
```

The server accepts the WebSocket upgrade on any path and also resolves static files with a
leading-prefix fallback, so a proxy that forwards `/buzzerapp/...` without rewriting still works.
Invite links are generated from the browser's current URL, so they automatically include the
subpath or tunnel hostname.

For canonical, Open Graph, and sitemap URLs, the server derives the domain from
`Host`, `X-Forwarded-Host`, and `X-Forwarded-Proto`, and the mount path from
`X-Forwarded-Prefix` (or from the request path when the header is absent).

By default the server rejects WebSocket handshakes whose `Origin` does not match the request
`Host` (or `X-Forwarded-Host`). This prevents cross-site WebSocket hijacking while still
working with any hostname, port, or tunnel. If your proxy rewrites both headers, either set
`X-Forwarded-Host`, list allowed origins in `ALLOWED_ORIGINS`, or set `ALLOW_ANY_ORIGIN=1`
for a trusted network.

## Tests

```bash
cd app
npm test
```

The suite covers:

- cookie-based host/player identity and rejoin, including one seat per browser and rename;
- host-chosen 6-digit codes, code takeover, invalid codes;
- presence (`hostConnected`, player `connected`) after disconnects;
- lock/unlock, new-round clearing + locking, round fencing, strict local-click ranking,
  late-arriving earlier clicks;
- missing clock sync rejection and deterministic tie-breaking;
- player grace and host-absence room expiry (players do not extend the host timer);
- room isolation, subpath hosting, cookie behaviour and cross-origin rejection;
- SEO tags, CSP nonce, canonical URLs, `robots.txt`, `sitemap.xml`, and social/icon assets;
- an end-to-end WebSocket flow with real cookies, reconnects and late packets.

## Project layout

```
app/
├── src/
│   ├── server.js      HTTP, static files, cookies, WebSocket protocol
│   ├── rooms.js       rooms, players, presence, rounds, ranking
│   └── time.js        NTP-style offset estimation and click correction
├── public/
│   ├── index.html          SEO/OG/meta template with dynamic placeholders
│   ├── styles.css
│   ├── app.js              client, reconnects, clock sync, UI
│   ├── favicon.svg
│   ├── favicon-32.png
│   ├── apple-touch-icon.png
│   ├── icon-150.png / icon-192.png / icon-512.png
│   ├── og-image.svg / og-image.png
│   ├── manifest.webmanifest
│   └── browserconfig.xml
├── test/
├── Dockerfile
└── package.json
build.sh               builds build/ for linux/amd64
scripts/run.sh         source for build/run.sh
documentation.md       deployment and usage guide copied into build/
build/                 generated deployment folder (image, run.sh, docs)
```

## Limitations

- State is **in memory**: a server/container restart loses active rooms. Browser reconnects
  handle network drops, not server restarts.
- The design is single-instance. Running multiple replicas would require sticky sessions and
  shared room state.
- The identity cookie is origin-scoped; switching hostnames is a new browser identity.
- Room codes are six digits (1,000,000 combinations). A host-chosen code is convenient, not a
  secret; the cookie check prevents another browser from taking it over.
- Players who reconnect after the 5-minute grace period get a new seat. If the host is gone
  for more than 30 minutes, the room expires even if players are still connected. Player
  connections do not extend that timer.
- **Client click times are trusted.** The ranking is deliberately not server-authoritative:
  a modified client can claim an earlier click. This is the cost of removing network jitter
  from the result.
- If the host locks before a slow packet arrives, that buzz is rejected. Lock is a hard
  cutoff; there is no post-lock grace window.
