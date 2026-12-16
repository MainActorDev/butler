/** Conversation transport (plan Stage 4): a mountable Fastify plugin exposing
 *  sessions + messages, and emitting turn events on a consumer-provided sink
 *  (`butler.*` event types — D10/F9; no SSE anywhere). Sessions resume from
 *  rows alone (condition 4). */
import type { FastifyInstance } from 'fastify';
import type { Storage } from '../memory/contract.ts';
import { runLoop, LoopError, type FinalAnswer } from '../loop.ts';
import type { EventSink } from '../orchestrate/event-sink.ts';
import type { ExecutionAuthority, ExecutionAttempt } from '../orchestrate/execution-authority.ts';
import type { TurnCommand } from '../orchestrate/turn-engine.ts';
import type { TextBlockActivity } from '../provider/activity.ts';
import type { ImagePart, Provider, ProviderMessage, ProviderResponse, ProviderTool } from '../provider/index.ts';
import type { Policy, ToolRegistry } from '../tools.ts';
import type { TurnEvent } from '../loop.ts';
import { toolFromRegistry } from './loop-adapter.ts';
import { notesBlockFor } from '../profile/profile.ts';
import { cosine } from '../embeddings/index.ts';
import type { EmbeddingProvider } from '../embeddings/index.ts';
import type { Telemetry } from '../telemetry/hooks.ts';

/** A picture riding a user message: base64 bytes + mime type (+ the file name, for placeholders and the UI). */
export interface ImageInput { data: string; mimeType: string; name?: string }

/** Validate pictures against the host policy; returns the first refusal, or null when all pass. */
export function validateImages(images: ImageInput[], policy: { maxPerMessage?: number; maxBytes?: number; mimeTypes?: string[] }): string | null {
  if (!Array.isArray(images)) return 'images must be an array';
  const maxPerMessage = policy.maxPerMessage ?? 4;
  const maxBytes = policy.maxBytes ?? 5 * 1024 * 1024;
  const mimeTypes = policy.mimeTypes ?? ['image/png', 'image/jpeg', 'image/webp', 'image/gif'];
  if (images.length > maxPerMessage) return `at most ${maxPerMessage} pictures per message`;
  for (const [i, img] of images.entries()) {
    if (!img || typeof img !== 'object' || typeof img.data !== 'string' || typeof img.mimeType !== 'string') return `image ${i + 1} is malformed`;
    if (!mimeTypes.includes(img.mimeType)) return `image ${i + 1}: unsupported type ${img.mimeType}`;
    if (img.data.length === 0) return `image ${i + 1} is empty`;
    // base64 → bytes: 4 chars per 3 bytes; a rough bound is enough before decode
    if (Math.floor(img.data.length * 3 / 4) > maxBytes) return `image ${i + 1} exceeds ${maxBytes} bytes`;
    if (!/^[A-Za-z0-9+/]+={0,2}$/.test(img.data)) return `image ${i + 1} is not base64`;
  }
  return null;
}

/** The pictures stored on a row (parts_json), or [] for a text-only row. A corrupt value reads as none. */
export function parseImageParts(json: string | null | undefined): ImagePart[] {
  if (!json) return [];
  try {
    const v = JSON.parse(json) as unknown;
    if (!Array.isArray(v)) return [];
    return v.filter((p): p is ImagePart =>
      !!p && typeof p === 'object' && (p as { type?: unknown }).type === 'image'
      && typeof (p as { data?: unknown }).data === 'string' && typeof (p as { mimeType?: unknown }).mimeType === 'string')
      .map((p) => ({ type: 'image', data: p.data, mimeType: p.mimeType, ...(typeof p.name === 'string' ? { name: p.name } : {}) }));
  } catch { return []; }
}

/** A stored row back to a history message: its text, plus its pictures when it has any. */
export function rowContent(m: { content: string | null; parts_json?: string | null }): { content: string; parts?: ImagePart[] } {
  const parts = parseImageParts(m.parts_json);
  return { content: m.content ?? '', ...(parts.length ? { parts } : {}) };
}

/** What the GET endpoints say about a stored message: never the bytes — a summary the UI can offer to fetch. */
export function publicMessage<T extends { id: string; parts_json?: string | null }>(m: T): Omit<T, 'parts_json'> & { images?: Array<{ mimeType: string; bytes: number; name?: string }> } {
  const parts = parseImageParts(m.parts_json);
  const { parts_json: _omit, ...rest } = m;
  void _omit;
  return parts.length
    ? { ...rest, images: parts.map((p) => ({ mimeType: p.mimeType, bytes: Buffer.byteLength(p.data, 'base64'), ...(p.name !== undefined ? { name: p.name } : {}) })) }
    : rest;
}

export interface ConversationDeps {
  /** wave 0: each turn is a run in the telemetry (name 'chat.turn', session = the conversation session) */
  telemetry?: Telemetry;
  /** R3-S5: durable engine — when set, turns ride the event log (single-writer rule) */
  sink?: EventSink;
  /** R3-S5: provider context window for the usage meter (default 200k) */
  contextWindow?: number;
  /** commands-as-chat-turns (plan 20261013T144145Z): resolves the message's
   *  commands into a prompt overlay + optional tool narrowing. Butler stays
   *  command-agnostic — the HOST owns the registry. */
  commandOverlay?: (cmds: string[]) => { promptBlock: string; tools?: string[] } | null;
  storage: Storage;
  provider: Provider;
  registry: ToolRegistry;
  policy: Policy;
  systemPrompt: string;
  /** R2-F3: note embedder — enables ranked note injection (falls back to recency) */
  embedder?: EmbeddingProvider;
  budget?: { maxHops?: number; maxTokens?: number; wallMs?: number };
  /** opt-in: a turn whose work time runs out ends with one last tools-less answer (see FinalAnswer in the loop) */
  finalAnswer?: FinalAnswer;
  /** #7: opt-in — abort the active turn when the requesting client disconnects
   *  mid-flight (tab close, network drop). Off by default: proxied long-poll
   *  deployments where socket close is routine must not trip it. */
  abortOnDisconnect?: boolean;
  /** consumer's event sink (WS bus in the demo; anything callable) */
  emit(event: TurnEvent & { sessionId: string }): void;
  /** streaming seam: per-session delta handler factory */
  onDelta?: (sessionId: string) => (delta: string) => void;
  /** model routing (plan 20261014T084923Z, review PR2): when set, the transport
   *  asks the host which model/combo serves this request body and calls the
   *  ROUTER's route-aware complete instead of the plain provider seam. The
   *  host returns undefined for "default". Without this, a picker UI is a
   *  silent no-op. */
  resolveModel?: (body: { content?: string; commands?: string[]; model?: string }) => string | undefined;
  /** route-aware complete: produced by createModelRouter().route — invoked with
   *  the resolved model when resolveModel returns a value. */
  routeComplete?: (model: string | undefined) => (messages: ProviderMessage[], tools: ProviderTool[], opts: Parameters<Provider['complete']>[2]) => Promise<ProviderResponse>;
  /** v0.6.2 host turn-decoration (the /implement-identifiers auto flow): called
   *  immediately before the loop runs. A returned provider REPLACES the turn's
   *  provider (e.g. a CLI child spawned with cwd = a git worktree and edit-class
   *  tools); promptBlock appends after the command overlay. The host owns ALL
   *  semantics of when this fires — butler stays workflow-agnostic. */
  prepareTurn?: (sessionId: string, body: { content: string; commands?: string[] }) => { promptBlock?: string; provider?: Provider } | null | Promise<{ promptBlock?: string; provider?: Provider } | null>;
  /** v0.6.2: called after the turn settles (success OR failure) — the host's
   *  post-edit window (commit/push/PR/cleanup around an editor turn).
   *  chat-reliability: may return a Promise — the POST NEVER awaits it, but
   *  under an execution authority the tail is registered as a tracked worker
   *  so normal shutdown drains it before releasing ownership. */
  afterTurn?: (sessionId: string, outcome: { ok: boolean; turnId: string; answer: string }) => void | Promise<void>;
  /** image policy: pictures a user message may carry (base64 + mime type). Absent = pictures are refused. */
  images?: { maxPerMessage?: number; maxBytes?: number; mimeTypes?: string[] };
  /** newest pictures kept in one provider call across history + this turn (default 6); older become placeholders */
  maxImagesPerTurn?: number;
  /** chat-reliability F1/F2: durable execution authority. When set, message
   *  admission is cross-process atomic (control-DB election + one-transaction
   *  durable admission), Stop targets the owned attempt, and the session read
   *  reports the common execution snapshot. When unset, the legacy
   *  process-local reservation applies (single-instance deployments only). */
  execution?: ExecutionAuthority;
  /** detached turns: waits (ms) between finalization retries when the
   *  terminal write fails (default 1s, 5s, 30s). Tests shorten it. */
  finalizeRetryMs?: number[];
  /** Steering without an execution authority: the host's own list of messages
   *  for a running turn. Called at each tool boundary of the turn on
   *  `sessionId`; whatever it returns joins the turn as user messages (stored
   *  like any loop message). The host owns the list, its persistence and what
   *  happens to items still waiting when the turn ends. Ignored when
   *  `execution` is set (the authority's queue is the steering source). */
  takeSteering?: (sessionId: string) => Array<{ queueId: string; content: string }>;
}

export interface TurnOutcome {
  sessionId: string;
  ok: boolean;
  answer?: string;
  /** 'budget-wall-answered': the work time ran out and the answer is the final-answer call's (deps.finalAnswer) */
  stopReason?: 'budget-wall-answered';
  error?: string | undefined;
  code?: string | undefined;
  tokens: { in: number; out: number };
  hops: number;
}

/** active turns: session id → AbortController (review F1 — abort support) */
const activeTurns = new Map<string, AbortController>();

export async function registerConversationApi(app: FastifyInstance, deps: ConversationDeps): Promise<void> {
  const { storage, registry, policy } = deps;

  // ── consumer API completion (plan Stage B.0) ──

  // sessions list (Sessions browser)
  app.get('/api/agent/sessions', async (req) => {
    const q = req.query as { limit?: string };
    const limit = Math.min(Number.parseInt(q.limit ?? '50', 10) || 50, 200);
    return { sessions: await storage.listSessions(limit) };
  });

  // documents list (Documents browser)
  app.get('/api/agent/documents', async () => {
    const docs = await storage.listDocuments(200);
    return { documents: docs };
  });

  // notes list, provenance included (Notes browser)
  app.get('/api/agent/notes', async () => ({ notes: await storage.activeNotes() }));

  // abort the active turn (review F1): clean ABORTED outcome, partial transcript persisted
  app.post('/api/agent/sessions/:id/abort', async (req, reply) => {
    const { id } = req.params as { id: string };
    if (deps.execution) {
      const body = (req.body ?? {}) as { expectedTurnId?: string };
      const r = deps.execution.requestStop(id, body.expectedTurnId);
      if (r.status === 'no_active') return reply.code(409).send({ error: 'no active turn on this session' });
      if (r.status === 'stale') return reply.code(409).send({ error: 'stale turn target' });
      if (r.status === 'nonlocal') return reply.code(503).send({ error: 'active turn is not locally owned' });
      return { aborting: true, turnId: r.turnId };
    }
    const ac = activeTurns.get(id);
    if (!ac) return reply.code(409).send({ error: 'no active turn on this session' });
    ac.abort();
    return { aborting: true };
  });

  app.post('/api/agent/sessions', async (req, reply) => {
    const b = (req.body ?? {}) as { title?: string; userId?: string };
    const id = `sess_${crypto.randomUUID().slice(0, 12)}`;
    const row = await storage.createSession({ id, title: b.title ?? null, user_id: b.userId ?? null });
    reply.code(201);
    return { session: row };
  });

  app.get('/api/agent/sessions/:id', async (req, reply) => {
    const { id } = req.params as { id: string };
    const row = await storage.getSession(id);
    if (!row) return reply.code(404).send({ error: 'session not found' });
    // live-turn fact for reloads: a user message with no answer yet is either
    // ABORTED (dead turn) or IN FLIGHT (still running here or in a sibling
    // process) — the UI must not guess (sess_e2e40228 lesson)
    if (deps.execution) {
      // chat-reliability common read: positively-known local ownership is the
      // ONLY thing reported as liveTurn; uncertainty is explicit, never idle.
      const ex = deps.execution.readSession(id);
      const liveTurn = ex.state === 'preparing' || ex.state === 'running' || ex.state === 'stopping' ? { turnId: ex.turnId, startedAt: ex.startedAt } : null;
      return { session: row, messages: (await storage.sessionMessages(id)).map(publicMessage), execution: ex, ...(liveTurn ? { liveTurn } : {}) };
    }
    let liveTurn: { turnId: string; startedAt: number } | null = null;
    if (deps.sink) {
      try {
        const st = deps.sink.state(id);
        if (st.activeTurnId) {
          const events = deps.sink.events(id);
          const started = [...events].reverse().find((e) => e.kind === 'turn.started' && e.turn_id === st.activeTurnId);
          const lastForTurn = [...events].reverse().find((e) => e.turn_id === st.activeTurnId);
          // v0.5.2 freshness guard (zombie liveTurn): a turn whose last event is
          // older than the recovery window is NOT live — recovery will fail it.
          // Reporting it as in-flight would spin the UI forever.
          const STALE_MS = 15 * 60_000;
          if (lastForTurn && Date.now() - lastForTurn.at > STALE_MS) {
            liveTurn = null;
          } else {
            liveTurn = { turnId: st.activeTurnId, startedAt: started?.at ?? Date.now() };
          }
        }
      } catch { /* state read is best-effort */ }
    }
    return { session: row, messages: (await storage.sessionMessages(id)).map(publicMessage), ...(liveTurn ? { liveTurn } : {}) };
  });

  // One picture of a stored user message, as bytes (the session read only ever summarizes pictures).
  // The session id in the path pins the lookup: a message id from another session reads as not found.
  app.get('/api/agent/sessions/:id/messages/:messageId/images/:n', async (req, reply) => {
    const { id, messageId, n } = req.params as { id: string; messageId: string; n: string };
    const session = await storage.getSession(id);
    if (!session) return reply.code(404).send({ error: 'session not found' });
    const idx = Number(n);
    if (!Number.isInteger(idx) || idx < 0) return reply.code(400).send({ error: 'image index must be a non-negative integer' });
    const row = (await storage.sessionMessages(id)).find((m) => m.id === messageId);
    if (!row) return reply.code(404).send({ error: 'message not found' });
    const part = parseImageParts(row.parts_json)[idx];
    if (!part) return reply.code(404).send({ error: 'image not found' });
    return reply.code(200).header('content-type', part.mimeType).header('cache-control', 'private, max-age=31536000, immutable').send(Buffer.from(part.data, 'base64'));
  });

  /** One admitted (or legacy-reserved) turn, from preparation to settlement.
   *  Shared by the held POST (awaits it), the detached POST and the queue
   *  drain (both run it as a tracked worker). Returns the HTTP envelope the
   *  held route sends; detached callers only log non-2xx results. */
  interface AdmittedRun {
    id: string;
    b: { content?: string; commands?: string[]; model?: string };
    content: string;
    /** pictures riding this user turn (already validated); empty for a text-only turn */
    images?: ImageInput[];
    session: NonNullable<Awaited<ReturnType<Storage['getSession']>>>;
    ownedAttempt: ExecutionAttempt | null;
    ac: AbortController;
    durableTurnId: string;
    /** no client waits on this turn: finalization retries itself */
    detached: boolean;
    /** held route only: client-disconnect hook (#7) */
    reply?: { raw: { on(ev: 'close', cb: () => void): unknown; writableEnded: boolean } };
  }
  type RunResult = { code: number; payload: unknown };

  const runAdmittedTurn = async (run: AdmittedRun): Promise<RunResult> => {
    const { id, b, content, session, ownedAttempt, ac, durableTurnId, detached } = run;
    // pictures ride the loop's user message (parts) and the stored row's parts_json; text-only turns are unchanged
    const images = run.images ?? [];
    const imageParts: ImagePart[] = images.map((img) => ({ type: 'image', data: img.data, mimeType: img.mimeType, ...(img.name !== undefined ? { name: img.name } : {}) }));
    const exec = deps.execution ?? null;
    // durable-write seam: authority path fences every command by the owned
    // attempt; local path writes through the sink directly.
    const durable = (cmd: TurnCommand, key: string): void => {
      if (exec && ownedAttempt) exec.handleOwned(ownedAttempt, id, cmd, key);
      else if (deps.sink) deps.sink.handle(id, cmd, key);
    };
    // detached finalization: no client will retry a FINALIZATION_PENDING, so
    // the worker retries the idempotent finalize itself (bounded backoff),
    // stops at shutdown (the attempt stays reserved for boot recovery), and
    // leaves a durable notice when every try failed.
    const finalize = async (attempt: ExecutionAttempt, input: Parameters<ExecutionAuthority['finalizeOwned']>[1]) => {
      if (!exec) throw new Error('no execution authority');
      if (!detached) return exec.finalizeOwned(attempt, input);
      const waits = deps.finalizeRetryMs ?? [1_000, 5_000, 30_000];
      let lastErr: unknown;
      for (let i = 0; ; i++) {
        try { return await exec.finalizeOwned(attempt, input); } catch (err) { lastErr = err; }
        if (i >= waits.length || exec.isClosing()) break;
        const until = Date.now() + waits[i]!;
        while (Date.now() < until && !exec.isClosing()) await new Promise((r) => setTimeout(r, Math.min(50, until - Date.now())));
        if (exec.isClosing()) break;
      }
      try { exec.notice(id, 'error', `the turn could not be saved as finished (${lastErr instanceof Error ? lastErr.message : String(lastErr)}) — it stays reserved until recovery`, durableTurnId); } catch { /* storage is what failed */ }
      throw lastErr;
    };
    // chat-reliability F2 (text block lifecycle): durable block metadata for
    // the chunk rail, derived from the loop's block tracker (onActivity).
    // start/end persist as their own chunk commands with an EMPTY scalar
    // delta — the delta text still rides its own delta-phase chunk, so the
    // concatenated scalar stream stays byte-exact and legacy readers are
    // untouched. Per-delta chunks gain block identity via the per-request
    // hop→block map (text.delta needs no command of its own).
    const blockRail = () => {
      const byHop = new Map<number, { id: string; native?: string }>();
      return {
        onActivity: (a: TextBlockActivity): void => {
          if (!deps.sink && !exec) return;
          if (a.type === 'text.start') {
            byHop.set(a.hop, { id: a.blockId, ...(a.native !== undefined ? { native: a.native } : {}) });
            durable({ kind: 'turn.chunk', sessionId: id, turnId: durableTurnId, delta: '', block: { id: a.blockId, phase: 'start', ...(a.native !== undefined ? { native: a.native } : {}) } } as TurnCommand, `chat:${durableTurnId}:d:${Math.random()}`);
          } else if (a.type === 'text.end') {
            durable({ kind: 'turn.chunk', sessionId: id, turnId: durableTurnId, delta: '', block: { id: a.blockId, phase: 'end', ...(a.native !== undefined ? { native: a.native } : {}), text: a.text } } as TurnCommand, `chat:${durableTurnId}:d:${Math.random()}`);
          }
        },
        blockFor: (hop: number): { id: string; phase: 'delta'; native?: string } | undefined => {
          const blk = byHop.get(hop);
          return blk ? { id: blk.id, phase: 'delta' as const, ...(blk.native !== undefined ? { native: blk.native } : {}) } : undefined;
        },
      };
    };
    // These survive the preparation window — declared OUTSIDE the prep try so
    // the execution section can read them (block scoping).
    let resumeNote = '';
    let seeded: ProviderMessage[] = [];
    let history: Array<{ role: 'user' | 'assistant'; content: string; parts?: ImagePart[] }> = [];
    try {
    // R3-S5 single-writer rule: user message rides the durable log when a sink
    // is wired; the projection writes butler_messages. Legacy path (no sink)
    // keeps the direct append so existing hosts don't break. The AUTHORITY
    // path already committed turn.requested/user_message/started + the ledger
    // row inside admit().
    if (exec) {
      // committed atomically by admit() — nothing to do here
    } else if (deps.sink) {
      // R3 queue-drain: a followUp message queued against an earlier (now-dead)
      // turn starts ITS OWN turn — the queue must never strand content silently.
      const st = deps.sink.state(id);
      const queuedIdx = st.queue.followUp.indexOf(content);
      const noActive = st.activeTurnId === null;
      if (queuedIdx !== -1 && noActive) {
        // drain: this request IS the queued message → run as the next turn
        deps.sink.handle(id, { kind: 'message.queue', sessionId: id, content, disposition: 'steering' }, `chat:${id}:${durableTurnId}:dequeue`);
      }
      deps.sink.handle(id, { kind: 'turn.request', sessionId: id, turnId: durableTurnId, prompt: content, refIds: [], at: Date.now() }, `chat:${id}:${durableTurnId}`);
    } else {
      await storage.appendMessage({ session_id: id, role: 'user', content, parts_json: imageParts.length ? JSON.stringify(imageParts) : null, tool_calls_json: null, tool_results_json: null, tokens_in: 0, tokens_out: 0 });
    }

    // resume context from rows alone (condition 4); a row with pictures comes back as text + image parts
    history = (await storage.sessionMessages(id))
      .filter((m) => m.role === 'user' || (m.role === 'assistant' && m.content))
      .map((m) => ({ role: m.role as 'user' | 'assistant', ...rowContent(m) }));

    // no-hassle resume (2026-10-21 plan): if the previous turn died on the
    // budget guard, its transcript (tool results included) was stashed —
    // seed it back so the model CONTINUES instead of redoing (and re-dying
    // on) the same hops. AUTHORITY path: the stash is NOT consumed during
    // preparation — beginExecution() snapshot-CAS-consumes
    // it at the committed execution boundary, so a preparation failure can
    // never destroy a continuation.
    if (!exec) {
      try {
        const stash = await storage.takePartial(id);
        if (stash) {
          seeded = JSON.parse(stash.json) as ProviderMessage[];
          resumeNote = '\n\n[resume] The previous turn on this session ran out of runway mid-task. Its full transcript, including tool results, is prepended to the history below. Continue that work from where it stopped — do not repeat completed steps.';
        }
      } catch { /* a corrupt stash must never kill the next turn */ }
    }

    } catch (prepErr) {
      // F1: a preparation failure (durable write, history read, stash parse)
      // must never strand the session reservation.
      if (exec && ownedAttempt) exec.releaseAttempt(ownedAttempt);
      else activeTurns.delete(id);
      return { code: 500, payload: { error: `turn preparation failed: ${prepErr instanceof Error ? prepErr.message : String(prepErr)}` } };
    }
    const outcome: TurnOutcome = { sessionId: id, ok: false, tokens: { in: 0, out: 0 }, hops: 0 };
    // ownership liveness flag: the disconnect hook may abort only while THIS
    // request still owns the turn (identity guard for both admission paths)
    let ownsLiveTurn = true;
    const releaseOwnership = async (code: string): Promise<void> => {
      ownsLiveTurn = false;
      if (exec && ownedAttempt) await exec.settle(ownedAttempt, code);
      else activeTurns.delete(id);
    };
    // host tail: fire-and-forget for the POST, but DRAINABLE under an
    // authority (tracked worker) — a returned promise never blocks the envelope
    const invokeAfterTurn = (ok: boolean, answer: string): void => {
      let tail: void | Promise<void>;
      try { tail = deps.afterTurn?.(id, { ok, turnId: durableTurnId, answer }); } catch { return; /* host hook best-effort */ }
      if (tail instanceof Promise) {
        if (exec) void exec.trackWorker({ turnId: durableTurnId, identity: { seam: 'afterTurn' } }, 'afterTurn', () => tail);
        else void tail.catch(() => undefined);
      }
    };
    // #7: client disconnect mid-flight aborts the turn. The seam is the
    // RESPONSE stream: req.raw 'close' fires when the request body completes
    // (not socket death); reply.raw 'close' with !writableEnded = the client
    // vanished before the answer was flushed. The liveness guard makes
    // the normal post-response close (which fires after release) a no-op.
    // Detached turns have no waiting client — never wired.
    if (deps.abortOnDisconnect && run.reply) {
      const raw = run.reply.raw;
      raw.on('close', () => {
        if (!raw.writableEnded && ownsLiveTurn) ac.abort();
      });
    }
    try {
      // core-side note injection (review F3): active notes ride the system
      // prompt, provenance-marked — knowledge crosses sessions
      const notes = await storage.activeNotes();
      // R2-F3: ranked retrieval when the consumer provides an embedder; the
      // legacy recency top-20 remains the fallback (same block renderer)
      let notesBlock = '';
      if (deps.embedder) {
        try {
          const stored = await storage.noteEmbeddings(deps.embedder.model);
          if (stored.length) {
            const qv = (await deps.embedder.embed([content]))[0]!;
            const byId = new Map(notes.map((n) => [n.id, n]));
            const ranked = stored
              .map((se) => ({ note: byId.get(se.noteId), score: cosine(qv, Array.from(se.vector)) }))
              .filter((r): r is { note: NonNullable<typeof r.note>; score: number } => r.note !== undefined)
              .sort((a, b2) => b2.score - a.score);
            notesBlock = notesBlockFor(notes, undefined, ranked);
          } else {
            notesBlock = notesBlockFor(notes, undefined);
          }
        } catch { notesBlock = notesBlockFor(notes, undefined); }
      } else {
        notesBlock = notesBlockFor(notes, undefined);
      }
      const sink = deps.sink; // durable path: chunks/tools/usage/completion ride commands
      // commands-as-chat-turns: overlay composes AFTER the base (host's block
      // already carries command bodies only — no double base, review CR1)
      const overlay = Array.isArray(b.commands) && deps.commandOverlay
        ? deps.commandOverlay((b.commands ?? []).filter((c): c is string => typeof c === 'string'))
        : null;
      const cmdBlock = overlay ? overlay.promptBlock : '';
      const allowedTools = registry.list().filter((t) => permissionRank(policy.allows) >= permissionRank(t.permission));
      const toolSet = overlay?.tools?.length
        ? allowedTools.filter((t) => overlay.tools!.includes(t.name))
        : allowedTools;
      // model routing (PR2): the host resolved a model/combo for THIS body —
      // run the loop against the router's route-aware complete
      const routedModel = deps.resolveModel?.(b) ?? undefined;
      const routedComplete = routedModel !== undefined && deps.routeComplete ? deps.routeComplete(routedModel) : undefined;
      // v0.6.2: host decoration last — an editor-turn provider (cwd=worktree)
      // overrides routing; the block rides AFTER the command overlay
      let prep: { promptBlock?: string; provider?: Provider } | null = null;
      try { prep = await deps.prepareTurn?.(id, { ...b, content }) ?? null; }
      catch { prep = null; } // decoration failure must never kill the turn
      const turnProvider = prep?.provider ?? (routedComplete ? { complete: (m, t, o) => routedComplete(m, t, o), model: routedModel ?? deps.provider.model } : deps.provider);
      // AUTHORITY execution boundary: snapshot + CAS-consume the continuation
      // stash and mark the execution `executing` BEFORE any provider call.
      // Stop-before-start is an honest aborted outcome (no provider ran).
      if (exec && ownedAttempt) {
        const begun = await exec.beginExecution(ownedAttempt);
        if ('status' in begun && begun.status === 'rejected') {
          durable({ kind: 'turn.fail', sessionId: id, turnId: durableTurnId, error: 'aborted before the provider started — no work was lost; resend to retry' } as TurnCommand, `chat:${durableTurnId}:fail`);
          await releaseOwnership(begun.code);
          outcome.ok = false;
          outcome.error = 'aborted before start — no provider ran';
          outcome.code = 'ABORTED';
          await storage.updateSession(id, { status: 'active' });
          return { code: 200, payload: { turn: outcome } };
        }
        const begunSeeded = (begun as { seeded: unknown[] | null }).seeded;
        if (begunSeeded && begunSeeded.length) {
          seeded = begunSeeded as ProviderMessage[];
          resumeNote = '\n\n[resume] The previous turn on this session ran out of runway mid-task. Its full transcript, including tool results, is prepended to the history below. Continue that work from where it stopped — do not repeat completed steps.';
        }
      }
      const blocks = blockRail();
      // B5: a tool event with no invocation id gets a per-turn COUNTER id —
      // never the bare tool name (repeated same-name calls stay distinct);
      // a result pairs FIFO with the oldest open call of the same name.
      let fallbackSeq = 0;
      const openByName = new Map<string, string[]>();
      const toolCallIdFor = (t: { phase: 'call' | 'result'; name: string; invocationId?: string }): string => {
        if (t.invocationId !== undefined) return `tc_${durableTurnId}_i_${t.invocationId}`;
        const open = openByName.get(t.name) ?? [];
        if (t.phase === 'result') {
          const paired = open.shift();
          if (paired !== undefined) return paired;
        }
        const fresh = `tc_${durableTurnId}_n${fallbackSeq++}`;
        if (t.phase === 'call') { open.push(fresh); openByName.set(t.name, open); }
        return fresh;
      };
      let saved: Promise<void> = Promise.resolve();
      const loopDeps: Parameters<typeof runLoop>[2] = {
        sessionKey: id, // R2-F4: per-session claude --resume isolation
        ...(deps.telemetry ? { telemetry: deps.telemetry, trace: { sessionId: id, name: 'chat.turn' } } : {}),
        ...(imageParts.length ? { images: imageParts } : {}),
        ...(deps.maxImagesPerTurn !== undefined ? { maxImagesPerTurn: deps.maxImagesPerTurn } : {}),
        // prior turns only — the current message rides as userMessage; a
        // stashed partial (if any) rides FIRST: it is the most recent context
        history: [...seeded, ...(history.length > 1 ? history.slice(-40, -1) : [])],
        provider: turnProvider,
        tools: toolSet.map((t) => toolFromRegistry(t.name, registry, policy, { sessionId: id })),
        ...(deps.budget ? { budget: deps.budget } : {}),
        ...(deps.finalAnswer ? { finalAnswer: deps.finalAnswer } : {}),
        signal: ac.signal,
        // rev10: live token stream → transport events (WS bridge streams UI)
        ...(deps.onDelta ? { onDelta: deps.onDelta(id) } : {}),
        // steering seam: queued steers join at each tool boundary; the
        // authority records the delivery (owned, one commit) before handing
        // the items over
        ...(exec && ownedAttempt
          ? { takeSteering: () => exec.deliverSteering(ownedAttempt) }
          : !exec && deps.takeSteering
            ? { takeSteering: () => deps.takeSteering!(id) }
            : {}),
        onMessage: (msg, meta) => {
          // stored in the loop's order: each append waits for the one before
          // it, so a steer handed over right after a tool result can't land
          // between that result and its tool call (an async store would
          // otherwise race them, and the next turn's history breaks)
          if (!sink) saved = saved.then(() => storage.appendMessage({
            session_id: id, role: msg.role, content: msg.content,
            tool_calls_json: msg.tool_calls ? JSON.stringify(msg.tool_calls) : null,
            tool_results_json: null, tokens_in: meta.tokensIn, tokens_out: meta.tokensOut,
          })).then(() => undefined, () => undefined);
        },
        onTool: (t) => {
          // R3 fix: tool calls are durable entities too — the rail correlates by
          // toolCallId, and the replay log must show HOW an answer was derived.
          // chat-reliability F1: identity is per INVOCATION (provider-native
          // call id) — repeated same-name invocations are distinct durable
          // calls; events with no native id get a per-turn counter id (B5).
          if (!sink && !exec) return;
          const stable = toolCallIdFor(t);
          if (t.phase === 'call') durable({ kind: 'turn.tool', sessionId: id, turnId: durableTurnId, phase: 'call', toolCallId: stable, name: t.name, ...(t.arg !== undefined ? { arg: t.arg } : {}) } as TurnCommand, `chat:${durableTurnId}:tc:${stable}`);
          else durable({ kind: 'turn.tool', sessionId: id, turnId: durableTurnId, phase: 'update', toolCallId: stable, ...(t.result !== undefined ? { result: t.result } : {}), ...(t.isError !== undefined ? { isError: t.isError } : {}) } as TurnCommand, `chat:${durableTurnId}:tu:${stable}:${Math.random()}`);
        },
        // F2: block start/end ride their own chunk commands; per-delta
        // chunks pick up block identity in the onEvent chunk handler.
        onActivity: blocks.onActivity,
        onEvent: (e) => {
          deps.emit({ ...e, sessionId: id });
          if (sink || exec) {
            if (e.type === 'turn.delta' && e.detail && typeof e.detail === 'object' && 'delta' in e.detail) durable({ kind: 'turn.chunk', sessionId: id, turnId: durableTurnId, delta: String((e.detail as { delta: unknown }).delta), ...(blocks.blockFor(e.hop) ? { block: blocks.blockFor(e.hop) } : {}) } as TurnCommand, `chat:${durableTurnId}:d:${Math.random()}`);
            if (e.type === 'provider.response' && e.detail && typeof e.detail === 'object' && 'tokens' in e.detail) {
              const t = (e.detail as { tokens?: { promptTokens?: number; completionTokens?: number } }).tokens;
              if (t) durable({ kind: 'turn.usage', sessionId: id, turnId: durableTurnId, meters: { cost: (t.promptTokens ?? 0) + (t.completionTokens ?? 0), contextUsed: t.promptTokens ?? 0, contextWindow: deps.contextWindow ?? 200_000 } } as TurnCommand, `chat:${durableTurnId}:u:${Math.random()}`);
            }
          }
        },
      };
      const systemPrompt = deps.systemPrompt + cmdBlock + notesBlock + (prep?.promptBlock ?? '') + resumeNote;
      const result = await Promise.resolve(exec && ownedAttempt
        ? exec.trackWorker({ turnId: durableTurnId, identity: { seam: 'provider' } }, 'provider', () => runLoop(systemPrompt, content, loopDeps)) as unknown as Awaited<ReturnType<typeof runLoop>>
        : runLoop(systemPrompt, content, loopDeps)).finally(() => saved);
      // v0.5.4: an EMPTY answer after real work is not success. A turn that
      // streamed narration or called tools and still ends with "" burned its
      // context (the 05:46 incident: 1M tokens, 40 tool calls, answer "") —
      // fail it honestly instead of recording a lying turn.completed. The
      // provider-level fallback usually rescues partial text; this guard is
      // the backstop when even that is empty.
      const turnEvents = sink ? sink.events(id) : [];
      const didWork = turnEvents.some((e) => e.turn_id === durableTurnId && (e.kind === 'chunk' || e.kind === 'tool_call' || e.kind === 'tool_call_update'));
      if (!result.answer.trim() && didWork) {
        outcome.ok = false;
        outcome.error = 'empty answer after work — turn failed honestly (see event log)';
        if (exec && ownedAttempt) {
          await finalize(ownedAttempt, {
            kind: 'turn.fail',
            error: 'turn ended with an empty answer after processing (likely context exhaustion mid-run) — partial transcript preserved in the event log; resend to continue',
            commandKey: `chat:${durableTurnId}:emptyfail`,
            settleCode: 'EMPTY_AFTER_WORK',
            accounting: { status: 'error' },
          });
          ownsLiveTurn = false;
        } else {
          durable({ kind: 'turn.fail', sessionId: id, turnId: durableTurnId, error: 'turn ended with an empty answer after processing (likely context exhaustion mid-run) — partial transcript preserved in the event log; resend to continue' } as TurnCommand, `chat:${durableTurnId}:emptyfail`);
          await storage.updateSession(id, { status: 'error' });
          await releaseOwnership('EMPTY_AFTER_WORK');
        }
        return { code: 200, payload: { turn: outcome } };
      }
      outcome.ok = true;
      outcome.answer = result.answer;
      if (result.stopReason) outcome.stopReason = result.stopReason;
      outcome.tokens = result.tokens;
      outcome.hops = result.hops;
      if (exec && ownedAttempt) {
        // §3.5 owned ATOMIC finalization: terminal event + projections + token
        // accounting + ledger settle commit together; the envelope reports
        // success only for a committed terminal.
        let fin: Awaited<ReturnType<ExecutionAuthority['finalizeOwned']>>;
        try {
          fin = await finalize(ownedAttempt, {
            kind: 'turn.complete',
            answer: result.answer,
            commandKey: `chat:${durableTurnId}:done`,
            settleCode: 'COMPLETED',
            accounting: { status: 'active', tokensInDelta: result.tokens.in, tokensOutDelta: result.tokens.out },
          });
        } catch (finErr) {
          // held: today's path (the catch below records a failure terminal);
          // detached: the retries are spent and a notice is recorded — do
          // not run a second retry series for the failure terminal
          if (!detached) throw finErr;
          return { code: 503, payload: { error: `finalization storage failure — outcome pending: ${finErr instanceof Error ? finErr.message : String(finErr)}`, code: 'FINALIZATION_PENDING' } };
        }
        ownsLiveTurn = false;
        if (!fin.accounted) await storage.updateSession(id, { status: 'active', tokens_in: session.tokens_in + result.tokens.in, tokens_out: session.tokens_out + result.tokens.out });
      } else {
        durable({ kind: 'turn.complete', sessionId: id, turnId: durableTurnId, answer: result.answer } as TurnCommand, `chat:${durableTurnId}:done`);
        await storage.updateSession(id, { status: 'active', tokens_in: session.tokens_in + result.tokens.in, tokens_out: session.tokens_out + result.tokens.out });
        await releaseOwnership('COMPLETED');
      }
      invokeAfterTurn(true, result.answer);
      return { code: 200, payload: { turn: outcome } };
    } catch (err) {
      const e = err as { code?: string; message?: string };
      // no-hassle resume (2026-10-21 plan): budget exhaustion is a PAUSE, not
      // a session death. Stash the partial transcript (LoopError carries the
      // full loop messages — tool results included), keep the session usable,
      // and tell the operator how to continue. Every other failure (ABORTED,
      // provider, unknown) keeps today's honest session-poisoning.
      const budgetExhausted = err instanceof LoopError && err.code === 'BUDGET_EXCEEDED';
      if (budgetExhausted) {
        // AUTHORITY path: the budget stash joins the atomic finalization
        // transaction below (finalizeOwned), never a separate best-effort write
        if (!exec) { try { await storage.stashPartial(id, durableTurnId, JSON.stringify(err.partial ?? [])); } catch { /* stash is best-effort */ } }
        outcome.error = 'ran out of runway — the work so far is kept; send a message to continue from where it stopped';
      } else {
        outcome.error = e.message ?? String(err);
      }
      outcome.code = e.code ?? undefined;
      // an explicit Stop (or client disconnect) is recorded as turn.aborted,
      // not turn.failed — readers tell "stopped" from "broke". The envelope
      // and session accounting are unchanged (ABORTED keeps poisoning).
      const callerAbort = err instanceof LoopError && err.cause === 'caller-abort';
      if (exec && ownedAttempt) {
        // §3.5 owned ATOMIC finalization: terminal event + budget stash +
        // session accounting + ledger settle in ONE commit. A storage failure
        // leaves the attempt reserved for an idempotent retry and reports
        // outcome-pending — never a false success.
        try {
          const fin = await finalize(ownedAttempt, {
            ...(callerAbort ? { kind: 'turn.abort' as const, reason: outcome.error } : { kind: 'turn.fail' as const }),
            error: outcome.error,
            commandKey: `chat:${durableTurnId}:fail`,
            settleCode: budgetExhausted ? 'BUDGET_EXCEEDED' : (e.code ?? 'FAILED'),
            ...(budgetExhausted && err instanceof LoopError ? { stash: { json: JSON.stringify(err.partial ?? []) } } : {}),
            accounting: { status: budgetExhausted ? 'active' : 'error' },
          });
          ownsLiveTurn = false;
          if (!fin.accounted) await storage.updateSession(id, { status: budgetExhausted ? 'active' : 'error' });
        } catch (finErr) {
          return { code: 503, payload: { error: `finalization storage failure — outcome pending, the turn stays reserved for idempotent retry: ${finErr instanceof Error ? finErr.message : String(finErr)}`, code: 'FINALIZATION_PENDING' } };
        }
      } else {
        if (deps.sink || exec) {
          durable((callerAbort
            ? { kind: 'turn.abort', sessionId: id, turnId: durableTurnId, reason: outcome.error }
            : { kind: 'turn.fail', sessionId: id, turnId: durableTurnId, error: outcome.error }) as TurnCommand, `chat:${durableTurnId}:fail`);
        }
        await storage.updateSession(id, { status: budgetExhausted ? 'active' : 'error' });
        await releaseOwnership(budgetExhausted ? 'BUDGET_EXCEEDED' : (e.code ?? 'FAILED'));
      }
      invokeAfterTurn(false, '');
      return { code: 200, payload: { turn: outcome } }; // the turn failed; the REQUEST succeeded — outcome carries the verdict
    }
  };

  // ── detached turns + the claim-all queue drain (authority path only) ──

  /** queue ids claimed by a turn this process admitted (runaway guard) */
  const claimedOnce = new Set<string>();

  /** Claim EVERY pending item (steers first, then follow-ups) into one turn
   *  with the reserved attempt. The claim, the user row (display text +
   *  items) and turn.started commit together inside admit(). Returns null
   *  (attempt released) when nothing could be claimed. Synchronous: no await
   *  between reservation and admission. */
  const admitClaimAll = (attempt: ExecutionAttempt, sid: string, fallbackPrincipal: string): { content: string; body: { content: string; commands?: string[]; model?: string } } | null => {
    const exec = deps.execution!;
    const pending = exec.pendingQueue(sid);
    const ordered = [...pending.filter((e) => e.disposition === 'steering'), ...pending.filter((e) => e.disposition === 'followup')];
    if (ordered.length === 0) { exec.releaseAttempt(attempt); return null; }
    const content = ordered.length === 1
      ? ordered[0]!.content
      : `[${ordered.length} queued messages]\n\n${ordered.map((e) => e.content.trim()).join('\n\n')}`;
    const display = ordered.map((e) => e.content).join('\n\n');
    const carrier = ordered.find((e) => e.body?.commands?.length || e.body?.model !== undefined)?.body;
    // runaway guard: an item this process already claimed must never be
    // claimed again (a claim that failed to remove its items would otherwise
    // re-run them after every turn — an endless chain of model calls)
    const repeat = ordered.find((e) => claimedOnce.has(e.queueId));
    if (repeat) {
      exec.releaseAttempt(attempt);
      app.log?.warn?.(`queue drain refused on ${sid}: item ${repeat.queueId} was already claimed by an earlier turn`);
      return null;
    }
    const adm = exec.admit(attempt, {
      content, principalId: ordered[0]!.principalId ?? fallbackPrincipal, display,
      items: ordered.map((e) => ({ queueId: e.queueId, content: e.content })),
      claim: ordered.map((e) => e.queueId),
    });
    if (adm.status !== 'admitted') return null; // admit released the attempt
    for (const e of ordered) claimedOnce.add(e.queueId);
    return { content, body: { content, ...(carrier?.commands ? { commands: carrier.commands } : {}), ...(carrier?.model !== undefined ? { model: carrier.model } : {}) } };
  };

  /** Start an admitted turn as a tracked worker; when it settles the session
   *  drains again (claim-all), so queued work never strands. */
  const launchDetached = (run: Omit<AdmittedRun, 'detached' | 'reply'>): void => {
    const exec = deps.execution!;
    void exec.trackWorker({ turnId: run.durableTurnId, identity: { seam: 'detached' } }, 'detached', async () => {
      const r = await runAdmittedTurn({ ...run, detached: true });
      if (r.code >= 400) app.log?.warn?.(`detached turn ${run.durableTurnId} on ${run.id} ended with ${r.code}: ${JSON.stringify(r.payload)}`);
      await drainSession(run.id);
    }).catch(() => undefined);
  };

  /** Post-turn and boot drain: when items are pending and the session is
   *  free, claim them all into one detached turn. No-op when closing, busy or
   *  empty. Held and detached turns both end here (review U3). */
  const drainSession = async (sid: string): Promise<void> => {
    const exec = deps.execution;
    if (!exec || exec.isClosing()) return;
    if (exec.pendingQueue(sid).length === 0) return;
    const session = await storage.getSession(sid);
    if (!session) return;
    // await-free from reservation to admission
    const res = exec.tryReserve(sid);
    if (res.status !== 'reserved') return;
    const claimed = admitClaimAll(res.attempt, sid, session.user_id ?? 'anonymous');
    if (!claimed) return;
    launchDetached({ id: sid, b: claimed.body, content: claimed.content, session, ownedAttempt: res.attempt, ac: res.attempt.controller, durableTurnId: res.attempt.turnId });
  };

  // boot drain: items left pending by a previous process run once the
  // authority is ready (never during recovery/quarantine or after shutdown)
  if (deps.execution) {
    const exec = deps.execution;
    exec.whenReady(() => { for (const sid of exec.sessionsWithPending()) void drainSession(sid); });
  }

  // remove one pending queue item (the composer's chip ×)
  app.delete('/api/agent/sessions/:id/queue/:queueId', async (req, reply) => {
    const { id, queueId } = req.params as { id: string; queueId: string };
    if (!deps.execution) return reply.code(400).send({ error: 'queue management requires an execution authority', code: 'DETACH_UNSUPPORTED' });
    if (!deps.execution.removeQueued(id, queueId, 'deleted')) return reply.code(404).send({ error: 'queue item not found' });
    return { removed: queueId };
  });

  app.post('/api/agent/sessions/:id/messages', async (req, reply) => {
    const { id } = req.params as { id: string };
    const b = (req.body ?? {}) as { content?: string; images?: ImageInput[]; commands?: string[]; model?: string; clientRequestId?: string; detach?: boolean; mode?: 'steer' | 'queue' };
    if (!b.content?.trim() && !(Array.isArray(b.images) && b.images.length)) return reply.code(400).send({ error: 'content required' });
    if (b.mode !== undefined && b.mode !== 'steer' && b.mode !== 'queue') return reply.code(400).send({ error: "mode must be 'steer' or 'queue'" });
    const detach = b.detach === true;
    if (detach && !deps.execution) return reply.code(400).send({ error: 'detached send requires an execution authority', code: 'DETACH_UNSUPPORTED' });
    const session = await storage.getSession(id);
    if (!session) return reply.code(404).send({ error: 'session not found' });
    // pictures: text-only paths refuse them honestly (steer/queue carry text; the authority's durable log
    // and the queue carry text). The policy (count, size, mime types) is the host's.
    const images = b.images ?? [];
    if (images.length) {
      if (b.mode === 'steer' || b.mode === 'queue') return reply.code(400).send({ error: 'pictures ride a new turn, not a steer or a queued message', code: 'IMAGES_NOT_SUPPORTED' });
      if (deps.execution || deps.sink) return reply.code(400).send({ error: 'pictures are not supported under an execution authority', code: 'IMAGES_NOT_SUPPORTED' });
      if (!deps.images) return reply.code(400).send({ error: 'pictures are not enabled on this host', code: 'IMAGES_NOT_SUPPORTED' });
      const bad = validateImages(images, deps.images);
      if (bad) return reply.code(400).send({ error: bad, code: 'IMAGE_REJECTED' });
    }
    const content = b.content ?? ''; // narrowed string (validated above) — safe in closures
    const exec = deps.execution ?? null;
    const principalId = session.user_id ?? 'anonymous';
    const queuedBody = { ...(b.commands?.length ? { commands: b.commands } : {}), ...(b.model !== undefined ? { model: b.model } : {}) };
    // F1 (chat-reliability): check-and-acquire is atomic — no await between
    // check and acquire — and the reservation precedes every durable write,
    // history/stash preparation and host hook. Every exit path below releases
    // it; the admission race loser gets 409 BEFORE any side effect.
    if (exec) {
      // detached duplicate-submit guard (reviews T3/U2/V1), inside the
      // await-free window: one lookup across admitted turns AND every queued
      // item (pending or gone). A hit writes nothing.
      if (detach && b.clientRequestId !== undefined) {
        const prior = exec.lookupRequest(id, principalId, b.clientRequestId, content);
        if (prior && !prior.sameContent) return reply.code(409).send({ error: 'client request id was already used with different content', code: 'REQUEST_ID_REUSE' });
        if (prior?.kind === 'turn') return reply.code(202).send({ startedTurnId: prior.turnId });
        if (prior?.kind === 'queued') return reply.code(202).send({ queued: { queueId: prior.queueId } });
      }
      // authority-driven admission: cross-process atomic via the control-DB
      // election + one-transaction durable admission (events + receipt +
      // ledger row land together; the intended turn.started is required).
      const res = exec.tryReserve(id);
      if (res.status === 'unavailable') return reply.code(503).send({ error: `chat execution unavailable (${res.reason}) — try again later`, code: res.reason });
      if (res.status === 'busy') {
        if (!detach) return reply.code(409).send({ error: 'turn already in flight on this session', ...(res.turnId !== undefined ? { turnId: res.turnId } : {}) });
        // detached + busy: the server owns the queue (steer = next tool
        // boundary, queue = next turn)
        const q = exec.enqueue(id, {
          content, disposition: b.mode === 'steer' ? 'steering' : 'followup', principalId,
          ...(b.clientRequestId !== undefined ? { requestId: b.clientRequestId } : {}),
          ...(Object.keys(queuedBody).length ? { body: queuedBody } : {}),
        });
        return reply.code(202).send({ queued: q });
      }
      const attempt = res.attempt;
      if (detach && exec.pendingQueue(id).length > 0) {
        // idle send while items are pending: it joins the queue and the
        // claim-all turn runs everything in order
        const q = exec.enqueue(id, {
          content, disposition: 'followup', principalId,
          ...(b.clientRequestId !== undefined ? { requestId: b.clientRequestId } : {}),
          ...(Object.keys(queuedBody).length ? { body: queuedBody } : {}),
        });
        const claimed = admitClaimAll(attempt, id, principalId);
        if (!claimed) return reply.code(202).send({ queued: q });
        launchDetached({ id, b: claimed.body, content: claimed.content, session, ownedAttempt: attempt, ac: attempt.controller, durableTurnId: attempt.turnId });
        return reply.code(202).send({ startedTurnId: attempt.turnId, queued: q });
      }
      const adm = exec.admit(attempt, { content, principalId, ...(b.clientRequestId !== undefined ? { requestId: b.clientRequestId } : {}) });
      if (adm.status !== 'admitted') {
        if (adm.code === 'REQUEST_ALREADY_ADMITTED') return reply.code(409).send({ error: 'request already admitted', code: adm.code, ...(adm.turnId !== undefined ? { turnId: adm.turnId } : {}) });
        if (adm.code === 'REQUEST_ID_REUSE') return reply.code(409).send({ error: 'client request id was already used with different content', code: adm.code });
        if (adm.code === 'SESSION_ACTIVE') return reply.code(409).send({ error: 'turn already in flight on this session', code: adm.code });
        if (adm.code === 'QUEUE_DECISION') return reply.code(409).send({ error: 'session is resolving prior work — resend to run as the next turn', code: adm.code });
        return reply.code(500).send({ error: `admission failed: ${adm.message ?? adm.code}`, code: adm.code });
      }
      if (detach) {
        launchDetached({ id, b, content, session, ownedAttempt: attempt, ac: attempt.controller, durableTurnId: attempt.turnId });
        return reply.code(202).send({ startedTurnId: attempt.turnId });
      }
      const r = await runAdmittedTurn({ id, b, content, images, session, ownedAttempt: attempt, ac: attempt.controller, durableTurnId: attempt.turnId, detached: false, reply });
      // U3: a held turn also hands off to the queue — after the envelope is built
      setImmediate(() => { void drainSession(id); });
      return reply.code(r.code).send(r.payload);
    }
    if (activeTurns.has(id)) return reply.code(409).send({ error: 'turn already in flight on this session' });
    const ac = new AbortController();
    activeTurns.set(id, ac);
    const r = await runAdmittedTurn({ id, b, content, images, session, ownedAttempt: null, ac, durableTurnId: `t_${crypto.randomUUID().slice(0, 12)}`, detached: false, reply });
    return reply.code(r.code).send(r.payload);
  });
}

function permissionRank(p: 'read' | 'draft' | 'act'): number {
  return p === 'read' ? 0 : p === 'draft' ? 1 : 2;
}
