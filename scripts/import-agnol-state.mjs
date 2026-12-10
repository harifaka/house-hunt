#!/usr/bin/env node
/**
 * Import the committed Agnol seed into the persistent angelit-mcp store.
 *
 * Runs on the Agnol homeserver after start-infra.sh has made the container
 * healthy. Idempotent: state is overwritten and tasks are upserted.
 */

import fs from 'node:fs';
import path from 'node:path';
import { execFileSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const ROOT = path.resolve(__dirname, '..');
const SEED = path.join(ROOT, 'infra', 'agnol', 'seed-state.json');
const CONTAINER = process.env.MCP_CONTAINER || 'angelit-mcp';
const LOCAL = process.argv.includes('--local');
const LOCAL_DATA_DIR = process.env.ANGELIT_DATA_DIR || path.join(ROOT, 'mcp-data');

function cli(...args) {
  if (LOCAL) {
    return execFileSync('python3', [path.join(ROOT, 'mcp-angelit', 'server.py'), ...args], {
      encoding: 'utf8',
      stdio: ['ignore', 'pipe', 'pipe'],
      env: {
        ...process.env,
        ANGELIT_DATA_DIR: LOCAL_DATA_DIR,
        ANGELIT_DYNAMIC_TOOLS_DIR: path.join(ROOT, 'mcp-angelit', 'dynamic_tools'),
        ANGELIT_HEALTH_PORT: '0'
      }
    }).trim();
  }
  return execFileSync('docker', ['exec', CONTAINER, 'python', '/app/server.py', ...args], {
    encoding: 'utf8',
    stdio: ['ignore', 'pipe', 'pipe']
  }).trim();
}

const seed = JSON.parse(fs.readFileSync(SEED, 'utf8'));

cli('state-set', 'deployments/house-hunt', JSON.stringify(seed.deployment));
cli('state-set', 'agnol/sync', JSON.stringify({
  syncedAt: new Date().toISOString(),
  source: 'Cloud Zephyr',
  target: 'Agnol homeserver',
  deployment: seed.deployment
}));
cli('state-set', 'pending/backlog', JSON.stringify(seed.tasks));

for (const task of seed.tasks) {
  cli('task-upsert', task.id, task.title, task.status, task.target);
}

console.log(`[agnol-import] ${seed.tasks.length} tasks and deployment metadata stored in ${CONTAINER}`);
