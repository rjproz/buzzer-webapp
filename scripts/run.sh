#!/bin/sh
set -eu

# Always operate from this script's directory (the build/ folder).
cd "$(dirname "$0")"

usage() {
  cat <<'EOF'
Usage: run.sh [-d PATH]

  -d, --dir, --path PATH   Mount path only, e.g. /buzzerapp
  -h, --help               Show this help

Environment:
  HOST_PORT       Host port to publish (default 6101)
  CONTAINER_PORT  Container port (default 6101)
  CONTAINER       Container name (default buzzer-app)
  IMAGE           Image tag (default buzzer-app:latest)
  BASE_PATH       Mount path; same as -d
  ALLOWED_ORIGINS Optional comma-separated WebSocket origin allow-list
  ALLOW_ANY_ORIGIN Set to 1 to disable the same-origin WebSocket check
  WS_PATH         Optional WebSocket path restriction

The domain is detected automatically from each request. Do not pass a domain
to -d; use only the mount path.
EOF
}

BASE_PATH="${BASE_PATH:-}"

while [ "$#" -gt 0 ]; do
  case "$1" in
    -d|--dir|--path)
      if [ "$#" -lt 2 ]; then
        echo "Error: $1 requires a mount path." >&2
        exit 1
      fi
      BASE_PATH="$2"
      shift 2
      ;;
    -d=*|--dir=*|--path=*)
      BASE_PATH="${1#*=}"
      shift
      ;;
    -h|--help)
      usage
      exit 0
      ;;
    *)
      echo "Error: unknown option: $1" >&2
      usage >&2
      exit 1
      ;;
  esac
done

case "$BASE_PATH" in
  *"://"*)
    echo "Error: -d takes a mount path only, not a domain." >&2
    echo "Use: ./run.sh -d /buzzerapp" >&2
    echo "The domain is detected from the request automatically." >&2
    exit 1
    ;;
  *"?"*|*"#"*)
    echo "Error: the mount path must not contain a query string or hash." >&2
    exit 1
    ;;
esac

case "$BASE_PATH" in
  -*)
    echo "Error: the mount path must not start with '-'." >&2
    exit 1
    ;;
  /*|'') ;;
  *.*)
    echo "Error: -d takes a mount path only, not a domain." >&2
    echo "Use: ./run.sh -d /buzzerapp" >&2
    echo "The domain is detected from the request automatically." >&2
    exit 1
    ;;
esac

if [ -n "$BASE_PATH" ]; then
  BASE_PATH=$(printf '%s' "$BASE_PATH" | sed -e 's:^/*::' -e 's:/*$::' -e 's://*:/:g')
  if [ -n "$BASE_PATH" ]; then
    BASE_PATH="/${BASE_PATH}/"
  else
    BASE_PATH="/"
  fi
fi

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
  --restart unless-stopped \
  --init \
  -p "${HOST_PORT}:${CONTAINER_PORT}" \
  -e HOST=0.0.0.0 \
  -e PORT="$CONTAINER_PORT" \
  -e ALLOWED_ORIGINS="${ALLOWED_ORIGINS:-}" \
  -e ALLOW_ANY_ORIGIN="${ALLOW_ANY_ORIGIN:-0}" \
  -e WS_PATH="${WS_PATH:-}" \
  -e BASE_PATH="${BASE_PATH:-}" \
  --log-opt max-size=10m \
  --log-opt max-file=3 \
  "$IMAGE" >/dev/null

ACCESS_PATH="${BASE_PATH:-/}"

echo
echo "Container started (detached)."
docker ps --filter "name=^/${CONTAINER}$" --format '  Status: {{.Status}}  Ports: {{.Ports}}'
echo
echo "Open http://localhost:${HOST_PORT}${ACCESS_PATH} on this machine,"
echo "or http://<this-host-ip>:${HOST_PORT}${ACCESS_PATH} from another device."
echo "The domain is detected from each request; only the mount path is configured."
