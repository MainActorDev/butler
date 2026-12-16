/** Wave 0 S1 — providers say what served a call, what it used, and what it costs:
 *  `served` on every adapter, cache tokens as parts of promptTokens, router
 *  stamps the serving member + its pricing, pricing validation. */

import { describe, expect, it } from 'vitest';
import { ModelRouter, parseRegistry, AnthropicProvider, type Registry } from '../src/provider/router.ts';
import { OpenAICompatProvider } from '../src/provider/openai-compat.ts';
import { MockProvider } from '../src/provider/mock.ts';
import { ProviderError, type Provider, type ProviderMessage, type ProviderResponse, type ProviderTool } from '../src/provider/types.ts';

const MSG: ProviderMessage[] = [{ role: 'user', content: 'hi' }];

function sse(events: unknown[]): Response {
  const body = events.map((e) => `data: ${JSON.stringify(e)}\n\n`).join('');
  return new Response(body, { status: 200, headers: { 'content-type': 'text/event-stream' } });
}

describe('openai-compat usage + served', () => {
  it('reads cached_tokens as a part of promptTokens and names the served model', async () => {
    const fetchImpl = (async () => new Response(JSON.stringify({
      choices: [{ message: { role: 'assistant', content: 'ok' }, finish_reason: 'stop' }],
      usage: { prompt_tokens: 1000, completion_tokens: 50, prompt_tokens_details: { cached_tokens: 800 } },
    }), { status: 200 })) as unknown as typeof fetch;
    const p = new OpenAICompatProvider({ baseUrl: 'https://x.test', apiKey: 'k', model: 'gpt-x' }, { fetchImpl });
    const res = await p.complete(MSG, [], { remainingMs: 5_000 });
    expect(res.usage).toEqual({ promptTokens: 1000, completionTokens: 50, cacheReadTokens: 800 });
    expect(res.served).toEqual({ model: 'gpt-x', kind: 'openai', attempts: 1 });
  });

  it('streamed usage reads the same fields', async () => {
    const fetchImpl = (async () => sse([
      { choices: [{ delta: { content: 'hel' } }] },
      { choices: [{ delta: { content: 'lo' }, finish_reason: 'stop' }] },
      { choices: [], usage: { prompt_tokens: 40, completion_tokens: 2, prompt_tokens_details: { cached_tokens: 0 } } },
    ])) as unknown as typeof fetch;
    const p = new OpenAICompatProvider({ baseUrl: 'https://x.test', apiKey: 'k', model: 'gpt-x' }, { fetchImpl });
    const res = await p.complete(MSG, [], { remainingMs: 5_000, onDelta: () => {} });
    expect(res.usage).toEqual({ promptTokens: 40, completionTokens: 2 });
    expect(res.served?.model).toBe('gpt-x');
  });
});

describe('anthropic usage: promptTokens = input + cache read + cache write', () => {
  it('sums the cache parts into promptTokens and keeps them beside it', async () => {
    const fetchImpl = (async () => sse([
      { type: 'message_start', message: { usage: { input_tokens: 20, cache_read_input_tokens: 900, cache_creation_input_tokens: 100, output_tokens: 1 } } },
      { type: 'content_block_start', index: 0, content_block: { type: 'text', text: '' } },
      { type: 'content_block_delta', index: 0, delta: { type: 'text_delta', text: 'hi' } },
      { type: 'content_block_stop', index: 0 },
      { type: 'message_delta', delta: { stop_reason: 'end_turn' }, usage: { output_tokens: 30 } },
    ])) as unknown as typeof fetch;
    const p = new AnthropicProvider({ baseUrl: 'https://x.test', apiKey: 'k', model: 'claude-x' }, { fetchImpl });
    const res = await p.complete(MSG, [], { remainingMs: 5_000, onDelta: () => {} });
    expect(res.usage).toEqual({ promptTokens: 1020, completionTokens: 30, cacheReadTokens: 900, cacheWriteTokens: 100 });
    expect(res.served).toEqual({ model: 'claude-x', kind: 'anthropic' });
  });

  it('no usage events → usage null (unchanged)', async () => {
    const fetchImpl = (async () => sse([
      { type: 'content_block_start', index: 0, content_block: { type: 'text', text: '' } },
      { type: 'content_block_delta', index: 0, delta: { type: 'text_delta', text: 'hi' } },
    ])) as unknown as typeof fetch;
    const p = new AnthropicProvider({ baseUrl: 'https://x.test', apiKey: 'k', model: 'm' }, { fetchImpl });
    expect((await p.complete(MSG, [], { remainingMs: 5_000 })).usage).toBeNull();
  });
});

describe('mock provider names itself', () => {
  it('served.model = the mock model', async () => {
    const res = await new MockProvider([{ kind: 'assistant', content: 'x' }]).complete(MSG, [], { remainingMs: 1_000 });
    expect(res.served).toEqual({ model: 'mock-model', kind: 'mock' });
  });
});

const PRICE_A = { inputPerMTok: 1, outputPerMTok: 2 };
const PRICE_B = { inputPerMTok: 3, outputPerMTok: 15, cacheReadPerMTok: 0.3 };
const REG: Registry = {
  version: 2,
  defaultCombo: 'auto',
  providers: [{ id: 'mock-p', kind: 'mock', apiKeyEnv: 'K_A' }],
  models: [
    { id: 'a', provider: 'mock-p', model: 'model-a', priority: 1, enabled: true, pricing: PRICE_A },
    { id: 'b', provider: 'mock-p', model: 'model-b', priority: 2, enabled: true, pricing: PRICE_B },
    { id: 'c', provider: 'mock-p', model: 'model-c', priority: 3, enabled: true },
  ],
  combos: [{ id: 'auto', members: ['a', 'b'], strategy: 'fallback' }, { id: 'free', members: ['c'], strategy: 'fallback' }],
};

function answer(tag: string): Provider {
  return { model: tag, async complete(): Promise<ProviderResponse> { return { message: { role: 'assistant', content: tag }, finishReason: 'stop', usage: { promptTokens: 10, completionTokens: 5 }, served: { model: tag, kind: 'openai' } }; } };
}
function failing(): Provider {
  return { model: 'dead', async complete(_m: ProviderMessage[], _t: ProviderTool[]): Promise<ProviderResponse> { throw new ProviderError('down', 'PROVIDER_UNAVAILABLE', 503, true); } };
}
function routerWith(map: Record<string, Provider>): ModelRouter {
  const r = new ModelRouter({ env: {}, retry: { maxRetries: 0, initialDelayMs: 1, maxDelayMs: 1 } }, REG);
  const providers = (r as unknown as { providers: Map<string, Provider> }).providers;
  for (const [id, p] of Object.entries(map)) providers.set(id, p);
  return r;
}

describe('router stamps the serving member', () => {
  it('member 1 fails, member 2 answers → served names member 2 with member 2 pricing', async () => {
    const res = await routerWith({ a: failing(), b: answer('model-b') }).complete(MSG, [], { remainingMs: 5_000 });
    expect(res.message.content).toBe('model-b');
    expect(res.served).toEqual({ model: 'model-b', kind: 'mock', modelId: 'b', provider: 'mock-p', attempts: 1, pricing: PRICE_B });
  });

  it('first member answers → its own pricing', async () => {
    const res = await routerWith({ a: answer('model-a') }).complete(MSG, [], { remainingMs: 5_000 });
    expect(res.served?.modelId).toBe('a');
    expect(res.served?.pricing).toEqual(PRICE_A);
  });

  it('a member without pricing → served has no pricing', async () => {
    const res = await routerWith({ c: answer('model-c') }).route('free')(MSG, [], { remainingMs: 5_000 });
    expect(res.served?.modelId).toBe('c');
    expect(res.served && 'pricing' in res.served).toBe(false);
  });
});

describe('pricing validation', () => {
  const withPricing = (pricing: unknown): string => JSON.stringify({ ...REG, models: [{ id: 'a', provider: 'mock-p', model: 'm', priority: 1, enabled: true, pricing }], combos: [{ id: 'auto', members: ['a'], strategy: 'fallback' }] });
  it('accepts full and partial (cache prices optional)', () => {
    expect(parseRegistry(withPricing(PRICE_B)).models[0]!.pricing).toEqual(PRICE_B);
    expect(parseRegistry(withPricing({ inputPerMTok: 0, outputPerMTok: 0 })).models[0]!.pricing).toEqual({ inputPerMTok: 0, outputPerMTok: 0 });
  });
  it.each([
    ['negative', { inputPerMTok: -1, outputPerMTok: 1 }],
    ['missing output', { inputPerMTok: 1 }],
    ['string', { inputPerMTok: '1', outputPerMTok: 1 }],
    ['NaN cache', { inputPerMTok: 1, outputPerMTok: 1, cacheReadPerMTok: Number.NaN }],
    ['not an object', 3],
  ])('refuses %s', (_label, pricing) => {
    expect(() => parseRegistry(withPricing(pricing))).toThrow(/pricing needs/);
  });
});
