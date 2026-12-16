/** Wave 0 S5 — the demo proof (plan done-when 1): one scripted demo turn
 *  (tool call, then answer) lands in the demo's sqlite as one run with two
 *  model spans and one tool span, two usage rows priced from the demo's price
 *  table, project 'demo'. */

import { describe, expect, it, afterAll } from 'vitest';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import Database from 'better-sqlite3';
import { buildDemo, demoPrices, type DemoBuild } from '../demo/app.ts';

let demo: DemoBuild | undefined;
let tmp: string | undefined;
afterAll(async () => { await demo?.close(); if (tmp) rmSync(tmp, { recursive: true, force: true }); });

describe('demo telemetry (done-when 1)', () => {
  it('one turn → one run, model + tool + model spans, two priced usage rows in project demo', async () => {
    tmp = mkdtempSync(join(tmpdir(), 'butler-demo-tel-'));
    const saved = { url: process.env['BUTLER_PROVIDER_BASE_URL'], db: process.env['DEMO_DB'], otlp: process.env['BUTLER_OTLP_ENDPOINT'] };
    delete process.env['BUTLER_PROVIDER_BASE_URL'];
    delete process.env['BUTLER_OTLP_ENDPOINT'];
    process.env['DEMO_DB'] = join(tmp, 'demo.db');
    try {
      demo = await buildDemo({ scripted: [
        { kind: 'assistant', content: null, toolCalls: [{ id: 'c1', type: 'function', function: { name: 'docs.search', arguments: '{"query":"login"}' } }], usage: { promptTokens: 1200, completionTokens: 80 } },
        { kind: 'assistant', content: 'drafted', usage: { promptTokens: 2400, completionTokens: 300 } },
      ] });
    } finally {
      if (saved.url) process.env['BUTLER_PROVIDER_BASE_URL'] = saved.url;
      if (saved.otlp) process.env['BUTLER_OTLP_ENDPOINT'] = saved.otlp;
      if (saved.db) process.env['DEMO_DB'] = saved.db; else delete process.env['DEMO_DB'];
    }
    await demo.app.listen({ port: 0, host: '127.0.0.1' });
    const base = `http://127.0.0.1:${(demo.app.server.address() as { port: number }).port}`;
    const { session } = await (await fetch(`${base}/api/agent/sessions`, { method: 'POST', headers: { 'content-type': 'application/json' }, body: '{}' })).json() as { session: { id: string } };
    const turn = await (await fetch(`${base}/api/agent/sessions/${session.id}/messages`, { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ content: 'draft the login spec' }) })).json() as { turn: { ok: boolean } };
    expect(turn.turn.ok).toBe(true);

    const traces = demo.telemetry.traces({ projectId: 'demo' });
    expect(traces).toHaveLength(1);
    const t = traces[0]!;
    expect(t).toMatchObject({ kind: 'run', name: 'chat.turn', status: 'ok', sessionId: session.id, modelCalls: 2, unpricedCalls: 0 });
    // demo price for mock-model: 1 in / 2 out USD per M tokens
    // (1200*1 + 80*2) + (2400*1 + 300*2) = 1360 + 3000 = 4360 → 0.00436
    expect(t.costUsd).toBe(0.00436);
    const [root] = demo.telemetry.trace(t.traceId);
    expect(root!.children.map((c) => `${c.kind}:${c.name}:${c.status}`)).toEqual(['model:model.call:ok', 'tool:tool.call:ok', 'model:model.call:ok']);
    expect(root!.children.every((c) => c.parentSpanId === root!.spanId)).toBe(true);

    const db = new Database(join(tmp, 'demo.db'), { readonly: true });
    const rows = db.prepare('SELECT project_id, model, input_tokens, output_tokens, cost_usd, priced FROM butler_usage ORDER BY created_at').all();
    db.close();
    expect(rows).toEqual([
      { project_id: 'demo', model: 'mock-model', input_tokens: 1200, output_tokens: 80, cost_usd: 0.00136, priced: 1 },
      { project_id: 'demo', model: 'mock-model', input_tokens: 2400, output_tokens: 300, cost_usd: 0.003, priced: 1 },
    ]);
  });

  it('a live model is priced only when both price env vars are set', () => {
    expect(Object.keys(demoPrices({}))).toEqual(['mock-model']);
    expect(demoPrices({ BUTLER_PROVIDER_BASE_URL: 'https://x', BUTLER_MODEL: 'glm-4.6', BUTLER_PRICE_INPUT_PER_MTOK: '0.6' })['glm-4.6']).toBeUndefined();
    expect(demoPrices({ BUTLER_PROVIDER_BASE_URL: 'https://x', BUTLER_MODEL: 'glm-4.6', BUTLER_PRICE_INPUT_PER_MTOK: '0.6', BUTLER_PRICE_OUTPUT_PER_MTOK: '2.2' })['glm-4.6']).toEqual({ inputPerMTok: 0.6, outputPerMTok: 2.2 });
  });
});
