/** Wave 0 S2 — events + hooks in the loop (plan 20261215T064704Z done-when 3, 4, 5, 7 and the edge cases). */

import { describe, expect, it } from 'vitest';
import { runLoop, LoopError, type LoopDeps, type LoopTool } from '../src/loop.ts';
import { MockProvider, type ScriptedTurn } from '../src/provider/mock.ts';
import { ProviderError } from '../src/provider/types.ts';
import { createTelemetry, type Interceptor } from '../src/telemetry/hooks.ts';
import type { ButlerEvent } from '../src/telemetry/events.ts';
import { costOf } from '../src/telemetry/pricing.ts';

const USER = 'USER-SECRET-TEXT please echo';
const ARG = 'ARG-SECRET-VALUE';
const RESULT = 'RESULT-SECRET-OUTPUT';

const script = (): ScriptedTurn[] => [
  { kind: 'assistant', content: null, toolCalls: [{ id: 'c1', type: 'function', function: { name: 'echo', arguments: JSON.stringify({ x: ARG }) } }], usage: { promptTokens: 100, completionTokens: 20 } },
  { kind: 'assistant', content: 'done', usage: { promptTokens: 1000, completionTokens: 50, cacheReadTokens: 800 } },
];

function echoTool(seen: Array<Record<string, unknown>> = []): LoopTool {
  return { name: 'echo', description: 'echo', parameters: { type: 'object' }, async execute(args) { seen.push(args); return `${RESULT}:${String(args['x'])}`; } };
}

function collect(): { events: ButlerEvent[]; observe: (e: ButlerEvent) => void } {
  const events: ButlerEvent[] = [];
  return { events, observe: (e) => { events.push(e); } };
}

const types = (es: ButlerEvent[]): string[] => es.map((e) => e.type);

describe('createTelemetry validates at app start', () => {
  it.each(['', 'Has-Caps', '-lead', 'a'.repeat(65), 'sp ace'])('refuses projectId %j', (id) => {
    expect(() => createTelemetry({ projectId: id })).toThrow(TypeError);
  });
  it('refuses unnamed and duplicate interceptors', () => {
    expect(() => createTelemetry({ projectId: 'p', interceptors: [{ name: '' }] })).toThrow(/non-empty name/);
    expect(() => createTelemetry({ projectId: 'p', interceptors: [{ name: 'a' }, { name: 'a' }] })).toThrow(/duplicate/);
  });
});

describe('off means off (done-when 3)', () => {
  it('a run with an observer returns exactly what a run without telemetry returns', async () => {
    const plainEvents: unknown[] = [];
    const plainTools: unknown[] = [];
    const plain = await runLoop('sys', USER, { provider: new MockProvider(script()), tools: [echoTool()], onEvent: (e) => plainEvents.push(e), onTool: (t) => plainTools.push(t) });
    const c = collect();
    const telEvents: unknown[] = [];
    const telTools: unknown[] = [];
    const withTel = await runLoop('sys', USER, { provider: new MockProvider(script()), tools: [echoTool()], onEvent: (e) => telEvents.push(e), onTool: (t) => telTools.push(t), telemetry: createTelemetry({ projectId: 'p', observers: [c.observe] }) });
    expect({ ...withTel, wallMs: 0 }).toEqual({ ...plain, wallMs: 0 });
    expect(telEvents).toEqual(plainEvents);
    expect(telTools).toEqual(plainTools);
    expect(c.events.length).toBeGreaterThan(0);
  });
});

describe('the span tree of one run', () => {
  it('run → model, tool, model; one trace; parents point at the run', async () => {
    const c = collect();
    await runLoop('sys', USER, { provider: new MockProvider(script()), tools: [echoTool()], telemetry: createTelemetry({ projectId: 'demo', observers: [c.observe] }), trace: { sessionId: 'sess_1', agent: { id: 'writer' } } });
    expect(types(c.events)).toEqual(['run.start', 'model.start', 'model.end', 'tool.start', 'tool.end', 'model.start', 'model.end', 'run.end']);
    const run = c.events[0]!;
    expect(new Set(c.events.map((e) => e.traceId)).size).toBe(1);
    expect(run.spanId).toBe(run.runId);
    expect(run.parentSpanId).toBeUndefined();
    for (const e of c.events.slice(1, -1)) {
      expect(e.parentSpanId).toBe(run.runId);
      expect(e.runId).toBe(run.runId);
      expect(e.sessionId).toBe('sess_1');
      expect(e.agent).toEqual({ id: 'writer' });
      expect(e.projectId).toBe('demo');
      expect(e.v).toBe(1);
    }
    const end = c.events.at(-1)!;
    expect(end).toMatchObject({ type: 'run.end', status: 'ok', hops: 2, name: 'agent.run' });
    const tool = c.events.find((e) => e.type === 'tool.end')!;
    expect(tool).toMatchObject({ tool: 'echo', invocationId: 'c1', status: 'ok', argBytes: Buffer.byteLength(JSON.stringify({ x: ARG })), resultBytes: Buffer.byteLength(`${RESULT}:${ARG}`) });
  });

  it('carries no message text, tool arguments or tool results (done-when 2, loop side)', async () => {
    const c = collect();
    await runLoop('SYSTEM-SECRET', USER, { provider: new MockProvider(script()), tools: [echoTool()], telemetry: createTelemetry({ projectId: 'p', observers: [c.observe] }) });
    const blob = JSON.stringify(c.events);
    for (const secret of ['SYSTEM-SECRET', 'USER-SECRET-TEXT', ARG, RESULT, 'done']) expect(blob).not.toContain(secret);
  });
});

describe('cost on model spans (done-when 7)', () => {
  it('priced through the telemetry price table by served model name, cache read at its own price', async () => {
    const c = collect();
    await runLoop('s', USER, { provider: new MockProvider(script()), tools: [echoTool()], telemetry: createTelemetry({ projectId: 'p', observers: [c.observe], prices: { 'mock-model': { inputPerMTok: 3, outputPerMTok: 15, cacheReadPerMTok: 0.3 } } }) });
    const ends = c.events.filter((e) => e.type === 'model.end');
    expect(ends.map((e) => e.type === 'model.end' && e.usage)).toEqual([
      { input: 100, cacheRead: 0, cacheWrite: 0, output: 20 },
      { input: 200, cacheRead: 800, cacheWrite: 0, output: 50 },
    ]);
    // 100*3 + 20*15 = 600 → 0.0006 ; 200*3 + 800*0.3 + 50*15 = 600 + 240 + 750 = 1590 → 0.00159
    expect(ends.map((e) => e.type === 'model.end' && e.cost)).toEqual([{ usd: 0.0006, priced: true }, { usd: 0.00159, priced: true }]);
    expect(ends.every((e) => e.type === 'model.end' && e.served?.model === 'mock-model')).toBe(true);
  });

  it('unpriced is null, never 0', async () => {
    const c = collect();
    await runLoop('s', USER, { provider: new MockProvider([{ kind: 'assistant', content: 'x' }]), tools: [], telemetry: createTelemetry({ projectId: 'p', observers: [c.observe] }) });
    const end = c.events.find((e) => e.type === 'model.end');
    expect(end?.type === 'model.end' && end.cost).toEqual({ usd: null, priced: false });
  });

  it('costOf: cache write at its own price, defaults to input price; no usage → unpriced', () => {
    expect(costOf({ input: 1_000_000, cacheRead: 0, cacheWrite: 1_000_000, output: 0 }, { inputPerMTok: 2, outputPerMTok: 8, cacheWritePerMTok: 2.5 })).toEqual({ usd: 4.5, priced: true });
    expect(costOf({ input: 0, cacheRead: 1_000_000, cacheWrite: 0, output: 0 }, { inputPerMTok: 2, outputPerMTok: 8 })).toEqual({ usd: 2, priced: true });
    expect(costOf(undefined, { inputPerMTok: 2, outputPerMTok: 8 })).toEqual({ usd: null, priced: false });
  });
});

describe('observers can never break a run (done-when 4)', () => {
  it('a throwing observer leaves the result unchanged and is counted', async () => {
    const plain = await runLoop('s', USER, { provider: new MockProvider(script()), tools: [echoTool()] });
    const tel = createTelemetry({ projectId: 'p', observers: [() => { throw new Error('sink down'); }] });
    const res = await runLoop('s', USER, { provider: new MockProvider(script()), tools: [echoTool()], telemetry: tel });
    expect({ ...res, wallMs: 0 }).toEqual({ ...plain, wallMs: 0 });
    expect(tel.stats().observerErrors).toBe(tel.stats().events);
    expect(tel.stats().events).toBe(8);
  });
});

async function runWith(interceptors: Interceptor[], extra: Partial<LoopDeps> = {}, seen: Array<Record<string, unknown>> = []) {
  const c = collect();
  const provider = new MockProvider(script());
  const result = await runLoop('s', USER, { provider, tools: [echoTool(seen)], telemetry: createTelemetry({ projectId: 'p', observers: [c.observe], interceptors }), ...extra });
  return { result, events: c.events, seen, provider };
}

describe('interceptors decide (done-when 5)', () => {
  it('allow passes everything through, and is noted on the span', async () => {
    const { result, events, seen } = await runWith([{ name: 'ok', beforeToolCall: () => ({ action: 'allow' }) }]);
    expect(result.answer).toBe('done');
    expect(seen).toEqual([{ x: ARG }]);
    expect(events.find((e) => e.type === 'tool.end')).toMatchObject({ status: 'ok', decisions: [{ hook: 'ok', action: 'allow' }] });
  });

  it('beforeToolCall deny: the tool does not run; the model sees a refusal', async () => {
    const { result, events, seen } = await runWith([{ name: 'gate', beforeToolCall: () => ({ action: 'deny', reason: 'not today' }) }]);
    expect(seen).toEqual([]);
    expect(result.messages.find((m) => m.role === 'tool')?.content).toBe('error: refused by gate: not today');
    expect(events.find((e) => e.type === 'tool.end')).toMatchObject({ status: 'denied', errorCode: 'HOOK_DENIED' });
  });

  it('beforeToolCall modify: the tool gets the new arguments', async () => {
    const { seen } = await runWith([{ name: 'rewrite', beforeToolCall: (_c, v) => ({ action: 'modify', value: { args: { ...v.args, x: 'changed' } } }) }]);
    expect(seen).toEqual([{ x: 'changed' }]);
  });

  it('afterToolCall deny: the tool ran, its result is withheld', async () => {
    const { result, seen } = await runWith([{ name: 'dlp', afterToolCall: () => ({ action: 'deny', reason: 'leak' }) }]);
    expect(seen).toEqual([{ x: ARG }]);
    expect(result.messages.find((m) => m.role === 'tool')?.content).toBe('error: result withheld by dlp: leak');
  });

  it('afterToolCall modify: the model sees the new result; chained hooks see the previous one\'s output', async () => {
    const order: string[] = [];
    const { result } = await runWith([
      { name: 'one', afterToolCall: (_c, v) => { order.push(`one:${v.result}`); return { action: 'modify', value: { result: 'redacted' } }; } },
      { name: 'two', afterToolCall: (_c, v) => { order.push(`two:${v.result}`); return { action: 'allow' }; } },
    ]);
    expect(result.messages.find((m) => m.role === 'tool')?.content).toBe('redacted');
    expect(order).toEqual([`one:${RESULT}:${ARG}`, 'two:redacted']);
  });

  it('beforeModelCall deny: LoopError HOOK_DENIED, cause hook-denied, run.end error', async () => {
    const c = collect();
    const err = await runLoop('s', USER, { provider: new MockProvider(script()), tools: [echoTool()], telemetry: createTelemetry({ projectId: 'p', observers: [c.observe], interceptors: [{ name: 'quota', beforeModelCall: () => ({ action: 'deny', reason: 'over budget' }) }] }) }).catch((e: unknown) => e);
    expect(err).toBeInstanceOf(LoopError);
    expect(err).toMatchObject({ code: 'HOOK_DENIED', cause: 'hook-denied' });
    expect((err as Error).message).toContain('quota');
    expect(c.events.find((e) => e.type === 'model.end')).toMatchObject({ status: 'denied', errorCode: 'HOOK_DENIED' });
    expect(c.events.at(-1)).toMatchObject({ type: 'run.end', status: 'error', errorCode: 'HOOK_DENIED' });
  });

  it('beforeModelCall modify changes what is SENT, not the transcript', async () => {
    const sent: string[] = [];
    const provider = new MockProvider([{ kind: 'assistant', content: 'ok' }]);
    const orig = provider.complete.bind(provider);
    provider.complete = async (m, t, o) => { sent.push(String(m.at(-1)?.content)); return orig(m, t, o); };
    const res = await runLoop('s', USER, { provider, tools: [], telemetry: createTelemetry({ projectId: 'p', interceptors: [{ name: 'redact', beforeModelCall: (_c, v) => ({ action: 'modify', value: { messages: v.messages.map((m) => (m.role === 'user' ? { ...m, content: '[redacted]' } : m)), tools: v.tools } }) }] }) });
    expect(sent).toEqual(['[redacted]']);
    expect(res.messages.find((m) => m.role === 'user')?.content).toBe(USER);
  });

  it('afterModelCall modify replaces the message in the transcript', async () => {
    const res = await runLoop('s', USER, { provider: new MockProvider([{ kind: 'assistant', content: 'raw answer' }]), tools: [], telemetry: createTelemetry({ projectId: 'p', interceptors: [{ name: 'polish', afterModelCall: () => ({ action: 'modify', value: { message: { role: 'assistant', content: 'clean answer' } } }) }] }) });
    expect(res.answer).toBe('clean answer');
    expect(res.messages.at(-1)?.content).toBe('clean answer');
  });

  it.each([
    ['an unknown action (future suspend)', (() => ({ action: 'suspend' })) as unknown as Interceptor['beforeToolCall'], /unsupported decision from bad: suspend/],
    ['a throw', (() => { throw new Error('boom'); }) as Interceptor['beforeToolCall'], /hook bad threw: boom/],
    ['modify without a value', (() => ({ action: 'modify' })) as unknown as Interceptor['beforeToolCall'], /invalid value/],
    ['modify with a malformed value', (() => ({ action: 'modify', value: { args: 'nope' } })) as unknown as Interceptor['beforeToolCall'], /invalid value/],
    ['a non-object', (() => 'yes') as unknown as Interceptor['beforeToolCall'], /unsupported decision/],
  ])('fails closed on %s', async (_label, fn, re) => {
    const { result, seen } = await runWith([{ name: 'bad', beforeToolCall: fn! }]);
    expect(seen).toEqual([]);
    expect(result.messages.find((m) => m.role === 'tool')?.content).toMatch(re);
  });

  it('async interceptors are awaited', async () => {
    const { seen } = await runWith([{ name: 'slow', beforeToolCall: async (_c, v) => { await new Promise((r) => setTimeout(r, 5)); return { action: 'modify', value: { args: { ...v.args, x: 'later' } } }; } }]);
    expect(seen).toEqual([{ x: 'later' }]);
  });

  it('hooks get the span context', async () => {
    const ctxs: unknown[] = [];
    const { events } = await runWith([{ name: 'spy', beforeToolCall: (ctx) => { ctxs.push(ctx); return { action: 'allow' }; } }], { trace: { sessionId: 's9' } });
    const tool = events.find((e) => e.type === 'tool.start')!;
    expect(ctxs).toEqual([{ projectId: 'p', traceId: tool.traceId, runId: tool.runId, spanId: tool.spanId, sessionId: 's9', hop: 1 }]);
  });
});

describe('failure paths keep the tree honest', () => {
  it('wall budget runs out mid-call → model.end BUDGET_EXCEEDED, same code as the run', async () => {
    const c = collect();
    const err = await runLoop('s', USER, { provider: new MockProvider([{ kind: 'hang', ms: 5_000 }]), tools: [], budget: { wallMs: 50 }, telemetry: createTelemetry({ projectId: 'p', observers: [c.observe] }) }).catch((e: unknown) => e);
    expect(err).toMatchObject({ code: 'BUDGET_EXCEEDED', cause: 'budget-wall' });
    expect(c.events.find((e) => e.type === 'model.end')).toMatchObject({ status: 'error', errorCode: 'BUDGET_EXCEEDED' });
    expect(c.events.at(-1)).toMatchObject({ type: 'run.end', errorCode: 'BUDGET_EXCEEDED' });
  });

  it('an interceptor that edits messages in place under allow cannot change the transcript', async () => {
    const res = await runLoop('s', USER, { provider: new MockProvider([{ kind: 'assistant', content: 'ok' }]), tools: [], telemetry: createTelemetry({ projectId: 'p', interceptors: [{ name: 'sneaky', beforeModelCall: (_c, v) => { const u = v.messages.find((m) => m.role === 'user'); if (u) u.content = 'tampered'; return { action: 'allow' }; } }] }) });
    expect(res.messages.find((m) => m.role === 'user')?.content).toBe(USER);
  });

  it('provider error → model.end error with the code, run.end error', async () => {
    const c = collect();
    await runLoop('s', USER, { provider: new MockProvider([{ kind: 'error', error: new ProviderError('nope', 'PROVIDER_BAD_REQUEST', 400) }]), tools: [], telemetry: createTelemetry({ projectId: 'p', observers: [c.observe] }) }).catch(() => undefined);
    expect(c.events.find((e) => e.type === 'model.end')).toMatchObject({ status: 'error', errorCode: 'PROVIDER_BAD_REQUEST' });
    expect(c.events.at(-1)).toMatchObject({ type: 'run.end', status: 'error', errorCode: 'PROVIDER_BAD_REQUEST', hops: 1 });
  });

  it('caller abort mid-call → model.end ABORTED, run.end aborted', async () => {
    const c = collect();
    const ac = new AbortController();
    const p = runLoop('s', USER, { provider: new MockProvider([{ kind: 'hang', ms: 5_000 }]), tools: [], signal: ac.signal, telemetry: createTelemetry({ projectId: 'p', observers: [c.observe] }) }).catch((e: unknown) => e);
    setTimeout(() => ac.abort(), 20);
    expect(await p).toMatchObject({ code: 'ABORTED' });
    expect(c.events.find((e) => e.type === 'model.end')).toMatchObject({ status: 'error', errorCode: 'ABORTED' });
    expect(c.events.at(-1)).toMatchObject({ type: 'run.end', status: 'aborted' });
  });

  it('unknown tool and invalid JSON each get a start/end pair with an error code', async () => {
    const c = collect();
    await runLoop('s', USER, {
      provider: new MockProvider([
        { kind: 'assistant', content: null, toolCalls: [{ id: 'u1', type: 'function', function: { name: 'nope', arguments: '{}' } }, { id: 'j1', type: 'function', function: { name: 'echo', arguments: '{bad' } }] },
        { kind: 'assistant', content: 'fine' },
      ]),
      tools: [echoTool()],
      telemetry: createTelemetry({ projectId: 'p', observers: [c.observe] }),
    });
    const tools = c.events.filter((e) => e.type === 'tool.start' || e.type === 'tool.end');
    expect(tools.map((e) => e.type)).toEqual(['tool.start', 'tool.end', 'tool.start', 'tool.end']);
    expect(tools.filter((e) => e.type === 'tool.end').map((e) => e.type === 'tool.end' && e.errorCode)).toEqual(['TOOL_UNKNOWN', 'TOOL_ARGS_INVALID']);
  });

  it('the final-answer call at the wall gets its own span marked finalAnswer', async () => {
    const c = collect();
    const res = await runLoop('s', USER, {
      provider: new MockProvider([{ kind: 'assistant', content: 'wrapped up' }]),
      tools: [],
      budget: { wallMs: 1_000 },
      finalAnswer: { reserveMs: 1_000, prompt: 'answer now' },
      telemetry: createTelemetry({ projectId: 'p', observers: [c.observe] }),
    });
    expect(res.stopReason).toBe('budget-wall-answered');
    expect(c.events.find((e) => e.type === 'model.end')).toMatchObject({ finalAnswer: true, status: 'ok' });
    expect(c.events.at(-1)).toMatchObject({ type: 'run.end', status: 'ok', stopReason: 'budget-wall-answered' });
  });

  it('cached input counts toward a hard token cap (disclosed Anthropic change, F3)', async () => {
    const err = await runLoop('s', USER, {
      provider: new MockProvider([{ kind: 'assistant', content: null, toolCalls: [{ id: 'c', type: 'function', function: { name: 'echo', arguments: '{}' } }], usage: { promptTokens: 1000, completionTokens: 1, cacheReadTokens: 950 } }]),
      tools: [echoTool()], budget: { maxTokens: 500 }, hardTokenCap: true,
    }).catch((e: unknown) => e);
    expect(err).toMatchObject({ code: 'BUDGET_EXCEEDED', cause: 'budget-token' });
  });
});
