import {
  ROOT_CONTEXT,
  SpanStatusCode,
  trace,
  type Context as OtelContext,
  type Span,
} from '@opentelemetry/api';
import type { OtelRuntime } from './otlp.js';
import type { ContentBlock, DshSession, DshSessionEvent, TokenUsage } from './types.js';

interface PendingToolCall {
  callId: string;
  name: string;
  arguments?: string;
  startTimeMs: number;
  turn: number;
  step: number;
}

interface TurnState {
  sessionId: string;
  turn: number;
  rootSpan: Span;
  rootContext: OtelContext;
  hasInput: boolean;
  lastSeq: number;
  attempts: number;
  children: number;
  excluded: number;
  dropped: number;
  lastUserText?: string;
  lastAssistantText?: string;
  model?: string;
  provider?: string;
  stepStartTimes: Map<number, number>;
  pendingToolCalls: Map<string, PendingToolCall>;
}

const MAX_ATTR_BYTES = 4096;
const MAX_SESSIONS = 32;
const MAX_ATTEMPTS = 128;
const MAX_CHILDREN = 512;

function truncate(value: string): string {
  const bytes = Buffer.from(value.slice(0, MAX_ATTR_BYTES));
  if (bytes.length <= MAX_ATTR_BYTES) return bytes.toString();
  return new TextDecoder().decode(bytes.subarray(0, MAX_ATTR_BYTES), { stream: true });
}

function extractMessageText(message: unknown): string | undefined {
  if (!message || typeof message !== 'object') return undefined;
  const content = (message as { content?: unknown }).content;
  if (typeof content === 'string') return content;
  if (!Array.isArray(content)) return undefined;

  const parts: string[] = [];
  for (const block of content as ContentBlock[]) {
    if (!block || typeof block !== 'object') continue;
    if (block.type === 'text' && typeof block.text === 'string') {
      parts.push(truncate(block.text));
      if (parts.join('').length >= MAX_ATTR_BYTES) break;
    }
  }
  return parts.length > 0 ? parts.join('\n') : undefined;
}

function usageFrom(data: Record<string, unknown>): TokenUsage | undefined {
  let sample = data.usage;
  if (sample === undefined && Array.isArray(data.stream)) {
    for (let i = data.stream.length - 1; i >= Math.max(0, data.stream.length - 16384); i--) {
      const record = data.stream[i];
      if (record?.type === 'chunk' && record.chunk?.type === 'usage') {
        sample = record.chunk.usage;
        break;
      }
    }
  }
  if (!sample || typeof sample !== 'object') return;
  const u = sample as TokenUsage;
  const count = (n: unknown): n is number => Number.isSafeInteger(n) && Number(n) >= 0;
  if (!count(u.inputTokens) || !count(u.outputTokens)) return;
  for (const n of [u.cacheReadTokens, u.cacheWriteTokens, u.reasoningTokens, u.totalTokens]) {
    if (n !== undefined && !count(n)) return;
  }
  const total = u.inputTokens + u.outputTokens + (u.cacheReadTokens ?? 0) + (u.cacheWriteTokens ?? 0);
  if (!count(total) || (u.totalTokens !== undefined && u.totalTokens !== total) ||
      ((u.cacheReadTokens === undefined || u.cacheWriteTokens === undefined) && u.totalTokens !== total) ||
      (u.reasoningTokens ?? 0) > u.outputTokens) return;
  return u;
}

function sessionKey(sessionId: string, turn: number): string {
  return JSON.stringify([sessionId, turn]);
}

export class DshTraceBridge {
  private readonly runtime: OtelRuntime;
  private readonly turns = new Map<string, TurnState>();
  private stopped = false;
  private flushPending = false;
  private lastFlushWarning = 0;
  private lastAdmissionWarning = 0;
  private readonly captureContent: boolean;

  constructor(runtime: OtelRuntime, captureContent = false) {
    this.runtime = runtime;
    this.captureContent = captureContent;
  }

  onSessionEvent(session: DshSession, event: DshSessionEvent): void {
    if (this.stopped || session.header?.origin || Buffer.byteLength(session.id) > 256) return;
    const inheritedCount = Math.max(session.inheritedEventCount ?? 0, session.firstLiveSeq ?? 0);
    if (event.seq < inheritedCount) return;
    const existing = this.getLatestTurn(session.id);
    if (existing && event.seq <= existing.lastSeq) return;
    if (existing) existing.lastSeq = event.seq;

    const data = event.data ?? {};
    switch (event.type) {
      case 'turn/start':
        this.handleTurnStart(session.id, event.time, data);
        this.handleRequestHeader(session.id, { header: session.requestHeader?.() });
        { const state = this.getLatestTurn(session.id); if (state) state.lastSeq = event.seq; }
        break;
      case 'user/message':
        this.handleUserMessage(session.id, data);
        break;
      case 'request/header':
        this.handleRequestHeader(session.id, data);
        break;
      case 'llm/retry-started':
      case 'step/start':
        this.handleStepStart(session.id, event.time, data);
        break;
      case 'step/end': {
        const state = this.getLatestTurn(session.id, data.turn);
        if (state) this.excludeUnsettled(state);
        break;
      }
      case 'assistant/attempt':
      case 'assistant/message':
        this.handleAssistantMessage(session.id, event.time, data, event.type === 'assistant/attempt');
        break;
      case 'tool/call':
        this.handleToolCall(session.id, event.time, data);
        break;
      case 'tool/result':
        this.handleToolResult(session.id, event.time, data);
        break;
      case 'turn/end':
        this.handleTurnEnd(session.id, event.time, data);
        break;
      default:
        break;
    }
  }

  onSessionDisposed(session: DshSession): void {
    const now = Date.now();
    for (const [key, state] of this.turns.entries()) {
      if (state.sessionId === session.id) {
        this.closeIncomplete(state, now);
        this.turns.delete(key);
      }
    }

  }

  async shutdown(): Promise<void> {
    this.stopped = true;
    const now = Date.now();
    for (const state of this.turns.values()) {
      this.closeIncomplete(state, now);
    }
    this.turns.clear();

    await this.runtime.shutdown();
  }

  private getLatestTurn(sessionId: string, turnNum?: unknown): TurnState | undefined {
    if (typeof turnNum === 'number') {
      return this.turns.get(sessionKey(sessionId, turnNum));
    }
    for (const state of this.turns.values()) {
      if (state.sessionId === sessionId) return state;
    }
    return undefined;
  }

  private handleTurnStart(sessionId: string, timeMs: number, data: Record<string, unknown>): void {
    const turn = typeof data.turn === 'number' ? data.turn : 0;
    const key = sessionKey(sessionId, turn);
    if (this.getLatestTurn(sessionId)) return;
    if (this.turns.size >= MAX_SESSIONS) {
      if (Date.now() - this.lastAdmissionWarning >= 60000) {
        this.lastAdmissionWarning = Date.now();
        console.warn('[traceroot] session_capacity');
      }
      return;
    }

    const rootSpan = this.runtime.tracer.startSpan('dsh.turn', {
      startTime: timeMs,
      attributes: {
        'traceroot.span.type': 'AGENT',
        'traceroot.trace.session_id': sessionId,
        'dsh.turn': turn,
      },
    }, ROOT_CONTEXT);
    const rootContext = trace.setSpan(ROOT_CONTEXT, rootSpan);

    this.turns.set(key, {
      sessionId,
      turn,
      rootSpan,
      rootContext,
      hasInput: false,
      lastSeq: -1, attempts: 0, children: 0, excluded: 0, dropped: 0,
      stepStartTimes: new Map(),
      pendingToolCalls: new Map(),
    });
  }

  private handleUserMessage(sessionId: string, data: Record<string, unknown>): void {
    const state = this.getLatestTurn(sessionId, data.turn);
    if (!state) return;
    if (!this.captureContent || state.hasInput || (data.source as { kind?: string } | undefined)?.kind !== 'user') return;
    if (this.retainedBytes() > 2 * 1024 * 1024 - MAX_ATTR_BYTES) { this.markIncomplete(state); return; }
    const text = extractMessageText(data);
    if (text === undefined) return;
    state.lastUserText = truncate(text);
    if (!state.hasInput) {
      state.rootSpan.setAttribute('traceroot.span.input', truncate(text));
      state.hasInput = true;
    }
  }

  private handleRequestHeader(sessionId: string, data: Record<string, unknown>): void {
    const header = data.header as { config?: { model?: unknown; provider?: unknown } } | undefined;
    const model = typeof header?.config?.model === 'string' ? header.config.model : undefined;
    const provider = typeof header?.config?.provider === 'string' ? header.config.provider : undefined;
    if (!model && !provider) return;


    const state = this.getLatestTurn(sessionId);
    if (state) {
      state.model = model && Buffer.byteLength(model) <= 256 ? model : undefined;
      state.provider = provider && Buffer.byteLength(provider) <= 256 ? provider : undefined;
    }
  }

  private handleStepStart(sessionId: string, timeMs: number, data: Record<string, unknown>): void {
    const state = this.getLatestTurn(sessionId, data.turn);
    if (!state || typeof data.step !== 'number') return;
    this.excludeUnsettled(state);
    state.stepStartTimes.set(data.step, timeMs);
  }

  private handleAssistantMessage(
    sessionId: string,
    timeMs: number,
    data: Record<string, unknown>,
    failed = false,
  ): void {
    const state = this.getLatestTurn(sessionId, data.turn);
    if (!state) return;

    const step = typeof data.step === 'number' ? data.step : 0;
    const startTimeMs = state.stepStartTimes.get(step) ?? timeMs;
    state.stepStartTimes.delete(step);
    if (state.attempts >= MAX_ATTEMPTS) {
      this.markIncomplete(state);
      state.excluded++;
      return;
    }
    if (!this.admitChild(state)) {
      state.excluded++;
      return;
    }
    state.attempts++;
    let outputText = this.captureContent && !failed ? extractMessageText(data.message) : undefined;
    if (outputText !== undefined && this.retainedBytes() <= 2 * 1024 * 1024 - MAX_ATTR_BYTES) {
      state.lastAssistantText = truncate(outputText);
    } else if (outputText !== undefined) {
      outputText = undefined;
      this.markIncomplete(state);
    }

    const attrs: Record<string, string | number | boolean> = {
      'traceroot.span.type': 'LLM',
      'traceroot.trace.session_id': sessionId,
      'dsh.turn': state.turn,
      'dsh.step': step,
    };
    const source = (data.message as { source?: { model?: string; provider?: string } } | undefined)?.source;
    const model = source?.model ?? state.model;
    const provider = source?.provider ?? state.provider;
    const usage = usageFrom(data);
    if (usage && model && Buffer.byteLength(model) <= 256) {
      attrs['gen_ai.request.model'] = model;
      if (provider && Buffer.byteLength(provider) <= 256) attrs['gen_ai.system'] = provider;
      attrs['traceroot.llm.usage.input_is_net'] = true;
      attrs['gen_ai.usage.input_tokens'] = usage.inputTokens;
      attrs['gen_ai.usage.output_tokens'] = usage.outputTokens;
      attrs['gen_ai.usage.cache_read.input_tokens'] = usage.cacheReadTokens ?? 0;
      attrs['gen_ai.usage.cache_creation.input_tokens'] = usage.cacheWriteTokens ?? 0;
      if (usage.reasoningTokens !== undefined) attrs['gen_ai.usage.reasoning_tokens'] = usage.reasoningTokens;
      if (state.lastUserText !== undefined) attrs['traceroot.span.input'] = truncate(state.lastUserText);
      if (outputText !== undefined) attrs['traceroot.span.output'] = truncate(outputText);
    } else {
      state.excluded++;
      attrs['dsh.usage.status'] = 'unknown';
      attrs['dsh.usage.reason'] = usage ? 'missing_route' : 'incomplete_sample';
      if (model && Buffer.byteLength(model) <= 256) attrs['dsh.model'] = model;
    }
    const spanName = model && Buffer.byteLength(model) <= 256 ? `llm.${model}` : 'dsh.llm';
    const llmSpan = this.runtime.tracer.startSpan(
      spanName,
      { startTime: startTimeMs, attributes: attrs },
      state.rootContext,
    );
    if (failed || data.interrupted === true) llmSpan.setStatus({ code: SpanStatusCode.ERROR });
    llmSpan.end(Math.max(timeMs, startTimeMs));
  }

  private handleToolCall(sessionId: string, timeMs: number, data: Record<string, unknown>): void {
    const state = this.getLatestTurn(sessionId, data.turn);
    if (!state) return;
    const callId = typeof data.callId === 'string' ? data.callId : undefined;
    const name = typeof data.name === 'string' ? data.name : 'unknown_tool';
    if (!callId || Buffer.byteLength(callId) > 256 || Buffer.byteLength(name) > 256) { this.markIncomplete(state); return; }
    if (state.pendingToolCalls.has(callId)) return;
    if (state.pendingToolCalls.size >= 128) { this.markIncomplete(state); return; }
    let args: string | undefined;
    if (this.captureContent && typeof data.arguments === 'string') {
      const text = truncate(data.arguments);
      if (this.retainedBytes() + Buffer.byteLength(text) <= 2 * 1024 * 1024) args = text;
      else this.markIncomplete(state);
    }

    state.pendingToolCalls.set(callId, {
      callId,
      name,
      arguments: args,
      startTimeMs: timeMs,
      turn: state.turn,
      step: typeof data.step === 'number' ? data.step : 0,
    });
  }

  private handleToolResult(sessionId: string, timeMs: number, data: Record<string, unknown>): void {
    const state = this.getLatestTurn(sessionId, data.turn);
    if (!state) return;

    const msg = data.message as { toolCallId?: unknown; isError?: unknown } | undefined;
    const callId = typeof msg?.toolCallId === 'string' ? msg.toolCallId : undefined;
    const pending = callId ? state.pendingToolCalls.get(callId) : undefined;
    if (callId) state.pendingToolCalls.delete(callId);

    if (!pending) { this.markIncomplete(state); return; }
    if (!this.admitChild(state)) return;
    const toolName = pending?.name ?? 'dsh.tool';
    const startTimeMs = pending?.startTimeMs ?? timeMs;
    const errored = msg?.isError === true || data.error !== undefined;
    const resultText = this.captureContent && !errored ? extractMessageText(msg) : undefined;

    const attrs: Record<string, string | number | boolean> = {
      'traceroot.span.type': 'TOOL',
      'traceroot.trace.session_id': sessionId,
      'gen_ai.tool.name': toolName,
      'dsh.turn': state.turn,
    };
    if (pending) {
      if (pending.arguments !== undefined) attrs['gen_ai.tool.call.arguments'] = pending.arguments;
      attrs['dsh.step'] = pending.step;
    }
    if (resultText !== undefined) {
      attrs['gen_ai.tool.call.result'] = truncate(resultText);
    }

    const toolSpan = this.runtime.tracer.startSpan(
      toolName,
      { startTime: startTimeMs, attributes: attrs },
      state.rootContext,
    );

    if (errored) {
      toolSpan.setStatus({
        code: SpanStatusCode.ERROR,
        message: 'Tool execution failed',
      });
    }
    toolSpan.end(Math.max(timeMs, startTimeMs));
  }

  private handleTurnEnd(sessionId: string, timeMs: number, data: Record<string, unknown>): void {
    const state = this.getLatestTurn(sessionId, data.turn);
    if (!state) return;

    if (state.lastAssistantText !== undefined) {
      state.rootSpan.setAttribute('traceroot.span.output', truncate(state.lastAssistantText));
    }

    const reason = data.reason as { kind?: unknown; error?: { message?: unknown } } | undefined;
    if (reason?.kind === 'error' || reason?.kind === 'blocked' || reason?.kind === 'aborted') {
      state.rootSpan.setStatus({
        code: SpanStatusCode.ERROR,
        message: 'Turn incomplete',
      });
    }

    this.excludeUnsettled(state);
    this.finishPending(state, timeMs);
    state.rootSpan.setAttribute('dsh.usage.excluded_attempts', state.excluded);
    state.rootSpan.end(timeMs);
    this.turns.delete(sessionKey(sessionId, state.turn));
    if (!this.flushPending) {
      this.flushPending = true;
      void this.runtime.forceFlush().catch(() => {
        if (Date.now() - this.lastFlushWarning >= 60000) {
          this.lastFlushWarning = Date.now();
          console.warn('[traceroot] flush_failed');
        }
      }).finally(() => { this.flushPending = false; });
    }
  }
  private retainedBytes(): number {
    let size = 0;
    for (const state of this.turns.values()) {
      size += Buffer.byteLength(state.lastUserText ?? '') + Buffer.byteLength(state.lastAssistantText ?? '');
      for (const call of state.pendingToolCalls.values()) size += Buffer.byteLength(call.arguments ?? '');
    }
    return size;
  }

  private markIncomplete(state: TurnState): void {
    state.rootSpan.setAttribute('dsh.trace.incomplete', true);
    state.rootSpan.setAttribute('dsh.trace.dropped_events', ++state.dropped);
  }

  private admitChild(state: TurnState): boolean {
    if (state.children >= MAX_CHILDREN) { this.markIncomplete(state); return false; }
    state.children++;
    return true;
  }

  private excludeUnsettled(state: TurnState): void {
    state.excluded += state.stepStartTimes.size;
    state.stepStartTimes.clear();
  }

  private finishPending(state: TurnState, time: number): void {
    for (const pending of state.pendingToolCalls.values()) {
      if (!this.admitChild(state)) continue;
      state.rootSpan.setAttribute('dsh.trace.incomplete', true);
      const span = this.runtime.tracer.startSpan(pending.name, {
        startTime: pending.startTimeMs,
        attributes: { 'traceroot.span.type': 'TOOL', 'dsh.trace.incomplete': true },
      }, state.rootContext);
      span.setStatus({ code: SpanStatusCode.ERROR });
      span.end(Math.max(time, pending.startTimeMs));
    }
    state.pendingToolCalls.clear();
  }

  private closeIncomplete(state: TurnState, time: number): void {
    state.rootSpan.setAttribute('dsh.trace.incomplete', true);
    this.excludeUnsettled(state);
    this.finishPending(state, time);
    state.rootSpan.setAttribute('dsh.usage.excluded_attempts', state.excluded);
    state.rootSpan.setStatus({ code: SpanStatusCode.ERROR });
    state.rootSpan.end(time);
  }

}
