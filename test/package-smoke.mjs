import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import { mkdtempSync, mkdirSync, readFileSync, writeFileSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { resolve, join } from 'node:path';

const root = process.cwd();
const pkg = JSON.parse(readFileSync(join(root, 'package.json'), 'utf8'));
const hostVersions = ['0.2.3-alpha.4', '0.4.0-rc.1'];
assert.equal(pkg.engines.dsh, hostVersions.join(' || '));
const temp = mkdtempSync(join(tmpdir(), 'dsh-package-'));
const output = process.argv[2] ? resolve(process.argv[2]) : join(temp, 'artifacts');
mkdirSync(output, { recursive: true });
mkdirSync(join(temp, 'home'));
writeFileSync(join(temp, 'npmrc'), 'registry=https://registry.npmjs.org/\n');
const env = {
  PATH: process.env.PATH,
  HOME: join(temp, 'home'),
  DSH_HOME: join(temp, 'dsh'),
  DSH_TELEMETRY_MODE: 'DISABLED',
  npm_config_userconfig: join(temp, 'npmrc'),
  npm_config_cache: join(temp, 'cache'),
};
function run(command, args, cwd = root) {
  const result = spawnSync(command, args, {
    cwd,
    env,
    encoding: 'utf8',
    timeout: 240000,
    maxBuffer: 8 * 1024 * 1024,
  });
  if (result.error || result.status !== 0) {
    throw new Error(
      `${command} failed: ${result.error?.message ?? result.stderr ?? result.stdout}`,
    );
  }
  return result.stdout;
}

try {
  run('npm', ['pack', '--pack-destination', output]);
  const name = `${pkg.name.replace('@', '').replace('/', '-')}-${pkg.version}.tgz`;
  const archive = join(output, name);
  const entries = run('tar', ['-tzf', archive]).trim().split('\n');
  for (const path of [
    'package.json',
    'cordis.patch.yml',
    'README.md',
    'LICENSE',
    'dist/index.js',
    'dist/index.d.ts',
  ]) {
    assert.ok(entries.includes(`package/${path}`), `Missing packaged file: ${path}`);
  }
  assert.ok(
    entries.every((path) =>
      /^package\/(?:dist\/|package.json$|cordis.patch.yml$|README.md$|LICENSE$)/.test(path),
    ),
    'Unexpected packaged file',
  );
  const consumer = join(temp, 'consumer');
  mkdirSync(consumer);
  writeFileSync(join(consumer, 'package.json'), '{"private":true,"type":"module"}\n');
  run(
    'npm',
    ['install', '--ignore-scripts', '--strict-peer-deps', '--no-audit', '--no-fund', archive],
    consumer,
  );
  run(
    'node',
    [
      '--input-type=module',
      '-e',
      `
    import assert from 'node:assert/strict';
    import plugin, { apply } from '@traceroot-ai/deepseek-harness';
    assert.equal(typeof apply, 'function');
    assert.equal(plugin.name, 'traceroot');
  `,
    ],
    consumer,
  );
  for (const version of hostVersions) {
    const host = join(temp, `host-${version}`);
    env.DSH_HOME = join(temp, `dsh-${version}`);
    mkdirSync(host);
    run('npm', [
      'install',
      '--prefix',
      host,
      '--ignore-scripts',
      '--no-audit',
      '--no-fund',
      '--package-lock=false',
      '--save-exact',
      `@deepseek-ai/dsh@${version}`,
    ]);
    run('node', [join(root, 'test', 'host-lineage.mjs'), host, version]);
    const dsh = join(host, 'node_modules', '.bin', 'dsh');
    run(
      dsh,
      [
        'plugin',
        '--profile',
        'headless',
        'add',
        archive,
        '--strict-peer-dependencies',
        '--ignore-scripts',
      ],
      consumer,
    );
    const profile = JSON.parse(
      readFileSync(join(env.DSH_HOME, 'profiles', 'headless', 'package.json'), 'utf8'),
    );
    assert.ok(profile.dsh.profile.bundles.includes(pkg.name), 'DSH did not activate the bundle');
  }
  run('npm', ['publish', archive, '--dry-run', '--ignore-scripts', '--access', 'public']);
  writeFileSync(
    join(output, 'SHA256SUMS'),
    `${createHash('sha256').update(readFileSync(archive)).digest('hex')}  ${name}\n`,
  );
  console.log(
    `Package verified: ${name}; strict consumer import, DSH ${hostVersions.join(', ')} install and npm publish dry-run passed`,
  );
} finally {
  rmSync(temp, { recursive: true, force: true });
}
