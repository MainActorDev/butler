# Telemetry — events, hooks, cost (wave 0)

Every agent run can report what happened (the run, its model calls, its tool
calls), what each model call cost, and which project it belongs to. Hooks let
your app observe or intercept each model call and tool call. Nothing changes
for an app that doesn't turn it on.

Plan: `plans/20261215T064704Z-butler-ai-platform-plan.md`.

## Turn it on

```ts
import { createTelemetry, SqliteTelemetrySink, otlpHttpExporter, registerConversationApi } from '@mainactordev/butler';

const store = new SqliteTelemetrySink('./app.db');            // may be the same file as SqliteStorage
const otlp = otlpHttpExporter({ endpoint: 'http://localhost:4318' }); // optional: Langfuse, Phoenix, any OTLP collector

const telemetry = createTelemetry({
  projectId: 'my-chatbot',                                     // ^[a-z0-9][a-z0-9_-]{0,63}$ — checked here, at start
  observers: [store.observe, otlp.observe],
  prices: { 'gpt-4o-mini': { inputPerMTok: 0.15, outputPerMTok: 0.6 } }, // for providers used without the router
});

await registerConversationApi(app, { ...yourConversationDeps, telemetry }); // or runLoop(…, { telemetry, trace })
```

Where it is wired: `runLoop` (`telemetry`, `trace`), the conversation API
(`ConversationDeps.telemetry` — runs named `chat.turn`), the ACP effect worker
(`acp.turn`), fan-out (`SupervisorDeps.telemetry` — children join the parent
trace under the `agent.spawn` tool span), workflows (`WorkflowDeps.telemetry`
— one `workflow.run` span per call; the trace id comes from the workflow run
id, so a paused and resumed run stays in one trace).

## Events (schema v1)

Plain JSON. Envelope: `v, ts, projectId, traceId (32 hex), spanId (16 hex),
parentSpanId?, runId, sessionId?, agent?`. Types: `run.start/end`,
`model.start/end`, `tool.start/end`, `workflow.start/end`. Each `*.end` repeats
`name` and carries `ms`, so a span can be built from the end event alone.

**No content.** Events carry sizes (tool `argBytes`, `resultBytes`), error
codes and token counts — never message text, tool arguments or tool results.
Transcripts stay in `butler_messages`, linked by `sessionId`.

## Cost

- Providers now say what served a call: `ProviderResponse.served`
  (`model`, `kind`; the router adds `modelId`, `provider`, `attempts` and that
  member's `pricing`). On a fallback, the member that answered is the one
  priced.
- Usage: `cacheReadTokens` / `cacheWriteTokens` are parts of `promptTokens`.
  Events normalise to `{ input (uncached), cacheRead, cacheWrite, output }`.
- Prices are USD per million tokens: `ModelDef.pricing` in the registry, or
  `telemetry.prices[model]` for direct providers. Cache prices default to the
  input price.
- No price → `cost: { usd: null, priced: false }` — unknown, never 0.
- `bin/butler-prices.ts --from <litellm prices json> --registry models.json [--write] [--overwrite]`
  fills registry prices from a LiteLLM-format file you download. Butler ships
  no price data.

## Hooks

Observers read events; a throwing observer is counted
(`telemetry.stats().observerErrors`) and never breaks the run.

Interceptors decide, in registration order (`modify` feeds the next; the first
`deny` stops):

| Hook | `deny` | `modify` |
|---|---|---|
| `beforeModelCall` | `LoopError` `HOOK_DENIED`, cause `hook-denied` | changes what is SENT on this call; the transcript keeps the original |
| `afterModelCall` | `LoopError` `HOOK_DENIED` (the span keeps the spent tokens) | replaces the message before it enters the transcript (streamed deltas already went out) |
| `beforeToolCall` | the tool does not run; the model sees `error: refused by <hook>: <reason>` | new arguments |
| `afterToolCall` | the tool ran; the model sees `error: result withheld by <hook>: <reason>` | new result |

Fail closed: a throw, an unknown action (a future `suspend`) or a malformed
`modify` value is a deny. Every decision is noted on the span.

## The local store (`SqliteTelemetrySink`)

Tables `butler_spans` and `butler_usage` (idempotent migrations). Reads:

- `traces({ projectId, limit?, before? })` — newest root spans with the
  trace's model calls, tokens, cost (`null` when nothing was priced) and
  unpriced-call count.
- `trace(traceId)` — every span of a trace as a tree. A span whose end never
  arrived stays `open`.
- `usage({ projectId, from?, to?, groupBy: 'day' | 'model' | 'agent' })`.

## OTLP

`otlpHttpExporter` posts OTLP/HTTP JSON to `${endpoint}/v1/traces` with fetch
(no SDK). Attribute names live only in `src/telemetry/otel-names.ts`, because
the GenAI conventions are still "Development" stability; cost and cache
tokens ride under `butler.*`. Queue bounded (drop-oldest, counted); a down
collector is counted, never thrown. Verified against a local fake receiver,
not yet against Langfuse or Phoenix.

## Limits (wave 0)

- No content capture in traces (comes with redaction, wave 1).
- Streamed deltas are not intercepted.
- No Postgres telemetry sink yet.
- `agent.version` is reserved for wave 2 (versioned agents).
