/** Telemetry event schema v1 (wave 0). Every event is plain JSON: a separate
 *  process (the Butler Console, an OTLP backend) can ingest it. Events carry
 *  sizes, codes and token counts — never message text, tool arguments or tool
 *  results. Every `*.end` event repeats `name` and carries `ms`, so a span can
 *  be built from the end event alone (start = ts − ms). */

import type { Pricing } from '../provider/types.ts';

export const TELEMETRY_SCHEMA_VERSION = 1 as const;

export interface AgentRef { id: string; version?: string }

export interface EventBase {
  v: typeof TELEMETRY_SCHEMA_VERSION;
  /** epoch ms */
  ts: number;
  projectId: string;
  /** 32 hex; shared by a run and the runs it starts */
  traceId: string;
  /** 16 hex */
  spanId: string;
  parentSpanId?: string;
  /** the run span's spanId */
  runId: string;
  /** conversation session / workflow run id */
  sessionId?: string;
  /** `version` is filled from wave 2 */
  agent?: AgentRef;
}

/** Which model served a call (from the provider's answer). */
export interface ServedRef { model: string; kind?: string; modelId?: string; provider?: string; attempts?: number }

/** Normalised usage: `input` is UNCACHED input; the four parts add up to everything billed. */
export interface EventUsage { input: number; cacheRead: number; cacheWrite: number; output: number }

/** `usd: null` + `priced: false` when no price is known — never 0. */
export interface Cost { usd: number | null; priced: boolean }

export interface DecisionNote { hook: string; action: 'allow' | 'deny' | 'modify'; reason?: string }

export type SpanStatus = 'ok' | 'error' | 'denied';

export type ButlerEvent =
  | (EventBase & { type: 'run.start'; name: string })
  | (EventBase & { type: 'run.end'; name: string; status: 'ok' | 'error' | 'aborted'; errorCode?: string; stopReason?: string; hops: number; ms: number })
  | (EventBase & { type: 'model.start'; name: string; hop: number; requestedModel: string; finalAnswer?: true })
  | (EventBase & { type: 'model.end'; name: string; hop: number; requestedModel: string; status: SpanStatus; errorCode?: string; served?: ServedRef; usage?: EventUsage; cost?: Cost; ms: number; decisions?: DecisionNote[]; finalAnswer?: true })
  | (EventBase & { type: 'tool.start'; name: string; hop: number; tool: string; invocationId?: string; argBytes: number })
  | (EventBase & { type: 'tool.end'; name: string; hop: number; tool: string; invocationId?: string; status: SpanStatus; errorCode?: string; argBytes: number; resultBytes: number; ms: number; decisions?: DecisionNote[] })
  | (EventBase & { type: 'workflow.start'; name: string; workflowId: string })
  | (EventBase & { type: 'workflow.end'; name: string; workflowId: string; status: 'ok' | 'error' | 'paused'; errorCode?: string; ms: number });

export type ButlerEventType = ButlerEvent['type'];

/** An event before the envelope is stamped (the emitter adds v/ts/projectId). */
export type EventBody = ButlerEvent extends infer E ? (E extends ButlerEvent ? Omit<E, 'v' | 'ts' | 'projectId'> : never) : never;

export type { Pricing };
