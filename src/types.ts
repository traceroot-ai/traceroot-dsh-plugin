/** Minimal structural types matching DeepSeek Harness (dsh) Cordis events & config. */

export interface PluginConfig {
  /** Rejected legacy configuration field. Use TRACEROOT_API_KEY. */
  apiKey?: string;
  /** Rejected legacy configuration field. Use TRACEROOT_HOST_URL. */
  hostUrl?: string;
  /** Deployment environment tag; falls back to TRACEROOT_ENVIRONMENT. */
  environment?: string;
  /** OTel service.name; defaults to deepseek-harness. */
  serviceName?: string;
  /** Disable tracing when false; true cannot override the environment opt-in. */
  enabled?: boolean;
}

export interface CordisLogger {
  warn(message: string, ...args: unknown[]): void;
  error?(message: string, ...args: unknown[]): void;
}

export interface CordisContext {
  /** Launcher-provided provenance snapshot; absent or malformed hosts disable tracing. */
  get?(name: 'launchEnvironment'): unknown;
  logger?: CordisLogger;
  on(
    event: 'session/event',
    listener: (session: DshSession, event: DshSessionEvent) => void,
    options?: { global?: boolean },
  ): () => void;
  on(
    event: 'session/disposed',
    listener: (session: DshSession) => void,
    options?: { global?: boolean },
  ): () => void;
  effect(callback: () => void | (() => void | Promise<void>)): () => void;
}

export interface DshSession {
  readonly id: string;
  readonly header?: { origin?: string; parentSession?: string; isSeeded?: boolean };
  readonly firstLiveSeq?: number;
  readonly inheritedEventCount?: number;
  /** Current route snapshot, including on a resumed session. */
  requestHeader?(): { config?: { model?: unknown; provider?: unknown } } | undefined;
}

export interface ContentBlock {
  type: string;
  text?: string;
  [key: string]: unknown;
}

export interface TokenUsage {
  inputTokens: number;
  outputTokens: number;
  totalTokens?: number;
  cacheReadTokens?: number;
  cacheWriteTokens?: number;
  reasoningTokens?: number;
}

export interface DshSessionEvent {
  readonly seq: number;
  readonly time: number;
  readonly type: string;
  readonly data: Record<string, unknown>;
}
