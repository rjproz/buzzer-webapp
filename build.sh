#!/usr/bin/env bash
set -eu

# Build a linux/amd64 image and emit a self-contained deployment folder:
#   build/buzzer-app-linux-amd64.tar[.gz]
#   build/run.sh
#   build/IMAGE_TAG

cd "$(dirname "$0")"

IMAGE="${IMAGE:-buzzer-app}"
PLATFORM="${PLATFORM:-linux/amd64}"
TAG="${TAG:-$(date -u +%Y%m%d-%H%M%S)}"
BUILD_DIR="$PWD/build"
ARCHIVE="$BUILD_DIR/buzzer-app-linux-amd64.tar"

if ! command -v docker >/dev/null 2>&1; then
  echo "Error: docker is not installed or not in PATH." >&2
  exit 1
fi

if ! docker info >/dev/null 2>&1; then
  echo "Error: the Docker daemon is not running." >&2
  exit 1
fi

mkdir -p "$BUILD_DIR"
rm -f "$BUILD_DIR"/buzzer-app-linux-amd64.tar "$BUILD_DIR"/buzzer-app-linux-amd64.tar.gz

echo "Building ${IMAGE}:${TAG} for ${PLATFORM}..."
if docker buildx version >/dev/null 2>&1; then
  docker buildx build \
    --platform "$PLATFORM" \
    --provenance=false \
    --sbom=false \
    -t "${IMAGE}:${TAG}" \
    -t "${IMAGE}:latest" \
    --output "type=docker,dest=${ARCHIVE}" \
    -f "$PWD/app/Dockerfile" \
    "$PWD"
else
  echo "buildx not available; falling back to docker build + save."
  docker build --platform "$PLATFORM" -t "${IMAGE}:${TAG}" -t "${IMAGE}:latest" -f "$PWD/app/Dockerfile" "$PWD"
  docker save "${IMAGE}:${TAG}" "${IMAGE}:latest" -o "$ARCHIVE"
fi

if command -v gzip >/dev/null 2>&1; then
  gzip -9 -f "$ARCHIVE"
  ARCHIVE="$ARCHIVE.gz"
fi

tr -d '\r' < scripts/run.sh > "$BUILD_DIR/run.sh"
chmod +x "$BUILD_DIR/run.sh"

tr -d '\r' < documentation.md > "$BUILD_DIR/documentation.md"

printf '%s\n' "$TAG" > "$BUILD_DIR/IMAGE_TAG"

echo
echo "Build complete."
echo "  Image archive: $ARCHIVE"
echo "  Runner:        $BUILD_DIR/run.sh"
echo "  Documentation: $BUILD_DIR/documentation.md"
echo "  Tag:           $TAG"
echo
echo "Copy the build/ folder to the amd64 Linux host and run:"
echo "  ./build/run.sh"
