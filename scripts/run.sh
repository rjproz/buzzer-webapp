#!/bin/sh
set -eu

# Always operate from this script's directory (the build/ folder).
cd "$(dirname "$0")"

usage() {
  cat <<'EOF'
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
EOF
}

while [ "$#" -gt 0 ]; do
  case "$1" in
    -h|--help)
      usage
      exit 0
      ;;
    *)
      echo "Error: run.sh takes no arguments." >&2
      echo "Configure the mount path in nginx with X-Forwarded-Prefix." >&2
      usage >&2
      exit 1
      ;;
  esac
done

IMAGE="${IMAGE:-buzzer-app:latest}"
CONTAINER="${CONTAINER:-buzzer-app}"
HOST_PORT="${HOST_PORT:-6101}"
CONTAINER_PORT="${CONTAINER_PORT:-6101}"

if ! command -v docker >/dev/null 2>&1; then
  echo "Error: docker is not installed or not in PATH." >&2
  exit 1
fi

if ! docker info >/dev/null 2>&1; then
  echo "Error: the Docker daemon is not running." >&2
  exit 1
fi

ARCHIVE=""
for candidate in buzzer-app-linux-amd64.tar.gz buzzer-app-linux-amd64.tar; do
  if [ -f "$candidate" ]; then
    ARCHIVE="$candidate"
    break
  fi
done

if [ -z "$ARCHIVE" ]; then
  echo "Error: no image archive found in $(pwd)." >&2
  echo "Expected buzzer-app-linux-amd64.tar.gz or buzzer-app-linux-amd64.tar." >&2
  exit 1
fi

echo "Loading $ARCHIVE..."
docker load -i "$ARCHIVE"

if docker ps -a --format '{{.Names}}' | grep -Fxq "$CONTAINER"; then
  echo "Removing existing container $CONTAINER..."
  docker rm -f "$CONTAINER" >/dev/null
fi

echo "Starting $CONTAINER..."
docker run -d \
  --name "$CONTAINER" \
  --init \
  -p "${HOST_PORT}:${CONTAINER_PORT}" \
  -e HOST=0.0.0.0 \
  -e PORT="$CONTAINER_PORT" \
  -e ALLOWED_ORIGINS="${ALLOWED_ORIGINS:-}" \
  -e ALLOW_ANY_ORIGIN="${ALLOW_ANY_ORIGIN:-0}" \
  -e WS_PATH="${WS_PATH:-}" \
  --log-opt max-size=10m \
  --log-opt max-file=3 \
  "$IMAGE" >/dev/null

echo
echo "Container started (detached)."
docker ps --filter "name=^/${CONTAINER}$" --format '  Status: {{.Status}}  Ports: {{.Ports}}'
echo
echo "Open http://localhost:${HOST_PORT}/ on this machine,"
echo "or http://<this-host-ip>:${HOST_PORT}/ from another device."
echo "The public mount path comes from X-Forwarded-Prefix; the domain comes from the request."
