#!/usr/bin/env bash
# Unified, idempotent House Hunt infrastructure entrypoint.
#
# Run on the Agnol homeserver (the host with the Docker daemon) through gated
# `bash` approval:
#
#   ./scripts/start-infra.sh
#
# Order:
#   1. verify / self-heal Zephyr MCP
#   2. start the independent PostgreSQL container and wait for health
#   3. build + start angelit-mcp and wait for health
#   4. apply pending PostgreSQL migrations
#   5. register every live endpoint with Zephyr and write an Agnol receipt
#
# The House Hunt web container itself is owned by Zephyr's remote runner
# (zephyr-app-house-hunt) and is deployed with deploy_github_repo, not here.
set -euo pipefail

ROOT="$(cd "$(dirname "${BASH_SOURCE[0]}")/.." && pwd)"
cd "$ROOT"

COMPOSE_FILE="docker-compose.infra.yml"
ENV_FILE=".env.infra"
DB_CONTAINER="house-hunt-db"
MCP_CONTAINER="angelit-mcp"

log() { printf '\n[start-infra] %s\n' "$*"; }
warn() { printf '[start-infra] WARN: %s\n' "$*" >&2; }
die() { printf '[start-infra] ERROR: %s\n' "$*" >&2; exit 1; }

command -v docker >/dev/null 2>&1 || die "docker is not installed; run this script on the Agnol homeserver"
docker info >/dev/null 2>&1 || die "the Docker daemon is not reachable; run this script on the Agnol homeserver"
docker compose version >/dev/null 2>&1 || die "docker compose v2 is required"

if [[ ! -f "$ENV_FILE" ]]; then
  log "creating $ENV_FILE with generated secrets"
  umask 077
  cp .env.infra.example "$ENV_FILE"
  DB_PASSWORD="$(node -e "process.stdout.write(require('crypto').randomBytes(24).toString('hex'))")"
  SESSION_SECRET="$(node -e "process.stdout.write(require('crypto').randomBytes(32).toString('hex'))")"
  node - "$ENV_FILE" "$DB_PASSWORD" "$SESSION_SECRET" <<'NODE'
const fs = require('fs');
const [file, dbPassword, sessionSecret] = process.argv.slice(2);
let text = fs.readFileSync(file, 'utf8');
text = text.replace(/^HOUSE_HUNT_DB_PASSWORD=.*$/m, `HOUSE_HUNT_DB_PASSWORD=${dbPassword}`);
text = text.replace(/^SESSION_SECRET=.*$/m, `SESSION_SECRET=${sessionSecret}`);
fs.writeFileSync(file, text, { mode: 0o600 });
NODE
  chmod 600 "$ENV_FILE"
fi

# shellcheck disable=SC1090
set -a
. "./$ENV_FILE"
set +a

COMPOSE=(docker compose --env-file "$ENV_FILE" -f "$COMPOSE_FILE")

wait_for_health() {
  local container="$1" timeout="${2:-120}" waited=0 status
  while (( waited < timeout )); do
    status="$(docker inspect -f '{{if .State.Health}}{{.State.Health.Status}}{{else}}{{.State.Status}}{{end}}' "$container" 2>/dev/null || true)"
    if [[ "$status" == "healthy" ]]; then
      log "$container is healthy"
      return 0
    fi
    sleep 2
    waited=$((waited + 2))
  done
  docker logs --tail 60 "$container" >&2 || true
  return 1
}

# 1. Zephyr ---------------------------------------------------------------
log "step 1/5 — verifying Zephyr MCP health"
if bash scripts/zephyr-self-reinstall.sh --check; then
  log "Zephyr is healthy"
else
  warn "Zephyr is unhealthy; running the self-reinstall protocol"
  bash scripts/zephyr-self-reinstall.sh
fi

# 2. Independent database -------------------------------------------------
log "step 2/5 — starting $DB_CONTAINER"
"${COMPOSE[@]}" up -d house-hunt-db
wait_for_health "$DB_CONTAINER" 120 || die "$DB_CONTAINER did not become healthy"

# 3. Angelit MCP ----------------------------------------------------------
log "step 3/5 — building and starting $MCP_CONTAINER"
"${COMPOSE[@]}" up -d --build angelit-mcp
wait_for_health "$MCP_CONTAINER" 120 || die "$MCP_CONTAINER did not become healthy"

# 4. Migrations -----------------------------------------------------------
log "step 4/5 — applying PostgreSQL migrations"
"${COMPOSE[@]}" run --rm house-hunt-db-migrate
docker exec "$DB_CONTAINER" psql -U "${HOUSE_HUNT_DB_USER:-house_hunt}" -d "${HOUSE_HUNT_DB_NAME:-house_hunt}" -tAc 'SELECT 1' >/dev/null \
  || die "PostgreSQL smoke query failed"

# 5. Zephyr registration --------------------------------------------------
log "step 5/5 — registering live endpoints with Zephyr"
ZEPHYR_API_URL="${ZEPHYR_API_URL:-https://zephyr.tizedes.com}" \
PUBLIC_URL="${PUBLIC_URL:-https://tizedes.com}" \
ZEPHYR_HEALTH_URL="${ZEPHYR_HEALTH_URL:-https://zephyr.tizedes.com/healthz}" \
node scripts/zephyr-register-services.mjs || warn "registration produced warnings (see infra-data/zephyr-registration.json)"

log "importing deployment metadata and pending tasks into $MCP_CONTAINER"
node scripts/import-agnol-state.mjs || warn "could not import the Agnol seed; run scripts/import-agnol-state.mjs manually"

log "infrastructure ready"
docker ps --filter "name=$DB_CONTAINER" --filter "name=$MCP_CONTAINER" --format '  {{.Names}}\t{{.Status}}\t{{.Image}}'
cat <<EOF

  Database : postgres://${HOUSE_HUNT_DB_USER:-house_hunt}@$DB_CONTAINER:5432/${HOUSE_HUNT_DB_NAME:-house_hunt} (host port ${HOUSE_HUNT_DB_PORT:-55432})
  MCP      : docker exec -i $MCP_CONTAINER python /app/server.py
  Health   : http://127.0.0.1:${HOUSE_HUNT_DB_PORT:-55432} (db) / $MCP_CONTAINER:8787 (internal)
  Deploy   : Zephyr owns zephyr-app-house-hunt; confirm before deploy_github_repo.
EOF
