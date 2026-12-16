/** OTLP/HTTP JSON trace exporter (wave 0) — no SDK dependency: end events
 *  become OTLP spans, batched and POSTed to `${endpoint}/v1/traces` with
 *  fetch. Keeps no per-span state (an end event carries everything a span
 *  needs). Bounded: a full queue drops the oldest span and counts it; a failed
 *  POST drops that batch and counts it. Never throws into a run. */

import type { ButlerEvent } from '../events.ts';
import type { Observer } from '../hooks.ts';
import { OPERATION, OTEL } from '../otel-names.ts';

export interface OtlpExporterOptions {
  /** collector base URL, e.g. http://localhost:4318 (the exporter appends /v1/traces) */
  endpoint: string;
  headers?: Record<string, string>;
  batchSize?: number;
  flushMs?: number;
  maxQueue?: number;
  timeoutMs?: number;
  fetchImpl?: typeof fetch;
  /** instrumentation scope version (default: none) */
  scopeVersion?: string;
}

export interface OtlpExporterStats { queued: number; sent: number; dropped: number; failed: number; batches: number }

type AnyValue = { stringValue: string } | { intValue: string } | { doubleValue: number } | { boolValue: boolean };
interface KeyValue { key: string; value: AnyValue }
interface OtlpSpan {
  traceId: string; spanId: string; parentSpanId?: string; name: string; kind: number;
  startTimeUnixNano: string; endTimeUnixNano: string; attributes: KeyValue[]; status: { code: number; message?: string };
}
interface QueuedSpan { projectId: string; span: OtlpSpan }

const SPAN_KIND_INTERNAL = 1;
const SPAN_KIND_CLIENT = 3;
const STATUS_OK = 1;
const STATUS_ERROR = 2;

function attr(key: string, v: string | number | boolean | undefined | null): KeyValue | null {
  if (v === undefined || v === null) return null;
  if (typeof v === 'string') return { key, value: { stringValue: v } };
  if (typeof v === 'boolean') return { key, value: { boolValue: v } };
  return Number.isInteger(v) ? { key, value: { intValue: String(v) } } : { key, value: { doubleValue: v } };
}

const nanos = (ms: number): string => `${Math.round(ms)}000000`;

/** One end event → one OTLP span (start events are ignored). Exported for tests. */
export function toOtlpSpan(e: ButlerEvent): OtlpSpan | null {
  if (!e.type.endsWith('.end')) return null;
  const end = e as Extract<ButlerEvent, { ms: number; status: string }>;
  const a: Array<KeyValue | null> = [
    attr(OTEL.BUTLER_PROJECT_ID, e.projectId),
    attr(OTEL.BUTLER_RUN_ID, e.runId),
    attr(OTEL.SESSION_ID, e.sessionId),
    attr(OTEL.GEN_AI_AGENT_ID, e.agent?.id),
    attr(OTEL.BUTLER_STATUS, end.status),
    attr(OTEL.BUTLER_ERROR_CODE, end.errorCode),
  ];
  let name: string = e.name;
  let kind = SPAN_KIND_INTERNAL;
  if (e.type === 'model.end') {
    kind = SPAN_KIND_CLIENT;
    name = `${OPERATION.CHAT} ${e.served?.model ?? e.requestedModel}`;
    const u = e.usage;
    a.push(
      attr(OTEL.GEN_AI_OPERATION_NAME, OPERATION.CHAT),
      attr(OTEL.GEN_AI_PROVIDER_NAME, e.served?.kind),
      attr(OTEL.GEN_AI_REQUEST_MODEL, e.requestedModel),
      attr(OTEL.GEN_AI_RESPONSE_MODEL, e.served?.model),
      attr(OTEL.BUTLER_MODEL_ID, e.served?.modelId),
      attr(OTEL.BUTLER_PROVIDER_ID, e.served?.provider),
      attr(OTEL.BUTLER_ATTEMPTS, e.served?.attempts),
      attr(OTEL.BUTLER_HOP, e.hop),
      // GenAI input tokens = everything read as input, cached or not
      attr(OTEL.GEN_AI_USAGE_INPUT_TOKENS, u ? u.input + u.cacheRead + u.cacheWrite : undefined),
      attr(OTEL.GEN_AI_USAGE_OUTPUT_TOKENS, u?.output),
      attr(OTEL.BUTLER_USAGE_UNCACHED_INPUT_TOKENS, u?.input),
      attr(OTEL.BUTLER_USAGE_CACHE_READ_TOKENS, u?.cacheRead),
      attr(OTEL.BUTLER_USAGE_CACHE_WRITE_TOKENS, u?.cacheWrite),
      attr(OTEL.BUTLER_COST_USD, e.cost?.usd ?? undefined),
      attr(OTEL.BUTLER_COST_PRICED, e.cost?.priced),
      attr(OTEL.BUTLER_HOOK_DECISIONS, e.decisions?.length ? JSON.stringify(e.decisions) : undefined),
    );
  } else if (e.type === 'tool.end') {
    name = `${OPERATION.EXECUTE_TOOL} ${e.tool}`;
    a.push(
      attr(OTEL.GEN_AI_OPERATION_NAME, OPERATION.EXECUTE_TOOL),
      attr(OTEL.GEN_AI_TOOL_NAME, e.tool),
      attr(OTEL.GEN_AI_TOOL_CALL_ID, e.invocationId),
      attr(OTEL.BUTLER_HOP, e.hop),
      attr(OTEL.BUTLER_TOOL_ARG_BYTES, e.argBytes),
      attr(OTEL.BUTLER_TOOL_RESULT_BYTES, e.resultBytes),
      attr(OTEL.BUTLER_HOOK_DECISIONS, e.decisions?.length ? JSON.stringify(e.decisions) : undefined),
    );
  } else if (e.type === 'run.end') {
    name = `${OPERATION.INVOKE_AGENT} ${e.agent?.id ?? e.name}`;
    a.push(attr(OTEL.GEN_AI_OPERATION_NAME, OPERATION.INVOKE_AGENT), attr(OTEL.BUTLER_HOPS, e.hops), attr(OTEL.BUTLER_STOP_REASON, e.stopReason));
  } else if (e.type === 'workflow.end') {
    name = `workflow ${e.workflowId}`;
    a.push(attr(OTEL.BUTLER_WORKFLOW_ID, e.workflowId));
  }
  const failed = end.status === 'error' || end.status === 'denied' || end.status === 'aborted';
  return {
    traceId: e.traceId, spanId: e.spanId, ...(e.parentSpanId ? { parentSpanId: e.parentSpanId } : {}),
    name, kind, startTimeUnixNano: nanos(e.ts - end.ms), endTimeUnixNano: nanos(e.ts),
    attributes: a.filter((x): x is KeyValue => x !== null),
    status: failed ? { code: STATUS_ERROR, message: end.errorCode ?? end.status } : { code: STATUS_OK },
  };
}

/** OTLP/JSON request body for a batch: one resource per project. Exported for tests. */
export function otlpBody(batch: QueuedSpan[], scopeVersion?: string): unknown {
  const byProject = new Map<string, OtlpSpan[]>();
  for (const q of batch) byProject.set(q.projectId, [...(byProject.get(q.projectId) ?? []), q.span]);
  return {
    resourceSpans: [...byProject].map(([projectId, spans]) => ({
      resource: { attributes: [attr(OTEL.SERVICE_NAME, projectId)!, attr(OTEL.BUTLER_PROJECT_ID, projectId)!] },
      scopeSpans: [{ scope: { name: 'butler', ...(scopeVersion ? { version: scopeVersion } : {}) }, spans }],
    })),
  };
}

export function otlpHttpExporter(opts: OtlpExporterOptions): { observe: Observer; flush(): Promise<void>; close(): Promise<void>; stats(): OtlpExporterStats } {
  const batchSize = Math.max(1, opts.batchSize ?? 64);
  const maxQueue = Math.max(batchSize, opts.maxQueue ?? 2048);
  const timeoutMs = opts.timeoutMs ?? 5_000;
  const fetchImpl = opts.fetchImpl ?? fetch;
  const url = `${opts.endpoint.replace(/\/$/, '')}/v1/traces`;
  const queue: QueuedSpan[] = [];
  const st = { sent: 0, dropped: 0, failed: 0, batches: 0 };
  let inFlight: Promise<void> = Promise.resolve();
  let closed = false;

  const send = async (batch: QueuedSpan[]): Promise<void> => {
    try {
      const res = await fetchImpl(url, {
        method: 'POST',
        headers: { 'content-type': 'application/json', ...(opts.headers ?? {}) },
        body: JSON.stringify(otlpBody(batch, opts.scopeVersion)),
        signal: AbortSignal.timeout(timeoutMs),
      });
      if (!res.ok) throw new Error(`otlp ${res.status}`);
      st.sent += batch.length;
      st.batches += 1;
    } catch {
      st.failed += batch.length;
    }
  };

  const flush = (): Promise<void> => {
    // serialize batches: one POST at a time, in order
    inFlight = inFlight.then(async () => {
      while (queue.length > 0) await send(queue.splice(0, batchSize));
    });
    return inFlight;
  };

  const timer = setInterval(() => { if (queue.length) void flush(); }, opts.flushMs ?? 2_000);
  timer.unref?.();

  const observe: Observer = (e) => {
    if (closed) return;
    const span = toOtlpSpan(e);
    if (!span) return;
    queue.push({ projectId: e.projectId, span });
    if (queue.length > maxQueue) { queue.shift(); st.dropped += 1; }
    if (queue.length >= batchSize) void flush();
  };

  return {
    observe,
    flush,
    close: async () => { closed = true; clearInterval(timer); await flush(); },
    stats: () => ({ queued: queue.length, ...st }),
  };
}
