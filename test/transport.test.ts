import assert from 'node:assert/strict';
import { createServer } from 'node:http';
import { once } from 'node:events';
import { test } from 'node:test';
import { gunzipSync } from 'node:zlib';
import { createOtelRuntime } from '../src/otlp.js';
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

test('saturated stalled receiver leaves no connections or timers', async (t) => {
  const warnings = t.mock.method(console, 'warn', () => {});
  const scheduled = t.mock.method(globalThis, 'setTimeout');
  const cleared = t.mock.method(globalThis, 'clearTimeout');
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
    const released = new Set(cleared.mock.calls.map((call) => call.arguments[0]));
    assert.ok(scheduled.mock.calls.some((call) => call.arguments[1] === 4000));
    for (const call of scheduled.mock.calls) assert.ok(released.has(call.result));
    const messages = warnings.mock.calls.map((call) => call.arguments.join(' '));
    assert.ok(messages.includes('[traceroot] export_summary dropped=76 failed_or_uncertain=1024'));
    assert.ok(messages.every((message) => !message.includes('fixture-only')));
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

test('a queued, split turn keeps every span including the last AGENT', async (t) => {
  // Charge 300 ms per acknowledgement without depending on wall-clock scheduling.
  const start = Date.now();
  let elapsed = 0;
  t.mock.method(Date, 'now', () => start + elapsed);
  const warnings = t.mock.method(console, 'warn', () => {});
  const received: string[] = [];
  const source = createServer((req, res) => {
    assert.equal(req.headers['content-encoding'], 'gzip');
    assert.equal(req.headers['content-type'], 'application/x-protobuf');
    const chunks: Buffer[] = [];
    req.on('data', (chunk) => chunks.push(chunk));
    req.on('end', () => {
      const encoded = gunzipSync(Buffer.concat(chunks));
      assert.ok(encoded.length <= 262144);
      received.push(...(encoded.toString('latin1').match(/burst-(?:AGENT|LLM|TOOL)-\d{2}/g) ?? []));
      elapsed += 300;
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
  const expected: string[] = [];
  const emit = (kind: string) => {
    const name = `burst-${kind}-${String(expected.length).padStart(2, '0')}`;
    expected.push(name);
    runtime.tracer.startSpan(name, { attributes: { output: '测'.repeat(18000) } }).end();
  };
  try {
    for (let step = 0; step < 12; step++) {
      emit('LLM');
      for (let call = 0; call < 4; call++) emit('TOOL');
    }
    emit('LLM');
    emit('AGENT');
    const [flush, shutdown] = await Promise.allSettled([runtime.forceFlush(), runtime.shutdown()]);
    assert.equal(expected.length, 62);
    assert.deepEqual(received, expected);
    assert.equal(received.at(-1), 'burst-AGENT-61');
    assert.ok(elapsed > 4000);
    assert.equal(flush.status, 'fulfilled');
    assert.equal(shutdown.status, 'fulfilled');
    assert.equal(warnings.mock.callCount(), 0);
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
