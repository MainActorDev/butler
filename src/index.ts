/** Butler — reusable agent runtime (plan 20261001T035356Z rev 3.1).
 *  v1 surface lands by stage; this barrel re-exports as modules arrive. */
export const BUTLER_VERSION = '0.8.0';

// Stage 1 — provider + loop
export * from './provider/index.ts';
export { runLoop, LoopError, DEFAULT_BUDGET } from './loop.ts';
export type { LoopBudget, LoopTool, LoopDeps, LoopResult, TurnEvent, FinalAnswer, LoopErrorCause, LoopErrorCode } from './loop.ts';

// Wave 0 — telemetry: events, hooks, cost (plan 20261215T064704Z)
export { createTelemetry, intercept, RunTrace, PROJECT_ID_RE } from './telemetry/hooks.ts';
export type { Telemetry, TelemetryOptions, TelemetryStats, Observer, Interceptor, HookCtx, Decision, TraceContext, ModelCallValue, ModelResultValue, ToolCallValue, ToolResultValue } from './telemetry/hooks.ts';
export { TELEMETRY_SCHEMA_VERSION } from './telemetry/events.ts';
export type { ButlerEvent, ButlerEventType, EventBase, EventUsage, Cost, ServedRef, DecisionNote, AgentRef, SpanStatus } from './telemetry/events.ts';
export { costOf, normalizeUsage, pricingFor } from './telemetry/pricing.ts';
export type { PriceTable } from './telemetry/pricing.ts';
export { newTraceId, newSpanId, traceIdFrom } from './telemetry/ids.ts';
export { memorySink, SqliteTelemetrySink } from './telemetry/sinks/sqlite.ts';
export type { SpanKind, SpanNode, TraceSummary, UsageRow, TokenTotals } from './telemetry/sinks/sqlite.ts';
export { otlpHttpExporter, toOtlpSpan, otlpBody } from './telemetry/sinks/otlp.ts';
export type { OtlpExporterOptions, OtlpExporterStats } from './telemetry/sinks/otlp.ts';
export { OTEL, OPERATION } from './telemetry/otel-names.ts';
export { importLiteLLMPrices, applyPrices, candidateKeys } from './telemetry/prices-import.ts';
export type { PriceImport, PriceMatch } from './telemetry/prices-import.ts';

// Stage 2 — tools + policy + memory
export { ToolRegistry, PolicyRefusal, READ_ONLY, DRAFT, ACT, permits } from './tools.ts';
export type { Permission, Policy, ToolDef, ToolContext } from './tools.ts';
export type { Storage, SessionRow, MessageRow, NoteRow, NoteKind, SourceRow, DocumentRow, ChunkRow, NewSession } from './memory/contract.ts';
export { SqliteStorage } from './memory/sqlite.ts';
export { StorageRetriever, bm25Rank } from './memory/retrieval.ts';
export type { Retriever, RetrievedChunk } from './memory/retrieval.ts';

// Stage 2b — ES-compatible retrieval (xerj sidecar; Stage-1 evidence: parity
// at ~400x lower latency, BM25-only by verdict)
export { EsCompatRetriever } from './retrieval/es-compat.ts';
export type { EsCompatOpts } from './retrieval/es-compat.ts';
export { xerjSidecar, chunkToEsDoc, noteToEsDoc } from './xerj-sidecar.ts';
export type { XerjSidecarOpts, XerjSidecarResult, EsCorpusDoc } from './xerj-sidecar.ts';

// Stage 3 — source ingestion + chunking
export { structuralChunks } from './chunk.ts';
export type { StructuralChunk } from './chunk.ts';
export { ingest, sha256Hex, estimateTokens, MAX_TEXT_BYTES, MAX_CHUNKS_PER_SOURCE } from './sources/connector.ts';
export type { SourceConnector, NormalizedDocument, IngestResult } from './sources/connector.ts';
export { fileConnector } from './sources/file.ts';
export { jiraConnector, githubConnector } from './sources/jira-github.ts';
export type { JiraSourceConfig, GithubSourceConfig } from './sources/jira-github.ts';
export { repoConnector, repoDocumentFor, symbolDocFor } from './sources/repo.ts';
export type { RepoSourceConfig } from './sources/repo.ts';

// Stage 4 — transports (conversation API + MCP; consumers mount these)
export { registerConversationApi } from './transport/conversation.ts';
export type { ConversationDeps, TurnOutcome, ImageInput } from './transport/conversation.ts';
export { mountMcp } from './transport/mcp.ts';
export type { McpMountOpts } from './transport/mcp.ts';

// Roadmap stage G → Stage-3 v2 — symbol chunks (tree-sitter WASM; repo
// sources opt in with a grammar map, regex fallback without)
export { extractSymbols, extractSymbolsTree, symbolsFor, symbolChunksFor, prepareGrammars, defaultSymbolGrammars, queryMatches } from './sources/tree-sitter.ts';
export type { SymbolInfo, SymbolChunk, SymbolGrammars, QueryCapture } from './sources/tree-sitter.ts';

// Stage 3 — watchRoots mechanism (freshness; policy lives with the consumer)
export { watchRoots } from './watch.ts';
export type { WatchHandle, WatchOptions } from './watch.ts';

// Roadmap stage F — postgres storage driver
export { PostgresStorage } from './memory/postgres.ts';

// Roadmap stage E — embeddings + hybrid retrieval
export { HashEmbedding, OpenAICompatEmbedding, TokenEmbedding, cosine } from './embeddings/index.ts';
export type { EmbeddingProvider } from './embeddings/index.ts';

// Roadmap stage D — orchestration L2
export { fanOut, spawnTool, childBudgets } from './orchestrate/supervisor.ts';
export type { ChildSpec, ChildReport, SupervisorDeps } from './orchestrate/supervisor.ts';

// Stage 5 — eval harness
export { evalRetrieval, evalBudget, evalAuthoring } from './eval.ts';
export type { EvalResult, EvalCase, RetrievalEvalInput, BudgetEvalInput, AuthoringEvalInput } from './eval.ts';

// ── P1 agent core: profiles, workflows, artifacts, claude-cli executor ──
export { ProfileError, resolveProfile, providerFromConfig, notesBlockFor, scopeMatches } from './profile/profile.ts';
export type { AgentProfile, ExecutorConfig, ExecutorKind, ResolvedProfile } from './profile/profile.ts';
export { runWorkflow, answerWorkflow, WorkflowError, SqliteWorkflowStorage , advanceWorkflow } from './workflow/run.ts';
export type { WorkflowDeps, RunOutcome } from './workflow/run.ts';
export type { WorkflowSpec, StageSpec, StageResult, QuestionPayload, WorkflowRunRow, WorkflowStageRow, WorkflowStorage, Validator } from './workflow/spec.ts';
export { isQuestionPayload } from './workflow/spec.ts';
export type { ArtifactRow } from './memory/contract.ts';
export { claudeCliProvider, ClaudeCliProvider } from './provider/claude-cli.ts';
export type { ClaudeCliEvent } from './provider/claude-cli.ts';

export { decide, fold, initialState, TURN_EVENT_SCHEMA_VERSION } from './orchestrate/turn-engine.ts';
export type { TurnCommand, TurnEvent as DurableTurnEvent, TurnEventKind as DurableTurnEventKind, OrchestratorState, QueueState, QueueEntry, QueueItemRef, QueueRemovalReason, QueuedBody, QueuedIdentity, NoticeLevel, UsageMeters } from './orchestrate/turn-engine.ts';
export { EventSink } from './orchestrate/event-sink.ts';
export { createSqliteExecutionAuthority, ExecutionAuthority, ExecutionAuthorityBusyError } from './orchestrate/execution-authority.ts';
export type { ExecutionAuthorityDeps, ExecutionAttempt, ExecutionRead, RecoveryResult, RequestLookup, EnqueueInput } from './orchestrate/execution-authority.ts';
export type { AppendListener, Effect, EventRow, OutboxRow } from './orchestrate/event-sink.ts';
export { EffectWorker } from './orchestrate/effect-worker.ts';
export type { EffectWorkerDeps } from './orchestrate/effect-worker.ts';
