/** Telemetry runtime (wave 0): one object created at app start, handed to the
 *  loop. Observers READ events; interceptors may allow, deny or modify a model
 *  call or a tool call. Observers can never break a run (a throw is counted and
 *  swallowed). Interceptors fail closed: a throw, an unknown action (e.g. a
 *  future `suspend`) or a malformed `modify` value is a deny. */

import type { ProviderMessage, ProviderTool } from '../provider/types.ts';
import type { AgentRef, ButlerEvent, DecisionNote, EventBody } from './events.ts';
import { TELEMETRY_SCHEMA_VERSION } from './events.ts';
import { isSpanId, isTraceId, newSpanId, newTraceId } from './ids.ts';
import type { PriceTable } from './pricing.ts';

export type Observer = (e: ButlerEvent) => void;

export interface HookCtx {
  projectId: string;
  traceId: string;
  runId: string;
  /** the span of the model call / tool call being decided */
  spanId: string;
  sessionId?: string;
  agent?: AgentRef;
  hop: number;
}

export type Decision<T> = { action: 'allow' } | { action: 'deny'; reason: string } | { action: 'modify'; value: T };
type MaybePromise<T> = T | Promise<T>;

export interface ModelCallValue { messages: ProviderMessage[]; tools: ProviderTool[] }
export interface ModelResultValue { message: ProviderMessage }
export interface ToolCallValue { tool: string; args: Record<string, unknown> }
export interface ToolResultValue { tool: string; args: Record<string, unknown>; result: string; isError: boolean }

export interface Interceptor {
  /** shown in denials and on spans; unique per telemetry */
  name: string;
  /** `modify` changes what is SENT on this call only; the transcript keeps the original */
  beforeModelCall?(ctx: HookCtx, v: ModelCallValue): MaybePromise<Decision<ModelCallValue>>;
  /** `modify` replaces the message before it enters the transcript (streamed deltas already went out) */
  afterModelCall?(ctx: HookCtx, v: ModelResultValue): MaybePromise<Decision<ModelResultValue>>;
  /** `deny`: the tool does not run */
  beforeToolCall?(ctx: HookCtx, v: ToolCallValue): MaybePromise<Decision<{ args: Record<string, unknown> }>>;
  /** `deny`: the tool ran; its result is withheld from the model */
  afterToolCall?(ctx: HookCtx, v: ToolResultValue): MaybePromise<Decision<{ result: string }>>;
}

export interface TelemetryOptions {
  /** ^[a-z0-9][a-z0-9_-]{0,63}$ — the project every event belongs to */
  projectId: string;
  observers?: Observer[];
  interceptors?: Interceptor[];
  /** model name → price, for providers used without the router */
  prices?: PriceTable;
}

export interface TelemetryStats { events: number; observerErrors: number }

export interface Telemetry {
  readonly projectId: string;
  readonly interceptors: readonly Interceptor[];
  readonly prices: PriceTable | undefined;
  emit(body: EventBody): void;
  stats(): TelemetryStats;
}

export const PROJECT_ID_RE = /^[a-z0-9][a-z0-9_-]{0,63}$/;

/** Validates once, at app start: a bad project id or interceptor list throws here, never inside a run. */
export function createTelemetry(opts: TelemetryOptions): Telemetry {
  if (typeof opts.projectId !== 'string' || !PROJECT_ID_RE.test(opts.projectId)) {
    throw new TypeError(`telemetry projectId must match ${PROJECT_ID_RE} (got ${JSON.stringify(opts.projectId)})`);
  }
  const names = new Set<string>();
  for (const ic of opts.interceptors ?? []) {
    if (!ic || typeof ic.name !== 'string' || ic.name.trim() === '') throw new TypeError('every interceptor needs a non-empty name');
    if (names.has(ic.name)) throw new TypeError(`duplicate interceptor name: ${ic.name}`);
    names.add(ic.name);
  }
  const observers = [...(opts.observers ?? [])];
  const stats: TelemetryStats = { events: 0, observerErrors: 0 };
  return {
    projectId: opts.projectId,
    interceptors: Object.freeze([...(opts.interceptors ?? [])]),
    prices: opts.prices,
    emit(body: EventBody): void {
      const e = { v: TELEMETRY_SCHEMA_VERSION, ts: Date.now(), projectId: opts.projectId, ...body } as ButlerEvent;
      stats.events += 1;
      for (const o of observers) {
        try { o(e); } catch { stats.observerErrors += 1; }
      }
    },
    stats: () => ({ ...stats }),
  };
}

export type InterceptOutcome<T> =
  | { ok: true; value: T; notes: DecisionNote[] }
  | { ok: false; hook: string; reason: string; notes: DecisionNote[] };

type Point = 'beforeModelCall' | 'afterModelCall' | 'beforeToolCall' | 'afterToolCall';

const isPlainObject = (v: unknown): v is Record<string, unknown> => typeof v === 'object' && v !== null && !Array.isArray(v);

/** is a `modify` value well-formed for this hook point? (malformed → deny) */
function validValue(point: Point, v: unknown): boolean {
  if (!isPlainObject(v)) return false;
  switch (point) {
    case 'beforeModelCall': return Array.isArray(v['messages']) && Array.isArray(v['tools']);
    case 'afterModelCall': return isPlainObject(v['message']) && (v['message'] as { role?: unknown }).role === 'assistant';
    case 'beforeToolCall': return isPlainObject(v['args']);
    case 'afterToolCall': return typeof v['result'] === 'string';
  }
}

/** Run every interceptor that implements `point`, in registration order: `modify` feeds the next, the first deny stops. */
export async function intercept<V extends object, M extends object>(
  interceptors: readonly Interceptor[],
  point: Point,
  ctx: HookCtx,
  value: V,
  merge: (current: V, modified: M) => V,
): Promise<InterceptOutcome<V>> {
  const notes: DecisionNote[] = [];
  let current = value;
  for (const ic of interceptors) {
    const fn = ic[point] as ((c: HookCtx, v: V) => MaybePromise<Decision<M>>) | undefined;
    if (typeof fn !== 'function') continue;
    let d: unknown;
    try { d = await fn.call(ic, ctx, current); }
    catch (err) {
      const reason = `hook ${ic.name} threw: ${err instanceof Error ? err.message : String(err)}`;
      notes.push({ hook: ic.name, action: 'deny', reason });
      return { ok: false, hook: ic.name, reason, notes };
    }
    const action = isPlainObject(d) ? d['action'] : undefined;
    if (action === 'allow') { notes.push({ hook: ic.name, action: 'allow' }); continue; }
    if (action === 'deny') {
      const raw = (d as { reason?: unknown }).reason;
      const reason = typeof raw === 'string' && raw.trim() !== '' ? raw : 'denied';
      notes.push({ hook: ic.name, action: 'deny', reason });
      return { ok: false, hook: ic.name, reason, notes };
    }
    if (action === 'modify') {
      const mv = (d as { value?: unknown }).value;
      if (!validValue(point, mv)) {
        const reason = `hook ${ic.name} returned an invalid value for ${point}`;
        notes.push({ hook: ic.name, action: 'deny', reason });
        return { ok: false, hook: ic.name, reason, notes };
      }
      current = merge(current, mv as M);
      notes.push({ hook: ic.name, action: 'modify' });
      continue;
    }
    const reason = `unsupported decision from ${ic.name}: ${typeof action === 'string' ? action : JSON.stringify(d) ?? String(d)}`;
    notes.push({ hook: ic.name, action: 'deny', reason });
    return { ok: false, hook: ic.name, reason, notes };
  }
  return { ok: true, value: current, notes };
}

/** Where a run sits in a trace. Everything is optional: a bare run starts its own trace. */
export interface TraceContext {
  traceId?: string;
  parentSpanId?: string;
  /** use a fixed run span id (e.g. to link from outside); default: new */
  runId?: string;
  sessionId?: string;
  agent?: AgentRef;
  /** run span name (default 'agent.run') */
  name?: string;
}

/** Per-run envelope helper used by the loop and the orchestrators. */
export class RunTrace {
  readonly traceId: string;
  readonly runId: string;
  readonly parentSpanId: string | undefined;
  readonly sessionId: string | undefined;
  readonly agent: AgentRef | undefined;
  readonly name: string;
  readonly startedAt = Date.now();

  constructor(readonly telemetry: Telemetry, trace: TraceContext | undefined) {
    this.traceId = isTraceId(trace?.traceId) ? trace.traceId : newTraceId();
    this.runId = isSpanId(trace?.runId) ? trace.runId : newSpanId();
    this.parentSpanId = isSpanId(trace?.parentSpanId) ? trace.parentSpanId : undefined;
    this.sessionId = trace?.sessionId;
    this.agent = trace?.agent;
    this.name = trace?.name ?? 'agent.run';
  }

  /** envelope fields for a span inside this run: parent = the run span by default; `null` = no parent (a root run) */
  envelope(spanId: string, parent?: string | null): { traceId: string; spanId: string; runId: string; parentSpanId?: string; sessionId?: string; agent?: AgentRef } {
    const parentSpanId = parent === undefined ? this.runId : parent;
    return {
      traceId: this.traceId, spanId, runId: this.runId,
      ...(parentSpanId !== null ? { parentSpanId } : {}),
      ...(this.sessionId !== undefined ? { sessionId: this.sessionId } : {}),
      ...(this.agent !== undefined ? { agent: this.agent } : {}),
    };
  }

  hookCtx(spanId: string, hop: number): HookCtx {
    return {
      projectId: this.telemetry.projectId, traceId: this.traceId, runId: this.runId, spanId, hop,
      ...(this.sessionId !== undefined ? { sessionId: this.sessionId } : {}),
      ...(this.agent !== undefined ? { agent: this.agent } : {}),
    };
  }

  /** context for a run started BY this run (fan-out child): same trace, parented to `parentSpanId` (default this run) */
  child(overrides: Omit<TraceContext, 'traceId'> & { parentSpanId?: string } = {}): TraceContext {
    return {
      traceId: this.traceId,
      parentSpanId: overrides.parentSpanId ?? this.runId,
      ...(overrides.sessionId !== undefined ? { sessionId: overrides.sessionId } : this.sessionId !== undefined ? { sessionId: this.sessionId } : {}),
      ...(overrides.agent !== undefined ? { agent: overrides.agent } : {}),
      ...(overrides.name !== undefined ? { name: overrides.name } : {}),
      ...(overrides.runId !== undefined ? { runId: overrides.runId } : {}),
    };
  }

  start(): void {
    this.telemetry.emit({ type: 'run.start', name: this.name, ...this.envelope(this.runId, this.parentSpanId ?? null) });
  }

  end(r: { status: 'ok' | 'error' | 'aborted'; hops: number; errorCode?: string; stopReason?: string }): void {
    this.telemetry.emit({
      type: 'run.end', name: this.name, status: r.status, hops: r.hops, ms: Date.now() - this.startedAt,
      ...(r.errorCode !== undefined ? { errorCode: r.errorCode } : {}),
      ...(r.stopReason !== undefined ? { stopReason: r.stopReason } : {}),
      ...this.envelope(this.runId, this.parentSpanId ?? null),
    });
  }
}
