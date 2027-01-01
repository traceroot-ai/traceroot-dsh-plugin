import assert from 'node:assert/strict';
import { createServer, type RequestListener } from 'node:http';
import { once } from 'node:events';
import { test, type TestContext } from 'node:test';
import { gunzipSync } from 'node:zlib';
import { SpanStatusCode } from '@opentelemetry/api';
import { ProtobufTraceSerializer } from '@opentelemetry/otlp-transformer';
import { createOtelRuntime } from '../src/otlp.js';
import { DshTraceBridge } from '../src/tracer.js';
import { BoundedExporter } from '../src/transport.js';
import { resolveConfig } from '../src/config.js';
import { SDK_NAME, SDK_VERSION } from '../src/version.js';

test('real local HTTP transport gzips protobuf and never follows redirects', async () => {
  let received = 0;
  const destination = createServer((_req, res) => {
    received++;
    res.end();
  });
  destination.listen(0, '127.0.0.1');
  await once(destination, 'listening');
  const address = destination.address();
  assert.ok(address && typeof address === 'object');
  let requests = 0;
  const source = createServer((req, res) => {
    requests++;
    assert.equal(req.headers['authorization'], 'Bearer fixture-only');
    assert.equal(req.headers['content-encoding'], 'gzip');
    assert.equal(req.headers['x-traceroot-sdk-name'], SDK_NAME);
    assert.equal(req.headers['x-traceroot-sdk-version'], SDK_VERSION);
    assert.equal(req.url, '/api/v1/public/traces');
    const chunks: Buffer[] = [];
    req.on('data', (chunk) => chunks.push(chunk));
    req.on('end', () => {
      assert.ok(gunzipSync(Buffer.concat(chunks)).length > 0);
      res.writeHead(307, { Location: `http://127.0.0.1:${address.port}/` });
      res.end();
    });
  });
  source.listen(0, '127.0.0.1');
  await once(source, 'listening');
  const origin = source.address();
  assert.ok(origin && typeof origin === 'object');
  const runtime = createOtelRuntime(
    resolveConfig(
      {},
      {
        TRACEROOT_ENABLED: 'true',
        TRACEROOT_API_KEY: 'fixture-only',
        TRACEROOT_HOST_URL: `http://127.0.0.1:${origin.port}`,
      },
    ),
  );
  try {
    runtime.tracer.startSpan('test').end();
    await assert.rejects(runtime.forceFlush());
    assert.equal(requests, 1);
    assert.equal(received, 0);
  } finally {
    await runtime.shutdown();
    source.closeAllConnections();
    destination.closeAllConnections();
    source.close();
    destination.close();
  }
});

test('stalled local receiver is cancelled within shutdown budget', async () => {
  const source = createServer((req, _res) => req.resume());
  source.listen(0, '127.0.0.1');
  await once(source, 'listening');
  const origin = source.address();
  assert.ok(origin && typeof origin === 'object');
  const runtime = createOtelRuntime(
    resolveConfig(
      {},
      {
        TRACEROOT_ENABLED: 'true',
        TRACEROOT_API_KEY: 'fixture-only',
        TRACEROOT_HOST_URL: `http://127.0.0.1:${origin.port}`,
      },
    ),
  );
  const start = performance.now();
  runtime.tracer.startSpan('test').end();
  await runtime.shutdown();
  assert.ok(performance.now() - start < 10250);
  source.closeAllConnections();
  source.close();
});

test('healthy local receiver drains multiple batches serially', async () => {
  let active = 0;
  let peak = 0;
  let requests = 0;
  const source = createServer((req, res) => {
    active++;
    peak = Math.max(peak, active);
    req.resume();
    req.on('end', () => {
      requests++;
      active--;
      res.end();
    });
  });
  source.listen(0, '127.0.0.1');
  await once(source, 'listening');
  const origin = source.address();
  assert.ok(origin && typeof origin === 'object');
  const runtime = createOtelRuntime(
    resolveConfig(
      {},
      {
        TRACEROOT_ENABLED: 'true',
        TRACEROOT_API_KEY: 'fixture-only',
        TRACEROOT_HOST_URL: `http://127.0.0.1:${origin.port}`,
      },
    ),
  );
  try {
    for (let i = 0; i < 65; i++) runtime.tracer.startSpan('test').end();
    await runtime.shutdown();
    assert.equal(requests, 3);
    assert.equal(peak, 1);
  } finally {
    source.closeAllConnections();
    source.close();
  }
});

test('saturated queue keeps 1024 spans and drains one request at a time', async (t) => {
  const warnings = t.mock.method(console, 'warn', () => {});
  let requests = 0;
  let active = 0;
  let peak = 0;
  const source = createServer((req, res) => {
    active++;
    peak = Math.max(active, peak);
    req.resume();
    req.on('end', () => {
      requests++;
      active--;
      res.end();
    });
  });
  source.listen(0, '127.0.0.1');
  await once(source, 'listening');
  const origin = source.address();
  assert.ok(origin && typeof origin === 'object');
  const runtime = createOtelRuntime(
    resolveConfig(
      {},
      {
        TRACEROOT_ENABLED: 'true',
        TRACEROOT_API_KEY: 'fixture-only',
        TRACEROOT_HOST_URL: `http://127.0.0.1:${origin.port}`,
      },
    ),
  );
  try {
    for (let i = 0; i < 1100; i++) runtime.tracer.startSpan('test').end();
    const start = performance.now();
    await runtime.shutdown();
    assert.ok(performance.now() - start < 10250);
    assert.equal(requests, 32);
    assert.equal(peak, 1);
    assert.ok(
      warnings.mock.calls.some((call) =>
        String(call.arguments[0]).includes('dropped=76 failed_or_uncertain=0'),
      ),
    );
  } finally {
    source.closeAllConnections();
    source.close();
  }
});

test('saturated stalled receiver shuts down without surviving connections', async () => {
  const source = createServer((req) => req.resume());
  source.listen(0, '127.0.0.1');
  await once(source, 'listening');
  const origin = source.address();
  assert.ok(origin && typeof origin === 'object');
  const runtime = createOtelRuntime(
    resolveConfig(
      {},
      {
        TRACEROOT_ENABLED: 'true',
        TRACEROOT_API_KEY: 'fixture-only',
        TRACEROOT_HOST_URL: `http://127.0.0.1:${origin.port}`,
      },
    ),
  );
  try {
    for (let i = 0; i < 1100; i++) runtime.tracer.startSpan('test').end();
    const start = performance.now();
    await runtime.shutdown();
    assert.ok(performance.now() - start < 10250);
    await new Promise((resolve) => setTimeout(resolve, 50));
    const sockets = await new Promise<number>((resolve, reject) =>
      source.getConnections((err, count) => (err ? reject(err) : resolve(count))),
    );
    assert.equal(sockets, 0);
  } finally {
    source.closeAllConnections();
    source.close();
  }
});

test('oversized batches are split below the encoded payload ceiling', async () => {
  const payloadSizes: number[] = [];
  const source = createServer((req, res) => {
    const chunks: Buffer[] = [];
    req.on('data', (chunk) => chunks.push(chunk));
    req.on('end', () => {
      payloadSizes.push(gunzipSync(Buffer.concat(chunks)).length);
      res.end();
    });
  });
  source.listen(0, '127.0.0.1');
  await once(source, 'listening');
  const origin = source.address();
  assert.ok(origin && typeof origin === 'object');
  const runtime = createOtelRuntime(
    resolveConfig(
      {},
      {
        TRACEROOT_ENABLED: 'true',
        TRACEROOT_API_KEY: 'fixture-only',
        TRACEROOT_HOST_URL: `http://127.0.0.1:${origin.port}`,
      },
    ),
  );
  try {
    for (let i = 0; i < 32; i++)
      runtime.tracer
        .startSpan('test', {
          attributes: { input: 'x'.repeat(4096), output: 'y'.repeat(4096) },
        })
        .end();
    await runtime.shutdown();
    assert.ok(payloadSizes.length > 1);
    assert.equal(payloadSizes.length, 2);
    assert.ok(payloadSizes.every((size) => size <= 256 * 1024));
  } finally {
    source.closeAllConnections();
    source.close();
  }
});

async function budgetReceiver(t: TestContext, receive: RequestListener) {
  const warnings = t.mock.method(console, 'warn', () => {});
  const reserve = t.mock.method(BoundedExporter.prototype, 'reserve');
  const source = createServer(receive);
  source.listen(0, '127.0.0.1');
  await once(source, 'listening');
  const origin = source.address();
  assert.ok(origin && typeof origin === 'object');
  const runtime = createOtelRuntime(
    resolveConfig(
      {},
      {
        TRACEROOT_ENABLED: 'true',
        TRACEROOT_API_KEY: 'fixture-only',
        TRACEROOT_HOST_URL: `http://127.0.0.1:${origin.port}`,
      },
    ),
  );
  t.after(async () => {
    await runtime.shutdown();
    source.closeAllConnections();
    source.close();
  });
  return {
    runtime,
    source,
    exporter: () => reserve.mock.calls[0].this as BoundedExporter,
    summaries: () =>
      warnings.mock.calls
        .map((call) => String(call.arguments[0]))
        .filter((message) => message.includes('export_summary')),
  };
}

test('multibyte spans saturate the export byte budget and recover after flush', async (t) => {
  const serializer = t.mock.method(ProtobufTraceSerializer, 'serializeRequest');
  let requests = 0;
  const { runtime, exporter, summaries } = await budgetReceiver(t, (req, res) => {
    requests++;
    req.resume();
    res.end();
  });
  const text = '😀'.repeat(19500);
  const emit = () =>
    runtime.tracer.startSpan('test', { attributes: { input: text, output: text } }).end();
  emit();
  const charge = exporter()['reservedBytes'];
  assert.ok(charge >= 156000);
  for (let i = 1; i < 54; i++) emit();
  assert.equal(exporter()['reservedBytes'], 53 * charge);
  assert.ok(53 * charge <= 8 * 1024 * 1024 && 54 * charge > 8 * 1024 * 1024);
  assert.equal(serializer.mock.callCount(), 0);
  const flush = runtime.forceFlush();
  emit();
  await flush;
  assert.equal(requests, 53);
  assert.ok(serializer.mock.calls.every((call) => call.result!.byteLength <= 512 * 1024));
  assert.equal(exporter()['reservedBytes'], 0);
  emit();
  await runtime.shutdown();
  assert.equal(requests, 54);
  assert.equal(exporter()['reservedBytes'], 0);
  assert.deepEqual(summaries(), ['[traceroot] export_summary dropped=2 failed_or_uncertain=0']);
});

for (const failure of ['rejection', 'deadline']) {
  test(`split batch ${failure} releases reservations and counts only unacknowledged spans`, async (t) => {
    const charges: number[] = [];
    t.mock.timers.enable({ apis: ['Date'], now: Date.now() });
    const { runtime, exporter, summaries } = await budgetReceiver(t, (req, res) => {
      req.resume();
      charges.push(exporter()['reservedBytes']);
      if (failure === 'deadline' && charges.length === 1) t.mock.timers.tick(60000);
      if (failure === 'rejection' && charges.length === 2) res.writeHead(503);
      res.end();
    });
    const emit = () =>
      runtime.tracer.startSpan('test', { attributes: { input: '界'.repeat(50000) } }).end();
    for (let i = 0; i < 3; i++) emit();
    const charge = exporter()['reservedBytes'] / 3;
    assert.ok(charge >= 150000);
    await assert.rejects(runtime.forceFlush());
    assert.deepEqual(charges, failure === 'rejection' ? [3 * charge, 2 * charge] : [3 * charge]);
    assert.equal(exporter()['reservedBytes'], 0);
    emit();
    await runtime.forceFlush();
    assert.equal(charges.at(-1), charge);
    assert.equal(exporter()['reservedBytes'], 0);
    await runtime.shutdown();
    assert.deepEqual(summaries(), ['[traceroot] export_summary dropped=0 failed_or_uncertain=2']);
  });
}

test('abort releases active, queued and unsubmitted reservations exactly once', async (t) => {
  const { runtime, source, exporter, summaries } = await budgetReceiver(t, (req) => req.resume());
  const started = once(source, 'request');
  for (let i = 0; i < 64; i++) runtime.tracer.startSpan('test').end();
  const flush = assert.rejects(runtime.forceFlush());
  runtime.tracer.startSpan('buffered').end();
  await started;
  assert.equal(exporter()['reservations'].size, 65);
  await exporter().abort();
  await flush;
  assert.equal(exporter()['reservedBytes'], 0);
  assert.equal(exporter()['reservations'].size, 0);
  await runtime.shutdown();
  assert.equal(exporter()['dropped'], 0);
  assert.equal(exporter()['failed'], 65);
  assert.deepEqual(summaries(), ['[traceroot] export_summary dropped=0 failed_or_uncertain=65']);
});

test('oversized span metadata is rejected before serialization without leaking capacity', async (t) => {
  const serializer = t.mock.method(ProtobufTraceSerializer, 'serializeRequest');
  const { runtime, exporter, summaries } = await budgetReceiver(t, (req, res) => {
    req.resume();
    res.end();
  });
  const text = '界'.repeat(50000);
  const span = runtime.tracer.startSpan(text, { attributes: { values: [text, text] } });
  span.setStatus({ code: SpanStatusCode.ERROR, message: text });
  span.addEvent('exception', { message: text });
  span.addLink({ context: span.spanContext(), attributes: { message: text } });
  span.end();
  assert.ok(exporter()['reservedBytes'] >= 6 * Buffer.byteLength(text));
  await assert.rejects(runtime.forceFlush());
  assert.equal(serializer.mock.callCount(), 0);
  assert.equal(exporter()['reservedBytes'], 0);
  runtime.tracer.startSpan('small').end();
  await runtime.forceFlush();
  assert.equal(serializer.mock.callCount(), 1);
  await runtime.shutdown();
  assert.deepEqual(summaries(), ['[traceroot] export_summary dropped=0 failed_or_uncertain=1']);
});

test('abort racing a flush counts all admitted spans as failed', async (t) => {
  const { runtime, source, exporter, summaries } = await budgetReceiver(t, (req) => req.resume());
  const started = once(source, 'request');
  for (let i = 0; i < 40; i++) runtime.tracer.startSpan('test').end();
  await started;
  await Promise.all([exporter().abort(), assert.rejects(runtime.forceFlush())]);
  assert.deepEqual(summaries(), ['[traceroot] export_summary dropped=0 failed_or_uncertain=40']);
  assert.equal(exporter()['reservedBytes'], 0);
});

test('a turn root reaches the receiver after children fill the byte budget', async (t) => {
  let roots = 0;
  const { runtime, exporter, summaries } = await budgetReceiver(t, (req, res) => {
    const chunks: Buffer[] = [];
    req.on('data', (chunk) => chunks.push(chunk));
    req.on('end', () => {
      if (gunzipSync(Buffer.concat(chunks)).includes('DeepSeek Harness Turn')) roots++;
      res.end();
    });
  });
  const bridge = new DshTraceBridge(runtime);
  let seq = 0;
  const emit = (type: string, data: Record<string, unknown>) =>
    bridge.onSessionEvent({ id: 'full' }, { seq: seq++, time: Date.now(), type, data });
  const content = '界'.repeat(20000);
  emit('turn/start', { turn: 1 });
  emit('user/message', { source: { kind: 'user' }, content });
  for (let step = 0; step < 80; step++) {
    emit('assistant/message', {
      step,
      message: { source: { model: 'test' }, content },
      usage: { inputTokens: 1, outputTokens: 1, totalTokens: 2 },
    });
  }
  const childBytes = exporter()['reservedBytes'];
  emit('turn/end', { turn: 1 });
  assert.ok(exporter()['reservedBytes'] <= 8 * 1024 * 1024);
  await bridge.shutdown();
  assert.equal(roots, 1);
  assert.ok(childBytes > 7 * 1024 * 1024 && childBytes <= 8 * 1024 * 1024 - 512 * 1024);
  assert.match(summaries()[0], /dropped=[1-9]\d* failed_or_uncertain=0/);
});
