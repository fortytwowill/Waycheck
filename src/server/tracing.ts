import {
  SpanStatusCode,
  trace,
  type Span,
  type SpanAttributes,
  type SpanOptions,
} from '@opentelemetry/api';
import { OTLPTraceExporter } from '@opentelemetry/exporter-trace-otlp-http';
import { NodeSDK } from '@opentelemetry/sdk-node';

/**
 * OpenTelemetry tracing, opt-in by environment.
 *
 * Spans are created unconditionally through `@opentelemetry/api`: with no SDK
 * registered they are no-ops, so an untraced deployment pays nothing. The SDK
 * starts only when `OTEL_EXPORTER_OTLP_ENDPOINT` is set (its standard variable,
 * read by the exporter itself); spans then land on that collector, where P95/P99
 * per route and per external dependency become visible.
 *
 * Span names are stable identifiers (`job message.send`, `gateway.sendSms`);
 * attributes carry ids only — never message bodies, phone numbers or email
 * addresses (safety invariant 7 applies to telemetry too).
 */

const globalForTracing = globalThis as typeof globalThis & {
  /** Boolean, not the SDK: a second `start()` must not reset a live one. */
  __waycheckTracingStarted?: boolean;
};

const TRACER = trace.getTracer('waycheck');

/**
 * Starts the tracing SDK for one process (`web`, `worker`, `watchdog`). A
 * no-op without `OTEL_EXPORTER_OTLP_ENDPOINT`, and idempotent per process —
 * Next.js re-runs `register` on hot reload, and only the first start wins.
 */
export function startTracing(processName: string): void {
  if (globalForTracing.__waycheckTracingStarted) {
    return;
  }

  const endpoint = process.env.OTEL_EXPORTER_OTLP_ENDPOINT;
  if (!endpoint) {
    return;
  }

  // Static imports (style rule): the SDK's modules are known at author time.
  // Only the exporter connection is new here — with no endpoint configured
  // this function returns above, and the loaded SDK never starts.
  process.env.OTEL_SERVICE_NAME ??= `waycheck-${processName}`;

  const sdk = new NodeSDK({
    traceExporter: new OTLPTraceExporter({
      // The exporter reads OTEL_EXPORTER_OTLP_ENDPOINT itself; stating it
      // keeps the dependency explicit and honours a local override.
      url: new URL('v1/traces', endpoint.endsWith('/') ? endpoint : `${endpoint}/`).toString(),
    }),
  });
  sdk.start();
  globalForTracing.__waycheckTracingStarted = true;
}

/**
 * Runs `fn` inside a span, marking error status and rethrowing unchanged.
 * The caller's return value is preserved; spans nest through active context.
 */
export async function withSpan<T>(
  name: string,
  fn: () => Promise<T>,
  attributes?: SpanAttributes,
): Promise<T> {
  const options: SpanOptions = attributes ? { attributes } : {};
  return TRACER.startActiveSpan(name, options, async (span: Span) => {
    try {
      return await fn();
    } catch (error: unknown) {
      span.recordException(error as Error);
      span.setStatus({ code: SpanStatusCode.ERROR });
      throw error;
    } finally {
      span.end();
    }
  });
}
