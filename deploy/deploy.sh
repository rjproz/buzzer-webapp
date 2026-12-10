#!/bin/sh
# Copy a build folder to one or more servers, then run the project's own script there.
#
#   sh deploy/deploy.sh                 # build once, then deploy every deploy/confs/*.conf
#   sh deploy/deploy.sh prod            # only deploy/confs/prod.conf
#   sh deploy/deploy.sh prod staging    # selected configs
#   sh deploy/deploy.sh -sb             # skip the build (re-sync only)
#   sh deploy/deploy.sh -sb prod        # skip the build, only prod
#   sh deploy/deploy.sh --list          # list the available configs
#   CONFIG=/path/to/x.conf sh deploy/deploy.sh
set -eu

SCRIPT_DIR="$(cd "$(dirname "$0")" && pwd)"
ROOT_DIR="$(cd "$SCRIPT_DIR/.." && pwd)"
CONF_DIR="$SCRIPT_DIR/confs"
LEGACY_CONF="$SCRIPT_DIR/deploy.conf"
TEMPLATE="$CONF_DIR/deploy.conf.example"

die() { echo "$*" >&2; exit 1; }

usage() {
  cat <<'EOF'
Copy a build folder to one or more servers, then run the project's own script there.

Usage:
  sh deploy/deploy.sh                 deploy every config in deploy/confs/
  sh deploy/deploy.sh NAME...         deploy only the named configs
  sh deploy/deploy.sh -sb [NAME...]   skip the build (same as BUILD=0)
  sh deploy/deploy.sh --list          list available configs

Environment:
  BUILD=0        skip the build
  BUILD_CMD=...  override the build command
  CONFIG=path    deploy a single explicit config file
EOF
}

conf_name() { basename "$1" .conf; }

resolve_conf() {
  name="$1"
  if [ -f "$name" ]; then printf '%s' "$name"; return 0; fi
  case "$name" in */*) die "Config not found: $name" ;; esac
  if [ -f "$CONF_DIR/$name" ]; then printf '%s' "$CONF_DIR/$name"; return 0; fi
  if [ -f "$CONF_DIR/$name.conf" ]; then printf '%s' "$CONF_DIR/$name.conf"; return 0; fi
  die "Config not found: $name (looked in $CONF_DIR)"
}

all_confs() {
  for f in "$CONF_DIR"/*.conf; do
    if [ -f "$f" ]; then printf '%s\n' "$f"; fi
  done
}

list_confs() {
  found="$(all_confs)"
  if [ -z "$found" ]; then
    [ -f "$LEGACY_CONF" ] || die "No configs. Create $CONF_DIR/<server>.conf from $TEMPLATE."
    found="$LEGACY_CONF"
  fi
  printf '%s\n' "$found" | while IFS= read -r f; do
    printf '  %-14s %s\n' "$(conf_name "$f")" "$f"
  done
}

deploy_one() {
  conf="$1"
  (
    set -eu
    unset DEPLOY_USER DEPLOY_HOST DEPLOY_PORT DEPLOY_KEY
    unset REMOTE_DIR SYNC_DIR RUN_CMD IGNORE_PATTERNS

    # shellcheck disable=SC1090
    . "$conf"

    [ -n "${DEPLOY_HOST:-}" ] || die "Missing DEPLOY_HOST in $conf"
    [ -n "${DEPLOY_USER:-}" ] || die "Missing DEPLOY_USER in $conf"
    [ -n "${REMOTE_DIR:-}" ] || die "Missing REMOTE_DIR in $conf"
    case "$REMOTE_DIR" in
      /*) ;;
      *) die "REMOTE_DIR must be an absolute path in $conf: $REMOTE_DIR" ;;
    esac

    DEPLOY_PORT="${DEPLOY_PORT:-22}"
    SYNC_DIR="${SYNC_DIR:-build}"
    RUN_CMD="${RUN_CMD:-sh run.sh}"

    target="$DEPLOY_USER@$DEPLOY_HOST"
    if [ -n "${DEPLOY_KEY:-}" ]; then
      ssh_cmd="ssh -p $DEPLOY_PORT -i $DEPLOY_KEY"
    else
      ssh_cmd="ssh -p $DEPLOY_PORT"
    fi

    case "$SYNC_DIR" in
      /*) sync_abs="$SYNC_DIR" ;;
      *) sync_abs="$ROOT_DIR/$SYNC_DIR" ;;
    esac
    [ -d "$sync_abs" ] || die "Missing directory $sync_abs — run the build first or fix SYNC_DIR."

    # Never upload local runtime data or credentials. The server owns its
    # data directory; only the image archive and run.sh belong in build/.
    excludes="--exclude=data/ --exclude=*.db --exclude=*.sqlite --exclude=*.sqlite3 --exclude=*-wal --exclude=*-shm --exclude=*-journal --exclude=access.json --exclude=apps.json --exclude=spaces-credentials.json --exclude=personal-tags.json --exclude=.env --exclude=.env.* --exclude=.DS_Store"
    for pattern in ${IGNORE_PATTERNS:-}; do
      excludes="$excludes --exclude=$pattern"
    done

    echo "==> Syncing $SYNC_DIR/ -> $target:$REMOTE_DIR/"

    # shellcheck disable=SC2086
    $ssh_cmd "$target" "mkdir -p '$REMOTE_DIR'" || exit 1
    # shellcheck disable=SC2086
    rsync -az --delete $excludes -e "$ssh_cmd" "$sync_abs/" "$target:$REMOTE_DIR/" || exit 1

    display_cmd="$(printf '%s' "$RUN_CMD" | sed -E 's/((-pass|--password)([= ])).*/\1****/')"
    echo "==> Running: $display_cmd"
    # shellcheck disable=SC2086
    $ssh_cmd "$target" "cd '$REMOTE_DIR' && $RUN_CMD" || exit 1
  )
}

# ---- Flags ----------------------------------------------------------------
# Flags may appear anywhere; everything else is a config name.
SKIP_BUILD=0
positional=""
for arg in "$@"; do
  case "$arg" in
    -h|--help) usage; exit 0 ;;
    -l|--list) list_confs; exit 0 ;;
    -sb|--skip-build) SKIP_BUILD=1 ;;
    *) positional="$positional $arg" ;;
  esac
done
# shellcheck disable=SC2086
set -- $positional

# ---- Which configs? -------------------------------------------------------
if [ -n "${CONFIG:-}" ]; then
  [ -f "$CONFIG" ] || die "Config not found: $CONFIG"
  set -- "$CONFIG"
elif [ "$#" -gt 0 ]; then
  resolved=""
  for arg in "$@"; do
    path="$(resolve_conf "$arg")" || exit 1
    resolved="$resolved $path"
  done
  # shellcheck disable=SC2086
  set -- $resolved
else
  found="$(all_confs)"
  if [ -z "$found" ]; then
    if [ -f "$LEGACY_CONF" ]; then
      found="$LEGACY_CONF"
    else
      die "No configs found. Create $CONF_DIR/<server>.conf from $TEMPLATE."
    fi
  fi
  # shellcheck disable=SC2086
  set -- $found
fi

cd "$ROOT_DIR"

# ---- Build once ------------------------------------------------------------
# -sb wins, then the environment, then the first config, then the defaults.
# shellcheck disable=SC1090
. "$1"
if [ "$SKIP_BUILD" = "1" ]; then BUILD=0; fi
BUILD="${BUILD:-1}"
BUILD_CMD="${BUILD_CMD:-sh build.sh}"

if [ "$BUILD" = "1" ]; then
  echo "==> Building: $BUILD_CMD"
  sh -c "$BUILD_CMD"
fi

# ---- Deploy to each server -------------------------------------------------
echo "==> Deploying $# config(s)"
failed=""

for conf in "$@"; do
  name="$(conf_name "$conf")"
  printf '\n==> [%s] %s\n' "$name" "$conf"
  deploy_one "$conf" || failed="$failed $name"
done

echo
echo "==> Summary"
for conf in "$@"; do
  name="$(conf_name "$conf")"
  case " $failed " in
    *" $name "*) printf '  %-16s FAILED\n' "$name" ;;
    *) printf '  %-16s ok\n' "$name" ;;
  esac
done

if [ -n "$failed" ]; then
  echo
  echo "Failed:$failed" >&2
  exit 1
fi

echo
echo "==> Done"
