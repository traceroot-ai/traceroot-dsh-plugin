import { request as httpRequest } from 'node:http';
import { request as httpsRequest } from 'node:https';
import { gzipSync } from 'node:zlib';
import { ExportResultCode, type ExportResult } from '@opentelemetry/core';
import { ProtobufTraceSerializer } from '@opentelemetry/otlp-transformer';
import type { ReadableSpan, SpanExporter } from '@opentelemetry/sdk-trace-base';
import type { ResolvedConfig } from './config.js';
import { SDK_NAME, SDK_VERSION } from './version.js';

const MAX_BYTES = 256 * 1024;
const REQUEST_TIMEOUT_MS = 4000;
// Queue residence and all split requests share one budget below the 10 s shutdown limit.
export const EXPORT_BUDGET_MS = 9000;

export class BoundedExporter implements SpanExporter {
  private stopped = false;
  private tail = Promise.resolve();
  private queued = 0;
  private reserved = 0;
  private dropped = 0;
  private failed = 0;
  private reported = false;
  private activeCancel?: () => void;
  private lastWarning = 0;

  constructor(private readonly config: ResolvedConfig) {}

  reserve(): boolean {
    if (this.stopped || this.reserved >= 1024) {
      this.dropped++;
      this.warn();
      return false;
    }
    this.reserved++;
    return true;
  }

  export(spans: ReadableSpan[], callback: (result: ExportResult) => void): void {
    if (this.stopped || this.queued + spans.length > 1024) {
      this.reserved = Math.max(0, this.reserved - spans.length);
      this.dropped += spans.length;
      this.fail(callback);
      return;
    }
    this.queued += spans.length;
    const deadline = Date.now() + EXPORT_BUDGET_MS;
    this.tail = this.tail.then(async () => {
      try {
        if (this.stopped || Date.now() >= deadline) throw new Error('export_expired');
        await this.sendBatch(spans, deadline);
        callback({ code: ExportResultCode.SUCCESS });
      } catch {
        this.failed += spans.length;
        this.fail(callback);
      } finally {
        this.queued -= spans.length;
        this.reserved = Math.max(0, this.reserved - spans.length);
      }
    });
  }

  private warn(): void {
    if (Date.now() - this.lastWarning >= 60000) {
      this.lastWarning = Date.now();
      console.warn('[traceroot] export_failed');
    }
  }

  private fail(callback: (result: ExportResult) => void): void {
    this.warn();
    callback({ code: ExportResultCode.FAILED, error: new Error('export_failed') });
  }

  private async sendBatch(spans: ReadableSpan[], deadline: number): Promise<void> {
    if (this.stopped || Date.now() >= deadline) throw new Error('export_expired');
    const encoded = ProtobufTraceSerializer.serializeRequest(spans);
    if (!encoded) throw new Error('encode_failed');
    if (encoded.byteLength > MAX_BYTES) {
      if (spans.length === 1) throw new Error('span_too_large');
      const middle = Math.floor(spans.length / 2);
      await this.sendBatch(spans.slice(0, middle), deadline);
      await this.sendBatch(spans.slice(middle), deadline);
      return;
    }
    const body = gzipSync(encoded);
    const url = new URL(this.config.otlpEndpoint);
    await new Promise<void>((resolve, reject) => {
      const secure = url.protocol === 'https:';
      // Settle on close even on errors, so the next request never overlaps cleanup.
      let accepted = false;
      const failed = () => {
        accepted = false;
      };
      const req = (secure ? httpsRequest : httpRequest)(
        url,
        {
          method: 'POST',
          agent: false,
          headers: {
            Authorization: `Bearer ${this.config.apiKey}`,
            'Content-Type': 'application/x-protobuf',
            'Content-Encoding': 'gzip',
            'Content-Length': body.length,
            'x-traceroot-sdk-name': SDK_NAME,
            'x-traceroot-sdk-version': SDK_VERSION,
            Connection: 'close',
          },
        },
        (response) => {
          response.resume();
          response.once('error', failed);
          response.once('end', () => {
            const status = response.statusCode ?? 0;
            accepted = status >= 200 && status < 300;
          });
        },
      );
      const timer = setTimeout(
        () => req.destroy(new Error('export_timeout')),
        Math.max(1, Math.min(REQUEST_TIMEOUT_MS, deadline - Date.now())),
      );
      const cancel = () => req.destroy(new Error('export_stopped'));
      this.activeCancel = cancel;
      req.once('error', failed);
      req.once('close', () => {
        clearTimeout(timer);
        if (this.activeCancel === cancel) this.activeCancel = undefined;
        if (accepted) resolve();
        else reject(new Error('export_closed'));
      });
      req.end(body);
    });
  }

  async shutdown(): Promise<void> {
    // The processor can finish flushing its buffer while an automatic export
    // is still in flight. Drain accepted batches before stopping.
    await this.tail;
    await this.abort();
  }

  async abort(): Promise<void> {
    this.stopped = true;
    this.activeCancel?.();
    await this.tail;
    if (!this.reported && (this.dropped || this.failed || this.reserved)) {
      this.reported = true;
      console.warn(
        `[traceroot] export_summary dropped=${this.dropped} failed_or_uncertain=${this.failed + this.reserved}`,
      );
    }
  }
}
