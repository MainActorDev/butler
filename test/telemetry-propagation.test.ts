/** Wave 0 S3 — runs started by other runs join their trace (plan done-when 8):
 *  agent.spawn children, workflow stages (one trace across pause/resume),
 *  conversation turns, ACP effect-worker turns. */

import { describe, expect, it, afterEach } from 'vitest';
import Fastify from 'fastify';
import { SqliteStorage } from '../src/memory/sqlite.ts';
import { MockProvider, type ScriptedTurn } from '../src/provider/mock.ts';
import { runLoop } from '../src/loop.ts';
import { spawnTool } from '../src/orchestrate/supervisor.ts';
import { createTelemetry } from '../src/telemetry/hooks.ts';
import type { ButlerEvent } from '../src/telemetry/events.ts';
import { traceIdFrom } from '../src/telemetry/ids.ts';
import { ToolRegistry } from '../src/tools.ts';
import { registerConversationApi } from '../src/transport/conversation.ts';
import { runWorkflow, answerWorkflow, SqliteWorkflowStorage } from '../src/workflow/run.ts';
import type { WorkflowSpec } from '../src/workflow/spec.ts';
import type { AgentProfile } from '../src/profile/profile.ts';
import Database from 'better-sqlite3';
import { EventSink } from '../src/orchestrate/event-sink.ts';
import { EffectWorker } from '../src/orchestrate/effect-worker.ts';

function collect(): { events: ButlerEvent[]; observe: (e: ButlerEvent) => void } {
  const events: ButlerEvent[] = [];
  return { events, observe: (e) => { events.push(e); } };
}

describe('agent.spawn children join the parent trace under the spawn tool span', () => {
  it('two children: same trace, parent = the agent.spawn tool span, own session ids', { timeout: 30_000 }, async () => {
    const storage = SqliteStorage.memory();
    await storage.createSession({ id: 'parent_1', title: 'supervisor' });
    const c = collect();
    const telemetry = createTelemetry({ projectId: 'p', observers: [c.observe] });
    const child: ScriptedTurn[] = [{ kind: 'assistant', content: 'child done' }];
    const spawn = spawnTool({ provider: () => new MockProvider(child), storage, tools: [], parentSessionId: 'parent_1', telemetry });
    const parent = new MockProvider([
      { kind: 'assistant', content: null, toolCalls: [{ id: 's1', type: 'function', function: { name: 'agent.spawn', arguments: JSON.stringify({ goals: [{ goal: 'a', prompt: 'do a' }, { goal: 'b', prompt: 'do b' }] }) } }] },
      { kind: 'assistant', content: 'all done' },
    ]);
    await runLoop('sup', 'go', { provider: parent, tools: [spawn], telemetry, trace: { sessionId: 'parent_1' } });

    const runs = c.events.filter((e) => e.type === 'run.start');
    expect(runs).toHaveLength(3);
    const root = runs.find((e) => e.parentSpanId === undefined)!;
    const spawnSpan = c.events.find((e) => e.type === 'tool.start' && e.tool === 'agent.spawn')!;
    const children = runs.filter((e) => e !== root);
    for (const ch of children) {
      expect(ch.traceId).toBe(root.traceId);
      expect(ch.parentSpanId).toBe(spawnSpan.spanId);
      expect(ch.sessionId).toMatch(/^sess_child_/);
      expect(ch.type === 'run.start' && ch.name).toBe('agent.child');
    }
    expect(new Set(children.map((e) => e.runId)).size).toBe(2);
    // a child's model span hangs under the child's run, not the parent's
    const childModel = c.events.find((e) => e.type === 'model.start' && e.runId === children[0]!.runId)!;
    expect(childModel.parentSpanId).toBe(children[0]!.runId);
    storage.close();
  });
});

describe('workflow stages hang under a workflow span; pause + resume stay in one trace', () => {
  let storage: SqliteStorage;
  afterEach(() => storage?.close());

  const wf: WorkflowSpec = {
    id: 'wf-t',
    input: (x) => ({ ok: true, value: x }),
    stages: [
      { id: 'plan', profileId: 'planner', pauseOnQuestion: true, input: (x) => ({ ok: true, value: x }), handoff: (o) => ({ plan: String(o) }) },
      { id: 'author', profileId: 'author', input: (x) => ({ ok: true, value: x }) },
    ],
  };
  const registry = new ToolRegistry().register({ name: 'cases.list', description: 'l', parameters: { type: 'object' }, permission: 'read', execute: async () => '[]' });
  const prof = (id: string, script: ScriptedTurn[]): AgentProfile => ({ id, systemPrompt: id, tools: ['cases.list'], policy: 'read', provider: { kind: 'mock', baseUrl: 'x', apiKey: 'k', model: 'm', mockScript: script } });

  it('paused then resumed: two workflow spans, one trace id derived from the run id', async () => {
    storage = SqliteStorage.memory();
    const c = collect();
    const telemetry = createTelemetry({ projectId: 'p', observers: [c.observe] });
    const workflow = new SqliteWorkflowStorage((storage as unknown as { db: Database.Database }).db);
    const question = JSON.stringify({ type: 'question', questions: [{ id: 'q1', text: 'which?' }] });
    const d1 = { storage, workflow, registry, telemetry, profiles: { planner: prof('planner', [{ kind: 'assistant', content: question }]), author: prof('author', [{ kind: 'assistant', content: 'x' }]) } };
    const first = await runWorkflow(wf, d1, { input: { topic: 't' } });
    expect(first.status).toBe('awaiting_answer');
    await answerWorkflow(d1, first.runId, 'plan', { q1: 'this' });
    const d2 = { ...d1, profiles: { planner: prof('planner', [{ kind: 'assistant', content: 'the plan' }]), author: prof('author', [{ kind: 'assistant', content: 'done' }]) } };
    const second = await runWorkflow(wf, d2, { runId: first.runId });
    expect(second.status).toBe('done');

    const wfStarts = c.events.filter((e) => e.type === 'workflow.start');
    const wfEnds = c.events.filter((e) => e.type === 'workflow.end');
    expect(wfStarts).toHaveLength(2);
    expect(wfEnds.map((e) => e.type === 'workflow.end' && e.status)).toEqual(['paused', 'ok']);
    const trace = traceIdFrom(`workflow:${first.runId}`);
    expect(new Set(c.events.map((e) => e.traceId))).toEqual(new Set([trace]));
    expect(wfStarts[0]!.spanId).not.toBe(wfStarts[1]!.spanId);
    const stageRuns = c.events.filter((e) => e.type === 'run.start');
    expect(stageRuns.map((e) => e.type === 'run.start' && e.name)).toEqual(['stage.plan', 'stage.plan', 'stage.author']);
    expect(stageRuns.map((e) => e.parentSpanId)).toEqual([wfStarts[0]!.spanId, wfStarts[1]!.spanId, wfStarts[1]!.spanId]);
    expect(stageRuns.map((e) => e.agent?.id)).toEqual(['planner', 'planner', 'author']);
    expect(stageRuns.every((e) => e.sessionId === first.runId)).toBe(true);
  });
});

describe('conversation turns are runs named chat.turn in the session', () => {
  it('one POSTed message → one chat.turn run carrying the session id', async () => {
    const storage = SqliteStorage.memory();
    const c = collect();
    const app = Fastify();
    await registerConversationApi(app, {
      storage, provider: new MockProvider([{ kind: 'assistant', content: 'hello back' }]),
      registry: new ToolRegistry(), policy: { name: 'draft', allows: 'draft' },
      systemPrompt: 'sys', emit: () => undefined,
      telemetry: createTelemetry({ projectId: 'chat-app', observers: [c.observe] }),
    });
    await app.listen({ port: 0, host: '127.0.0.1' });
    const base = `http://127.0.0.1:${(app.server.address() as { port: number }).port}`;
    try {
      const created = await (await fetch(`${base}/api/agent/sessions`, { method: 'POST', headers: { 'content-type': 'application/json' }, body: '{}' })).json() as { session: { id: string } };
      const res = await (await fetch(`${base}/api/agent/sessions/${created.session.id}/messages`, { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ content: 'hi there' }) })).json() as { turn: { ok: boolean } };
      expect(res.turn.ok).toBe(true);
      const run = c.events.find((e) => e.type === 'run.start');
      expect(run).toMatchObject({ name: 'chat.turn', sessionId: created.session.id, projectId: 'chat-app' });
      expect(c.events.at(-1)).toMatchObject({ type: 'run.end', status: 'ok' });
      expect(JSON.stringify(c.events)).not.toContain('hi there');
    } finally {
      await app.close();
      storage.close();
    }
  });
});

describe('ACP effect-worker turns are runs named acp.turn', () => {
  it('a drained turn emits one run in the ACP session', async () => {
    const db = new Database(':memory:');
    db.exec(`CREATE TABLE butler_messages(
      id TEXT PRIMARY KEY, session_id TEXT NOT NULL, role TEXT NOT NULL, content TEXT,
      tool_calls_json TEXT, tool_results_json TEXT, tokens_in INTEGER NOT NULL, tokens_out INTEGER NOT NULL, created_at INTEGER NOT NULL)`);
    const sink = new EventSink(db);
    sink.handle('sess_acp', { kind: 'turn.request', sessionId: 'sess_acp', turnId: 't1', prompt: 'do it', refIds: [], at: 0 }, 'k1');
    const c = collect();
    await new EffectWorker({ sink, provider: new MockProvider([{ kind: 'assistant', content: 'ok' }]), systemPrompt: 'sys', tools: [], contextWindow: 1_000_000, telemetry: createTelemetry({ projectId: 'acp', observers: [c.observe] }) }).drain();
    expect(c.events.find((e) => e.type === 'run.start')).toMatchObject({ name: 'acp.turn', sessionId: 'sess_acp' });
    expect(c.events.at(-1)).toMatchObject({ type: 'run.end', status: 'ok' });
  });
});
