# Dynamic Angelit tools

Every `*.py` file here is imported by `mcp-angelit/server.py` at startup.

Preferred plugin contract:

```python
def register(mcp, store):
    @mcp.tool()
    def my_tool(arg: str) -> dict:
        """Catalogue description."""
        store.write_state("my_tool/last", {"arg": arg})
        return {"ok": True}
    return ["my_tool"]
```

`TOOLS = [fn, ...]` is also supported for stateless functions. After adding or
editing a plugin, rebuild/restart:

```bash
docker compose --env-file .env.infra -f docker-compose.infra.yml up -d --build angelit-mcp
docker exec angelit-mcp python /app/server.py plugins
```

A failing plugin is reported by `list_plugins`/`health` and does not crash the
server.
