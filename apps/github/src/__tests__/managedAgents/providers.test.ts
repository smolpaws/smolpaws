import assert from "node:assert/strict";
import test from "node:test";
import { ProviderError, type ProviderAdapter, type ProviderObservation, type ProviderSessionInput } from "../../managedAgents/types.js";
import { createClaudeManagedAdapter, type ClaudeManagedConfig } from "../../managedAgents/providers/claudeManaged.js";
import { createOpenAIAgentsAdapter, type OpenAIAgentsConfig } from "../../managedAgents/providers/openaiAgents.js";
import { createProviders, ProviderHttpError } from "../../managedAgents/providers/index.js";
import { parseRetryAfter, redact } from "../../managedAgents/providers/http.js";
import {
  combineFakeFetch,
  createFakeClaudeApi,
  createFakeOpenAIApi,
  type FakeClaudeOptions,
  type FakeOpenAIOptions,
  type FakeScenario,
} from "../fakes/fakeProviders.js";

const SHA = "0123456789abcdef0123456789abcdef01234567";

function input(requestId = "req_1", prompt = "@smolpaws claude: does the parser handle CRLF?"): ProviderSessionInput {
  return {
    requestId,
    prompt,
    repoFullName: "smolpaws/fixture",
    targetSha: SHA,
    metadata: { repo: "smolpaws/fixture", thread: "12" },
  };
}

function claudeSetup(fakeOpts: FakeClaudeOptions = {}, cfg: Partial<ClaudeManagedConfig> = {}) {
  const fake = createFakeClaudeApi(fakeOpts);
  const adapter = createClaudeManagedAdapter(
    { apiKey: fake.apiKey, agentId: "agent_test", environmentId: "env_test", ...cfg },
    fake.fetch,
  );
  return { fake, adapter };
}

function openaiSetup(fakeOpts: FakeOpenAIOptions = {}, cfg: Partial<OpenAIAgentsConfig> = {}) {
  const fake = createFakeOpenAIApi(fakeOpts);
  const adapter = createOpenAIAgentsAdapter({ apiKey: fake.apiKey, model: "gpt-6-astra", ...cfg }, fake.fetch);
  return { fake, adapter };
}

/** Observe until hasMore is false, collecting events; returns the final observation. */
async function drain(adapter: ProviderAdapter, sessionId: string, cursor: string | null) {
  const events: unknown[] = [];
  let obs: ProviderObservation;
  let calls = 0;
  do {
    obs = await adapter.observe(sessionId, cursor);
    events.push(...obs.rawEvents);
    cursor = obs.nextCursor;
    calls += 1;
    assert.ok(calls < 100, "observe loop did not terminate");
  } while (obs.hasMore);
  return { obs, events, cursor, calls };
}

async function caught(p: Promise<unknown>): Promise<ProviderError> {
  try {
    await p;
  } catch (error) {
    assert.ok(error instanceof ProviderError, `expected ProviderError, got ${String(error)}`);
    return error;
  }
  assert.fail("expected rejection");
}

const ids = (events: unknown[]) => events.map((e) => (e as { id: string }).id);

// ================================================================ Claude

test("claude: create sends the documented request (URL, headers, pinned agent, initial event, metadata, budget, repo)", async () => {
  const { fake, adapter } = claudeSetup({}, { agentVersion: "3", budget: { maxListCostCents: 250 } });
  const handle = await adapter.createSession(input());
  assert.match(handle.sessionId, /^sesn_/);
  assert.equal(handle.model, "claude-opus-5-5");

  const req = fake.requests[0];
  assert.equal(req.method, "POST");
  assert.equal(req.url, "https://api.anthropic.com/v1/sessions");
  assert.equal(req.headers["x-api-key"], fake.apiKey);
  assert.equal(req.headers["anthropic-version"], "2023-06-01");
  assert.equal(req.headers["anthropic-beta"], "managed-agents-2026-04-01");
  assert.equal(req.headers["content-type"], "application/json");
  assert.equal(req.headers.authorization, undefined);
  assert.deepEqual(req.body, {
    agent: { type: "agent", id: "agent_test", version: 3 },
    environment_id: "env_test",
    title: "smolpaws req_1 (smolpaws/fixture)",
    metadata: { repo: "smolpaws/fixture", thread: "12", smolpaws_request_id: "req_1" },
    initial_events: [{ type: "user.message", content: [{ type: "text", text: "@smolpaws claude: does the parser handle CRLF?" }] }],
    budget: { type: "limit", max_list_cost: { amount: "250", currency: "USD" } },
    resources: [{ type: "github_repository", url: "https://github.com/smolpaws/fixture", checkout: { type: "commit", sha: SHA } }],
  });
  assert.ok(!req.url.includes(fake.apiKey) && !JSON.stringify(req.body).includes(fake.apiKey), "key only in headers");
});

test("claude: unpinned agent is the bare id; no budget and no mount when disabled", async () => {
  const { fake, adapter } = claudeSetup({}, { mountRepository: false });
  await adapter.createSession({ ...input(), targetSha: null });
  const body = fake.requests[0].body as Record<string, unknown>;
  assert.equal(body.agent, "agent_test");
  assert.equal("budget" in body, false);
  assert.equal("resources" in body, false);
});

test("claude: the fake rejects requests the real API would reject", async () => {
  const fake = createFakeClaudeApi();
  const post = (headers: Record<string, string>, body: unknown) =>
    fake.fetch("https://api.anthropic.com/v1/sessions", { method: "POST", headers: { "content-type": "application/json", ...headers }, body: JSON.stringify(body) });
  const good = { "x-api-key": fake.apiKey, "anthropic-version": "2023-06-01", "anthropic-beta": "managed-agents-2026-04-01" };
  assert.equal((await post({ ...good, "x-api-key": "nope" }, { agent: "agent_test", environment_id: "env_test" })).status, 401);
  assert.equal((await post({ "x-api-key": fake.apiKey, "anthropic-version": "2023-06-01" }, { agent: "agent_test", environment_id: "env_test" })).status, 400);
  assert.equal((await post(good, { agent: "agent_test" })).status, 400);
  assert.equal((await post(good, { agent: "agent_test", environment_id: "env_test", budget: { type: "limit", max_list_cost: { amount: "25.00", currency: "USD" } } })).status, 400);
  assert.equal((await post(good, { agent: "agent_test", environment_id: "env_test", metadata: Object.fromEntries(Array.from({ length: 17 }, (_, i) => [`k${i}`, "v"])) })).status, 400);
  assert.equal((await post(good, { agent: "agent_test", environment_id: "env_test", initial_events: [{ type: "user.interrupt" }] })).status, 400);
  assert.equal((await post(good, { agent: "agent_test", environment_id: "env_test" })).status, 200);
});

test("claude: answered with the final message text after tool use, and status transitions", async () => {
  const { fake, adapter } = claudeSetup({ scenario: "answer", answer: "CRLF is handled; see parser.test.ts." });
  const { sessionId } = await adapter.createSession(input());
  let obs = await adapter.observe(sessionId, null);
  assert.equal(obs.status, "running");
  const events: unknown[] = [...obs.rawEvents];
  fake.tick(3);
  obs = await adapter.observe(sessionId, obs.nextCursor);
  events.push(...obs.rawEvents);
  assert.equal(obs.status, "running");
  fake.runToEnd();
  const rest = await drain(adapter, sessionId, obs.nextCursor);
  const last = rest.obs;
  events.push(...rest.events);
  assert.equal(last.status, "answered");
  assert.equal(last.answer, "CRLF is handled; see parser.test.ts.");
  const types = events.map((e) => (e as { type: string }).type);
  assert.ok(types.includes("agent.tool_use") && types.includes("agent.tool_result") && types.includes("session.status_idle"));
  assert.ok(last.usage && "list_cost" in last.usage);
});

test("claude: pagination through 3+ pages with resumable cursors, no duplicates or gaps", async () => {
  const { fake, adapter } = claudeSetup({ scenario: "answer", toolSteps: 4 }, { pageSize: 2, maxPagesPerObserve: 2 });
  const { sessionId } = await adapter.createSession(input());
  fake.runToEnd();
  const all = fake.sessions.get(sessionId)!.events;
  assert.ok(all.length >= 8, `expected many events, got ${all.length}`);
  const { obs, events, calls } = await drain(adapter, sessionId, null);
  assert.ok(calls >= 2, "needed several observe calls (hasMore)");
  assert.deepEqual(ids(events), ids(all));
  assert.equal(obs.status, "answered");
  const pageRequests = fake.requests.filter((r) => r.path.endsWith("/events") && r.method === "GET" && new URL(r.url).searchParams.get("order") === "asc");
  assert.ok(pageRequests.filter((r) => new URL(r.url).searchParams.has("page")).length >= 3, "followed next_page tokens");
  // Observing again with the final cursor returns nothing new.
  const again = await adapter.observe(sessionId, obs.nextCursor);
  assert.deepEqual(again.rawEvents, []);
  assert.equal(again.nextCursor, obs.nextCursor);
});

test("claude: cursor resumption across ticks (ties on processed_at) yields each event exactly once", async () => {
  const { fake, adapter } = claudeSetup({ scenario: "answer", toolSteps: 3 }, { pageSize: 3 });
  const { sessionId } = await adapter.createSession(input());
  const seen: unknown[] = [];
  let cursor: string | null = null;
  for (let i = 0; i < 20; i++) {
    const { events, cursor: c } = await drain(adapter, sessionId, cursor);
    seen.push(...events);
    cursor = c;
    fake.tick();
  }
  const { events } = await drain(adapter, sessionId, cursor);
  seen.push(...events);
  const all = fake.sessions.get(sessionId)!.events;
  assert.deepEqual(ids(seen), ids(all));
  assert.equal(new Set(ids(seen)).size, seen.length);
});

const claudeOutcomes: Array<[FakeScenario, (o: ProviderObservation) => void]> = [
  ["question", (o) => {
    assert.equal(o.status, "waiting");
    assert.equal(o.question, "Which branch should I assess?");
  }],
  ["tool_confirmation", (o) => {
    assert.equal(o.status, "waiting");
    assert.match(o.question ?? "", /agent\.tool_use bash/);
  }],
  ["budget", (o) => {
    assert.equal(o.status, "failed");
    assert.match(o.failureReason ?? "", /^budget/);
  }],
  ["error", (o) => {
    assert.equal(o.status, "failed");
    assert.match(o.failureReason ?? "", /^retries_exhausted: model_overloaded_error/);
  }],
  ["refusal", (o) => {
    assert.equal(o.status, "failed");
    assert.match(o.failureReason ?? "", /^refusal \(cyber\)/);
  }],
  ["terminated", (o) => {
    assert.equal(o.status, "failed");
    assert.match(o.failureReason ?? "", /^terminated: unknown_error: sandbox lost/);
  }],
  ["no_final", (o) => {
    assert.equal(o.status, "failed");
    assert.match(o.failureReason ?? "", /without a final agent message/);
  }],
  ["hang", (o) => assert.equal(o.status, "running")],
];

for (const [scenario, check] of claudeOutcomes) {
  test(`claude: status mapping for scenario ${scenario}`, async () => {
    const { fake, adapter } = claudeSetup({ scenario }, { budget: { maxListCostCents: 100 } });
    const { sessionId } = await adapter.createSession(input());
    fake.runToEnd();
    const { obs } = await drain(adapter, sessionId, null);
    check(obs);
    assert.ok(scenario === "budget" || !(obs.failureReason ?? "").startsWith("budget"), "only budget failures start with 'budget'");
  });
}

test("claude: commentary text before the final idle is not reported as an answer", async () => {
  const { fake, adapter } = claudeSetup({ scenario: "answer" });
  const { sessionId } = await adapter.createSession(input());
  fake.tick(1); // first model turn: "Let me look at the repository." + tool use
  const s = fake.sessions.get(sessionId)!;
  s.status = "idle"; // queryable status flips before the idle event is listed
  const obs = await adapter.observe(sessionId, null);
  assert.equal(obs.status, "running");
  assert.equal(obs.answer, undefined);
});

test("claude: cancel sends user.interrupt, keeps the session, and maps to failed(interrupted)", async () => {
  const { fake, adapter } = claudeSetup({ scenario: "answer" });
  const { sessionId } = await adapter.createSession(input());
  fake.tick(2);
  await adapter.cancel(sessionId);
  const req = fake.requests.at(-1)!;
  assert.equal(req.method, "POST");
  assert.equal(req.url, `https://api.anthropic.com/v1/sessions/${sessionId}/events`);
  assert.deepEqual(req.body, { events: [{ type: "user.interrupt" }] });
  assert.ok(fake.sessions.has(sessionId) && !fake.sessions.get(sessionId)!.archivedAt);
  const { obs } = await drain(adapter, sessionId, null);
  assert.equal(obs.status, "failed");
  assert.equal(obs.failureReason, "interrupted");
});

test("claude: fullHistory pages through every event", async () => {
  const { fake, adapter } = claudeSetup({ scenario: "answer", toolSteps: 3 }, { pageSize: 4 });
  const { sessionId } = await adapter.createSession(input());
  fake.runToEnd();
  const pages: unknown[][] = [];
  for await (const page of adapter.fullHistory(sessionId)) pages.push(page);
  assert.ok(pages.length >= 3);
  assert.deepEqual(ids(pages.flat()), ids(fake.sessions.get(sessionId)!.events));
});

test("claude: a create that times out after the server applied it is ambiguous, and recovery finds the session", async () => {
  const { fake, adapter } = claudeSetup();
  fake.inject({ method: "POST", path: "/v1/sessions", behavior: "timeout_after_apply" });
  const createdAfter = Date.parse("2026-12-05T09:59:00Z");
  const err = await caught(adapter.createSession(input("req_lost")));
  assert.equal(err.ambiguous, true);
  assert.equal(err.retryable, true);
  assert.equal(fake.sessions.size, 1, "the session exists remotely");
  const found = await adapter.findSessionByRequestId("req_lost", createdAfter);
  assert.equal(found?.sessionId, [...fake.sessions.keys()][0]);
  assert.equal(await adapter.findSessionByRequestId("req_other", createdAfter), null);
  const listReq = fake.requests.find((r) => r.method === "GET" && r.path === "/v1/sessions")!;
  const q = new URL(listReq.url).searchParams;
  assert.equal(q.get("agent_id"), "agent_test");
  assert.equal(q.get("created_at[gte]"), "2026-12-05T09:54:00.000Z");
  assert.equal(q.get("include_archived"), "true");
});

test("claude: findSessionByRequestId pages through the session list", async () => {
  const { fake, adapter } = claudeSetup({ scenario: "hang" });
  for (let i = 0; i < 205; i++) await adapter.createSession(input(`req_${i}`));
  const found = await adapter.findSessionByRequestId("req_204", 0);
  assert.ok(found);
  assert.equal(fake.sessions.get(found.sessionId)!.metadata.smolpaws_request_id, "req_204");
  assert.ok(fake.requests.filter((r) => r.method === "GET" && r.path === "/v1/sessions").length >= 3);
});

test("claude: create error classification (5xx/network ambiguous; 4xx definite; 429 retryable with retry-after)", async () => {
  let { fake, adapter } = claudeSetup();
  fake.inject({ method: "POST", path: "/v1/sessions", status: 529 });
  let err = await caught(adapter.createSession(input()));
  assert.deepEqual([err.ambiguous, err.retryable, err.status], [true, true, 529]);

  fake.inject({ method: "POST", path: "/v1/sessions", behavior: "network_error" });
  err = await caught(adapter.createSession(input()));
  assert.deepEqual([err.ambiguous, err.retryable], [true, true]);

  fake.inject({ method: "POST", path: "/v1/sessions", status: 429, retryAfter: 12 });
  err = await caught(adapter.createSession(input()));
  assert.deepEqual([err.ambiguous, err.retryable, err.status], [false, true, 429]);
  assert.ok(err instanceof ProviderHttpError);
  assert.equal(err.retryAfterMs, 12_000);

  ({ fake, adapter } = claudeSetup({}, { agentVersion: 99 }));
  err = await caught(adapter.createSession(input()));
  assert.deepEqual([err.ambiguous, err.retryable, err.status], [false, false, 404]);
  assert.equal(fake.sessions.size, 0);

  ({ fake, adapter } = claudeSetup({}, { environmentId: "env_test", budget: { maxListCostCents: 100 } }));
  fake.inject({ method: "POST", path: "/v1/sessions", status: 400 });
  err = await caught(adapter.createSession(input()));
  assert.deepEqual([err.ambiguous, err.retryable], [false, false]);
});

test("claude: read errors are retryable and never ambiguous; retry-after is honoured", async () => {
  const { fake, adapter } = claudeSetup();
  const { sessionId } = await adapter.createSession(input());
  for (const status of [408, 409, 429, 500, 503]) {
    fake.inject({ method: "GET", path: `/v1/sessions/${sessionId}`, status, retryAfter: 7 });
    const err = await caught(adapter.observe(sessionId, null));
    assert.deepEqual([err.ambiguous, err.retryable, err.status], [false, true, status]);
    assert.equal((err as ProviderHttpError).retryAfterMs, 7000);
  }
  fake.inject({ method: "GET", path: "/events", behavior: "timeout_before_apply" });
  const err = await caught(adapter.observe(sessionId, null));
  assert.deepEqual([err.ambiguous, err.retryable], [false, true]);
  const notFound = await caught(adapter.observe("sesn_missing", null));
  assert.deepEqual([notFound.ambiguous, notFound.retryable, notFound.status], [false, false, 404]);
});

// ================================================================ OpenAI

test("openai: create sends the documented request (URL, headers, pinned model, openai_hosted, metadata, spend_control)", async () => {
  const { fake, adapter } = openaiSetup({}, { instructions: "Answer the request; report test output.", limits: { spendLimitCents: 300 } });
  const handle = await adapter.createSession(input("req_9", "@smolpaws codex: review the diff"));
  assert.equal(handle.model, "gpt-6-astra");
  const req = fake.requests[0];
  assert.equal(req.method, "POST");
  assert.equal(req.url, "https://api.openai.com/v1/agents/sessions");
  assert.equal(req.headers.authorization, `Bearer ${fake.apiKey}`);
  assert.equal(req.headers["openai-beta"], "agents=v1");
  assert.equal(req.headers["content-type"], "application/json");
  assert.equal(req.headers["idempotency-key"], undefined);
  assert.deepEqual(req.body, {
    agent: { model: "gpt-6-astra", instructions: "Answer the request; report test output." },
    environment: { type: "openai_hosted" },
    input: "@smolpaws codex: review the diff",
    metadata: { repo: "smolpaws/fixture", thread: "12", smolpaws_request_id: "req_9" },
    spend_control: { limit: 300 },
  });
  assert.ok(!req.url.includes(fake.apiKey) && !JSON.stringify(req.body).includes(fake.apiKey));
});

test("openai: the fake rejects requests the real API would reject", async () => {
  const fake = createFakeOpenAIApi();
  const post = (headers: Record<string, string>, body: unknown) =>
    fake.fetch("https://api.openai.com/v1/agents/sessions", { method: "POST", headers: { "content-type": "application/json", ...headers }, body: JSON.stringify(body) });
  const good = { authorization: `Bearer ${fake.apiKey}`, "openai-beta": "agents=v1" };
  const ok = { agent: { model: "m" }, environment: { type: "openai_hosted" }, input: "hi" };
  assert.equal((await post({ ...good, authorization: "Bearer nope" }, ok)).status, 401);
  assert.equal((await post({ authorization: good.authorization }, ok)).status, 400);
  assert.equal((await post(good, { ...ok, environment: undefined })).status, 400);
  assert.equal((await post(good, { ...ok, agent: {} })).status, 400);
  assert.equal((await post(good, { ...ok, spend_control: { limit: 2.5 } })).status, 400);
  assert.equal((await post(good, { ...ok, environment: { type: "openai_hosted", networking: {} } })).status, 400);
  assert.equal((await post(good, ok)).status, 200);
});

test("openai: answered with the final_answer message; in-progress items wait for completion; 3+ item pages", async () => {
  const { fake, adapter } = openaiSetup({ scenario: "answer", toolSteps: 4, answer: "Looks good: 42 tests pass." }, { pageSize: 2, maxPagesPerObserve: 2 });
  const { sessionId } = await adapter.createSession(input());
  fake.tick(1); // commentary message is in_progress
  const first = await drain(adapter, sessionId, null);
  assert.equal(first.obs.status, "running");
  assert.ok(!first.events.some((e) => (e as { status?: string }).status === "in_progress"), "in-progress items are not logged");
  fake.runToEnd();
  const rest = await drain(adapter, sessionId, first.cursor);
  assert.equal(rest.obs.status, "answered");
  assert.equal(rest.obs.answer, "Looks good: 42 tests pass.");
  const all = fake.sessions.get(sessionId)!.items;
  const seen = [...first.events, ...rest.events];
  assert.deepEqual(ids(seen), ids(all));
  const commentary = seen.find((e) => (e as { phase?: string }).phase === "commentary") as { status: string };
  assert.equal(commentary.status, "completed");
  const itemReqs = fake.requests.filter((r) => r.path.endsWith("/items") && new URL(r.url).searchParams.get("order") === "asc");
  assert.ok(itemReqs.filter((r) => new URL(r.url).searchParams.has("after")).length >= 3);
  const again = await adapter.observe(sessionId, rest.cursor);
  assert.deepEqual(again.rawEvents, []);
  assert.ok(again.usage && "spend_control" in again.usage);
});

const openaiOutcomes: Array<[FakeScenario, (o: ProviderObservation) => void]> = [
  ["question", (o) => {
    assert.equal(o.status, "waiting");
    assert.equal(o.question, "Which branch should I assess?");
  }],
  ["tool_confirmation", (o) => {
    assert.equal(o.status, "waiting");
    assert.match(o.question ?? "", /github\/create_issue/);
  }],
  ["budget", (o) => {
    assert.equal(o.status, "failed");
    assert.match(o.failureReason ?? "", /^budget/);
  }],
  ["error", (o) => {
    assert.equal(o.status, "failed");
    assert.match(o.failureReason ?? "", /^failed: sandbox_error/);
  }],
  ["refusal", (o) => {
    assert.equal(o.status, "failed");
    assert.match(o.failureReason ?? "", /^cyber_policy/);
  }],
  ["no_final", (o) => {
    assert.equal(o.status, "failed");
    assert.match(o.failureReason ?? "", /without a final answer/);
  }],
  ["hang", (o) => assert.equal(o.status, "running")],
];

for (const [scenario, check] of openaiOutcomes) {
  test(`openai: status mapping for scenario ${scenario}`, async () => {
    const { fake, adapter } = openaiSetup({ scenario }, { limits: { spendLimitCents: 100 } });
    const { sessionId } = await adapter.createSession(input());
    fake.runToEnd();
    const { obs } = await drain(adapter, sessionId, null);
    check(obs);
    assert.ok(scenario === "budget" || !(obs.failureReason ?? "").startsWith("budget"));
  });
}

test("openai: budget_reached session status and a session_budget_exceeded turn both read as budget", async () => {
  const { fake, adapter } = openaiSetup({ scenario: "budget" }, { limits: { spendLimitCents: 100 } });
  const { sessionId } = await adapter.createSession(input());
  fake.runToEnd();
  fake.sessions.get(sessionId)!.status = "idle"; // e.g. after the limit was raised but before resuming
  const { obs } = await drain(adapter, sessionId, null);
  assert.match(obs.failureReason ?? "", /^budget_exceeded: The session spend limit/);
});

test("openai: cancel posts agent.session.input.cancel and keeps the session", async () => {
  const { fake, adapter } = openaiSetup({ scenario: "hang" });
  const { sessionId } = await adapter.createSession(input());
  await adapter.cancel(sessionId);
  const req = fake.requests.at(-1)!;
  assert.equal(req.url, `https://api.openai.com/v1/agents/sessions/${sessionId}/events`);
  assert.deepEqual(req.body, { events: [{ type: "agent.session.input.cancel" }] });
  assert.ok(fake.sessions.has(sessionId));
  const { obs } = await drain(adapter, sessionId, null);
  assert.deepEqual([obs.status, obs.failureReason], ["failed", "cancelled"]);
});

test("openai: ambiguous create, then recovery by metadata filter", async () => {
  const { fake, adapter } = openaiSetup({ scenario: "hang" });
  await adapter.createSession(input("req_a"));
  fake.inject({ method: "POST", path: "/v1/agents/sessions", behavior: "timeout_after_apply" });
  const err = await caught(adapter.createSession(input("req_b")));
  assert.deepEqual([err.ambiguous, err.retryable], [true, true]);
  const found = await adapter.findSessionByRequestId("req_b", Date.parse("2026-12-05T09:59:00Z"));
  assert.equal(fake.sessions.get(found!.sessionId)!.metadata.smolpaws_request_id, "req_b");
  const listReq = fake.requests.find((r) => r.method === "GET" && r.path === "/v1/agents/sessions")!;
  assert.equal(new URL(listReq.url).searchParams.get("metadata[smolpaws_request_id]"), "req_b");
  assert.equal(await adapter.findSessionByRequestId("req_zzz", 0), null);
});

test("openai: error classification for create and reads", async () => {
  const { fake, adapter } = openaiSetup({ scenario: "hang" });
  fake.inject({ method: "POST", path: "/v1/agents/sessions", status: 502 });
  let err = await caught(adapter.createSession(input()));
  assert.deepEqual([err.ambiguous, err.retryable], [true, true]);
  fake.inject({ method: "POST", path: "/v1/agents/sessions", status: 400 });
  err = await caught(adapter.createSession(input()));
  assert.deepEqual([err.ambiguous, err.retryable], [false, false]);
  const { sessionId } = await adapter.createSession(input());
  fake.inject({ method: "GET", path: "/items", status: 429, retryAfter: 3 });
  err = await caught(adapter.observe(sessionId, null));
  assert.deepEqual([err.ambiguous, err.retryable, (err as ProviderHttpError).retryAfterMs], [false, true, 3000]);
});

test("openai: fullHistory pages through every item", async () => {
  const { fake, adapter } = openaiSetup({ scenario: "answer", toolSteps: 5 }, { pageSize: 2 });
  const { sessionId } = await adapter.createSession(input());
  fake.runToEnd();
  const pages: unknown[][] = [];
  for await (const p of adapter.fullHistory(sessionId)) pages.push(p);
  assert.ok(pages.length >= 3);
  assert.deepEqual(ids(pages.flat()), ids(fake.sessions.get(sessionId)!.items));
});

// ================================================================ secrets, config

test("the API key never appears in thrown errors, even when the server echoes it", async () => {
  const key = "sk-ant-api03-SECRETSECRETSECRET";
  const echo: typeof fetch = async (req) => {
    const r = new Request(req as RequestInfo);
    return new Response(JSON.stringify({ type: "error", error: { type: "authentication_error", message: `bad key ${r.headers.get("x-api-key") ?? r.headers.get("authorization")}` } }), { status: 401 });
  };
  const claude = createClaudeManagedAdapter({ apiKey: key, agentId: "a", environmentId: "e" }, echo);
  for (const p of [claude.createSession(input()), claude.observe("s", null), claude.cancel("s"), claude.findSessionByRequestId("r", 0)]) {
    const err = await caught(p);
    assert.ok(!err.message.includes(key) && !err.message.includes("SECRETSECRET"), err.message);
    assert.ok(!String(err.stack).includes(key));
  }
  const okey = "sk-proj-OPENAISECRETVALUE123";
  const thrower: typeof fetch = async () => {
    throw new Error(`connect failed for Bearer ${okey}`);
  };
  const codex = createOpenAIAgentsAdapter({ apiKey: okey, model: "m" }, thrower);
  const err = await caught(codex.createSession(input()));
  assert.ok(!err.message.includes(okey));
  const codex2 = createOpenAIAgentsAdapter({ apiKey: okey, model: "m" }, echo);
  const err2 = await caught(codex2.observe("s", null));
  assert.ok(!err2.message.includes(okey), err2.message);
  assert.equal(redact(`x ${okey} y`, [okey]), "x [redacted] y");
});

test("parseRetryAfter handles seconds, dates and retry-after-ms", () => {
  assert.equal(parseRetryAfter(new Headers({ "retry-after": "2" })), 2000);
  assert.equal(parseRetryAfter(new Headers({ "retry-after-ms": "150" })), 150);
  assert.equal(parseRetryAfter(new Headers({ "retry-after": new Date(10_000).toUTCString() }), 4_000), 6_000);
  assert.equal(parseRetryAfter(new Headers()), undefined);
});

test("createProviders returns only configured providers, and the adapters work end to end through one fetch", async () => {
  assert.deepEqual(Object.keys(createProviders({})), []);
  assert.deepEqual(Object.keys(createProviders({ ANTHROPIC_API_KEY: "k", CLAUDE_AGENT_ID: "a" })), []);
  assert.deepEqual(Object.keys(createProviders({ ANTHROPIC_API_KEY: "k", CLAUDE_AGENT_ID: "a", CLAUDE_ENVIRONMENT_ID: "e", CLAUDE_AGENT_VERSION: "x" })), []);
  assert.deepEqual(Object.keys(createProviders({ OPENAI_API_KEY: "k" })), []);

  const claude = createFakeClaudeApi({ scenario: "answer", answer: "claude says hi" });
  const openai = createFakeOpenAIApi({ scenario: "answer", answer: "codex says hi" });
  const providers = createProviders(
    {
      ANTHROPIC_API_KEY: claude.apiKey,
      CLAUDE_AGENT_ID: "agent_test",
      CLAUDE_AGENT_VERSION: "2",
      CLAUDE_ENVIRONMENT_ID: "env_test",
      CLAUDE_BUDGET_CENTS: "500",
      OPENAI_API_KEY: openai.apiKey,
      OPENAI_AGENTS_MODEL: "gpt-6-astra",
      OPENAI_AGENTS_SPEND_LIMIT_CENTS: "400",
      OPENAI_AGENTS_ENVIRONMENT_JSON: JSON.stringify({ type: "openai_hosted", network: { access: "enabled" } }),
    },
    combineFakeFetch({ claude, openai }),
  );
  assert.deepEqual(Object.keys(providers).sort(), ["claude", "codex"]);
  const c = await providers.claude!.createSession(input());
  const o = await providers.codex!.createSession(input());
  assert.deepEqual((claude.requests[0].body as { agent: unknown }).agent, { type: "agent", id: "agent_test", version: 2 });
  assert.deepEqual((openai.requests[0].body as { environment: unknown }).environment, { type: "openai_hosted", network: { access: "enabled" } });
  claude.runToEnd();
  openai.runToEnd();
  assert.equal((await drain(providers.claude!, c.sessionId, null)).obs.answer, "claude says hi");
  assert.equal((await drain(providers.codex!, o.sessionId, null)).obs.answer, "codex says hi");
});

test("autoTick fakes advance on each session read (for Worker end-to-end runs)", async () => {
  const fake = createFakeClaudeApi({ scenario: "answer", autoTick: true, answer: "done" });
  const adapter = createClaudeManagedAdapter({ apiKey: fake.apiKey, agentId: "agent_test", environmentId: "env_test" }, fake.fetch);
  const { sessionId } = await adapter.createSession(input());
  let obs: ProviderObservation | null = null;
  let cursor: string | null = null;
  for (let i = 0; i < 20 && obs?.status !== "answered"; i++) {
    obs = await adapter.observe(sessionId, cursor);
    cursor = obs.nextCursor;
  }
  assert.equal(obs?.answer, "done");
});
