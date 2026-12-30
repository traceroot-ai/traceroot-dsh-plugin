import { TraceFlags, type Tracer } from '@opentelemetry/api';
import { BoundedExporter, EXPORT_BUDGET_MS } from './transport.js';
import { Resource } from '@opentelemetry/resources';
import {
  AlwaysOnSampler,
  BatchSpanProcessor,
  type ReadableSpan,
  type SpanProcessor,
} from '@opentelemetry/sdk-trace-base';
import { NodeTracerProvider } from '@opentelemetry/sdk-trace-node';
import type { ResolvedConfig } from './config.js';
import { SDK_NAME, SDK_VERSION } from './version.js';

export interface OtelRuntime {
  tracer: Tracer;
  forceFlush(): Promise<void>;
  shutdown(): Promise<void>;
}

class BoundedBatchProcessor extends BatchSpanProcessor {
  constructor(private readonly transport: BoundedExporter) {
    super(transport, {
      maxQueueSize: 1024,
      maxExportBatchSize: 32,
      // The SDK timer starts before export() and also includes time in the queue.
      exportTimeoutMillis: EXPORT_BUDGET_MS + 500,
      scheduledDelayMillis: 5000,
    });
  }

  override onEnd(span: ReadableSpan): void {
    if ((span.spanContext().traceFlags & TraceFlags.SAMPLED) !== 0 && this.transport.reserve()) {
      super.onEnd(span);
    }
  }
}

export function createOtelRuntime(
  config: ResolvedConfig,
  customSpanProcessor?: SpanProcessor,
): OtelRuntime {
  const resourceAttrs: Record<string, string> = {
    'service.name': config.serviceName,
  };
  if (config.environment) {
    resourceAttrs['deployment.environment'] = config.environment;
  }

  const exporter = new BoundedExporter(config);
  const processor = customSpanProcessor ?? new BoundedBatchProcessor(exporter);
  const taggedProcessor: SpanProcessor = {
    onStart(span, parentContext) {
      if (config.environment) span.setAttribute('traceroot.environment', config.environment);
      processor.onStart(span, parentContext);
    },
    onEnd: (span) => processor.onEnd(span),
    forceFlush: () => processor.forceFlush(),
    shutdown: () => processor.shutdown(),
  };

  const provider = new NodeTracerProvider({
    resource: Resource.default().merge(new Resource(resourceAttrs)),
    sampler: new AlwaysOnSampler(),
    spanProcessors: [taggedProcessor],
    spanLimits: {
      attributeCountLimit: 256,
      // Preserve SDK capacity; the bridge bounds captured content before insertion.
      attributeValueLengthLimit: Infinity,
      eventCountLimit: 128,
      linkCountLimit: 128,
      attributePerEventCountLimit: 128,
      attributePerLinkCountLimit: 128,
    },
  });

  return {
    tracer: provider.getTracer(SDK_NAME, SDK_VERSION),
    forceFlush: () => provider.forceFlush(),
    shutdown: async () => {
      let timer: ReturnType<typeof setTimeout> | undefined;
      try {
        await Promise.race([
          provider.shutdown(),
          new Promise<void>((resolve) => {
            timer = setTimeout(resolve, 10000);
          }),
        ]);
      } catch {
        console.warn('[traceroot] shutdown_failed');
      } finally {
        clearTimeout(timer);
        await exporter.abort();
      }
    },
  };
}
