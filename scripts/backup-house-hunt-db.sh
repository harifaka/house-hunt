#!/usr/bin/env bash
# Nightly logical backup of the standalone House Hunt PostgreSQL container.
# Run on the Agnol homeserver; safe to call from cron.
set -euo pipefail

ROOT="$(cd "$(dirname "${BASH_SOURCE[0]}")/.." && pwd)"
cd "$ROOT"

ENV_FILE="${ENV_FILE:-.env.infra}"
[[ -f "$ENV_FILE" ]] || { echo "[backup] missing $ENV_FILE" >&2; exit 2; }
# shellcheck disable=SC1090
set -a
. "./$ENV_FILE"
set +a

DB_CONTAINER="${DB_CONTAINER:-house-hunt-db}"
DB_NAME="${HOUSE_HUNT_DB_NAME:-house_hunt}"
DB_USER="${HOUSE_HUNT_DB_USER:-house_hunt}"
RETENTION_DAYS="${BACKUP_RETENTION_DAYS:-14}"
BACKUP_DIR="${BACKUP_DIR:-infra-data/backups}"

mkdir -p "$BACKUP_DIR"
STAMP="$(date -u +%Y%m%dT%H%M%SZ)"
TARGET="$BACKUP_DIR/house-hunt-$STAMP.dump"

docker exec "$DB_CONTAINER" pg_dump -U "$DB_USER" -d "$DB_NAME" -Fc > "$TARGET"
chmod 600 "$TARGET"
find "$BACKUP_DIR" -type f -name 'house-hunt-*.dump' -mtime "+$RETENTION_DAYS" -delete

echo "[backup] wrote $TARGET ($(du -h "$TARGET" | cut -f1)); retention ${RETENTION_DAYS}d"
