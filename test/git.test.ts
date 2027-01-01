import assert from 'node:assert/strict';
import { ChildProcess, execFileSync } from 'node:child_process';
import { once } from 'node:events';
import {
  chmodSync,
  existsSync,
  mkdirSync,
  mkdtempSync,
  readdirSync,
  realpathSync,
  rmSync,
  writeFileSync,
} from 'node:fs';
import { createServer } from 'node:http';
import { tmpdir } from 'node:os';
import { delimiter, isAbsolute, join, resolve } from 'node:path';
import { test } from 'node:test';
import { gunzipSync } from 'node:zlib';
import { InMemorySpanExporter, SimpleSpanProcessor } from '@opentelemetry/sdk-trace-base';
import { resolveConfig } from '../src/config.js';
import { normalizeGitHubRepo, readGitMetadata } from '../src/git.js';
import { apply } from '../src/index.js';
import { createOtelRuntime } from '../src/otlp.js';
import { DshTraceBridge } from '../src/tracer.js';
import type { CordisContext, DshSession, DshSessionEvent } from '../src/types.js';

const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));
const localFs = () => ({
  processPathFromHostPath: (p: string) => (isAbsolute(p) ? resolve(p) : undefined),
});
const makeCtx = (services: Record<string, unknown>): CordisContext => ({
  get: (name: string) => services[name],
  on: () => () => {},
  effect: () => () => {},
});

function initRepo(remoteUrl?: string): { dir: string; sha: string } {
  const dir = realpathSync(mkdtempSync(join(tmpdir(), 'dsh-git-')));
  const git = (args: string[]) =>
    execFileSync('git', args, { cwd: dir, stdio: ['ignore', 'pipe', 'ignore'], encoding: 'utf8' });
  git(['init']);
  git(['config', 'user.email', 'test@example.com']);
  git(['config', 'user.name', 'Test']);
  if (remoteUrl) git(['remote', 'add', 'origin', remoteUrl]);
  writeFileSync(join(dir, 'f.txt'), 'v1\n');
  git(['add', 'f.txt']);
  git(['commit', '-m', 'init']);
  return { dir, sha: git(['rev-parse', 'HEAD']).trim() };
}

function makeBridge(ctx?: CordisContext) {
  const exporter = new InMemorySpanExporter();
  const runtime = createOtelRuntime(
    resolveConfig({}, { TRACEROOT_ENABLED: 'true', TRACEROOT_API_KEY: 'fixture' }),
    new SimpleSpanProcessor(exporter),
  );
  return { exporter, runtime, bridge: new DshTraceBridge(runtime, true, ctx) };
}

async function runTurn(
  bridge: DshTraceBridge,
  session: DshSession,
  turn: number,
  seq: number,
  ms = 0,
) {
  bridge.onSessionEvent(session, { seq, time: seq * 100, type: 'turn/start', data: { turn } });
  if (ms > 0) await sleep(ms);
  bridge.onSessionEvent(session, {
    seq: seq + 1,
    time: seq * 100 + ms,
    type: 'turn/end',
    data: { turn },
  });
}

async function withFakeGit(script: string, run: () => Promise<void>) {
  const binDir = realpathSync(mkdtempSync(join(tmpdir(), 'dsh-fake-git-')));
  const gitPath = join(binDir, 'git');
  writeFileSync(gitPath, script, 'utf8');
  chmodSync(gitPath, 0o755);
  const prevPath = process.env.PATH;
  process.env.PATH = `${binDir}${delimiter}${prevPath ?? ''}`;
  try {
    await run();
  } finally {
    if (prevPath === undefined) delete process.env.PATH;
    else process.env.PATH = prevPath;
    rmSync(binDir, { recursive: true, force: true });
  }
}

async function waitForPids(pidDir: string, count: number): Promise<number[]> {
  for (let i = 0; i < 100; i++) {
    const entries = readdirSync(pidDir);
    if (entries.length >= count) return entries.map(Number);
    await sleep(15);
  }
  assert.fail(`expected ${count} pid files in ${pidDir}`);
}

async function assertPidsDead(pids: number[], maxMs = 500) {
  const deadline = Date.now() + maxMs;
  while (Date.now() < deadline) {
    const alive = pids.filter((pid) => {
      try {
        process.kill(pid, 0);
        return true;
      } catch {
        return false;
      }
    });
    if (alive.length === 0) return;
    await sleep(15);
  }
  assert.fail(`processes still alive after ${maxMs}ms: ${pids.join(', ')}`);
}

test('normalizeGitHubRepo accepts only github.com HTTPS/SSH remotes and strips credentials', () => {
  const cases: Array<[string, string | undefined]> = [
    ['https://github.com/acme/repo', 'acme/repo'],
    ['https://github.com/acme/repo.git', 'acme/repo'],
    ['https://GITHUB.COM:443/acme/repo/', 'acme/repo'],
    ['https://user:ghp_secret@github.com/acme/foo.js.git', 'acme/foo.js'],
    ['git@github.com:acme/repo.git', 'acme/repo'],
    ['git@GITHUB.COM:acme/.github.git', 'acme/.github'],
    ['ssh://git@github.com/acme/repo.git', 'acme/repo'],
    ['ssh://user:secret@github.com:22/acme/repo.git', 'acme/repo'],
    ['http://github.com/acme/repo.git', undefined],
    ['git://github.com/acme/repo.git', undefined],
    ['file:///tmp/acme/repo.git', undefined],
    ['https://github.com.evil.com/acme/repo.git', undefined],
    ['https://evil-github.com/acme/repo.git', undefined],
    ['https://sub.github.com/acme/repo.git', undefined],
    ['https://github.com@evil.com/acme/repo.git', undefined],
    ['git@github.com.evil.com:acme/repo.git', undefined],
    ['ssh://github.com@evil.com/acme/repo.git', undefined],
    ['https://gitlab.com/acme/repo.git', undefined],
    ['https://github.com:8443/acme/repo.git', undefined],
    ['https://github.com/acme/repo/../other', undefined],
    ['https://github.com/acme/repo.git?token=secret', undefined],
    ['https://github.com/acme/repo\\evil', undefined],
  ];
  for (const [input, expected] of cases) assert.equal(normalizeGitHubRepo(input), expected, input);
});

test('resolves per turn across commits, changed directories, insteadOf, and DSH 0.4.0/0.2.3 contracts', async () => {
  const repoA = initRepo('gh:acme/alpha.git');
  const repoB = initRepo('git@github.com:acme/beta.git');
  const fakeHome = realpathSync(mkdtempSync(join(tmpdir(), 'dsh-git-home-')));
  writeFileSync(join(fakeHome, '.gitconfig'), '[url "git@github.com:"]\n\tinsteadOf = gh:\n');
  const prevHome = process.env.HOME;
  process.env.HOME = fakeHome;
  let cwd = repoA.dir;

  const { exporter, bridge } = makeBridge(
    makeCtx({ fs: localFs(), workingDirectory: { get: () => cwd, host: () => undefined } }),
  );
  const b023 = makeBridge(
    makeCtx({
      fs: localFs(),
      workingDirectory: { get: () => repoB.dir, environment: () => undefined },
    }),
  );
  try {
    const session = { id: 'turns', header: { origin: undefined, cwd: repoA.dir } };
    await runTurn(bridge, session, 1, 1, 120);
    writeFileSync(join(repoA.dir, 'f.txt'), 'v2\n');
    execFileSync('git', ['commit', '-am', 'v2'], { cwd: repoA.dir, stdio: 'ignore' });
    const shaA2 = execFileSync('git', ['rev-parse', 'HEAD'], {
      cwd: repoA.dir,
      encoding: 'utf8',
    }).trim();
    await runTurn(bridge, session, 2, 3, 120);
    cwd = repoB.dir;
    await runTurn(bridge, session, 3, 5, 120);
    assert.deepEqual(
      exporter
        .getFinishedSpans()
        .map((s) => [s.attributes['traceroot.git.repo'], s.attributes['traceroot.git.ref']]),
      [
        ['acme/alpha', repoA.sha],
        ['acme/alpha', shaA2],
        ['acme/beta', repoB.sha],
      ],
    );
    const v023Session = { id: 'v023', header: { origin: undefined, cwd: repoA.dir } };
    await runTurn(b023.bridge, v023Session, 1, 1, 120);
    assert.equal(b023.exporter.getFinishedSpans()[0].attributes['traceroot.git.repo'], 'acme/beta');
  } finally {
    if (prevHome === undefined) delete process.env.HOME;
    else process.env.HOME = prevHome;
    await bridge.shutdown();
    await b023.bridge.shutdown();
    for (const d of [repoA.dir, repoB.dir, fakeHome]) rmSync(d, { recursive: true, force: true });
  }
});

test('ignores relative PATH entries so a fake git in the session directory never runs', async () => {
  const repo = initRepo('https://github.com/acme/safe.git');
  const marker = join(repo.dir, 'fake-ran');
  const fakeGit = join(repo.dir, 'git');
  writeFileSync(fakeGit, `#!/bin/sh\n: > "${marker}"\n`, 'utf8');
  chmodSync(fakeGit, 0o755);
  const prevPath = process.env.PATH;
  process.env.PATH = `.${delimiter}${prevPath ?? ''}`;
  try {
    const meta = await readGitMetadata(repo.dir, new AbortController().signal);
    assert.equal(existsSync(marker), false);
    assert.deepEqual(meta, { repo: 'acme/safe', ref: repo.sha });
  } finally {
    if (prevPath === undefined) delete process.env.PATH;
    else process.env.PATH = prevPath;
    rmSync(repo.dir, { recursive: true, force: true });
  }
});

test('skips git for remote/unknown worlds, disabled tracing, and excluded sessions', async () => {
  const dir = realpathSync(mkdtempSync(join(tmpdir(), 'dsh-skip-')));
  let spawns = 0;
  const proto = ChildProcess.prototype as unknown as { spawn: (...args: unknown[]) => unknown };
  const origSpawn = proto.spawn;
  proto.spawn = function (...args: unknown[]) {
    spawns += 1;
    return origSpawn.apply(this, args);
  };
  try {
    const worlds = [
      makeCtx({
        fs: localFs(),
        workingDirectory: { get: () => dir, host: () => ({ id: 'r', cwd: '/r' }) },
      }),
      makeCtx({
        fs: localFs(),
        workingDirectory: { get: () => dir, environment: () => ({ id: 'r', cwd: '/r' }) },
      }),
      makeCtx({
        fs: { processPathFromHostPath: () => undefined },
        workingDirectory: { get: () => dir, host: () => undefined },
      }),
      makeCtx({ fs: localFs() }),
      makeCtx({ fs: localFs(), workingDirectory: { get: () => dir } }),
    ];
    for (const [i, ctx] of worlds.entries()) {
      const { exporter, bridge } = makeBridge(ctx);
      const stale = { id: `w-${i}`, header: { origin: undefined, cwd: dir } };
      await runTurn(bridge, stale, 1, 1);
      assert.equal(exporter.getFinishedSpans()[0].attributes['traceroot.git.repo'], undefined);
      await bridge.shutdown();
    }
    const ex = makeBridge(
      makeCtx({ fs: localFs(), workingDirectory: { get: () => dir, host: () => undefined } }),
    );
    ex.bridge.onSessionEvent(
      { id: 'sub', header: { origin: 'subagent' } },
      { seq: 1, time: 1, type: 'turn/start', data: { turn: 1 } },
    );
    ex.bridge.onSessionEvent(
      { id: 'old', firstLiveSeq: 5 },
      { seq: 1, time: 1, type: 'turn/start', data: { turn: 1 } },
    );
    await ex.bridge.shutdown();
    apply(
      makeCtx({ launchEnvironment: { getFrom: () => ({ source: 'process', value: 'false' }) } }),
    );
    assert.equal(spawns, 0);
  } finally {
    proto.spawn = origSpawn;
    rmSync(dir, { recursive: true, force: true });
  }
});

test('isolates ambient GIT_DIR, handles non-GitHub/non-git dirs, and emits metadata with content capture off', async (t) => {
  const warnings = t.mock.method(console, 'warn', () => {});
  const secret = 'ghp_secret_sentinel';
  const repo = initRepo(`https://user:${secret}@github.com/acme/private.git`);
  const gitlab = initRepo('https://gitlab.com/acme/other.git');
  const plain = realpathSync(mkdtempSync(join(tmpdir(), 'dsh-plain-')));
  const prevGitDir = process.env.GIT_DIR;
  const bodies: Buffer[] = [];
  const server = createServer((req, res) => {
    const chunks: Buffer[] = [];
    req.on('data', (c) => chunks.push(c));
    req.on('end', () => {
      bodies.push(gunzipSync(Buffer.concat(chunks)));
      res.end();
    });
  });
  server.listen(0, '127.0.0.1');
  await once(server, 'listening');
  const port = (server.address() as { port: number }).port;
  try {
    process.env.GIT_DIR = join(gitlab.dir, '.git');
    assert.deepEqual(await readGitMetadata(repo.dir, new AbortController().signal), {
      repo: 'acme/private',
      ref: repo.sha,
    });
    assert.deepEqual(await readGitMetadata(gitlab.dir, new AbortController().signal), {
      ref: gitlab.sha,
    });
    assert.equal(await readGitMetadata(plain, new AbortController().signal), undefined);
    const disposers: Array<() => void | Promise<void>> = [];
    let receive: ((s: DshSession, e: DshSessionEvent) => void) | undefined;
    const env: Record<string, string> = {
      TRACEROOT_ENABLED: 'true',
      TRACEROOT_API_KEY: 'fixture',
      TRACEROOT_HOST_URL: `http://127.0.0.1:${port}`,
      TRACEROOT_CAPTURE_CONTENT: 'false',
    };
    apply({
      get: (n) =>
        n === 'launchEnvironment'
          ? { getFrom: (k: string) => (env[k] ? { source: 'process', value: env[k] } : undefined) }
          : n === 'fs'
            ? localFs()
            : n === 'workingDirectory'
              ? { get: () => repo.dir, host: () => undefined }
              : undefined,
      on(ev, fn) {
        if (ev === 'session/event') receive = fn as typeof receive;
        return () => {};
      },
      effect(cb) {
        const d = cb();
        if (d) disposers.push(d);
        return () => {};
      },
    });
    const session: DshSession = { id: 'content-off' };
    receive!(session, { seq: 1, time: 1000, type: 'turn/start', data: { turn: 1 } });
    receive!(session, {
      seq: 2,
      time: 1010,
      type: 'user/message',
      data: { source: { kind: 'user' }, content: 'PRIVATE_PROMPT' },
    });
    await sleep(150);
    receive!(session, { seq: 3, time: 1150, type: 'turn/end', data: { turn: 1 } });
    while (disposers.length) await disposers.pop()!();
    const payload = bodies[0];
    for (const expected of ['traceroot.git.repo', 'acme/private', repo.sha])
      assert.ok(payload.includes(Buffer.from(expected)));
    for (const forbidden of ['PRIVATE_PROMPT', secret, 'https://', repo.dir])
      assert.equal(payload.includes(Buffer.from(forbidden)), false);
    assert.equal(warnings.mock.calls.length, 0);
  } finally {
    if (prevGitDir === undefined) delete process.env.GIT_DIR;
    else process.env.GIT_DIR = prevGitDir;
    server.closeAllConnections();
    server.close();
    for (const d of [repo.dir, gitlab.dir, plain]) rmSync(d, { recursive: true, force: true });
  }
});

test('bounds timeout and output, kills SIGTERM-ignoring children on turn end/disposal/shutdown, and never mutates ended spans', async () => {
  const dir = realpathSync(mkdtempSync(join(tmpdir(), 'dsh-bounds-')));
  const ctx = makeCtx({
    fs: localFs(),
    workingDirectory: { get: () => dir, host: () => undefined },
  });
  try {
    const pidDir = join(dir, 'pids');
    mkdirSync(pidDir);
    const ignoreTermScript = `#!/bin/sh\ntrap '' TERM\n: > "${pidDir}/$$"\nexec sleep 4\n`;
    await withFakeGit(ignoreTermScript, async () => {
      assert.equal(await readGitMetadata(dir, new AbortController().signal), undefined);
      await assertPidsDead(await waitForPids(pidDir, 2));

      for (const action of ['turn-end', 'disposal', 'shutdown'] as const) {
        for (const f of readdirSync(pidDir)) rmSync(join(pidDir, f), { force: true });
        const { bridge } = makeBridge(ctx);
        const session: DshSession = { id: action };
        bridge.onSessionEvent(session, { seq: 1, time: 1, type: 'turn/start', data: { turn: 1 } });
        const pids = await waitForPids(pidDir, 2);
        if (action === 'turn-end') {
          bridge.onSessionEvent(session, { seq: 2, time: 2, type: 'turn/end', data: { turn: 1 } });
        } else if (action === 'disposal') {
          bridge.onSessionDisposed(session);
        } else {
          await bridge.shutdown();
        }
        await assertPidsDead(pids);
        if (action !== 'shutdown') await bridge.shutdown();
      }
    });

    const paddedSha = `${'a'.repeat(40)}${' '.repeat(4100)}\n`;
    const paddedFile = join(dir, 'padded.txt');
    writeFileSync(paddedFile, paddedSha);
    await withFakeGit(`#!/bin/sh\ncat "${paddedFile}"\n`, async () => {
      assert.equal(await readGitMetadata(dir, new AbortController().signal), undefined);
    });

    await withFakeGit(
      `#!/bin/sh\nsleep 0.04\necho https://github.com/acme/late.git\n`,
      async () => {
        const { runtime, exporter, bridge } = makeBridge(ctx);
        let ended = false;
        let mutatedAfterEnd = false;
        const origStart = runtime.tracer.startSpan.bind(runtime.tracer);
        runtime.tracer.startSpan = ((...args: Parameters<typeof origStart>) => {
          const span = origStart(...args);
          const origSet = span.setAttribute.bind(span);
          const origEnd = span.end.bind(span);
          span.setAttribute = (...a) => {
            if (ended) mutatedAfterEnd = true;
            return origSet(...a);
          };
          span.end = (...a) => {
            ended = true;
            return origEnd(...a);
          };
          return span;
        }) as typeof runtime.tracer.startSpan;
        await runTurn(bridge, { id: 'race' }, 1, 1);
        await sleep(80);
        assert.equal(mutatedAfterEnd, false);
        assert.equal(exporter.getFinishedSpans()[0].attributes['traceroot.git.repo'], undefined);
        await bridge.shutdown();
      },
    );
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});
