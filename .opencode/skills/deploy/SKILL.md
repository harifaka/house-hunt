---
name: deploy
description: Zero-downtime deployment of House Hunt to https://tizedes.com through the gated Zephyr MCP, DNS/SSL verification, Cloud Zephyr ↔ Agnol homeserver synchronization, and the Zephyr self-reinstall protocol.
---

# Deploy skill

## Ownership model

Zephyr owns everything:

- **App**: `zephyr-app-house-hunt` (home-server runner, rolling replacement).
- **Database**: `house-hunt-db` (standalone PostgreSQL container).
- **MCP**: `angelit-mcp` (persistent state + dynamic tools).
- **Edge**: `https://tizedes.com` and `https://house-hunt.tizedes.com` through
  Cloudflare + Traefik.
- **Sync hooks**: `scripts/agnol-sync.sh`, `scripts/zephyr-register-services.mjs`.
- **Manifest**: `infra/zephyr/infra.manifest.json`.

All of the above are monitored through one Zephyr project profile whose
`healthPath` is `/infra/health`. That endpoint reports the app, PostgreSQL,
`angelit-mcp`, Zephyr itself and the edge configuration.

## Gated Zephyr invocation

1. `tools.cloud_zephyr.tool_catalog({ query: "deploy" })`
2. `tools.cloud_zephyr.get_tool_schema({ name: "deploy_github_repo" })`
3. `tools.cloud_zephyr.invoke_tool({ name: "deploy_github_repo", arguments })`

Never call a legacy direct tool name. Never guess argument shapes.

## Required deployment arguments

```jsonc
{
  "githubRepo": "harifaka/house-hunt",
  "branch": "feat/house-hunt-deploy-and-angelit",
  "serviceName": "house-hunt",
  "deploymentTarget": "remote",
  "remoteWorkerId": "<active worker id from get_deploy_status>",
  "subdomain": "house-hunt",
  "cloudflareZone": "tizedes.com",
  "healthPath": "/infra/health",
  "extraDockerNetworks": ["house-hunt-net"],
  "envVars": {
    "NODE_ENV": "production",
    "DATABASE_URL": "postgres://house_hunt:<password>@house-hunt-db:5432/house_hunt",
    "SESSION_SECRET": "<generated>",
    "ANGELIT_HEALTH_URL": "http://angelit-mcp:8787/health",
    "ZEPHYR_HEALTH_URL": "https://zephyr.tizedes.com/healthz",
    "PUBLIC_URL": "https://tizedes.com",
    "ZEPHYR_ZONE": "tizedes.com"
  }
}
```

Pass secrets only inside `envVars`; never echo them.

## Zero-downtime sequence

1. Run `npm run contract:verify` and `npm test`.
2. Ensure `house-hunt-db` and `angelit-mcp` are healthy:
   `./scripts/start-infra.sh` (confirm first).
3. Deploy; the runner builds the new image, removes the old container and starts
   the replacement with `--restart unless-stopped`.
4. Poll `get_deploy_status` until `succeeded`.
5. Verify `curl -fsS https://house-hunt.tizedes.com/infra/health` and the apex
   `https://tizedes.com/infra/health` after the DNS/edge step.
6. On failure, roll back with the Zephyr service `rollback` action or redeploy the
   previous commit.

## DNS / SSL / apex

- Zephyr creates the `house-hunt.tizedes.com` CNAME to the Cloudflare tunnel.
- The apex `tizedes.com` currently points at `public.r2.dev`. To serve House Hunt
  at the apex, either:
  - point the apex CNAME at the same tunnel and add an apex Host rule to the
    Traefik router (`Host(\`house-hunt.tizedes.com\`) || Host(\`tizedes.com\`)`), or
  - create a Cloudflare redirect from apex to `https://house-hunt.tizedes.com`.
- Changing the apex record requires explicit confirmation. Verify SSL with
  `openssl s_client -connect tizedes.com:443 -servername tizedes.com` or
  `curl -vI https://tizedes.com`.

## Zephyr self-reinstall protocol

Trigger it when any of these is true:

- `tool_catalog` fails or returns no Zephyr tools.
- `https://zephyr.tizedes.com/healthz` is not 200.
- A named Zephyr call fails with a transport/5xx error.

Steps:

1. Stop the failed operation.
2. Request gated `bash` approval.
3. Run `scripts/zephyr-self-reinstall.sh` (it checks health, pulls the checkout,
   rebuilds the Zephyr compose stack on the homeserver, and waits for health).
4. Re-fetch `tool_catalog`; only then retry the original call.
5. Record the incident with `angelit-mcp.write_state("incidents/zephyr/<timestamp>", …)`.

## Agnol synchronization

- `scripts/agnol-sync.sh` records the deployment URL, commit, component health and
  pending tasks in `angelit-mcp`.
- `HOMESERVER_AGNOL_SYNC.md` is the architecture document; update it after every
  deployment.
- Pending tasks live in Angelit state under `pending/*` and in the `tasks` table.

## Pre-deploy checklist

- [ ] `npm run contract:verify` passes for every implemented route.
- [ ] `npm test` passes.
- [ ] PostgreSQL migration applied and `house-hunt-db` healthy.
- [ ] `angelit-mcp` healthy on `/health` port 8787.
- [ ] Zephyr health 200 and MCP catalogue reachable.
- [ ] No secrets in git or logs.
- [ ] User confirmed the deploy and any apex DNS change.
