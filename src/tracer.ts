import {
  ROOT_CONTEXT,
  SpanStatusCode,
  trace,
  type Context as OtelContext,
  type Span,
} from '@opentelemetry/api';
import type { OtelRuntime } from './otlp.js';
import { readGitMetadata, resolveLocalWorkingDirectory } from './git.js';
import type {
  ContentBlock,
  CordisContext,
  DshSession,
  DshSessionEvent,
  TokenUsage,
} from './types.js';

interface PendingToolCall {
  callId: string;
  name: string;
  arguments?: string;
  startTimeMs: number;
  turn: number;
  step: number;
  parentContext: OtelContext;
}

interface TurnState {
  sessionId: string;
  turn: number;
  rootSpan: Span;
  rootContext: OtelContext;
  gitAbort?: AbortController;
  hasInput: boolean;
  lastSeq: number;
  attempts: number;
  children: number;
  excluded: number;
  dropped: number;
  rootInput?: string;
  modelInput?: string;
  lastAssistantText?: string;
  model?: string;
  provider?: string;
  stepStartTimes: Map<number, number>;
  modelContexts: Map<number, OtelContext>;
  pendingToolCalls: Map<string, PendingToolCall>;
}

const MAX_ATTR_CHARS = 20000;
const MAX_RETAINED_BYTES = 2 * 1024 * 1024;
const MAX_SESSIONS = 32;
const MAX_ATTEMPTS = 128;
const MAX_CHILDREN = 512;

function truncate(value: string, tail = false): string {
  const chars = Array.from(
    tail ? value.slice(-MAX_ATTR_CHARS * 2) : value.slice(0, MAX_ATTR_CHARS * 2),
  );
  return (tail ? chars.slice(-MAX_ATTR_CHARS) : chars.slice(0, MAX_ATTR_CHARS)).join('');
}

function extractMessageText(message: unknown): string | undefined {
  if (!message || typeof message !== 'object') return undefined;
  const content = (message as { content?: unknown }).content;
  if (typeof content === 'string') return truncate(content);
  if (!Array.isArray(content)) return undefined;

  const parts: string[] = [];
  let characters = 0;
  for (const block of content as ContentBlock[]) {
    if (!block || typeof block !== 'object') continue;
    if (block.type === 'text' && typeof block.text === 'string') {
      const text = truncate(block.text);
      parts.push(text);
      characters += Array.from(text).length + 1;
      if (characters >= MAX_ATTR_CHARS) break;
    }
  }
  return parts.length > 0 ? truncate(parts.join('\n')) : undefined;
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
  const total =
    u.inputTokens + u.outputTokens + (u.cacheReadTokens ?? 0) + (u.cacheWriteTokens ?? 0);
  if (
    !count(total) ||
    (u.totalTokens !== undefined && u.totalTokens !== total) ||
    ((u.cacheReadTokens === undefined || u.cacheWriteTokens === undefined) &&
      u.totalTokens !== total) ||
    (u.reasoningTokens ?? 0) > u.outputTokens
  )
    return;
  return u;
}

function sessionKey(sessionId: string, turn: number): string {
  return JSON.stringify([sessionId, turn]);
}

export class DshTraceBridge {
  private readonly runtime: OtelRuntime;
  private readonly ctx?: CordisContext;
  private readonly turns = new Map<string, TurnState>();
  private stopped = false;
  private flushPending = false;
  private lastFlushWarning = 0;
  private lastAdmissionWarning = 0;
  private readonly captureContent: boolean;

  constructor(runtime: OtelRuntime, captureContent = true, ctx?: CordisContext) {
    this.runtime = runtime;
    this.captureContent = captureContent;
    this.ctx = ctx;
  }

  onSessionEvent(session: DshSession, event: DshSessionEvent): void {
    const origin = session.header?.origin;
    if (
      this.stopped ||
      (origin !== undefined && origin !== 'rewind') ||
      Buffer.byteLength(session.id) > 256
    )
      return;
    const inheritedCount = Math.max(session.inheritedEventCount ?? 0, session.firstLiveSeq ?? 0);
    if (event.seq < inheritedCount) return;
    const existing = this.getLatestTurn(session.id);
    if (existing && event.seq <= existing.lastSeq) return;
    if (existing) existing.lastSeq = event.seq;

    const data = event.data ?? {};
    switch (event.type) {
      case 'turn/start':
        this.handleTurnStart(session, event.time, data);
        this.handleRequestHeader(session.id, { header: session.requestHeader?.() });
        {
          const state = this.getLatestTurn(session.id);
          if (state) state.lastSeq = event.seq;
        }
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
        this.handleAssistantMessage(
          session.id,
          event.time,
          data,
          event.type === 'assistant/attempt',
        );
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

  private handleTurnStart(
    session: DshSession,
    timeMs: number,
    data: Record<string, unknown>,
  ): void {
    const sessionId = session.id;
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

    const rootSpan = this.runtime.tracer.startSpan(
      'DeepSeek Harness Turn',
      {
        startTime: timeMs,
        attributes: {
          'traceroot.span.type': 'AGENT',
          'traceroot.trace.session_id': sessionId,
          'dsh.turn': turn,
        },
      },
      ROOT_CONTEXT,
    );
    const rootContext = trace.setSpan(ROOT_CONTEXT, rootSpan);

    const state: TurnState = {
      sessionId,
      turn,
      rootSpan,
      rootContext,
      hasInput: false,
      lastSeq: -1,
      attempts: 0,
      children: 0,
      excluded: 0,
      dropped: 0,
      stepStartTimes: new Map(),
      modelContexts: new Map(),
      pendingToolCalls: new Map(),
    };
    this.turns.set(key, state);

    const cwd = resolveLocalWorkingDirectory(this.ctx, session);
    if (cwd !== undefined) {
      this.startGitLookup(state, cwd);
    }
  }

  private handleUserMessage(sessionId: string, data: Record<string, unknown>): void {
    const state = this.getLatestTurn(sessionId, data.turn);
    if (!state) return;
    if (
      !this.captureContent ||
      state.hasInput ||
      (data.source as { kind?: string } | undefined)?.kind !== 'user'
    )
      return;
    const text = extractMessageText(data);
    if (text === undefined) return;
    // The root keeps its original input after the rolling model context changes.
    if (this.retainedBytes() + 2 * Buffer.byteLength(text) > MAX_RETAINED_BYTES) {
      this.markIncomplete(state);
      return;
    }
    state.rootInput = text;
    state.modelInput = text;
    if (!state.hasInput) {
      state.rootSpan.setAttribute('traceroot.span.input', text);
      state.hasInput = true;
    }
  }

  private handleRequestHeader(sessionId: string, data: Record<string, unknown>): void {
    const header = data.header as { config?: { model?: unknown; provider?: unknown } } | undefined;
    const model = typeof header?.config?.model === 'string' ? header.config.model : undefined;
    const provider =
      typeof header?.config?.provider === 'string' ? header.config.provider : undefined;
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
    if (outputText !== undefined && !this.retainText(state, 'lastAssistantText', outputText)) {
      outputText = undefined;
    }

    const attrs: Record<string, string | number | boolean> = {
      'traceroot.span.type': 'LLM',
      'traceroot.trace.session_id': sessionId,
      'dsh.turn': state.turn,
      'dsh.step': step,
    };
    const source = (data.message as { source?: { model?: string; provider?: string } } | undefined)
      ?.source;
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
      if (usage.reasoningTokens !== undefined)
        attrs['gen_ai.usage.reasoning_tokens'] = usage.reasoningTokens;
      if (state.modelInput !== undefined) attrs['traceroot.span.input'] = state.modelInput;
      if (outputText !== undefined) attrs['traceroot.span.output'] = truncate(outputText);
    } else {
      state.excluded++;
      attrs['dsh.usage.status'] = 'unknown';
      attrs['dsh.usage.reason'] = usage ? 'missing_route' : 'incomplete_sample';
      if (model && Buffer.byteLength(model) <= 256) attrs['dsh.model'] = model;
    }
    const spanName = model && Buffer.byteLength(model) <= 256 ? model : 'dsh.llm';
    const llmSpan = this.runtime.tracer.startSpan(
      spanName,
      { startTime: startTimeMs, attributes: attrs },
      state.rootContext,
    );
    if (failed || data.interrupted === true) llmSpan.setStatus({ code: SpanStatusCode.ERROR });
    // Retain only IDs, not ended SDK spans and their captured attributes.
    state.modelContexts.set(step, trace.setSpanContext(ROOT_CONTEXT, llmSpan.spanContext()));
    llmSpan.end(Math.max(timeMs, startTimeMs));
  }

  private handleToolCall(sessionId: string, timeMs: number, data: Record<string, unknown>): void {
    const state = this.getLatestTurn(sessionId, data.turn);
    if (!state) return;
    const callId = typeof data.callId === 'string' ? data.callId : undefined;
    const name = typeof data.name === 'string' ? data.name : 'unknown_tool';
    if (!callId || Buffer.byteLength(callId) > 256 || Buffer.byteLength(name) > 256) {
      this.markIncomplete(state);
      return;
    }
    if (state.pendingToolCalls.has(callId)) return;
    if (state.pendingToolCalls.size >= 128) {
      this.markIncomplete(state);
      return;
    }
    let args: string | undefined;
    if (this.captureContent && typeof data.arguments === 'string') {
      const text = truncate(data.arguments);
      if (this.retainedBytes() + Buffer.byteLength(text) <= MAX_RETAINED_BYTES) args = text;
      else this.markIncomplete(state);
    }

    const step = typeof data.step === 'number' ? data.step : 0;
    state.pendingToolCalls.set(callId, {
      callId,
      name,
      arguments: args,
      startTimeMs: timeMs,
      turn: state.turn,
      step,
      parentContext: state.modelContexts.get(step) ?? state.rootContext,
    });
  }

  private handleToolResult(sessionId: string, timeMs: number, data: Record<string, unknown>): void {
    const state = this.getLatestTurn(sessionId, data.turn);
    if (!state) return;

    const msg = data.message as { toolCallId?: unknown; isError?: unknown } | undefined;
    const callId = typeof msg?.toolCallId === 'string' ? msg.toolCallId : undefined;
    const pending = callId ? state.pendingToolCalls.get(callId) : undefined;
    if (callId) state.pendingToolCalls.delete(callId);

    if (!pending) {
      this.markIncomplete(state);
      return;
    }
    if (!this.admitChild(state)) return;
    const toolName = pending?.name ?? 'dsh.tool';
    const startTimeMs = pending?.startTimeMs ?? timeMs;
    const errored = msg?.isError === true || data.error !== undefined;
    const resultText = this.captureContent ? extractMessageText(msg) : undefined;
    if (resultText !== undefined) {
      this.retainText(
        state,
        'modelInput',
        truncate(`${state.modelInput ?? ''}\n[Tool ${toolName}]\n${resultText}`, true),
      );
    }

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
    if (resultText !== undefined && !errored) {
      attrs['gen_ai.tool.call.result'] = truncate(resultText);
    }

    const toolSpan = this.runtime.tracer.startSpan(
      toolName,
      { startTime: startTimeMs, attributes: attrs },
      pending.parentContext,
    );

    if (errored) {
      toolSpan.setStatus({
        code: SpanStatusCode.ERROR,
        message: resultText || 'Tool execution failed',
      });
      const name = (data.error as { name?: unknown } | undefined)?.name;
      toolSpan.addEvent(
        'exception',
        {
          'exception.type':
            this.captureContent && typeof name === 'string' && name.trim() && name.length <= 256
              ? name
              : 'ToolError',
        },
        timeMs,
      );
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
    state.gitAbort?.abort();
    state.rootSpan.end(timeMs);
    this.turns.delete(sessionKey(sessionId, state.turn));
    if (!this.flushPending) {
      this.flushPending = true;
      void this.runtime
        .forceFlush()
        .catch(() => {
          if (Date.now() - this.lastFlushWarning >= 60000) {
            this.lastFlushWarning = Date.now();
            console.warn('[traceroot] flush_failed');
          }
        })
        .finally(() => {
          this.flushPending = false;
        });
    }
  }
  private retainedBytes(): number {
    let size = 0;
    for (const state of this.turns.values()) {
      size +=
        Buffer.byteLength(state.rootInput ?? '') +
        Buffer.byteLength(state.modelInput ?? '') +
        Buffer.byteLength(state.lastAssistantText ?? '');
      for (const call of state.pendingToolCalls.values())
        size += Buffer.byteLength(call.arguments ?? '');
    }
    return size;
  }

  private retainText(
    state: TurnState,
    field: 'modelInput' | 'lastAssistantText',
    text: string,
  ): boolean {
    if (
      this.retainedBytes() - Buffer.byteLength(state[field] ?? '') + Buffer.byteLength(text) >
      MAX_RETAINED_BYTES
    ) {
      this.markIncomplete(state);
      return false;
    }
    state[field] = text;
    return true;
  }

  private markIncomplete(state: TurnState): void {
    state.rootSpan.setAttribute('dsh.trace.incomplete', true);
    state.rootSpan.setAttribute('dsh.trace.dropped_events', ++state.dropped);
  }

  private admitChild(state: TurnState): boolean {
    if (state.children >= MAX_CHILDREN) {
      this.markIncomplete(state);
      return false;
    }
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
      const span = this.runtime.tracer.startSpan(
        pending.name,
        {
          startTime: pending.startTimeMs,
          attributes: {
            'traceroot.span.type': 'TOOL',
            'traceroot.trace.session_id': state.sessionId,
            'gen_ai.tool.name': pending.name,
            'dsh.turn': state.turn,
            'dsh.step': pending.step,
            'dsh.trace.incomplete': true,
          },
        },
        pending.parentContext,
      );
      if (pending.arguments !== undefined)
        span.setAttribute('gen_ai.tool.call.arguments', pending.arguments);
      span.setStatus({ code: SpanStatusCode.ERROR, message: 'Tool execution incomplete' });
      span.addEvent('exception', { 'exception.type': 'IncompleteToolCall' }, time);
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
    state.gitAbort?.abort();
    state.rootSpan.end(time);
  }

  private startGitLookup(state: TurnState, cwd: string): void {
    const controller = new AbortController();
    state.gitAbort = controller;
    void readGitMetadata(cwd, controller.signal).then((meta) => {
      if (!meta || this.stopped || controller.signal.aborted || !state.rootSpan.isRecording()) {
        return;
      }
      if (meta.repo) state.rootSpan.setAttribute('traceroot.git.repo', meta.repo);
      if (meta.ref) state.rootSpan.setAttribute('traceroot.git.ref', meta.ref);
    });
  }
}
