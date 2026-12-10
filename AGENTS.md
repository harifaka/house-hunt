# House Hunt Workspace Rules

House Hunt is a **simple web service**. Keep this repository focused on the
application, its report contract and its database schema. Infrastructure,
Angelit, deployment orchestration, DNS/TLS and monitoring live in
**Cloud Zephyr** (`harifaka/cloud-zephyr`).

## Application

- Node.js/Express/EJS service. `npm start`, `npm test`, `npm run lint`.
- Data layer: PostgreSQL when `DATABASE_URL` is set; Cloudflare D1 fallback.
- Schema: `db/postgres/001_init.sql` (applied on startup / by Zephyr).
- Image storage: Cloudflare R2 (`R2_*`); optional for local runs.

## Contract first

- `REPORT_CONTRACT.md` and `report-contract.schema.json` are authoritative.
- Run `npm run contract:verify` before every deploy.
- New UI filters or report columns must be added to the contract before code.

## Infrastructure lives in Zephyr

- Do not add Docker Compose infra, Angelit MCP code, OpenCode agent/skills,
  deployment scripts, DNS hooks or homeserver sync code to this repository.
- Production: Zephyr deploy with `healthPath: "/infra/health"` and a
  Zephyr-provisioned or independent PostgreSQL `DATABASE_URL`.
- The independent `house-hunt-db`, `angelit-mcp`, `start-infra.sh`,
  `docker-compose.infra.yml` and `HOMESERVER_AGNOL_SYNC.md` are owned by Zephyr.

## Secrets

- Never print or commit `.env`, tokens, passwords or database URLs.
