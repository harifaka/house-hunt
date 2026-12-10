---
name: review
description: Strict contract verification, type/lint checks, security and gating audit, and pre-deploy validation of every House Hunt route and parameter against REPORT_CONTRACT.md.
---

# Review skill

## Commands

```bash
npm run contract:verify     # route/parameter parity against report-contract.schema.json
npm test                    # Jest suite (D1 emulator)
npm run lint                # ESLint
node --check app.js         # syntax gate
python -m py_compile mcp-angelit/server.py mcp-angelit/dynamic_tools/*.py
bash -n scripts/start-infra.sh scripts/zephyr-self-reinstall.sh scripts/agnol-sync.sh
```

All four must pass before deployment. `contract:verify` exits non-zero on any
missing, extra or undocumented route.

## Contract review

For every surface in `REPORT_CONTRACT.md`:

1. Confirm the **method + path** exists in `app.js` / `src/routes/*.js`.
2. Confirm each `:param` is declared with a type, validation rule and default.
3. Confirm each query parameter is read by the handler and serialised exactly once.
4. Confirm the response shape is described in `report-contract.schema.json`
   (`$defs` for House, Answer, Group, Report, Error, Pagination, FilterState).
5. Flag planned-but-unimplemented surfaces (map view, saved alerts/filters) as
   `status: planned`; they must not be presented as live.

## Security and gating audit

- `opencode.jsonc` must keep `"bash": "ask"`, `"mcp_*": "ask"`, `"edit": "ask"`.
- No MCP tool is called at module load or in a fire-and-forget path.
- Zephyr and Angelit calls are always preceded by an explicit user approval.
- No secret is logged or committed. `git diff --cached` must be scanned for
  `API_KEY`, `SECRET`, `PASSWORD`, `TOKEN`, `postgres://`.
- SQL is parameterised; no template interpolation of request values.
- Uploads validate MIME type and size; R2 credentials stay server-side.
- The app never trusts `req.query`/`req.body` without bounds checks.

## Parameter parity checks

- Frontend links must use the same names as the backend: `lang`, `house`,
  `w`, plus the canonical filter names once implemented (`q`, `city`,
  `minPrice`, `maxPrice`, `minSize`, `maxSize`, `rooms`, `type`, `sort`, `page`,
  `pageSize`, `view`).
- `?lang=hu|en` is the only global parameter; it persists in the session.
- Report endpoints accept ISO-8601 UTC timestamps and return ISO-8601 UTC.
- Money is integer HUF; `asking_price` is nullable.

## Pre-deploy report

Produce a short table:

| Check | Result | Evidence |
| --- | --- | --- |
| contract:verify | PASS/FAIL | command output |
| tests | PASS/FAIL | count |
| lint | PASS/FAIL | count |
| gating audit | PASS/FAIL | files inspected |
| secrets scan | PASS/FAIL | patterns |
| DB migration | PASS/FAIL | psql output |
| health `/infra/health` | PASS/FAIL | status code |

Do not deploy with any FAIL. If a check cannot run in this environment (for
example no Docker socket), mark it `BLOCKED` and state why; do not mark it PASS.
