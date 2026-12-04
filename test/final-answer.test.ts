import { describe, expect, it } from 'vitest';
import Fastify from 'fastify';
import { MockProvider, type ScriptedTurn } from '../src/provider/mock.ts';
import type { Provider, ProviderMessage, ProviderTool } from '../src/provider/types.ts';
import { runLoop, LoopError, type LoopTool, type TurnEvent } from '../src/loop.ts';
import { SqliteStorage } from '../src/memory/sqlite.ts';
import { ToolRegistry } from '../src/tools.ts';
import { registerConversationApi } from '../src/transport/conversation.ts';

/** Opt-in final answer at the wall: tools learn the deadline, the loop keeps a reserve, and one last tools-less call
 *  writes the turn's answer instead of the wall error. Without the option nothing changes. */

const PROMPT = 'Time is up. Say what you did and what is next.';
const call = (id: string, name: string): ScriptedTurn => ({ kind: 'assistant', content: null, toolCalls: [{ id, type: 'function', function: { name, arguments: '{}' } }] });

/** Records each call's messages and tools, then hands it to the scripted mock. */
class Capturing implements Provider {
  readonly model = 'mock-model';
  readonly calls: { messages: ProviderMessage[]; tools: ProviderTool[]; remainingMs: number }[] = [];
  constructor(private readonly inner: Provider) {}
  async complete(messages: ProviderMessage[], tools: ProviderTool[], opts: { remainingMs: number; signal?: AbortSignal; onDelta?: (d: string) => void }) {
    this.calls.push({ messages: messages.map((m) => ({ ...m })), tools, remainingMs: opts.remainingMs });
    return this.inner.complete(messages, tools, opts);
  }
}

/** A tool that waits until its deadline (or up to `ms`), and remembers the deadline it was given. */
function waiter(ms: number): LoopTool & { seen: (number | undefined)[] } {
  const seen: (number | undefined)[] = [];
  return {
    name: 'wait',
    description: 'waits',
    parameters: { type: 'object', properties: {} },
    seen,
    execute: async (_args, ctx) => {
      seen.push(ctx.deadlineAt);
      const until = Math.min(Date.now() + ms, ctx.deadlineAt ?? Infinity);
      await new Promise((r) => setTimeout(r, Math.max(0, until - Date.now())));
      return 'waited';
    },
  };
}

describe('final answer at the wall (loop)', () => {
  it('a tool waits until the work deadline (wall minus the reserve); then one tools-less call answers, with the prompt but never stored', async () => {
    const provider = new Capturing(new MockProvider([call('c1', 'wait'), { kind: 'assistant', content: 'Ran wait; next: read its result.', usage: { promptTokens: 9, completionTokens: 5 } }]));
    const tool = waiter(10_000);
    const stored: ProviderMessage[] = [];
    const events: TurnEvent[] = [];
    const t0 = Date.now();
    const r = await runLoop('sys', 'go', {
      provider,
      tools: [tool],
      budget: { wallMs: 2_000 },
      finalAnswer: { reserveMs: 1_200, prompt: PROMPT },
      onMessage: (m) => stored.push(m),
      onEvent: (e) => events.push(e),
    });
    expect(r.answer).toBe('Ran wait; next: read its result.');
    expect(r.stopReason).toBe('budget-wall-answered');
    // the tool was told the work deadline, not the wall
    expect(tool.seen[0]).toBeGreaterThanOrEqual(t0 + 800 - 50);
    expect(tool.seen[0]).toBeLessThanOrEqual(t0 + 800 + 50);
    expect(Date.now() - t0).toBeLessThan(2_000);
    // the answer call: no tools, the prompt last, the wall's rest as its time
    const last = provider.calls.at(-1)!;
    expect(last.tools).toEqual([]);
    expect(last.messages.at(-1)).toEqual({ role: 'user', content: PROMPT });
    expect(last.remainingMs).toBeGreaterThan(0);
    expect(last.remainingMs).toBeLessThanOrEqual(1_200 + 50);
    // stored: the tool call, its result, the answer; the prompt is not a stored user message
    expect(stored.map((m) => m.role)).toEqual(['assistant', 'tool', 'assistant']);
    expect(stored.some((m) => m.content === PROMPT)).toBe(false);
    // both calls count: the mock's default usage (10/5) for the tool call, 9/5 for the answer
    expect(r.tokens).toEqual({ in: 19, out: 10 });
    expect(events.find((e) => e.type === 'turn.end')?.detail).toMatchObject({ stopReason: 'budget-wall-answered' });
  });

  it('without the option: the tool is told the wall itself, and the wall throws as before', async () => {
    const tool = waiter(10_000);
    const t0 = Date.now();
    const err = await runLoop('sys', 'go', { provider: new MockProvider([call('c1', 'wait'), call('c2', 'wait')]), tools: [tool], budget: { wallMs: 800 } }).catch((e: unknown) => e);
    expect(err).toBeInstanceOf(LoopError);
    expect((err as LoopError).cause).toBe('budget-wall');
    expect(tool.seen[0]).toBeGreaterThanOrEqual(t0 + 800 - 50);
    expect(tool.seen[0]).toBeLessThanOrEqual(t0 + 800 + 50);
  });

  it('a model call still running at the work deadline is cut, and the answer call takes over', async () => {
    const provider = new Capturing(new MockProvider([{ kind: 'hang', ms: 10_000 }, { kind: 'assistant', content: 'summary' }]));
    const t0 = Date.now();
    const r = await runLoop('sys', 'go', { provider, tools: [], budget: { wallMs: 2_000 }, finalAnswer: { reserveMs: 1_000, prompt: PROMPT } });
    expect(r).toMatchObject({ answer: 'summary', stopReason: 'budget-wall-answered' });
    expect(provider.calls).toHaveLength(2);
    // the work call had only the work time
    expect(provider.calls[0]!.remainingMs).toBeLessThanOrEqual(1_000 + 50);
    expect(Date.now() - t0).toBeLessThan(2_000);
  });

  it('an ordinary answer inside the work time has no stop reason; the reserve is not used', async () => {
    const provider = new Capturing(new MockProvider([{ kind: 'assistant', content: 'quick' }]));
    const r = await runLoop('sys', 'go', { provider, tools: [], budget: { wallMs: 5_000 }, finalAnswer: { reserveMs: 1_000, prompt: PROMPT } });
    expect(r.answer).toBe('quick');
    expect(r.stopReason).toBeUndefined();
    expect(provider.calls).toHaveLength(1);
  });

  it('an empty answer, or a reserve bigger than the wall, ends in the wall error; a model asking for a tool gets none, its text answers', async () => {
    const empty = await runLoop('sys', 'go', { provider: new MockProvider([{ kind: 'hang', ms: 10_000 }, { kind: 'assistant', content: '  ' }]), tools: [], budget: { wallMs: 1_000 }, finalAnswer: { reserveMs: 500, prompt: PROMPT } }).catch((e: unknown) => e);
    expect((empty as LoopError).cause).toBe('budget-wall');
    // reserve ≥ wall: the answer call has the whole wall; work never starts
    const all = new Capturing(new MockProvider([{ kind: 'assistant', content: 'nothing done yet' }]));
    const r = await runLoop('sys', 'go', { provider: all, tools: [waiter(10)], budget: { wallMs: 1_000 }, finalAnswer: { reserveMs: 5_000, prompt: PROMPT } });
    expect(r).toMatchObject({ answer: 'nothing done yet', stopReason: 'budget-wall-answered' });
    expect(all.calls[0]!.tools).toEqual([]);
    const tool = waiter(10_000);
    const asks = await runLoop('sys', 'go', {
      provider: new MockProvider([call('c1', 'wait'), { kind: 'assistant', content: 'still want to wait', toolCalls: [{ id: 'c2', type: 'function', function: { name: 'wait', arguments: '{}' } }] }]),
      tools: [tool],
      budget: { wallMs: 1_500 },
      finalAnswer: { reserveMs: 900, prompt: PROMPT },
    });
    expect(asks).toMatchObject({ answer: 'still want to wait', stopReason: 'budget-wall-answered' });
    expect(tool.seen).toHaveLength(1);
    expect(asks.messages.at(-1)).toEqual({ role: 'assistant', content: 'still want to wait' });
  });

  it("the caller's Stop during the answer call is an abort, not an answer", async () => {
    const ac = new AbortController();
    const provider = new MockProvider([{ kind: 'hang', ms: 10_000 }]);
    setTimeout(() => ac.abort(), 700);
    const err = await runLoop('sys', 'go', { provider, tools: [], budget: { wallMs: 3_000 }, finalAnswer: { reserveMs: 2_500, prompt: PROMPT }, signal: ac.signal }).catch((e: unknown) => e);
    expect((err as LoopError).code).toBe('ABORTED');
  });
});

describe('final answer at the wall (conversation)', () => {
  it('a turn whose work time runs out completes with the answer; the registry tool sees the deadline; the prompt is not a stored user row', async () => {
    const storage = new SqliteStorage(':memory:');
    const seen: (number | undefined)[] = [];
    const registry = new ToolRegistry().register({
      name: 'wait', description: 'w', permission: 'read', parameters: { type: 'object', properties: {} },
      execute: async (_a, ctx) => {
        seen.push(ctx.deadlineAt);
        await new Promise((r) => setTimeout(r, Math.max(0, (ctx.deadlineAt ?? Date.now()) - Date.now())));
        return 'waited';
      },
    });
    const app = Fastify();
    await registerConversationApi(app, {
      storage, provider: new MockProvider([call('c1', 'wait'), { kind: 'assistant', content: 'Waited; next: check the run.' }]), registry,
      policy: { name: 'draft', allows: 'draft' }, systemPrompt: 'sys', budget: { wallMs: 2_000 }, finalAnswer: { reserveMs: 1_200, prompt: PROMPT }, emit: () => undefined,
    });
    await app.listen({ port: 0, host: '127.0.0.1' });
    const base = `http://127.0.0.1:${(app.server.address() as { port: number }).port}`;
    const sid = ((await (await fetch(`${base}/api/agent/sessions`, { method: 'POST', headers: { 'content-type': 'application/json' }, body: '{}' })).json()) as { session: { id: string } }).session.id;
    const t0 = Date.now();
    const out = (await (await fetch(`${base}/api/agent/sessions/${sid}/messages`, { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ content: 'go' }) })).json()) as { turn: { ok: boolean; answer?: string; stopReason?: string } };
    expect(out.turn).toMatchObject({ ok: true, answer: 'Waited; next: check the run.', stopReason: 'budget-wall-answered' });
    expect(seen[0]).toBeGreaterThan(t0);
    expect(seen[0]).toBeLessThanOrEqual(t0 + 800 + 100);
    const rows = await storage.sessionMessages(sid);
    expect(rows.map((m) => m.role)).toEqual(['user', 'assistant', 'tool', 'assistant']);
    expect(rows.filter((m) => m.role === 'user').map((m) => m.content)).toEqual(['go']);
    expect((await storage.getSession(sid))?.status).toBe('active');
    await app.close();
    storage.close();
  });
});
