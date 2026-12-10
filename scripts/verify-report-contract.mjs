#!/usr/bin/env node
/**
 * Deterministic, dependency-free verifier for REPORT_CONTRACT.md and
 * report-contract.schema.json.
 *
 * Checks:
 *   1. Every implemented contract route exists in app.js / src/routes/*.js.
 *   2. Every Express route is documented in the contract.
 *   3. Every :path parameter is declared with a type.
 *   4. Every req.query.* key is documented (or global).
 *   5. Every x-example validates against its JSON Schema definition.
 *
 * Exit code 0 = pass, 1 = fail, 2 = setup error.
 */

import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const ROOT = path.resolve(__dirname, '..');
const CONTRACT_PATH = path.join(ROOT, 'report-contract.schema.json');
const ROUTES_DIR = path.join(ROOT, 'src', 'routes');

const errors = [];
const notes = [];

function fail(message) {
  errors.push(message);
}

function normalizePath(value) {
  let result = value.replace(/\/+/g, '/');
  if (!result.startsWith('/')) result = `/${result}`;
  if (result.length > 1) result = result.replace(/\/+$/, '');
  return result || '/';
}

function joinPath(prefix, routePath) {
  if (routePath === '/') return normalizePath(prefix);
  return normalizePath(`${prefix === '/' ? '' : prefix}${routePath}`);
}

function read(file) {
  return fs.readFileSync(file, 'utf8');
}

function scanActualRoutes() {
  const actual = new Map();
  const appSource = read(path.join(ROOT, 'app.js'));

  const appRoutePattern = /app\.(get|post|put|delete)\(\s*'([^']+)'/g;
  for (const match of appSource.matchAll(appRoutePattern)) {
    const key = `${match[1].toUpperCase()} ${normalizePath(match[2])}`;
    actual.set(key, { file: 'app.js', path: normalizePath(match[2]) });
  }

  const mounts = [];
  const mountPattern = /app\.use\(\s*'([^']+)'\s*,\s*require\(\s*'\.\/src\/routes\/([^']+)'\s*\)\s*\)/g;
  for (const match of appSource.matchAll(mountPattern)) {
    mounts.push({ prefix: match[1], module: match[2] });
  }

  if (mounts.length === 0) {
    throw new Error('No app.use router mounts found in app.js');
  }

  for (const mount of mounts) {
    const file = path.join(ROUTES_DIR, `${mount.module}.js`);
    if (!fs.existsSync(file)) {
      fail(`Mounted router ${mount.module} has no source file at ${path.relative(ROOT, file)}`);
      continue;
    }
    const source = read(file);
    const routePattern = /router\.(get|post|put|delete)\(\s*'([^']+)'/g;
    let found = 0;
    for (const match of source.matchAll(routePattern)) {
      found += 1;
      const fullPath = joinPath(mount.prefix, match[2]);
      const key = `${match[1].toUpperCase()} ${fullPath}`;
      actual.set(key, { file: `src/routes/${mount.module}.js`, path: fullPath });
    }
    if (found === 0) {
      fail(`Mounted router ${mount.module}.js exposes no routes`);
    }
  }

  return actual;
}

// --- minimal JSON Schema validator -----------------------------------------
function resolveRef(root, ref) {
  if (!ref.startsWith('#/')) throw new Error(`Unsupported $ref ${ref}`);
  return ref
    .slice(2)
    .split('/')
    .reduce((current, segment) => current && current[segment.replace(/~1/g, '/').replace(/~0/g, '~')], root);
}

function typeOf(value) {
  if (value === null) return 'null';
  if (Array.isArray(value)) return 'array';
  if (Number.isInteger(value)) return 'integer';
  return typeof value;
}

function matchesType(expected, value) {
  const actual = typeOf(value);
  if (expected === 'number') return actual === 'number' || actual === 'integer';
  if (expected === 'integer') return actual === 'integer';
  if (expected === 'object') return actual === 'object';
  return actual === expected;
}

function validate(root, schema, value, at = '$') {
  const local = [];
  if (!schema || typeof schema !== 'object') return local;

  if (schema.$ref) {
    const target = resolveRef(root, schema.$ref);
    if (!target) {
      local.push(`${at}: unresolved $ref ${schema.$ref}`);
      return local;
    }
    return validate(root, target, value, at);
  }

  if (schema.oneOf) {
    const results = schema.oneOf.map((option) => validate(root, option, value, at));
    const validCount = results.filter((result) => result.length === 0).length;
    if (validCount !== 1) {
      local.push(`${at}: expected exactly one oneOf branch to match, matched ${validCount}`);
    }
    return local;
  }

  if (schema.anyOf) {
    const results = schema.anyOf.map((option) => validate(root, option, value, at));
    if (!results.some((result) => result.length === 0)) {
      local.push(`${at}: no anyOf branch matched`);
    }
    return local;
  }

  if (schema.const !== undefined && value !== schema.const) {
    local.push(`${at}: expected const ${JSON.stringify(schema.const)}`);
  }

  if (schema.type !== undefined) {
    const types = Array.isArray(schema.type) ? schema.type : [schema.type];
    if (!types.some((type) => matchesType(type, value))) {
      local.push(`${at}: expected type ${types.join('|')}, got ${typeOf(value)}`);
      return local;
    }
  }

  if (schema.enum && !schema.enum.includes(value)) {
    local.push(`${at}: value ${JSON.stringify(value)} is not in enum`);
  }

  if (typeof value === 'string') {
    if (schema.minLength !== undefined && value.length < schema.minLength) {
      local.push(`${at}: shorter than ${schema.minLength}`);
    }
    if (schema.maxLength !== undefined && value.length > schema.maxLength) {
      local.push(`${at}: longer than ${schema.maxLength}`);
    }
    if (schema.pattern && !new RegExp(schema.pattern).test(value)) {
      local.push(`${at}: does not match ${schema.pattern}`);
    }
    if (schema.format === 'date-time' && !/^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}(?:\.\d+)?Z$/.test(value)) {
      local.push(`${at}: expected ISO-8601 UTC date-time`);
    }
    if (schema.format === 'uuid' && !/^[0-9a-f]{8}-[0-9a-f]{4}-[1-5][0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/i.test(value)) {
      local.push(`${at}: expected UUID`);
    }
  }

  if (typeof value === 'number') {
    if (schema.minimum !== undefined && value < schema.minimum) local.push(`${at}: below minimum ${schema.minimum}`);
    if (schema.maximum !== undefined && value > schema.maximum) local.push(`${at}: above maximum ${schema.maximum}`);
  }

  if (Array.isArray(value) && schema.items) {
    value.forEach((item, index) => local.push(...validate(root, schema.items, item, `${at}[${index}]`)));
  }

  if (value && typeof value === 'object' && !Array.isArray(value)) {
    for (const required of schema.required || []) {
      if (!(required in value)) local.push(`${at}: missing required property ${required}`);
    }
    if (schema.properties) {
      for (const [name, childSchema] of Object.entries(schema.properties)) {
        if (name in value) local.push(...validate(root, childSchema, value[name], `${at}.${name}`));
      }
    }
    if (schema.additionalProperties === false && schema.properties) {
      for (const name of Object.keys(value)) {
        if (!(name in schema.properties)) local.push(`${at}: unexpected property ${name}`);
      }
    } else if (schema.additionalProperties && typeof schema.additionalProperties === 'object') {
      for (const [name, child] of Object.entries(value)) {
        if (schema.properties && name in schema.properties) continue;
        local.push(...validate(root, schema.additionalProperties, child, `${at}.${name}`));
      }
    }
  }

  return local;
}

// --- main -------------------------------------------------------------------
function main() {
  if (!fs.existsSync(CONTRACT_PATH)) {
    console.error(`Missing ${path.relative(ROOT, CONTRACT_PATH)}`);
    process.exit(2);
  }

  let contract;
  try {
    contract = JSON.parse(read(CONTRACT_PATH));
  } catch (error) {
    console.error(`Invalid JSON in report-contract.schema.json: ${error.message}`);
    process.exit(2);
  }

  const declared = contract['x-route-contract'];
  if (!Array.isArray(declared) || declared.length === 0) {
    console.error('report-contract.schema.json has no x-route-contract array');
    process.exit(2);
  }

  let actual;
  try {
    actual = scanActualRoutes();
  } catch (error) {
    console.error(error.message);
    process.exit(2);
  }

  const implemented = declared.filter((route) => route.status === 'implemented');
  const planned = declared.filter((route) => route.status === 'planned');
  const declaredKeys = new Set(implemented.map((route) => `${route.method} ${normalizePath(route.path)}`));

  for (const key of declaredKeys) {
    if (!actual.has(key)) fail(`Contract route is not implemented: ${key}`);
  }
  for (const key of actual.keys()) {
    if (!declaredKeys.has(key)) fail(`Express route is missing from the contract: ${key}`);
  }

  for (const route of implemented) {
    const key = `${route.method} ${normalizePath(route.path)}`;
    const pathParams = [...route.path.matchAll(/:([A-Za-z0-9_]+)/g)].map((match) => match[1]);
    const declaredParams = new Set((route.params || []).filter((param) => param.in === 'path').map((param) => param.name));
    for (const name of pathParams) {
      if (!declaredParams.has(name)) fail(`${key}: path parameter :${name} is not declared`);
    }
    for (const name of declaredParams) {
      if (!pathParams.includes(name)) fail(`${key}: contract declares unused path parameter :${name}`);
    }
    for (const param of route.params || []) {
      if (!param.type) fail(`${key}: parameter ${param.name} has no type`);
      if (param.required === undefined) fail(`${key}: parameter ${param.name} has no required flag`);
    }
  }

  // Query parameter scan: every req.query.* key must be documented somewhere.
  const documentedQuery = new Set((contract['x-global-query'] || []).map((param) => param.name));
  for (const route of declared) {
    for (const param of route.query || []) documentedQuery.add(param.name);
  }
  const queryFiles = [path.join(ROOT, 'app.js'), ...fs.readdirSync(ROUTES_DIR).map((file) => path.join(ROUTES_DIR, file))];
  for (const file of queryFiles) {
    if (!fs.existsSync(file) || !file.endsWith('.js')) continue;
    const source = read(file);
    for (const match of source.matchAll(/req\.query\.([A-Za-z0-9_]+)/g)) {
      if (!documentedQuery.has(match[1])) {
        fail(`${path.relative(ROOT, file)} reads undocumented query parameter req.query.${match[1]}`);
      }
    }
  }

  // Examples must validate against their declared $defs.
  for (const example of contract['x-examples'] || []) {
    const target = contract.$defs && contract.$defs[example.schema];
    if (!target) {
      fail(`Example references unknown schema ${example.schema}`);
      continue;
    }
    const result = validate(contract, target, example.value, `example:${example.schema}`);
    for (const message of result) fail(message);
  }

  // All $refs must resolve.
  const seen = new Set();
  function walk(node) {
    if (!node || typeof node !== 'object' || seen.has(node)) return;
    seen.add(node);
    if (typeof node.$ref === 'string') {
      if (!resolveRef(contract, node.$ref)) fail(`Unresolved $ref ${node.$ref}`);
    }
    for (const child of Object.values(node)) walk(child);
  }
  walk(contract.$defs || {});

  notes.push(`implemented routes: ${implemented.length}`);
  notes.push(`planned routes: ${planned.length}`);
  notes.push(`actual Express routes: ${actual.size}`);
  notes.push(`documented query parameters: ${[...documentedQuery].sort().join(', ')}`);

  for (const note of notes) console.log(`INFO  ${note}`);

  if (errors.length > 0) {
    for (const error of errors) console.error(`FAIL  ${error}`);
    console.error(`\nContract verification failed with ${errors.length} error(s).`);
    process.exit(1);
  }

  console.log('\nPASS  REPORT_CONTRACT.md and report-contract.schema.json match every implemented route.');
}

main();
