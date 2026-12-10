---
name: develop
description: Self-extending MCP engineering for angelit-mcp — author new tools, overwrite server.py, persist arbitrary state in /data, rebuild the container and verify hot-loaded plugins.
---

# Develop skill

Angelit is allowed to extend itself. The capability is deliberate, but every
write and every rebuild is gated by `opencode.jsonc`.

## Where code lives

| Path | Mounted at | Behaviour |
| --- | --- | --- |
| `mcp-angelit/server.py` | `/app/server.py` (baked into image) | Core state/task tools, plugin loader, health server, CLI |
| `mcp-angelit/dynamic_tools/*.py` | `/app/dynamic_tools` (bind mount) | Imported at startup; hot-swappable |
| `mcp-data/` | `/data` (bind mount) | SQLite state, tasks, metadata; survives rebuilds |

## Add a tool

1. Create `mcp-angelit/dynamic_tools/<name>.py`.
2. Prefer the registration contract:

   ```python
   def register(mcp, store):
       @mcp.tool()
       def my_tool(arg: str) -> dict:
           """One-line description used by the MCP catalogue."""
           store.write_state("my_tool/last", {"arg": arg})
           return {"ok": True}
       return ["my_tool"]
   ```

   `TOOLS = [fn, ...]` also works for stateless functions.
3. Rebuild:
   ```bash
   docker compose --env-file .env.infra -f docker-compose.infra.yml up -d --build angelit-mcp
   ```
4. Verify:
   ```bash
   docker exec angelit-mcp python /app/server.py plugins
   curl -fsS http://127.0.0.1:8787/health   # only if the port is published
   ```

Because `dynamic_tools` is a bind mount, a plugin edit only needs a container
restart. A `server.py` change needs `--build`.

## Overwrite server.py safely

- Keep the `Store` schema backward compatible; add tables with
  `CREATE TABLE IF NOT EXISTS`.
- Keep the stdio entrypoint (`python /app/server.py`) unchanged so the
  `docker exec -i` MCP registration keeps working.
- Run `python -m py_compile mcp-angelit/server.py` before rebuilding.
- Rebuild and check `health()` / `list_plugins()`.
- If a plugin fails to import, the server records the error and keeps running; fix
  the file, then restart.

## State rules

- `write_state(key, value)` may create or overwrite **any** record.
- Use namespaced keys: `deployments/<service>`, `pending/<topic>`,
  `incidents/zephyr/<timestamp>`, `contract/<version>`.
- Values are arbitrary JSON; never store raw secrets.
- `upsert_task(id, title, status, target)` is the backlog; `target` is one of
  `zephyr`, `agnol`, `database`, `mcp`, `app`, `edge`.
- CLI equivalents:
  ```bash
  docker exec angelit-mcp python /app/server.py state-list pending
  docker exec angelit-mcp python /app/server.py task-list
  ```

## Self-modification audit

Before committing a self-extension:

- [ ] `python -m py_compile mcp-angelit/server.py mcp-angelit/dynamic_tools/*.py`
- [ ] Rebuild succeeds.
- [ ] `health()` reports every plugin `ok: true`.
- [ ] The new tool is callable through the gated `angelit-mcp` MCP server.
- [ ] No secret is written into `/data` or the plugin source.
- [ ] Commit message: `feat(mcp): <capability>`.
