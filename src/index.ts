import { resolveLaunchConfig } from './config.js';
import { createOtelRuntime } from './otlp.js';
import { DshTraceBridge } from './tracer.js';
import type { CordisContext, PluginConfig } from './types.js';

export const name = 'traceroot';

export { resolveConfig } from './config.js';
export { createOtelRuntime } from './otlp.js';
export { DshTraceBridge } from './tracer.js';
export type { CordisContext, DshSession, DshSessionEvent, PluginConfig } from './types.js';

export function apply(ctx: CordisContext, config: PluginConfig = {}): void {
  if (config.enabled === false) return;
  const resolved = resolveLaunchConfig(ctx, config);
  if (!resolved.enabled) {
    if (resolved.warning) console.warn(`[traceroot] tracing disabled: ${resolved.warning}`);
    return;
  }

  let lastCaptureWarning = 0;
  const warnCapture = () => {
    if (Date.now() - lastCaptureWarning >= 60000) {
      lastCaptureWarning = Date.now();
      console.warn('[traceroot] capture_failed');
    }
  };
  const runtime = createOtelRuntime(resolved);
  const bridge = new DshTraceBridge(runtime, resolved.captureContent, ctx);

  ctx.on(
    'session/event',
    (session, event) => {
      try {
        bridge.onSessionEvent(session, event);
      } catch {
        warnCapture();
      }
    },
    { global: true },
  );

  ctx.on(
    'session/disposed',
    (session) => {
      try {
        bridge.onSessionDisposed(session);
      } catch {
        warnCapture();
      }
    },
    { global: true },
  );

  ctx.effect(() => async () => {
    await bridge.shutdown();
  });
}

export default { name, apply };
