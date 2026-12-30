// Run after building the plugin. In a separate, empty npm prefix install
// @deepseek-ai/dsh-agent-loop-testkit at 0.4.0-rc.1 or 0.2.3-alpha.4 with
// its matching peers, then run: node test/host-burst.mjs <prefix>
// This uses DSH's production loop, native tool registry and in-memory sessions.
// Only the provider, file contents and loopback collector are synthetic.
import assert from 'node:assert/strict';
import { once } from 'node:events';
import { createServer } from 'node:http';
import { createRequire } from 'node:module';
import { resolve } from 'node:path';
import { gunzipSync } from 'node:zlib';
import plugin from '../dist/index.js';

assert.ok(process.argv[2], 'Pass the npm prefix containing the DSH testkit');
const host = createRequire(resolve(process.argv[2], 'package.json'));
const { Context } = host('@deepseek-ai/cordis');
const { LlmAdapter, createUserMessage } = host('@deepseek-ai/dsh-llm');
const { defineTool } = host('@deepseek-ai/dsh-tools');
const { mountAgentLoopTestDependencies, mountAgentLoopTestHarness } = host(
  '@deepseek-ai/dsh-agent-loop-testkit',
);
// Decode with the same pinned OTLP schema as the exporter.
const { ExportTraceServiceRequest } = createRequire(import.meta.url)(
  '@opentelemetry/otlp-transformer/build/src/generated/root',
).opentelemetry.proto.collector.trace.v1;

let attempts = 0;
let tools = 0;
class ScriptedProvider extends LlmAdapter {
  async resolveModel(provider, model) {
    return { provider, id: model, name: model };
  }
  async *stream() {
    const step = ++attempts;
    if (step > 13) throw new Error('script exhausted');
    if (step <= 12) {
      for (let index = 0; index < 4; index++) {
        const id = `file-${step}-${index}`;
        yield { type: 'block-start', index, blockType: 'tool-call' };
        yield {
          type: 'block-end',
          index,
          block: { type: 'tool-call', name: 'read', id, arguments: JSON.stringify({ path: id }) },
        };
      }
    } else {
      yield { type: 'block-start', index: 0, blockType: 'text' };
      yield { type: 'text-delta', index: 0, text: 'done' };
      yield { type: 'block-end', index: 0, block: { type: 'text', text: 'done' } };
    }
    yield { type: 'usage', usage: { inputTokens: 5, outputTokens: 5 } };
    yield { type: 'finish', reason: { kind: step <= 12 ? 'tool-calls' : 'stop' } };
  }
}
const received = [];
let active = 0;
let peak = 0;
let requests = 0;
let finished = 0;
const server = createServer(async (req, res) => {
  peak = Math.max(peak, ++active);
  requests++;
  const chunks = [];
  for await (const chunk of req) chunks.push(chunk);
  assert.equal(req.headers['content-encoding'], 'gzip');
  const raw = gunzipSync(Buffer.concat(chunks));
  assert.ok(raw.byteLength <= 262144);
  const decoded = ExportTraceServiceRequest.decode(raw);
  for (const resource of decoded.resourceSpans) {
    for (const scope of resource.scopeSpans) {
      for (const span of scope.spans) {
        received.push({
          id: span.spanId.toString('hex'),
          parent: span.parentSpanId?.toString('hex'),
          trace: span.traceId.toString('hex'),
          kind: span.attributes.find((a) => a.key === 'traceroot.span.type').value.stringValue,
        });
      }
    }
  }
  res.once('finish', () => {
    finished++;
    active--;
  });
  const timer = setTimeout(() => res.end(), 300);
  res.once('close', () => clearTimeout(timer));
});
server.listen(0, '127.0.0.1');
await once(server, 'listening');
const ctx = new Context();
const counts = Object.create(null);
let duration;
try {
  const settings = {
    TRACEROOT_ENABLED: 'true',
    TRACEROOT_HOST_URL: 'http://127.0.0.1:' + server.address().port,
    TRACEROOT_API_KEY: 'synthetic-only',
  };
  ctx.provide('launchEnvironment', {
    getFrom(key) {
      if (key in settings) return { source: 'process', value: settings[key] };
    },
  });
  await mountAgentLoopTestDependencies(ctx);
  ctx.llm.registerAdapter(['scripted'], new ScriptedProvider());
  ctx.tools.register(
    defineTool({
      name: 'read',
      description: 'Read one synthetic file',
      parameters: { path: { type: 'string', required: true } },
      output: {
        schema: { type: 'string' },
        render: (_args, value) => [{ type: 'text', text: value }],
      },
      async execute({ path }) {
        tools++;
        return path + '字'.repeat(18000);
      },
    }),
  );
  const harness = await mountAgentLoopTestHarness(ctx);
  await ctx.plugin(plugin);
  const agent = await harness.create('trace-burst', { provider: 'scripted', model: 'fixture' });
  let timer;
  try {
    const done = new Promise((resolve, reject) => {
      timer = setTimeout(() => reject(new Error('no turn/end')), 15000);
      ctx.on(
        'session/event',
        (_session, event) => {
          counts[event.type] = (counts[event.type] ?? 0) + 1;
          if (event.type === 'turn/end') resolve();
        },
        { global: true },
      );
    });
    agent.followup(
      createUserMessage({ content: 'Read the synthetic files', source: { kind: 'user' } }),
    );
    await done;
  } finally {
    clearTimeout(timer);
  }
} finally {
  const started = performance.now();
  try {
    await ctx.fiber.dispose();
    duration = performance.now() - started;
    assert.equal(finished, requests, 'shutdown returned before all acknowledgements');
    assert.equal(active, 0);
  } finally {
    server.closeAllConnections();
    server.close();
  }
  console.log({ requests, spans: received.length, shutdownMs: Math.round(duration) });
}
assert.equal(attempts, 13);
assert.equal(tools, 48);
assert.equal(counts['turn/start'], 1);
assert.equal(counts['assistant/message'], 13);
assert.equal(counts['tool/result'], 48);
assert.equal(received.length, 62);
assert.equal(new Set(received.map((s) => s.id)).size, 62);
assert.equal(peak, 1);
assert.ok(duration < 10000);
const byKind = (kind) => received.filter((s) => s.kind === kind);
assert.equal(byKind('AGENT').length, 1);
assert.equal(byKind('LLM').length, 13);
assert.equal(byKind('TOOL').length, 48);
const root = byKind('AGENT')[0];
assert.equal(received.at(-1), root);
assert.ok(!root.parent);
assert.ok(received.every((span) => span.trace === root.trace));
