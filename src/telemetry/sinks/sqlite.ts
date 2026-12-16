/** Telemetry sinks: in-memory (tests, tours) and sqlite (the local trace store
 *  + cost ledger the Butler Console reads). Both are plain observers:
 *  `createTelemetry({ observers: [sink.observe] })`. */

import Database from 'better-sqlite3';
import type { ButlerEvent } from '../events.ts';
import type { Observer } from '../hooks.ts';

export function memorySink(): { events: ButlerEvent[]; observe: Observer; clear(): void } {
  const events: ButlerEvent[] = [];
  return { events, observe: (e) => { events.push(e); }, clear: () => { events.length = 0; } };
}

export type SpanKind = 'run' | 'model' | 'tool' | 'workflow';

export interface SpanNode {
  spanId: string;
  traceId: string;
  parentSpanId: string | null;
  runId: string;
  kind: SpanKind;
  name: string;
  /** 'open' until the end event arrives (a span whose process died stays open) */
  status: string;
  errorCode: string | null;
  sessionId: string | null;
  agentId: string | null;
  startedAt: number;
  endedAt: number | null;
  attrs: Record<string, unknown>;
  children: SpanNode[];
}

export interface TokenTotals { input: number; cacheRead: number; cacheWrite: number; output: number }

export interface TraceSummary {
  traceId: string;
  /** the root span (a top-level run or a workflow) */
  spanId: string;
  kind: SpanKind;
  name: string;
  status: string;
  sessionId: string | null;
  agentId: string | null;
  startedAt: number;
  endedAt: number | null;
  modelCalls: number;
  tokens: TokenTotals;
  /** sum over priced calls; null when no call in the trace had a price */
  costUsd: number | null;
  unpricedCalls: number;
}

export interface UsageRow extends TokenTotals {
  key: string;
  calls: number;
  costUsd: number | null;
  unpricedCalls: number;
}

const SCHEMA = `
CREATE TABLE IF NOT EXISTS butler_spans(
  span_id TEXT PRIMARY KEY,
  trace_id TEXT NOT NULL,
  parent_span_id TEXT,
  run_id TEXT NOT NULL,
  project_id TEXT NOT NULL,
  session_id TEXT,
  agent_id TEXT,
  agent_version TEXT,
  kind TEXT NOT NULL,
  name TEXT NOT NULL,
  status TEXT NOT NULL,
  error_code TEXT,
  started_at INTEGER NOT NULL,
  ended_at INTEGER,
  attrs_json TEXT NOT NULL DEFAULT '{}'
);
CREATE INDEX IF NOT EXISTS butler_spans_project_started ON butler_spans(project_id, started_at);
CREATE INDEX IF NOT EXISTS butler_spans_run ON butler_spans(run_id);
CREATE INDEX IF NOT EXISTS butler_spans_trace ON butler_spans(trace_id);
CREATE TABLE IF NOT EXISTS butler_usage(
  span_id TEXT PRIMARY KEY,
  trace_id TEXT NOT NULL,
  project_id TEXT NOT NULL,
  run_id TEXT NOT NULL,
  session_id TEXT,
  agent_id TEXT,
  agent_version TEXT,
  provider TEXT,
  model_id TEXT,
  model TEXT NOT NULL,
  input_tokens INTEGER NOT NULL,
  cache_read_tokens INTEGER NOT NULL,
  cache_write_tokens INTEGER NOT NULL,
  output_tokens INTEGER NOT NULL,
  cost_usd REAL,
  priced INTEGER NOT NULL,
  created_at INTEGER NOT NULL
);
CREATE INDEX IF NOT EXISTS butler_usage_project_created ON butler_usage(project_id, created_at);
CREATE INDEX IF NOT EXISTS butler_usage_trace ON butler_usage(trace_id);
`;

const kindOf = (t: ButlerEvent['type']): SpanKind => (t.startsWith('run.') ? 'run' : t.startsWith('model.') ? 'model' : t.startsWith('tool.') ? 'tool' : 'workflow');

/** the event fields that are not the envelope (what a span's detail panel shows) */
function attrsOf(e: ButlerEvent): Record<string, unknown> {
  const { v: _v, ts: _ts, projectId: _p, traceId: _t, spanId: _s, parentSpanId: _ps, runId: _r, sessionId: _si, agent: _a, type: _ty, name: _n, ...rest } = e as ButlerEvent & Record<string, unknown>;
  void _v; void _ts; void _p; void _t; void _s; void _ps; void _r; void _si; void _a; void _ty; void _n;
  delete rest['status'];
  delete rest['errorCode'];
  return rest;
}

/** Local trace store + cost ledger. Owns its connection (the file may be the same one SqliteStorage uses; WAL). */
export class SqliteTelemetrySink {
  private readonly db: Database.Database;
  private readonly owned: boolean;
  private written = 0;
  private failed = 0;
  private readonly insertStart: Database.Statement;
  private readonly upsertEnd: Database.Statement;
  private readonly insertUsage: Database.Statement;
  /** bound observer: pass to createTelemetry({ observers: [sink.observe] }) */
  readonly observe: Observer;

  constructor(pathOrDb: string | Database.Database) {
    this.owned = typeof pathOrDb === 'string';
    this.db = typeof pathOrDb === 'string' ? new Database(pathOrDb) : pathOrDb;
    if (this.owned) {
      this.db.pragma('journal_mode = WAL');
      this.db.pragma('synchronous = NORMAL');
      this.db.pragma('busy_timeout = 5000');
    }
    this.db.exec(SCHEMA);
    this.insertStart = this.db.prepare(`INSERT OR IGNORE INTO butler_spans(span_id, trace_id, parent_span_id, run_id, project_id, session_id, agent_id, agent_version, kind, name, status, started_at, attrs_json)
      VALUES (@span_id, @trace_id, @parent_span_id, @run_id, @project_id, @session_id, @agent_id, @agent_version, @kind, @name, 'open', @started_at, @attrs_json)`);
    // an end event alone is enough to build the span (start = ts − ms): a sink attached mid-run still records it
    this.upsertEnd = this.db.prepare(`INSERT INTO butler_spans(span_id, trace_id, parent_span_id, run_id, project_id, session_id, agent_id, agent_version, kind, name, status, error_code, started_at, ended_at, attrs_json)
      VALUES (@span_id, @trace_id, @parent_span_id, @run_id, @project_id, @session_id, @agent_id, @agent_version, @kind, @name, @status, @error_code, @started_at, @ended_at, @attrs_json)
      ON CONFLICT(span_id) DO UPDATE SET status = excluded.status, error_code = excluded.error_code, ended_at = excluded.ended_at, name = excluded.name, attrs_json = excluded.attrs_json`);
    this.insertUsage = this.db.prepare(`INSERT OR REPLACE INTO butler_usage(span_id, trace_id, project_id, run_id, session_id, agent_id, agent_version, provider, model_id, model, input_tokens, cache_read_tokens, cache_write_tokens, output_tokens, cost_usd, priced, created_at)
      VALUES (@span_id, @trace_id, @project_id, @run_id, @session_id, @agent_id, @agent_version, @provider, @model_id, @model, @input, @cache_read, @cache_write, @output, @cost_usd, @priced, @created_at)`);
    this.observe = (e) => this.write(e);
  }

  stats(): { written: number; failed: number } { return { written: this.written, failed: this.failed }; }

  private write(e: ButlerEvent): void {
    try {
      const base = {
        span_id: e.spanId, trace_id: e.traceId, parent_span_id: e.parentSpanId ?? null, run_id: e.runId, project_id: e.projectId,
        session_id: e.sessionId ?? null, agent_id: e.agent?.id ?? null, agent_version: e.agent?.version ?? null,
        kind: kindOf(e.type), name: e.name, attrs_json: JSON.stringify(attrsOf(e)),
      };
      if (e.type.endsWith('.start')) {
        this.insertStart.run({ ...base, started_at: e.ts });
      } else {
        const end = e as Extract<ButlerEvent, { ms: number; status: string }>;
        this.db.transaction(() => {
          this.upsertEnd.run({ ...base, status: end.status, error_code: end.errorCode ?? null, started_at: e.ts - end.ms, ended_at: e.ts });
          if (e.type === 'model.end' && e.usage) {
            this.insertUsage.run({
              span_id: e.spanId, trace_id: e.traceId, project_id: e.projectId, run_id: e.runId,
              session_id: e.sessionId ?? null, agent_id: e.agent?.id ?? null, agent_version: e.agent?.version ?? null,
              provider: e.served?.provider ?? e.served?.kind ?? null, model_id: e.served?.modelId ?? null, model: e.served?.model ?? e.requestedModel,
              input: e.usage.input, cache_read: e.usage.cacheRead, cache_write: e.usage.cacheWrite, output: e.usage.output,
              cost_usd: e.cost?.usd ?? null, priced: e.cost?.priced ? 1 : 0, created_at: e.ts,
            });
          }
        })();
      }
      this.written += 1;
    } catch {
      this.failed += 1; // never into the run: the observer contract
    }
  }

  /** newest root spans (top-level runs and workflows) of a project, with their trace's tokens and cost */
  traces(q: { projectId: string; limit?: number; before?: number }): TraceSummary[] {
    const rows = this.db.prepare(`SELECT s.*, 
        (SELECT COUNT(*) FROM butler_usage u WHERE u.trace_id = s.trace_id) AS calls,
        (SELECT COALESCE(SUM(input_tokens),0) FROM butler_usage u WHERE u.trace_id = s.trace_id) AS input,
        (SELECT COALESCE(SUM(cache_read_tokens),0) FROM butler_usage u WHERE u.trace_id = s.trace_id) AS cache_read,
        (SELECT COALESCE(SUM(cache_write_tokens),0) FROM butler_usage u WHERE u.trace_id = s.trace_id) AS cache_write,
        (SELECT COALESCE(SUM(output_tokens),0) FROM butler_usage u WHERE u.trace_id = s.trace_id) AS output,
        (SELECT SUM(cost_usd) FROM butler_usage u WHERE u.trace_id = s.trace_id AND u.priced = 1) AS cost,
        (SELECT COUNT(*) FROM butler_usage u WHERE u.trace_id = s.trace_id AND u.priced = 0) AS unpriced
      FROM butler_spans s
      WHERE s.project_id = ? AND s.parent_span_id IS NULL AND s.started_at < ?
      ORDER BY s.started_at DESC LIMIT ?`).all(q.projectId, q.before ?? Number.MAX_SAFE_INTEGER, Math.max(1, Math.min(q.limit ?? 50, 500))) as Array<Record<string, unknown>>;
    return rows.map((r) => ({
      traceId: String(r['trace_id']), spanId: String(r['span_id']), kind: r['kind'] as SpanKind, name: String(r['name']), status: String(r['status']),
      sessionId: (r['session_id'] as string | null) ?? null, agentId: (r['agent_id'] as string | null) ?? null,
      startedAt: Number(r['started_at']), endedAt: r['ended_at'] === null ? null : Number(r['ended_at']),
      modelCalls: Number(r['calls']),
      tokens: { input: Number(r['input']), cacheRead: Number(r['cache_read']), cacheWrite: Number(r['cache_write']), output: Number(r['output']) },
      costUsd: r['cost'] === null ? null : roundUsd(Number(r['cost'])),
      unpricedCalls: Number(r['unpriced']),
    }));
  }

  /** every span of one trace as a tree (roots = spans whose parent is not in the trace) */
  trace(traceId: string): SpanNode[] {
    const rows = this.db.prepare('SELECT * FROM butler_spans WHERE trace_id = ? ORDER BY started_at, rowid').all(traceId) as Array<Record<string, unknown>>;
    const nodes = new Map<string, SpanNode>();
    for (const r of rows) {
      nodes.set(String(r['span_id']), {
        spanId: String(r['span_id']), traceId: String(r['trace_id']), parentSpanId: (r['parent_span_id'] as string | null) ?? null, runId: String(r['run_id']),
        kind: r['kind'] as SpanKind, name: String(r['name']), status: String(r['status']), errorCode: (r['error_code'] as string | null) ?? null,
        sessionId: (r['session_id'] as string | null) ?? null, agentId: (r['agent_id'] as string | null) ?? null,
        startedAt: Number(r['started_at']), endedAt: r['ended_at'] === null ? null : Number(r['ended_at']),
        attrs: JSON.parse(String(r['attrs_json'] ?? '{}')) as Record<string, unknown>, children: [],
      });
    }
    const roots: SpanNode[] = [];
    for (const n of nodes.values()) {
      const parent = n.parentSpanId ? nodes.get(n.parentSpanId) : undefined;
      if (parent) parent.children.push(n); else roots.push(n);
    }
    return roots;
  }

  /** usage + cost rollup for a project, by day (UTC), model or agent */
  usage(q: { projectId: string; from?: number; to?: number; groupBy: 'day' | 'model' | 'agent' }): UsageRow[] {
    const key = q.groupBy === 'day' ? "strftime('%Y-%m-%d', created_at / 1000, 'unixepoch')" : q.groupBy === 'model' ? 'COALESCE(model_id, model)' : "COALESCE(agent_id, '(none)')";
    const rows = this.db.prepare(`SELECT ${key} AS k, COUNT(*) AS calls,
        SUM(input_tokens) AS input, SUM(cache_read_tokens) AS cache_read, SUM(cache_write_tokens) AS cache_write, SUM(output_tokens) AS output,
        SUM(CASE WHEN priced = 1 THEN cost_usd END) AS cost, SUM(CASE WHEN priced = 0 THEN 1 ELSE 0 END) AS unpriced
      FROM butler_usage WHERE project_id = ? AND created_at >= ? AND created_at < ?
      GROUP BY k ORDER BY k`).all(q.projectId, q.from ?? 0, q.to ?? Number.MAX_SAFE_INTEGER) as Array<Record<string, unknown>>;
    return rows.map((r) => ({
      key: String(r['k']), calls: Number(r['calls']),
      input: Number(r['input']), cacheRead: Number(r['cache_read']), cacheWrite: Number(r['cache_write']), output: Number(r['output']),
      costUsd: r['cost'] === null ? null : roundUsd(Number(r['cost'])), unpricedCalls: Number(r['unpriced']),
    }));
  }

  close(): void { if (this.owned) this.db.close(); }
}

const roundUsd = (x: number): number => Math.round(x * 1e9) / 1e9;
