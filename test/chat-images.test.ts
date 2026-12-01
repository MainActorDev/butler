import { describe, expect, it } from 'vitest';
import Fastify from 'fastify';
import { chmodSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { OpenAICompatProvider } from '../src/provider/openai-compat.ts';
import { AnthropicProvider, ModelRouter, type Registry } from '../src/provider/router.ts';
import { claudeCliProvider } from '../src/provider/claude-cli.ts';
import { MockProvider } from '../src/provider/mock.ts';
import { capImages, hasImages, messageText, type ImagePart, type Provider, type ProviderMessage, type ProviderResponse } from '../src/provider/types.ts';
import { runLoop } from '../src/loop.ts';
import { SqliteStorage } from '../src/memory/sqlite.ts';
import { ToolRegistry } from '../src/tools.ts';
import { parseImageParts, publicMessage, registerConversationApi, rowContent, validateImages } from '../src/transport/conversation.ts';

/** Pictures in chat (chat-images): a user turn carries base64 pictures as `parts`
 *  beside its text; providers that read them send real bytes (OpenAI image_url
 *  data URLs, Anthropic base64 blocks), text-only providers see a placeholder,
 *  the row keeps them in parts_json, the session read summarizes them and a
 *  dedicated route serves the bytes. Zero network. */

const PNG = 'iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mNkYPhfDwAChwGA60e6kgAAAABJRU5ErkJggg=='; // 1x1 png
const pic = (name?: string): ImagePart => ({ type: 'image', data: PNG, mimeType: 'image/png', ...(name ? { name } : {}) });
const PNG_BYTES = Buffer.byteLength(PNG, 'base64');

function okFetch(captured: { body: Record<string, unknown> | null }): typeof fetch {
  return (async (_u: unknown, init?: RequestInit) => {
    captured!.body = JSON.parse(String(init?.body)) as Record<string, unknown>;
    return new Response(JSON.stringify({ choices: [{ message: { role: 'assistant', content: 'ok' }, finish_reason: 'stop' }], usage: { prompt_tokens: 1, completion_tokens: 1 } }), { status: 200, headers: { 'content-type': 'application/json' } });
  }) as unknown as typeof fetch;
}

function sseOk(): Response {
  const ev = [
    { type: 'message_start', message: { usage: { input_tokens: 1, output_tokens: 0 } } },
    { type: 'content_block_start', index: 0, content_block: { type: 'text' } },
    { type: 'content_block_delta', index: 0, delta: { type: 'text_delta', text: 'ok' } },
    { type: 'content_block_stop', index: 0 },
    { type: 'message_delta', delta: { stop_reason: 'end_turn' }, usage: { output_tokens: 1 } },
  ];
  return new Response(ev.map((e) => `data: ${JSON.stringify(e)}`).join('\n\n') + '\n\ndata: [DONE]\n\n', { status: 200, headers: { 'content-type': 'text/event-stream' } });
}

describe('message helpers', () => {
  it('messageText keeps text and adds one placeholder per picture; hasImages sees parts only', () => {
    expect(messageText({ content: 'lihat' , parts: [pic('a.png'), pic()] })).toBe('lihat\n[image: a.png]\n[image]');
    expect(messageText({ content: '', parts: [pic('a.png')] })).toBe('[image: a.png]');
    expect(messageText({ content: 'plain', parts: [] })).toBe('plain');
    expect(hasImages([{ role: 'user', content: 'x' }])).toBe(false);
    expect(hasImages([{ role: 'user', content: 'x', parts: [pic()] }])).toBe(true);
  });

  it('capImages keeps the newest pictures and turns older ones into text placeholders (never mutates input)', () => {
    const msgs: ProviderMessage[] = [
      { role: 'user', content: 'satu', parts: [pic('1.png'), pic('2.png')] },
      { role: 'assistant', content: 'ya' },
      { role: 'user', content: 'dua', parts: [pic('3.png'), pic('4.png')] },
      { role: 'user', content: 'tiga', parts: [pic('5.png')] },
    ];
    const out = capImages(msgs, 3);
    expect(out[0]?.parts).toBeUndefined(); // the oldest pictures evicted first
    expect(out[0]?.content).toBe('satu\n[image omitted: 1.png]\n[image omitted: 2.png]');
    expect(out[1]?.content).toBe('ya');
    expect(out[2]?.parts?.map((p) => p.name)).toEqual(['3.png', '4.png']); // the three newest survive: 5, 4, 3
    expect(out[2]?.content).toBe('dua');
    expect(out[3]?.parts).toHaveLength(1);
    expect(msgs[0]?.parts).toHaveLength(2); // input untouched
    expect(capImages(msgs, 10)).toEqual(msgs); // nothing dropped
    expect(hasImages(capImages(msgs, 0))).toBe(false);
  });

  it('validateImages applies the host policy and shape checks', () => {
    expect(validateImages([pic()], {})).toBeNull();
    expect(validateImages([pic('a.png'), pic('b.png')], { maxPerMessage: 1 })).toMatch(/at most 1/);
    expect(validateImages([{ ...pic(), mimeType: 'image/svg+xml' }], {})).toMatch(/unsupported type/);
    expect(validateImages([{ ...pic(), mimeType: 'image/svg+xml' }], { mimeTypes: ['image/svg+xml'] })).toBeNull();
    expect(validateImages([{ ...pic(), data: 'not base64!!' }], {})).toMatch(/not base64/);
    expect(validateImages([{ ...pic(), data: '' }], {})).toMatch(/empty/);
    expect(validateImages([pic()], { maxBytes: 10 })).toMatch(/exceeds 10 bytes/);
    expect(validateImages([{ ...pic(), mimeType: 7 } as unknown as ImagePart], {})).toMatch(/malformed/);
  });
});

describe('providers', () => {
  it('OpenAI-compatible: a user message with pictures becomes content parts (text, then image_url data URLs); text-only messages are unchanged', async () => {
    const captured: { body: Record<string, unknown> | null } = { body: null };
    const p = new OpenAICompatProvider({ baseUrl: 'https://gw.example/v1', apiKey: 'k', model: 'm-1' }, { fetchImpl: okFetch(captured) });
    await p.complete([
      { role: 'system', content: 'sys' },
      { role: 'user', content: 'apa ini?', parts: [pic('a.png'), pic()] },
      { role: 'user', content: 'plain' },
      { role: 'user', content: '', parts: [pic()] },
    ], [], { remainingMs: 5_000 });
    const msgs = (captured.body!['messages'] as Array<{ role: string; content: unknown }>);
    expect(msgs[0]?.content).toBe('sys');
    expect(msgs[1]?.content).toEqual([
      { type: 'text', text: 'apa ini?' },
      { type: 'image_url', image_url: { url: `data:image/png;base64,${PNG}` } },
      { type: 'image_url', image_url: { url: `data:image/png;base64,${PNG}` } },
    ]);
    expect(msgs[2]?.content).toBe('plain');
    expect(msgs[3]?.content).toEqual([{ type: 'image_url', image_url: { url: `data:image/png;base64,${PNG}` } }]); // no empty text part
    expect(JSON.stringify(captured.body)).not.toContain('name'); // the file name never rides to the model
  });

  it('Anthropic: a user message with pictures becomes text + base64 image blocks', async () => {
    const captured: { body: Record<string, unknown> | null } = { body: null };
    const fetchImpl = (async (_u: unknown, init?: RequestInit) => { captured.body = JSON.parse(String(init?.body)) as Record<string, unknown>; return sseOk(); }) as unknown as typeof fetch;
    const p = new AnthropicProvider({ baseUrl: 'https://x.test', apiKey: 'k', model: 'claude-x' }, { fetchImpl });
    await p.complete([{ role: 'user', content: 'apa ini?', parts: [pic('a.png')] }], [], { remainingMs: 5_000 });
    const msgs = captured.body!['messages'] as Array<{ role: string; content: unknown }>;
    expect(msgs[0]?.content).toEqual([
      { type: 'text', text: 'apa ini?' },
      { type: 'image', source: { type: 'base64', media_type: 'image/png', data: PNG } },
    ]);
  });

  it('claude-cli is text only: the prompt carries the placeholder, never the bytes', async () => {
    const dir = mkdtempSync(join(tmpdir(), 'butler-img-'));
    const bin = join(dir, 'claude');
    writeFileSync(bin, `#!/usr/bin/env node
const prompt = process.argv[process.argv.length - 1];
const evts = [
  { type: 'system', subtype: 'init', session_id: 's_img' },
  { type: 'result', subtype: 'success', result: prompt, session_id: 's_img' },
];
process.stdout.write(evts.map((e) => JSON.stringify(e)).join('\\n') + '\\n');
`);
    chmodSync(bin, 0o755);
    const p = claudeCliProvider({ kind: 'claude-cli', baseUrl: 'x', apiKey: 'k', model: 'cc', binPath: bin, cwd: dir });
    const r = await p.complete([{ role: 'user', content: 'apa ini?', parts: [pic('a.png')] }], [], { remainingMs: 10_000 });
    expect(r.message.content).toContain('apa ini?');
    expect(r.message.content).toContain('[image: a.png]');
    expect(r.message.content).not.toContain(PNG);
    rmSync(dir, { recursive: true, force: true });
  });
});

describe('router: image-aware chains', () => {
  const REG: Registry = {
    version: 2, defaultCombo: 'auto',
    providers: [{ id: 'mock-p', kind: 'mock', apiKeyEnv: 'K_A' }],
    models: [
      { id: 'a', provider: 'mock-p', model: 'model-a', priority: 1, enabled: true },
      { id: 'b', provider: 'mock-p', model: 'model-b', priority: 2, enabled: true, image: true },
    ],
    combos: [{ id: 'auto', members: ['a', 'b'], strategy: 'fallback' }],
  };
  function spy(tag: string, calls: string[]): Provider {
    return {
      model: tag,
      async complete(messages: ProviderMessage[]): Promise<ProviderResponse> {
        calls.push(`${tag}:${messages.map((m) => messageText(m)).join('|')}`);
        return { message: { role: 'assistant', content: `from ${tag}` }, finishReason: 'stop', usage: null };
      },
    } as Provider;
  }
  it('a call with pictures runs only on members flagged image; a text call keeps the full chain order', async () => {
    const r = new ModelRouter({ env: {} }, REG);
    const providers = (r as unknown as { providers: Map<string, Provider> }).providers;
    const calls: string[] = [];
    providers.set('a', spy('a', calls));
    providers.set('b', spy('b', calls));
    const withPic: ProviderMessage[] = [{ role: 'user', content: 'lihat', parts: [pic()] }];
    const out = await r.route()((withPic), [], { remainingMs: 5_000 });
    expect(out.message.content).toBe('from b');
    expect(calls).toEqual(['b:lihat\n[image]']);
    await r.route()([{ role: 'user', content: 'teks' }], [], { remainingMs: 5_000 });
    expect(calls[1]).toBe('a:teks');
  });
  it('when no member reads pictures the chain is unchanged (the host decides, not a silent skip)', async () => {
    const reg: Registry = { ...REG, models: REG.models.map((m) => ({ ...m, image: false })) };
    const r = new ModelRouter({ env: {} }, reg);
    const calls: string[] = [];
    (r as unknown as { providers: Map<string, Provider> }).providers.set('a', spy('a', calls));
    (r as unknown as { providers: Map<string, Provider> }).providers.set('b', spy('b', calls));
    await r.route()([{ role: 'user', content: 'lihat', parts: [pic()] }], [], { remainingMs: 5_000 });
    expect(calls).toEqual(['a:lihat\n[image]']);
  });
});

describe('loop', () => {
  it('deps.images rides the user message as parts; maxImagesPerTurn caps what the provider sees per call', async () => {
    const provider = new MockProvider([{ kind: 'assistant', content: 'siap' }]);
    const seen: ProviderMessage[][] = [];
    const complete = provider.complete.bind(provider);
    provider.complete = async (messages, tools, o) => { seen.push(messages.map((m) => ({ ...m }))); return complete(messages, tools, o); };
    const history: ProviderMessage[] = [
      { role: 'user', content: 'lama', parts: [pic('old1.png'), pic('old2.png')] },
      { role: 'assistant', content: 'ok' },
    ];
    const r = await runLoop('sys', 'baru', { provider, tools: [], history, images: [pic('new.png')], maxImagesPerTurn: 2 });
    expect(r.answer).toBe('siap');
    const userMsgs = seen[0]!.filter((m) => m.role === 'user');
    expect(userMsgs[0]?.parts?.map((p) => p.name)).toEqual(['old2.png']); // the oldest picture dropped to a placeholder
    expect(userMsgs[0]?.content).toContain('[image omitted: old1.png]');
    expect(userMsgs[1]?.parts?.map((p) => p.name)).toEqual(['new.png']); // the current turn's picture always survives
    // the loop's own transcript keeps what it was given (the cap applies to the provider call only)
    expect(r.messages.filter((m) => m.role === 'user').map((m) => m.parts?.length ?? 0)).toEqual([2, 1]);
  });
});

describe('storage + row helpers', () => {
  it('sqlite keeps parts_json on the row; publicMessage summarizes without bytes; rowContent restores parts', async () => {
    const s = new SqliteStorage(':memory:');
    const sid = (await s.createSession({ id: 'sess_img' })).id;
    await s.appendMessage({ session_id: sid, role: 'user', content: 'lihat', parts_json: JSON.stringify([pic('a.png')]), tool_calls_json: null, tool_results_json: null, tokens_in: 0, tokens_out: 0 });
    await s.appendMessage({ session_id: sid, role: 'user', content: 'teks', tool_calls_json: null, tool_results_json: null, tokens_in: 0, tokens_out: 0 });
    const rows = await s.sessionMessages(sid);
    expect(parseImageParts(rows[0]?.parts_json)).toEqual([pic('a.png')]);
    expect(rows[1]?.parts_json ?? null).toBeNull();
    const pub = publicMessage(rows[0]!);
    expect(pub.images).toEqual([{ mimeType: 'image/png', bytes: PNG_BYTES, name: 'a.png' }]);
    expect('parts_json' in pub).toBe(false);
    expect(JSON.stringify(pub)).not.toContain(PNG);
    expect(publicMessage(rows[1]!).images).toBeUndefined();
    expect(rowContent(rows[0]!)).toEqual({ content: 'lihat', parts: [pic('a.png')] });
    expect(rowContent(rows[1]!)).toEqual({ content: 'teks' });
    expect(parseImageParts('not json')).toEqual([]);
    expect(parseImageParts('[{"type":"image","data":5,"mimeType":"image/png"}]')).toEqual([]); // malformed part dropped
    s.close();
  });
});

describe('conversation API', () => {
  async function rig(extra: { images?: object; sink?: object } = {}) {
    const storage = new SqliteStorage(':memory:');
    const registry = new ToolRegistry();
    const seen: ProviderMessage[][] = [];
    const provider = new MockProvider([{ kind: 'assistant', content: 'jawab' }]);
    const complete = provider.complete.bind(provider);
    provider.complete = async (messages, tools, o) => { seen.push(messages.map((m) => ({ ...m }))); return complete(messages, tools, o); };
    const app = Fastify();
    await registerConversationApi(app, {
      storage, provider, registry, policy: { name: 'draft', allows: 'draft' }, systemPrompt: 'sys', emit: () => undefined,
      ...(extra.images ? { images: extra.images as never } : {}),
      ...(extra.sink ? { sink: extra.sink as never } : {}),
    });
    const sid = (await app.inject({ method: 'POST', url: '/api/agent/sessions', payload: {} })).json().session.id as string;
    return { app, storage, sid, seen };
  }

  it('a message with pictures: the model sees parts, the row keeps parts_json, the read summarizes, the route serves bytes', async () => {
    const h = await rig({ images: { maxPerMessage: 3, maxBytes: 1000, mimeTypes: ['image/png'] } });
    const r = await h.app.inject({ method: 'POST', url: `/api/agent/sessions/${h.sid}/messages`, payload: { content: 'apa ini?', images: [{ data: PNG, mimeType: 'image/png', name: 'a.png' }, { data: PNG, mimeType: 'image/png' }] } });
    expect(r.statusCode).toBe(200);
    const userMsg = h.seen[0]!.find((m) => m.role === 'user')!;
    expect(userMsg.content).toBe('apa ini?');
    expect(userMsg.parts?.map((p) => p.name)).toEqual(['a.png', undefined]);
    const rows = await h.storage.sessionMessages(h.sid);
    const user = rows.find((m) => m.role === 'user')!;
    expect(user.content).toBe('apa ini?');
    expect(parseImageParts(user.parts_json)).toHaveLength(2);
    // the session read never carries bytes
    const read = await h.app.inject({ method: 'GET', url: `/api/agent/sessions/${h.sid}` });
    const body = read.json() as { messages: Array<{ id: string; images?: unknown }> };
    const pub = body.messages.find((m) => m.id === user.id)!;
    expect(pub.images).toEqual([{ mimeType: 'image/png', bytes: PNG_BYTES, name: 'a.png' }, { mimeType: 'image/png', bytes: PNG_BYTES }]);
    expect(read.body).not.toContain(PNG);
    // bytes come from the dedicated route, with the mime type; index 2 does not exist
    const img = await h.app.inject({ method: 'GET', url: `/api/agent/sessions/${h.sid}/messages/${user.id}/images/1` });
    expect(img.statusCode).toBe(200);
    expect(img.headers['content-type']).toBe('image/png');
    expect(Buffer.from(img.rawPayload).toString('base64')).toBe(PNG);
    expect((await h.app.inject({ method: 'GET', url: `/api/agent/sessions/${h.sid}/messages/${user.id}/images/2` })).statusCode).toBe(404);
    expect((await h.app.inject({ method: 'GET', url: `/api/agent/sessions/other/messages/${user.id}/images/0` })).statusCode).toBe(404);
    expect((await h.app.inject({ method: 'GET', url: `/api/agent/sessions/${h.sid}/messages/nope/images/0` })).statusCode).toBe(404);
    // the NEXT turn's history carries the pictures back (and the previous answer as text)
    await h.app.inject({ method: 'POST', url: `/api/agent/sessions/${h.sid}/messages`, payload: { content: 'lanjut' } });
    const second = h.seen[1]!.filter((m) => m.role === 'user');
    expect(second.map((m) => m.parts?.length ?? 0)).toEqual([2, 0]);
  });

  it('a files-only message (no text) is accepted when pictures are present', async () => {
    const h = await rig({ images: {} });
    const r = await h.app.inject({ method: 'POST', url: `/api/agent/sessions/${h.sid}/messages`, payload: { content: '', images: [{ data: PNG, mimeType: 'image/png' }] } });
    expect(r.statusCode).toBe(200);
    expect((await h.storage.sessionMessages(h.sid)).find((m) => m.role === 'user')?.content).toBe('');
  });

  it('refuses pictures honestly: no policy, a steer, an authority/sink host, a bad type, too many, bad base64', async () => {
    const none = await rig();
    const r1 = await none.app.inject({ method: 'POST', url: `/api/agent/sessions/${none.sid}/messages`, payload: { content: 'x', images: [{ data: PNG, mimeType: 'image/png' }] } });
    expect(r1.statusCode).toBe(400);
    expect(r1.json().code).toBe('IMAGES_NOT_SUPPORTED');
    const h = await rig({ images: { maxPerMessage: 1 } });
    const r2 = await h.app.inject({ method: 'POST', url: `/api/agent/sessions/${h.sid}/messages`, payload: { content: 'x', images: [{ data: PNG, mimeType: 'image/png' }], mode: 'steer' } });
    expect(r2.json().code).toBe('IMAGES_NOT_SUPPORTED');
    const r3 = await h.app.inject({ method: 'POST', url: `/api/agent/sessions/${h.sid}/messages`, payload: { content: 'x', images: [{ data: PNG, mimeType: 'image/tiff' }] } });
    expect(r3.statusCode).toBe(400);
    expect(r3.json().code).toBe('IMAGE_REJECTED');
    expect(r3.json().error).toMatch(/unsupported type image\/tiff/);
    const r4 = await h.app.inject({ method: 'POST', url: `/api/agent/sessions/${h.sid}/messages`, payload: { content: 'x', images: [{ data: PNG, mimeType: 'image/png' }, { data: PNG, mimeType: 'image/png' }] } });
    expect(r4.json().code).toBe('IMAGE_REJECTED');
    expect(r4.json().error).toMatch(/at most 1/);
    const r5 = await h.app.inject({ method: 'POST', url: `/api/agent/sessions/${h.sid}/messages`, payload: { content: 'x', images: [{ data: '***', mimeType: 'image/png' }] } });
    expect(r5.json().error).toMatch(/not base64/);
    expect((await h.storage.sessionMessages(h.sid)).length).toBe(0); // nothing stored on refusal
    const sunk = await rig({ images: {}, sink: { handle: () => undefined } });
    const r6 = await sunk.app.inject({ method: 'POST', url: `/api/agent/sessions/${sunk.sid}/messages`, payload: { content: 'x', images: [{ data: PNG, mimeType: 'image/png' }] } });
    expect(r6.json().code).toBe('IMAGES_NOT_SUPPORTED');
  });

  it('a text-only message is stored and read exactly as before (no parts_json key in the read)', async () => {
    const h = await rig({ images: {} });
    await h.app.inject({ method: 'POST', url: `/api/agent/sessions/${h.sid}/messages`, payload: { content: 'halo' } });
    const read = (await h.app.inject({ method: 'GET', url: `/api/agent/sessions/${h.sid}` })).json() as { messages: Array<Record<string, unknown>> };
    expect(read.messages.map((m) => m.role)).toEqual(['user', 'assistant']);
    expect(read.messages.every((m) => !('parts_json' in m) && !('images' in m))).toBe(true);
    expect((await h.app.inject({ method: 'POST', url: `/api/agent/sessions/${h.sid}/messages`, payload: { content: '   ' } })).statusCode).toBe(400); // still "content required"
  });
});
