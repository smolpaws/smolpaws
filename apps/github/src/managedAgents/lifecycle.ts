// The cron-driven state machine. Each tick claims due rows with expiring
// leases, performs bounded remote work, persists progress *before* every
// remote mutation, and exits. Every write presents the lease; an advance that
// returns ok:false means another tick owns the row and we stop touching it.
//
//   accepted -> dispatching -> running -> result_ready -> publishing -> delivered
//   other outcomes: awaiting_action, budget_paused, failed, canceled
//   ambiguous:      dispatch_unknown, delivery_unknown
//
// Status comments for known failures (failed, canceled, budget_paused) go
// through the same outbox as replies: the body is stored in D1 with the hidden
// marker, the row sits in `publishing` with a publication plan in
// state_reason, and the final state is written after the post (or after the
// marker is found following a lost acknowledgement).

import {
  ACTIVE_STATES,
  ProviderError,
  type ProviderAdapter,
  type ProviderObservation,
  type ProviderSessionHandle,
  type RequestPatch,
  type RequestState,
  type RouterDeps,
  type RouterRequest,
  type Lease,
} from "./types";
import { buildOperatorNoticeBody, defangCommands, runViewerUrl } from "./operator";
import { runLogKey, scrubString } from "./transcripts";

// ---------------------------------------------------------------- public API

/** Result of re-fetching the source before dispatch. Any of these spellings cancels. */
export interface FreezeResult {
  /** intake.ts freezeCheck shape: { action: "proceed" } | { action: "cancel", reason }. */
  action?: "proceed" | "cancel";
  proceed?: boolean;
  cancel?: boolean;
  ok?: boolean;
  reason?: string;
}

export interface BuiltContext {
  snapshot: string | null;
  truncated: boolean;
  targetSha: string | null;
  /** Fully assembled prompt (frozen request first, labeled untrusted context after). */
  prompt: string;
}

export interface LifecycleHooks {
  /** Re-fetch the source: deletion or removal of this provider's command cancels. */
  freezeCheck(row: RouterRequest): Promise<FreezeResult>;
  /** Thread snapshot + target head + prompt for dispatch. */
  buildContext(row: RouterRequest): Promise<BuiltContext>;
  /** Rows claimed per tick (default 10). */
  claimLimit?: number;
  /** Delay between observations of a running session (default 60 s). */
  observeIntervalMs?: number;
  /** Dispatch attempts before a retryable provider error becomes a failure (default 5). */
  maxDispatchAttempts?: number;
  /** Observation pages per row per tick (default 20). */
  maxPagesPerRow?: number;
}

export interface TickSummary {
  tickId: string;
  claimed: number;
  processed: number;
  /** Claimed rows released untouched because the tick budget ran out. */
  skippedForBudget: number;
  budgetExhausted: boolean;
  transitions: Array<{ requestId: string; from: RequestState; to: RequestState }>;
  leaseLost: string[];
  errors: Array<{ requestId: string; message: string }>;
  operatorNotices: number;
  rateLimitedUntil: number | null;
}

/** GitHub reply bodies are capped at 65536 characters. */
export const MAX_REPLY_CHARS = 65_000;
export const MAX_RESULT_CHARS = 60_000;

// ---------------------------------------------------------------- internals

class LeaseLost extends Error {
  constructor(requestId: string) {
    super(`lease lost for ${requestId}`);
    this.name = "LeaseLost";
  }
}

interface PublishPlan {
  publish: "reply" | "status";
  final: RequestState;
  reason: string | null;
  /** Send an operator notice before entering `final` (watchdog, failed with unknown cause). */
  notify: boolean;
  /** The comment phase is finished (posted, found, or deliberately skipped). */
  commentDone?: boolean;
  /** The last attempt definitely did not post (e.g. rate limited): retry the post, no marker lookup needed. */
  notPosted?: boolean;
}

const PLAN_PREFIX = "publish:";

function encodePlan(plan: PublishPlan): string {
  return PLAN_PREFIX + JSON.stringify(plan);
}

function parsePlan(row: RouterRequest): PublishPlan {
  if (row.stateReason?.startsWith(PLAN_PREFIX)) {
    try {
      return JSON.parse(row.stateReason.slice(PLAN_PREFIX.length)) as PublishPlan;
    } catch {
      // fall through
    }
  }
  return {
    publish: "reply",
    final: row.resultKind === "question" ? "awaiting_action" : "delivered",
    reason: row.resultKind === "question" ? "question_published" : null,
    notify: false,
  };
}

function errMessage(e: unknown): string {
  const m = e instanceof Error ? e.message : String(e);
  return scrubString(m).slice(0, 500);
}

interface RateLimitLike {
  resetAt: number;
}

function isRateLimit(e: unknown): e is RateLimitLike & Error {
  return !!e && typeof e === "object" && (e as Error).name === "GithubRateLimitError" && Number.isFinite(Number((e as RateLimitLike).resetAt));
}

function resetAtMs(e: RateLimitLike): number {
  const v = Number(e.resetAt);
  return v < 1e12 ? v * 1000 : v; // tolerate epoch seconds
}

function httpStatus(e: unknown): number | undefined {
  if (!e || typeof e !== "object") return undefined;
  const o = e as { status?: unknown; response?: { status?: unknown } };
  const s = typeof o.status === "number" ? o.status : typeof o.response?.status === "number" ? o.response.status : undefined;
  return s;
}

/** A 4xx that proves the comment was not created (not timeouts, conflicts or throttling). */
function isClearClientError(e: unknown): boolean {
  const s = httpStatus(e);
  return s !== undefined && s >= 400 && s < 500 && s !== 408 && s !== 409 && s !== 429;
}

function isProviderError(e: unknown): e is ProviderError {
  return e instanceof ProviderError || (!!e && typeof e === "object" && (e as Error).name === "ProviderError" && "ambiguous" in (e as object));
}

function cancels(r: FreezeResult): boolean {
  return r.action === "cancel" || r.proceed === false || r.cancel === true || r.ok === false;
}

function clip(text: string, max: number, note = "\n\n… (truncated; see the run log)"): string {
  return text.length > max ? text.slice(0, Math.max(0, max - note.length)) + note : text;
}

const PROVIDER_LABEL: Record<RouterRequest["provider"], string> = {
  claude: "**Claude** (Claude Managed Agents)",
  codex: "**Codex** (OpenAI Agents API)",
};

function markerComment(marker: string): string {
  return marker.trim().startsWith("<!--") ? marker.trim() : `<!-- ${marker.replace(/--+/g, "-")} -->`;
}

function quote(text: string): string {
  return text
    .split("\n")
    .map((l) => (l.trim() ? `> ${l}` : ">"))
    .join("\n");
}

function shortSha(sha: string): string {
  return sha.replace(/[^0-9a-f]/gi, "").slice(0, 12);
}

/** Marker + header (provider, model, target commit, head-moved note, run log) + quoted request + findings. */
export function buildReplyBody(row: RouterRequest, policy: RouterDeps["policy"], currentHeadSha: string | null): string {
  const model = (row.providerModel ?? "unknown model").replace(/`/g, "");
  const parts = [`${PROVIDER_LABEL[row.provider]} · model \`${model}\``];
  if (row.targetSha) {
    let commit = `target commit \`${shortSha(row.targetSha)}\``;
    if (currentHeadSha && currentHeadSha !== row.targetSha) {
      commit += ` (PR head has since moved to \`${shortSha(currentHeadSha)}\`)`;
    }
    parts.push(commit);
  } else {
    parts.push("no commit pinned");
  }
  parts.push(`[run log](${runViewerUrl(policy, row.id)})`);
  const header = parts.join(" · ");
  const request = quote(clip(row.frozenRequest, 8000, "\n… (request truncated)"));
  const result = row.resultText ?? "";
  const section =
    row.resultKind === "question"
      ? "**The agent asked a question instead of answering.** Status: awaiting action. To continue, ask again in a new comment.\n\n"
      : "";
  const head = `${header}\n\n${request}\n\n${section}`;
  const findings = clip(result, MAX_REPLY_CHARS - head.length - 200);
  const marker = markerComment(row.replyMarker);
  return `${marker}\n${defangCommands(scrubString(head + findings))}`;
}

const STATUS_TEXT: Partial<Record<RequestState, string>> = {
  canceled: "was canceled before it started",
  failed: "failed",
  budget_paused: "is paused: the session reached its budget",
};

/** One attributed status comment for a known failure. */
export function buildStatusBody(row: RouterRequest, policy: RouterDeps["policy"], final: RequestState, reason: string | null): string {
  const what = STATUS_TEXT[final] ?? final;
  const why = reason ? ` (${reason.replace(/\s+/g, " ").slice(0, 300)})` : "";
  const header = `${PROVIDER_LABEL[row.provider]} request ${what}${why}. [Run log](${runViewerUrl(policy, row.id)})`;
  const body = `${header}\n\n${quote(clip(row.frozenRequest, 8000, "\n… (request truncated)"))}`;
  return `${markerComment(row.replyMarker)}\n${defangCommands(scrubString(body))}`;
}

function cleanPatch(patch: RequestPatch): RequestPatch {
  const out: Record<string, unknown> = {};
  for (const [k, v] of Object.entries(patch)) if (v !== undefined) out[k] = v;
  return out as RequestPatch;
}

class TickContext {
  readonly start: number;
  rateLimitedUntil: number | null = null;
  readonly summary: TickSummary;
  constructor(
    readonly deps: RouterDeps,
    readonly hooks: LifecycleHooks,
  ) {
    this.start = deps.clock.now();
    this.summary = {
      tickId: deps.tickId,
      claimed: 0,
      processed: 0,
      skippedForBudget: 0,
      budgetExhausted: false,
      transitions: [],
      leaseLost: [],
      errors: [],
      operatorNotices: 0,
      rateLimitedUntil: null,
    };
  }
  now(): number {
    return this.deps.clock.now();
  }
  overBudget(): boolean {
    const over = this.now() - this.start >= this.deps.policy.tickBudgetMs;
    if (over) this.summary.budgetExhausted = true;
    return over;
  }
  get interval(): number {
    return this.hooks.observeIntervalMs ?? 60_000;
  }
  githubBlocked(): boolean {
    return this.rateLimitedUntil !== null && this.rateLimitedUntil > this.now();
  }
  noteRateLimit(e: RateLimitLike): number {
    const at = resetAtMs(e);
    this.rateLimitedUntil = Math.max(this.rateLimitedUntil ?? 0, at);
    this.summary.rateLimitedUntil = this.rateLimitedUntil;
    return at;
  }
  log(event: string, details: Record<string, unknown>): void {
    this.deps.log?.(event, details);
  }
}

class RowWork {
  constructor(
    readonly ctx: TickContext,
    public row: RouterRequest,
    public lease: Lease,
  ) {}

  async advance(patch: RequestPatch): Promise<void> {
    const clean = cleanPatch(patch);
    const now = this.ctx.now();
    const res = await this.ctx.deps.ledger.advance(this.lease, clean, now);
    if (!res.ok) throw new LeaseLost(this.row.id);
    const from = this.row.state;
    this.lease = res.lease;
    this.row = { ...this.row, ...clean, updatedAt: now };
    if (clean.state && clean.state !== from) {
      this.ctx.summary.transitions.push({ requestId: this.row.id, from, to: clean.state });
      this.ctx.log("router.transition", { requestId: this.row.id, from, to: clean.state, reason: this.row.stateReason });
    }
  }

  get adapter(): ProviderAdapter | undefined {
    return this.ctx.deps.providers[this.row.provider];
  }
}

// ---------------------------------------------------------------- tick

export async function tick(deps: RouterDeps, hooks: LifecycleHooks): Promise<TickSummary> {
  const ctx = new TickContext(deps, hooks);
  const claimed = await deps.ledger.claimDue(deps.tickId, ctx.start, deps.policy.leaseMs, hooks.claimLimit ?? 10, deps.policy);
  ctx.summary.claimed = claimed.length;

  for (const { row, lease } of claimed) {
    if (ctx.overBudget()) {
      ctx.summary.skippedForBudget++;
      await deps.ledger.release(lease).catch(() => false);
      continue;
    }
    await processRow(ctx, new RowWork(ctx, row, lease));
  }

  if (!ctx.overBudget()) await sendOperatorNotices(ctx);
  return ctx.summary;
}

async function processRow(ctx: TickContext, w: RowWork): Promise<void> {
  ctx.summary.processed++;
  let lost = false;
  try {
    for (let step = 0; step < 8; step++) {
      if (!ACTIVE_STATES.includes(w.row.state)) break;
      if (w.row.nextAttemptAt > ctx.now()) break;
      if (step > 0 && ctx.overBudget()) break;
      const again = await runStep(ctx, w);
      if (!again) break;
    }
  } catch (e) {
    if (e instanceof LeaseLost) {
      lost = true;
      ctx.summary.leaseLost.push(w.row.id);
      ctx.log("router.lease_lost", { requestId: w.row.id });
    } else {
      lost = await handleRowError(ctx, w, e);
    }
  } finally {
    if (!lost) await ctx.deps.ledger.release(w.lease).catch(() => false);
  }
}

/** Returns true if the lease was lost while recording the error. */
async function handleRowError(ctx: TickContext, w: RowWork, e: unknown): Promise<boolean> {
  try {
    if (isRateLimit(e)) {
      const at = ctx.noteRateLimit(e);
      ctx.log("router.github_rate_limited", { requestId: w.row.id, resetAt: at });
      await w.advance({ nextAttemptAt: Math.max(at, ctx.now() + 1000) });
      return false;
    }
    const message = errMessage(e);
    ctx.summary.errors.push({ requestId: w.row.id, message });
    ctx.log("router.step_error", { requestId: w.row.id, state: w.row.state, message });
    const maxAttempts = ctx.hooks.maxDispatchAttempts ?? 5;
    if (w.row.state === "accepted") {
      const attempts = w.row.attempts + 1;
      if (attempts >= maxAttempts) {
        await finishWithStatus(ctx, w, "failed", `unexpected error before dispatch: ${message}`, true);
        return false;
      }
      await w.advance({ attempts, nextAttemptAt: ctx.now() + backoff(attempts) });
      return false;
    }
    // Other states keep their durable position (dispatching/publishing recover by lookup next time).
    await w.advance({ nextAttemptAt: ctx.now() + ctx.interval });
    return false;
  } catch (inner) {
    if (inner instanceof LeaseLost) {
      ctx.summary.leaseLost.push(w.row.id);
      return true;
    }
    ctx.log("router.error_record_failed", { requestId: w.row.id, message: errMessage(inner) });
    return false;
  }
}

function backoff(attempts: number): number {
  return Math.min(60_000 * 2 ** Math.max(0, attempts - 1), 15 * 60_000);
}

async function runStep(ctx: TickContext, w: RowWork): Promise<boolean> {
  switch (w.row.state) {
    case "accepted":
      return stepAccepted(ctx, w);
    case "dispatching":
      // Found at claim time: a previous tick died around the create call.
      return recoverDispatch(ctx, w, "previous tick stopped during dispatch");
    case "running":
      return stepRunning(ctx, w);
    case "result_ready":
      return stepResultReady(ctx, w);
    case "publishing":
      return stepPublishing(ctx, w);
    default:
      return false;
  }
}

// ---------------------------------------------------------------- accepted / dispatching

async function stepAccepted(ctx: TickContext, w: RowWork): Promise<boolean> {
  const { deps, hooks } = ctx;
  if (ctx.githubBlocked()) {
    await w.advance({ nextAttemptAt: ctx.rateLimitedUntil! });
    return false;
  }
  const freeze = await hooks.freezeCheck(w.row);
  if (cancels(freeze)) {
    return finishWithStatus(ctx, w, "canceled", freeze.reason ?? "source deleted or command removed", false);
  }
  const adapter = w.adapter;
  if (!deps.policy.providerEnabled[w.row.provider]) {
    return finishWithStatus(ctx, w, "failed", "provider disabled", false);
  }
  if (!adapter) {
    return finishWithStatus(ctx, w, "failed", "provider not configured", false);
  }
  const built = await hooks.buildContext(w.row);
  const now = ctx.now();
  const attempts = w.row.attempts + 1;
  // Persist intent BEFORE the remote mutation.
  await w.advance({
    state: "dispatching",
    stateReason: null,
    contextSnapshot: built.snapshot,
    contextTruncated: built.truncated,
    targetSha: built.targetSha,
    watchdogAt: now + deps.policy.watchdogMs,
    attempts,
  });

  let handle: ProviderSessionHandle;
  try {
    handle = await adapter.createSession({
      requestId: w.row.id,
      prompt: built.prompt,
      repoFullName: w.row.repoFullName,
      targetSha: built.targetSha,
      metadata: {
        smolpaws_request_id: w.row.id,
        repo: w.row.repoFullName,
        thread: String(w.row.threadNumber),
        provider: w.row.provider,
      },
    });
  } catch (e) {
    const message = errMessage(e);
    if (isProviderError(e) && !e.ambiguous) {
      if (e.retryable && attempts < (hooks.maxDispatchAttempts ?? 5)) {
        await w.advance({
          state: "accepted",
          stateReason: `retrying dispatch: ${message}`,
          watchdogAt: null,
          nextAttemptAt: ctx.now() + backoff(attempts),
        });
        return false;
      }
      return finishWithStatus(ctx, w, "failed", `provider rejected the session: ${message}`, false);
    }
    // Ambiguous (or unclassified) failure: the provider may have created the session.
    return recoverDispatch(ctx, w, `session create ambiguous: ${message}`);
  }
  return onSession(ctx, w, handle, null);
}

async function onSession(ctx: TickContext, w: RowWork, handle: ProviderSessionHandle, reason: string | null): Promise<boolean> {
  const now = ctx.now();
  await w.advance({
    state: "running",
    stateReason: reason,
    providerSessionId: handle.sessionId,
    providerModel: handle.model,
    dispatchedAt: w.row.dispatchedAt ?? now,
    logKey: runLogKey(w.row.id),
    nextAttemptAt: now + ctx.interval,
  });
  return false;
}

/** Never creates again: find the session by request id, or park as dispatch_unknown. */
async function recoverDispatch(ctx: TickContext, w: RowWork, why: string): Promise<boolean> {
  const adapter = w.adapter;
  let found: ProviderSessionHandle | null = null;
  let detail = "no session found for this request";
  if (!adapter) {
    detail = "provider not configured for recovery";
  } else {
    try {
      found = await adapter.findSessionByRequestId(w.row.id, w.row.createdAt - 5 * 60_000);
    } catch (e) {
      detail = `recovery lookup failed: ${errMessage(e)}`;
    }
  }
  if (found) return onSession(ctx, w, found, `recovered after: ${why}`);
  await w.advance({ state: "dispatch_unknown", stateReason: `${why}; ${detail}`, nextAttemptAt: ctx.now() });
  return false;
}

// ---------------------------------------------------------------- running

async function stepRunning(ctx: TickContext, w: RowWork): Promise<boolean> {
  const { deps } = ctx;
  const adapter = w.adapter;
  const sessionId = w.row.providerSessionId;
  if (!adapter || !sessionId) {
    return finishWithStatus(ctx, w, "failed", adapter ? "running without a session id" : "provider not configured", true);
  }

  let cursor = w.row.logCursor;
  let bytes = w.row.logBytes;
  let obs: ProviderObservation | null = null;
  let pages = 0;
  const maxPages = ctx.hooks.maxPagesPerRow ?? 20;
  try {
    for (;;) {
      obs = await adapter.observe(sessionId, cursor);
      if (obs.rawEvents.length) {
        const r = await deps.logs.append(w.row.id, w.row.provider, obs.rawEvents);
        bytes += r.bytes;
      }
      const nextCursor = obs.nextCursor ?? cursor;
      if (nextCursor !== cursor || obs.rawEvents.length) {
        // Cursor advances only after the events are durably in R2.
        await w.advance({ logCursor: nextCursor, logBytes: bytes, logKey: w.row.logKey ?? runLogKey(w.row.id) });
        cursor = nextCursor;
      }
      pages++;
      if (obs.status === "answered" || obs.status === "waiting" || obs.status === "failed") break;
      if (!obs.hasMore || pages >= maxPages || ctx.overBudget()) break;
    }
  } catch (e) {
    if (e instanceof LeaseLost) throw e;
    if (watchdogExpired(ctx, w)) return watchdog(ctx, w, adapter, sessionId);
    throw e;
  }

  const usageJson = obs.usage ? JSON.stringify(obs.usage) : undefined;
  switch (obs.status) {
    case "answered": {
      const answer = obs.answer?.trim();
      if (!answer) {
        await fullRead(ctx, w, adapter, sessionId);
        return finishWithStatus(ctx, w, "failed", "session ended without an answer to this request", true);
      }
      const full = await fullRead(ctx, w, adapter, sessionId);
      await w.advance({
        state: "result_ready",
        stateReason: full.error ? `full log read failed: ${full.error}` : null,
        resultKind: "answer",
        resultText: clip(scrubString(answer), MAX_RESULT_CHARS),
        usageJson,
        completedAt: ctx.now(),
        nextAttemptAt: ctx.now(),
        ...full.patch,
      });
      return true;
    }
    case "waiting": {
      const question = (obs.question ?? obs.answer ?? "").trim() || "(the agent stopped and is waiting for input)";
      const full = await fullRead(ctx, w, adapter, sessionId);
      await w.advance({
        state: "result_ready",
        stateReason: full.error ? `full log read failed: ${full.error}` : null,
        resultKind: "question",
        resultText: clip(scrubString(question), MAX_RESULT_CHARS),
        usageJson,
        completedAt: ctx.now(),
        nextAttemptAt: ctx.now(),
        ...full.patch,
      });
      return true;
    }
    case "failed": {
      const full = await fullRead(ctx, w, adapter, sessionId);
      if (full.patch.logBytes !== undefined || usageJson) await w.advance({ ...full.patch, usageJson });
      const reason = obs.failureReason ? scrubString(obs.failureReason).slice(0, 300) : null;
      if (reason && /budget/i.test(reason)) {
        // budget_paused is an operator state: the notice goes out through pendingOperatorNotices.
        return finishWithStatus(ctx, w, "budget_paused", reason, false);
      }
      return finishWithStatus(ctx, w, "failed", reason ?? "session failed for an unknown reason", !reason);
    }
    default: {
      if (watchdogExpired(ctx, w)) return watchdog(ctx, w, adapter, sessionId);
      const more = obs.hasMore;
      await w.advance({ nextAttemptAt: more ? ctx.now() : ctx.now() + ctx.interval });
      return false;
    }
  }
}

function watchdogExpired(ctx: TickContext, w: RowWork): boolean {
  return w.row.watchdogAt !== null && ctx.now() >= w.row.watchdogAt;
}

async function watchdog(ctx: TickContext, w: RowWork, adapter: ProviderAdapter, sessionId: string): Promise<boolean> {
  let cancelOutcome = "session canceled";
  try {
    await adapter.cancel(sessionId);
  } catch (e) {
    // The session may still be running and spending; say so in the status and operator notice.
    cancelOutcome = "cancel failed, so the session may still be running";
    ctx.log("router.cancel_failed", { requestId: w.row.id, message: errMessage(e) });
  }
  const full = await fullRead(ctx, w, adapter, sessionId);
  if (full.patch.logBytes !== undefined) await w.advance(full.patch);
  const minutes = Math.round(ctx.deps.policy.watchdogMs / 60_000);
  return finishWithStatus(ctx, w, "failed", `watchdog: no answer within ${minutes} minutes; ${cancelOutcome}`, true);
}

/** Terminal full read into R2. Best effort: the incremental log remains if it fails. */
async function fullRead(
  ctx: TickContext,
  w: RowWork,
  adapter: ProviderAdapter,
  sessionId: string,
): Promise<{ patch: RequestPatch; error?: string }> {
  try {
    const r = await ctx.deps.logs.replaceWithFull(w.row.id, w.row.provider, adapter.fullHistory(sessionId));
    return { patch: { logKey: r.key, logBytes: r.bytes } };
  } catch (e) {
    const error = errMessage(e);
    ctx.log("router.full_log_read_failed", { requestId: w.row.id, message: error });
    return { patch: {}, error };
  }
}

// ---------------------------------------------------------------- publication (outbox)

async function stepResultReady(ctx: TickContext, w: RowWork): Promise<boolean> {
  const { deps } = ctx;
  if (!deps.policy.publishEnabled) {
    // Shadow mode: keep the result, post nothing.
    await w.advance({ nextAttemptAt: ctx.now() + ctx.interval });
    return false;
  }
  if (ctx.githubBlocked()) {
    await w.advance({ nextAttemptAt: ctx.rateLimitedUntil! });
    return false;
  }
  let currentHead: string | null = null;
  if (w.row.threadKind === "pull") {
    const thread = await deps.github.getThread(w.row.repoFullName, w.row.threadNumber);
    currentHead = thread?.headSha ?? null;
  }
  const plan: PublishPlan = {
    publish: "reply",
    final: w.row.resultKind === "question" ? "awaiting_action" : "delivered",
    reason: w.row.resultKind === "question" ? "question_published" : null,
    notify: false,
  };
  // Prepare the reply in D1 BEFORE calling GitHub.
  await w.advance({
    state: "publishing",
    replyBody: buildReplyBody(w.row, deps.policy, currentHead),
    stateReason: encodePlan(plan),
  });
  return publishNow(ctx, w, plan);
}

/** Enter a known final state with ONE attributed status comment (outbox semantics). */
async function finishWithStatus(ctx: TickContext, w: RowWork, final: RequestState, reason: string | null, notify: boolean): Promise<boolean> {
  const plan: PublishPlan = { publish: "status", final, reason, notify };
  if (!ctx.deps.policy.publishEnabled) {
    return finalize(ctx, w, { ...plan, commentDone: true }, null);
  }
  const body = buildStatusBody(w.row, ctx.deps.policy, final, reason);
  if (ctx.githubBlocked()) {
    await w.advance({
      state: "publishing",
      replyBody: body,
      stateReason: encodePlan({ ...plan, notPosted: true }),
      nextAttemptAt: ctx.rateLimitedUntil!,
    });
    return false;
  }
  await w.advance({ state: "publishing", replyBody: body, stateReason: encodePlan(plan) });
  return publishNow(ctx, w, plan);
}

async function stepPublishing(ctx: TickContext, w: RowWork): Promise<boolean> {
  const plan = parsePlan(w.row);
  if (plan.commentDone) {
    return finalize(ctx, w, plan, w.row.replyCommentId !== null ? { id: w.row.replyCommentId, url: w.row.replyUrl ?? "" } : null);
  }
  if (!w.row.replyBody) {
    // Nothing could have been posted without a prepared body.
    if (plan.publish === "reply") {
      await w.advance({ state: "result_ready", stateReason: null, nextAttemptAt: ctx.now() });
      return true;
    }
    return finalize(ctx, w, { ...plan, commentDone: true }, null);
  }
  if (plan.notPosted) {
    if (ctx.githubBlocked() || !ctx.deps.policy.publishEnabled) {
      await w.advance({ nextAttemptAt: ctx.rateLimitedUntil ?? ctx.now() + ctx.interval });
      return false;
    }
    const retry = { ...plan, notPosted: false };
    await w.advance({ stateReason: encodePlan(retry) });
    return publishNow(ctx, w, retry);
  }
  // Found at claim time: a previous tick may or may not have posted.
  return lookupMarker(ctx, w, plan, "previous tick stopped during publication");
}

async function publishNow(ctx: TickContext, w: RowWork, plan: PublishPlan): Promise<boolean> {
  const { github } = ctx.deps;
  // Post by the repository's immutable id: re-resolve its current name so a rename or transfer
  // can never send the reply to whatever repository now holds the old name.
  let repoFullName: string;
  try {
    const repo = await github.getRepositoryById(w.row.repoId);
    if (!repo || repo.id !== w.row.repoId) {
      const reason = `repository ${w.row.repoId} is no longer reachable; nothing posted`;
      return finalize(ctx, w, { ...plan, final: plan.publish === "reply" ? "failed" : plan.final, reason, notify: true, commentDone: true }, null);
    }
    repoFullName = repo.fullName;
  } catch (e) {
    // Nothing was posted yet, so retrying later is safe.
    const at = isRateLimit(e) ? ctx.noteRateLimit(e) : ctx.now() + ctx.interval;
    await w.advance({ stateReason: encodePlan({ ...plan, notPosted: true }), nextAttemptAt: Math.max(at, ctx.now() + 1000) });
    return false;
  }
  let res: { id: number; url: string };
  try {
    res = await github.postIssueComment(repoFullName, w.row.threadNumber, w.row.replyBody!);
  } catch (e) {
    if (isRateLimit(e)) {
      // A rate-limit rejection proves nothing was created.
      const at = ctx.noteRateLimit(e);
      await w.advance({ stateReason: encodePlan({ ...plan, notPosted: true }), nextAttemptAt: Math.max(at, ctx.now() + 1000) });
      return false;
    }
    const message = errMessage(e);
    if (isClearClientError(e)) {
      if (plan.publish === "reply") {
        return finalize(ctx, w, { publish: "reply", final: "failed", reason: `reply rejected by GitHub (${httpStatus(e)}): ${message}`, notify: true, commentDone: true }, null);
      }
      return finalize(ctx, w, { ...plan, reason: `${plan.reason ?? ""}; status comment rejected (${httpStatus(e)})`, commentDone: true }, null);
    }
    return lookupMarker(ctx, w, plan, `post ambiguous: ${message}`);
  }
  return finalize(ctx, w, { ...plan, commentDone: true }, res);
}

async function lookupMarker(ctx: TickContext, w: RowWork, plan: PublishPlan, why: string): Promise<boolean> {
  if (ctx.githubBlocked()) {
    await w.advance({ nextAttemptAt: ctx.rateLimitedUntil! });
    return false;
  }
  // Errors (incl. rate limits) propagate: the row stays in `publishing` and the lookup repeats.
  const comments = await ctx.deps.github.listAuthoredComments(w.row.repoFullName, w.row.threadNumber, ctx.deps.policy.agentGithubId);
  const marker = w.row.replyMarker;
  const hit = comments.find((c) => c.body.includes(marker));
  if (hit) return finalize(ctx, w, { ...plan, commentDone: true }, { id: hit.id, url: hit.url });
  const what = plan.publish === "status" ? ` (status comment for ${plan.final}${plan.reason ? `: ${plan.reason}` : ""})` : "";
  await w.advance({
    state: "delivery_unknown",
    stateReason: `${why}; marker not found among smolpaws comments${what}`,
    nextAttemptAt: ctx.now(),
  });
  return false;
}

/**
 * The final state, with the operator notice (if the plan needs one) queued as
 * `pending:<state>`. The notice goes out through sendOperatorNotices, so a failing
 * notice channel never holds a row (or a concurrency slot) in `publishing`.
 */
async function finalize(ctx: TickContext, w: RowWork, plan: PublishPlan, res: { id: number; url: string } | null): Promise<boolean> {
  const posted: RequestPatch = res ? { replyCommentId: res.id, replyUrl: res.url } : {};
  const queueNotice = plan.notify && w.row.operatorNotified !== plan.final;
  await w.advance({
    state: plan.final,
    stateReason: plan.reason,
    ...posted,
    completedAt: w.row.completedAt ?? ctx.now(),
    operatorNotified: queueNotice ? `pending:${plan.final}` : undefined,
    nextAttemptAt: ctx.now(),
  });
  return false;
}

// ---------------------------------------------------------------- operator notices

async function sendOperatorNotices(ctx: TickContext): Promise<void> {
  const { deps } = ctx;
  let rows: RouterRequest[];
  try {
    rows = await deps.ledger.pendingOperatorNotices(10);
  } catch (e) {
    ctx.log("router.operator_query_failed", { message: errMessage(e) });
    return;
  }
  for (const row of rows) {
    if (ctx.overBudget()) break;
    // Claim first so two concurrent ticks never send the same notice; revert if sending fails.
    if (!(await deps.ledger.markOperatorNotified(row.id, row.state, row.operatorNotified))) continue;
    try {
      await deps.operator.notify(row, row.state, buildOperatorNoticeBody(row, row.state, deps.policy));
      ctx.summary.operatorNotices++;
    } catch (e) {
      ctx.log("router.operator_notify_failed", { requestId: row.id, message: errMessage(e) });
      await deps.ledger.markOperatorNotified(row.id, row.operatorNotified, row.state).catch(() => {});
    }
  }
}
