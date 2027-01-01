import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import fs from 'node:fs';
import { tmpdir } from 'node:os';
import { delimiter, join } from 'node:path';
import { test } from 'node:test';

const root = join(import.meta.dirname, '..');
const smoke = join(import.meta.dirname, 'package-smoke.mjs');

function run(t, version, change = () => {}) {
  const dir = fs.mkdtempSync(join(tmpdir(), 'dsh-smoke-'));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  const pkg = JSON.parse(fs.readFileSync(join(root, 'package.json'), 'utf8'));
  pkg.version = version;
  delete pkg.scripts.prepack;
  change(pkg, dir);
  fs.writeFileSync(join(dir, 'package.json'), JSON.stringify(pkg));
  for (const file of ['README.md', 'LICENSE', 'cordis.patch.yml']) {
    fs.copyFileSync(join(root, file), join(dir, file));
  }
  fs.mkdirSync(join(dir, 'dist'));
  fs.writeFileSync(join(dir, 'dist/index.d.ts'), '');
  fs.writeFileSync(
    join(dir, 'dist/index.js'),
    "export function apply() {} export default { name: 'traceroot' };",
  );
  fs.symlinkSync(join(import.meta.dirname, 'fixtures/package-command.mjs'), join(dir, 'npm'));
  const output = join(dir, 'artifacts');
  const result = spawnSync(process.execPath, [smoke, output], {
    cwd: dir,
    env: { ...process.env, PATH: dir + delimiter + process.env.PATH, TMPDIR: dir },
    encoding: 'utf8',
    timeout: 30000,
  });
  assert.ifError(result.error);
  const log = join(dir, 'published');
  if (fs.existsSync(log)) assert.fail('smoke attempted publish: ' + fs.readFileSync(log, 'utf8'));
  return { ...result, output };
}

for (const [state, version] of [
  ['published', '0.1.0'],
  ['unpublished', '99.0.0'],
]) {
  test(`package smoke passes for the ${state} version without publishing`, (t) => {
    const { status, stderr, output } = run(t, version);
    assert.equal(status, 0, stderr);
    const name = `traceroot-ai-deepseek-harness-${version}.tgz`;
    const digest = createHash('sha256')
      .update(fs.readFileSync(join(output, name)))
      .digest('hex');
    assert.equal(fs.readFileSync(join(output, 'SHA256SUMS'), 'utf8'), `${digest}  ${name}\n`);
  });
}

test('package smoke rejects broken exports', (t) => {
  const result = run(t, '0.1.0', (pkg) => {
    pkg.exports['.'].import = './dist/missing.js';
  });
  assert.equal(result.status, 1);
  assert.match(result.stderr, /ERR_MODULE_NOT_FOUND.*missing\.js/);
});

test('package smoke rejects a missing packaged file', (t) => {
  const result = run(t, '0.1.0', (pkg) => {
    pkg.files = pkg.files.filter((file) => file !== 'cordis.patch.yml');
  });
  assert.equal(result.status, 1);
  assert.match(result.stderr, /Missing packaged file: cordis\.patch\.yml/);
});

test('package smoke propagates host installation failure', (t) => {
  const result = run(t, '0.1.0', (_, dir) => fs.writeFileSync(join(dir, 'fail-host'), ''));
  assert.equal(result.status, 1);
  assert.match(result.stderr, /host install failed/);
});
