import assert from 'node:assert/strict';
import { readFileSync, writeFileSync } from 'node:fs';
import { createRequire } from 'node:module';
import { join } from 'node:path';
import { InMemorySpanExporter, SimpleSpanProcessor } from '@opentelemetry/sdk-trace-base';
import { createOtelRuntime, DshTraceBridge, resolveConfig } from '../dist/index.js';

const [, , host, version] = process.argv;
const require = createRequire(join(host, 'package.json'));
const { buildSessionHeader, checkSessionLog } = require('@deepseek-ai/dsh-session');
const { ArraySessionData, buildForkCreation } = require('@deepseek-ai/dsh-session-data');
const { Session } = require('@deepseek-ai/dsh-session-store');

function open(header, { seed, inheritedEventCount } = {}, mode = 'create') {
  const log = checkSessionLog(
    header.id,
    header,
    seed,
    inheritedEventCount,
    mode === 'create' ? 'snapshot' : 'detached',
  );
  const data = new ArraySessionData(log, { getState: () => undefined });
  return Session.fromData(data, { mode });
}

function turn(session, turn) {
  session.append('turn/start', { turn });
  session.append('turn/end', { turn, reason: { kind: 'completed' } });
}

const source = open(buildSessionHeader('source', { cwd: '/private' }));
turn(source, 1);
const fork = (id, meta) => buildForkCreation(source.readonlyView(), id, { at: 1, meta });
const ordinary = fork('ordinary');
const rewind = fork('rewind', { origin: 'rewind', parentSession: source.id });

async function check(session, parent, seeded) {
  const exporter = new InMemorySpanExporter();
  const runtime = createOtelRuntime(resolveConfig(), new SimpleSpanProcessor(exporter));
  const bridge = new DshTraceBridge(runtime, false);
  turn(session, 2);
  for (const event of session.snapshotEvents()) bridge.onSessionEvent(session, event);
  const spans = exporter.getFinishedSpans();
  assert.equal(spans.length, 1);
  const [root] = spans;
  assert.equal(root.parentSpanId, undefined);
  assert.equal(root.attributes['traceroot.trace.session_id'], session.id);
  assert.equal(root.attributes['dsh.turn'], 2);
  assert.equal(root.attributes['dsh.parent_session_id'], parent);
  assert.equal(root.attributes['dsh.is_seeded'], seeded);
  assert.doesNotMatch(JSON.stringify(root.attributes), /private/);
  await bridge.shutdown();
}

function restore(header, { seed, inheritedEventCount }) {
  const path = join(host, 'stored-session.json');
  writeFileSync(path, JSON.stringify({ header, seed, inheritedEventCount }));
  const stored = JSON.parse(readFileSync(path, 'utf8'));
  return open(stored.header, stored, 'restore');
}

await check(open(ordinary.header, ordinary.options), undefined, true);
await check(restore(ordinary.header, ordinary.options), undefined, true);
await check(
  restore({ ...ordinary.header, id: 'historical', parentSession: source.id }, ordinary.options),
  source.id,
  true,
);
await check(
  restore(source.header, { seed: source.snapshotEvents(), inheritedEventCount: 0 }),
  undefined,
  false,
);
if (version === '0.2.3-alpha.4') {
  assert.throws(() => open(rewind.header, rewind.options), /session header origin/);
} else {
  await check(open(rewind.header, rewind.options), source.id, true);
  await check(restore(rewind.header, rewind.options), source.id, true);
}
