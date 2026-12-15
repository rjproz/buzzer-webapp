# Buzzer — Deployment and Usage Guide

Buzzer is a real-time multiplayer quiz buzzer. A host chooses a 6-digit room code,
players join from their phones, and the order is ranked by each device's local click
instant. Clock sync makes the devices comparable; network arrival time does not decide
the winner.

This guide covers deploying the prebuilt `linux/amd64` image and operating a room.

## Requirements

- Docker on the target host
- Port `6101` available, or a different published port
- A modern browser with WebSocket support
- Cookies enabled for host/player identity

## What is in `build/`

After running `./build.sh`:

```text
build/
├── buzzer-app-linux-amd64.tar.gz   Docker image archive
├── run.sh                          Load + run helper
├── documentation.md                This guide
└── IMAGE_TAG                       Build tag
```

## Quick start

Copy the `build/` folder to the amd64 Linux host, then:

```bash
cd build
./run.sh
```

Open:

```text
http://<server-ip>:6101
```

The runner is POSIX `/bin/sh` compatible. All of these work on Ubuntu:

```bash
./run.sh
bash run.sh
sh run.sh
```

## Mounting under a subpath

The app accepts no mount-path argument. Subpath hosting is configured in the
reverse proxy, which sends:

```nginx
proxy_set_header X-Forwarded-Prefix /buzzerapp;
```

The server normalizes that prefix to `/buzzerapp/` and locks the injected
`<base>`, canonical, Open Graph, and sitemap URLs to it. If no
`X-Forwarded-Prefix` header is present, the path is derived from the request
path (root hosting or an unrewritten prefix).

The domain is always detected from each incoming request (`Host`,
`X-Forwarded-Host`, `X-Forwarded-Proto`), so the same container works on
`hybriona.com`, a LAN IP, a tunnel, or any other hostname mapped to it.

## Help and options

```bash
./run.sh --help
```

```text
Usage: run.sh

  -h, --help   Show this help

Environment:
  HOST_PORT       Host port to publish (default 6101)
  CONTAINER_PORT  Container port (default 6101)
  CONTAINER       Container name (default buzzer-app)
  IMAGE           Image tag (default buzzer-app:latest)
  ALLOWED_ORIGINS Optional comma-separated WebSocket origin allow-list
  ALLOW_ANY_ORIGIN Set to 1 to disable the same-origin WebSocket check
  WS_PATH         Optional WebSocket path restriction

The domain is detected from each request. The external mount path is supplied
by the reverse proxy with:

  proxy_set_header X-Forwarded-Prefix /buzzerapp;
```

Examples:

```bash
HOST_PORT=8080 ./run.sh
CONTAINER=buzzer-test HOST_PORT=6102 ./run.sh
```

## Runtime configuration

| Variable | Default | Meaning |
| --- | --- | --- |
| `PORT` | `6101` | HTTP + WebSocket port inside the container |
| `HOST` | `0.0.0.0` | Bind address |
| `WS_PATH` | *(any path)* | Optional WebSocket path restriction |
| `ALLOWED_ORIGINS` | *(same-origin)* | Optional comma-separated origin allow-list |
| `ALLOW_ANY_ORIGIN` | *(off)* | `1` disables the same-origin WebSocket check |

`run.sh` also accepts:

| Variable | Default | Meaning |
| --- | --- | --- |
| `HOST_PORT` | `6101` | Port published on the Docker host |
| `CONTAINER_PORT` | `6101` | Port inside the container |
| `CONTAINER` | `buzzer-app` | Container name |
| `IMAGE` | `buzzer-app:latest` | Image tag to run |

## Hosting a room

1. Open the app and choose a 6-digit room code.
2. Click **Create / resume room**.
3. Share the invite link or the code.
4. Players open the link, enter the code and their name.
5. Click **Unlock buzzers** when a question starts.
6. Click **Lock buzzers** to freeze the result.
7. Click **New round** to clear the standings and lock the buzzers for the next question.
8. Click **Unlock buzzers** again when ready.

### Button behavior

| Button | Effect |
| --- | --- |
| **New round** | Clears standings, resets the round fence, **locks** buzzers |
| **Unlock buzzers** | Opens the current round without clearing |
| **Lock buzzers** | Freezes the current round without clearing |
| **Copy invite link** | Copies a URL based on the current host and mount path |
| **Kick** | Removes a player |
| **End session** | Closes the room for everyone |

### Ranking

- The server sends the ordered ranking to every phone.
- Phones do not sort locally.
- A combined **Players & buzz order** list shows buzzed players first in server order,
  followed by players who have not buzzed yet.
- Each buzz carries the device's local click time, corrected with an NTP-style
  clock offset.
- Network arrival time is never used to reorder accepted buzzes.
- The first buzz shows `first`; later buzzes show `+0.234s` relative to it.
- Exact ties are deterministic by player id.
- Host lock is a hard cutoff.
- A buzz arriving after the host locks is rejected, even if its local click was earlier.

### Screen wake lock

While in a host or player session, the page asks the browser to keep the screen awake
when the tab is visible. The browser releases the lock when the tab is backgrounded and
the page re-requests it when you return. Unsupported browsers continue normally.

## Identity and reconnect

- The server sets a single anonymous `HttpOnly` cookie per browser.
- A player is identified by **cookie + room**.
- One browser gets one player seat per room.
- Changing the name and rejoining renames the same seat.
- A second tab with the same cookie/room supersedes the old connection.
- Refresh or network loss restores the seat from the server snapshot.
- A player who reconnects after 5 minutes offline gets a new seat.
- The host is also identified by cookie + room.
- If the host is absent for 30 minutes, the room expires even if players remain connected.
- The host returning before 30 minutes resets that timer.

## Reverse proxy examples

### Root domain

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

### Subpath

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

Run the container normally with `./run.sh`. `X-Forwarded-Prefix` gives the
server the external path so canonical/Open Graph/sitemap URLs are correct and
runtime assets use the same path.

### Caddy

```text
buzzer.example.com {
    handle_path /buzzerapp/* {
        reverse_proxy 127.0.0.1:6101
    }
}
```

Or mount at the root:

```text
buzzer.example.com {
    reverse_proxy 127.0.0.1:6101
}
```

## SEO behavior

The server renders `index.html` per request and injects:

- Title, description, keywords, author
- Open Graph and Twitter card tags
- `WebApplication` JSON-LD
- Canonical, `og:url`, `og:image`, and sitemap URLs based on the request host
- `?code=...` pages as `noindex, nofollow`
- Dynamic `robots.txt` and `sitemap.xml`

The domain is always derived from the request. The mount path comes from
`X-Forwarded-Prefix` supplied by the proxy, or from the request path when the
header is absent.

If a proxy rewrites the host to an internal address, forward the real host:

```nginx
proxy_set_header X-Forwarded-Host $host;
proxy_set_header X-Forwarded-Proto $scheme;
```

## Troubleshooting

### Assets fail under `/buzzerapp`

- Ensure nginx sends `proxy_set_header X-Forwarded-Prefix /buzzerapp;` for the app locations.
- Ensure the page URL ends with `/buzzerapp/`; the app normalizes it automatically.
- The server injects a same-origin `<base>` element based on the request and forwarded prefix.
- If a proxy strips the path, `X-Forwarded-Prefix` restores the correct base path.

### `set -euo pipefail` fails on Ubuntu

The runner is POSIX `sh` now:

```bash
sh run.sh
```

No `pipefail` is used.

### Port already in use

Change the published port:

```bash
HOST_PORT=8080 ./run.sh
```

### Old container still running

`run.sh` removes a container with the same name before starting:

```bash
docker rm -f buzzer-app
```

or just rerun `./run.sh`.

### Check logs

```bash
docker logs -f buzzer-app
```

### Health check

```bash
curl http://127.0.0.1:6101/healthz
```

### Rebuild

On the dev machine:

```bash
./build.sh
```

Then copy the new `build/` folder to the host and run `./run.sh` again.

## Data and limitations

- Room state is in memory. A server/container restart loses active rooms.
- The design is single-instance. Multiple replicas need sticky sessions and shared state.
- Cookies are origin-scoped; changing scheme/hostname creates a new browser identity.
- Client click times are trusted by design. A modified client can claim an earlier time.
- The host lock is a hard cutoff; late packets are rejected.
- Room invite URLs are intentionally `noindex`.

## Credits

Created by **Rajkumar Pramanik** “RJproz”  
rjproz@hybriona.com
