#!/usr/bin/env node
/**
 * Register the live House Hunt infrastructure with Zephyr.
 *
 * The control plane's uptime monitor probes saved project profiles. House Hunt
 * is registered once as the `house-hunt` profile with healthPath
 * `/infra/health`; that endpoint fans out to PostgreSQL, angelit-mcp, Zephyr and
 * the edge. This script additionally probes the non-HTTP containers directly,
 * triggers a Zephyr health pass, and stores a receipt in angelit-mcp.
 *
 * Usage:
 *   node scripts/zephyr-register-services.mjs [--strict]
 *
 * No secret is printed. MCP_API_KEY is read from the environment or the
 * cloud-zephyr .env file and used only as a Bearer token.
 */

import fs from 'node:fs';
import path from 'node:path';
import { execFileSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const ROOT = path.resolve(__dirname, '..');
const STRICT = process.argv.includes('--strict');
const manifest = JSON.parse(fs.readFileSync(path.join(ROOT, 'infra/zephyr/infra.manifest.json'), 'utf8'));

const ZEPHYR_API_URL = (process.env.ZEPHYR_API_URL || 'https://zephyr.tizedes.com').replace(/\/+$/, '');
const PUBLIC_URL = (process.env.PUBLIC_URL || manifest.edge.apexUrl || 'https://tizedes.com').replace(/\/+$/, '');
const CANONICAL_URL = (process.env.CANONICAL_URL || manifest.edge.canonicalUrl || PUBLIC_URL).replace(/\/+$/, '');
const ZEPHYR_HEALTH_URL = process.env.ZEPHYR_HEALTH_URL || 'https://zephyr.tizedes.com/healthz';
const ENV_FILE = process.env.ZEPHYR_ENV_FILE || '/workspace/zephyr/.env';
const RECEIPT_PATH = path.join(ROOT, 'infra-data', 'zephyr-registration.json');

const results = [];
const warnings = [];

function parseEnvFile(file) {
  const values = {};
  if (!fs.existsSync(file)) return values;
  for (const line of fs.readFileSync(file, 'utf8').split(/\r?\n/)) {
    const match = line.match(/^\s*(?:export\s+)?([A-Za-z_][A-Za-z0-9_]*)\s*=\s*(.*)\s*$/);
    if (!match) continue;
    let value = match[2].trim();
    if ((value.startsWith('"') && value.endsWith('"')) || (value.startsWith("'") && value.endsWith("'"))) {
      value = value.slice(1, -1);
    }
    values[match[1]] = value;
  }
  return values;
}

function token() {
  if (process.env.MCP_API_KEY?.trim()) return process.env.MCP_API_KEY.trim();
  const values = parseEnvFile(ENV_FILE);
  return values.MCP_API_KEY?.trim();
}

async function checkHttp(name, url) {
  const started = Date.now();
  try {
    const response = await fetch(url, { signal: AbortSignal.timeout(5000) });
    let body = null;
    try {
      body = await response.json();
    } catch {
      body = null;
    }
    const entry = {
      name,
      type: 'http',
      url,
      ok: response.ok,
      status: response.status,
      latencyMs: Date.now() - started,
      bodyStatus: body?.status ?? null
    };
    results.push(entry);
    return entry;
  } catch (error) {
    const entry = { name, type: 'http', url, ok: false, error: error.message, latencyMs: Date.now() - started };
    results.push(entry);
    return entry;
  }
}

function checkDocker(name, container) {
  try {
    const status = execFileSync(
      'docker',
      ['inspect', '-f', '{{if .State.Health}}{{.State.Health.Status}}{{else}}{{.State.Status}}{{end}}', container],
      { encoding: 'utf8', stdio: ['ignore', 'pipe', 'pipe'] }
    ).trim();
    const entry = { name, type: 'docker', container, ok: status === 'healthy' || status === 'running', status };
    results.push(entry);
    return entry;
  } catch (error) {
    const entry = { name, type: 'docker', container, ok: false, error: error.message.split('\n')[0] };
    results.push(entry);
    return entry;
  }
}

function checkAngelitCli() {
  try {
    const raw = execFileSync(
      'docker',
      ['exec', manifest.components.find((c) => c.id === 'angelit-mcp').container, 'python', '/app/server.py', 'health'],
      { encoding: 'utf8', stdio: ['ignore', 'pipe', 'pipe'] }
    ).trim();
    const body = JSON.parse(raw);
    const entry = { name: 'angelit-cli', type: 'docker-exec', ok: body.status === 'ok', body };
    results.push(entry);
    return entry;
  } catch (error) {
    const entry = { name: 'angelit-cli', type: 'docker-exec', ok: false, error: error.message.split('\n')[0] };
    results.push(entry);
    return entry;
  }
}

async function zephyrApi(method, route, body) {
  const key = token();
  if (!key) throw new Error(`MCP_API_KEY not found in environment or ${ENV_FILE}`);
  const response = await fetch(`${ZEPHYR_API_URL}${route}`, {
    method,
    headers: {
      Authorization: `Bearer ${key}`,
      ...(body ? { 'Content-Type': 'application/json' } : {})
    },
    body: body ? JSON.stringify(body) : undefined,
    signal: AbortSignal.timeout(15000)
  });
  const text = await response.text();
  let payload;
  try {
    payload = text ? JSON.parse(text) : null;
  } catch {
    payload = null;
  }
  if (!response.ok) {
    throw new Error(`${method} ${route} -> HTTP ${response.status}: ${(payload && payload.error) || text.slice(0, 200)}`);
  }
  return payload;
}

async function main() {
  console.log(`[register] Zephyr API ${ZEPHYR_API_URL}`);

  // 1. Direct component probes.
  const db = manifest.components.find((component) => component.id === 'house-hunt-db');
  const mcp = manifest.components.find((component) => component.id === 'angelit-mcp');
  checkDocker('house-hunt-db', db.container);
  checkDocker('angelit-mcp', mcp.container);
  checkAngelitCli();

  const canonical = await checkHttp('app-canonical', `${CANONICAL_URL}/infra/health`);
  await checkHttp('app-apex', `${PUBLIC_URL}/infra/health`);
  const zephyr = await checkHttp('zephyr', ZEPHYR_HEALTH_URL);

  // 2. Confirm the Zephyr project profile and trigger a health pass.
  let profile = null;
  let probe = null;
  try {
    const projects = await zephyrApi('GET', '/api/projects');
    profile = (projects.projects || []).find((entry) => entry.serviceName === manifest.monitoring.projectProfile) || null;
    if (!profile) {
      warnings.push(`Zephyr has no saved profile for ${manifest.monitoring.projectProfile}; deploy it once to register the monitor.`);
    }
  } catch (error) {
    warnings.push(`Could not read Zephyr projects: ${error.message}`);
  }

  if (zephyr.ok) {
    try {
      probe = await zephyrApi('POST', '/api/health/probe', {});
    } catch (error) {
      warnings.push(`Could not trigger Zephyr health probe: ${error.message}`);
    }
  } else {
    warnings.push('Zephyr health is down; run scripts/zephyr-self-reinstall.sh before registering.');
  }

  // 3. Build and persist the receipt.
  const receipt = {
    registeredAt: new Date().toISOString(),
    project: manifest.project,
    owner: manifest.owner,
    zephyrApi: ZEPHYR_API_URL,
    canonicalUrl: `${CANONICAL_URL}/infra/health`,
    apexUrl: `${PUBLIC_URL}/infra/health`,
    profile: profile
      ? {
          serviceName: profile.serviceName,
          githubRepo: profile.githubRepo,
          branch: profile.branch,
          serviceUrl: profile.serviceUrl,
          healthPath: profile.healthPath
        }
      : null,
    probe: probe?.summary ?? null,
    components: results,
    warnings
  };

  fs.mkdirSync(path.dirname(RECEIPT_PATH), { recursive: true });
  fs.writeFileSync(RECEIPT_PATH, `${JSON.stringify(receipt, null, 2)}\n`, { mode: 0o644 });

  try {
    execFileSync(
      'docker',
      ['exec', mcp.container, 'python', '/app/server.py', 'state-set', 'zephyr/registration', JSON.stringify(receipt)],
      { stdio: ['ignore', 'ignore', 'pipe'] }
    );
  } catch (error) {
    warnings.push(`Could not persist receipt to angelit-mcp: ${error.message.split('\n')[0]}`);
  }

  for (const entry of results) {
    const detail = entry.ok ? 'OK' : 'FAIL';
    console.log(`[register] ${detail.padEnd(4)} ${entry.name.padEnd(16)} ${entry.url || entry.container || ''}${entry.status ? ` (${entry.status})` : ''}`);
  }
  for (const warning of warnings) console.warn(`[register] WARN ${warning}`);
  console.log(`[register] receipt: ${path.relative(ROOT, RECEIPT_PATH)}`);

  const criticalFailure = !canonical.ok || !zephyr.ok;
  if (STRICT && (criticalFailure || warnings.length > 0)) {
    process.exit(1);
  }
  if (criticalFailure) {
    console.warn('[register] one or more live endpoints are not healthy; receipt recorded for Agnol.');
  }
}

main().catch((error) => {
  console.error(`[register] ERROR ${error.message}`);
  process.exit(STRICT ? 1 : 0);
});
