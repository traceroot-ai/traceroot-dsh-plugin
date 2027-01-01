#!/usr/bin/env node
import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { existsSync, mkdirSync, symlinkSync, writeFileSync } from 'node:fs';
import { basename, delimiter, dirname, join } from 'node:path';

const [, command, ...args] = process.argv;
const fixture = dirname(command);
const name = '@traceroot-ai/deepseek-harness';

if (basename(command) === 'dsh') {
  assert.equal(args[0], 'plugin');
  assert.ok(args.includes('add'));
  const profile = join(process.env.DSH_HOME, 'profiles', 'headless');
  mkdirSync(profile, { recursive: true });
  writeFileSync(
    join(profile, 'package.json'),
    JSON.stringify({ dsh: { profile: { bundles: [name] } } }),
  );
} else if (args.includes('publish')) {
  writeFileSync(join(fixture, 'published'), JSON.stringify(args));
  if (args.some((arg) => arg.endsWith('-0.1.0.tgz'))) process.exitCode = 1;
} else if (args[0] === 'pack') {
  process.env.PATH = process.env.PATH.split(delimiter).slice(1).join(delimiter);
  execFileSync('npm', [...args, '--offline'], { stdio: 'inherit' });
} else {
  assert.equal(args[0], 'install');
  if (args.includes('--prefix')) {
    assert.match(args.at(-1), /^@deepseek-ai\/dsh@/);
    if (existsSync(join(fixture, 'fail-host'))) throw new Error('host install failed');
    const bin = join(args[args.indexOf('--prefix') + 1], 'node_modules', '.bin');
    mkdirSync(bin, { recursive: true });
    symlinkSync(import.meta.filename, join(bin, 'dsh'));
  } else {
    assert.ok(args.includes('--strict-peer-deps'));
    const dest = join('node_modules', name);
    mkdirSync(dest, { recursive: true });
    execFileSync('tar', ['-xzf', args.at(-1), '-C', dest, '--strip-components=1']);
  }
}
