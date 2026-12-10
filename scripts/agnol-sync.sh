#!/usr/bin/env bash
# Cloud Zephyr ↔ Agnol homeserver synchronization hook.
#
# Verifies Zephyr, records deployment health and the pending backlog in
# angelit-mcp, and writes a local receipt. Safe to run after every deployment and
# from cron.
set -euo pipefail

ROOT="$(cd "$(dirname "${BASH_SOURCE[0]}")/.." && pwd)"
cd "$ROOT"

ENV_FILE="${ENV_FILE:-.env.infra}"
if [[ -f "$ENV_FILE" ]]; then
  # shellcheck disable=SC1090
  set -a
  . "./$ENV_FILE"
  set +a
fi

PUBLIC_URL="${PUBLIC_URL:-https://tizedes.com}"
CANONICAL_URL="${CANONICAL_URL:-https://house-hunt.tizedes.com}"
ZEPHYR_HEALTH_URL="${ZEPHYR_HEALTH_URL:-https://zephyr.tizedes.com/healthz}"
DB_CONTAINER="${DB_CONTAINER:-house-hunt-db}"
MCP_CONTAINER="${MCP_CONTAINER:-angelit-mcp}"
OUT_DIR="infra-data"
OUT_FILE="$OUT_DIR/agnol-sync.json"

log() { printf '[agnol-sync] %s\n' "$*"; }
mkdir -p "$OUT_DIR"

# 1. Zephyr must be reachable; self-heal otherwise.
if ! bash scripts/zephyr-self-reinstall.sh --check; then
  log "Zephyr unhealthy — attempting self-reinstall"
  bash scripts/zephyr-self-reinstall.sh
fi

# 2. Collect component health without printing secrets.
DB_STATUS="$(docker inspect -f '{{if .State.Health}}{{.State.Health.Status}}{{else}}{{.State.Status}}{{end}}' "$DB_CONTAINER" 2>/dev/null || echo missing)"
MCP_STATUS="$(docker inspect -f '{{if .State.Health}}{{.State.Health.Status}}{{else}}{{.State.Status}}{{end}}' "$MCP_CONTAINER" 2>/dev/null || echo missing)"
MCP_HEALTH="$(docker exec "$MCP_CONTAINER" python /app/server.py health 2>/dev/null || echo '{}')"
GIT_COMMIT="$(git rev-parse --short HEAD 2>/dev/null || echo unknown)"
GIT_BRANCH="$(git rev-parse --abbrev-ref HEAD 2>/dev/null || echo unknown)"
export DB_STATUS MCP_STATUS MCP_HEALTH GIT_COMMIT GIT_BRANCH PUBLIC_URL CANONICAL_URL ZEPHYR_HEALTH_URL DB_CONTAINER MCP_CONTAINER

node - "$OUT_FILE" <<'NODE'
const fs = require('fs');
const [outFile] = process.argv.slice(2);
const env = process.env;
(async () => {
  async function probe(url) {
    try {
      const response = await fetch(url, { signal: AbortSignal.timeout(5000) });
      const body = await response.json().catch(() => null);
      return { url, ok: response.ok, status: response.status, bodyStatus: body && body.status || null };
    } catch (error) {
      return { url, ok: false, error: error.message };
    }
  }
  const [canonical, apex, zephyr] = await Promise.all([
    probe(`${env.CANONICAL_URL || 'https://house-hunt.tizedes.com'}/infra/health`),
    probe(`${env.PUBLIC_URL || 'https://tizedes.com'}/infra/health`),
    probe(env.ZEPHYR_HEALTH_URL || 'https://zephyr.tizedes.com/healthz')
  ]);
  let mcp = null;
  try { mcp = JSON.parse(env.MCP_HEALTH || '{}'); } catch { mcp = { parseError: true }; }
  const receipt = {
    syncedAt: new Date().toISOString(),
    source: 'Cloud Zephyr',
    target: 'Agnol homeserver',
    owner: 'zephyr',
    model: 'deepseek/deepseek-v4.1-flash',
    git: { commit: env.GIT_COMMIT, branch: env.GIT_BRANCH },
    deployment: {
      canonicalUrl: env.CANONICAL_URL || 'https://house-hunt.tizedes.com',
      apexUrl: env.PUBLIC_URL || 'https://tizedes.com'
    },
    components: {
      appCanonical: canonical,
      appApex: apex,
      zephyr,
      database: { container: env.DB_CONTAINER || 'house-hunt-db', status: env.DB_STATUS || 'unknown' },
      angelit: { container: env.MCP_CONTAINER || 'angelit-mcp', status: env.MCP_STATUS || 'unknown', health: mcp }
    },
    pending: [
      { id: 'env-secrets', title: 'Provision R2 credentials and rotate production secrets', status: 'pending', target: 'zephyr' },
      { id: 'webhooks', title: 'Configure deploy and health webhooks', status: 'pending', target: 'zephyr' },
      { id: 'backups', title: 'Schedule nightly pg_dump and test a restore', status: 'pending', target: 'database' },
      { id: 'cron', title: 'Schedule agnol-sync and Zephyr health probe', status: 'pending', target: 'agnol' },
      { id: 'apex-cutover', title: 'Cut apex tizedes.com over to House Hunt (confirm first)', status: 'pending', target: 'edge' },
      { id: 'map-saved-alerts-analytics', title: 'Implement map view, saved alerts/filters and analytics', status: 'pending', target: 'app' }
    ]
  };
  fs.writeFileSync(outFile, JSON.stringify(receipt, null, 2) + '\n');
  console.log(`[agnol-sync] receipt ${outFile}`);
})();
NODE

# 3. Persist into angelit-mcp (persistent /data) if it is running.
if docker inspect "$MCP_CONTAINER" >/dev/null 2>&1; then
  PAYLOAD="$(cat "$OUT_FILE")"
  docker exec "$MCP_CONTAINER" python /app/server.py state-set agnol/sync "$PAYLOAD" >/dev/null
  docker exec "$MCP_CONTAINER" python /app/server.py state-set deployments/house-hunt "$PAYLOAD" >/dev/null
  docker exec "$MCP_CONTAINER" python /app/server.py task-upsert env-secrets "Provision R2 credentials and rotate production secrets" pending zephyr >/dev/null
  docker exec "$MCP_CONTAINER" python /app/server.py task-upsert webhooks "Configure deploy and health webhooks" pending zephyr >/dev/null
  docker exec "$MCP_CONTAINER" python /app/server.py task-upsert backups "Schedule nightly pg_dump and test a restore" pending database >/dev/null
  docker exec "$MCP_CONTAINER" python /app/server.py task-upsert cron "Schedule agnol-sync and Zephyr health probe" pending agnol >/dev/null
  docker exec "$MCP_CONTAINER" python /app/server.py task-upsert apex-cutover "Cut apex tizedes.com over to House Hunt (confirm first)" pending edge >/dev/null
  docker exec "$MCP_CONTAINER" python /app/server.py task-upsert map-saved-alerts-analytics "Implement map view, saved alerts/filters and analytics" pending app >/dev/null
  log "state, deployment metadata and pending tasks stored in $MCP_CONTAINER"
else
  log "angelit-mcp is not running; receipt kept locally at $OUT_FILE"
fi

# 4. Ask Zephyr to refresh its project health state.
if command -v node >/dev/null 2>&1; then
  node scripts/zephyr-register-services.mjs || log "registration warnings (see infra-data/zephyr-registration.json)"
fi

log "done"
