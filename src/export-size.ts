import type { Attributes } from '@opentelemetry/api';
import type { ReadableSpan } from '@opentelemetry/sdk-trace-base';

export const MAX_EXPORT_BYTES = 8 * 1024 * 1024;

function textBytes(value = ''): number {
  return Math.max(value.length * 2, Buffer.byteLength(value));
}

function attributeBytes(attributes: Attributes = {}): number {
  let bytes = 0;
  for (const key in attributes) {
    const value = attributes[key];
    bytes += 64 + textBytes(key);
    if (typeof value === 'string') bytes += textBytes(value);
    if (Array.isArray(value)) {
      bytes += 32 * value.length;
      if (bytes > MAX_EXPORT_BYTES) return bytes;
      for (const item of value) {
        if (typeof item === 'string') bytes += textBytes(item);
        if (bytes > MAX_EXPORT_BYTES) return bytes;
      }
    }
    if (bytes > MAX_EXPORT_BYTES) return bytes;
  }
  return bytes;
}

// Allow for IDs, timestamps, scalar values and protobuf framing as well as text.
export function exportBytes(span: ReadableSpan): number {
  const scope = span.instrumentationLibrary;
  let bytes =
    512 +
    textBytes(scope.name) +
    textBytes(scope.version) +
    textBytes(scope.schemaUrl) +
    attributeBytes(span.resource.attributes) +
    textBytes(span.name) +
    textBytes(span.spanContext().traceState?.serialize()) +
    textBytes(span.status.message) +
    attributeBytes(span.attributes);
  for (const event of span.events) {
    bytes += 128 + textBytes(event.name) + attributeBytes(event.attributes);
    if (bytes > MAX_EXPORT_BYTES) return bytes;
  }
  for (const link of span.links) {
    bytes +=
      128 + textBytes(link.context.traceState?.serialize()) + attributeBytes(link.attributes);
    if (bytes > MAX_EXPORT_BYTES) return bytes;
  }
  return bytes;
}
