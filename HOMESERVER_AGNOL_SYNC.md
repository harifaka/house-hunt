# Cloud Zephyr ↔ Agnol Homeserver Sync

- **Project:** House Hunt
- **Owner:** Zephyr (`https://zephyr.tizedes.com`)
- **Edge:** `https://tizedes.com` (apex) and `https://house-hunt.tizedes.com`
- **Model lock:** plain `deepseek/deepseek-v4.1-flash`
- **Manifest:** `infra/zephyr/infra.manifest.json`
- **Contract:** `REPORT_CONTRACT.md` + `report-contract.schema.json`

---

## 1. Architecture

```
                         Cloudflare (DNS + proxy + TLS)
                          │                    │
              tizedes.com │                    │ house-hunt.tizedes.com
                          ▼                    ▼
                   Traefik on Agnol homeserver (Cloudflare tunnel)
                          │
             ┌────────────┼─────────────────────────┐
             ▼            ▼                         ▼
   zephyr-app-house-hunt  house-hunt-db        angelit-mcp
   (Zephyr remote runner) (PostgreSQL 16)       (FastMCP + /data)
             │            ▲                         ▲
             │  DATABASE_URL (house-hunt-net)        │
             └────────────┴─────────────────────────┘
                          │
                 /infra/health aggregate
                          │
                 Zephyr uptime monitor
                          │
                 Discord/Slack/GitHub webhooks
```

Zephyr is the **single owner**. It deploys the app, owns the DNS/TLS profile,
runs the uptime monitor, and records the deployment. The database and MCP server
are separate containers on the shared `house-hunt-net` bridge; the app's
`/infra/health` endpoint reports all of them so one Zephyr project profile covers
the whole stack.

### Components

| Component | Container | Persistence | Health |
| --- | --- | --- | --- |
| House Hunt web | `zephyr-app-house-hunt` | stateless; PostgreSQL + optional R2 | `GET /infra/health` |
| Database | `house-hunt-db` | `./infra-data/postgres` | `pg_isready` |
| Angelit MCP | `angelit-mcp` | `./mcp-data` (`/data/angelit.db`) | `GET :8787/health` |
| Edge | Cloudflare + Traefik | DNS records | `https://tizedes.com/infra/health` |
| Sync hook | `scripts/agnol-sync.sh` | `infra-data/agnol-sync.json` | exit code |

The database is intentionally **not** embedded in the app image or in Angelit's
SQLite store. It can be backed up, migrated, or restarted independently.

## 1.1 Current live state (2026-12-10)

| Item | Value |
| --- | --- |
| Live URL | `https://house-hunt.tizedes.com` |
| Health | `https://house-hunt.tizedes.com/infra/health` → `status: ok` |
| Zephyr job | `dmxi3swz4je8xp4` (succeeded) |
| Container | `zephyr-app-house-hunt` (running, 0 restarts) |
| Commit | `08c030a` |
| Database | Zephyr-provisioned `app_house_hunt` on the shared home-server PostgreSQL |
| MCP | `angelit-mcp` pending `start-infra.sh` on the Agnol host |
| Edge | Cloudflare-proxied CNAME to the tunnel; apex `tizedes.com` unchanged |

The app was deployed before the independent `house-hunt-db` container could be
started because the OpenCode container has no Docker socket or host SSH key.
Once `scripts/start-infra.sh` runs on the Agnol host, migrate `app_house_hunt`
into `house-hunt-db` and redeploy with
`DATABASE_URL=postgres://house_hunt:<password>@house-hunt-db:5432/house_hunt`
and `extraDockerNetworks: ["house-hunt-net"]`.

The Angelit persistent volume (`./mcp-data` → `/data`) has already been seeded
with the deployment metadata and eight pending tasks through
`scripts/import-agnol-state.mjs --local`; the container reads that SQLite store on
first start, so no state is lost while Docker is unavailable.

---

## 2. Start / heal sequence

`scripts/start-infra.sh` is the single idempotent entrypoint. Run it on the Agnol
homeserver with gated `bash` approval:

1. Verify `https://zephyr.tizedes.com/healthz`; if unhealthy, run
   `scripts/zephyr-self-reinstall.sh` (pull + rebuild the Zephyr compose stack)
   and wait for recovery.
2. `docker compose -f docker-compose.infra.yml up -d house-hunt-db`, then wait for
   the `pg_isready` healthcheck.
3. `docker compose … up -d --build angelit-mcp`, then wait for `/health` on 8787.
4. Apply `db/postgres/001_init.sql` through the one-shot
   `house-hunt-db-migrate` service.
5. `scripts/zephyr-register-services.mjs` probes every live endpoint, confirms the
   `house-hunt` Zephyr project profile, triggers `/api/health/probe`, and stores a
   receipt in Angelit.

The app container is **not** started by this script; Zephyr's remote runner owns
`zephyr-app-house-hunt`. Deploy it with `deploy_github_repo` after the database and
MCP are healthy.

### Zephyr self-reinstall protocol

Triggered when the MCP catalogue is empty/unreachable or `/healthz` is unhealthy:

```bash
# gated bash approval required
scripts/zephyr-self-reinstall.sh --check || scripts/zephyr-self-reinstall.sh
```

The script locates the checkout (`ZEPHYR_REPO`, default `/workspace/zephyr`),
pulls, rebuilds with `docker compose -f docker-compose.prod.yml -f
docker-compose.homeserver.yml up -d --build zephyr`, and polls health for
`ZEPHYR_HEAL_TIMEOUT` seconds (default 180). `ZEPHYR_REINSTALL_CMD` can override
the rebuild for a different host layout.

---

## 3. Deployment (Zephyr MCP)

Prerequisites:

- `house-hunt-db` and `angelit-mcp` healthy (`start-infra.sh`).
- An active remote worker (`get_deploy_status` → `workerId`).
- Encrypted env vars ready.

Call order:

```js
await tools.cloud_zephyr.tool_catalog({ query: "deploy" });
await tools.cloud_zephyr.get_tool_schema({ name: "deploy_github_repo" });
await tools.cloud_zephyr.invoke_tool({
  name: "deploy_github_repo",
  arguments: {
    githubRepo: "harifaka/house-hunt",
    branch: "feat/house-hunt-deploy-and-angelit",
    serviceName: "house-hunt",
    deploymentTarget: "remote",
    remoteWorkerId: "<active>",
    subdomain: "house-hunt",
    cloudflareZone: "tizedes.com",
    healthPath: "/infra/health",
    extraDockerNetworks: ["house-hunt-net"],
    envVars: {
      NODE_ENV: "production",
      DATABASE_URL: "postgres://house_hunt:<password>@house-hunt-db:5432/house_hunt",
      SESSION_SECRET: "<generated>",
      ANGELIT_HEALTH_URL: "http://angelit-mcp:8787/health",
      ZEPHYR_HEALTH_URL: "https://zephyr.tizedes.com/healthz",
      PUBLIC_URL: "https://tizedes.com",
      ZEPHYR_ZONE: "tizedes.com"
    }
  }
});
```

Then poll `get_deploy_status` until `succeeded` and verify:

```bash
curl -fsS https://house-hunt.tizedes.com/infra/health
opencode contract:verify
```

### Zero downtime

The runner builds the new image, removes the previous `zephyr-app-house-hunt`
container, and starts the replacement with `--restart unless-stopped`. The
database and MCP containers are untouched. If the new container fails its
healthcheck, redeploy the previous commit or use the Zephyr `rollback` action.

### Apex `https://tizedes.com`

The apex currently points at `public.r2.dev`. Serving House Hunt at the apex
requires **one** of:

1. **Traefik apex router** (recommended): keep the apex CNAME pointed at the
   Cloudflare tunnel (`2252b5bb-…cfargotunnel.com`) and set the router rule to
   `Host(\`house-hunt.tizedes.com\`) || Host(\`tizedes.com\`)` through the Zephyr
   project's Docker labels, then redeploy.
2. **Cloudflare redirect** from `tizedes.com/*` to
   `https://house-hunt.tizedes.com/$1` (301).

Both change production DNS/edge behaviour and require explicit confirmation.
After the change, verify TLS:

```bash
openssl s_client -connect tizedes.com:443 -servername tizedes.com </dev/null | openssl x509 -noout -subject -dates
curl -fsS https://tizedes.com/infra/health
```

---

## 4. Environment and secrets

`.env.infra` (gitignored, mode 0600) holds homeserver-only values:

| Variable | Required | Purpose |
| --- | --- | --- |
| `HOUSE_HUNT_DB_NAME` / `_USER` / `_PASSWORD` | yes | PostgreSQL container |
| `HOUSE_HUNT_DB_PORT` | no (default 55432) | Loopback port for backups |
| `SESSION_SECRET` | yes | Express session signing |
| `R2_*` | optional | Photo upload; without it uploads return 500 |
| `DEEPSEEK_API_KEY` | optional | Vision analysis |
| `ZEPHYR_REPO`, `ZEPHYR_HEALTH_URL`, `ZEPHYR_API_URL` | yes | Self-heal / registration |
| `PUBLIC_URL`, `CANONICAL_URL` | yes | Edge verification |

Production app secrets are passed through Zephyr's encrypted `envVars` payload;
they are never written to `opencode.jsonc`, git, or Angelit state.

**Never** store raw secrets in `angelit-mcp`; store the secret name and rotation
date only.

---

## 5. Backups, migrations and monitoring

### Backups

```bash
scripts/backup-house-hunt-db.sh
# -> infra-data/backups/house-hunt-YYYYMMDDTHHMMSSZ.dump
# retention: BACKUP_RETENTION_DAYS (default 14)
```

Recommended cron (homeserver):

```cron
15 2 * * * cd /path/to/house-hunt && scripts/backup-house-hunt-db.sh >> infra-data/backups/cron.log 2>&1
*/10 * * * * cd /path/to/house-hunt && scripts/agnol-sync.sh >> infra-data/agnol-sync.log 2>&1
```

Test a restore into a scratch database at least once per quarter.

### Migrations

Append `db/postgres/NNN_description.sql`; never edit an applied migration. Apply
through `start-infra.sh` or:

```bash
docker compose --env-file .env.infra -f docker-compose.infra.yml run --rm house-hunt-db-migrate
```

### Monitoring

- Zephyr probes `https://house-hunt.tizedes.com/infra/health` every 60 seconds.
- The aggregate reports `app`, `database`, `angelit`, `zephyr`, `edge`.
- `database` and `angelit` are critical; `zephyr` is informational unless
  `ZEPHYR_CRITICAL=true`.
- Zephyr raises Discord/Slack alerts after three consecutive degraded checks.
- `scripts/zephyr-register-services.mjs` also probes the Docker health status of
  the database and MCP directly and stores a receipt.

---

## 6. Pending tasks (also stored in `angelit-mcp`)

| ID | Task | Owner | Status |
| --- | --- | --- | --- |
| `independent-db-cutover` | Start `house-hunt-db` and switch `DATABASE_URL` from shared Postgres | database | pending |
| `angelit-start` | Start `angelit-mcp` and import `infra/agnol/seed-state.json` | mcp | pending |
| `env-secrets` | Provision R2 credentials and rotate production secrets | zephyr | pending |
| `webhooks` | Configure deploy + health webhooks (Discord/Slack/GitHub) | zephyr | pending |
| `backups` | Schedule nightly `pg_dump` and test a restore | database | pending |
| `cron` | Schedule `agnol-sync` and Zephyr health probe | agnol | pending |
| `apex-cutover` | Cut apex `tizedes.com` over to House Hunt (confirm first) | edge | pending |
| `map-saved-alerts-analytics` | Implement map view, saved alerts/filters and analytics | app | pending |

Store/update them with:

```bash
docker exec angelit-mcp python /app/server.py task-list
docker exec angelit-mcp python /app/server.py state-get agnol/sync
```

Or through the gated `angelit-mcp` MCP tools (`list_tasks`, `upsert_task`).

---

## 7. Verification checklist

- [ ] `npm run contract:verify` passes (81 implemented routes).
- [ ] `npm test` passes.
- [ ] `house-hunt-db` healthy; migration smoke query returns 1.
- [ ] `angelit-mcp` healthy; `health()` reports every plugin `ok: true`.
- [ ] Zephyr `/healthz` 200 and MCP catalogue reachable.
- [ ] `https://house-hunt.tizedes.com/infra/health` returns `status: ok`.
- [ ] Apex decision recorded; if cut over, `https://tizedes.com/infra/health` is `ok`.
- [ ] Deployment metadata and pending tasks present in `angelit-mcp`.
- [ ] No secret in `git status`, logs, or Angelit state.
