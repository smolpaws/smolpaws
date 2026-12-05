// In-process fakes of the Claude Managed Agents API and the OpenAI Agents API,
// exposed as `fetch` functions (Request -> Response). They follow the shapes in
// src/managedAgents/providers/API_NOTES.md: real URLs, required headers, request
// validation that returns 400 for bodies the docs say are invalid, opaque
// pagination cursors, and scripted session progress driven by tick().
//
// Usage:
//   const fake = createFakeClaudeApi({ scenario: "answer", answer: "All tests pass." });
//   const adapter = createClaudeManagedAdapter({ apiKey: fake.apiKey, ... }, fake.fetch);
//   await adapter.createSession(...); fake.runToEnd(); await adapter.observe(...);
//
// Behaviour the docs do not pin down (unknown-field rejection, the status code
// for a missing beta header, id formats, some item type literals) is marked
// FAKE-ONLY and should not be read as a statement about the real API.

export type FakeScenario =
  | "answer" // tool use/results, then a final message and a normal end of turn
  | "question" // the agent calls the ask_requester tool and waits
  | "tool_confirmation" // (Claude) a tool call waits for confirmation; (OpenAI) MCP approval
  | "budget" // the spend cap is reached mid-run
  | "error" // the run fails after retries
  | "refusal" // (Claude) the turn ends with stop_reason refusal
  | "terminated" // (Claude) terminal error, session terminated
  | "no_final" // the turn ends with no final answer message
  | "hang"; // stays running forever

export interface RecordedRequest {
  method: string;
  url: string;
  path: string;
  headers: Record<string, string>;
  body: unknown;
}

export interface FaultSpec {
  method?: string;
  /** Substring or regex matched against the path (without query). */
  path?: string | RegExp;
  /** Return this HTTP status (with an API error envelope). */
  status?: number;
  /** Retry-After header value in seconds. */
  retryAfter?: number;
  /** "timeout_after_apply": process the request, then throw a TimeoutError (lost response). */
  behavior?: "status" | "timeout_after_apply" | "timeout_before_apply" | "network_error";
  /** How many matching requests to affect (default 1). */
  times?: number;
}

interface FaultState extends FaultSpec {
  remaining: number;
}

export interface FakeCommonOptions {
  apiKey?: string;
  scenario?: FakeScenario;
  answer?: string;
  question?: string;
  /** Tool use/result pairs before the ending (default 2). */
  toolSteps?: number;
  /** Advance every session one step on each session retrieve (for end-to-end runs). */
  autoTick?: boolean;
  /** Start of the fake clock (ms). */
  startTime?: number;
}

// ------------------------------------------------------------ shared helpers

function json(status: number, body: unknown, headers: Record<string, string> = {}): Response {
  return new Response(JSON.stringify(body), { status, headers: { "content-type": "application/json", ...headers } });
}

function headerMap(h: Headers): Record<string, string> {
  const out: Record<string, string> = {};
  h.forEach((v, k) => {
    out[k.toLowerCase()] = v;
  });
  return out;
}

function b64(obj: unknown): string {
  return Buffer.from(JSON.stringify(obj)).toString("base64url");
}

function unb64<T>(s: string): T | null {
  try {
    return JSON.parse(Buffer.from(s, "base64url").toString("utf8")) as T;
  } catch {
    return null;
  }
}

function isPlainObject(v: unknown): v is Record<string, unknown> {
  return !!v && typeof v === "object" && !Array.isArray(v);
}

function checkMetadata(meta: unknown): string | null {
  if (meta === undefined || meta === null) return null;
  if (!isPlainObject(meta)) return "metadata must be an object";
  const entries = Object.entries(meta);
  if (entries.length > 16) return "metadata: at most 16 pairs";
  for (const [k, v] of entries) {
    if (k.length > 64) return `metadata key too long: ${k.slice(0, 10)}...`;
    if (typeof v !== "string") return `metadata.${k} must be a string`;
    if (v.length > 512) return `metadata.${k} exceeds 512 characters`;
  }
  return null;
}

class Faults {
  private list: FaultState[] = [];
  add(spec: FaultSpec) {
    this.list.push({ ...spec, remaining: spec.times ?? 1 });
  }
  take(method: string, path: string): FaultState | null {
    for (const f of this.list) {
      if (f.remaining <= 0) continue;
      if (f.method && f.method.toUpperCase() !== method) continue;
      if (f.path && !(typeof f.path === "string" ? path.includes(f.path) : f.path.test(path))) continue;
      f.remaining -= 1;
      return f;
    }
    return null;
  }
}

function timeoutError(): Error {
  return new DOMException("The operation was aborted due to timeout", "TimeoutError");
}

async function readRequest(input: RequestInfo | URL, init?: RequestInit): Promise<{ req: Request; body: unknown; raw: string }> {
  const req = new Request(input as RequestInfo, init);
  const raw = req.method === "GET" || req.method === "HEAD" ? "" : await req.text();
  let body: unknown = undefined;
  if (raw) {
    try {
      body = JSON.parse(raw);
    } catch {
      body = Symbol.for("invalid-json");
    }
  }
  return { req, body, raw };
}

// =============================================================== Claude fake

export interface FakeClaudeOptions extends FakeCommonOptions {
  /** agent id -> latest version. Default { agent_test: 3 }. */
  agents?: Record<string, number>;
  environments?: string[];
  model?: string;
}

export interface FakeClaudeSession {
  id: string;
  status: "idle" | "running" | "rescheduling" | "terminated";
  createdAt: string;
  archivedAt: string | null;
  agent: { id: string; version: number };
  environmentId: string;
  metadata: Record<string, string>;
  title: string | null;
  budget: unknown;
  resources: unknown[];
  events: Array<Record<string, unknown>>;
  script: Array<() => void>;
  stopReason: string | null;
  usage: { input_tokens: number; output_tokens: number; list_cost?: { amount: string; currency: string } };
  createBody: unknown;
}

const CLAUDE_BETA = "managed-agents-2026-04-01";
const CLAUDE_CREATE_KEYS = new Set(["agent", "environment_id", "title", "resources", "initial_events", "vault_ids", "budget", "metadata"]);

function claudeError(status: number, type: string, message: string, headers: Record<string, string> = {}): Response {
  return json(status, { type: "error", error: { type, message }, request_id: `req_fake_${Math.random().toString(36).slice(2, 10)}` }, headers);
}

function validateTextContent(content: unknown, where: string): string | null {
  if (!Array.isArray(content) || content.length === 0) return `${where}.content must be a non-empty array`;
  for (const block of content) {
    if (!isPlainObject(block)) return `${where}.content entries must be objects`;
    if (block.type === "text") {
      if (typeof block.text !== "string" || block.text.length < 1) return `${where}.content text must be non-empty`;
    } else if (!["image", "document"].includes(String(block.type))) {
      return `${where}.content type ${String(block.type)} not supported`;
    }
  }
  return null;
}

export function createFakeClaudeApi(opts: FakeClaudeOptions = {}) {
  const apiKey = opts.apiKey ?? "sk-ant-fake-key-000000000000";
  const agents = opts.agents ?? { agent_test: 3 };
  const environments = new Set(opts.environments ?? ["env_test"]);
  const model = opts.model ?? "claude-opus-5-5";
  const sessions = new Map<string, FakeClaudeSession>();
  const requests: RecordedRequest[] = [];
  const faults = new Faults();
  let clock = opts.startTime ?? Date.parse("2026-12-05T10:00:00.000Z");
  let seq = 0;
  let scenario: FakeScenario = opts.scenario ?? "answer";
  let answer = opts.answer ?? "Final answer: the change is correct and the tests pass.";
  let question = opts.question ?? "Which branch should I assess?";
  const toolSteps = opts.toolSteps ?? 2;

  const iso = () => new Date(clock).toISOString();
  const id = (prefix: string) => `${prefix}_fake${String(++seq).padStart(6, "0")}`;

  function emit(s: FakeClaudeSession, ev: Record<string, unknown>): Record<string, unknown> {
    const full = { id: id("sevt"), processed_at: iso(), ...ev };
    s.events.push(full);
    return full;
  }

  function idle(s: FakeClaudeSession, stop: Record<string, unknown>, extra: Record<string, unknown> = {}) {
    emit(s, { type: "session.status_idle", stop_reason: stop, stop_details: null, ...extra });
    s.status = "idle";
    s.stopReason = String(stop.type);
  }

  function addUsage(s: FakeClaudeSession, input: number, output: number) {
    s.usage.input_tokens += input;
    s.usage.output_tokens += output;
    const cents = Math.ceil((s.usage.input_tokens * 4 + s.usage.output_tokens * 20) / 10_000);
    s.usage.list_cost = { amount: String(cents), currency: "USD" };
  }

  function modelTurn(s: FakeClaudeSession, text: string | null, after?: (s: FakeClaudeSession) => void) {
    return () => {
      const start = emit(s, { type: "span.model_request_start" });
      if (text) emit(s, { type: "agent.message", content: [{ type: "text", text }] });
      after?.(s);
      addUsage(s, 1200, 300);
      emit(s, {
        type: "span.model_request_end",
        is_error: false,
        model_request_start_id: start.id,
        model_usage: { input_tokens: 1200, output_tokens: 300, cache_creation_input_tokens: 0, cache_read_input_tokens: 0 },
      });
    };
  }

  function buildScript(s: FakeClaudeSession, sc: FakeScenario): Array<() => void> {
    const steps: Array<() => void> = [];
    for (let i = 0; i < toolSteps; i++) {
      let toolUseId = "";
      steps.push(
        modelTurn(s, i === 0 ? "Let me look at the repository." : null, (ss) => {
          toolUseId = String(
            emit(ss, {
              type: "agent.tool_use",
              name: "bash",
              input: { command: `npm test -- --step ${i}` },
              evaluated_permission: "allow",
              evaluation: { type: "always_allow" },
            }).id,
          );
        }),
      );
      steps.push(() => {
        emit(s, { type: "agent.tool_result", tool_use_id: toolUseId, content: [{ type: "text", text: `step ${i}: ok` }], is_error: false });
      });
    }
    switch (sc) {
      case "answer":
        steps.push(modelTurn(s, answer));
        steps.push(() => idle(s, { type: "end_turn" }));
        break;
      case "no_final":
        steps.push(() => idle(s, { type: "end_turn" }));
        break;
      case "question":
        steps.push(
          modelTurn(s, "I need one detail first.", (ss) => {
            const ev = emit(ss, { type: "agent.custom_tool_use", name: "ask_requester", input: { question } });
            idle(ss, { type: "requires_action", event_ids: [ev.id] });
          }),
        );
        break;
      case "tool_confirmation":
        steps.push(
          modelTurn(s, null, (ss) => {
            const ev = emit(ss, {
              type: "agent.tool_use",
              name: "bash",
              input: { command: "curl https://example.com" },
              evaluated_permission: "ask",
              evaluation: { type: "always_ask" },
            });
            idle(ss, { type: "requires_action", event_ids: [ev.id] });
          }),
        );
        break;
      case "budget":
        steps.push(() => {
          emit(s, { type: "session.thread_status_idle", stop_reason: { type: "budget_reached" } });
          emit(s, { type: "session.usage", ...s.usage, budget: s.budget });
          idle(s, { type: "budget_reached" });
        });
        break;
      case "error":
        steps.push(() => {
          emit(s, { type: "session.error", error: { type: "model_overloaded_error", message: "Overloaded", retry_status: { type: "retrying" } } });
        });
        steps.push(() => {
          emit(s, { type: "session.error", error: { type: "model_overloaded_error", message: "Overloaded", retry_status: { type: "exhausted" } } });
          idle(s, { type: "retries_exhausted" });
        });
        break;
      case "refusal":
        steps.push(() => idle(s, { type: "refusal" }, { stop_details: { type: "refusal", category: "cyber", explanation: null } }));
        break;
      case "terminated":
        steps.push(() => {
          emit(s, { type: "session.error", error: { type: "unknown_error", message: "sandbox lost", retry_status: { type: "terminal" } } });
          emit(s, { type: "session.status_terminated" });
          s.status = "terminated";
        });
        break;
      case "hang":
        break;
    }
    return steps;
  }

  function sessionView(s: FakeClaudeSession) {
    return {
      type: "session",
      id: s.id,
      agent: { type: "agent", id: s.agent.id, version: s.agent.version, name: "SmolPaws fake agent", model: { id: model, speed: "standard" } },
      archived_at: s.archivedAt,
      budget: s.budget ?? null,
      created_at: s.createdAt,
      environment_id: s.environmentId,
      metadata: s.metadata,
      outcome_evaluations: [],
      resources: s.resources,
      stats: { active_seconds: 1, duration_seconds: 2 },
      status: s.status,
      title: s.title,
      updated_at: iso(),
      usage: { ...s.usage },
      vault_ids: [],
    };
  }

  function validateCreate(body: unknown): string | null {
    if (!isPlainObject(body)) return "body must be a JSON object";
    for (const k of Object.keys(body)) if (!CLAUDE_CREATE_KEYS.has(k)) return `${k}: Extra inputs are not permitted`; // FAKE-ONLY strictness
    const agent = body.agent;
    if (typeof agent === "string") {
      if (!agent) return "agent: must not be empty";
    } else if (isPlainObject(agent)) {
      if (agent.type !== "agent" && agent.type !== "agent_with_overrides") return "agent.type must be agent";
      if (typeof agent.id !== "string" || agent.id.length < 1 || agent.id.length > 128) return "agent.id invalid";
      if (agent.version !== undefined && (!Number.isInteger(agent.version) || (agent.version as number) < 1)) return "agent.version must be an integer >= 1";
    } else return "agent: field required";
    if (typeof body.environment_id !== "string" || !body.environment_id) return "environment_id: field required";
    if (body.title !== undefined && body.title !== null && (typeof body.title !== "string" || body.title.length > 500)) return "title: max 500 characters";
    const metaErr = checkMetadata(body.metadata);
    if (metaErr) return metaErr;
    if (body.initial_events !== undefined) {
      if (!Array.isArray(body.initial_events) || body.initial_events.length > 50) return "initial_events: at most 50 events";
      for (const [i, ev] of body.initial_events.entries()) {
        if (!isPlainObject(ev)) return `initial_events[${i}] must be an object`;
        if (ev.type === "user.message") {
          const err = validateTextContent(ev.content, `initial_events[${i}]`);
          if (err) return err;
        } else if (ev.type !== "user.define_outcome") return `initial_events[${i}].type ${String(ev.type)} is not accepted at creation`;
      }
    }
    if (body.budget !== undefined) {
      const b = body.budget;
      if (!isPlainObject(b) || b.type !== "limit" || !isPlainObject(b.max_list_cost)) return "budget must be {type:'limit', max_list_cost}";
      const amt = b.max_list_cost.amount;
      if (typeof amt !== "string" || !/^(0|[1-9]\d*)$/.test(amt) || amt.length > 19 || amt === "0") return "budget.max_list_cost.amount must be a positive integer string in minor units";
      if (b.max_list_cost.currency !== "USD") return "budget.max_list_cost.currency must be USD";
    }
    if (body.resources !== undefined) {
      if (!Array.isArray(body.resources)) return "resources must be an array";
      for (const r of body.resources) {
        if (!isPlainObject(r)) return "resources entries must be objects";
        if (r.type === "github_repository") {
          if (typeof r.url !== "string" || !r.url) return "resources.url required";
          if (r.checkout !== undefined && r.checkout !== null) {
            const c = r.checkout;
            if (!isPlainObject(c)) return "checkout must be an object";
            if (c.type === "commit" && !(typeof c.sha === "string" && /^[0-9a-fA-F]{7,64}$/.test(c.sha))) return "checkout.sha invalid";
            if (c.type !== "commit" && c.type !== "branch") return "checkout.type invalid";
          }
        } else if (r.type !== "file" && r.type !== "memory_store") return `resources type ${String(r.type)} invalid`;
      }
    }
    return null;
  }

  function create(body: Record<string, unknown>): Response {
    const agentRef = body.agent;
    const agentId = typeof agentRef === "string" ? agentRef : String((agentRef as Record<string, unknown>).id);
    if (!(agentId in agents)) return claudeError(404, "not_found_error", `agent ${agentId} not found`);
    const version = typeof agentRef === "string" ? agents[agentId] : Number((agentRef as Record<string, unknown>).version ?? agents[agentId]);
    if (version > agents[agentId]) return claudeError(404, "not_found_error", `agent version ${version} not found`);
    if (!environments.has(String(body.environment_id))) return claudeError(404, "not_found_error", "environment not found");
    const resources = ((body.resources as unknown[]) ?? []).map((r) => {
      const { authorization_token: _t, ...rest } = r as Record<string, unknown>;
      return { id: id("sesrsc"), created_at: iso(), updated_at: iso(), mount_path: "/workspace/repo", ...rest };
    });
    const s: FakeClaudeSession = {
      id: id("sesn"),
      status: "idle",
      createdAt: iso(),
      archivedAt: null,
      agent: { id: agentId, version },
      environmentId: String(body.environment_id),
      metadata: (body.metadata as Record<string, string>) ?? {},
      title: (body.title as string) ?? null,
      budget: body.budget ?? null,
      resources,
      events: [],
      script: [],
      stopReason: null,
      usage: { input_tokens: 0, output_tokens: 0 },
      createBody: body,
    };
    sessions.set(s.id, s);
    const initial = (body.initial_events as Array<Record<string, unknown>>) ?? [];
    if (initial.length) {
      for (const ev of initial) emit(s, { ...ev });
      emit(s, { type: "session.status_running" });
      s.status = "running";
      s.script = buildScript(s, scenario);
    }
    return json(200, sessionView(s));
  }

  function tickSession(s: FakeClaudeSession) {
    if (s.status !== "running") return;
    clock += 1000;
    const step = s.script.shift();
    step?.();
  }

  function tick(n = 1) {
    for (let i = 0; i < n; i++) for (const s of sessions.values()) tickSession(s);
  }

  function runToEnd(limit = 200) {
    for (let i = 0; i < limit; i++) {
      const running = [...sessions.values()].filter((s) => s.status === "running" && s.script.length);
      if (!running.length) return;
      tick();
    }
  }

  function listEvents(s: FakeClaudeSession, q: URLSearchParams): Response {
    const order = q.get("order") ?? "asc";
    if (order !== "asc" && order !== "desc") return claudeError(400, "invalid_request_error", "order must be asc or desc");
    const limitRaw = q.get("limit");
    const limit = limitRaw === null ? 1000 : Number(limitRaw);
    if (!Number.isInteger(limit) || limit < 1 || limit > 1000) return claudeError(400, "invalid_request_error", "limit out of range");
    const types = [...q.getAll("types[]"), ...q.getAll("types")];
    let list = s.events.filter((e) => (types.length ? types.includes(String(e.type)) : true));
    for (const [op, fn] of [
      ["gt", (a: string, b: string) => a > b],
      ["gte", (a: string, b: string) => a >= b],
      ["lt", (a: string, b: string) => a < b],
      ["lte", (a: string, b: string) => a <= b],
    ] as const) {
      const v = q.get(`created_at[${op}]`);
      if (v !== null) {
        if (Number.isNaN(Date.parse(v))) return claudeError(400, "invalid_request_error", `created_at[${op}] must be a date-time`);
        const bound = new Date(v).toISOString();
        list = list.filter((e) => typeof e.processed_at === "string" && fn(e.processed_at, bound));
      }
    }
    if (order === "desc") list = [...list].reverse();
    let offset = 0;
    const page = q.get("page");
    if (page) {
      const tok = page.startsWith("page_") ? unb64<{ o: number; order: string }>(page.slice(5)) : null;
      if (!tok || typeof tok.o !== "number") return claudeError(400, "invalid_request_error", "invalid page cursor");
      if (tok.order !== order) return claudeError(400, "invalid_request_error", "page cursor was created with a different order");
      offset = tok.o;
    }
    const data = list.slice(offset, offset + limit);
    const next = offset + limit < list.length ? `page_${b64({ o: offset + limit, order })}` : null;
    return json(200, { data, next_page: next });
  }

  function sendEvents(s: FakeClaudeSession, body: unknown): Response {
    if (!isPlainObject(body) || !Array.isArray(body.events) || body.events.length === 0) return claudeError(400, "invalid_request_error", "events: field required");
    if (s.archivedAt || s.status === "terminated") return claudeError(400, "invalid_request_error", "session is archived or terminated");
    const settle = new Set(["user.tool_confirmation", "user.tool_result", "user.custom_tool_result", "user.interrupt"]);
    for (const ev of body.events as unknown[]) {
      if (!isPlainObject(ev) || typeof ev.type !== "string") return claudeError(400, "invalid_request_error", "event.type required");
      if ((s.stopReason === "requires_action" || s.stopReason === "budget_reached") && s.status === "idle" && !settle.has(ev.type)) {
        return claudeError(400, "invalid_request_error", `session accepts only ${[...settle].join(", ")} now`);
      }
      if (ev.type === "user.message") {
        const err = validateTextContent(ev.content, "event");
        if (err) return claudeError(400, "invalid_request_error", err);
      }
    }
    const echoed: unknown[] = [];
    for (const ev of body.events as Array<Record<string, unknown>>) {
      clock += 1000;
      if (ev.type === "user.interrupt") {
        if (s.status === "idle" && s.stopReason === "budget_reached") continue; // accepted and ignored
        echoed.push(emit(s, { ...ev }));
        if (s.status === "running") {
          s.script = [];
          idle(s, { type: "end_turn" });
        }
      } else if (ev.type === "user.custom_tool_result" || ev.type === "user.tool_confirmation") {
        echoed.push(emit(s, { ...ev }));
        emit(s, { type: "session.status_running" });
        s.status = "running";
        s.stopReason = null;
        s.script = [modelTurn(s, answer), () => idle(s, { type: "end_turn" })];
      } else if (ev.type === "user.message") {
        echoed.push(emit(s, { ...ev }));
        emit(s, { type: "session.status_running" });
        s.status = "running";
        s.stopReason = null;
        s.script = buildScript(s, "answer");
      } else {
        echoed.push(emit(s, { ...ev }));
      }
    }
    return json(200, { data: echoed });
  }

  function listSessions(q: URLSearchParams): Response {
    const order = q.get("order") ?? "desc";
    const limit = q.get("limit") === null ? 20 : Number(q.get("limit"));
    if (!Number.isInteger(limit) || limit < 1 || limit > 1000) return claudeError(400, "invalid_request_error", "limit out of range");
    let list = [...sessions.values()];
    const agentId = q.get("agent_id");
    if (agentId) list = list.filter((s) => s.agent.id === agentId);
    const agentVersion = q.get("agent_version");
    if (agentVersion && agentId) list = list.filter((s) => String(s.agent.version) === agentVersion);
    if (q.get("include_archived") !== "true") list = list.filter((s) => !s.archivedAt);
    const statuses = [...q.getAll("statuses"), ...q.getAll("statuses[]")];
    if (statuses.length) list = list.filter((s) => statuses.includes(s.status));
    for (const [op, fn] of [
      ["gt", (a: string, b: string) => a > b],
      ["gte", (a: string, b: string) => a >= b],
      ["lt", (a: string, b: string) => a < b],
      ["lte", (a: string, b: string) => a <= b],
    ] as const) {
      const v = q.get(`created_at[${op}]`);
      if (v !== null) {
        if (Number.isNaN(Date.parse(v))) return claudeError(400, "invalid_request_error", "created_at filter must be a date-time");
        const bound = new Date(v).toISOString();
        list = list.filter((s) => fn(s.createdAt, bound));
      }
    }
    list.sort((a, b) => (a.createdAt < b.createdAt ? -1 : a.createdAt > b.createdAt ? 1 : a.id < b.id ? -1 : 1));
    if (order === "desc") list.reverse();
    let offset = 0;
    const page = q.get("page");
    if (page) {
      const tok = page.startsWith("page_") ? unb64<{ o: number; order: string }>(page.slice(5)) : null;
      if (!tok || tok.order !== order) return claudeError(400, "invalid_request_error", "invalid page cursor");
      offset = tok.o;
    }
    const data = list.slice(offset, offset + limit).map(sessionView);
    return json(200, {
      data,
      next_page: offset + limit < list.length ? `page_${b64({ o: offset + limit, order })}` : null,
      prev_page: offset > 0 ? `page_${b64({ o: Math.max(0, offset - limit), order })}` : null,
    });
  }

  async function handle(method: string, url: URL, headers: Record<string, string>, body: unknown): Promise<Response> {
    const auth = headers["x-api-key"] ?? (headers.authorization?.startsWith("Bearer ") ? headers.authorization.slice(7) : undefined);
    if (auth !== apiKey) return claudeError(401, "authentication_error", "invalid x-api-key");
    if (!headers["anthropic-version"]) return claudeError(400, "invalid_request_error", "anthropic-version: header is required");
    const betas = (headers["anthropic-beta"] ?? "").split(",").map((b) => b.trim());
    // FAKE-ONLY: the docs say the header is required; the exact status is not documented.
    if (!betas.includes(CLAUDE_BETA)) return claudeError(400, "invalid_request_error", `this endpoint requires anthropic-beta: ${CLAUDE_BETA}`);
    if (body === Symbol.for("invalid-json")) return claudeError(400, "invalid_request_error", "invalid JSON body");
    if (method === "POST" && body !== undefined && !(headers["content-type"] ?? "").includes("application/json")) {
      return claudeError(400, "invalid_request_error", "content-type must be application/json");
    }
    const path = url.pathname;
    const q = url.searchParams;
    if (path === "/v1/sessions") {
      if (method === "POST") {
        const err = validateCreate(body);
        if (err) return claudeError(400, "invalid_request_error", err);
        return create(body as Record<string, unknown>);
      }
      if (method === "GET") return listSessions(q);
    }
    const m = path.match(/^\/v1\/sessions\/([^/]+)(\/events|\/archive)?$/);
    if (m) {
      const s = sessions.get(decodeURIComponent(m[1]));
      if (!s) return claudeError(404, "not_found_error", "session not found");
      const sub = m[2];
      if (!sub && method === "GET") {
        if (opts.autoTick) tickSession(s);
        return json(200, sessionView(s));
      }
      if (!sub && method === "DELETE") {
        if (s.status === "running") return claudeError(400, "invalid_request_error", "cannot delete a running session");
        sessions.delete(s.id);
        return json(200, { id: s.id, type: "session_deleted" });
      }
      if (sub === "/archive" && method === "POST") {
        if (s.status === "running") return claudeError(400, "invalid_request_error", "cannot archive a running session");
        s.archivedAt = iso();
        return json(200, sessionView(s));
      }
      if (sub === "/events" && method === "GET") return listEvents(s, q);
      if (sub === "/events" && method === "POST") return sendEvents(s, body);
    }
    return claudeError(404, "not_found_error", `no route for ${method} ${path}`);
  }

  const fakeFetch: typeof fetch = async (input, init) => {
    const { req, body } = await readRequest(input, init);
    const url = new URL(req.url);
    const headers = headerMap(req.headers);
    requests.push({ method: req.method, url: req.url, path: url.pathname, headers, body });
    if (url.origin !== "https://api.anthropic.com") return claudeError(404, "not_found_error", `unexpected origin ${url.origin}`);
    const fault = faults.take(req.method, url.pathname);
    if (fault) {
      if (fault.behavior === "network_error") throw new TypeError("fetch failed");
      if (fault.behavior === "timeout_before_apply") throw timeoutError();
      if (fault.behavior === "timeout_after_apply") {
        await handle(req.method, url, headers, body);
        throw timeoutError();
      }
      const status = fault.status ?? 500;
      const type = status === 429 ? "rate_limit_error" : status === 529 ? "overloaded_error" : status >= 500 ? "api_error" : "invalid_request_error";
      return claudeError(status, type, `injected ${status}`, fault.retryAfter !== undefined ? { "retry-after": String(fault.retryAfter) } : {});
    }
    return handle(req.method, url, headers, body);
  };

  return {
    apiKey,
    fetch: fakeFetch,
    sessions,
    requests,
    tick,
    runToEnd,
    inject: (spec: FaultSpec) => faults.add(spec),
    setScenario(next: FakeScenario, extra: { answer?: string; question?: string } = {}) {
      scenario = next;
      if (extra.answer !== undefined) answer = extra.answer;
      if (extra.question !== undefined) question = extra.question;
    },
    advanceClock(ms: number) {
      clock += ms;
    },
  };
}

export type FakeClaudeApi = ReturnType<typeof createFakeClaudeApi>;

// =============================================================== OpenAI fake

export interface FakeOpenAIOptions extends FakeCommonOptions {}

export interface FakeOpenAISession {
  id: string;
  status: "idle" | "in_progress" | "requires_action" | "failed" | "budget_reached";
  createdAt: number;
  metadata: Record<string, string>;
  agent: Record<string, unknown>;
  environment: Record<string, unknown>;
  error: string | null;
  requiredActions: Array<Record<string, unknown>>;
  spendControl: { limit: number | null; consumed: number | null };
  usage: { input_tokens: number; output_tokens: number; total_tokens: number; input_tokens_details: { cached_tokens: number }; output_tokens_details: { reasoning_tokens: number } } | null;
  items: Array<Record<string, unknown>>;
  turns: Array<Record<string, unknown>>;
  script: Array<() => void>;
  createBody: unknown;
}

const OPENAI_CREATE_KEYS = new Set([
  "environment",
  "access_programs",
  "agent",
  "agent_id",
  "input",
  "metadata",
  "prompt_cache_options",
  "review",
  "spend_control",
  "stream",
  "stream_options",
  "vault_ids",
]);
const OPENAI_AGENT_KEYS = new Set(["compaction", "experimental", "instructions", "model", "multi_agent", "reasoning", "service_tier", "text", "tools"]);
const OPENAI_HOSTED_KEYS = new Set([
  "type",
  "environment_id",
  "environment_template_id",
  "container_size",
  "desktop",
  "network",
  "packages",
  "files",
  "setup_commands",
  "plugins",
  "skills",
  "env",
  "capability_directories",
]);

function openaiError(status: number, message: string, type = "invalid_request_error", code: string | null = null, headers: Record<string, string> = {}): Response {
  return json(status, { error: { message, type, param: null, code } }, headers);
}

export function createFakeOpenAIApi(opts: FakeOpenAIOptions = {}) {
  const apiKey = opts.apiKey ?? "sk-proj-fake-key-000000000000";
  const sessions = new Map<string, FakeOpenAISession>();
  const requests: RecordedRequest[] = [];
  const faults = new Faults();
  let clock = opts.startTime ?? Date.parse("2026-12-05T10:00:00.000Z");
  let seq = 0;
  let scenario: FakeScenario = opts.scenario ?? "answer";
  let answer = opts.answer ?? "Final answer: the change is correct and the tests pass.";
  let question = opts.question ?? "Which branch should I assess?";
  const toolSteps = opts.toolSteps ?? 2;
  const nowSec = () => Math.floor(clock / 1000);
  // FAKE-ONLY id formats.
  const id = (prefix: string) => `${prefix}_fake${String(++seq).padStart(6, "0")}`;

  function validateCreate(body: unknown): string | null {
    if (!isPlainObject(body)) return "body must be a JSON object";
    for (const k of Object.keys(body)) if (!OPENAI_CREATE_KEYS.has(k)) return `Unknown parameter: '${k}'.`;
    const env = body.environment;
    if (!isPlainObject(env)) return "Missing required parameter: 'environment'.";
    if (env.type === "openai_hosted") {
      for (const k of Object.keys(env)) if (!OPENAI_HOSTED_KEYS.has(k)) return `Unknown parameter: 'environment.${k}'.`;
      if (env.container_size !== undefined && !["small", "medium", "large"].includes(String(env.container_size))) return "environment.container_size invalid";
      if (env.network !== undefined) {
        const n = env.network;
        if (!isPlainObject(n) || !["enabled", "disabled", "restricted"].includes(String(n.access))) return "environment.network.access invalid";
        if (n.access === "restricted" && !(Array.isArray(n.allowed_domains) && n.allowed_domains.length >= 1)) return "restricted network requires allowed_domains";
      }
    } else if (env.type === "self_hosted") {
      if (typeof env.workspace_directory !== "string") return "environment.workspace_directory required";
    } else if (env.type !== "none") return "environment.type must be one of none, openai_hosted, self_hosted";
    if (body.agent !== undefined) {
      if (!isPlainObject(body.agent)) return "agent must be an object";
      for (const k of Object.keys(body.agent)) if (!OPENAI_AGENT_KEYS.has(k)) return `Unknown parameter: 'agent.${k}'.`;
    }
    if (body.agent_id === undefined && !(isPlainObject(body.agent) && typeof body.agent.model === "string" && body.agent.model)) {
      return "agent.model is required when agent_id is omitted";
    }
    if (body.input !== undefined) {
      if (typeof body.input === "string") {
        if (!body.input) return "input must not be empty";
      } else if (Array.isArray(body.input)) {
        for (const m of body.input) {
          if (!isPlainObject(m) || m.role !== "user" || !Array.isArray(m.content)) return "input messages need role user and content";
        }
      } else return "input must be a string or an array";
    }
    if (env.type === "none" && body.input === undefined) return "input is required when environment.type is none";
    const metaErr = checkMetadata(body.metadata);
    if (metaErr) return metaErr;
    if (body.spend_control !== undefined && body.spend_control !== null) {
      const sc = body.spend_control;
      if (!isPlainObject(sc) || !("limit" in sc)) return "spend_control.limit is required";
      if (sc.limit !== null && !(typeof sc.limit === "number" && Number.isInteger(sc.limit) && sc.limit >= 1)) return "spend_control.limit must be a positive integer (USD cents) or null";
    }
    if (body.stream === true) return "FAKE-ONLY: streaming is not emulated";
    if (body.stream_options !== undefined && body.stream !== true) return "stream_options is only allowed when stream is true";
    return null;
  }

  function sessionView(s: FakeOpenAISession) {
    return {
      id: s.id,
      object: "agent.session",
      agent: s.agent,
      created_at: s.createdAt,
      environment: s.environment,
      error: s.error,
      last_active_at: nowSec(),
      metadata: s.metadata,
      required_actions: s.requiredActions,
      spend_control: s.spendControl,
      status: s.status,
      usage: s.usage,
      vault_ids: [],
    };
  }

  function currentTurn(s: FakeOpenAISession) {
    return s.turns[s.turns.length - 1];
  }

  function addUsage(s: FakeOpenAISession, i: number, o: number) {
    const u = s.usage ?? { input_tokens: 0, output_tokens: 0, total_tokens: 0, input_tokens_details: { cached_tokens: 0 }, output_tokens_details: { reasoning_tokens: 0 } };
    u.input_tokens += i;
    u.output_tokens += o;
    u.total_tokens = u.input_tokens + u.output_tokens;
    s.usage = u;
    if (s.spendControl.consumed !== null) s.spendControl.consumed += Math.ceil((i + o * 4) / 1000);
  }

  function endTurn(s: FakeOpenAISession, status: string, error: { code: string; message: string } | null = null) {
    const t = currentTurn(s);
    t.status = status;
    t.completed_at = nowSec();
    t.error = error;
    t.usage = s.usage;
  }

  function buildScript(s: FakeOpenAISession, sc: FakeScenario): Array<() => void> {
    const steps: Array<() => void> = [];
    const turnId = () => String(currentTurn(s).id);
    // Commentary message appears in_progress, completes on the next tick.
    let commentary: Record<string, unknown> | null = null;
    steps.push(() => {
      currentTurn(s).status = "in_progress";
      currentTurn(s).started_at = nowSec();
      // FAKE-ONLY literal: the reasoning item's type is not shown in the docs excerpt.
      s.items.push({ id: id("rs"), type: "reasoning", summary: [], turn_id: turnId() });
      commentary = { id: id("msg"), type: "message", role: "assistant", status: "in_progress", phase: "commentary", content: [{ type: "output_text", text: "Let me look" }], turn_id: turnId() };
      s.items.push(commentary);
      addUsage(s, 900, 120);
    });
    steps.push(() => {
      if (commentary) {
        commentary.status = "completed";
        commentary.content = [{ type: "output_text", text: "Let me look at the repository." }];
      }
    });
    for (let i = 0; i < toolSteps; i++) {
      steps.push(() => {
        // FAKE-ONLY literal for AgentCommandExecutionItem.
        s.items.push({ id: id("cmd"), type: "command_execution", command: `npm test -- --step ${i}`, status: "completed", exit_code: 0, output: `step ${i}: ok`, turn_id: turnId() });
        addUsage(s, 600, 80);
      });
    }
    switch (sc) {
      case "answer":
        steps.push(() => {
          s.items.push({ id: id("msg"), type: "message", role: "assistant", status: "completed", phase: "final_answer", content: [{ type: "output_text", text: answer }], turn_id: turnId() });
          endTurn(s, "completed");
          s.status = "idle";
        });
        break;
      case "no_final":
        steps.push(() => {
          endTurn(s, "completed");
          s.status = "idle";
        });
        break;
      case "question":
        steps.push(() => {
          const callId = id("call");
          const args = JSON.stringify({ question });
          s.items.push({ id: id("fc"), type: "function_call", name: "ask_requester", arguments: args, call_id: callId, status: "completed", turn_id: turnId() });
          s.requiredActions = [{ type: "function_call", name: "ask_requester", arguments: args, call_id: callId, turn_id: turnId() }];
          currentTurn(s).status = "waiting";
          s.status = "requires_action";
        });
        break;
      case "tool_confirmation":
        steps.push(() => {
          s.requiredActions = [
            { type: "mcp_approval_request", request: { type: "mcp_tool_call", server_label: "github", name: "create_issue", arguments: "{}", message: "Create an issue?" }, request_id: id("req"), turn_id: turnId() },
          ];
          currentTurn(s).status = "waiting";
          s.status = "requires_action";
        });
        break;
      case "budget":
        steps.push(() => {
          if (s.spendControl.limit !== null) s.spendControl.consumed = s.spendControl.limit;
          endTurn(s, "failed", { code: "session_budget_exceeded", message: "The session spend limit was reached." });
          s.status = "budget_reached";
        });
        break;
      case "error":
      case "terminated":
        steps.push(() => {
          endTurn(s, "failed", { code: "sandbox_error", message: "The sandbox stopped unexpectedly." });
          s.status = "failed";
          s.error = "sandbox_error: The sandbox stopped unexpectedly.";
        });
        break;
      case "refusal":
        steps.push(() => {
          endTurn(s, "failed", { code: "cyber_policy", message: "Declined by policy." });
          s.status = "idle";
        });
        break;
      case "hang":
        break;
    }
    return steps;
  }

  function startTurn(s: FakeOpenAISession, input: unknown) {
    const turn = {
      id: id("turn"),
      object: "agent.session.turn",
      agent_id: "agent_inline",
      session_id: s.id,
      subagent_id: null,
      status: "queued",
      created_at: nowSec(),
      started_at: null,
      completed_at: null,
      error: null,
      usage: null,
    };
    s.turns.push(turn);
    const text = typeof input === "string" ? input : JSON.stringify(input);
    s.items.push({ id: id("msg"), type: "message", role: "user", status: "completed", phase: null, content: [{ type: "input_text", text }], turn_id: turn.id });
    s.status = "in_progress";
  }

  function create(body: Record<string, unknown>): Response {
    const sc = body.spend_control as { limit: number | null } | null | undefined;
    const s: FakeOpenAISession = {
      id: id("asess"),
      status: "idle",
      createdAt: nowSec(),
      metadata: (body.metadata as Record<string, string>) ?? {},
      agent: { ...(body.agent as Record<string, unknown>) },
      environment: body.environment as Record<string, unknown>,
      error: null,
      requiredActions: [],
      spendControl: { limit: sc?.limit ?? null, consumed: 0 },
      usage: null,
      items: [],
      turns: [],
      script: [],
      createBody: body,
    };
    sessions.set(s.id, s);
    if (body.input !== undefined) {
      startTurn(s, body.input);
      s.script = buildScript(s, scenario);
    }
    return json(200, sessionView(s));
  }

  function tickSession(s: FakeOpenAISession) {
    if (s.status !== "in_progress") return;
    clock += 1000;
    s.script.shift()?.();
  }

  function tick(n = 1) {
    for (let i = 0; i < n; i++) for (const s of sessions.values()) tickSession(s);
  }

  function runToEnd(limit = 200) {
    for (let i = 0; i < limit; i++) {
      if (![...sessions.values()].some((s) => s.status === "in_progress" && s.script.length)) return;
      tick();
    }
  }

  /** Cursor list: after (id), limit 1..100 default 20, order asc|desc default desc. */
  function cursorList<T extends { id?: unknown }>(all: T[], q: URLSearchParams): Response {
    const order = q.get("order") ?? "desc";
    if (order !== "asc" && order !== "desc") return openaiError(400, "order must be asc or desc");
    const limit = q.get("limit") === null ? 20 : Number(q.get("limit"));
    if (!Number.isInteger(limit) || limit < 1 || limit > 100) return openaiError(400, "limit must be between 1 and 100");
    const list = order === "asc" ? [...all] : [...all].reverse();
    let start = 0;
    const after = q.get("after");
    if (after) {
      const idx = list.findIndex((x) => x.id === after);
      if (idx < 0) return openaiError(400, `after cursor ${after} not found`);
      start = idx + 1;
    }
    const data = list.slice(start, start + limit);
    return json(200, {
      object: "list",
      data,
      first_id: data.length ? data[0].id : null,
      last_id: data.length ? data[data.length - 1].id : null,
      has_more: start + limit < list.length,
    });
  }

  function sendEvents(s: FakeOpenAISession, body: unknown): Response {
    if (!isPlainObject(body) || !Array.isArray(body.events) || !body.events.length) return openaiError(400, "Missing required parameter: 'events'.");
    for (const ev of body.events as Array<Record<string, unknown>>) {
      clock += 1000;
      if (ev.type === "agent.session.input.cancel") {
        const t = currentTurn(s);
        if (t && ["queued", "in_progress", "waiting"].includes(String(t.status))) {
          endTurn(s, "cancelled");
          s.script = [];
          s.requiredActions = [];
          s.status = "idle";
        }
      } else if (ev.type === "agent.session.input.message") {
        if (s.status === "budget_reached") return openaiError(400, "The session budget has been reached.", "invalid_request_error", "session_budget_exceeded");
        startTurn(s, ev.input);
        s.script = buildScript(s, "answer");
      } else {
        return openaiError(400, `Unsupported event type ${String(ev.type)}`);
      }
    }
    return json(200, { object: "list", data: [] });
  }

  async function handle(method: string, url: URL, headers: Record<string, string>, body: unknown): Promise<Response> {
    if (headers.authorization !== `Bearer ${apiKey}`) return openaiError(401, "Incorrect API key provided.", "invalid_request_error", "invalid_api_key");
    // FAKE-ONLY status: the docs say the header is required, not what is returned without it.
    if (!(headers["openai-beta"] ?? "").split(",").map((v) => v.trim()).includes("agents=v1")) {
      return openaiError(400, "The Agents API requires the OpenAI-Beta: agents=v1 header.");
    }
    if (body === Symbol.for("invalid-json")) return openaiError(400, "We could not parse the JSON body of your request.");
    const path = url.pathname;
    const q = url.searchParams;
    if (path === "/v1/agents/sessions") {
      if (method === "POST") {
        const err = validateCreate(body);
        if (err) return openaiError(400, err);
        return create(body as Record<string, unknown>);
      }
      if (method === "GET") {
        let list = [...sessions.values()];
        const agentId = q.get("agent_id");
        if (agentId) list = list.filter((s) => s.agent.id === agentId);
        for (const [k, v] of q.entries()) {
          const mm = k.match(/^metadata\[(.+)\]$/);
          if (mm) list = list.filter((s) => s.metadata[mm[1]] === v);
        }
        list.sort((a, b) => a.createdAt - b.createdAt || (a.id < b.id ? -1 : 1));
        return cursorList(list.map(sessionView), q);
      }
    }
    const m = path.match(/^\/v1\/agents\/sessions\/([^/]+)(\/items|\/turns|\/events)?$/);
    if (m) {
      const s = sessions.get(decodeURIComponent(m[1]));
      if (!s) return openaiError(404, "No session found", "invalid_request_error", "not_found");
      const sub = m[2];
      if (!sub && method === "GET") {
        if (opts.autoTick) tickSession(s);
        return json(200, sessionView(s));
      }
      if (!sub && method === "DELETE") {
        sessions.delete(s.id);
        return json(200, { id: s.id, object: "agent.session.deleted", deleted: true });
      }
      if (sub === "/items" && method === "GET") return cursorList(s.items, q);
      if (sub === "/turns" && method === "GET") return cursorList(s.turns, q);
      if (sub === "/events" && method === "POST") return sendEvents(s, body);
    }
    return openaiError(404, `Invalid URL (${method} ${path})`);
  }

  const fakeFetch: typeof fetch = async (input, init) => {
    const { req, body } = await readRequest(input, init);
    const url = new URL(req.url);
    const headers = headerMap(req.headers);
    requests.push({ method: req.method, url: req.url, path: url.pathname, headers, body });
    if (url.origin !== "https://api.openai.com") return openaiError(404, `unexpected origin ${url.origin}`);
    const fault = faults.take(req.method, url.pathname);
    if (fault) {
      if (fault.behavior === "network_error") throw new TypeError("fetch failed");
      if (fault.behavior === "timeout_before_apply") throw timeoutError();
      if (fault.behavior === "timeout_after_apply") {
        await handle(req.method, url, headers, body);
        throw timeoutError();
      }
      const status = fault.status ?? 500;
      const type = status === 429 ? "rate_limit_exceeded" : status >= 500 ? "server_error" : "invalid_request_error";
      return openaiError(status, `injected ${status}`, type, null, fault.retryAfter !== undefined ? { "retry-after": String(fault.retryAfter) } : {});
    }
    return handle(req.method, url, headers, body);
  };

  return {
    apiKey,
    fetch: fakeFetch,
    sessions,
    requests,
    tick,
    runToEnd,
    inject: (spec: FaultSpec) => faults.add(spec),
    setScenario(next: FakeScenario, extra: { answer?: string; question?: string } = {}) {
      scenario = next;
      if (extra.answer !== undefined) answer = extra.answer;
      if (extra.question !== undefined) question = extra.question;
    },
    advanceClock(ms: number) {
      clock += ms;
    },
  };
}

export type FakeOpenAIApi = ReturnType<typeof createFakeOpenAIApi>;

/**
 * One fetch that routes api.anthropic.com to the Claude fake, api.openai.com to
 * the OpenAI fake, and anything else (e.g. GitHub fakes) to `fallback`.
 */
export function combineFakeFetch(fakes: { claude?: FakeClaudeApi; openai?: FakeOpenAIApi }, fallback?: typeof fetch): typeof fetch {
  return async (input, init) => {
    const url = new URL(input instanceof Request ? input.url : String(input));
    if (url.origin === "https://api.anthropic.com" && fakes.claude) return fakes.claude.fetch(input, init);
    if (url.origin === "https://api.openai.com" && fakes.openai) return fakes.openai.fetch(input, init);
    if (fallback) return fallback(input, init);
    return new Response(JSON.stringify({ error: { message: `no fake for ${url.origin}` } }), { status: 404 });
  };
}
