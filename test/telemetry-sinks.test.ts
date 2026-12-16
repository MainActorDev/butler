/** Wave 0 S4 — sinks: the sqlite trace store + cost ledger, the OTLP exporter,
 *  the price import (plan done-when 2, 6, 7, 9 and the sink edge cases). */

import { describe, expect, it, afterEach } from 'vitest';
import { mkdtempSync, rmSync, writeFileSync, readFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, dirname } from 'node:path';
import { fileURLToPath } from 'node:url';
import { createServer, type Server } from 'node:http';
import { execFile } from 'node:child_process';
import { promisify } from 'node:util';
import Database from 'better-sqlite3';
import { runLoop, type LoopTool } from '../src/loop.ts';
import { MockProvider, type ScriptedTurn } from '../src/provider/mock.ts';
import { ModelRouter, type Registry } from '../src/provider/router.ts';
import { ProviderError, type Provider, type ProviderResponse } from '../src/provider/types.ts';
import { SqliteStorage } from '../src/memory/sqlite.ts';
import { createTelemetry } from '../src/telemetry/hooks.ts';
import type { ButlerEvent } from '../src/telemetry/events.ts';
import { SqliteTelemetrySink, memorySink } from '../src/telemetry/sinks/sqlite.ts';
import { otlpHttpExporter, toOtlpSpan } from '../src/telemetry/sinks/otlp.ts';
import { OTEL } from '../src/telemetry/otel-names.ts';
import { importLiteLLMPrices, applyPrices } from '../src/telemetry/prices-import.ts';

const USER = 'USER-SECRET-TEXT';
const ARG = 'ARG-SECRET-VALUE';
const RESULT = 'RESULT-SECRET-OUTPUT';
const ANSWER = 'ANSWER-SECRET';
const script = (): ScriptedTurn[] => [
  { kind: 'assistant', content: null, toolCalls: [{ id: 'c1', type: 'function', function: { name: 'echo', arguments: JSON.stringify({ x: ARG }) } }], usage: { promptTokens: 100, completionTokens: 20 } },
  { kind: 'assistant', content: ANSWER, usage: { promptTokens: 1000, completionTokens: 50, cacheReadTokens: 800 } },
];
const echo: LoopTool = { name: 'echo', description: 'e', parameters: { type: 'object' }, execute: async () => RESULT };
const PRICES = { 'mock-model': { inputPerMTok: 3, outputPerMTok: 15, cacheReadPerMTok: 0.3 } };

let tmp: string;
afterEach(() => { if (tmp) rmSync(tmp, { recursive: true, force: true }); });

function dump(db: Database.Database): string {
  return JSON.stringify([db.prepare('SELECT * FROM butler_spans').all(), db.prepare('SELECT * FROM butler_usage').all()]);
}

describe('SqliteTelemetrySink — trace store + cost ledger', () => {
  it('records the tree and the priced usage rows; reads them back as a tree, a trace list and rollups', async () => {
    tmp = mkdtempSync(join(tmpdir(), 'butler-tel-'));
    const sink = new SqliteTelemetrySink(join(tmp, 't.db'));
    await runLoop('s', USER, { provider: new MockProvider(script()), tools: [echo], telemetry: createTelemetry({ projectId: 'demo', observers: [sink.observe], prices: PRICES }), trace: { sessionId: 'sess_a', agent: { id: 'writer' } } });

    const [summary] = sink.traces({ projectId: 'demo' });
    expect(summary).toMatchObject({ kind: 'run', name: 'agent.run', status: 'ok', sessionId: 'sess_a', agentId: 'writer', modelCalls: 2, unpricedCalls: 0 });
    expect(summary!.tokens).toEqual({ input: 300, cacheRead: 800, cacheWrite: 0, output: 70 });
    expect(summary!.costUsd).toBe(0.00219); // 0.0006 + 0.00159

    const [root] = sink.trace(summary!.traceId);
    expect(root!.kind).toBe('run');
    expect(root!.children.map((c) => `${c.kind}:${c.status}`)).toEqual(['model:ok', 'tool:ok', 'model:ok']);
    expect(root!.children[1]!.attrs).toMatchObject({ tool: 'echo', argBytes: Buffer.byteLength(JSON.stringify({ x: ARG })), resultBytes: Buffer.byteLength(RESULT) });

    expect(sink.usage({ projectId: 'demo', groupBy: 'model' })).toEqual([{ key: 'mock-model', calls: 2, input: 300, cacheRead: 800, cacheWrite: 0, output: 70, costUsd: 0.00219, unpricedCalls: 0 }]);
    expect(sink.usage({ projectId: 'demo', groupBy: 'agent' })[0]!.key).toBe('writer');
    expect(sink.usage({ projectId: 'demo', groupBy: 'day' })[0]!.key).toMatch(/^\d{4}-\d{2}-\d{2}$/);
    expect(sink.usage({ projectId: 'other', groupBy: 'day' })).toEqual([]);
    expect(sink.stats()).toEqual({ written: 8, failed: 0 });
    sink.close();
  });

  it('stores no message text, tool arguments or tool results (done-when 2, store side)', async () => {
    tmp = mkdtempSync(join(tmpdir(), 'butler-tel-'));
    const sink = new SqliteTelemetrySink(join(tmp, 't.db'));
    await runLoop('SYSTEM-SECRET', USER, { provider: new MockProvider(script()), tools: [echo], telemetry: createTelemetry({ projectId: 'p', observers: [sink.observe] }) });
    sink.close();
    const db = new Database(join(tmp, 't.db'));
    const blob = dump(db);
    db.close();
    for (const s of ['SYSTEM-SECRET', USER, ARG, RESULT, ANSWER]) expect(blob).not.toContain(s);
  });

  it('unpriced calls store NULL cost and priced = 0, and the rollup says so (done-when 7)', async () => {
    const db = new Database(':memory:');
    const sink = new SqliteTelemetrySink(db);
    await runLoop('s', 'u', { provider: new MockProvider([{ kind: 'assistant', content: 'x' }]), tools: [], telemetry: createTelemetry({ projectId: 'p', observers: [sink.observe] }) });
    expect(db.prepare('SELECT cost_usd, priced FROM butler_usage').all()).toEqual([{ cost_usd: null, priced: 0 }]);
    expect(sink.usage({ projectId: 'p', groupBy: 'model' })[0]).toMatchObject({ costUsd: null, unpricedCalls: 1 });
    expect(sink.traces({ projectId: 'p' })[0]).toMatchObject({ costUsd: null, unpricedCalls: 1 });
  });

  it('router fallback: the ledger names the member that served and prices it with that member (done-when 6)', async () => {
    const reg: Registry = {
      version: 2, defaultCombo: 'auto', providers: [{ id: 'mp', kind: 'mock', apiKeyEnv: 'K' }],
      models: [
        { id: 'a', provider: 'mp', model: 'model-a', priority: 1, enabled: true, pricing: { inputPerMTok: 100, outputPerMTok: 100 } },
        { id: 'b', provider: 'mp', model: 'model-b', priority: 2, enabled: true, pricing: { inputPerMTok: 1, outputPerMTok: 2 } },
      ],
      combos: [{ id: 'auto', members: ['a', 'b'], strategy: 'fallback' }],
    };
    const router = new ModelRouter({ env: {}, retry: { maxRetries: 0, initialDelayMs: 1, maxDelayMs: 1 } }, reg);
    const cache = (router as unknown as { providers: Map<string, Provider> }).providers;
    cache.set('a', { model: 'model-a', async complete(): Promise<ProviderResponse> { throw new ProviderError('down', 'PROVIDER_UNAVAILABLE', 503, true); } });
    cache.set('b', new MockProvider([{ kind: 'assistant', content: 'ok', usage: { promptTokens: 1_000_000, completionTokens: 1_000_000 } }]));
    const db = new Database(':memory:');
    const sink = new SqliteTelemetrySink(db);
    await runLoop('s', 'u', { provider: router, tools: [], telemetry: createTelemetry({ projectId: 'p', observers: [sink.observe] }) });
    expect(db.prepare('SELECT model_id, model, provider, cost_usd, priced FROM butler_usage').all()).toEqual([{ model_id: 'b', model: 'model-b', provider: 'mp', cost_usd: 3, priced: 1 }]);
  });

  it('migrations are idempotent and the file can be shared with SqliteStorage', async () => {
    tmp = mkdtempSync(join(tmpdir(), 'butler-tel-'));
    const file = join(tmp, 'shared.db');
    const storage = new SqliteStorage(file);
    const a = new SqliteTelemetrySink(file);
    const b = new SqliteTelemetrySink(file); // second open: CREATE IF NOT EXISTS no-ops
    await storage.createSession({ id: 'sess_1', title: 't' });
    await runLoop('s', 'u', { provider: new MockProvider([{ kind: 'assistant', content: 'x' }]), tools: [], telemetry: createTelemetry({ projectId: 'p', observers: [a.observe] }), trace: { sessionId: 'sess_1' } });
    expect(b.traces({ projectId: 'p' })).toHaveLength(1);
    expect((await storage.getSession('sess_1'))?.id).toBe('sess_1');
    a.close(); b.close(); storage.close();
  });

  it('an end event alone builds the span; a span with no end stays open', () => {
    const db = new Database(':memory:');
    const sink = new SqliteTelemetrySink(db);
    const env = { v: 1 as const, projectId: 'p', traceId: 'a'.repeat(32), runId: 'b'.repeat(16) };
    sink.observe({ ...env, ts: 10_000, type: 'tool.end', name: 'tool.call', spanId: 'c'.repeat(16), parentSpanId: 'b'.repeat(16), hop: 1, tool: 't', status: 'ok', argBytes: 1, resultBytes: 2, ms: 400 });
    sink.observe({ ...env, ts: 9_000, type: 'run.start', name: 'agent.run', spanId: 'b'.repeat(16) });
    const [root] = sink.trace('a'.repeat(32));
    expect(root).toMatchObject({ kind: 'run', status: 'open', endedAt: null });
    expect(root!.children[0]).toMatchObject({ kind: 'tool', status: 'ok', startedAt: 9_600, endedAt: 10_000 });
  });

  it('a failing store never reaches the run; failures are counted', async () => {
    const db = new Database(':memory:');
    const sink = new SqliteTelemetrySink(db);
    db.close(); // every write now throws
    const res = await runLoop('s', 'u', { provider: new MockProvider([{ kind: 'assistant', content: 'still fine' }]), tools: [], telemetry: createTelemetry({ projectId: 'p', observers: [sink.observe] }) });
    expect(res.answer).toBe('still fine');
    expect(sink.stats()).toEqual({ written: 0, failed: 4 });
  });

  it('memorySink collects and clears', () => {
    const m = memorySink();
    m.observe({ v: 1, ts: 1, projectId: 'p', traceId: 'a'.repeat(32), runId: 'b'.repeat(16), spanId: 'b'.repeat(16), type: 'run.start', name: 'x' });
    expect(m.events).toHaveLength(1);
    m.clear();
    expect(m.events).toHaveLength(0);
  });
});

async function receiver(): Promise<{ url: string; bodies: unknown[]; server: Server }> {
  const bodies: unknown[] = [];
  const server = createServer((req, res) => {
    let raw = '';
    req.on('data', (c: Buffer) => { raw += c.toString('utf8'); });
    req.on('end', () => {
      if (req.url !== '/v1/traces' || req.method !== 'POST' || req.headers['content-type'] !== 'application/json') { res.statusCode = 404; res.end(); return; }
      bodies.push(JSON.parse(raw));
      res.statusCode = 200; res.setHeader('content-type', 'application/json'); res.end('{}');
    });
  });
  await new Promise<void>((r) => server.listen(0, '127.0.0.1', () => r()));
  return { url: `http://127.0.0.1:${(server.address() as { port: number }).port}`, bodies, server };
}

describe('OTLP/HTTP JSON exporter (done-when 9)', () => {
  it('a run arrives as OTLP spans with GenAI + butler attributes and no content', async () => {
    const rcv = await receiver();
    try {
      const exp = otlpHttpExporter({ endpoint: rcv.url, flushMs: 60_000, scopeVersion: 'test' });
      await runLoop('s', USER, { provider: new MockProvider(script()), tools: [echo], telemetry: createTelemetry({ projectId: 'demo', observers: [exp.observe], prices: PRICES }), trace: { sessionId: 'sess_o' } });
      await exp.close();
      expect(exp.stats()).toMatchObject({ queued: 0, sent: 4, failed: 0, dropped: 0 });
      const body = rcv.bodies[0] as { resourceSpans: Array<{ resource: { attributes: Array<{ key: string; value: { stringValue?: string } }> }; scopeSpans: Array<{ scope: { name: string }; spans: Array<{ name: string; traceId: string; spanId: string; parentSpanId?: string; startTimeUnixNano: string; endTimeUnixNano: string; status: { code: number }; attributes: Array<{ key: string; value: Record<string, unknown> }> }> }> }> };
      const rs = body.resourceSpans[0]!;
      expect(rs.resource.attributes.find((a) => a.key === OTEL.SERVICE_NAME)?.value.stringValue).toBe('demo');
      const spans = rs.scopeSpans[0]!.spans;
      expect(spans.map((s) => s.name)).toEqual(['chat mock-model', 'execute_tool echo', 'chat mock-model', 'invoke_agent agent.run']);
      const run = spans[3]!;
      expect(run.parentSpanId).toBeUndefined();
      expect(spans.slice(0, 3).every((s) => s.parentSpanId === run.spanId && s.traceId === run.traceId)).toBe(true);
      expect(BigInt(spans[1]!.endTimeUnixNano) >= BigInt(spans[1]!.startTimeUnixNano)).toBe(true);
      const attrs = Object.fromEntries(spans[2]!.attributes.map((a) => [a.key, Object.values(a.value)[0]]));
      expect(attrs).toMatchObject({ [OTEL.GEN_AI_OPERATION_NAME]: 'chat', [OTEL.GEN_AI_RESPONSE_MODEL]: 'mock-model', [OTEL.GEN_AI_USAGE_INPUT_TOKENS]: '1000', [OTEL.GEN_AI_USAGE_OUTPUT_TOKENS]: '50', [OTEL.BUTLER_USAGE_CACHE_READ_TOKENS]: '800', [OTEL.BUTLER_COST_USD]: 0.00159, [OTEL.BUTLER_COST_PRICED]: true, [OTEL.SESSION_ID]: 'sess_o' });
      // every attribute key Butler sent is declared in the one names module
      const declared = new Set<string>(Object.values(OTEL));
      for (const s of spans) for (const a of s.attributes) expect(declared.has(a.key)).toBe(true);
      const blob = JSON.stringify(rcv.bodies);
      for (const s of [USER, ARG, RESULT, ANSWER]) expect(blob).not.toContain(s);
    } finally {
      rcv.server.close();
    }
  });

  it('collector down: the run is unaffected and the batch is counted as failed', async () => {
    const rcv = await receiver();
    const url = rcv.url;
    await new Promise<void>((r) => rcv.server.close(() => r()));
    const exp = otlpHttpExporter({ endpoint: url, flushMs: 60_000, timeoutMs: 1_000 });
    const res = await runLoop('s', 'u', { provider: new MockProvider([{ kind: 'assistant', content: 'ok' }]), tools: [], telemetry: createTelemetry({ projectId: 'p', observers: [exp.observe] }) });
    expect(res.answer).toBe('ok');
    await exp.close();
    expect(exp.stats()).toMatchObject({ sent: 0, failed: 2 });
  });

  it('a full queue drops the oldest span and counts it; batches flush at batchSize; closed ignores events', async () => {
    const posted: string[][] = [];
    const fetchImpl = (async (_u: unknown, init: { body: string }) => {
      const b = JSON.parse(init.body) as { resourceSpans: Array<{ scopeSpans: Array<{ spans: Array<{ spanId: string }> }> }> };
      posted.push(b.resourceSpans[0]!.scopeSpans[0]!.spans.map((x) => x.spanId.slice(-1)));
      return new Response('{}', { status: 200 });
    }) as unknown as typeof fetch;
    const exp = otlpHttpExporter({ endpoint: 'http://x', flushMs: 60_000, batchSize: 2, maxQueue: 2, fetchImpl });
    const env = { v: 1 as const, ts: 5, projectId: 'p', traceId: 'a'.repeat(32), runId: 'b'.repeat(16) };
    const ev = (i: number): ButlerEvent => ({ ...env, spanId: i.toString(16).padStart(16, '0'), type: 'tool.end', name: 'tool.call', hop: 1, tool: 't', status: 'ok', argBytes: 0, resultBytes: 0, ms: 1 });
    // three events in one tick: the flush they trigger runs later, so the third overflows maxQueue = 2
    exp.observe(ev(1)); exp.observe(ev(2)); exp.observe(ev(3));
    expect(exp.stats()).toMatchObject({ queued: 2, dropped: 1 });
    await exp.flush();
    expect(posted).toEqual([['2', '3']]);
    await exp.close();
    exp.observe(ev(4));
    expect(exp.stats()).toMatchObject({ queued: 0, sent: 2, dropped: 1 });
  });

  it('start events are not exported; denied/error spans carry an error status', () => {
    const env = { v: 1 as const, ts: 5, projectId: 'p', traceId: 'a'.repeat(32), runId: 'b'.repeat(16), spanId: 'c'.repeat(16) };
    expect(toOtlpSpan({ ...env, type: 'run.start', name: 'r' })).toBeNull();
    expect(toOtlpSpan({ ...env, type: 'tool.end', name: 'tool.call', hop: 1, tool: 't', status: 'denied', errorCode: 'HOOK_DENIED', argBytes: 0, resultBytes: 0, ms: 1 })?.status).toEqual({ code: 2, message: 'HOOK_DENIED' });
  });
});

describe('price import from a LiteLLM-format file', () => {
  const LITELLM = {
    'gpt-4o': { input_cost_per_token: 2.5e-6, output_cost_per_token: 1e-5, cache_read_input_token_cost: 1.25e-6 },
    'zai/glm-4.6': { input_cost_per_token: 6e-7, output_cost_per_token: 2.2e-6 },
    'anthropic/claude-x': { input_cost_per_token: 3e-6, output_cost_per_token: 1.5e-5, cache_read_input_token_cost: 3e-7, cache_creation_input_token_cost: 3.75e-6 },
    'Mixed-Case': { input_cost_per_token: 1e-6, output_cost_per_token: 1e-6 },
    'no-price': { max_tokens: 10 },
  };
  const REG: Registry = {
    version: 2, defaultCombo: 'auto',
    providers: [{ id: 'openai', kind: 'openai', baseUrl: 'https://x', apiKeyEnv: 'K' }, { id: 'zai', kind: 'openai', baseUrl: 'https://z', apiKeyEnv: 'K' }, { id: 'claude', kind: 'anthropic', baseUrl: 'https://a', apiKeyEnv: 'K' }],
    models: [
      { id: 'four', provider: 'openai', model: 'gpt-4o', priority: 1, enabled: true },
      { id: 'glm', provider: 'zai', model: 'glm-4.6', priority: 2, enabled: true },
      { id: 'cl', provider: 'claude', model: 'claude-x', priority: 3, enabled: true, pricing: { inputPerMTok: 9, outputPerMTok: 9 } },
      { id: 'mc', provider: 'openai', model: 'mixed-case', priority: 4, enabled: true },
      { id: 'np', provider: 'openai', model: 'no-price', priority: 5, enabled: true },
      { id: 'zz', provider: 'openai', model: 'nowhere', priority: 6, enabled: true },
    ],
    combos: [{ id: 'auto', members: ['four'], strategy: 'fallback' }],
  };

  it('matches exact, provider-id prefixed, kind prefixed and case-insensitive keys; per-token → per-million without float dust', () => {
    const imp = importLiteLLMPrices(LITELLM, REG);
    expect(imp.matched.map((m) => `${m.modelId}←${m.key}`)).toEqual(['four←gpt-4o', 'glm←zai/glm-4.6', 'cl←anthropic/claude-x', 'mc←Mixed-Case']);
    expect(imp.matched[0]!.pricing).toEqual({ inputPerMTok: 2.5, outputPerMTok: 10, cacheReadPerMTok: 1.25 });
    expect(imp.matched[2]!.pricing).toEqual({ inputPerMTok: 3, outputPerMTok: 15, cacheReadPerMTok: 0.3, cacheWritePerMTok: 3.75 });
    expect(imp.unmatched.map((u) => u.modelId)).toEqual(['np', 'zz']);
  });

  it('applyPrices keeps an existing price unless overwrite', () => {
    const imp = importLiteLLMPrices(LITELLM, REG);
    expect(applyPrices(REG, imp).models.find((m) => m.id === 'cl')!.pricing).toEqual({ inputPerMTok: 9, outputPerMTok: 9 });
    expect(applyPrices(REG, imp, true).models.find((m) => m.id === 'cl')!.pricing).toEqual({ inputPerMTok: 3, outputPerMTok: 15, cacheReadPerMTok: 0.3, cacheWritePerMTok: 3.75 });
    expect(applyPrices(REG, imp).models.find((m) => m.id === 'zz')!.pricing).toBeUndefined();
  });

  it('the bin script dry-runs by default and writes only with --write', { timeout: 30_000 }, async () => {
    tmp = mkdtempSync(join(tmpdir(), 'butler-prices-'));
    const regFile = join(tmp, 'models.json');
    const priceFile = join(tmp, 'prices.json');
    writeFileSync(regFile, JSON.stringify(REG));
    writeFileSync(priceFile, JSON.stringify(LITELLM));
    const root = join(dirname(fileURLToPath(import.meta.url)), '..');
    const run = (extra: string[]) => promisify(execFile)(process.execPath, ['--import', 'tsx', join(root, 'bin/butler-prices.ts'), '--from', priceFile, '--registry', regFile, ...extra], { cwd: root });
    const dry = await run([]);
    expect(dry.stdout).toContain('4 matched, 2 without a price');
    expect(dry.stdout).toContain('dry run');
    expect(JSON.parse(readFileSync(regFile, 'utf8')).models[0].pricing).toBeUndefined();
    await run(['--write']);
    const written = JSON.parse(readFileSync(regFile, 'utf8')) as Registry;
    expect(written.models[0]!.pricing).toEqual({ inputPerMTok: 2.5, outputPerMTok: 10, cacheReadPerMTok: 1.25 });
    expect(written.models.find((m) => m.id === 'cl')!.pricing).toEqual({ inputPerMTok: 9, outputPerMTok: 9 });
  });
});
