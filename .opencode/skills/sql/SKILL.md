---
name: sql
description: Database schema design, migrations, query optimization, backups and structured state operations for the standalone PostgreSQL house-hunt-db, the Cloudflare D1 fallback and angelit-mcp /data stores.
---

# SQL skill

## Data topology

| Store | Owner | Connection | Purpose |
| --- | --- | --- | --- |
| `house-hunt-db` (PostgreSQL 16) | Zephyr / `docker-compose.infra.yml` | `DATABASE_URL=postgres://…@house-hunt-db:5432/house_hunt` | Durable House Hunt relational data |
| Cloudflare D1 | fallback only when `DATABASE_URL` is unset | `CLOUDFLARE_*` env | Legacy stateless deployment |
| `angelit-mcp` SQLite | `angelit-mcp` | `/data/angelit.db` | KV state, tasks, deployment metadata |
| `mcp-data` | Docker volume bind | `./mcp-data:/data` | Survives container rebuilds |

The database is deliberately **independent** from the app and from Angelit. It can
be backed up, migrated or restarted without touching either container.

## Schema and migrations

- PostgreSQL schema lives in `db/postgres/001_init.sql`; it is idempotent
  (`CREATE TABLE IF NOT EXISTS`, `INSERT … ON CONFLICT DO NOTHING`).
- Apply it with `./scripts/start-infra.sh`, or manually:
  ```bash
  docker compose --env-file .env.infra -f docker-compose.infra.yml run --rm house-hunt-db-migrate
  ```
- Add new migrations as `db/postgres/NNN_description.sql`. Never edit an applied
  migration in place; append a new file.
- Keep the D1 `SCHEMA_SQL` in `src/database.js` in sync for fallback deployments.
- Migration rules: additive first, backfill second, drop last. Destructive
  changes require an explicit backup and gated approval.

## Query rules

- Always parameterise (`?` in app code; the PostgreSQL adapter rewrites to `$n`).
- Add indexes for every `WHERE`/`ORDER BY` used by a page contract.
- Use `EXPLAIN (ANALYZE, BUFFERS)` for slow paths:
  ```bash
  docker exec -it house-hunt-db psql -U house_hunt -d house_hunt -c "EXPLAIN (ANALYZE, BUFFERS) SELECT …;"
  ```
- Avoid `SELECT *` in new report endpoints; list columns explicitly so the
  contract stays stable.
- Keep timestamps ISO-8601 UTC in payloads. PostgreSQL stores `TIMESTAMPTZ`.

## Backups and restore

```bash
# logical backup
docker exec house-hunt-db pg_dump -U house_hunt -d house_hunt -Fc > infra-data/backups/house-hunt-$(date +%F).dump
# restore into an empty database
docker exec -i house-hunt-db pg_restore -U house_hunt -d house_hunt --clean --if-exists < backup.dump
```

## Angelit state

- `write_state(key, value)`, `read_state(key)`, `delete_state(key)`,
  `list_tasks()`, `upsert_task(id, title, status, target)`.
- Shell access for automation:
  ```bash
  docker exec angelit-mcp python /app/server.py state-set deployments/house-hunt '{"url":"https://tizedes.com"}'
  docker exec angelit-mcp python /app/server.py task-upsert backups "Schedule nightly pg_dump" pending zephyr
  ```
- Never store secrets in Angelit state; store references to secret names only.

## Verification

- `npm run contract:verify` checks route/parameter parity.
- `npm test` exercises the D1 emulator; the PostgreSQL adapter is exercised by
  `scripts/start-infra.sh` smoke checks (`SELECT 1`, table counts).
