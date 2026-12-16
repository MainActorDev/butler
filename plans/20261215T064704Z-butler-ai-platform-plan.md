# Butler wave 0 — the spine: events, hooks, trace store, cost ledger

- Source brainstorm: `brainstorm/20261215T064704Z-butler-ai-platform.md` (revision 8)
- Created: 2026-12-16T03:56:49Z
- Status: **r3 — implemented** on branch `wt/wave0-spine` (operator "go", 2026-12-16); PR awaiting operator merge. r2 was the reviewed revision; r3 only records the build below.
- Review: `reviews/20261215T064704Z-butler-ai-platform-plan-review.md`
- Repo: `MainActorDev/butler`, base `main` @ `c535a2f`

## Decision log (from the brainstorm, user's words in the brainstorm's Decision log)

| # | Decision | Effect on this plan |
|---|---|---|
| D1 | Butler is private and generic; liorouter is a reference, never a dependency | No gateway dependency; cost is computed inside Butler |
| D4 | Roadmap derived from 16 project types | Every project type needs tracing + cost → wave 0 |
| D5 | Wave order: spine → controlled agents → configurable → unattended → reach → frontier | This plan is wave 0 only; its contracts must leave room for waves 1–4 |
| D6, D7 | Own Butler Console, monitoring first, right after wave 0; keep an OTel exporter so Langfuse stays an option | Events carry `projectId`; sinks sit behind one interface; an OTLP exporter ships now |

Standing rules: Butler ships mechanisms, consumers own vocabulary and policy; zero new runtime dependencies unless the operator OKs one; merges are the operator's.

## Objective

Every agent run in Butler produces a structured record of what happened (one run, its model calls, its tool calls), what each model call cost, and which project it belongs to, and gives consumers a hook point to observe or intercept each model and tool call. Nothing changes for a consumer that doesn't turn it on.

### Done when (all checked by tests unless marked)
1. **Demo proof.** A scripted demo turn (mock provider: one tool call, then an answer) with telemetry on produces in the sqlite store: 1 run span, 2 model-call spans, 1 tool-call span, correct parent links, `projectId = 'demo'`, and 2 usage rows whose `cost_usd` equals the hand-computed value from the demo's price table (`telemetry.prices`, keyed by the served model name).
2. **No content by default.** The user message text, the tool arguments and the tool result text appear in no telemetry row and no OTLP payload (a scan test over both).
3. **Off means off.** With no telemetry passed, `runLoop` results and callbacks are identical to today (the existing suite passes unchanged; a twin test compares a run with and without an observer).
4. **Observers can't break runs.** An observer that throws, and a sink whose writes fail, leave the run's answer and messages unchanged; the failure is counted.
5. **Interceptors decide.** Per hook point: `allow` passes; `deny` refuses (tool → an error observation; model call → `LoopError` code `HOOK_DENIED`); `modify` changes exactly the declared value; an unknown action or a throwing interceptor fails closed (deny) with a reason.
6. **Served model and cost.** In a router chain where member 1 fails and member 2 answers, the usage row names member 2 and is priced with member 2's `pricing`.
7. **Unpriced is not free.** A model without `pricing` gets `cost_usd = NULL`, `priced = 0` — never 0.
8. **Trees.** `fanOut` children's runs share the parent's trace and point at the parent run; workflow stage runs point at a workflow span.
9. **OTLP.** The exporter's payload is accepted by a local fake OTLP/HTTP receiver and uses the attribute names from the one names module; with the receiver down, runs are unaffected and the drop counter rises.
10. `pnpm check` green; the deliberate-break round (Validation) goes red for each listed mutation.

## Scope

**In:** event schema v1; hooks (observers + interceptors) at the model-call and tool-call seams of `runLoop`; telemetry pass-through in the five `runLoop` callers that run real work (conversation API, fan-out supervisor, workflow stages, effect worker; eval harness excluded); served-model + cache-token reporting from providers; per-model `pricing` in the registry; cost calculation; sinks: in-memory, sqlite, OTLP/HTTP JSON; read helpers on the sqlite sink (runs, one run's span tree, usage rollups); a price-import script; demo wiring; docs.

**Out (with the wave that owns it):**
| Item | Why not now | Owner |
|---|---|---|
| Redaction, guardrail interceptor implementations | wave 0 ships the contract only | wave 1 |
| `suspend` decision (approvals) | needs persisted suspension | wave 1 |
| Agent versions / config hashes | slot reserved (`agent.version`), filled later | wave 2 |
| Butler Console (web app, ingest endpoint, project registry) | consumes this plan's data | next plan (D7) |
| Postgres telemetry sink | no Postgres consumer of the private Butler today | trigger: first pg consumer |
| Message content capture in traces | transcripts already live in `butler_messages`, linked by `session.id`; content in traces needs redaction first | wave 1 (behind redaction) |
| Streaming-delta interception | deltas reach the UI before a response hook could act | wave 1 output-guardrail design |
| Vendoring LiteLLM's price file | 5.6 MB, 7,548 entries, ids don't match Butler's, repo licence `NOASSERTION` (checked 2026-12-16) | reference only |

## Verified facts this plan builds on (main @ `c535a2f`)

- `runLoop` makes model calls in exactly two places (`src/loop.ts:167` final-answer call, `:221` hop call) and runs tools in one (`:343`). It already emits `turn.*` events via `onEvent` and tool call/result via `onTool`.
- `runLoop` callers: `src/transport/conversation.ts:562-563`, `src/orchestrate/supervisor.ts:68`, `src/workflow/run.ts:173`, `src/orchestrate/effect-worker.ts:85`, `src/eval.ts:75,111`.
- `ProviderResponse.usage` is `{ promptTokens, completionTokens } | null` (`src/provider/types.ts`); the response does not say which model served it. `ModelRouter.runChain` (`src/provider/router.ts:349-395`) picks the serving member but returns the bare response; its `RouteEvent` type declares `provider.response` that `runChain` never emits.
- **Finding — cache tokens counted differently per adapter:** claude-cli sums `input + cache_read + cache_creation` into `promptTokens` (`src/provider/claude-cli.ts:379-381`); the Anthropic adapter takes `input_tokens` only (`src/provider/router.ts:484-487`), which excludes cached input; the OpenAI adapter reads `prompt_tokens` (includes cached) and ignores `prompt_tokens_details` (`src/provider/openai-compat.ts:111,144`).
- `ModelDef` has no price field (`src/provider/router.ts:31-45`). The conversation durable path labels a token sum as `meters.cost` (`src/transport/conversation.ts:555`) — tokens, not money.
- Sqlite driver: better-sqlite3, WAL, guarded idempotent `CREATE TABLE IF NOT EXISTS` migrations (`src/memory/sqlite.ts:10-135`).
- Demo: `demo/app.ts` builds `SqliteStorage` and mounts `registerConversationApi` (`:62`, `:179`).

## Architecture

### 1. Event schema v1 (`src/telemetry/events.ts`, planned)
Every event is plain JSON with a common envelope:

```ts
interface EventBase {
  v: 1;                       // schema version
  ts: number;                 // epoch ms
  projectId: string;          // ^[a-z0-9][a-z0-9_-]{0,63}$
  traceId: string;            // 32 hex; shared by a run and its child runs
  spanId: string;             // 16 hex
  parentSpanId?: string;
  runId: string;              // the run span's spanId
  sessionId?: string;         // conversation / workflow run id
  agent?: { id: string; version?: string };   // version: wave 2
}
type ButlerEvent =
  | EventBase & { type: 'run.start'; name: string }
  | EventBase & { type: 'run.end'; name: string; status: 'ok' | 'error' | 'aborted'; errorCode?: string; stopReason?: string; hops: number; ms: number }
  | EventBase & { type: 'model.start'; hop: number; requestedModel: string; finalAnswer?: true }
  | EventBase & { type: 'model.end'; name: string; hop: number; status: 'ok' | 'error' | 'denied'; errorCode?: string; served?: Served; usage?: Usage; cost?: Cost; ms: number; decisions?: DecisionNote[] }
  | EventBase & { type: 'tool.start'; hop: number; tool: string; invocationId?: string; argBytes: number }
  | EventBase & { type: 'tool.end'; name: string; hop: number; tool: string; invocationId?: string; status: 'ok' | 'error' | 'denied'; resultBytes: number; ms: number; decisions?: DecisionNote[] };
interface Served { modelId?: string; provider?: string; kind?: string; model: string; attempts?: number; pricing?: Pricing }
interface Pricing { inputPerMTok: number; outputPerMTok: number; cacheReadPerMTok?: number; cacheWritePerMTok?: number }
interface Usage { input: number; cacheRead: number; cacheWrite: number; output: number }  // input = uncached input
interface Cost { usd: number | null; priced: boolean }
interface DecisionNote { hook: string; action: 'allow' | 'deny' | 'modify'; reason?: string }
```
Sizes, never content: tool args and results are recorded as byte counts; errors as codes, never provider error text. Every `*.end` event repeats `name` and carries `ms`, so a consumer can build a whole span from the end event alone (start = `ts − ms`).

### 2. Hooks (`src/telemetry/hooks.ts`, planned)
```ts
// created once at app start: createTelemetry(opts) validates projectId and throws there, never per run
interface Telemetry {
  projectId: string;
  observers?: Observer[];          // (e: ButlerEvent) => void
  interceptors?: Interceptor[];
  prices?: PriceTable;             // extra prices for non-router providers
}
interface Interceptor {
  name: string;
  beforeModelCall?(c: HookCtx, v: { messages: ProviderMessage[]; tools: ProviderTool[] }): Decision<{ messages; tools }> | Promise<…>;
  afterModelCall?(c: HookCtx, v: { message: ProviderMessage }): Decision<{ message }> | Promise<…>;
  beforeToolCall?(c: HookCtx, v: { tool: string; args: Record<string, unknown> }): Decision<{ args }> | Promise<…>;
  afterToolCall?(c: HookCtx, v: { tool: string; args; result: string; isError: boolean }): Decision<{ result }> | Promise<…>;
}
type Decision<T> = { action: 'allow' } | { action: 'deny'; reason: string } | { action: 'modify'; value: T };
```
Rules:
- Interceptors run in registration order; `modify` feeds the next; the first `deny` stops the chain.
- Fail closed: an unknown `action` (e.g. a future `suspend`) or a throw is a `deny` with reason `unsupported decision: <x>` / `hook <name> threw: <msg>`.
- `beforeModelCall.modify` changes what is SENT on that call only; the transcript keeps the original (redaction of outbound content, wave 1).
- `afterModelCall.modify` replaces the message before it enters the transcript; streamed deltas already sent are not affected (documented limit).
- `beforeToolCall` deny → the tool does not run; observation `error: refused by <hook>: <reason>`, `isError: true` (same shape as a policy refusal). `afterToolCall` deny → the tool ran, its result is replaced by `error: result withheld by <hook>: <reason>`, `isError: true`.
- `beforeModelCall` / `afterModelCall` deny → `LoopError(code 'HOOK_DENIED', cause 'hook-denied')`; `LoopErrorCause` gains `'hook-denied'` so hosts don't read it as a provider outage or a budget stop (the conversation API then records the turn as failed, like any non-budget error).
- Observers are called synchronously and wrapped: a throw is swallowed and counted (`telemetry.stats().observerErrors`). Sinks do their own buffering.
- Hooks see `HookCtx = { projectId, traceId, runId, spanId, sessionId?, agent?, hop }`.

### 3. Trace context and propagation
- `LoopDeps.telemetry?: Telemetry` and `LoopDeps.trace?: { traceId?: string; parentSpanId?: string; runId?: string; sessionId?: string; agent?: {id; version?}; name?: string }`. No `telemetry` → no events, no hooks, today's code path.
- `runLoop` emits `run.start`/`run.end` around the whole run, `model.*` around both provider call sites, `tool.*` around `tool.execute` (the unknown-tool and invalid-JSON repair paths also emit a `tool.start`/`tool.end` pair, the end with `status: 'error'`).
- Callers pass context: conversation → `sessionId` = session id, `name: 'chat.turn'`; supervisor → children get the parent's `traceId`, `parentSpanId` = parent run id (new optional `SupervisorDeps.telemetry` + `trace`); workflow → `traceId` derived from the workflow run id (first 32 hex of sha256), so a run resumed after a crash or a pause stays in the same trace; one `workflow.run` span per `runWorkflow` call (each resume is a new span in that trace), stage runs parented to it, `sessionId` = workflow run id; effect worker → pass-through from its deps.

### 4. Served model and usage normalisation
- `ProviderResponse` gains optional `served?: Served`. Adapters set `{ model, kind }`; `ModelRouter.runChain` sets `{ modelId: def.id, provider: def.provider, kind, model: def.model, attempts, pricing: def.pricing }` on the returned response — the price travels with the answer, so the loop never needs the registry.
- `usage` gains optional `cacheReadTokens?` and `cacheWriteTokens?`, both **included in** `promptTokens`. Adapters: OpenAI reads `prompt_tokens_details.cached_tokens`; claude-cli maps its existing fields; **Anthropic adapter changes `promptTokens` to `input + cache_read + cache_creation`** (consistency with claude-cli). Effects: the advisory meter counts the real context size, and `fanOut` children — which run with a hard token cap (`src/orchestrate/supervisor.ts`, `hardTokenCap: true`) — now count cached input toward that cap, so a cache-heavy Anthropic child can stop earlier than today. Stated in the CHANGELOG; covered by a test.
- Telemetry `Usage.input = promptTokens − cacheRead − cacheWrite`.

### 5. Pricing (`src/telemetry/pricing.ts`, planned)
- `ModelDef.pricing?: { inputPerMTok: number; outputPerMTok: number; cacheReadPerMTok?: number; cacheWritePerMTok?: number }` (USD per million tokens), validated non-negative finite in `validateV2`.
- Lookup order: `served.pricing` (set by the router from the serving member); else `telemetry.prices[served.model]` (any provider, including direct ones and the mock); else unpriced.
- `cost = (input·in + cacheRead·(cacheRead ?? in) + cacheWrite·(cacheWrite ?? in) + output·out) / 1e6`, rounded to 1e-9.
- `bin/butler-prices.ts --from <litellm-format.json> --registry <models.json> [--write]`: matches each registry model by exact `model`, then `<kind-alias>/<model>`; prints matched/unmatched; writes only with `--write`. No price data is shipped in the repo.

### 6. Sinks (`src/telemetry/sinks/`, planned)
- `memorySink()` — array + read helpers (tests, demo tour).
- `SqliteTelemetrySink(path)` — own better-sqlite3 connection (may be the same file as `SqliteStorage`; WAL), idempotent migrations:
  - `butler_spans(span_id PK, trace_id, parent_span_id, run_id, project_id, session_id, agent_id, agent_version, kind CHECK(kind IN ('run','model','tool','workflow')), name, status, error_code, started_at, ended_at, attrs_json)` + indexes `(project_id, started_at)`, `(run_id)`, `(trace_id)`.
  - `butler_usage(span_id PK, project_id, run_id, session_id, agent_id, agent_version, provider, model_id, model, input_tokens, cache_read_tokens, cache_write_tokens, output_tokens, cost_usd NULL, priced INTEGER, created_at)` + index `(project_id, created_at)`.
  - Start events insert the span with `status = 'open'`; end events update it (status, ended_at, attrs). A span whose process died stays `open` and reads report it as such. Writes are synchronous and wrapped; failures counted.
  - Reads: `runs({ projectId, limit, before })`, `run(runId)` → span tree, `usage({ projectId, from, to, groupBy: 'day' | 'model' | 'agent' })` → `{ key, calls, input, cacheRead, cacheWrite, output, costUsd, unpricedCalls }[]`.
- `otlpHttpExporter({ endpoint, headers?, batchSize = 64, flushMs = 2000, maxQueue = 2048, timeoutMs = 5000 })` — keeps no per-span state; buffers only end events into OTLP/HTTP JSON `resourceSpans` and POSTs `${endpoint}/v1/traces` with `fetch`; drop-oldest when full, `stats()` counts sent/dropped/failed; `close()` flushes. Attribute names live only in `src/telemetry/otel-names.ts` (GenAI conventions are still "Development" stability): `gen_ai.operation.name` (`invoke_agent` / `chat` / `execute_tool`), `gen_ai.provider.name`, `gen_ai.request.model`, `gen_ai.response.model`, `gen_ai.usage.input_tokens`, `gen_ai.usage.output_tokens`, `gen_ai.tool.name`, `gen_ai.tool.call.id`, `gen_ai.agent.id`, `session.id`; Butler-only under `butler.*` (`butler.project.id`, `butler.cost.usd`, `butler.cost.priced`, `butler.usage.cache_read_tokens`, `butler.usage.cache_write_tokens`, `butler.hook.decisions`). Resource: `service.name = projectId`.

### 7. Demo wiring
`demo/app.ts`: `telemetry = createTelemetry({ projectId: 'demo', observers: [sqliteSink.observe], prices: { <served model name>: … } })` passed through `registerConversationApi` (new optional `ConversationDeps.telemetry`). The demo builds its provider directly (`demo/app.ts:79-87`, `OpenAICompatProvider` or `MockProvider`, no router), so its prices come from `telemetry.prices`; `MockProvider` reports `served.model = 'mock'`. The demo UI is not changed.

## Stages (one branch `wt/wave0-spine`, one PR, docs in their own commit)

| Stage | Deliverable | Files (planned) | Tests |
|---|---|---|---|
| S1 Providers report what served | `served` (incl. `pricing` from the router), cache tokens, Anthropic `promptTokens` fix, `ModelDef.pricing` + validation, `MockProvider` `served.model` | `src/provider/types.ts`, `openai-compat.ts`, `router.ts`, `claude-cli.ts`, `mock.ts` | adapter fixtures for cached tokens; router chain fallback → `served` = member 2; Anthropic total; pricing validation refusals |
| S2 Events + hooks in the loop | `src/telemetry/{events,hooks,ids,pricing}.ts`; `createTelemetry`; `runLoop` emits and intercepts; `HOOK_DENIED` code + `'hook-denied'` cause | `src/loop.ts`, `src/telemetry/*`, `src/index.ts` exports | done-when 3, 4, 5, 7; ordering; final-answer call span; unknown-tool and repair paths; abort → `run.end aborted` |
| S3 Propagation | conversation, supervisor, workflow (deterministic `traceId`), effect worker pass `telemetry` + `trace` | `src/transport/conversation.ts`, `src/orchestrate/supervisor.ts`, `src/workflow/run.ts`, `src/orchestrate/effect-worker.ts` | done-when 8; conversation turn sets `sessionId` |
| S4 Sinks + exporter + script | memory, sqlite (+ reads), OTLP exporter, `bin/butler-prices.ts` | `src/telemetry/sinks/*`, `src/telemetry/otel-names.ts`, `bin/butler-prices.ts` | done-when 2, 6, 9; migrations idempotent (open twice); read helpers; script dry-run vs `--write` |
| S5 Demo + docs | demo wiring + `telemetry.prices`; demo test (done-when 1); `docs/telemetry.md`, README section, CHANGELOG | `demo/app.ts`, demo registry, `docs/`, `README.md`, `CHANGELOG.md` | done-when 1 |

Order is dependency order: S2 needs S1's `served`/usage; S3 needs S2; S4's sqlite sink needs S2's events; S5 needs all.

## Edge and failure cases (each has a test in its stage)
- Provider throws → `model.end status 'error'` with the loop's error code, then `run.end status 'error'`.
- Caller abort mid-call → `model.end error ABORTED`, `run.end aborted`.
- Wall budget hit with final answer → the answer call gets its own model span with `finalAnswer: true`.
- Router: failure after the first streamed delta (no fallback) → error span; `served` absent.
- Unknown tool / invalid JSON repair → `tool.end status 'error'`, args counted as bytes.
- Concurrent `fanOut` children → spans interleave; each keeps its own `runId`, same `traceId`.
- Interceptor returns `modify` with no `value` → treated as unknown → deny.
- Observer slow: sinks write synchronously (sqlite) or enqueue (OTLP); the loop never awaits observers.
- `projectId` invalid → `createTelemetry` throws `TypeError` at app start; a run never sees an invalid id.
- Same sqlite file shared with `SqliteStorage` → both open in WAL; tested with one file.
- Re-opening the sink on an existing DB → migrations no-op.

## Validation

- Per stage: its tests; `pnpm check` (tsc + vitest) at the end.
- Deliberate-break round (each must turn a test red, then be restored):
  1. Drop the `try/catch` around observer calls → done-when 4 red.
  2. Treat unknown decision as `allow` → done-when 5 red.
  3. Price with the first chain member instead of `served` → done-when 6 red.
  4. Write `0` instead of `NULL` for unpriced → done-when 7 red.
  5. Record `args` text instead of byte count → done-when 2 red.
  6. Children get a fresh `traceId` → done-when 8 red.
- Optional operator drill (not run by the agent): one demo turn against a real model with `pricing` set; compare the usage row with the provider's own usage page.

## Rollout / handoff
- PR create-only; operator merges. lionidas-web is pinned to `14b5005` and is unaffected until someone re-pins.
- After merge: the Butler Console plan (D7) starts from `SqliteTelemetrySink` reads and adds a remote "console sink" with the same interface.
- Wave 1 starts from the interceptor contract (redaction, guardrails, `suspend`).

## Notes
- The Anthropic `promptTokens` change is the only behaviour change outside telemetry (see §4).
- `RouteEvent.provider.response` is declared (`src/provider/router.ts:131`) but never emitted; this plan does not touch it.

## Revision history
- r1 (2026-12-16T03:56Z): draft.
- r2: review pass 1 fixes F1–F10 (see review file); pass 2 on the diff found nothing new.
- r3: implementation record (no change to scope).

## Implementation record (r3)

Deviations from r2, each an engineering choice inside the accepted scope:
| r2 said | Built | Why |
|---|---|---|
| `butler_spans.kind CHECK(...)` | no CHECK | a later span kind (wave 1 approvals) would otherwise need a table rebuild |
| `MockProvider` reports `served.model = 'mock'` | `'mock-model'` | that is the mock's existing `model` name; one name everywhere |
| a `workflow.run` span (no event types listed) | `workflow.start` / `workflow.end` events, status `ok` / `error` / `paused` | the span needs events like every other span |
| reads `runs()` / `run(runId)` | `traces()` (root spans with trace totals) / `trace(traceId)` (tree) | a trace is the unit a reader opens; child runs live inside it |
| supervisor receives parent context | `LoopTool`/`ToolContext` gain `trace`; `fanOut(…, parentTrace)` | the spawn tool is where the parent span is known |

Found by the tests during the build: a root run recorded itself as its own parent (a default parameter
applied to an explicit `undefined`); fixed in `RunTrace.envelope` before commit.

Deliberate-break round (each turned a test red, then restored): observer try/catch removed; unknown decision
treated as allow; price from the first chain member; unpriced written as 0; tool args text on the start event;
children given a fresh trace; workflow trace not derived from the run id; before-model `modify` ignored;
Anthropic `promptTokens` back to input only — 9 of 9 red.

Unrelated flake seen once: `test/watch.test.ts` (filesystem watcher, untouched by this branch) failed in one
full-suite run under load and passed 3 of 3 alone and in later full runs.
