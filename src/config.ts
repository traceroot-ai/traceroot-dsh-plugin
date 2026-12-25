import type { CordisContext, PluginConfig } from './types.js';

export const DEFAULT_HOST_URL = 'https://app.traceroot.ai';
export const DEFAULT_SERVICE_NAME = 'deepseek-harness';

export interface ResolvedConfig {
  enabled: boolean;
  captureContent: boolean;
  warning?: string;
  apiKey: string;
  hostUrl: string;
  otlpEndpoint: string;
  environment: string | undefined;
  serviceName: string;
}

function nonEmpty(value: string | undefined): string | undefined {
  if (typeof value !== 'string') return undefined;
  const trimmed = value.trim();
  return trimmed.length > 0 ? trimmed : undefined;
}

export function normalizeHostUrl(raw: string): string {
  const url = new URL(raw);
  const loopback = /^http:\/\/(?:localhost|127\.0\.0\.1|\[::1\])(?::[0-9]+)?\/?$/i.test(raw);
  if ((url.protocol !== 'https:' && !(url.protocol === 'http:' && loopback)) ||
      url.username || url.password || url.search || url.hash || url.pathname !== '/' ||
      raw.includes('?') || raw.includes('#') || !/^https?:\/\/[^/?#]+\/?$/i.test(raw)) throw new Error('invalid_destination');
  return url.origin;
}

export function resolveConfig(
  config: PluginConfig = {},
  env: Record<string, string | undefined> = {},
): ResolvedConfig {
  const apiKey = nonEmpty(env.TRACEROOT_API_KEY) ?? '';
  const rawHost = nonEmpty(env.TRACEROOT_HOST_URL) ?? DEFAULT_HOST_URL;
  let hostUrl = '';
  let warning: string | undefined;
  try { hostUrl = normalizeHostUrl(rawHost); } catch { warning = 'invalid_destination'; }
  if ('apiKey' in config || 'hostUrl' in config) warning = 'untrusted_config';
  if (!apiKey && !warning) warning = 'TRACEROOT_API_KEY missing';
  const environment = nonEmpty(config.environment) ?? nonEmpty(env.TRACEROOT_ENVIRONMENT);
  const serviceName = nonEmpty(config.serviceName) ?? DEFAULT_SERVICE_NAME;
  const enabled = config.enabled !== false && !warning;

  return {
    enabled,
    warning,
    captureContent: env.TRACEROOT_CAPTURE_CONTENT === 'true',
    apiKey,
    hostUrl,
    otlpEndpoint: `${hostUrl}/api/v1/public/traces`,
    environment,
    serviceName,
  };
}

export function resolveLaunchConfig(ctx: CordisContext, config: PluginConfig = {}): ResolvedConfig {
  try {
    const snapshot = ctx.get?.('launchEnvironment');
    if (!snapshot || typeof snapshot !== 'object' || !('getFrom' in snapshot) || typeof snapshot.getFrom !== 'function') {
      throw new Error('launch_environment_unavailable');
    }
    const env: Record<string, string | undefined> = {};
    for (const name of ['TRACEROOT_API_KEY', 'TRACEROOT_HOST_URL', 'TRACEROOT_CAPTURE_CONTENT', 'TRACEROOT_ENVIRONMENT']) {
      const entry: unknown = snapshot.getFrom(name, ['process']);
      if (entry === undefined) continue;
      if (!entry || typeof entry !== 'object' || !('source' in entry) || entry.source !== 'process' ||
          !('value' in entry) || typeof entry.value !== 'string') {
        throw new Error('launch_environment_unavailable');
      }
      env[name] = entry.value;
    }
    return resolveConfig(config, env);
  } catch {
    return { ...resolveConfig(), enabled: false, warning: 'launch_environment_unavailable' };
  }
}
