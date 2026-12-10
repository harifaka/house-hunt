# House Hunt Workspace Rules

## Model lock

- Use plain `deepseek/deepseek-v4.1-flash` only. No Pro variant, no fast-mode toggle.
- The alias is defined in `opencode.jsonc` and points at the provider's
  `deepseek-flash` model.

## Gated execution

- `bash`, `edit`, `webfetch` and every MCP namespace are gated with `ask`.
- Never invoke Zephyr or `angelit-mcp` implicitly. Call tools by name only when
  the task requires them.
- If Zephyr is missing or unhealthy, run `scripts/zephyr-self-reinstall.sh` with
  gated approval before retrying.

## Zephyr ownership

- The app, `house-hunt-db`, `angelit-mcp`, the `tizedes.com` edge and the Agnol
  sync hooks are owned by Zephyr through `infra/zephyr/infra.manifest.json`.
- Production deploy: `zephyr.deploy_github_repo` with
  `deploymentTarget: "remote"`, `healthPath: "/infra/health"`.
- Do not change the apex `tizedes.com` record without explicit confirmation.

## Contract first

- `REPORT_CONTRACT.md` and `report-contract.schema.json` are authoritative.
- Run `npm run contract:verify` before every deploy.
- New UI filters or report columns must be added to the contract before code.

## Data and secrets

- The runtime database is PostgreSQL when `DATABASE_URL` is set; Cloudflare D1 is
  the legacy fallback.
- `angelit-mcp` stores state in `/data/angelit.db`; never store raw secrets there.
- Do not print or commit `.env`, tokens, passwords or MCP keys.

## Verification

```bash
npm run contract:verify
npm test
npm run lint
bash -n scripts/*.sh
python3 -m py_compile mcp-angelit/server.py mcp-angelit/dynamic_tools/*.py
```
