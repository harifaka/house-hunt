/**
 * PostgreSQL adapter for the standalone house-hunt-db container.
 *
 * The application was originally written against the Cloudflare D1 HTTP API,
 * which exposes a synchronous-looking `prepare(sql).get/all/run` surface. This
 * module keeps that surface while talking to a real PostgreSQL pool, so the
 * express routes do not need to change.
 *
 * Compatibility shims:
 *   - `?` placeholders are rewritten to `$1..$n`.
 *   - `datetime('now')` becomes `NOW()`.
 *   - `INSERT OR REPLACE` / `INSERT OR IGNORE` become `ON CONFLICT` upserts.
 *   - transactions use a dedicated pooled client via AsyncLocalStorage.
 *
 * Set DATABASE_URL=postgres://user:pass@house-hunt-db:5432/house_hunt to enable.
 * Without DATABASE_URL the original D1 adapter is used unchanged.
 */

const { AsyncLocalStorage } = require('node:async_hooks');
const fs = require('node:fs');
const path = require('node:path');
const { Pool } = require('pg');

const transactionScope = new AsyncLocalStorage();
const SCHEMA_PATH = path.join(__dirname, '..', 'db', 'postgres', '001_init.sql');

// Tables whose INSERT OR REPLACE needs an explicit conflict target.
const CONFLICT_TARGETS = {
  settings: ['key'],
  answers: ['house_id', 'question_id'],
  image_descriptions: ['image_hash'],
  houses: ['id'],
  scraped_properties: ['id'],
  city_info: ['id', 'city_name'],
  property_reports: ['id'],
  ai_reports: ['id'],
  house_images: ['id'],
  energy_calculations: ['id'],
  heating_calculations: ['id'],
  window_door_templates: ['id'],
  energy_item_templates: ['id'],
  audit_logs: ['id']
};

let pool = null;
let sharedConnection = null;

function isPostgresConfigured() {
  return typeof process.env.DATABASE_URL === 'string' && process.env.DATABASE_URL.trim() !== '';
}

function getPool() {
  if (pool) return pool;
  if (!isPostgresConfigured()) {
    throw new Error('DATABASE_URL is not configured.');
  }
  pool = new Pool({
    connectionString: process.env.DATABASE_URL,
    max: Number(process.env.PG_POOL_MAX || 10),
    idleTimeoutMillis: 30_000,
    connectionTimeoutMillis: Number(process.env.PG_CONNECT_TIMEOUT_MS || 10_000),
    ssl: process.env.PGSSL === 'true' || process.env.DATABASE_SSL === 'true'
      ? { rejectUnauthorized: false }
      : undefined
  });
  pool.on('error', (error) => {
    console.error('[database-pg] idle client error:', error.message);
  });
  return pool;
}

function normalizeValue(value) {
  if (value === undefined) return null;
  return value;
}

function normalizeParams(params) {
  const flat = params.length === 1 && Array.isArray(params[0]) ? params[0] : params;
  return flat.map(normalizeValue);
}

/** Rewrite `?` placeholders while ignoring question marks inside quoted text. */
function rewritePlaceholders(sql) {
  let output = '';
  let index = 0;
  let quote = null;
  for (let i = 0; i < sql.length; i++) {
    const char = sql[i];
    if (quote) {
      output += char;
      if (char === quote) {
        if (sql[i + 1] === quote) {
          output += sql[i + 1];
          i++;
        } else {
          quote = null;
        }
      }
      continue;
    }
    if (char === "'" || char === '"') {
      quote = char;
      output += char;
      continue;
    }
    if (char === '?') {
      index += 1;
      output += `$${index}`;
      continue;
    }
    output += char;
  }
  return output;
}

function parseInsertColumns(columnList) {
  return columnList
    .split(',')
    .map((column) => column.trim().replace(/^"|"$/g, ''))
    .filter(Boolean);
}

/**
 * Rewrite SQLite's INSERT OR REPLACE / INSERT OR IGNORE into PostgreSQL's
 * ON CONFLICT form. The VALUES tail is kept intact, including multiline
 * statements and a trailing semicolon.
 */
function rewriteUpserts(sql) {
  const replaced = sql.replace(
    /INSERT\s+OR\s+REPLACE\s+INTO\s+([A-Za-z_][A-Za-z0-9_]*)\s*\(([^)]+)\)\s*(VALUES[\s\S]*?)(;?\s*)$/i,
    (_match, table, columns, valuesAndTail, semicolon) => {
      const columnNames = parseInsertColumns(columns);
      const target = (CONFLICT_TARGETS[table] || [columnNames[0]]).filter((name) => columnNames.includes(name));
      const conflict = target.length > 0 ? target : [columnNames[0]];
      const updates = columnNames
        .filter((name) => !conflict.includes(name))
        .map((name) => `${name} = EXCLUDED.${name}`);
      const action = updates.length > 0 ? `DO UPDATE SET ${updates.join(', ')}` : 'DO NOTHING';
      const tail = valuesAndTail.replace(/;\s*$/, '');
      return `INSERT INTO ${table} (${columns}) ${tail} ON CONFLICT (${conflict.join(', ')}) ${action}${semicolon || ''}`;
    }
  );

  return replaced.replace(
    /INSERT\s+OR\s+IGNORE\s+INTO\s+([A-Za-z_][A-Za-z0-9_]*)\s*\(([^)]+)\)\s*(VALUES[\s\S]*?)(;?\s*)$/i,
    (_match, table, columns, valuesAndTail, semicolon) => {
      const tail = valuesAndTail.replace(/;\s*$/, '');
      return `INSERT INTO ${table} (${columns}) ${tail} ON CONFLICT DO NOTHING${semicolon || ''}`;
    }
  );
}

/**
 * Translate SQLite date functions. `datetime('now')` becomes NOW(); the logger's
 * retention query uses a dynamic modifier, which PostgreSQL needs as an
 * explicit interval expression.
 */
function rewriteSqliteDialect(sql) {
  return sql
    .replace(
      /datetime\s*\(\s*'now'\s*,\s*'-'\s*\|\|\s*\?\s*\|\|\s*'\s*days'\s*\)/gi,
      "(NOW() - (?::text || ' days')::interval)"
    )
    .replace(/datetime\s*\(\s*'now'\s*\)/gi, 'NOW()');
}

function compile(sql, params) {
  const text = rewritePlaceholders(rewriteSqliteDialect(rewriteUpserts(sql)));
  return { text, values: normalizeParams(params) };
}

class PgStatement {
  constructor(connection, sql) {
    this.connection = connection;
    this.sql = sql;
  }

  async _query(...params) {
    const { text, values } = compile(this.sql, params);
    const executor = transactionScope.getStore() || getPool();
    return executor.query(text, values);
  }

  async get(...params) {
    const result = await this._query(...params);
    return result.rows[0];
  }

  async all(...params) {
    const result = await this._query(...params);
    return result.rows;
  }

  async run(...params) {
    const result = await this._query(...params);
    return { changes: result.rowCount || 0, lastInsertRowid: null };
  }
}

class PgConnection {
  prepare(sql) {
    return new PgStatement(this, sql);
  }

  async exec(sql) {
    const executor = transactionScope.getStore() || getPool();
    await executor.query(rewriteSqliteDialect(rewriteUpserts(sql)));
  }

  async transaction(callback) {
    if (transactionScope.getStore()) return callback(this);

    const client = await getPool().connect();
    try {
      await client.query('BEGIN');
      await transactionScope.run(client, async () => {
        await callback(this);
      });
      await client.query('COMMIT');
    } catch (error) {
      try {
        await client.query('ROLLBACK');
      } catch {
        // Preserve the original error.
      }
      throw error;
    } finally {
      client.release();
    }
  }

  async close() {
    // The shared pool is intentionally kept alive for the process lifetime.
  }
}

async function getPgDb() {
  if (!sharedConnection) sharedConnection = new PgConnection();
  return sharedConnection;
}

async function initPgDb() {
  const db = await getPgDb();
  const schema = fs.readFileSync(SCHEMA_PATH, 'utf8');
  await db.exec(schema);
  return db;
}

module.exports = {
  getPgDb,
  initPgDb,
  isPostgresConfigured,
  rewritePlaceholders,
  rewriteUpserts,
  compile
};
