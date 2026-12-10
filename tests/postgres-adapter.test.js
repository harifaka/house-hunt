const {
  rewritePlaceholders,
  rewriteUpserts,
  compile
} = require('../src/database-pg');
const fs = require('node:fs');
const path = require('node:path');

describe('PostgreSQL adapter SQL compatibility', () => {
  test('ships the migration inside the Docker build context', () => {
    const dockerignore = fs.readFileSync(path.join(__dirname, '..', '.dockerignore'), 'utf8');
    const patterns = dockerignore
      .split(/\r?\n/)
      .map((line) => line.trim())
      .filter((line) => line && !line.startsWith('#'));
    expect(patterns).not.toContain('db');
    expect(fs.existsSync(path.join(__dirname, '..', 'db', 'postgres', '001_init.sql'))).toBe(true);
  });

  test('rewrites ? placeholders to positional parameters', () => {
    expect(rewritePlaceholders('SELECT * FROM houses WHERE id = ? AND name = ?')).toBe(
      'SELECT * FROM houses WHERE id = $1 AND name = $2'
    );
  });

  test('ignores question marks inside quoted strings', () => {
    expect(rewritePlaceholders("SELECT '?' AS mark, id FROM houses WHERE id = ?")).toBe(
      "SELECT '?' AS mark, id FROM houses WHERE id = $1"
    );
  });

  test('rewrites INSERT OR REPLACE into an upsert with the right conflict target', () => {
    const sql = 'INSERT OR REPLACE INTO answers (house_id, question_id, option_id, notes) VALUES (?, ?, ?, ?)';
    const rewritten = rewriteUpserts(sql);
    expect(rewritten).toContain('ON CONFLICT (house_id, question_id)');
    expect(rewritten).toContain('option_id = EXCLUDED.option_id');
    expect(rewritten).toContain('notes = EXCLUDED.notes');
  });

  test('rewrites INSERT OR IGNORE into DO NOTHING', () => {
    const rewritten = rewriteUpserts("INSERT OR IGNORE INTO settings (key, value) VALUES ('language', 'hu')");
    expect(rewritten).toContain('ON CONFLICT DO NOTHING');
  });

  test('compile returns values unchanged and text translated', () => {
    const result = compile('UPDATE houses SET updated_at = datetime(\'now\') WHERE id = ?', ['abc']);
    expect(result.text).toBe('UPDATE houses SET updated_at = NOW() WHERE id = $1');
    expect(result.values).toEqual(['abc']);
  });

  test('rewrites the dynamic datetime retention modifier', () => {
    const result = compile(
      "DELETE FROM audit_logs WHERE created_at < datetime('now', '-' || ? || ' days')",
      [30]
    );
    expect(result.text).toContain('NOW() - ($1::text || \' days\')::interval');
    expect(result.values).toEqual([30]);
  });
});
