const { execFileSync } = require('node:child_process');
const path = require('node:path');

const ROOT = path.resolve(__dirname, '..');

describe('REPORT_CONTRACT.md', () => {
  test('every implemented route and parameter matches the contract', () => {
    const output = execFileSync('node', [path.join(ROOT, 'scripts/verify-report-contract.mjs')], {
      cwd: ROOT,
      encoding: 'utf8'
    });
    expect(output).toContain('PASS');
    expect(output).toContain('implemented routes: 83');
  }, 20000);
});
