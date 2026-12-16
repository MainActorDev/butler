# Butler as a centralized, configurable AI platform / SDK

- Source prompt: "I want to build a centralized, reusable, configurable AI platform/SDK (perhaps similar to Amazon Bedrock) for managing AI model providers, agents, workflows, context engineering, harness and so on. So it can be used for any projects like chatbots, AI powered system, and so on. Check this reference too `~/Downloads/ai_engineering_summary.md`. This will be for Butler improvements project."
- Created: 2026-12-15T06:47:04Z
- Status: Direction selected (revision 8) — wave 0 plan: `plans/20261215T064704Z-butler-ai-platform-plan.md`

## Revision history
- Rev 1 (06:47Z): skeleton + code-verified baseline.
- Rev 2: research round folded in; recommended "library + liorouter as control plane".
- **Rev 3: user correction — Butler is a PRIVATE project, unrelated to work/company; liorouter is NOT a dependency (reference only).** Every company repo drops out of the consumer list; the control-plane role moves back into Butler as an optional server stage. Rev 2's option A is superseded; the report's section "liorouter is already the control plane" is superseded by D1.
- Rev 4: D2 — the user's "AI Company" platform is the driving consumer; lionidas-web licence finding.
- Rev 5: D3 — AI Company brainstorm deferred; next is planning Butler step 1.
- Rev 6: D4 — roadmap derived from a map of 16 project types that could use Butler (section "Vision").
- Rev 7: D5 wave order accepted; D6 Butler Console idea (web platform to register projects, manage cost, monitor).
- Rev 8: D7 own Butler Console; price source corrected (see Corrections).

## Decision log
| # | Decision | Provenance |
|---|---|---|
| D7 | Build our own Butler Console (monitoring first, right after wave 0); keep an OTel exporter so Langfuse stays an option. | User, 2026-12-15: "our own console" (recommended option) |
| D6 | Idea (not yet scoped): a reusable web platform built from Butler where projects are registered and their cost etc. is managed per project; also a monitoring platform. | User, 2026-12-15: "I'm thinking to create a (reusable) web platform too out of Butler. when we can 'register projects' and managing 'cost' and so on for every project that want to use Butler. It's some kind of monitoring platform too." |
| D5 | Wave order accepted: spine → controlled agents → configurable → unattended → reach → frontier. | User, 2026-12-15: "yes" (to question 5) |
| D4 | Derive Butler's roadmap from every kind of project that could use it (visionary), then plan step 1. | User, 2026-12-15: "yes. why don't we do this this way, you think of every kind of projects that can use Butler platform and think what would be need from Butler. be visionary" |
| D3 | No AI Company brainstorm yet — the idea is still rough and the user will add context later. Focus stays on Butler. (Replaces the AI Company part of open question 1; D2's "Butler stays generic, departments live in the app" still holds.) | User, 2026-12-15: "we do not need to brainstorm the 'AI Company' right away … I need to add more context. Why don't we focus on Butler?" |
| D2 | Butler's driving consumer is the user's own "AI Company" platform: a place to run their projects, with agents for Research, Product, Engineering, Marketing, etc. (rough idea). Per the standing rule, departments, roles and company vocabulary live in that app, not in Butler; Butler supplies the mechanisms (profiles, handoffs/workflows, scoped memory, budgets, policy, tracing/cost per agent). | User, 2026-12-15: "a platform for my own 'AI Company' where I do my projects there. with agents from Research, Product, Engineering, Marketing, you name it. (rough ideas)" |
| D1 | Butler is a private project, unrelated to the user's work/company. liorouter must not be a dependency; it may be used as a design reference. | User, 2026-12-15: "it's a private project. unrelated with my work or company. so I won't add liorouter as dependency (but we can use it as reference)." |

## Goal and context

**Direct statements (user):**
- Wants one reusable, configurable AI platform/SDK that manages model providers, agents, workflows, context engineering and the harness.
- Must serve many kinds of projects (chatbots, AI-powered systems, "and so on").
- Bedrock is named as a *possible* shape ("perhaps similar to").
- It is a Butler improvements project, not a new repo.
- The reference doc applies.

**From the reference doc (`ai_engineering_summary.md`, user-supplied):**
- Use Butler as the learning ground; don't start another project just to learn.
- Review rule for AI-generated architecture: simplest viable design first; name the concrete requirement behind each component; challenge failure modes, security, operational cost; compare against a simpler baseline and remove complexity with no measured benefit.
- Learning order: software design → agent architecture (harness: loops, tools, context, memory, state, checkpoints, permissions, sandboxing, recovery) → evals/reliability (tracing, latency, cost) → inference/serving (vLLM later).

**Interpretation (not confirmed):** "platform like Bedrock" can mean two different products:
1. **SDK/runtime** — a library each project imports (what Butler is today).
2. **Hosted platform** — a service with a control plane (catalog, keys, quotas, console), called over the network by many apps in any language (what Bedrock is).
These differ in cost by an order of magnitude; picking one is the first decision.

## Confirmed inputs and decisions

Verified this session against `MainActorDev/butler` main @ `14b5005` (0 commits behind origin/main):

- **Butler already is a reusable agent runtime** ("The reusable agent runtime. Your tools, your policy — his service."), v0.8.0, ~7.8k lines TS in `src/`, 58 test files, 150 commits since 2026-10-01.
- What exists today (code, `src/index.ts` exports):
  - Providers: registry v2 (providers + models, env-var-name secrets), OpenAI-compatible + Anthropic kinds, claude-cli executor, mock; fallback chains, priority, cooldown (`src/provider/router.ts`, patterns from Portkey/liorouter/9router).
  - Loop: bounded ReAct (hops/tokens/wall budget; loop owns the clock) (`src/loop.ts`).
  - Tools + policy: read < draft < act, typed named refusals (`src/tools.ts`).
  - Memory: sqlite + postgres drivers, contract test suite, provenance-mandatory notes with supersession.
  - Ingestion/retrieval: file/jira/github/repo connectors, sha256 docs, structural + tree-sitter symbol chunks, BM25, optional embeddings/hybrid, ES-compatible retriever (xerj sidecar).
  - Agents: `AgentProfile` (prompt, tool subset, policy, provider, budgets, memory scopes) (`src/profile/profile.ts`).
  - Workflows: sequential stages with gates, pause-on-question, checkpoint/resume (`src/workflow/run.ts`); fan-out supervisor with budget roll-up (`src/orchestrate/supervisor.ts`).
  - Durable chat core: pure orchestrator + event sink + effect worker; replayable event log (`src/orchestrate/*`).
  - Surfaces: conversation HTTP API, MCP (HTTP + stdio bin), ACP v1 (in-process + stdio).
  - Evals: retrieval / budget / authoring evals with a canary.
- What does NOT exist (grep over `src/`, 0 hits each): OpenTelemetry/tracing, guardrails/redaction, tenants, quotas/rate limits, prompt versioning, pricing/cost tables, sandboxing. "cost"/"compact" appear in 6/4 files (token accounting, compaction).
- **Consumers today: one product** — Lionidas (`lionidas/server` pins `16d1b03`; `lionidas-web/server` pins `14b5005`. *Corrected in revision 2: revision 1 said both pin `16d1b03`.*) Package is `private: true`, TS-only, Node ≥ 24.12.
- **Consumer census** (research notes `inhouse_baseline_census.md`; spot-checked this session). *Rev 3: per D1 the company projects below (liorouter, lioclaw, pentools, lionidas-web) are NOT Butler consumers; kept only as pattern references.* Repo owners (git remotes): `butler` = MainActorDev (personal), `lionidas` = MainActorDev/Lionidas (personal, dormant since 2026-10-27), `lionidas-web` = **Lionparcel**/lionidas (company org), `liorouter` = Lionparcel.
  - `lionidas-web` (active) pins Butler `14b5005` and imports from it in 21 places (notes: 25 distinct symbols — provider, loop, tool registry, postgres storage, conversation API; NOT workflows, profiles, durable core, retrieval, evals). Its model form already offers `liorouter` as a preset (`lionidas-web/shared/src/model.ts`).
  - Legacy `lionidas` pins `16d1b03`; last commit 2026-10-27.
  - Go projects with their own model plumbing: `liorouter` (gateway: consumer keys, quotas per user/role/org, pricing sync, analytics, audit, 14 provider kinds), `lioclaw` (Go + Claude Agent SDK daemon, own CLI failover, own pgvector retrieval, own redaction), `pentools` (calls DashScope `qwen-plus` directly via the OpenAI Go SDK, e.g. `internal/repository/openai/init.go` — bypasses liorouter).
  - Duplication across in-house repos: 4 direct model-call stacks, 3 fallback chains, 3 "agent CLI as a model" executors, 6 MCP servers, 3 retrieval stacks, 3 redaction layers. Languages: TS, Go, Python.
- **Rev 3 finding — a company repo depends on the private Butler:** `lionidas-web/server/package.json` (Lionparcel org) pins `github:MainActorDev/butler#14b5005`. Whether that dependency should stay is the user's call (not a Butler design question); Butler's first proving consumer should be a personal app (in-repo `demo/` or a new example), not lionidas-web.
- **lionidas-web dependency, verified 2026-12-15:** `MainActorDev/butler` is a PUBLIC repo with NO licence (`gh api`: `license: null`; no LICENSE file; no `license` field in package.json). No licence means default copyright: nobody, the company included, has written permission to use or modify it. lionidas-web pins a commit SHA, so Butler changes never reach it unless someone bumps the pin. Butler also carries Lionidas traces (`mcp__lionidas` in code; README calls the Lionidas repo the "plan of record"), which blurs the "unrelated to work" line.
- **Genericity leak found:** `src/provider/claude-cli.ts:96-97` hard-codes `mcp__lionidas` in the claude-cli tool allow-list — breaks the "Butler stays generic" rule. Separate small fix.
- Standing rules (user memory/profile): Butler stays GENERIC — no Lionidas coupling; Butler ships mechanisms/contracts, policies + vocabulary stay consumer-side. Build: research first, adopt proven. Plan → self-review → human gate; merges human-only.
- Prior work on the same topic: `brainstorm/20261014T084923Z-butler-model-routing.md` → plan `plans/20261014T084923Z-butler-model-routing-plan.md` (decisions: butler + Lionidas UI; Anthropic adapter in v1; default fallback + model combos) — shipped as registry v2. In-house gateway `liorouter` (Go) exists beside Butler.

## Exploration

Research report: `~/Research/reports/Butler AI platform direction.md` (notes in `~/Research/research_notes/Butler AI platform direction/`). Everything below is a **proposal** unless it sits in Confirmed inputs.

### What the research established (cited in the report)
- **The cloud platforms converged on one stack:** model gateway, agent runtime that hosts *code-first* agents, sessions + memory, tool gateway (MCP), sandbox, tracing (OTel-style), evals, policy/guardrails, identity, registry. Control plane (config, versions, keys) and data plane (invoke) are separate endpoints.
- **The "configure an agent in a console" product died:** Bedrock Agents closed to new customers 2026-07-30 (AWS points to AgentCore); Databricks deprecated its config-built agents. Code-first won — Butler's model.
- **Versioning pattern everywhere:** draft → immutable numbered versions → movable aliases (`production`, `staging`) that apps call.
- **Commodity now** (don't rebuild): provider adapters, typed tool loop, structured output, MCP client, basic approve/deny. **Still differentiating** (Butler's home ground): durable execution, policy/permissions, context + memory management, evals tied to traces. No surveyed framework has Butler's memory provenance + supersession.
- **Hypotheses H1–H3 hold.** H1: Butler already covers the SDK half. H2: no consumer needs a hosted multi-tenant Butler. H3: gateway, trace viewer, red-team tooling should be adopted.
- **Verified this session (liorouter, read-only):** liorouter stores a caller's `X-Session-Id` header in `inference_requests.session_id` (analytics only, `backend/internal/httpapi/clients.go:104-112`, insert at `inference.go:320`) and returns `X-Lio-Request-Id` on every response (`inference.go:326`). So Butler traces can join liorouter cost rows **with zero liorouter changes**: send the Butler session id, record the returned request id on the model-call span. (Resolves the report's unverified item 1.)

### Shape options (rev 3 — no liorouter)
| | A. SDK-first, optional self-hosted server on a trigger (recommended) | B. Server-first "personal Bedrock" now | C. SDK only, forever |
|---|---|---|---|
| What is new | hooks, tracing, usage + cost ledger, declarative config with versioned agents, tool-boundary policy — all in the library; a `butler serve` process later | all of A's library work, plus now: server, API keys, per-key budgets, agent registry API, console, ops | A's library work; never a server |
| Who it serves | any TS/Node project now; other languages once the server ships | any language, now | TS/Node projects only |
| Cost | weeks; server adds weeks later, built from the same library | months up front, server to run and secure before any second app needs it | weeks |
| Risk | non-TS projects wait for the trigger | complexity with no measured need (reference-doc rules 2 and 6) | locks out non-TS projects |

### Proposed layers (rev 3)
1. **Core SDK — exists:** providers + router, loop, tools/policy, memory, retrieval, profiles, workflows, durable core, MCP/ACP, evals.
2. **Platform services inside the SDK — the real gap, build now:**
   - Hook seam `before/after` model call and tool call at `runLoop` + provider call (redaction, policy, tracing plug in here).
   - Tracing: OTel exporter (GenAI span names in one module) + a local trace store so it works without any backend.
   - Usage + cost ledger: one row per model call (request id, session, agent version, model, tokens, cost); price table = pinned, vendored copy of LiteLLM's `model_prices_and_context_window.json` with a refresh script. *Rev 2 skipped this because liorouter had it; per D1 it is now Build.* Pattern reference: liorouter's `inference_requests` ledger + pricing sync.
   - Declarative config: one file (YAML/JSON, zod-validated) declaring providers, models, agents, workflows — the "configurable" part, so a project wires Butler without code. Agent versions: draft → immutable hash-stamped versions → aliases (`production`, `staging`); the version hash rides every trace and ledger row.
   - Tool-boundary policy: after untrusted content enters a session, act-class tools need a stricter rule (Rule of Two / CaMeL direction); idempotency keys on act-class tools.
3. **`butler serve` — optional, on a trigger:** one process from the same library exposing an OpenAI-compatible model endpoint, `POST /v1/agents/{alias}/runs`, and MCP; API keys with per-key budgets and rate limits. Pattern references: liorouter (keys, quotas per consumer, combos, session grouping via `X-Session-Id`, `X-Lio-Request-Id`), LiteLLM proxy (virtual keys, budgets). **Trigger:** the first non-TS project that needs Butler, or a second app that must share keys/budgets.
4. **Later, by the reference doc's learning order:** local inference (vLLM/llama.cpp) is just another OpenAI-compatible provider entry; a sandbox only when model-written code runs.

### What rev 3 changes vs rev 2
| Item | Rev 2 | Rev 3 |
|---|---|---|
| Price table / cost | skip (liorouter has it) | build: vendored LiteLLM price file + ledger |
| Keys, quotas, per-app budgets | liorouter | `butler serve` stage, on trigger |
| Retries + fallback | split with liorouter, Butler 0–1 retries | Butler owns all of it (already does) |
| Trace ↔ cost join | via liorouter headers | inside Butler's own ledger |
| First proving consumer | lionidas-web | in-repo `demo/` or a new personal example app |

### Proposed build / adopt / skip
- **Adopt (as libraries/tools, not services):** OTel JS SDK; a trace viewer you can self-host (Phoenix or Langfuse) — optional, since the local store works without one; promptfoo for red-teaming; MCP 2026-07-28 spec (Butler's MCP surface needs a migration plan).
- **Skip until a trigger:** tenancy, registry service, console UI, sandbox, identity vault, A2A, smart routing.
- **Stop extending unused layers** until an app needs them (workflows, durable core and retrieval have no live user outside the demo).
- **Hygiene (separate small PR):** remove hard-coded `mcp__lionidas` (`src/provider/claude-cli.ts:96-97`); fix `BUTLER_VERSION` (`0.3.0` vs package 0.8.0); fix README test counts.

### Implications of D2 (AI Company) — proposals
- The AI Company app is the consumer that justifies Butler's platform features (reference-doc rule 2), so its needs should rank Butler's backlog. It deserves its own brainstorm (separate file, separate repo).
- Research caution to carry into it: multi-agent helps for parallel research/reading and for a clean-context reviewer; parallel *writers* hurt (Anthropic multi-agent post; Cognition 2026: "writes stay single-threaded"). "One agent per department" should be a role/profile choice, not N agents talking freely.
- Butler pieces it will lean on: profiles (one per role), workflows with handoffs and human pause points, memory scopes per project/department, budgets + cost per agent and per project (the step-1 ledger), tracing.

## Vision: every kind of project that could use Butler (rev 6, proposal)

Method: list the project types, tag what each needs, count. A capability's count is its requirement (reference-doc rule 2): many projects need it → core; one project → a pack built on that project's trigger. **The tagging is my judgment, not measured data**; correct any row and the ranking recomputes.

### The 16 project types
| # | Project type | What it is |
|---|---|---|
| A1 | Chat assistant / support bot | Web or messaging chat that answers, looks things up, sometimes acts (refund, booking) |
| A2 | Embedded AI feature | A "summarize / classify / extract" button inside a normal app; one call, no loop |
| A3 | Knowledge Q&A (RAG) | Ask questions over your own docs, answers with citations |
| A4 | Research agent | Fans out searches, reads, writes a cited report |
| A5 | Coding / dev agent | Reads a repo, edits in a worktree, runs checks |
| A6 | Back-office automation | Email/ticket triage, invoice extraction, form filling, on triggers |
| A7 | Data / analytics agent | Text-to-SQL, charts, read-only data access |
| A8 | Content & marketing studio | Drafts posts/ads/images in a brand voice, approval before publish |
| A9 | Personal / ambient agent | Watches inbox/calendar, acts for you in the background |
| A10 | Ops / SRE agent | Triage alerts, read logs, run runbooks with approval |
| A11 | Voice agent | Phone or voice assistant, realtime speech |
| A12 | Browser / computer-use agent | Drives a browser or desktop via screenshots |
| A13 | QA / test-authoring agent | Writes and validates tests against a real app (Lionidas-like) |
| A14 | Multi-agent org ("AI Company") | Role agents (Research, Product, Eng, Marketing) working on projects with a human boss |
| A15 | Non-TS app (Swift, Go, Python, mobile) | Any app that can't import a TS library |
| A16 | Model lab | Compare models, run local inference, tune prompts on datasets |

### What they need from Butler (sorted by how many need it)
| Capability | Plane | Butler today | # of 16 | Projects that need it |
|---|---|---|---|---|
| Any provider + routing/fallback | Model | ✅ | 16 | all |
| Tracing (OTel) + transcript viewer | Quality | ❌ | 16 | all |
| Usage + cost ledger | Quality | ◐ tokens only | 16 | all |
| Evals as regression gates | Quality | ◐ 3 evals + canary | 12 | A1, A2, A3, A4, A5, A6, A7, A8, A11, A13, A14, A16 |
| Tool registry | Agent | ✅ | 10 | A1, A4, A5, A6, A7, A9, A10, A12, A13, A14 |
| Permission classes + refusals | Agent | ✅ | 9 | A5, A6, A7, A8, A9, A10, A12, A13, A14 |
| Per-call human approval (approve/deny/edit) | Agent | ◐ stage gates only | 9 | A1, A5, A6, A8, A9, A10, A12, A13, A14 |
| Hop/token/wall budgets | Agent | ✅ | 9 | A1, A4, A5, A6, A9, A10, A12, A13, A14 |
| Token streaming to UIs | Model | ✅ (onDelta; no AG-UI) | 8 | A1, A3, A4, A5, A9, A11, A14, A15 |
| Structured output (JSON schema) | Model | ❌ | 8 | A2, A4, A6, A7, A8, A13, A14, A16 |
| Context assembly + compaction | Agent | ◐ compaction trigger, caller summarises | 7 | A1, A4, A5, A9, A11, A13, A14 |
| Durable runs, replay | Run | ✅ chat core; ◐ workflows | 7 | A4, A5, A6, A9, A10, A13, A14 |
| Connectors + ingestion + retrieval | Knowledge | ✅ | 7 | A1, A3, A4, A5, A10, A13, A14 |
| Redaction of secrets/PII | Safety | ❌ | 7 | A1, A3, A6, A7, A9, A10, A11 |
| Declarative config (providers, agents, workflows) | Control | ◐ registry file for models | 7 | A1, A2, A3, A6, A8, A14, A15 |
| Images/audio in | Model | ◐ images only | 6 | A1, A3, A6, A8, A12, A13 |
| Scoped long-term memory | Agent | ✅ provenance; ◐ no consolidation | 6 | A1, A5, A9, A11, A13, A14 |
| Suspend on human/timer, resume | Run | ◐ pause-on-question | 6 | A5, A6, A8, A9, A10, A14 |
| Background runs + worker queue | Run | ❌ | 6 | A4, A6, A9, A10, A13, A14 |
| Idempotency keys on act tools | Run | ❌ | 6 | A6, A8, A9, A10, A12, A14 |
| Untrusted-content tracking (Rule of Two) | Safety | ❌ | 6 | A1, A4, A5, A9, A10, A12 |
| Credential broker (per-user OAuth, never in context) | Safety | ❌ | 6 | A6, A8, A9, A10, A12, A14 |
| Versioned agents/prompts + aliases | Control | ❌ | 6 | A1, A2, A3, A6, A8, A14 |
| Prompt-cache-stable context + response cache | Model | ❌ | 5 | A1, A2, A3, A5, A14 |
| Validators as ground truth | Agent | ✅ | 5 | A5, A6, A7, A8, A13 |
| Triggers: schedule / webhook / event | Run | ❌ | 5 | A6, A8, A9, A10, A14 |
| Guardrail hooks (input/output) | Safety | ❌ | 5 | A1, A3, A8, A9, A11 |
| Audit log of actions | Safety | ◐ event log | 5 | A6, A9, A10, A12, A14 |
| Latency budgets / fast-path routing | Model | ◐ wall budget | 4 | A1, A2, A11, A15 |
| Sandboxed code/browser execution | Safety | ❌ | 4 | A5, A7, A12, A13 |
| Datasets from traces, model comparison runs | Quality | ❌ | 4 | A2, A3, A14, A16 |
| Server: HTTP agent runs for any language | Reach | ◐ conversation API, demo-only | 4 | A9, A11, A14, A15 |
| Channel adapters (Telegram/Slack/WhatsApp/email) | Reach | ❌ | 4 | A1, A9, A10, A14 |
| Image/audio generation | Model | ❌ | 3 | A8, A11, A14 |
| Local inference (vLLM/llama.cpp/Ollama) | Model | ◐ via OpenAI-compat | 3 | A2, A9, A16 |
| Sub-agents / fan-out | Agent | ✅ | 3 | A4, A14, A16 |
| Handoffs between agent roles | Agent | ◐ workflow stages | 3 | A1, A6, A14 |
| Escalate to a human operator | Agent | ❌ | 3 | A1, A6, A10 |
| Permission-aware retrieval | Knowledge | ❌ | 3 | A1, A3, A14 |
| Citations / provenance in answers | Knowledge | ◐ sha256 refs | 3 | A1, A3, A4 |
| Agent CLIs as executors (claude/codex) | Agent | ◐ claude-cli | 2 | A5, A14 |
| API keys + per-key budgets | Reach | ❌ | 2 | A14, A15 |
| Realtime speech-to-speech | Model | ❌ | 1 | A11 |

Reading the table:
- **Every project needs tracing and cost**, and Butler has neither. That is the strongest requirement on the list and confirms step 1.
- **The next tier is control:** evals (12), approvals per tool call (9), structured output (8), redaction (7), declarative config (7), context assembly (7).
- **Unattended work** (triggers, background runs, suspension, idempotency, credentials, untrusted-content tracking) is a 5–6 cluster driven by A6, A9, A10, A14: the "agents that act while you're away" family.
- **Reach** (server, channels, keys) is 2–4 each: real, but later.
- **Frontier** (realtime voice, image generation, sandbox, local inference) is 1–4 each: packs on a trigger.

### Architecture: a small kernel, everything else a pack
- **Kernel** (always loaded): typed event stream + hooks, loop, budgets, tool registry + policy, provider contract, storage contract. Everything that happens is an event: `run.start`, `model.call`, `tool.call`, `approval.request`, `memory.write`, `run.end`.
- **Hooks come in two kinds:** *observers* read events (tracing, cost ledger, audit, UI streaming); *interceptors* may change or stop an action (redaction, guardrails, policy, approvals). Every later capability is a hook or a pack, not a new path through the loop.
- **Packs** (opt-in, may become separate packages later, trigger: a consumer wants the kernel without the heavy deps): models (router, adapters, prices), knowledge (connectors, retrieval), memory, workflows + triggers, safety (redaction, taint, credentials, sandbox adapters), quality (traces, evals, datasets), serve (HTTP, MCP, AG-UI, keys), channels, console.
- **Principles carried forward:** nothing ambient (memory scopes, tools, credentials are declared); validators and evals gate autonomy; provenance on everything; config is versioned data; Butler ships mechanisms, the app owns vocabulary and policy.

### Roadmap waves (proposal, ordered by the counts)
| Wave | Theme | Contents | Unlocks |
|---|---|---|---|
| 0 | **Spine** (step 1) | Event + hook contract (observers, interceptors), local trace store, usage + cost ledger with vendored LiteLLM prices | all 16; every later wave plugs into it |
| 1 | Controlled agents | Structured output; per-call approvals (approve / deny / edit, persisted, resumable); redaction + guardrail hooks; context assembler (cache-stable prefix, built-in compaction summary); evals from traces (datasets, calibrated judges, regression gates) | A1–A8, A13 |
| 2 | Configurable | Declarative config file (providers, agents, workflows); versioned agents/prompts with aliases, version stamped on every trace | anyone wiring Butler without code; A14 |
| 3 | Unattended | Triggers (schedule, webhook), background worker queue with leases, suspend on timer/human, idempotency keys, credential broker, untrusted-content tracking | A6, A9, A10, A14 |
| 4 | Reach | `butler serve` (OpenAI-compatible + agent runs + MCP 2026-07 + AG-UI stream), API keys + budgets, channel adapters, console (traces, versions, approvals inbox, evals) | A15, A9, A11, A14 |
| 5 | Frontier (by trigger) | Sandbox adapters (rent), realtime voice, image/audio generation, local inference pack, A2A, memory consolidation, eval-driven prompt optimisation | A11, A12, A16 |

### Butler Console (D6) — proposal
**Reading of the idea:** a self-hosted web app, reusable by anyone running Butler, where each app that uses Butler is a registered **project**. Per project it shows runs and traces, errors, models used, tokens and cost over time, and lets you set budgets and alerts. It is the "console" of a Bedrock-like platform: monitoring first, control later.

**How data reaches it (the decision that shapes everything):**
| Path | How | Fits |
|---|---|---|
| Push from the SDK | Each project imports Butler; an exporter observer sends its events (traces + usage rows) to the console's ingest endpoint with a per-project key | TS apps that embed Butler (the Langfuse / OTel model) |
| Through `butler serve` | Projects call Butler over HTTP; the server writes events straight into the console's store | non-TS apps, agents hosted centrally |
Both can coexist: the event shape is the same, only the transport differs. Push needs no server to run agents, so it can come first.

**Feature ladder:**
1. Projects + ingest keys; runs/traces list and transcript view; cost and tokens per project per day; errors. (Read-only monitoring.)
2. Budgets and alerts per project (soft: alert; hard: the SDK refuses calls once a budget is spent, read from the console).
3. Control: agent versions and aliases per project (wave 2), approvals inbox (wave 1), eval results (wave 1).
4. Reach: API keys for `butler serve` callers (wave 4).

**Build vs adopt (research notes `platform_services_llmops.md`):** Langfuse (MIT core, self-hosted) already has projects, traces, cost dashboards and prompt labels. What it does not have is Butler-specific control: budget enforcement inside the SDK, Butler agent versions, an approvals inbox, Butler config. Options: own console; Langfuse for monitoring + own console only for control features; Langfuse only for now.

**What it changes in wave 0 (step 1):**
- Every event carries `projectId` (set once in the consumer's config).
- The exporter is a seam: wave 0 ships the local trace store + cost ledger as observers; a remote exporter to the console is the same interface with a different sink.
- Event + usage rows are plain serialisable JSON with a schema version, so a separate process can ingest them.

**Where it sits in the waves:** console step 1 (read-only monitoring) can follow wave 0 directly, because wave 0 produces exactly the data it shows. Steps 2–4 ride waves 1–4.

### What the vision changes in step 1
- The hook seam is the kernel's spine, not a tracing add-on. Its decision type must leave room for later outcomes (`allow`, `deny`, `modify` now; `suspend` for approvals in wave 1) so wave 1 doesn't break the contract.
- Events carry the ids every later wave joins on: run id, session id, agent id + version slot (filled in wave 2), parent span.
- Trace store and cost ledger are the first two observers; redaction is the first interceptor candidate (needed by 7 project types) but ships in wave 1.

### Smallest useful next step (proposal)
Hook seam + local trace store + usage/cost ledger, proven on the in-repo `demo/`: one agent job produces one trace whose model-call spans each carry tokens, cost and the agent-version hash, readable from the ledger. This gives the measurements every later "build it?" decision needs (reference-doc rule 6).

### Still unverified (could resize step 1, not change direction)
- Whether the conversation API always runs through the event-sourced core (it passes an optional `sink`; `src/transport/conversation.ts:72,562`).
- Whether the Postgres driver covers the durable-core tables.
- Traffic numbers for Butler or liorouter.
- Whether lioclaw (Go + Claude Agent SDK daemon) wants to move onto Butler — the only census project running its own *agent*, so the likely trigger for option C.

## Corrections
- *Rev 8:* earlier revisions (and chat) said the price table would be "a pinned, vendored copy of LiteLLM's price file". Checked 2026-12-16: the file is 5.6 MB / 7,548 entries, its keys don't match Butler's model ids (registry `glm-4.6` vs LiteLLM `zai/glm-4.6`), and the repo's licence reports `NOASSERTION`. Wave 0 instead puts prices on each registry model (`pricing`), with a script that fills them from a LiteLLM-format file the user downloads. LiteLLM stays a reference, not a vendored file.

## Open questions

1. ~~Brainstorm the AI Company app first?~~ Answered by D3: no, focus on Butler.
0. ~~Plan Butler step 1 now?~~ Answered by D4: yes, after the vision map.
5. ~~Does the wave order hold?~~ Answered by D5: yes.
6. ~~Butler Console: own or Langfuse?~~ Answered by D7: own console. (Was: **Butler Console: build our own, or use Langfuse for monitoring and build only the Butler-specific control parts?** Recommended: own console, read-only monitoring first, right after wave 0 (it shows Butler's own events and later grows budgets, versions, approvals that Langfuse lacks); keep the OTel exporter so Langfuse stays an option.
2. When does `butler serve` come in? Recommended: when a non-TS project or a second app needs it. The AI Company is likely that second app if it runs as its own server; revisit in its brainstorm.
3. Config file format: YAML (recommended, zod-validated) or JSON.
4. Trace viewer: local store first (recommended), then Phoenix or Langfuse.
- User's call (not a Butler design question): lionidas-web's dependency on an unlicensed personal repo. Options: add a licence (e.g. MIT/Apache-2.0), have the company vendor its own copy, or remove the dependency; check the employment contract's IP clause.

## Next step

Wave 0 plan r2 written and self-reviewed (`plans/20261215T064704Z-butler-ai-platform-plan.md`, review `reviews/20261215T064704Z-butler-ai-platform-plan-review.md`): ready for implementation, awaiting the user's go. Earlier: hygiene PR done first at the user's request ("Do that first"): https://github.com/MainActorDev/butler/pull/26 — MIT licence, claude-cli MCP allowlist from consumer config, `BUTLER_VERSION` 0.8.0 + pin test, README/changelog; CI green; merged by the user's go-ahead ("you can merge") as `c535a2f`. Copyright holder "Bayu Kurniawan" (inferred from commit email) went in unchanged.
