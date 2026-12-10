"""Example Angelit dynamic tool plugin.

Drop a ``*.py`` file into ``mcp-angelit/dynamic_tools/`` and rebuild the
container:

    docker compose up -d --build angelit-mcp

The loader imports the module on startup. Prefer ``register(mcp, store)`` so the
plugin can use the shared persistent store. ``TOOLS = [fn, ...]`` is also
supported for stateless functions.
"""

from __future__ import annotations

from datetime import datetime, timezone
from typing import Any


def register(mcp, store) -> list[str]:
    @mcp.tool()
    def house_hunt_backlog_summary() -> dict[str, Any]:
        """Summarise the Agnol backlog stored by angelit-mcp."""
        tasks = store.list_tasks()
        counts: dict[str, int] = {}
        for task in tasks:
            counts[task["status"]] = counts.get(task["status"], 0) + 1
        return {
            "total": len(tasks),
            "byStatus": counts,
            "next": [task for task in tasks if task["status"] in ("blocked", "in_progress", "pending")][:10],
        }

    @mcp.tool()
    def record_deployment(service: str, url: str, commit: str = "", notes: str = "") -> dict[str, Any]:
        """Record a deployment in persistent state for the Agnol dashboard."""
        key = f"deployments/{service}"
        state = store.read_state(key)
        history = (state.get("value") or {}).get("history", []) if state.get("found") else []
        entry = {
            "url": url,
            "commit": commit,
            "notes": notes,
            "at": datetime.now(timezone.utc).isoformat(timespec="seconds").replace("+00:00", "Z"),
        }
        history = ([entry] + history)[:25]
        store.write_state(key, {"service": service, "url": url, "latest": entry, "history": history})
        return {"ok": True, "key": key, "entry": entry}

    return ["house_hunt_backlog_summary", "record_deployment"]
