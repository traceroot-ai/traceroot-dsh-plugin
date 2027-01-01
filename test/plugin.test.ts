import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import { test } from 'node:test';
import { SpanStatusCode } from '@opentelemetry/api';
import { InMemorySpanExporter, SimpleSpanProcessor } from '@opentelemetry/sdk-trace-base';
import { apply } from '../src/index.js';
import { resolveConfig } from '../src/config.js';
import { createOtelRuntime } from '../src/otlp.js';
import { DshTraceBridge } from '../src/tracer.js';
import { SDK_NAME, SDK_VERSION } from '../src/version.js';
import type { CordisContext, DshSession, DshSessionEvent } from '../src/types.js';

function makeBridge(captureContent = true) {
  const exporter = new InMemorySpanExporter();
  const runtime = createOtelRuntime(
    resolveConfig({}, { TRACEROOT_ENABLED: 'true', TRACEROOT_API_KEY: 'test-key' }),
    new SimpleSpanProcessor(exporter),
  );
  const bridge = new DshTraceBridge(runtime, captureContent);
  return { exporter, bridge };
}

test('multi-turn session emits one trace per turn under the same session ID with LLM and TOOL spans', async () => {
  const { exporter, bridge } = makeBridge();
  const session: DshSession = { id: 'sess-dsh-1', inheritedEventCount: 1 };

  const events: DshSessionEvent[] = [
    // Inherited event (seq 0 < inheritedEventCount 1) must be skipped
    { seq: 0, time: 1000, type: 'turn/start', data: { turn: 0 } },
    // Turn 1
    { seq: 1, time: 2000, type: 'turn/start', data: { turn: 1 } },
    {
      seq: 2,
      time: 2005,
      type: 'user/message',
      data: {
        role: 'user',
        source: { kind: 'user' },
        content: [{ type: 'text', text: 'Check package.json' }],
      },
    },
    {
      seq: 3,
      time: 2010,
      type: 'request/header',
      data: { header: { config: { provider: 'deepseek', model: 'deepseek-chat' } } },
    },
    { seq: 4, time: 2020, type: 'step/start', data: { turn: 1, step: 1 } },
    {
      seq: 5,
      time: 2300,
      type: 'assistant/message',
      data: {
        turn: 1,
        step: 1,
        message: {
          role: 'assistant',
          content: [{ type: 'text', text: 'Reading package.json...' }],
        },
        usage: { inputTokens: 120, outputTokens: 25, cacheReadTokens: 40, cacheWriteTokens: 0 },
      },
    },
    {
      seq: 6,
      time: 2310,
      type: 'tool/call',
      data: {
        turn: 1,
        step: 1,
        callId: 'call-1',
        name: 'read_file',
        arguments: '{"path":"package.json"}',
      },
    },
    {
      seq: 7,
      time: 2360,
      type: 'tool/result',
      data: {
        turn: 1,
        step: 1,
        message: {
          role: 'tool',
          toolCallId: 'call-1',
          content: [{ type: 'text', text: '{"name":"demo"}' }],
        },
      },
    },
    { seq: 8, time: 2400, type: 'turn/end', data: { turn: 1, reason: { kind: 'completed' } } },
    // Turn 2
    { seq: 9, time: 3000, type: 'turn/start', data: { turn: 2 } },
    {
      seq: 10,
      time: 3010,
      type: 'user/message',
      data: {
        role: 'user',
        source: { kind: 'user' },
        content: [{ type: 'text', text: 'Run failing command' }],
      },
    },
    { seq: 11, time: 3020, type: 'step/start', data: { turn: 2, step: 1 } },
    {
      seq: 12,
      time: 3200,
      type: 'tool/call',
      data: { turn: 2, step: 1, callId: 'call-2', name: 'bash', arguments: '{"cmd":"exit 1"}' },
    },
    {
      seq: 13,
      time: 3250,
      type: 'tool/result',
      data: {
        turn: 2,
        step: 1,
        message: {
          role: 'tool',
          toolCallId: 'call-2',
          isError: true,
          content: [{ type: 'text', text: 'Command exited with 1' }],
        },
        error: { name: 'ToolError', code: 'EXIT_1', reason: 'Non-zero exit code' },
      },
    },
    { seq: 14, time: 3300, type: 'turn/end', data: { turn: 2, reason: { kind: 'completed' } } },
  ];

  for (const ev of events) {
    bridge.onSessionEvent(session, ev);
  }

  const spans = exporter.getFinishedSpans();
  assert.equal(spans.length, 5);

  const turnSpans = spans.filter((s) => s.attributes['traceroot.span.type'] === 'AGENT');
  assert.equal(turnSpans.length, 2);
  assert.ok(turnSpans.every((span) => span.name === 'DeepSeek Harness Turn'));
  assert.notEqual(turnSpans[0].spanContext().traceId, turnSpans[1].spanContext().traceId);
  assert.equal(turnSpans[0].attributes['traceroot.trace.session_id'], 'sess-dsh-1');
  assert.equal(turnSpans[1].attributes['traceroot.trace.session_id'], 'sess-dsh-1');
  assert.equal(turnSpans[0].attributes['traceroot.span.input'], 'Check package.json');
  assert.equal(turnSpans[0].attributes['traceroot.span.output'], 'Reading package.json...');

  const llmSpan = spans.find((s) => s.attributes['traceroot.span.type'] === 'LLM');
  assert.ok(llmSpan);
  assert.equal(llmSpan.name, 'deepseek-chat');
  assert.equal(llmSpan.instrumentationLibrary.name, SDK_NAME);
  assert.equal(llmSpan.instrumentationLibrary.version, SDK_VERSION);
  assert.equal(llmSpan.spanContext().traceId, turnSpans[0].spanContext().traceId);
  assert.equal(llmSpan.attributes['gen_ai.request.model'], 'deepseek-chat');
  assert.equal(llmSpan.attributes['gen_ai.system'], 'deepseek');
  assert.equal(llmSpan.attributes['gen_ai.usage.input_tokens'], 120);
  assert.equal(llmSpan.attributes['gen_ai.usage.output_tokens'], 25);
  assert.equal(llmSpan.attributes['gen_ai.usage.cache_read.input_tokens'], 40);

  const toolSpans = spans.filter((s) => s.attributes['traceroot.span.type'] === 'TOOL');
  assert.equal(toolSpans.length, 2);
  assert.equal(toolSpans[0].attributes['gen_ai.tool.name'], 'read_file');
  assert.equal(toolSpans[0].attributes['gen_ai.tool.call.arguments'], '{"path":"package.json"}');
  assert.equal(toolSpans[0].attributes['gen_ai.tool.call.result'], '{"name":"demo"}');
  assert.equal(toolSpans[0].status.code, SpanStatusCode.UNSET);
  assert.equal(toolSpans[0].parentSpanId, llmSpan.spanContext().spanId);

  assert.equal(toolSpans[1].attributes['gen_ai.tool.name'], 'bash');
  assert.equal(toolSpans[1].status.code, SpanStatusCode.ERROR);
  assert.equal(toolSpans[1].status.message, 'Command exited with 1');
  assert.equal(toolSpans[1].events[0].name, 'exception');
  assert.equal(toolSpans[1].events[0].attributes?.['exception.type'], 'ToolError');
  assert.deepEqual(toolSpans[1].events[0].time, [3, 250000000]);
});

test('missing API key logs a warning and does not register listeners or throw', (t) => {
  const warnings = t.mock.method(console, 'warn', () => {});
  let registered = 0;
  const ctx: CordisContext = {
    get() {
      return {
        getFrom(name: string) {
          return name === 'TRACEROOT_ENABLED' ? { source: 'process', value: 'true' } : undefined;
        },
      };
    },
    logger: {
      warn() {
        throw new Error('headless logger must not handle the warning');
      },
    },
    on() {
      registered += 1;
      return () => {};
    },
    effect() {
      return () => {};
    },
  };

  apply(ctx, {});
  assert.equal(warnings.mock.calls.length, 1);
  assert.match(String(warnings.mock.calls[0].arguments[0]), /TRACEROOT_API_KEY/);
  assert.equal(registered, 0);
});

test('trusted env config rejects overrides and unsafe destinations', () => {
  const env = {
    TRACEROOT_ENABLED: 'true',
    TRACEROOT_API_KEY: 'env-key',
    TRACEROOT_HOST_URL: 'https://self-hosted.example.com/',
  };
  const resolved = resolveConfig({}, env);
  assert.equal(resolved.enabled, true);
  assert.equal(resolved.otlpEndpoint, 'https://self-hosted.example.com/api/v1/public/traces');
  assert.equal(resolveConfig({ apiKey: 'override' }, env).enabled, false);
  assert.equal(resolveConfig({ hostUrl: 'https://other.example' }, env).enabled, false);
  for (const host of [
    'http://example.com',
    'https://user@example.com',
    'https://example.com/path',
    'https://example.com/?x=1',
  ]) {
    assert.equal(resolveConfig({}, { ...env, TRACEROOT_HOST_URL: host }).enabled, false);
  }
});
test('package.json and cordis.patch.yml declare valid dsh bundle metadata', () => {
  const root = join(import.meta.dirname, '..', '..');
  const pkg = JSON.parse(readFileSync(join(root, 'package.json'), 'utf8')) as {
    name: string;
    version: string;
    dsh?: { bundle?: { patch?: string } };
  };
  assert.equal(pkg.name, '@traceroot-ai/deepseek-harness');
  assert.equal(SDK_NAME, pkg.name);
  assert.equal(SDK_VERSION, pkg.version);
  assert.equal(pkg.dsh?.bundle?.patch, './cordis.patch.yml');

  const patch = readFileSync(join(root, 'cordis.patch.yml'), 'utf8');
  assert.match(patch, /@traceroot-ai\/deepseek-harness/);
});

test('failed settlement reports final usage once, excludes incomplete retry accounting', () => {
  const { exporter, bridge } = makeBridge();
  const session = { id: 'retry' };
  let seq = 0;
  const emit = (type: string, data: Record<string, unknown>) =>
    bridge.onSessionEvent(session, { seq: seq++, time: Date.now(), type, data });
  emit('turn/start', { turn: 1 });
  emit('request/header', { header: { config: { model: 'deepseek-chat', provider: 'deepseek' } } });
  emit('step/start', { turn: 1, step: 1 });
  const usage = (inputTokens: number) => ({
    type: 'chunk',
    chunk: {
      type: 'usage',
      usage: { inputTokens, outputTokens: 1, cacheReadTokens: 2, cacheWriteTokens: 0 },
    },
  });
  emit('assistant/attempt', { turn: 1, step: 1, stream: [usage(4), usage(8)] });
  emit('llm/retry-started', { turn: 1, step: 1 });
  emit('assistant/message', {
    turn: 1,
    step: 1,
    usage: { inputTokens: 10, outputTokens: 7, cacheReadTokens: 40, cacheWriteTokens: 5 },
  });
  emit('step/start', { turn: 1, step: 2 });
  emit('assistant/attempt', { turn: 1, step: 2, stream: [] });
  emit('turn/end', { turn: 1, reason: { kind: 'completed' } });
  const spans = exporter.getFinishedSpans();
  assert.equal(spans.length, 4);
  assert.equal(spans[0].attributes['gen_ai.usage.input_tokens'], 8);
  assert.equal(spans[0].attributes['traceroot.llm.usage.input_is_net'], true);
  assert.equal(spans[1].attributes['gen_ai.usage.input_tokens'], 10);
  assert.equal(spans[2].attributes['gen_ai.request.model'], undefined);
  assert.equal(spans[2].attributes['dsh.usage.status'], 'unknown');
  assert.equal(spans[3].attributes['dsh.usage.excluded_attempts'], 1);
});

test('active session cap, inherited history and child session exclusion', async () => {
  const { exporter, bridge } = makeBridge();
  const start = { seq: 1, time: 100, type: 'turn/start', data: { turn: 1 } };
  bridge.onSessionEvent({ id: 'history', firstLiveSeq: 2 }, start);
  bridge.onSessionEvent({ id: 'child', header: { origin: 'subagent' } }, start);
  for (let i = 0; i < 33; i++) {
    bridge.onSessionEvent({ id: `session-${i}` }, start);
    bridge.onSessionEvent({ id: `session-${i}` }, start);
  }
  for (let i = 0; i < 33; i++) {
    bridge.onSessionDisposed({ id: `session-${i}` });
  }
  assert.equal(exporter.getFinishedSpans().length, 32);
  assert.ok(
    exporter.getFinishedSpans().every((span) => span.attributes['dsh.trace.incomplete'] === true),
  );
  await bridge.shutdown();
});

test('disabled content omits user, reasoning, tool and raw error content', () => {
  const exporter = new InMemorySpanExporter();
  const runtime = createOtelRuntime(
    resolveConfig({}, { TRACEROOT_ENABLED: 'true', TRACEROOT_API_KEY: 'fixture-only' }),
    new SimpleSpanProcessor(exporter),
  );
  const bridge = new DshTraceBridge(runtime, false);
  const session = { id: 'privacy' };
  let seq = 0;
  const emit = (type: string, data: Record<string, unknown>) =>
    bridge.onSessionEvent(session, { seq: seq++, time: Date.now(), type, data });
  emit('turn/start', { turn: 1 });
  emit('user/message', { source: { kind: 'user' }, content: 'private-sentinel' });
  emit('assistant/message', {
    turn: 1,
    step: 1,
    message: {
      source: { model: 'deepseek-chat' },
      content: [{ type: 'reasoning', text: 'private-sentinel' }],
    },
    usage: { inputTokens: 1, outputTokens: 1, cacheReadTokens: 0, cacheWriteTokens: 0 },
  });
  emit('tool/call', { turn: 1, callId: 'call', name: 'read', arguments: 'private-sentinel' });
  emit('tool/result', {
    turn: 1,
    message: { toolCallId: 'call', isError: true, content: 'private-sentinel' },
    error: { reason: 'private-sentinel' },
  });
  emit('turn/end', { turn: 1, reason: { kind: 'error', error: { message: 'private-sentinel' } } });
  assert.equal(exporter.getFinishedSpans().length, 3);
  for (const span of exporter.getFinishedSpans()) {
    assert.doesNotMatch(
      JSON.stringify({ attributes: span.attributes, status: span.status, events: span.events }),
      /private-sentinel/,
    );
  }
});

test('attempt, pending tool and total child caps count omitted events once', () => {
  const { exporter, bridge } = makeBridge();
  const session = { id: 'capacity' };
  let seq = 0;
  const emit = (type: string, data: Record<string, unknown>) =>
    bridge.onSessionEvent(session, {
      seq: seq++,
      time: Date.now(),
      type,
      data: { turn: 1, ...data },
    });
  emit('turn/start', {});
  for (let i = 0; i < 129; i++) emit('assistant/message', { step: i });
  for (let i = 0; i < 129; i++) emit('tool/call', { callId: String(i), name: 'read' });
  for (let i = 0; i < 128; i++) emit('tool/result', { message: { toolCallId: String(i) } });
  for (let i = 0; i < 257; i++) {
    emit('tool/call', { callId: String(i + 200), name: 'read' });
    emit('tool/result', { message: { toolCallId: String(i + 200) } });
  }
  emit('turn/end', {});
  const spans = exporter.getFinishedSpans();
  assert.equal(spans.length, 513);
  const root = spans.at(-1)!;
  assert.equal(root.attributes['dsh.trace.dropped_events'], 3);
  assert.equal(root.attributes['dsh.usage.excluded_attempts'], 129);
  assert.equal(root.attributes['dsh.trace.incomplete'], true);
});

test('global retained content budget omits overflow and releases on disposal', () => {
  const { exporter, bridge } = makeBridge();
  const text = 'x'.repeat(4096);
  let seq = 0;
  for (let i = 0; i < 5; i++) {
    const session = { id: 'budget-' + i };
    bridge.onSessionEvent(session, {
      seq: seq++,
      time: 100,
      type: 'turn/start',
      data: { turn: 1 },
    });
    for (let j = 0; j < 128; j++) {
      bridge.onSessionEvent(session, {
        seq: seq++,
        time: 101,
        type: 'tool/call',
        data: { turn: 1, callId: String(j), name: 'read', arguments: text },
      });
    }
  }
  const last = { id: 'budget-4' };
  bridge.onSessionEvent(last, {
    seq: seq++,
    time: 102,
    type: 'tool/result',
    data: { turn: 1, message: { toolCallId: '0' } },
  });
  assert.equal(exporter.getFinishedSpans()[0].attributes['gen_ai.tool.call.arguments'], undefined);
  bridge.onSessionDisposed({ id: 'budget-0' });
  bridge.onSessionEvent(last, {
    seq: seq++,
    time: 103,
    type: 'tool/call',
    data: { turn: 1, callId: 'new', name: 'read', arguments: text },
  });
  bridge.onSessionEvent(last, {
    seq: seq++,
    time: 104,
    type: 'tool/result',
    data: { turn: 1, message: { toolCallId: 'new' } },
  });
  assert.equal(exporter.getFinishedSpans().at(-1)!.attributes['gen_ai.tool.call.arguments'], text);
});

test('unsettled model step is excluded once at turn close', () => {
  const { exporter, bridge } = makeBridge();
  const session = { id: 'unsettled' };
  bridge.onSessionEvent(session, { seq: 1, time: 100, type: 'turn/start', data: { turn: 1 } });
  bridge.onSessionEvent(session, {
    seq: 2,
    time: 101,
    type: 'step/start',
    data: { turn: 1, step: 1 },
  });
  bridge.onSessionEvent(session, {
    seq: 3,
    time: 102,
    type: 'step/end',
    data: { turn: 1, step: 1 },
  });
  bridge.onSessionEvent(session, {
    seq: 4,
    time: 103,
    type: 'turn/end',
    data: { turn: 1, reason: { kind: 'error' } },
  });
  assert.equal(exporter.getFinishedSpans().length, 1);
  assert.equal(exporter.getFinishedSpans()[0].attributes['dsh.usage.excluded_attempts'], 1);
});

test('current session route accounts for failed settlements across turns and resume', async () => {
  const { exporter, bridge } = makeBridge();
  const header = { config: { model: 'deepseek-chat', provider: 'deepseek' } };
  const session: DshSession = { id: 'settlement-route', requestHeader: () => header };
  let seq = 0;
  const emit = (type: string, data: Record<string, unknown>) =>
    bridge.onSessionEvent(session, {
      seq: seq++,
      time: 1000 + seq,
      type,
      data,
    });
  const usage = {
    inputTokens: 10,
    outputTokens: 2,
    cacheReadTokens: 3,
    cacheWriteTokens: 0,
    totalTokens: 15,
  };
  for (const turn of [1, 2]) {
    emit('turn/start', { turn });
    emit('step/start', { turn, step: 1 });
    if (turn === 1) emit('request/header', { header });
    emit('assistant/attempt', {
      turn,
      step: 1,
      stream: [{ type: 'chunk', chunk: { type: 'usage', usage } }],
    });
    emit('turn/end', { turn, reason: { kind: 'error' } });
  }
  const spans = exporter
    .getFinishedSpans()
    .filter((s) => s.attributes['traceroot.span.type'] === 'LLM');
  assert.equal(spans.length, 2);
  for (const span of spans) {
    assert.equal(span.attributes['gen_ai.request.model'], 'deepseek-chat');
    assert.equal(span.attributes['gen_ai.usage.input_tokens'], 10);
    assert.equal(span.attributes['gen_ai.usage.cache_read.input_tokens'], 3);
    assert.equal(span.status.code, SpanStatusCode.ERROR);
  }
  const resumed: DshSession = {
    id: 'resumed-route',
    firstLiveSeq: 100,
    requestHeader: () => header,
  };
  bridge.onSessionEvent(resumed, { seq: 100, time: 2000, type: 'turn/start', data: { turn: 3 } });
  bridge.onSessionEvent(resumed, {
    seq: 101,
    time: 2001,
    type: 'assistant/attempt',
    data: { turn: 3, step: 1, usage },
  });
  bridge.onSessionEvent(resumed, { seq: 102, time: 2002, type: 'turn/end', data: { turn: 3 } });
  assert.equal(
    exporter.getFinishedSpans().filter((s) => s.attributes['gen_ai.usage.input_tokens'] === 10)
      .length,
    3,
  );
  await bridge.shutdown();
});

test('enabled capture includes bounded tool error messages without serializing raw error objects', async () => {
  const { exporter, bridge } = makeBridge();
  const session: DshSession = { id: 'tool-error-privacy' };
  let seq = 0;
  const emit = (type: string, data: Record<string, unknown>) =>
    bridge.onSessionEvent(session, {
      seq: seq++,
      time: 1000 + seq,
      type,
      data,
    });
  emit('turn/start', { turn: 1 });
  for (const [i, indicator] of [
    { isError: true },
    { error: { message: 'RAW_OBJECT_SENTINEL' } },
  ].entries()) {
    emit('tool/call', {
      turn: 1,
      callId: `call-${i}`,
      name: 'read',
      arguments: '{"path":"fixture"}',
    });
    emit('tool/result', {
      turn: 1,
      ...indicator,
      message: {
        toolCallId: `call-${i}`,
        ...('isError' in indicator ? indicator : {}),
        content: [{ type: 'text', text: 'Error: RAW_ERROR_SENTINEL' }],
      },
    });
  }
  emit('turn/end', { turn: 1 });
  const tools = exporter
    .getFinishedSpans()
    .filter((s) => s.attributes['traceroot.span.type'] === 'TOOL');
  assert.equal(tools.length, 2);
  for (const span of tools) {
    assert.equal(span.status.code, SpanStatusCode.ERROR);
    assert.equal(span.attributes['gen_ai.tool.call.arguments'], '{"path":"fixture"}');
    assert.equal(span.attributes['gen_ai.tool.call.result'], undefined);
    assert.equal(span.status.message, 'Error: RAW_ERROR_SENTINEL');
    assert.equal(span.events[0].name, 'exception');
    assert.equal(span.events[0].attributes?.['exception.type'], 'ToolError');
    assert.doesNotMatch(
      JSON.stringify({ attributes: span.attributes, status: span.status, events: span.events }),
      /RAW_OBJECT_SENTINEL/,
    );
  }
  await bridge.shutdown();
});

test('later model attempts include tool results and tools retain their requesting model parent', async () => {
  const { exporter, bridge } = makeBridge();
  const session = { id: 'tool-context' };
  let seq = 0;
  const emit = (type: string, data: Record<string, unknown>) =>
    bridge.onSessionEvent(session, {
      seq: seq++,
      time: 1000 + seq,
      type,
      data: { turn: 1, ...data },
    });
  const usage = { inputTokens: 1, outputTokens: 1, cacheReadTokens: 0, cacheWriteTokens: 0 };
  emit('turn/start', {});
  emit('user/message', { source: { kind: 'user' }, content: 'Read the synthetic fixture' });
  emit('step/start', { step: 1 });
  emit('assistant/message', {
    step: 1,
    message: { source: { model: 'deepseek-chat' }, content: 'Reading' },
    usage,
  });
  emit('tool/call', { step: 1, callId: 'first', name: 'read', arguments: 'fixture.txt' });
  emit('tool/result', { step: 1, message: { toolCallId: 'first', content: 'fixture-count=7' } });
  emit('step/start', { step: 2 });
  emit('assistant/message', {
    step: 2,
    message: { source: { model: 'deepseek-chat' }, content: 'Inspecting' },
    usage,
  });
  emit('tool/call', {
    step: 2,
    callId: 'unfinished',
    name: 'read',
    arguments: '{"path":"unfinished.txt"}',
  });
  emit('turn/end', {});
  const spans = exporter.getFinishedSpans();
  const models = spans.filter((span) => span.attributes['traceroot.span.type'] === 'LLM');
  const tools = spans.filter((span) => span.attributes['traceroot.span.type'] === 'TOOL');
  assert.equal(models.length, 2);
  assert.equal(tools.length, 2);
  assert.equal(models[0].attributes['traceroot.span.input'], 'Read the synthetic fixture');
  assert.match(String(models[1].attributes['traceroot.span.input']), /fixture-count=7/);
  assert.equal(tools[0].parentSpanId, models[0].spanContext().spanId);
  assert.equal(tools[1].parentSpanId, models[1].spanContext().spanId);
  assert.equal(tools[1].attributes['traceroot.trace.session_id'], session.id);
  assert.equal(tools[1].attributes['dsh.trace.incomplete'], true);
  assert.equal(tools[1].attributes['gen_ai.tool.call.arguments'], '{"path":"unfinished.txt"}');
  assert.equal(tools[1].events[0].attributes?.['exception.type'], 'IncompleteToolCall');
  assert.deepEqual(
    tools[1].events[0].time,
    spans.find((span) => span.attributes['traceroot.span.type'] === 'AGENT')!.endTime,
  );
  await bridge.shutdown();
});

test('content fields preserve 20000 Unicode characters and omit reasoning', async () => {
  const { exporter, bridge } = makeBridge();
  const session = { id: 'unicode-content' };
  const text = '😀'.repeat(20001);
  const expected = '😀'.repeat(20000);
  let seq = 0;
  const emit = (type: string, data: Record<string, unknown>) =>
    bridge.onSessionEvent(session, {
      seq: seq++,
      time: 1000 + seq,
      type,
      data: { turn: 1, ...data },
    });
  emit('turn/start', {});
  emit('user/message', { source: { kind: 'user' }, content: [{ type: 'text', text }] });
  emit('assistant/message', {
    step: 1,
    message: {
      source: { model: 'deepseek-chat' },
      content: [
        { type: 'reasoning', text: 'REASONING_SENTINEL' },
        { type: 'text', text },
      ],
    },
    usage: { inputTokens: 1, outputTokens: 1, cacheReadTokens: 0, cacheWriteTokens: 0 },
  });
  emit('tool/call', { step: 1, callId: 'read', name: 'read', arguments: text });
  emit('tool/result', { message: { toolCallId: 'read', content: text } });
  emit('tool/call', { step: 1, callId: 'fail', name: 'read' });
  emit('tool/result', { message: { toolCallId: 'fail', content: text, isError: true } });
  emit('turn/end', {});
  const spans = exporter.getFinishedSpans();
  const root = spans.find((span) => span.attributes['traceroot.span.type'] === 'AGENT')!;
  const model = spans.find((span) => span.attributes['traceroot.span.type'] === 'LLM')!;
  const tools = spans.filter((span) => span.attributes['traceroot.span.type'] === 'TOOL');
  assert.equal(root.attributes['traceroot.span.input'], expected);
  assert.equal(root.attributes['traceroot.span.output'], expected);
  assert.equal(model.attributes['traceroot.span.input'], expected);
  assert.equal(model.attributes['traceroot.span.output'], expected);
  assert.equal(tools[0].attributes['gen_ai.tool.call.arguments'], expected);
  assert.equal(tools[0].attributes['gen_ai.tool.call.result'], expected);
  assert.equal(tools[1].status.message, expected);
  assert.doesNotMatch(
    JSON.stringify(
      spans.map((span) => ({
        attributes: span.attributes,
        status: span.status,
        events: span.events,
      })),
    ),
    /REASONING_SENTINEL|�/,
  );
  await bridge.shutdown();
});

test('the retained-state budget accounts for multibyte model and tool text and recovers after disposal', async () => {
  const { exporter, bridge } = makeBridge();
  const text = '😀'.repeat(20000);
  const session = { id: 'unicode-budget' };
  let seq = 0;
  const emit = (target: DshSession, type: string, data: Record<string, unknown>) =>
    bridge.onSessionEvent(target, {
      seq: seq++,
      time: 1000 + seq,
      type,
      data: { turn: 1, ...data },
    });
  emit(session, 'turn/start', {});
  emit(session, 'user/message', { source: { kind: 'user' }, content: text });
  emit(session, 'assistant/message', {
    step: 1,
    message: { source: { model: 'deepseek-chat' }, content: text },
    usage: { inputTokens: 1, outputTokens: 1, cacheReadTokens: 0, cacheWriteTokens: 0 },
  });
  // 26 fields of 80000 bytes fit; the 27th must be omitted.
  for (let i = 0; i < 25; i++)
    emit(session, 'tool/call', { step: 1, callId: String(i), name: 'read', arguments: text });
  emit(session, 'tool/result', { message: { toolCallId: '24' } });
  const omitted = exporter.getFinishedSpans().at(-1)!;
  assert.equal(omitted.attributes['gen_ai.tool.call.arguments'], undefined);
  const other = { id: 'unicode-budget-other' };
  emit(other, 'turn/start', {});
  emit(other, 'user/message', { source: { kind: 'user' }, content: text });
  bridge.onSessionDisposed(session);
  emit(other, 'tool/call', { callId: 'recovered', name: 'read', arguments: text });
  emit(other, 'tool/result', { message: { toolCallId: 'recovered' } });
  assert.equal(exporter.getFinishedSpans().at(-1)!.attributes['gen_ai.tool.call.arguments'], text);
  emit(other, 'turn/end', {});
  const root = exporter.getFinishedSpans().at(-1)!;
  assert.equal(root.attributes['traceroot.span.input'], undefined);
  assert.equal(root.attributes['dsh.trace.incomplete'], true);
  await bridge.shutdown();
});

test('ordinary rewind sessions capture only live turns while child and unknown origins stay excluded', async () => {
  const { exporter, bridge } = makeBridge();
  for (const origin of [undefined, 'rewind', 'subagent', 'side', 'future-unknown']) {
    const header = { origin, parentSession: 'source', isSeeded: true, cwd: '/private' };
    const session: DshSession = {
      id: `origin-${origin ?? 'ordinary'}`,
      header,
      firstLiveSeq: 100,
    };
    bridge.onSessionEvent(session, { seq: 1, time: 100, type: 'turn/start', data: { turn: 0 } });
    bridge.onSessionEvent(session, { seq: 2, time: 101, type: 'turn/end', data: { turn: 0 } });
    bridge.onSessionEvent(session, { seq: 100, time: 200, type: 'turn/start', data: { turn: 1 } });
    bridge.onSessionEvent(session, { seq: 101, time: 201, type: 'turn/end', data: { turn: 1 } });
  }
  const roots = exporter.getFinishedSpans();
  assert.equal(roots.length, 2);
  assert.notEqual(roots[0].spanContext().traceId, roots[1].spanContext().traceId);
  for (const [index, root] of roots.entries()) {
    assert.equal(root.parentSpanId, undefined);
    assert.deepEqual(root.attributes, {
      'traceroot.span.type': 'AGENT',
      'traceroot.trace.session_id': ['origin-ordinary', 'origin-rewind'][index],
      'dsh.turn': 1,
      'dsh.parent_session_id': 'source',
      'dsh.is_seeded': true,
      'dsh.usage.excluded_attempts': 0,
    });
  }
  await bridge.shutdown();
});

test('live root inputs remain inside the global retained-text budget as model context rolls forward', async () => {
  const { exporter, bridge } = makeBridge();
  const input = '😀'.repeat(20000);
  const result = 'x'.repeat(20000);
  for (let i = 0; i < 32; i++) {
    const session = { id: `root-budget-${i}` };
    const emit = (seq: number, type: string, data: Record<string, unknown>) =>
      bridge.onSessionEvent(session, { seq, time: 1000 + seq, type, data: { turn: 1, ...data } });
    emit(0, 'turn/start', {});
    emit(1, 'user/message', { source: { kind: 'user' }, content: input });
    emit(2, 'tool/call', { callId: 'read', name: 'read' });
    emit(3, 'tool/result', { message: { toolCallId: 'read', content: result } });
  }
  // All 32 roots were simultaneously live before disposal.
  for (let i = 0; i < 32; i++) bridge.onSessionDisposed({ id: `root-budget-${i}` });
  const roots = exporter
    .getFinishedSpans()
    .filter((span) => span.attributes['traceroot.span.type'] === 'AGENT');
  assert.equal(roots.length, 32);
  const rootInputBytes = roots.reduce(
    (total, span) =>
      total + Buffer.byteLength(String(span.attributes['traceroot.span.input'] ?? '')),
    0,
  );
  assert.ok(rootInputBytes <= 2 * 1024 * 1024, `Live roots retained ${rootInputBytes} input bytes`);
  assert.ok(roots.some((span) => Number(span.attributes['dsh.trace.dropped_events']) > 0));
  await bridge.shutdown();
});

test('lineage fields are validated independently and only on roots', async () => {
  const { exporter, bridge } = makeBridge(false);
  const limit = '😀'.repeat(64);
  for (const [parentSession, isSeeded, parent, seeded] of [
    [limit, false, limit, false],
    [limit + 'x', true, undefined, true],
    ['   ', 'true', undefined, undefined],
    [42, 1, undefined, undefined],
    ['source', null, 'source', undefined],
    [undefined, undefined, undefined, undefined],
  ] as const) {
    const session = { id: 'child', header: { parentSession, isSeeded } } as DshSession;
    bridge.onSessionEvent(session, { seq: 0, time: 100, type: 'turn/start', data: {} });
    bridge.onSessionEvent(session, { seq: 1, time: 101, type: 'assistant/message', data: {} });
    bridge.onSessionEvent(session, { seq: 2, time: 102, type: 'turn/end', data: {} });
    const [model, root] = exporter.getFinishedSpans().slice(-2);
    assert.equal(root.attributes['dsh.parent_session_id'], parent);
    assert.equal(root.attributes['dsh.is_seeded'], seeded);
    assert.equal(model.attributes['dsh.parent_session_id'], undefined);
    assert.equal(model.attributes['dsh.is_seeded'], undefined);
  }
  await bridge.shutdown();
});
