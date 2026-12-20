#!/usr/bin/env bash
# Run on the VPS by CD: `deploy.sh <ghcr-user>` with a short-lived GHCR token on stdin.
set -euo pipefail
cd "$(dirname "$0")"
compose=(docker compose -f docker-compose.run.yml)

cfg="$(mktemp -d)"
trap 'rm -rf "$cfg"' EXIT
# A user-installed compose plugin lives under ~/.docker; keep it visible with the temp DOCKER_CONFIG.
if [ -d ~/.docker/cli-plugins ]; then ln -s ~/.docker/cli-plugins "$cfg/cli-plugins"; fi
DOCKER_CONFIG="$cfg" docker login ghcr.io -u "$1" --password-stdin
DOCKER_CONFIG="$cfg" "${compose[@]}" pull

# Web first and under its own lock, so it never waits for an encode. Detached because the worker's
# 6h stop_grace_period would block CD; flock serializes overlapping deploys.
setsid nohup bash -c "flock web.lock ${compose[*]} up -d --no-deps quart caddy \
  && flock deploy.lock ${compose[*]} up -d --remove-orphans && docker image prune -f" \
  </dev/null >>deploy.log 2>&1 &
echo "Pulled; recreate running in background (see ~/TitanicProd/deploy.log)"
