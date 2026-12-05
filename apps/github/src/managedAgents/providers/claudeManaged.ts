// Claude Managed Agents adapter (beta `managed-agents-2026-04-01`).
//
// One session per router request, referencing a pre-configured agent (pinned
// version when configured) and environment. The request is sent as the single
// `user.message` in `initial_events`, so create and start are one call.
// Facts and sources: ./API_NOTES.md (fetched 2026-12-05).

import {
  ProviderError,
  type ProviderAdapter,
  type ProviderObservation,
  type ProviderSessionHandle,
  type ProviderSessionInput,
} from "../types.js";
import { asRecord, createHttpClient, decodeCursor, encodeCursor, FULL_HISTORY_MAX_PAGES, textOf, type HttpClient } from "./http.js";

export const CLAUDE_DEFAULT_BASE_URL = "https://api.anthropic.com";
export const CLAUDE_BETA = "managed-agents-2026-04-01";
/**
 * The plan specifies the API's normal version header; 2023-06-01 is accepted by
 * the API. The current docs' examples send 2026-10-21; either can be configured.
 */
export const CLAUDE_DEFAULT_ANTHROPIC_VERSION = "2023-06-01";
/** Metadata key the router uses to find a session after an ambiguous create. */
export const REQUEST_ID_METADATA_KEY = "smolpaws_request_id";
/**
 * Name of a custom tool the agent may call to ask the requester a question.
 * This is a SmolPaws convention configured on the agent, not an API feature.
 */
export const CLAUDE_DEFAULT_QUESTION_TOOL = "ask_requester";

const CURSOR_PREFIX = "cma1.";
const MAX_TITLE = 500; // CreateSession `title` maxLength
const MAX_METADATA_PAIRS = 16; // CreateSession: max 16 pairs, keys <=64, values <=512

export interface ClaudeManagedConfig {
  apiKey: string;
  agentId: string;
  /** Pin the agent version (integer >= 1). Omit to use the latest version. */
  agentVersion?: number | string;
  environmentId: string;
  /** Reported model when the session response does not carry one. */
  model?: string;
  /** Hard spend cap per session, in US cents (`budget.max_list_cost.amount`). */
  budget?: { maxListCostCents: number };
  baseUrl?: string;
  anthropicVersion?: string;
  timeoutMs?: number;
  /** Events per page (`limit`). */
  pageSize?: number;
  /** Pages read by one observe() call before returning hasMore=true. */
  maxPagesPerObserve?: number;
  /** Mount the public repository (commit-pinned when targetSha is known). Default true. */
  mountRepository?: boolean;
  questionToolName?: string;
  /** Session-list pages scanned by findSessionByRequestId before giving up. */
  findMaxPages?: number;
}

interface CursorState {
  /** `next_page` token from the previous response, when one was returned. */
  p?: string;
  /** Last emitted event's processed_at. */
  t?: string;
  /** Ids of emitted events whose processed_at equals `t` (dedupe at the boundary). */
  ids?: string[];
}

interface EventPage {
  data?: unknown[];
  next_page?: string | null;
}

interface SessionObject {
  id: string;
  status?: string;
  metadata?: Record<string, string>;
  created_at?: string;
  agent?: { model?: { id?: string } | string; version?: number };
  usage?: Record<string, unknown>;
  budget?: unknown;
}

function int(value: number | string | undefined, name: string): number | undefined {
  if (value === undefined || value === "") return undefined;
  const n = typeof value === "number" ? value : Number(value);
  if (!Number.isInteger(n) || n < 1) throw new Error(`${name} must be an integer >= 1`);
  return n;
}

export function buildClaudeCreateBody(cfg: ClaudeManagedConfig, input: ProviderSessionInput): Record<string, unknown> {
  const version = int(cfg.agentVersion, "CLAUDE_AGENT_VERSION");
  const metadata: Record<string, string> = {};
  for (const [k, v] of Object.entries(input.metadata ?? {})) {
    if (Object.keys(metadata).length >= MAX_METADATA_PAIRS - 1) break;
    if (k.length <= 64) metadata[k] = String(v).slice(0, 512);
  }
  metadata[REQUEST_ID_METADATA_KEY] = input.requestId;

  const body: Record<string, unknown> = {
    agent: version === undefined ? cfg.agentId : { type: "agent", id: cfg.agentId, version },
    environment_id: cfg.environmentId,
    title: `smolpaws ${input.requestId} (${input.repoFullName})`.slice(0, MAX_TITLE),
    metadata,
    initial_events: [{ type: "user.message", content: [{ type: "text", text: input.prompt }] }],
  };
  if (cfg.budget) {
    const cents = cfg.budget.maxListCostCents;
    if (!Number.isInteger(cents) || cents <= 0) throw new Error("Claude budget must be a positive whole number of cents");
    body.budget = { type: "limit", max_list_cost: { amount: String(cents), currency: "USD" } };
  }
  if (cfg.mountRepository !== false && /^[A-Za-z0-9-]+\/[A-Za-z0-9._-]+$/.test(input.repoFullName)) {
    // Public repository: no authorization_token (the router's GitHub token never enters the sandbox).
    const resource: Record<string, unknown> = { type: "github_repository", url: `https://github.com/${input.repoFullName}` };
    if (input.targetSha && /^[0-9a-fA-F]{7,64}$/.test(input.targetSha)) {
      resource.checkout = { type: "commit", sha: input.targetSha };
    }
    body.resources = [resource];
  }
  return body;
}

function modelOf(session: SessionObject, fallback: string): string {
  const m = session.agent?.model;
  if (typeof m === "string") return m;
  if (m && typeof m.id === "string") return m.id;
  return fallback;
}

/** Classify the session from its status plus the newest events (newest first). */
export function classifyClaude(
  status: string | undefined,
  tailNewestFirst: Array<Record<string, unknown>>,
  questionToolName: string,
): Pick<ProviderObservation, "status" | "answer" | "question" | "failureReason"> {
  if (status === "running" || status === "rescheduling") return { status: "running" };

  // Events newer than the latest user.message belong to the current request.
  const current: Array<Record<string, unknown>> = [];
  let sawUserMessage = false;
  for (const ev of tailNewestFirst) {
    if (ev.type === "user.message") {
      sawUserMessage = true;
      break;
    }
    current.push(ev);
  }
  const latestIdle = current.find((e) => e.type === "session.status_idle");
  const latestStatusEvent = current.find((e) => typeof e.type === "string" && (e.type as string).startsWith("session.status_"));
  const lastMessage = current.find((e) => e.type === "agent.message");
  const lastError = current.find((e) => e.type === "session.error");
  const errorText = (() => {
    const err = asRecord(lastError?.error);
    return typeof err.message === "string" ? `${err.type ?? "error"}: ${err.message}` : typeof err.type === "string" ? err.type : undefined;
  })();

  if (status === "terminated") {
    return { status: "failed", failureReason: `terminated${errorText ? `: ${errorText}` : ""}` };
  }
  if (status !== "idle") return { status: "running" };
  if (!sawUserMessage && tailNewestFirst.length === 0) return { status: "created" };
  // The queryable status can flip to idle before/after the idle event is listed.
  if (!latestIdle || latestStatusEvent !== latestIdle) return { status: "running" };

  const stop = asRecord(latestIdle.stop_reason);
  // An interrupted turn also ends with end_turn; a later interrupt means canceled.
  if (current.some((e) => e.type === "user.interrupt") && stop.type === "end_turn") {
    return { status: "failed", failureReason: "interrupted" };
  }
  switch (stop.type) {
    case "end_turn": {
      // The answer must come from the final model request: an agent.message
      // older than the latest tool call is commentary, not a final answer.
      const toolTypes = new Set(["agent.tool_use", "agent.tool_result", "agent.mcp_tool_use", "agent.mcp_tool_result", "agent.custom_tool_use"]);
      const msgIdx = lastMessage ? current.indexOf(lastMessage) : -1;
      const toolIdx = current.findIndex((e) => toolTypes.has(String(e.type)));
      const final = msgIdx >= 0 && (toolIdx < 0 || msgIdx < toolIdx) ? lastMessage : undefined;
      const answer = final ? textOf(final.content).trim() : "";
      if (!answer) return { status: "failed", failureReason: "turn ended without a final agent message" };
      return { status: "answered", answer };
    }
    case "requires_action": {
      const ids = Array.isArray(stop.event_ids) ? (stop.event_ids as unknown[]).map(String) : [];
      const blocking = current.filter((e) => ids.includes(String(e.id)));
      const ask = blocking.find((e) => e.type === "agent.custom_tool_use" && e.name === questionToolName);
      if (ask) {
        const input = asRecord(ask.input);
        const q = typeof input.question === "string" ? input.question : JSON.stringify(ask.input ?? {});
        return { status: "waiting", question: q };
      }
      const names = blocking.map((e) => `${e.type}${typeof e.name === "string" ? ` ${e.name}` : ""}`);
      return {
        status: "waiting",
        question: `The agent is waiting for an action from the router: ${names.join(", ") || `events ${ids.join(", ")}`}`,
      };
    }
    case "budget_reached":
      return { status: "failed", failureReason: "budget_reached: session paused at its spend cap" };
    case "retries_exhausted":
      return { status: "failed", failureReason: `retries_exhausted${errorText ? `: ${errorText}` : ""}` };
    case "refusal": {
      const details = asRecord(latestIdle.stop_details);
      return { status: "failed", failureReason: `refusal${details.category ? ` (${details.category})` : ""}` };
    }
    default:
      return { status: "failed", failureReason: `idle with unknown stop_reason ${String(stop.type)}` };
  }
}

export function createClaudeManagedAdapter(cfg: ClaudeManagedConfig, fetcher: typeof fetch = fetch): ProviderAdapter {
  if (!cfg.apiKey || !cfg.agentId || !cfg.environmentId) throw new Error("Claude adapter needs apiKey, agentId and environmentId");
  int(cfg.agentVersion, "CLAUDE_AGENT_VERSION");
  const pageSize = cfg.pageSize ?? 100;
  const maxPages = cfg.maxPagesPerObserve ?? 5;
  const questionTool = cfg.questionToolName ?? CLAUDE_DEFAULT_QUESTION_TOOL;
  const http: HttpClient = createHttpClient({
    provider: "claude",
    baseUrl: cfg.baseUrl ?? CLAUDE_DEFAULT_BASE_URL,
    headers: {
      "x-api-key": cfg.apiKey,
      "anthropic-version": cfg.anthropicVersion ?? CLAUDE_DEFAULT_ANTHROPIC_VERSION,
      "anthropic-beta": CLAUDE_BETA,
    },
    secrets: [cfg.apiKey],
    fetcher: (input, init) => fetcher(input, init),
    timeoutMs: cfg.timeoutMs ?? 20_000,
  });
  const sessionPath = (id: string) => `/v1/sessions/${encodeURIComponent(id)}`;

  async function listEvents(sessionId: string, params: Record<string, string>): Promise<EventPage> {
    const q = new URLSearchParams(params);
    const res = await http.request<EventPage>("list events", "read", "GET", `${sessionPath(sessionId)}/events`, q);
    return res.body ?? {};
  }

  async function retrieve(sessionId: string): Promise<SessionObject> {
    return (await http.request<SessionObject>("retrieve session", "read", "GET", sessionPath(sessionId))).body;
  }

  /** Newest events, newest first, back to (and including) the latest user.message. */
  async function tail(sessionId: string): Promise<Array<Record<string, unknown>>> {
    const out: Array<Record<string, unknown>> = [];
    let page: string | undefined;
    for (let i = 0; i < 5; i++) {
      const params: Record<string, string> = { order: "desc", limit: "50" };
      if (page) params.page = page;
      const res = await listEvents(sessionId, params);
      const data = (res.data ?? []).map(asRecord);
      out.push(...data);
      if (data.some((e) => e.type === "user.message") || !res.next_page) break;
      page = res.next_page;
    }
    return out;
  }

  return {
    provider: "claude",

    async createSession(input) {
      const body = buildClaudeCreateBody(cfg, input);
      const res = await http.request<SessionObject>("create session", "create", "POST", "/v1/sessions", undefined, body);
      if (!res.body || typeof res.body.id !== "string") {
        throw new ProviderError("claude create session returned no session id", true, true, res.status);
      }
      return { sessionId: res.body.id, model: modelOf(res.body, cfg.model ?? `agent:${cfg.agentId}`) };
    },

    async findSessionByRequestId(requestId, createdAfter) {
      // ListSessions has no metadata filter; filter by agent and creation time,
      // then match metadata client-side.
      const since = new Date(Math.max(0, createdAfter - 5 * 60_000)).toISOString();
      let page: string | undefined;
      const limitPages = cfg.findMaxPages ?? 10;
      for (let i = 0; i < limitPages; i++) {
        const q = new URLSearchParams({
          agent_id: cfg.agentId,
          "created_at[gte]": since,
          include_archived: "true",
          order: "asc",
          limit: "100",
        });
        if (page) q.set("page", page);
        const res = await http.request<{ data?: SessionObject[]; next_page?: string | null }>("list sessions", "read", "GET", "/v1/sessions", q);
        for (const s of res.body?.data ?? []) {
          if (s.metadata?.[REQUEST_ID_METADATA_KEY] === requestId) {
            return { sessionId: s.id, model: modelOf(s, cfg.model ?? `agent:${cfg.agentId}`) };
          }
        }
        if (!res.body?.next_page) return null;
        page = res.body.next_page;
      }
      throw new ProviderError(`claude session search for ${requestId} exceeded ${limitPages} pages`, true, false);
    },

    async observe(sessionId, cursor): Promise<ProviderObservation> {
      const state: CursorState = (cursor ? decodeCursor<CursorState>(CURSOR_PREFIX, cursor) : null) ?? {};
      if (cursor && !decodeCursor<CursorState>(CURSOR_PREFIX, cursor)) {
        throw new ProviderError("claude observe: unrecognised cursor", false, false);
      }
      const session = await retrieve(sessionId);

      const rawEvents: unknown[] = [];
      let t = state.t;
      let ids = new Set(state.ids ?? []);
      let page = state.p;
      let hasMore = false;
      let blocked = false;
      for (let i = 0; i < maxPages; i++) {
        const params: Record<string, string> = { order: "asc", limit: String(pageSize) };
        if (page) params.page = page;
        else if (t) params["created_at[gte]"] = t;
        let res: EventPage;
        try {
          res = await listEvents(sessionId, params);
        } catch (error) {
          // A stale page token falls back to the timestamp boundary.
          if (page && error instanceof ProviderError && error.status === 400 && t) {
            page = undefined;
            i--;
            continue;
          }
          throw error;
        }
        for (const raw of res.data ?? []) {
          const ev = asRecord(raw);
          const at = typeof ev.processed_at === "string" ? ev.processed_at : null;
          if (!at) {
            // Queued, not yet processed: stop here and pick it up later.
            blocked = true;
            break;
          }
          const id = String(ev.id ?? "");
          if (t && at < t) continue;
          if (t && at === t && ids.has(id)) continue;
          rawEvents.push(raw);
          if (at !== t) {
            t = at;
            ids = new Set();
          }
          ids.add(id);
        }
        if (blocked) {
          page = undefined;
          break;
        }
        page = res.next_page ?? undefined;
        if (!page) break;
        if (i === maxPages - 1) hasMore = true;
      }

      const next: CursorState = {};
      if (page && !blocked) next.p = page;
      if (t) {
        next.t = t;
        next.ids = [...ids];
      }
      const nextCursor = next.p || next.t ? encodeCursor(CURSOR_PREFIX, next) : cursor;

      let cls: ReturnType<typeof classifyClaude>;
      if (session.status === "running" || session.status === "rescheduling") cls = { status: "running" };
      else cls = classifyClaude(session.status, await tail(sessionId), questionTool);

      const obs: ProviderObservation = { ...cls, rawEvents, nextCursor, hasMore };
      if (session.usage) obs.usage = { ...session.usage, ...(session.budget ? { budget: session.budget } : {}) };
      return obs;
    },

    async *fullHistory(sessionId) {
      let page: string | undefined;
      let pages = 0;
      do {
        // Bounded per invocation (Workers subrequest limits). Past the cap the caller keeps
        // the incremental log it already captured page by page.
        if (++pages > FULL_HISTORY_MAX_PAGES) {
          throw new ProviderError(`full history exceeds ${FULL_HISTORY_MAX_PAGES} pages`, false, false);
        }
        const params: Record<string, string> = { order: "asc", limit: String(pageSize) };
        if (page) params.page = page;
        const res = await listEvents(sessionId, params);
        const data = res.data ?? [];
        if (data.length) yield data;
        page = res.next_page ?? undefined;
      } while (page);
    },

    async cancel(sessionId) {
      // Non-destructive stop: interrupt the turn and keep the session (history,
      // sandbox) for later continuation. Archive/delete are never called here.
      await http.request("interrupt session", "mutate", "POST", `${sessionPath(sessionId)}/events`, undefined, {
        events: [{ type: "user.interrupt" }],
      });
    },
  } satisfies ProviderAdapter & { provider: "claude" };
}

export type { ProviderSessionHandle };
