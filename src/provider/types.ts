/** Provider errors — typed, distinguishable by the loop and callers. */
export class ProviderError extends Error {
  constructor(message: string, readonly code: 'PROVIDER_UNAVAILABLE' | 'PROVIDER_TIMEOUT' | 'PROVIDER_BAD_REQUEST' | 'MCP_PENDING' | 'ABORTED', readonly status?: number, readonly retryable = false) {
    super(message);
    this.name = 'ProviderError';
  }
}

/** A picture riding a USER message: base64 bytes + mime type (+ the file name, for placeholders and the UI).
 *  A model never answers with one; the message's text always stays in `content`. */
export interface ImagePart { type: 'image'; data: string; mimeType: string; name?: string }

/** One chat message in the provider-neutral shape (OpenAI-compatible roles). */
export interface ProviderMessage {
  role: 'system' | 'user' | 'assistant' | 'tool';
  content: string | null;
  /** pictures of a user message (user turns only) */
  parts?: ImagePart[];
  /** assistant tool_calls (as returned by the model) */
  tool_calls?: Array<{ id: string; type: 'function'; function: { name: string; arguments: string } }>;
  /** tool role: which call this answers */
  tool_call_id?: string;
  /** tool role: optional name for logging */
  name?: string;
}

/** The text of a message with a placeholder per picture — what a text-only provider or log should see. */
export function messageText(m: Pick<ProviderMessage, 'content' | 'parts'>): string {
  const text = m.content ?? '';
  if (!m.parts?.length) return text;
  return [text, ...m.parts.map((p) => `[image${p.name ? `: ${p.name}` : ''}]`)].filter((s) => s !== '').join('\n');
}

/** True when any message carries a picture. */
export function hasImages(messages: ProviderMessage[]): boolean {
  return messages.some((m) => (m.parts?.length ?? 0) > 0);
}

/** Keep only the newest `max` pictures across the messages; an older one becomes a placeholder in the text. */
export function capImages(messages: ProviderMessage[], max: number): ProviderMessage[] {
  let kept = 0;
  const out = [...messages];
  // newest message first, so the current turn's own pictures are never the ones evicted
  for (let i = out.length - 1; i >= 0; i--) {
    const m = out[i]!;
    if (!m.parts?.length) continue;
    const keep: ImagePart[] = [];
    const dropped: ImagePart[] = [];
    for (let j = m.parts.length - 1; j >= 0; j--) {
      const p = m.parts[j]!;
      if (kept < max) { kept++; keep.unshift(p); } else dropped.unshift(p);
    }
    if (!dropped.length) continue;
    const note = dropped.map((p) => `[image omitted: ${p.name ?? 'picture'}]`).join('\n');
    const { parts: _droppedParts, ...rest } = m; // rebuilt below: only the kept pictures survive
    void _droppedParts;
    out[i] = { ...rest, content: [m.content ?? '', note].filter((s) => s !== '').join('\n'), ...(keep.length ? { parts: keep } : {}) };
  }
  return out;
}

/** A tool definition as handed to the provider. */
export interface ProviderTool {
  type: 'function';
  function: { name: string; description?: string; parameters?: Record<string, unknown> };
}

/** Price of a model in USD per million tokens (wave 0). Cache prices default to the input price. */
export interface Pricing { inputPerMTok: number; outputPerMTok: number; cacheReadPerMTok?: number; cacheWritePerMTok?: number }

/** Which model actually produced a response. Adapters set `model` + `kind`; the router adds the registry
 *  member (`modelId`, `provider`), how many tries the member took, and that member's price. */
export interface Served { model: string; kind?: string; modelId?: string; provider?: string; attempts?: number; pricing?: Pricing }

/** Token usage of one model call. `cacheReadTokens` and `cacheWriteTokens` are PARTS of `promptTokens`
 *  (input served from / written to the provider's prompt cache), never added on top. */
export interface Usage { promptTokens: number; completionTokens: number; cacheReadTokens?: number; cacheWriteTokens?: number }

/** A completed model turn. */
export interface ProviderResponse {
  message: ProviderMessage;
  finishReason: string | null;
  usage: Usage | null;
  /** absent when the provider can't say (older custom providers) */
  served?: Served;
}

export interface ProviderConfig {
  baseUrl: string;
  apiKey: string;
  model: string;
  /** per-call timeout ms (default 120_000 — plan rev 3, review F5) */
  timeoutMs?: number;
  temperature?: number;
}

/** Retry policy knobs (bounded; the loop's wall budget caps the rest). */
export interface RetryPolicy {
  maxRetries: number;
  initialDelayMs: number;
  maxDelayMs: number;
}

export const DEFAULT_RETRY: RetryPolicy = { maxRetries: 3, initialDelayMs: 500, maxDelayMs: 8_000 };

/** Events emitted during a provider call — observability without a logger dep. */
export type ProviderEvent =
  | { type: 'provider.request'; attempt: number; model: string }
  | { type: 'provider.retry'; attempt: number; delayMs: number; reason: string }
  | { type: 'provider.response'; attempt: number; promptTokens: number; completionTokens: number };

/** The provider seam. MockProvider implements this for hermetic tests; the
 *  OpenAI-compatible adapter is the production implementation. */
export interface Provider {
  /** One chat-completions style call with tools. `remainingMs` bounds retries
   *  (retry budget = min(backoff, remaining wall budget) — plan Stage 1). */
  complete(
    messages: ProviderMessage[],
    tools: ProviderTool[],
    opts: { remainingMs: number; signal?: AbortSignal | undefined; onDelta?: ((delta: string) => void) | undefined; onTool?: ((e: { phase: 'call' | 'result'; name: string; invocationId?: string; arg?: string; result?: string; isError?: boolean }) => void) | undefined; sessionKey?: string | undefined },
  ): Promise<ProviderResponse>;
  readonly model: string;
}

export function isRetryableStatus(status: number): boolean {
  return status === 429 || status >= 500;
}

export function backoffDelay(attempt: number, policy: RetryPolicy): number {
  const exp = policy.initialDelayMs * 2 ** (attempt - 1);
  const jitter = Math.random() * 0.3 * exp;
  return Math.min(exp + jitter, policy.maxDelayMs);
}
