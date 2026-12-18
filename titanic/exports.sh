#!/usr/bin/env bash
# bind the published port to the tailnet only; loopback fallback so the LAN never reaches it
# umbrelOS sources this with `set -euo pipefail`, and tailscale0 disappears while Tailscale updates
for _ in {1..30}; do
  APP_TITANIC_BIND_IP="$(ip -4 -o addr show tailscale0 2>/dev/null | awk '{print $4}' | cut -d/ -f1 | head -n 1 || true)"
  [ -n "${APP_TITANIC_BIND_IP}" ] && break
  sleep 1
done
export APP_TITANIC_BIND_IP="${APP_TITANIC_BIND_IP:-127.0.0.1}"
