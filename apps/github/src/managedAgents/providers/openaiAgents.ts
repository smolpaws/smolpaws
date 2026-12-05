// OpenAI Agents API adapter (`OpenAI-Beta: agents=v1`).
//
// One session per router request: POST /v1/agents/sessions with an inline agent
// (pinned model), an openai_hosted environment, the request as `input` and
// metadata {smolpaws_request_id}. Progress is read from the session, its root
// turns and its saved items. Facts and sources: ./API_NOTES.md (fetched 2026-12-05).

import {
  ProviderError,
  type ProviderAdapter,
  type ProviderObservation,
  type ProviderSessionInput,
} from "../types.js";
import { asRecord, createHttpClient, decodeCursor, encodeCursor, FULL_HISTORY_MAX_PAGES, textOf, type HttpClient } from "./http.js";
import { REQUEST_ID_METADATA_KEY } from "./claudeManaged.js";

export const OPENAI_DEFAULT_BASE_URL = "https://api.openai.com";
export const OPENAI_BETA = "agents=v1";
/** Function tool the agent may call to ask the requester a question (SmolPaws convention, not an API feature). */
export const OPENAI_DEFAULT_QUESTION_TOOL = "ask_requester";
/**
 * UNVERIFIED: the docs document `Idempotency-Key` on POST .../events only, not on
 * session create. Off by default; recovery after an ambiguous create relies on
 * the metadata filter instead.
 */
export const OPENAI_SEND_IDEMPOTENCY_KEY_ON_CREATE = false;

const CURSOR_PREFIX = "oai1.";
const MAX_METADATA_PAIRS = 16;
const PAGE_LIMIT_MAX = 100; // items/turns/sessions list: limit 1..100

export interface OpenAIAgentsConfig {
  apiKey: string;
  /** Pinned model, e.g. the value of OPENAI_AGENTS_MODEL. */
  model: string;
  /** Environment object; defaults to `{ type: "openai_hosted" }`. */
  environment?: Record<string, unknown>;
  instructions?: string;
  /** Per-session limits. `spendLimitCents` maps to `spend_control.limit` (USD cents). */
  limits?: { spendLimitCents?: number };
  /** `agent.reasoning.effort`, when set. */
  reasoningEffort?: string;
  baseUrl?: string;
  timeoutMs?: number;
  pageSize?: number;
  maxPagesPerObserve?: number;
  questionToolName?: string;
  findMaxPages?: number;
}

interface ListPage<T> {
  object?: string;
  data?: T[];
  first_id?: string | null;
  last_id?: string | null;
  has_more?: boolean;
}

interface AgentSession {
  id: string;
  object?: string;
  status?: string;
  error?: string | null;
  created_at?: number;
  metadata?: Record<string, string>;
  agent?: { model?: string };
  required_actions?: Array<Record<string, unknown>>;
  spend_control?: { limit: number | null; consumed: number | null };
  usage?: Record<string, unknown> | null;
}

interface Turn {
  id: string;
  status?: string;
  subagent_id?: string | null;
  error?: { code?: string; message?: string } | null;
  usage?: Record<string, unknown> | null;
}

interface CursorState {
  /** Id of the last emitted item (`after`). */
  a?: string;
}

export function buildOpenAICreateBody(cfg: OpenAIAgentsConfig, input: ProviderSessionInput): Record<string, unknown> {
  const metadata: Record<string, string> = {};
  for (const [k, v] of Object.entries(input.metadata ?? {})) {
    if (Object.keys(metadata).length >= MAX_METADATA_PAIRS - 1) break;
    if (k.length <= 64) metadata[k] = String(v).slice(0, 512);
  }
  metadata[REQUEST_ID_METADATA_KEY] = input.requestId;
  const agent: Record<string, unknown> = { model: cfg.model };
  if (cfg.instructions) agent.instructions = cfg.instructions;
  if (cfg.reasoningEffort) agent.reasoning = { effort: cfg.reasoningEffort };
  const body: Record<string, unknown> = {
    agent,
    environment: cfg.environment ?? { type: "openai_hosted" },
    input: input.prompt,
    metadata,
  };
  const cents = cfg.limits?.spendLimitCents;
  if (cents !== undefined) {
    if (!Number.isInteger(cents) || cents <= 0) throw new Error("OpenAI spend limit must be a positive whole number of cents");
    body.spend_control = { limit: cents };
  }
  return body;
}

function describeRequiredAction(action: Record<string, unknown>, questionTool: string): string {
  if (action.type === "function_call") {
    if (action.name === questionTool) {
      try {
        const args = asRecord(JSON.parse(String(action.arguments ?? "{}")));
        if (typeof args.question === "string") return args.question;
      } catch {
        // fall through
      }
      return String(action.arguments ?? "");
    }
    return `The agent is waiting for the result of function ${String(action.name)}`;
  }
  if (action.type === "mcp_approval_request") {
    const req = asRecord(action.request);
    return `The agent asks to approve MCP tool ${String(req.server_label ?? "")}/${String(req.name ?? "")}${req.message ? `: ${String(req.message)}` : ""}`;
  }
  if (action.type === "computer_use_approval_request") return "The agent asks to approve a computer-use action";
  if (action.type === "environment_connection") return `The session needs environment ${String(action.environment_id)} to reconnect`;
  return `The agent is waiting on ${String(action.type)}`;
}

function finalAnswerFor(turnId: string, itemsNewestFirst: Array<Record<string, unknown>>): string | null {
  const assistant = itemsNewestFirst.filter(
    (i) => i.type === "message" && i.role === "assistant" && i.turn_id === turnId && i.status !== "in_progress",
  );
  const final = assistant.find((i) => i.phase === "final_answer");
  const pick = final ?? assistant.find((i) => i.phase === undefined || i.phase === null);
  if (!pick) return null;
  const text = textOf(pick.content).trim();
  return text || null;
}

export function createOpenAIAgentsAdapter(cfg: OpenAIAgentsConfig, fetcher: typeof fetch = fetch): ProviderAdapter {
  if (!cfg.apiKey || !cfg.model) throw new Error("OpenAI adapter needs apiKey and model");
  const pageSize = Math.min(cfg.pageSize ?? PAGE_LIMIT_MAX, PAGE_LIMIT_MAX);
  const maxPages = cfg.maxPagesPerObserve ?? 5;
  const questionTool = cfg.questionToolName ?? OPENAI_DEFAULT_QUESTION_TOOL;
  const http: HttpClient = createHttpClient({
    provider: "codex",
    baseUrl: cfg.baseUrl ?? OPENAI_DEFAULT_BASE_URL,
    headers: { authorization: `Bearer ${cfg.apiKey}`, "openai-beta": OPENAI_BETA },
    secrets: [cfg.apiKey],
    fetcher: (input, init) => fetcher(input, init),
    timeoutMs: cfg.timeoutMs ?? 20_000,
  });
  const sessionPath = (id: string) => `/v1/agents/sessions/${encodeURIComponent(id)}`;

  async function listItems(sessionId: string, params: Record<string, string>): Promise<ListPage<unknown>> {
    const res = await http.request<ListPage<unknown>>("list items", "read", "GET", `${sessionPath(sessionId)}/items`, new URLSearchParams(params));
    return res.body ?? {};
  }

  async function classify(session: AgentSession, sessionId: string): Promise<Pick<ProviderObservation, "status" | "answer" | "question" | "failureReason">> {
    switch (session.status) {
      case "in_progress":
        return { status: "running" };
      case "requires_action": {
        const actions = session.required_actions ?? [];
        const ask = actions.find((a) => a.type === "function_call" && a.name === questionTool) ?? actions[0];
        return { status: "waiting", question: ask ? describeRequiredAction(ask, questionTool) : "The agent is waiting for input" };
      }
      case "budget_reached":
        return { status: "failed", failureReason: "budget_reached: session spend limit reached" };
      case "failed":
        return { status: "failed", failureReason: `failed${session.error ? `: ${session.error}` : ""}` };
      case "idle":
        break;
      default:
        return { status: "running" };
    }
    // Idle alone is not success: check the latest root turn's terminal state.
    const turns = await http.request<ListPage<Turn>>(
      "list turns",
      "read",
      "GET",
      `${sessionPath(sessionId)}/turns`,
      new URLSearchParams({ order: "desc", limit: "5" }),
    );
    const turn = (turns.body?.data ?? []).find((t) => !t.subagent_id);
    if (!turn) return { status: "created" };
    switch (turn.status) {
      case "completed": {
        const tail = await listItems(sessionId, { order: "desc", limit: String(PAGE_LIMIT_MAX) });
        const answer = finalAnswerFor(turn.id, (tail.data ?? []).map(asRecord));
        if (!answer) return { status: "failed", failureReason: "turn completed without a final answer message" };
        return { status: "answered", answer };
      }
      case "failed": {
        const code = turn.error?.code ?? "unknown";
        const msg = turn.error?.message ? `: ${turn.error.message}` : "";
        if (code === "session_budget_exceeded") return { status: "failed", failureReason: `budget_exceeded${msg}` };
        return { status: "failed", failureReason: `${code}${msg}` };
      }
      case "cancelled":
        return { status: "failed", failureReason: "cancelled" };
      default:
        return { status: "running" };
    }
  }

  return {
    provider: "codex",

    async createSession(input) {
      const body = buildOpenAICreateBody(cfg, input);
      const headers = OPENAI_SEND_IDEMPOTENCY_KEY_ON_CREATE ? { "idempotency-key": `smolpaws-${input.requestId}` } : undefined;
      const res = await http.request<AgentSession>("create session", "create", "POST", "/v1/agents/sessions", undefined, body, headers);
      if (!res.body || typeof res.body.id !== "string") {
        throw new ProviderError("codex create session returned no session id", true, true, res.status);
      }
      return { sessionId: res.body.id, model: res.body.agent?.model ?? cfg.model };
    },

    async findSessionByRequestId(requestId, createdAfter) {
      const sinceSec = Math.floor(createdAfter / 1000) - 300;
      let after: string | undefined;
      const limitPages = cfg.findMaxPages ?? 10;
      for (let i = 0; i < limitPages; i++) {
        const q = new URLSearchParams({ limit: String(PAGE_LIMIT_MAX), order: "desc" });
        q.set(`metadata[${REQUEST_ID_METADATA_KEY}]`, requestId);
        if (after) q.set("after", after);
        const res = await http.request<ListPage<AgentSession>>("list sessions", "read", "GET", "/v1/agents/sessions", q);
        const data = res.body?.data ?? [];
        for (const s of data) {
          // Double-check client-side in case the filter is ignored.
          if (s.metadata?.[REQUEST_ID_METADATA_KEY] === requestId && (s.created_at ?? Infinity) >= sinceSec) {
            return { sessionId: s.id, model: s.agent?.model ?? cfg.model };
          }
        }
        const oldest = data[data.length - 1]?.created_at;
        if (!res.body?.has_more || !res.body.last_id || (oldest !== undefined && oldest < sinceSec)) return null;
        after = res.body.last_id;
      }
      throw new ProviderError(`codex session search for ${requestId} exceeded ${limitPages} pages`, true, false);
    },

    async observe(sessionId, cursor) {
      let state: CursorState = {};
      if (cursor) {
        const decoded = decodeCursor<CursorState>(CURSOR_PREFIX, cursor);
        if (!decoded) throw new ProviderError("codex observe: unrecognised cursor", false, false);
        state = decoded;
      }
      const session = (await http.request<AgentSession>("retrieve session", "read", "GET", sessionPath(sessionId))).body;

      const rawEvents: unknown[] = [];
      let after = state.a;
      let hasMore = false;
      for (let i = 0; i < maxPages; i++) {
        const params: Record<string, string> = { order: "asc", limit: String(pageSize) };
        if (after) params.after = after;
        const page = await listItems(sessionId, params);
        let blocked = false;
        for (const raw of page.data ?? []) {
          const item = asRecord(raw);
          // Not final yet: stop so the completed version is logged later.
          if (item.status === "in_progress" || typeof item.id !== "string") {
            blocked = true;
            break;
          }
          rawEvents.push(raw);
          after = item.id;
        }
        if (blocked || !page.has_more) break;
        if (i === maxPages - 1) hasMore = true;
      }
      const nextCursor = after ? encodeCursor(CURSOR_PREFIX, { a: after }) : cursor;

      const cls = await classify(session, sessionId);
      const obs: ProviderObservation = { ...cls, rawEvents, nextCursor, hasMore };
      if (session.usage || session.spend_control) {
        obs.usage = { ...(session.usage ?? {}), ...(session.spend_control ? { spend_control: session.spend_control } : {}) };
      }
      return obs;
    },

    async *fullHistory(sessionId) {
      let after: string | undefined;
      let pages = 0;
      for (;;) {
        // Bounded per invocation; past the cap the incremental log stands.
        if (++pages > FULL_HISTORY_MAX_PAGES) {
          throw new ProviderError(`full history exceeds ${FULL_HISTORY_MAX_PAGES} pages`, false, false);
        }
        const params: Record<string, string> = { order: "asc", limit: String(pageSize) };
        if (after) params.after = after;
        const page = await listItems(sessionId, params);
        const data = page.data ?? [];
        if (data.length) yield data;
        const last = page.last_id ?? (asRecord(data[data.length - 1]).id as string | undefined);
        if (!page.has_more || !last) return;
        after = last;
      }
    },

    async cancel(sessionId) {
      // Cancels the active turn and keeps the session for later continuation.
      await http.request("cancel turn", "mutate", "POST", `${sessionPath(sessionId)}/events`, undefined, {
        events: [{ type: "agent.session.input.cancel" }],
      });
    },
  };
}
