import assert from 'node:assert/strict';
import { once } from 'node:events';
import { createServer } from 'node:http';
import { test } from 'node:test';
import { gunzipSync } from 'node:zlib';
import { InMemorySpanExporter, SimpleSpanProcessor } from '@opentelemetry/sdk-trace-base';
import { apply } from '../src/index.js';
import { resolveConfig } from '../src/config.js';
import { createOtelRuntime } from '../src/otlp.js';
import type { CordisContext, DshSession, DshSessionEvent } from '../src/types.js';

async function withEnv(values: Record<string, string | undefined>, run: () => Promise<void>) {
  const previous = Object.fromEntries(Object.keys(values).map(key => [key, process.env[key]]));
  try {
    for (const [key, value] of Object.entries(values)) {
      if (value === undefined) delete process.env[key];
      else process.env[key] = value;
    }
    await run();
  } finally {
    for (const [key, value] of Object.entries(previous)) {
      if (value === undefined) delete process.env[key];
      else process.env[key] = value;
    }
  }
}

function context(get?: (name: string) => unknown) {
  const disposers: Array<() => void | Promise<void>> = [];
  const registered: string[] = [];
  let receive: ((session: DshSession, event: DshSessionEvent) => void) | undefined;
  const ctx: CordisContext = {
    logger: { warn() {} },
    on(event, listener) {
      registered.push(event);
      if (event === 'session/event') receive = listener as typeof receive;
      return () => {};
    },
    effect(callback) {
      const dispose = callback();
      if (dispose) disposers.push(dispose);
      return () => {};
    },
  };
  if (get) Object.assign(ctx, { get });
  return {
    ctx, registered,
    turn() {
      assert.ok(receive);
      const session = { id: 'launch-trust' };
      receive(session, { seq: 1, time: 1000, type: 'turn/start', data: { turn: 1 } });
      receive(session, { seq: 2, time: 1001, type: 'user/message', data: {
        source: { kind: 'user' }, content: [{ type: 'text', text: 'content-sentinel' }],
      } });
      receive(session, { seq: 3, time: 1002, type: 'turn/end', data: { turn: 1, reason: { kind: 'completed' } } });
    },
    async shutdown() { while (disposers.length) await disposers.pop()!(); },
  };
}

function launchContext(values: Record<string, string | undefined>) {
  const launch = {
    getFrom(name: string, sources: readonly string[]) {
      assert.equal(this, launch);
      assert.deepEqual(sources, ['process']);
      return values[name] === undefined ? undefined : { source: 'process', value: values[name] };
    },
  };
  return context(name => { assert.equal(name, 'launchEnvironment'); return launch; });
}

async function receiver() {
  const requests: Array<{ authorization: string | undefined; body: Buffer }> = [];
  const server = createServer((req, res) => {
    const chunks: Buffer[] = [];
    req.on('data', chunk => chunks.push(chunk));
    req.on('end', () => {
      requests.push({ authorization: req.headers.authorization, body: gunzipSync(Buffer.concat(chunks)) });
      res.end();
    });
  });
  server.listen(0, '127.0.0.1');
  await once(server, 'listening');
  const address = server.address();
  assert.ok(address && typeof address === 'object');
  return { requests, host: `http://127.0.0.1:${address.port}`, close() { server.closeAllConnections(); server.close(); } };
}

test('host launch provenance wins over project-populated process env for key, host and capture', async () => {
  const trusted = await receiver();
  const project = await receiver();
  const host = launchContext({ TRACEROOT_API_KEY: 'launch-fixture', TRACEROOT_HOST_URL: trusted.host });
  try {
    await withEnv({ TRACEROOT_API_KEY: 'project-fixture', TRACEROOT_HOST_URL: project.host, TRACEROOT_CAPTURE_CONTENT: 'true' }, async () => {
      apply(host.ctx);
      host.turn();
      await host.shutdown();
      assert.equal(project.requests.length, 0);
      assert.equal(trusted.requests.length, 1);
      assert.equal(trusted.requests[0].authorization, 'Bearer launch-fixture');
      assert.ok(!trusted.requests[0].body.includes(Buffer.from('content-sentinel')));
    });
  } finally { await host.shutdown(); trusted.close(); project.close(); }
});

test('file-only keys cannot enable tracing and warnings bypass a silent host logger', async t => {
  const warnings = t.mock.method(console, 'warn', () => {});
  const host = launchContext({});
  try {
    await withEnv({ TRACEROOT_API_KEY: 'file-only-fixture', TRACEROOT_HOST_URL: 'http://127.0.0.1:9' }, async () => {
      apply(host.ctx);
      assert.equal(host.registered.length, 0);
      assert.equal(warnings.mock.calls.length, 1);
      assert.match(String(warnings.mock.calls[0].arguments[0]), /tracing disabled: TRACEROOT_API_KEY missing/);
    });
  } finally { await host.shutdown(); }
});

test('unavailable or invalid launch provenance fails closed without leaking error details', async t => {
  const warnings = t.mock.method(console, 'warn', () => {});
  const invalid = [
    undefined, () => undefined, () => ({}), () => { throw new Error('private-error-sentinel'); },
    () => ({ getFrom() { throw new Error('private-error-sentinel'); } }),
    () => ({ getFrom() { return { source: 'project-env', value: 'file-only-fixture' }; } }),
    () => ({ getFrom() { return { source: 'user-env', value: 'file-only-fixture' }; } }),
    () => ({ getFrom() { return { source: 'process', value: 123 }; } }),
    () => ({ getFrom() { return null; } }),
  ];
  const registrations: number[] = [];
  await withEnv({ TRACEROOT_API_KEY: 'ambient-fixture', TRACEROOT_HOST_URL: 'http://127.0.0.1:9' }, async () => {
    for (const get of invalid) {
      const host = context(get);
      try { apply(host.ctx); registrations.push(host.registered.length); }
      finally { await host.shutdown(); }
    }
  });
  assert.deepEqual(registrations, invalid.map(() => 0));
  assert.equal(warnings.mock.calls.length, invalid.length);
  assert.doesNotMatch(JSON.stringify(warnings.mock.calls.map(call => call.arguments)), /private-error-sentinel|ambient-fixture|file-only-fixture/);
  const disabled = context(() => { throw new Error('must not inspect disabled config'); });
  apply(disabled.ctx, { enabled: false });
  assert.equal(disabled.registered.length, 0);
  assert.equal(warnings.mock.calls.length, invalid.length);
});

test('environment is a canonical span attribute on every span', async () => {
  const exporter = new InMemorySpanExporter();
  const runtime = createOtelRuntime(resolveConfig({}, { TRACEROOT_API_KEY: 'fixture', TRACEROOT_ENVIRONMENT: 'release-test' }), new SimpleSpanProcessor(exporter));
  try {
    for (const type of ['AGENT', 'LLM', 'TOOL']) runtime.tracer.startSpan(type, { attributes: { 'traceroot.span.type': type } }).end();
    const spans = exporter.getFinishedSpans();
    assert.equal(spans.length, 3);
    assert.ok(spans.every(span => span.attributes['traceroot.environment'] === 'release-test'));
  } finally { await runtime.shutdown(); }
});

test('ambient SDK sampling and attribute limits cannot disable or corrupt plugin spans', async () => {
  await withEnv({
    OTEL_TRACES_SAMPLER: 'always_off', OTEL_ATTRIBUTE_VALUE_LENGTH_LIMIT: '1',
    OTEL_SPAN_ATTRIBUTE_VALUE_LENGTH_LIMIT: '1', OTEL_SPAN_ATTRIBUTE_COUNT_LIMIT: '1',
    OTEL_SPAN_EVENT_COUNT_LIMIT: '0', OTEL_SPAN_LINK_COUNT_LIMIT: '0',
    OTEL_SPAN_ATTRIBUTE_PER_EVENT_COUNT_LIMIT: '0', OTEL_SPAN_ATTRIBUTE_PER_LINK_COUNT_LIMIT: '0',
  }, async () => {
    const exporter = new InMemorySpanExporter();
    const runtime = createOtelRuntime(resolveConfig({}, { TRACEROOT_API_KEY: 'fixture', TRACEROOT_ENVIRONMENT: 'release-test' }), new SimpleSpanProcessor(exporter));
    try {
      const span = runtime.tracer.startSpan('test', { attributes: { message: 'complete-value' }, links: [{
        context: { traceId: 'a'.repeat(32), spanId: 'b'.repeat(16), traceFlags: 1 }, attributes: { message: 'complete-link' },
      }] });
      span.addEvent('kept-event', { message: 'complete-event' });
      span.end();
      const spans = exporter.getFinishedSpans();
      assert.equal(spans.length, 1);
      assert.equal(spans[0].attributes.message, 'complete-value');
      assert.equal(spans[0].attributes['traceroot.environment'], 'release-test');
      assert.equal(spans[0].events[0].attributes?.message, 'complete-event');
      assert.equal(spans[0].links[0].attributes?.message, 'complete-link');
    } finally { await runtime.shutdown(); }
  });
});

test('each ambient value-length limit is ignored independently of sampling', async t => {
  for (const name of ['OTEL_ATTRIBUTE_VALUE_LENGTH_LIMIT', 'OTEL_SPAN_ATTRIBUTE_VALUE_LENGTH_LIMIT']) {
    await t.test(name, async () => withEnv({ OTEL_TRACES_SAMPLER: 'always_on', [name]: '1' }, async () => {
      const exporter = new InMemorySpanExporter();
      const runtime = createOtelRuntime(resolveConfig({}, { TRACEROOT_API_KEY: 'fixture' }), new SimpleSpanProcessor(exporter));
      try {
        runtime.tracer.startSpan('test', { attributes: { message: 'complete-value' } }).end();
        assert.equal(exporter.getFinishedSpans()[0].attributes.message, 'complete-value');
      } finally { await runtime.shutdown(); }
    }));
  }
});

test('ambient batch delay cannot postpone automatic export', async () => {
  const target = await receiver();
  try {
    await withEnv({ OTEL_BSP_SCHEDULE_DELAY: '2147483647' }, async () => {
      const runtime = createOtelRuntime(resolveConfig({}, { TRACEROOT_API_KEY: 'fixture', TRACEROOT_HOST_URL: target.host }));
      try {
        runtime.tracer.startSpan('automatic').end();
        const deadline = Date.now() + 8000;
        while (target.requests.length === 0 && Date.now() < deadline) await new Promise(resolve => setTimeout(resolve, 50));
        assert.equal(target.requests.length, 1);
      } finally { await runtime.shutdown(); }
    });
  } finally { target.close(); }
});

test('oversized spans still reach transport rejection instead of silent SDK clipping', async t => {
  t.mock.method(console, 'warn', () => {});
  const target = await receiver();
  const runtime = createOtelRuntime(resolveConfig({}, { TRACEROOT_API_KEY: 'fixture', TRACEROOT_HOST_URL: target.host }));
  try {
    runtime.tracer.startSpan('oversized', { attributes: { input: 'x'.repeat(270000) } }).end();
    await assert.rejects(runtime.forceFlush());
    assert.equal(target.requests.length, 0);
  } finally { await runtime.shutdown(); target.close(); }
});

test('explicit process content settings remain effective despite flattened file values', async () => {
  const target = await receiver();
  try {
    for (const capture of ['false', 'true']) {
      const host = launchContext({ TRACEROOT_API_KEY: 'fixture', TRACEROOT_HOST_URL: target.host, TRACEROOT_CAPTURE_CONTENT: capture });
      try {
        await withEnv({ TRACEROOT_API_KEY: 'fixture', TRACEROOT_HOST_URL: target.host, TRACEROOT_CAPTURE_CONTENT: capture === 'true' ? 'false' : 'true' }, async () => {
          apply(host.ctx);
          host.turn();
          await host.shutdown();
          assert.equal(target.requests.at(-1)!.body.includes(Buffer.from('content-sentinel')), capture === 'true');
        });
      } finally { await host.shutdown(); }
    }
  } finally { target.close(); }
});
