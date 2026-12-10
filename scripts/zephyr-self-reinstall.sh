#!/usr/bin/env bash
# Zephyr self-reinstall / self-heal.
#
# Run this only through gated `bash` approval. It is intentionally boring:
#   1. check https://zephyr.tizedes.com/healthz (or $ZEPHYR_HEALTH_URL)
#   2. if healthy, exit 0
#   3. otherwise pull the cloud-zephyr checkout and rebuild the Zephyr stack
#   4. wait for health to return
#
# Usage:
#   scripts/zephyr-self-reinstall.sh --check     # health check only
#   scripts/zephyr-self-reinstall.sh             # heal if needed
#   ZEPHYR_REINSTALL_CMD='...' scripts/zephyr-self-reinstall.sh
#
# The script never prints secrets from $ZEPHYR_REPO/.env.
set -euo pipefail

HEALTH_URL="${ZEPHYR_HEALTH_URL:-https://zephyr.tizedes.com/healthz}"
ZEPHYR_REPO="${ZEPHYR_REPO:-/workspace/zephyr}"
if [[ ! -d "$ZEPHYR_REPO/.git" && -d "$HOME/cloud-zephyr/.git" ]]; then
  ZEPHYR_REPO="$HOME/cloud-zephyr"
fi
TIMEOUT="${ZEPHYR_HEAL_TIMEOUT:-180}"
CHECK_ONLY=0
if [[ "${1:-}" == "--check" ]]; then
  CHECK_ONLY=1
fi

log() { printf '[zephyr-heal] %s\n' "$*"; }
die() { printf '[zephyr-heal] ERROR: %s\n' "$*" >&2; exit 1; }

health_ok() {
  node -e '
    const url = process.argv[1];
    fetch(url, { signal: AbortSignal.timeout(5000) })
      .then((r) => process.exit(r.ok ? 0 : 1))
      .catch(() => process.exit(1));
  ' "$HEALTH_URL"
}

if health_ok; then
  log "healthy: $HEALTH_URL"
  exit 0
fi

if [[ "$CHECK_ONLY" == "1" ]]; then
  log "unhealthy: $HEALTH_URL"
  exit 1
fi

log "unhealthy: $HEALTH_URL — attempting self-reinstall"

if [[ -n "${ZEPHYR_REINSTALL_CMD:-}" ]]; then
  log "using ZEPHYR_REINSTALL_CMD override"
  sh -c "$ZEPHYR_REINSTALL_CMD"
else
  command -v docker >/dev/null 2>&1 || die "docker is not available on this host; run this script on the Agnol homeserver"
  [[ -d "$ZEPHYR_REPO/.git" ]] || die "cloud-zephyr checkout not found (set ZEPHYR_REPO)"
  [[ -f "$ZEPHYR_REPO/docker-compose.prod.yml" ]] || die "docker-compose.prod.yml missing in $ZEPHYR_REPO"

  log "updating $ZEPHYR_REPO"
  git -C "$ZEPHYR_REPO" fetch --all --prune >/dev/null 2>&1 || log "git fetch failed; continuing with the local checkout"
  git -C "$ZEPHYR_REPO" pull --ff-only >/dev/null 2>&1 || log "git pull skipped (dirty or diverged checkout)"

  log "rebuilding the Zephyr stack"
  (
    cd "$ZEPHYR_REPO"
    if [[ -f docker-compose.homeserver.yml ]]; then
      docker compose -f docker-compose.prod.yml -f docker-compose.homeserver.yml up -d --build zephyr
    else
      docker compose -f docker-compose.prod.yml up -d --build zephyr
    fi
  )
fi

log "waiting up to ${TIMEOUT}s for health"
deadline=$((SECONDS + TIMEOUT))
while (( SECONDS < deadline )); do
  if health_ok; then
    log "recovered: $HEALTH_URL"
    exit 0
  fi
  sleep 5
done

die "Zephyr did not recover within ${TIMEOUT}s; inspect 'docker logs zephyr' on the homeserver"
