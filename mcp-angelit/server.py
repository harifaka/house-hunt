#!/usr/bin/env python3
"""Angelit MCP — a persistent, self-extending FastMCP server.

Design goals
------------
* Durable state and tasks in SQLite under ``/data`` so container rebuilds never
  lose the Agnol homeserver backlog.
* Dynamic tool plugins: every ``*.py`` file in ``/app/dynamic_tools`` is imported
  at startup. A plugin can either expose ``register(mcp, store)`` or a
  ``TOOLS = [callable, ...]`` list. Angelit may therefore write new tools,
  rebuild the image, and the new capability appears on the next start.
* A tiny HTTP ``/health`` endpoint runs alongside the stdio MCP transport so the
  House Hunt ``/infra/health`` aggregate and Zephyr's uptime monitor can see it.
* A CLI mode (``python /app/server.py state-set ...``) lets shell scripts write
  deployment metadata without speaking the MCP protocol.

Transport: stdio by default (``docker exec -i angelit-mcp python /app/server.py``).
"""

from __future__ import annotations

import importlib.util
import json
import os
import sqlite3
import sys
import threading
import time
import traceback
from datetime import datetime, timezone
from http.server import BaseHTTPRequestHandler, ThreadingHTTPServer
from pathlib import Path
from typing import Any

from fastmcp import FastMCP

VERSION = "1.1.0"
STARTED_AT = time.time()

DATA_DIR = Path(os.environ.get("ANGELIT_DATA_DIR", "/data"))
DYNAMIC_TOOLS_DIR = Path(
    os.environ.get("ANGELIT_DYNAMIC_TOOLS_DIR", "/app/dynamic_tools")
)
DB_PATH = Path(os.environ.get("ANGELIT_DB_PATH", DATA_DIR / "angelit.db"))
HEALTH_PORT = int(os.environ.get("ANGELIT_HEALTH_PORT", "8787") or "0")

DATA_DIR.mkdir(parents=True, exist_ok=True)

PLUGIN_STATUS: list[dict[str, Any]] = []


def utc_now() -> str:
    return datetime.now(timezone.utc).isoformat(timespec="milliseconds").replace("+00:00", "Z")


def _json(value: Any) -> str:
    return json.dumps(value, ensure_ascii=False, separators=(",", ":"), default=str)


class Store:
    """Small, thread-safe SQLite store for key/value state, tasks and metadata."""

    def __init__(self, path: Path) -> None:
        self.path = path
        self._lock = threading.RLock()
        self._init()

    def _connect(self) -> sqlite3.Connection:
        conn = sqlite3.connect(self.path, timeout=30)
        conn.row_factory = sqlite3.Row
        conn.execute("PRAGMA journal_mode=WAL")
        conn.execute("PRAGMA busy_timeout=30000")
        conn.execute("PRAGMA foreign_keys=ON")
        return conn

    def _init(self) -> None:
        with self._lock, self._connect() as conn:
            conn.executescript(
                """
                CREATE TABLE IF NOT EXISTS kv (
                  key TEXT PRIMARY KEY,
                  value TEXT NOT NULL,
                  updated_at TEXT NOT NULL
                );
                CREATE TABLE IF NOT EXISTS tasks (
                  id TEXT PRIMARY KEY,
                  title TEXT NOT NULL,
                  status TEXT NOT NULL DEFAULT 'pending',
                  target TEXT,
                  created_at TEXT NOT NULL,
                  updated_at TEXT NOT NULL
                );
                CREATE TABLE IF NOT EXISTS meta (
                  key TEXT PRIMARY KEY,
                  value TEXT NOT NULL,
                  updated_at TEXT NOT NULL
                );
                CREATE INDEX IF NOT EXISTS idx_tasks_status ON tasks(status);
                CREATE INDEX IF NOT EXISTS idx_tasks_target ON tasks(target);
                """
            )

    # -- key/value state -------------------------------------------------
    def read_state(self, key: str) -> dict[str, Any]:
        with self._lock, self._connect() as conn:
            row = conn.execute("SELECT key, value, updated_at FROM kv WHERE key = ?", (key,)).fetchone()
        if row is None:
            return {"key": key, "found": False, "value": None, "updatedAt": None}
        try:
            value = json.loads(row["value"])
        except (TypeError, ValueError):
            value = row["value"]
        return {"key": row["key"], "found": True, "value": value, "updatedAt": row["updated_at"]}

    def write_state(self, key: str, value: Any) -> dict[str, Any]:
        now = utc_now()
        payload = _json(value)
        with self._lock, self._connect() as conn:
            conn.execute(
                """
                INSERT INTO kv (key, value, updated_at) VALUES (?, ?, ?)
                ON CONFLICT(key) DO UPDATE SET value = excluded.value, updated_at = excluded.updated_at
                """,
                (key, payload, now),
            )
        return {"ok": True, "key": key, "updatedAt": now}

    def delete_state(self, key: str) -> dict[str, Any]:
        with self._lock, self._connect() as conn:
            cur = conn.execute("DELETE FROM kv WHERE key = ?", (key,))
        return {"ok": cur.rowcount > 0, "key": key, "deleted": cur.rowcount > 0}

    def list_state(self, prefix: str | None = None) -> list[dict[str, Any]]:
        sql = "SELECT key, value, updated_at FROM kv"
        args: tuple[Any, ...] = ()
        if prefix:
            sql += " WHERE key LIKE ?"
            args = (f"{prefix}%",)
        sql += " ORDER BY key"
        with self._lock, self._connect() as conn:
            rows = conn.execute(sql, args).fetchall()
        out = []
        for row in rows:
            try:
                value = json.loads(row["value"])
            except (TypeError, ValueError):
                value = row["value"]
            out.append({"key": row["key"], "value": value, "updatedAt": row["updated_at"]})
        return out

    # -- tasks -----------------------------------------------------------
    def list_tasks(self, status: str | None = None) -> list[dict[str, Any]]:
        sql = "SELECT id, title, status, target, created_at, updated_at FROM tasks"
        args: tuple[Any, ...] = ()
        if status:
            sql += " WHERE status = ?"
            args = (status,)
        sql += " ORDER BY CASE status WHEN 'blocked' THEN 0 WHEN 'in_progress' THEN 1 WHEN 'pending' THEN 2 ELSE 3 END, updated_at DESC"
        with self._lock, self._connect() as conn:
            rows = conn.execute(sql, args).fetchall()
        return [dict(row) for row in rows]

    def upsert_task(self, task_id: str, title: str, status: str, target: str | None) -> dict[str, Any]:
        if not task_id:
            raise ValueError("id is required")
        if not title:
            raise ValueError("title is required")
        now = utc_now()
        with self._lock, self._connect() as conn:
            existing = conn.execute("SELECT created_at FROM tasks WHERE id = ?", (task_id,)).fetchone()
            created = existing["created_at"] if existing else now
            conn.execute(
                """
                INSERT INTO tasks (id, title, status, target, created_at, updated_at)
                VALUES (?, ?, ?, ?, ?, ?)
                ON CONFLICT(id) DO UPDATE SET
                  title = excluded.title,
                  status = excluded.status,
                  target = excluded.target,
                  updated_at = excluded.updated_at
                """,
                (task_id, title, status or "pending", target, created, now),
            )
            row = conn.execute("SELECT id, title, status, target, created_at, updated_at FROM tasks WHERE id = ?", (task_id,)).fetchone()
        return dict(row)

    # -- metadata --------------------------------------------------------
    def set_meta(self, key: str, value: Any) -> None:
        with self._lock, self._connect() as conn:
            conn.execute(
                "INSERT INTO meta (key, value, updated_at) VALUES (?, ?, ?) "
                "ON CONFLICT(key) DO UPDATE SET value = excluded.value, updated_at = excluded.updated_at",
                (key, _json(value), utc_now()),
            )

    def get_meta(self, key: str) -> Any:
        with self._lock, self._connect() as conn:
            row = conn.execute("SELECT value FROM meta WHERE key = ?", (key,)).fetchone()
        if row is None:
            return None
        try:
            return json.loads(row["value"])
        except (TypeError, ValueError):
            return row["value"]

    def counts(self) -> dict[str, int]:
        with self._lock, self._connect() as conn:
            kv = conn.execute("SELECT COUNT(*) AS n FROM kv").fetchone()["n"]
            tasks = conn.execute("SELECT COUNT(*) AS n FROM tasks").fetchone()["n"]
        return {"state": kv, "tasks": tasks}


STORE = Store(DB_PATH)

mcp = FastMCP(
    "angelit-mcp",
    instructions=(
        "Angelit persistent state, task backlog and dynamically loaded tools for the "
        "House Hunt orchestration. All calls are gated by opencode.jsonc permission rules."
    ),
)


# ---------------------------------------------------------------------------
# Core tools
# ---------------------------------------------------------------------------
@mcp.tool()
def health() -> dict[str, Any]:
    """Return server, storage and plugin health for Zephyr/Agnol monitoring."""
    return {
        "status": "ok",
        "version": VERSION,
        "uptimeSeconds": round(time.time() - STARTED_AT, 1),
        "dataDir": str(DATA_DIR),
        "dbPath": str(DB_PATH),
        "counts": STORE.counts(),
        "plugins": PLUGIN_STATUS,
    }


@mcp.tool()
def read_state(key: str) -> dict[str, Any]:
    """Read one persistent state record. Returns found=false when it does not exist."""
    return STORE.read_state(key)


@mcp.tool()
def write_state(key: str, value: Any) -> dict[str, Any]:
    """Create or overwrite any persistent state record with arbitrary JSON."""
    if not key:
        raise ValueError("key is required")
    return STORE.write_state(key, value)


@mcp.tool()
def delete_state(key: str) -> dict[str, Any]:
    """Delete a persistent state record."""
    return STORE.delete_state(key)


@mcp.tool()
def list_state(prefix: str | None = None) -> list[dict[str, Any]]:
    """List persistent state records, optionally filtered by key prefix."""
    return STORE.list_state(prefix)


@mcp.tool()
def list_tasks(status: str | None = None) -> list[dict[str, Any]]:
    """List the Agnol homeserver backlog, optionally filtered by status."""
    return STORE.list_tasks(status)


@mcp.tool()
def upsert_task(id: str, title: str, status: str, target: str | None = None) -> dict[str, Any]:
    """Create or update a task in the persistent backlog.

    status is free-form but the dashboard uses pending, in_progress, blocked, done.
    target identifies the owning surface, e.g. zephyr, agnol, database, mcp.
    """
    return STORE.upsert_task(id, title, status, target)


@mcp.tool()
def list_plugins() -> list[dict[str, Any]]:
    """List dynamically loaded tool plugins and any import errors."""
    return PLUGIN_STATUS


# ---------------------------------------------------------------------------
# Dynamic plugin loader
# ---------------------------------------------------------------------------
def load_dynamic_tools() -> None:
    """Import every plugin in the mounted dynamic_tools directory.

    A plugin may define ``register(mcp, store)`` (preferred) or ``TOOLS`` as a
    list of plain functions. Import failures are recorded and reported through
    list_plugins/health instead of crashing the whole server.
    """
    DYNAMIC_TOOLS_DIR.mkdir(parents=True, exist_ok=True)
    for path in sorted(DYNAMIC_TOOLS_DIR.glob("*.py")):
        if path.name.startswith("_"):
            continue
        mod_name = f"angelit_dynamic_{path.stem}"
        entry: dict[str, Any] = {"file": path.name, "module": mod_name, "tools": [], "ok": True}
        try:
            spec = importlib.util.spec_from_file_location(mod_name, path)
            if spec is None or spec.loader is None:
                raise RuntimeError("could not create import spec")
            module = importlib.util.module_from_spec(spec)
            sys.modules[mod_name] = module
            spec.loader.exec_module(module)

            registered: list[str] = []
            if callable(getattr(module, "register", None)):
                result = module.register(mcp, STORE)
                if isinstance(result, (list, tuple)):
                    registered.extend(str(item) for item in result)
            for name in getattr(module, "TOOLS", []) or []:
                if callable(name):
                    fn = name
                    mcp.tool()(fn)
                    registered.append(getattr(fn, "__name__", "tool"))
            entry["tools"] = registered
        except Exception as exc:  # noqa: BLE001 - a bad plugin must not kill the server
            entry["ok"] = False
            entry["error"] = f"{type(exc).__name__}: {exc}"
            entry["traceback"] = traceback.format_exc(limit=4)
        PLUGIN_STATUS.append(entry)


load_dynamic_tools()


# ---------------------------------------------------------------------------
# Optional HTTP health endpoint (runs beside stdio)
# ---------------------------------------------------------------------------
class _HealthHandler(BaseHTTPRequestHandler):
    def do_GET(self) -> None:  # noqa: N802 (http.server API)
        if self.path.split("?", 1)[0] not in ("/health", "/healthz", "/"):
            self.send_response(404)
            self.end_headers()
            return
        body = _json(
            {
                "status": "ok",
                "service": "angelit-mcp",
                "version": VERSION,
                "uptimeSeconds": round(time.time() - STARTED_AT, 1),
                "counts": STORE.counts(),
                "plugins": PLUGIN_STATUS,
            }
        ).encode("utf-8")
        self.send_response(200)
        self.send_header("Content-Type", "application/json")
        self.send_header("Content-Length", str(len(body)))
        self.end_headers()
        self.wfile.write(body)

    def log_message(self, *_args: Any) -> None:
        return


def start_health_server() -> None:
    if HEALTH_PORT <= 0:
        return
    server = ThreadingHTTPServer(("0.0.0.0", HEALTH_PORT), _HealthHandler)
    thread = threading.Thread(target=server.serve_forever, name="angelit-health", daemon=True)
    thread.start()


# ---------------------------------------------------------------------------
# CLI mode for shell automation
# ---------------------------------------------------------------------------
def _cli(argv: list[str]) -> int:
    if not argv or argv[0] in ("-h", "--help", "help"):
        print(
            "usage: server.py <command> [args]\n"
            "  health\n  migrate\n  plugins\n"
            "  state-get <key>\n  state-set <key> <json-or-string>\n"
            "  state-delete <key>\n  state-list [prefix]\n"
            "  task-list [status]\n  task-upsert <id> <title> <status> <target>",
            file=sys.stderr,
        )
        return 0 if argv else 2

    cmd, *rest = argv
    try:
        if cmd == "health":
            print(_json({"status": "ok", "version": VERSION, "counts": STORE.counts(), "plugins": PLUGIN_STATUS}))
        elif cmd == "migrate":
            STORE._init()
            print(_json({"ok": True, "dbPath": str(DB_PATH)}))
        elif cmd == "plugins":
            print(_json(PLUGIN_STATUS))
        elif cmd == "state-get" and len(rest) == 1:
            print(_json(STORE.read_state(rest[0])))
        elif cmd == "state-set" and len(rest) >= 2:
            key, raw = rest[0], rest[1]
            try:
                value = json.loads(raw)
            except (TypeError, ValueError):
                value = raw
            print(_json(STORE.write_state(key, value)))
        elif cmd == "state-delete" and len(rest) == 1:
            print(_json(STORE.delete_state(rest[0])))
        elif cmd == "state-list" and len(rest) <= 1:
            print(_json(STORE.list_state(rest[0] if rest else None)))
        elif cmd == "task-list" and len(rest) <= 1:
            print(_json(STORE.list_tasks(rest[0] if rest else None)))
        elif cmd == "task-upsert" and len(rest) >= 4:
            print(_json(STORE.upsert_task(rest[0], rest[1], rest[2], " ".join(rest[3:]) or None)))
        else:
            print(f"unknown or incomplete command: {cmd}", file=sys.stderr)
            return 2
    except Exception as exc:  # noqa: BLE001
        print(_json({"ok": False, "error": f"{type(exc).__name__}: {exc}"}), file=sys.stderr)
        return 1
    return 0


def main() -> None:
    if len(sys.argv) > 1:
        raise SystemExit(_cli(sys.argv[1:]))
    start_health_server()
    mcp.run()


if __name__ == "__main__":
    main()
