#!/usr/bin/env node
/**
 * Minimal stdio -> Streamable HTTP bridge for the gated cloud-zephyr MCP server.
 *
 * OpenCode starts this as a local MCP server. The bridge keeps the API key out
 * of opencode.jsonc: it reads MCP_API_KEY from the environment or from the
 * cloud-zephyr checkout's .env file. Only newline-delimited JSON-RPC is relayed;
 * the remote server remains the source of truth for the gateway tool schemas.
 */
import { readFileSync } from "node:fs";
import { homedir } from "node:os";
import { join } from "node:path";
import readline from "node:readline";

const DEFAULT_URL = "https://zephyr.tizedes.com/mcp";

function parseEnvFile(path) {
  const values = {};
  let text;
  try {
    text = readFileSync(path, "utf8");
  } catch {
    return values;
  }
  for (const line of text.split(/\r?\n/)) {
    const match = line.match(/^\s*(?:export\s+)?([A-Za-z_][A-Za-z0-9_]*)\s*=\s*(.*)\s*$/);
    if (match === null) {
      continue;
    }
    let value = match[2].trim();
    if (
      (value.startsWith('"') && value.endsWith('"')) ||
      (value.startsWith("'") && value.endsWith("'"))
    ) {
      value = value.slice(1, -1);
    }
    values[match[1]] = value;
  }
  return values;
}

function resolveToken() {
  if (process.env.MCP_API_KEY?.trim()) {
    return process.env.MCP_API_KEY.trim();
  }
  const candidates = [
    process.env.CLOUD_ZEPHYR_ENV_FILE,
    "/workspace/zephyr/.env",
    join(homedir(), ".config", "opencode", "cloud-zephyr.env"),
  ].filter((value) => typeof value === "string" && value.length > 0);
  for (const path of candidates) {
    const values = parseEnvFile(path);
    if (values.MCP_API_KEY?.trim()) {
      return values.MCP_API_KEY.trim();
    }
  }
  return undefined;
}

const url = process.env.CLOUD_ZEPHYR_MCP_URL?.trim() || DEFAULT_URL;
const token = resolveToken();
if (token === undefined) {
  console.error(
    "cloud-zephyr-mcp: MCP_API_KEY was not found in the environment or a known .env file.",
  );
  process.exit(1);
}

let sessionId;

function writeMessage(value) {
  const serialized = typeof value === "string" ? value : JSON.stringify(value);
  process.stdout.write(`${serialized}\n`);
}

function requestId(message) {
  if (Array.isArray(message)) {
    return null;
  }
  const id = message?.id;
  return id === undefined ? null : id;
}

async function forward(message) {
  const headers = {
    "Content-Type": "application/json",
    Accept: "application/json, text/event-stream",
    Authorization: `Bearer ${token}`,
  };
  if (sessionId !== undefined) {
    headers["Mcp-Session-Id"] = sessionId;
  }

  let response;
  try {
    response = await fetch(url, {
      method: "POST",
      headers,
      body: JSON.stringify(message),
    });
  } catch (error) {
    if (requestId(message) !== null) {
      writeMessage({
        jsonrpc: "2.0",
        id: requestId(message),
        error: {
          code: -32000,
          message: `cloud-zephyr MCP is unreachable: ${error instanceof Error ? error.message : String(error)}`,
        },
      });
    }
    return;
  }

  const responseSession = response.headers.get("mcp-session-id");
  if (responseSession !== null && responseSession.length > 0) {
    sessionId = responseSession;
  }

  const body = await response.text();
  const contentType = (response.headers.get("content-type") ?? "").toLowerCase();

  if (response.ok) {
    if (body.trim().length === 0) {
      return;
    }
    if (contentType.includes("text/event-stream")) {
      for (const line of body.split(/\r?\n/)) {
        if (!line.startsWith("data:")) {
          continue;
        }
        const data = line.slice(5).trim();
        if (data.length === 0 || data === "[DONE]") {
          continue;
        }
        try {
          JSON.parse(data);
          writeMessage(data);
        } catch {
          // Ignore SSE comments and non-JSON keepalive frames.
        }
      }
      return;
    }
    try {
      const parsed = JSON.parse(body);
      if (Array.isArray(parsed)) {
        for (const item of parsed) {
          writeMessage(item);
        }
      } else {
        writeMessage(parsed);
      }
    } catch {
      if (requestId(message) !== null) {
        writeMessage({
          jsonrpc: "2.0",
          id: requestId(message),
          error: { code: -32000, message: `Invalid JSON from cloud-zephyr: ${body.slice(0, 300)}` },
        });
      }
    }
    return;
  }

  if (requestId(message) === null) {
    return;
  }
  let detail = body.trim();
  try {
    const parsed = JSON.parse(body);
    if (typeof parsed?.error === "string") {
      detail = parsed.error;
    }
  } catch {
    // Keep the raw body when it is not JSON.
  }
  writeMessage({
    jsonrpc: "2.0",
    id: requestId(message),
    error: {
      code: -32000,
      message: `cloud-zephyr HTTP ${response.status}: ${detail.slice(0, 500) || "request failed"}`,
    },
  });
}

let chain = Promise.resolve();
const input = readline.createInterface({ input: process.stdin, crlfDelay: Infinity });

input.on("line", (line) => {
  const trimmed = line.trim();
  if (trimmed.length === 0) {
    return;
  }
  let message;
  try {
    message = JSON.parse(trimmed);
  } catch {
    writeMessage({
      jsonrpc: "2.0",
      id: null,
      error: { code: -32700, message: "Parse error in stdio bridge." },
    });
    return;
  }
  chain = chain.then(() => forward(message)).catch((error) => {
    const id = requestId(message);
    if (id !== null) {
      writeMessage({
        jsonrpc: "2.0",
        id,
        error: {
          code: -32000,
          message: error instanceof Error ? error.message : String(error),
        },
      });
    }
  });
});

input.on("close", () => {
  chain.finally(() => process.exit(0));
});
