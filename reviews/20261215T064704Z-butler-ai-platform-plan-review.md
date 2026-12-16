# Review — Butler wave 0 plan (the spine)

- Plan: `plans/20261215T064704Z-butler-ai-platform-plan.md`
- Reviewer: agent self-review following `hms-review-detailed-plan` (standing rule: self-review after every plan). Not operator approval.
- Evidence read this pass: `src/loop.ts` (whole), `src/provider/types.ts`, `src/provider/router.ts:31-46,125-224,296-400`, `src/provider/claude-cli.ts:374-386`, `src/provider/openai-compat.ts` (usage lines), `src/provider/mock.ts:1-41`, `src/transport/conversation.ts:430-569,636-668`, `src/orchestrate/supervisor.ts:55-80`, `src/workflow/run.ts:84-185`, `src/orchestrate/effect-worker.ts:78-95`, `src/acp/stdio.ts:32`, `src/memory/sqlite.ts` (migration style), `demo/app.ts:62-197`; greps for `runLoop(`, `provider.response`, `LoopErrorCause`, exhaustive `never` checks.

## Pass 1 — plan r1 (Draft)

Verdict: **Needs revision** (2 High).

| ID | Sev | Where | Evidence | Consequence | Correction | Verify |
|---|---|---|---|---|---|---|
| F1 | High | Done-when 1, §7 Demo | `demo/app.ts:79-87` builds `OpenAICompatProvider` or `MockProvider` directly; no router, no registry | "demo registry gains pricing" can't be built; done-when 1 unprovable | Demo prices via `telemetry.prices` keyed by served model name; `MockProvider` reports `served.model = 'mock'` | demo test computes cost from `prices` |
| F2 | High | §5 Pricing lookup | `runLoop` receives only a `Provider` (`src/loop.ts:88-90`); router registry is not reachable from the loop | Router-priced cost had no data path | Router attaches `served.pricing` (snapshot of the serving member's `pricing`) | done-when 6 test prices from `served.pricing` of member 2 |
| F3 | Medium | §4 Anthropic change | `src/orchestrate/supervisor.ts:75` `hardTokenCap: true` | "advisory-meter only" was false: fan-out children on Anthropic hit their hard cap earlier when cache-heavy | Disclose in plan + CHANGELOG; test | test: cached Anthropic usage counts toward the child cap |
| F4 | Medium | Edge cases (projectId) | conversation turn path catches loop errors as turn failures (`conversation.ts:636-668`) | an invalid id would fail every turn instead of failing at start | `createTelemetry()` validates once at app start | test: factory throws; no run reaches the loop |
| F5 | Medium | §3 workflow propagation | workflows resume across calls (`src/workflow/run.ts:84-120`) | a resumed run would land in a new trace | `traceId` derived from workflow run id; each resume a new span in the same trace | test: run, pause, resume → same traceId |
| F6 | Low | §2 model-call deny | `LoopErrorCause` has no hook value (`src/loop.ts:26-32`) | `cause 'provider'` would read as a provider outage | add `'hook-denied'`; no exhaustive switches exist (grep: 0 `never` checks) | classification test |
| F7 | Low | §3 unknown tool | wording "no tool.start body changes" | ambiguous span shape | emit a start/end pair, end `status 'error'` | span-shape test |
| F8 | Low | §2 tool deny | after-call deny undefined | implementers guess | `afterToolCall` deny → result replaced by `error: result withheld by <hook>: <reason>` | hook test |
| F9 | Low | §6 OTLP exporter | exporter needs span name/start | an open-span map leaks when a run never ends | end events carry `name` + `ms`; exporter keeps no per-span state | exporter test with only end events |
| F10 | Low | §6 sqlite sink | crash leaves `ended_at` NULL | reads would mislabel | spans start `status 'open'`; reads report open | read-helper test |

Negative claims checked: `RouteEvent.provider.response` appears only as a type (`router.ts:131`, 1 hit); `runLoop(` callers = conversation (2 lines, one site), eval (2), workflow (1), effect-worker (1), supervisor (1).

## Pass 2 — plan r2 (diff r1→r2 only), fingerprint `51d5c69ba422`

New mechanisms audited: `served.pricing` (uses existing `ModelDef`, added in S1); deterministic workflow `traceId`; `createTelemetry`; `'hook-denied'` cause (grep: no exhaustive switch over `LoopErrorCause` in src/test/demo; one test asserts `'budget-hop'` only). Stale wording grep: "registry's `pricing`", "cause 'provider')", "advisory-meter only" — 0 hits.

Verdict: **Ready for implementation — awaiting operator go.** No questions for the operator.

## What a paper review can't certify
Runtime correctness of the hook ordering under concurrency, sqlite write latency under load, and OTLP compatibility with real backends (Langfuse/Phoenix are not exercised; a fake receiver is). These need the stage tests and, optionally, the operator's live drill.

## Code review — PR #27 (agent self-review before merge, on the user's "you can do your own review and merge")

Read: the full `src/` diff (loop, telemetry, provider, propagation sites), sinks, demo, tests.

| ID | Sev | Finding | Fix | Verified |
|---|---|---|---|---|
| C1 | Low | A model call cut by the loop's wall was spanned `PROVIDER_TIMEOUT` while the run ended `BUDGET_EXCEEDED` | span code reads the call's composed signal: aborted without a caller abort = `BUDGET_EXCEEDED` | new test; mutation red |
| C2 | Low | `beforeModelCall` received the live message objects: a hook editing them in place under `allow` could rewrite the transcript, breaking "modify changes what is sent only" | hooks get shallow copies (only when a `beforeModelCall` hook exists) | new test; mutation red |
| C3 | Low | `bin/butler-prices.ts` missing from `package.json` `bin` | added | — |
| C4 | Low | guide snippet was not valid TS (`{ /* … */, telemetry }`) | fixed | — |

Accepted as is (noted): observers share one event object, so an observer that mutates it affects later observers (documented contract: observers read); `traces()` uses per-row subqueries over the indexed `trace_id` (fine at its 500-row cap); usage days are UTC.

Verdict: no blockers; merge after CI.
