import { request as httpRequest } from 'node:http';
import { request as httpsRequest } from 'node:https';
import { gzipSync } from 'node:zlib';
import { ExportResultCode, type ExportResult } from '@opentelemetry/core';
import { ProtobufTraceSerializer } from '@opentelemetry/otlp-transformer';
import type { ReadableSpan, SpanExporter } from '@opentelemetry/sdk-trace-base';
import type { ResolvedConfig } from './config.js';
import { exportBytes, MAX_EXPORT_BYTES } from './export-size.js';
import { SDK_NAME, SDK_VERSION } from './version.js';

const MAX_BYTES = 256 * 1024;
const MAX_ENCODING_BYTES = 2 * MAX_BYTES;
const ROOT_RESERVE_BYTES = 512 * 1024;

export class BoundedExporter implements SpanExporter {
  private stopped = false;
  private tail = Promise.resolve();
  private readonly reservations = new Map<ReadableSpan, number>();
  private reservedBytes = 0;
  private dropped = 0;
  private failed = 0;
  private reported = false;
  private activeCancel?: () => void;
  private lastWarning = 0;

  constructor(private readonly config: ResolvedConfig) {}

  reserve(span: ReadableSpan): boolean {
    const bytes = exportBytes(span);
    const limit = span.parentSpanId ? MAX_EXPORT_BYTES - ROOT_RESERVE_BYTES : MAX_EXPORT_BYTES;
    if (this.stopped || this.reservations.size >= 1024 || this.reservedBytes + bytes > limit) {
      this.dropped++;
      this.warn();
      return false;
    }
    this.reservations.set(span, bytes);
    this.reservedBytes += bytes;
    return true;
  }

  private release(spans: Iterable<ReadableSpan>): number {
    let released = 0;
    for (const span of spans) {
      const bytes = this.reservations.get(span);
      if (bytes === undefined) continue;
      this.reservations.delete(span);
      this.reservedBytes -= bytes;
      released++;
    }
    return released;
  }

  export(spans: ReadableSpan[], callback: (result: ExportResult) => void): void {
    if (this.stopped) {
      this.failed += this.release(spans);
      this.fail(callback);
      return;
    }
    if (spans.some((span) => !this.reservations.has(span))) {
      this.dropped += this.release(spans);
      this.fail(callback);
      return;
    }
    const pending = spans.slice();
    const deadline = Date.now() + 4000;
    this.tail = this.tail.then(async () => {
      try {
        await this.sendBatch(pending, deadline);
      } catch {
        this.failed += this.release(pending);
        this.fail(callback);
        return;
      }
      callback({ code: ExportResultCode.SUCCESS });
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

  private encode(spans: ReadableSpan[]): Buffer | undefined {
    const bytes = spans.reduce((sum, span) => sum + this.reservations.get(span)!, 0);
    if (bytes > MAX_ENCODING_BYTES) return;
    const encoded = ProtobufTraceSerializer.serializeRequest(spans);
    if (!encoded) throw new Error('encode_failed');
    if (encoded.byteLength <= MAX_BYTES)
      return gzipSync(encoded, { maxOutputLength: MAX_ENCODING_BYTES });
  }

  private async sendBatch(
    pending: ReadableSpan[],
    deadline: number,
    count = pending.length,
  ): Promise<void> {
    if (this.stopped || Date.now() >= deadline) throw new Error('export_expired');
    const body = this.encode(pending.slice(0, count));
    if (!body) {
      if (count === 1) throw new Error('span_too_large');
      const middle = Math.floor(count / 2);
      await this.sendBatch(pending, deadline, middle);
      await this.sendBatch(pending, deadline, count - middle);
      return;
    }
    const url = new URL(this.config.otlpEndpoint);
    await new Promise<void>((resolve, reject) => {
      const secure = url.protocol === 'https:';
      let accepted = false;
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
          response.once('error', reject);
          response.once('end', () => {
            if (response.statusCode && response.statusCode >= 200 && response.statusCode < 300)
              accepted = true;
            else reject(new Error('export_rejected'));
          });
        },
      );
      const timer = setTimeout(
        () => req.destroy(new Error('export_timeout')),
        Math.max(1, deadline - Date.now()),
      );
      const cancel = () => req.destroy(new Error('export_stopped'));
      this.activeCancel = cancel;
      req.once('error', reject);
      req.once('close', () => {
        clearTimeout(timer);
        if (this.activeCancel === cancel) this.activeCancel = undefined;
        if (accepted) resolve();
        else reject(new Error('export_closed'));
      });
      req.end(body);
    });
    this.release(pending.splice(0, count));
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
    this.failed += this.release(this.reservations.keys());
    if (!this.reported && (this.dropped || this.failed)) {
      this.reported = true;
      console.warn(
        `[traceroot] export_summary dropped=${this.dropped} failed_or_uncertain=${this.failed}`,
      );
    }
  }
}
