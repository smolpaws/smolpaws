import assert from 'node:assert/strict';
import { test } from 'node:test';
import { createWorkerdHarness, type WorkerdHarness } from '../helpers/workerd.js';
import { createD1Ledger, createD1ReceiptStore, createD1ThreadScanStore } from '../../managedAgents/ledger.js';
import { assemblePrompt, buildContextSnapshot, freezeCheck } from '../../managedAgents/intake.js';
import { GithubRateLimitError } from '../../managedAgents/githubClient.js';
import { tick, type LifecycleHooks, type TickSummary } from '../../managedAgents/lifecycle.js';
import { createR2RunLogStore } from '../../managedAgents/transcripts.js';
import {
  ProviderError,
  type AcceptInput,
  type GithubClient,
  type GithubThreadItem,
  type Ledger,
  type Provider,
  type ProviderAdapter,
  type ProviderObservation,
  type ProviderSessionHandle,
  type ProviderSessionInput,
  type RequestState,
  type RouterDeps,
  type RouterPolicy,
  type RouterRequest,
  type RunLogStore,
  type Surface,
} from '../../managedAgents/types.js';

const REPO = 1043426082;
const REPO_NAME = 'OpenHands/software-agent-sdk';
const ENYST = '6080905';
const AGENT = '999';
const T0 = Date.UTC(2026, 11, 5, 12, 0, 0);
const SHA_A = 'a'.repeat(40);
const SHA_B = 'b'.repeat(40);

function makePolicy(overrides: Partial<RouterPolicy> = {}): RouterPolicy {
  return {
    version: '2026-12-05.1',
    allowedRepoIds: [REPO],
    requesterGithubIds: [ENYST],
    agentGithubId: AGENT,
    agentLogin: 'smolpaws',
    servicePrincipals: ['smolpaws-agent'],
    activationTime: 0,
    intakeEnabled: true,
    publishEnabled: true,
    providerEnabled: { claude: true, codex: true },
    maxConcurrent: 2,
    dailyLimit: 20,
    watchdogMs: 20 * 60_000,
    maxRequestBytes: 16 * 1024,
    contextMaxComments: 20,
    contextMaxBytes: 32 * 1024,
    contextPerCommentBytes: 4096,
    scanOverlapMs: 120_000,
    tickBudgetMs: 25_000,
    leaseMs: 60_000,
    logRetentionDays: 90,
    runViewerBaseUrl: 'https://smolpaws.example/runs/',
    ...overrides,
  };
}

// ---------------------------------------------------------------- fakes

class FakeClock {
  t = T0;
  now(): number {
    return this.t;
  }
  advance(ms: number): void {
    this.t += ms;
  }
}

interface FakeSession {
  id: string;
  requestId: string;
  events: unknown[];
  status: ProviderObservation['status'];
  answer?: string;
  question?: string;
  failureReason?: string;
  usage?: Record<string, unknown>;
}

type CreateMode = 'ok' | 'lost' | 'lost_unfindable' | 'reject' | 'hang' | 'slow';

class FakeProvider implements ProviderAdapter {
  createCalls: ProviderSessionInput[] = [];
  findCalls = 0;
  cancelCalls: string[] = [];
  sessions = new Map<string, FakeSession>();
  createModes: CreateMode[] = [];
  findUnsupported = false;
  pageSize = 2;
  onCreate?: () => void;
  private n = 0;

  constructor(
    readonly provider: Provider,
    readonly model: string,
  ) {}

  private initialEvents(input: ProviderSessionInput): unknown[] {
    return this.provider === 'claude'
      ? [{ type: 'user.message', id: `ev-${this.n}-0`, content: [{ type: 'text', text: input.prompt.slice(0, 40) }] }]
      : [{ type: 'message', role: 'user', id: `it-${this.n}-0`, content: [{ type: 'input_text', text: input.prompt.slice(0, 40) }] }];
  }

  async createSession(input: ProviderSessionInput): Promise<ProviderSessionHandle> {
    this.createCalls.push(input);
    this.onCreate?.();
    const mode = this.createModes.shift() ?? 'ok';
    if (mode === 'hang') return new Promise(() => {});
    if (mode === 'slow') await new Promise((r) => setTimeout(r, 15));
    if (mode === 'reject') throw new ProviderError('400 invalid request', false, false, 400);
    if (mode === 'lost_unfindable') throw new ProviderError('socket hang up', true, true);
    this.n++;
    const id = `${this.provider}-sess-${this.n}`;
    this.sessions.set(id, { id, requestId: input.requestId, events: this.initialEvents(input), status: 'running' });
    if (mode === 'lost') throw new ProviderError('timeout after send', true, true);
    return { sessionId: id, model: this.model };
  }

  async findSessionByRequestId(requestId: string): Promise<ProviderSessionHandle | null> {
    this.findCalls++;
    if (this.findUnsupported) throw new ProviderError('listing unsupported', false, false);
    for (const s of this.sessions.values()) if (s.requestId === requestId) return { sessionId: s.id, model: this.model };
    return null;
  }

  async observe(sessionId: string, cursor: string | null): Promise<ProviderObservation> {
    const s = this.sessions.get(sessionId)!;
    const start = cursor ? Number(cursor) : 0;
    const page = s.events.slice(start, start + this.pageSize);
    const next = start + page.length;
    const hasMore = next < s.events.length;
    return {
      status: hasMore ? 'running' : s.status,
      rawEvents: page,
      nextCursor: String(next),
      hasMore,
      answer: hasMore ? undefined : s.answer,
      question: hasMore ? undefined : s.question,
      failureReason: hasMore ? undefined : s.failureReason,
      usage: hasMore ? undefined : s.usage,
    };
  }

  async *fullHistory(sessionId: string): AsyncIterable<unknown[]> {
    const s = this.sessions.get(sessionId)!;
    for (let i = 0; i < s.events.length; i += this.pageSize) yield s.events.slice(i, i + this.pageSize);
  }

  cancelFails = false;
  async cancel(sessionId: string): Promise<void> {
    this.cancelCalls.push(sessionId);
    if (this.cancelFails) throw new Error('503 cancel unavailable');
    const s = this.sessions.get(sessionId);
    if (s) s.status = 'failed';
  }

  session(requestId: string): FakeSession {
    for (const s of this.sessions.values()) if (s.requestId === requestId) return s;
    throw new Error(`no session for ${requestId}`);
  }

  /** Adds work events (provider-shaped) and finishes with an answer. */
  finish(requestId: string, answer: string): void {
    const s = this.session(requestId);
    s.events.push(...workEvents(this.provider, answer));
    s.status = 'answered';
    s.answer = answer;
    s.usage = { input_tokens: 1200, output_tokens: 300 };
  }
}

function workEvents(provider: Provider, answer: string): unknown[] {
  if (provider === 'claude') {
    return [
      { type: 'agent.tool_use', id: 'tu_1', name: 'bash', input: { command: 'npm test' } },
      { type: 'agent.tool_result', tool_use_id: 'tu_1', content: [{ type: 'text', text: '12 passing' }], is_error: false },
      { type: 'agent.message', id: 'm_2', content: [{ type: 'text', text: answer }] },
      { type: 'session.status_idle', stop_reason: { type: 'end_turn' } },
    ];
  }
  return [
    { type: 'function_call', id: 'fc_1', call_id: 'call_1', name: 'shell', arguments: '{"cmd":"pytest -q"}' },
    { type: 'function_call_output', call_id: 'call_1', output: '3 passed' },
    { type: 'message', role: 'assistant', id: 'msg_2', content: [{ type: 'output_text', text: answer }] },
  ];
}

type PostMode = 'ok' | 'lost' | 'fail_ambiguous' | 'reject_4xx' | 'hang_after_post' | 'hang_before_post' | 'rate_limited';

interface FakeComment {
  id: number;
  url: string;
  body: string;
  authorId: string;
  threadNumber: number;
}

class FakeGithub implements GithubClient {
  items = new Map<number, GithubThreadItem>();
  heads = new Map<number, string | null>();
  comments: FakeComment[] = [];
  postCalls = 0;
  postModes: PostMode[] = [];
  getItemError?: Error;
  private nextId = 50_000;

  addSource(threadNumber: number, sourceId: number, body: string): void {
    this.items.set(sourceId, {
      surface: 'issue_comment',
      id: sourceId,
      authorId: ENYST,
      authorLogin: 'enyst',
      body,
      createdAt: T0 - 1000,
      updatedAt: T0 - 1000,
      url: `https://github.com/${REPO_NAME}/pull/${threadNumber}#issuecomment-${sourceId}`,
    });
    if (!this.heads.has(threadNumber)) this.heads.set(threadNumber, SHA_A);
  }

  async listNotifications(): Promise<unknown[]> {
    return [];
  }
  async markThreadRead(): Promise<void> {}
  /** Current name of REPO; tests rename it to check that replies follow the id. */
  repoName: string | null = REPO_NAME;
  async getRepositoryById(id: number): Promise<{ id: number; fullName: string } | null> {
    return id === REPO && this.repoName ? { id: REPO, fullName: this.repoName } : null;
  }
  async getRepository(): Promise<{ id: number; fullName: string } | null> {
    return { id: REPO, fullName: REPO_NAME };
  }
  async getThread(_repo: string, number: number) {
    const head = this.heads.get(number) ?? null;
    return {
      kind: 'pull' as const,
      headSha: head,
      title: `Thread ${number}`,
      body: { surface: 'pr_body' as Surface, id: number, authorId: '1', authorLogin: 'someone', body: 'PR body', createdAt: T0 - 5000, updatedAt: T0 - 5000, url: '' },
    };
  }
  async listThreadItems(_repo: string, number: number): Promise<GithubThreadItem[]> {
    return [
      { surface: 'issue_comment', id: 1, authorId: '42', authorLogin: 'other', body: `context for ${number}`, createdAt: T0 - 9000, updatedAt: T0 - 9000, url: '' },
      ...[...this.items.values()],
    ];
  }
  async getItem(_repo: string, _thread: number, _surface: Surface, id: number): Promise<GithubThreadItem | null> {
    if (this.getItemError) throw this.getItemError;
    return this.items.get(id) ?? null;
  }
  private store(number: number, body: string): FakeComment {
    const id = this.nextId++;
    const c = { id, url: `https://github.com/${REPO_NAME}/pull/${number}#issuecomment-${id}`, body, authorId: AGENT, threadNumber: number };
    this.comments.push(c);
    return c;
  }
  postedRepos: string[] = [];
  async postIssueComment(repo: string, number: number, body: string): Promise<{ id: number; url: string }> {
    this.postCalls++;
    this.postedRepos.push(repo);
    const mode = this.postModes.shift() ?? 'ok';
    if (mode === 'hang_before_post') return new Promise(() => {});
    if (mode === 'rate_limited') throw new GithubRateLimitError('secondary rate limit', 403, 'https://api.github.com/x', T0 + 3_600_000);
    if (mode === 'reject_4xx') throw Object.assign(new Error('422 Unprocessable'), { status: 422 });
    if (mode === 'fail_ambiguous') throw Object.assign(new Error('502 Bad Gateway'), { status: 502 });
    const c = this.store(number, body);
    if (mode === 'lost') throw Object.assign(new Error('network connection lost'), {});
    if (mode === 'hang_after_post') return new Promise(() => {});
    return { id: c.id, url: c.url };
  }
  async listAuthoredComments(_repo: string, number: number, authorId: string) {
    return this.comments.filter((c) => c.threadNumber === number && c.authorId === authorId).map(({ id, url, body }) => ({ id, url, body }));
  }
  thread(number: number): FakeComment[] {
    return this.comments.filter((c) => c.threadNumber === number);
  }
}

interface Notice {
  requestId: string;
  state: RequestState;
  body: string;
}

interface Env {
  h: WorkerdHarness;
  ledger: Ledger;
  logs: RunLogStore;
  clock: FakeClock;
  github: FakeGithub;
  claude: FakeProvider;
  codex: FakeProvider;
  notices: Notice[];
  deps: RouterDeps;
  hooks: LifecycleHooks;
  runTick(tickId?: string): Promise<TickSummary>;
  accept(provider: Provider, threadNumber: number, text?: string, extra?: Partial<AcceptInput>): Promise<string>;
  row(id: string): Promise<RouterRequest>;
}

let sourceSeq = 9000;
let tickSeq = 0;

let noticeFailures = 0;

async function withEnv(policyOverrides: Partial<RouterPolicy>, fn: (env: Env) => Promise<void>): Promise<void> {
  const h = await createWorkerdHarness();
  try {
    const clock = new FakeClock();
    const policy = makePolicy(policyOverrides);
    const ledger = createD1Ledger(h.db);
    const logs = createR2RunLogStore(h.logs, { retentionDays: policy.logRetentionDays, clock });
    const github = new FakeGithub();
    const claude = new FakeProvider('claude', 'claude-opus-4-5');
    const codex = new FakeProvider('codex', 'gpt-5-codex');
    const notices: Notice[] = [];
    const deps: RouterDeps = {
      ledger,
      receipts: createD1ReceiptStore(h.db),
      scans: createD1ThreadScanStore(h.db),
      github,
      providers: { claude, codex },
      logs,
      operator: {
        async notify(request, state, body) {
          if (noticeFailures > 0) { noticeFailures--; throw new Error('operator channel down'); }
          notices.push({ requestId: request.id, state, body });
        },
      },
      clock,
      policy,
      tickId: 'unused',
    };
    const hooks: LifecycleHooks = {
      freezeCheck: (row) => freezeCheck(github, row),
      async buildContext(row) {
        const thread = await github.getThread(row.repoFullName, row.threadNumber);
        const items = await github.listThreadItems(row.repoFullName, row.threadNumber);
        const snap = buildContextSnapshot(items, row.sourceId ?? -1, policy);
        const targetSha = thread?.headSha ?? null;
        const prompt = assemblePrompt({ ...row, targetSha }, snap, { title: thread?.title, headSha: targetSha });
        return { snapshot: snap.text, truncated: snap.truncated, targetSha, prompt };
      },
    };
    const env: Env = {
      h,
      ledger,
      logs,
      clock,
      github,
      claude,
      codex,
      notices,
      deps,
      hooks,
      runTick: (tickId) => tick({ ...deps, tickId: tickId ?? `tick-${++tickSeq}` }, hooks),
      async accept(provider, threadNumber, text = 'review this change for cancellation bugs', extra = {}) {
        const sourceId = sourceSeq++;
        github.addSource(threadNumber, sourceId, `@smolpaws ${provider} ${text}`);
        const res = await ledger.accept(
          {
            intakeKind: 'github',
            provider,
            repoId: REPO,
            repoFullName: REPO_NAME,
            threadNumber,
            threadKind: 'pull',
            surface: 'issue_comment',
            sourceId,
            sourceUrl: `https://github.com/${REPO_NAME}/pull/${threadNumber}#issuecomment-${sourceId}`,
            requesterKind: 'github_user',
            requesterId: ENYST,
            requesterLogin: 'enyst',
            request: text,
            ...extra,
          },
          policy,
          clock.now(),
        );
        assert.equal(res.status, 'created');
        return (res as { requestId: string }).requestId;
      },
      async row(id) {
        const r = await ledger.get(id);
        assert.ok(r, `row ${id} exists`);
        return r;
      },
    };
    await fn(env);
    // Global invariant: no reply or status comment carries a command token.
    for (const c of github.comments) assert.doesNotMatch(c.body, /@smolpaws/i, 'replies never contain @smolpaws');
  } finally {
    await h.dispose();
  }
}

const MINUTE = 61_000;

async function waitFor(pred: () => Promise<boolean>, what: string): Promise<void> {
  for (let i = 0; i < 200; i++) {
    if (await pred()) return;
    await new Promise((r) => setTimeout(r, 5));
  }
  throw new Error(`timed out waiting for ${what}`);
}

// ---------------------------------------------------------------- tests

test('happy path: accepted -> delivered for both providers across ticks; R2 log matches provider history', async () => {
  await withEnv({}, async (env) => {
    const claudeId = await env.accept('claude', 7, 'explain whether the API preserves replay');
    const codexId = await env.accept('codex', 7, 'review this change for cleanup bugs');

    const t1 = await env.runTick();
    assert.equal(t1.claimed, 2);
    for (const id of [claudeId, codexId]) {
      const r = await env.row(id);
      assert.equal(r.state, 'running');
      assert.ok(r.providerSessionId);
      assert.ok(r.dispatchedAt);
      assert.equal(r.targetSha, SHA_A);
      assert.equal(r.watchdogAt, T0 + 20 * 60_000);
      assert.equal(r.logKey, `runs/${id}/events.jsonl`);
      assert.ok(r.contextSnapshot?.includes('UNTRUSTED'));
    }
    assert.equal(env.claude.createCalls.length, 1);
    assert.equal(env.codex.createCalls.length, 1);
    assert.match(env.claude.createCalls[0].prompt, /explain whether the API preserves replay/);
    assert.equal(env.claude.createCalls[0].metadata.smolpaws_request_id, claudeId);

    // Tick 2: still running, incremental log captured and cursor advanced.
    env.claude.session(claudeId).events.push({ type: 'agent.message', id: 'm_1', content: [{ type: 'text', text: 'Looking…' }] });
    env.clock.advance(MINUTE);
    await env.runTick();
    const mid = await env.row(claudeId);
    assert.equal(mid.state, 'running');
    assert.equal(mid.logCursor, '2');
    assert.deepEqual(await env.logs.read(claudeId), env.claude.session(claudeId).events);
    assert.ok(mid.logBytes > 0);

    // Tick 3: both answer; full read, publish, deliver.
    env.claude.finish(claudeId, 'Replay is preserved; see `replay.ts:42`.');
    env.codex.finish(codexId, 'Found a leak in cleanup(): the timer is never cleared.');
    env.clock.advance(MINUTE);
    await env.runTick();

    for (const [id, p] of [[claudeId, env.claude], [codexId, env.codex]] as const) {
      const r = await env.row(id);
      assert.equal(r.state, 'delivered', `${p.provider} delivered`);
      assert.equal(r.resultKind, 'answer');
      assert.ok(r.replyCommentId);
      assert.ok(r.usageJson?.includes('input_tokens'));
      assert.ok(r.completedAt);
      // The R2 log equals the provider's own history exactly.
      assert.deepEqual(await env.logs.read(id), p.session(id).events);
      const c = env.github.comments.find((x) => x.id === r.replyCommentId)!;
      assert.ok(c.body.includes(r.replyMarker), 'hidden marker');
      assert.ok(c.body.includes(p.model), 'model named');
      assert.ok(c.body.includes(SHA_A.slice(0, 12)), 'assessed sha');
      assert.ok(c.body.includes(`https://smolpaws.example/runs/${id}`), 'run log link');
      assert.ok(c.body.includes(p.provider === 'claude' ? 'Claude Managed Agents' : 'OpenAI Agents API'));
      assert.ok(c.body.includes(r.resultText!));
      assert.ok(!c.body.includes('moved'), 'no stale-head note when unchanged');
    }
    assert.equal(env.github.comments.length, 2);
    assert.equal(env.notices.length, 0);

    // More ticks change nothing.
    env.clock.advance(MINUTE);
    const t4 = await env.runTick();
    assert.equal(t4.claimed, 0);
    assert.equal(env.github.postCalls, 2);
  });
});

test('lost create response: recovery finds the session; create is called once', async () => {
  await withEnv({}, async (env) => {
    const id = await env.accept('codex', 11);
    env.codex.createModes = ['lost'];
    await env.runTick();
    let r = await env.row(id);
    assert.equal(r.state, 'running');
    assert.equal(r.providerSessionId, 'codex-sess-1');
    assert.match(r.stateReason ?? '', /recovered/);
    assert.equal(env.codex.findCalls, 1);
    env.codex.finish(id, 'All good.');
    env.clock.advance(MINUTE);
    await env.runTick();
    r = await env.row(id);
    assert.equal(r.state, 'delivered');
    assert.equal(env.codex.createCalls.length, 1);
  });
});

test('lost create, not findable: dispatch_unknown and exactly one operator notice', async () => {
  await withEnv({}, async (env) => {
    const id = await env.accept('claude', 12);
    env.claude.createModes = ['lost_unfindable'];
    await env.runTick();
    const r = await env.row(id);
    assert.equal(r.state, 'dispatch_unknown');
    assert.equal(env.notices.length, 1);
    assert.equal(env.notices[0].state, 'dispatch_unknown');
    assert.ok(env.notices[0].body.includes(id));
    assert.ok(env.notices[0].body.includes(`https://github.com/${REPO_NAME}/pull/12`));
    for (let i = 0; i < 3; i++) {
      env.clock.advance(MINUTE);
      await env.runTick();
    }
    assert.equal(env.claude.createCalls.length, 1, 'never blindly created again');
    assert.equal(env.notices.length, 1);
    assert.equal(env.github.comments.length, 0, 'dispatch_unknown gets no status comment');
    assert.equal((await env.row(id)).operatorNotified, 'dispatch_unknown');
  });
});

test('listing unsupported after an ambiguous create: dispatch_unknown', async () => {
  await withEnv({}, async (env) => {
    const id = await env.accept('codex', 13);
    env.codex.createModes = ['lost'];
    env.codex.findUnsupported = true;
    await env.runTick();
    assert.equal((await env.row(id)).state, 'dispatch_unknown');
    assert.equal(env.codex.createCalls.length, 1);
  });
});

test('tick dies between dispatching and the remote call: next tick recovers, never re-creates', async () => {
  await withEnv({}, async (env) => {
    // Case 1: the dead tick's create never reached the provider -> dispatch_unknown.
    const a = await env.accept('claude', 14);
    env.claude.createModes = ['hang'];
    void env.runTick('dying-1');
    await waitFor(async () => (await env.row(a)).state === 'dispatching', 'claude row in dispatching');
    env.clock.advance(MINUTE); // lease expires
    await env.runTick('rescuer-1');
    const ra = await env.row(a);
    assert.equal(ra.state, 'dispatch_unknown');
    assert.match(ra.stateReason ?? '', /previous tick stopped during dispatch/);
    assert.equal(env.claude.createCalls.length, 1);
    assert.equal(env.claude.findCalls, 1);

    // Case 2: the dead tick's create did reach the provider -> recovered, running.
    const b = await env.accept('codex', 15);
    env.codex.createModes = ['hang'];
    env.codex.onCreate = () => {
      env.codex.sessions.set('codex-sess-x', { id: 'codex-sess-x', requestId: b, events: [], status: 'running' });
    };
    void env.runTick('dying-2');
    await waitFor(async () => (await env.row(b)).state === 'dispatching' && env.codex.createCalls.length === 1, 'codex row in dispatching');
    env.clock.advance(MINUTE);
    await env.runTick('rescuer-2');
    const rb = await env.row(b);
    assert.equal(rb.state, 'running');
    assert.equal(rb.providerSessionId, 'codex-sess-x');
    assert.equal(env.codex.createCalls.length, 1);
  });
});

test('lost publish acknowledgement: marker found, delivered, no duplicate comment', async () => {
  await withEnv({}, async (env) => {
    const id = await env.accept('codex', 16);
    await env.runTick();
    env.codex.finish(id, 'Findings here.');
    env.github.postModes = ['lost'];
    env.clock.advance(MINUTE);
    await env.runTick();
    const r = await env.row(id);
    assert.equal(r.state, 'delivered');
    assert.equal(env.github.thread(16).length, 1);
    assert.equal(r.replyCommentId, env.github.thread(16)[0].id);
    env.clock.advance(MINUTE);
    await env.runTick();
    assert.equal(env.github.postCalls, 1);
  });
});

test('lost publish acknowledgement and marker not found: delivery_unknown, no further comments', async () => {
  await withEnv({}, async (env) => {
    const id = await env.accept('claude', 17);
    await env.runTick();
    env.claude.finish(id, 'Findings.');
    env.github.postModes = ['fail_ambiguous'];
    env.clock.advance(MINUTE);
    await env.runTick();
    const r = await env.row(id);
    assert.equal(r.state, 'delivery_unknown');
    assert.ok(r.replyBody?.includes(r.replyMarker), 'outbox body prepared before the post');
    for (let i = 0; i < 3; i++) {
      env.clock.advance(MINUTE);
      await env.runTick();
    }
    assert.equal(env.github.postCalls, 1);
    assert.equal(env.github.comments.length, 0);
    assert.deepEqual(env.notices.map((n) => n.state), ['delivery_unknown']);
  });
});

test('tick dies mid-publication: next tick finds the posted marker (delivered) or parks delivery_unknown', async () => {
  await withEnv({}, async (env) => {
    // Case 1: the comment was created, the tick died before recording it.
    const posted = await env.accept('codex', 18);
    await env.runTick();
    env.codex.finish(posted, 'A');
    env.github.postModes = ['hang_after_post'];
    env.clock.advance(MINUTE);
    void env.runTick('dying-1');
    await waitFor(async () => (await env.row(posted)).state === 'publishing' && env.github.comments.length === 1, 'codex publishing');
    env.clock.advance(MINUTE);
    await env.runTick('rescuer-1');
    const r1 = await env.row(posted);
    assert.equal(r1.state, 'delivered');
    assert.equal(r1.replyCommentId, env.github.comments[0].id);

    // Case 2: the tick died before the post reached GitHub: no marker, so delivery_unknown.
    const notPosted = await env.accept('claude', 19);
    await env.runTick();
    env.claude.finish(notPosted, 'B');
    env.github.postModes = ['hang_before_post'];
    env.clock.advance(MINUTE);
    void env.runTick('dying-2');
    await waitFor(async () => (await env.row(notPosted)).state === 'publishing', 'claude publishing');
    env.clock.advance(MINUTE);
    await env.runTick('rescuer-2');
    assert.equal((await env.row(notPosted)).state, 'delivery_unknown');
    assert.equal(env.github.comments.length, 1);
    assert.equal(env.github.postCalls, 2, 'no re-post after the crash');
  });
});

test('deleted source: canceled before any provider call, one status comment', async () => {
  await withEnv({}, async (env) => {
    const id = await env.accept('claude', 20);
    env.github.items.clear();
    await env.runTick();
    const r = await env.row(id);
    assert.equal(r.state, 'canceled');
    assert.equal(r.stateReason, 'source_deleted');
    assert.equal(env.claude.createCalls.length, 0);
    assert.equal(env.github.comments.length, 1);
    assert.ok(env.github.comments[0].body.includes(r.replyMarker));
    assert.match(env.github.comments[0].body, /canceled/);
    assert.equal(r.replyCommentId, env.github.comments[0].id);
    env.clock.advance(MINUTE);
    await env.runTick();
    assert.equal(env.github.comments.length, 1);
    assert.equal(env.notices.length, 0);
  });
});

test('command removed by edit cancels; other edits are ignored', async () => {
  await withEnv({}, async (env) => {
    const removed = await env.accept('codex', 21);
    const edited = await env.accept('claude', 22);
    const rr = await env.row(removed);
    env.github.items.get(rr.sourceId!)!.body = 'never mind';
    const re = await env.row(edited);
    env.github.items.get(re.sourceId!)!.body = '@smolpaws claude something else entirely';
    await env.runTick();
    assert.equal((await env.row(removed)).state, 'canceled');
    assert.equal((await env.row(removed)).stateReason, 'command_removed');
    assert.equal((await env.row(edited)).state, 'running');
    assert.equal(env.codex.createCalls.length, 0);
    assert.match(env.claude.createCalls[0].prompt, /review this change for cancellation bugs/);
  });
});

test('question instead of an answer: published as a question, awaiting_action', async () => {
  await withEnv({}, async (env) => {
    const id = await env.accept('claude', 23);
    await env.runTick();
    const s = env.claude.session(id);
    s.events.push({ type: 'agent.message', content: [{ type: 'text', text: 'Which branch should I assess?' }] });
    s.status = 'waiting';
    s.question = 'Which branch should I assess?';
    env.clock.advance(MINUTE);
    await env.runTick();
    const r = await env.row(id);
    assert.equal(r.state, 'awaiting_action');
    assert.equal(r.resultKind, 'question');
    const c = env.github.thread(23);
    assert.equal(c.length, 1);
    assert.match(c[0].body, /asked a question/);
    assert.match(c[0].body, /Which branch should I assess\?/);
    assert.deepEqual(await env.logs.read(id), s.events);
  });
});

test('budget reached: budget_paused, one status comment, one operator notice', async () => {
  await withEnv({}, async (env) => {
    const id = await env.accept('claude', 24);
    await env.runTick();
    const s = env.claude.session(id);
    s.events.push({ type: 'session.status_idle', stop_reason: { type: 'budget_exceeded' } });
    s.status = 'failed';
    s.failureReason = 'budget exceeded';
    env.clock.advance(MINUTE);
    await env.runTick();
    const r = await env.row(id);
    assert.equal(r.state, 'budget_paused');
    assert.equal(env.github.thread(24).length, 1);
    assert.match(env.github.thread(24)[0].body, /paused/);
    assert.deepEqual(env.notices.map((n) => n.state), ['budget_paused']);
    env.clock.advance(MINUTE);
    await env.runTick();
    assert.equal(env.notices.length, 1);
    assert.equal(env.github.comments.length, 1);
    assert.deepEqual(await env.logs.read(id), s.events);
  });
});

test('watchdog: session canceled, failed with reason watchdog, status comment and operator notice', async () => {
  await withEnv({}, async (env) => {
    const id = await env.accept('codex', 25);
    await env.runTick();
    for (let i = 0; i < 21; i++) {
      env.clock.advance(MINUTE);
      await env.runTick();
    }
    const r = await env.row(id);
    assert.equal(r.state, 'failed');
    assert.match(r.stateReason ?? '', /^watchdog/);
    assert.deepEqual(env.codex.cancelCalls, ['codex-sess-1']);
    assert.equal(env.github.thread(25).length, 1);
    assert.match(env.github.thread(25)[0].body, /watchdog/);
    assert.equal(env.notices.length, 1);
    assert.equal(env.notices[0].state, 'failed');
    assert.match(env.notices[0].body, /watchdog/);
    assert.match(env.notices[0].body, /codex-sess-1/);
    assert.equal(r.operatorNotified, 'failed');
    assert.ok(await env.logs.read(id));
    assert.match(r.stateReason ?? '', /session canceled$/);
  });
});

test('watchdog: a failed cancel is reported as failed, not as canceled', async () => {
  await withEnv({}, async (env) => {
    const id = await env.accept('codex', 34);
    await env.runTick();
    env.codex.cancelFails = true;
    for (let i = 0; i < 21; i++) {
      env.clock.advance(MINUTE);
      await env.runTick();
    }
    const r = await env.row(id);
    assert.equal(r.state, 'failed');
    assert.match(r.stateReason ?? '', /cancel failed, so the session may still be running/);
    assert.doesNotMatch(r.stateReason ?? '', /session canceled/);
    assert.equal(env.notices.length, 1);
    assert.match(env.notices[0].body, /may still be running/);
  });
});

test('provider failure without a reason: failed with status comment and operator notice', async () => {
  await withEnv({}, async (env) => {
    const id = await env.accept('codex', 26);
    await env.runTick();
    env.codex.session(id).status = 'failed';
    env.clock.advance(MINUTE);
    await env.runTick();
    const r = await env.row(id);
    assert.equal(r.state, 'failed');
    assert.equal(env.github.thread(26).length, 1);
    assert.equal(env.notices.length, 1);
  });
});

test('non-retryable provider rejection: failed, status comment, no recovery lookup', async () => {
  await withEnv({}, async (env) => {
    const id = await env.accept('claude', 27);
    env.claude.createModes = ['reject'];
    await env.runTick();
    const r = await env.row(id);
    assert.equal(r.state, 'failed');
    assert.equal(env.claude.findCalls, 0);
    assert.equal(env.github.thread(27).length, 1);
  });
});

test('stale head: reply says the PR head moved since assessment', async () => {
  await withEnv({}, async (env) => {
    const id = await env.accept('codex', 28);
    await env.runTick();
    env.github.heads.set(28, SHA_B);
    env.codex.finish(id, 'ok');
    env.clock.advance(MINUTE);
    await env.runTick();
    const r = await env.row(id);
    assert.equal(r.state, 'delivered');
    assert.equal(r.targetSha, SHA_A);
    const body = env.github.thread(28)[0].body;
    assert.ok(body.includes(`target commit \`${SHA_A.slice(0, 12)}\``));
    assert.ok(body.includes(`PR head has since moved to \`${SHA_B.slice(0, 12)}\``));
  });
});

test('replies follow the repository id: renamed repo gets the new name, unreachable repo gets nothing', async () => {
  await withEnv({}, async (env) => {
    const renamed = await env.accept('codex', 31);
    const gone = await env.accept('claude', 32);
    await env.runTick();
    env.codex.finish(renamed, 'ok');
    env.claude.finish(gone, 'ok');
    env.github.repoName = 'smolpaws/renamed';
    env.clock.advance(MINUTE);
    await env.runTick();
    const r = await env.row(renamed);
    assert.equal(r.state, 'delivered');
    assert.ok(env.github.postedRepos.length > 0);
    assert.ok(env.github.postedRepos.every((n) => n === 'smolpaws/renamed'));

    env.github.repoName = null;
    const before = env.github.postCalls;
    const late = await env.accept('codex', 33);
    await env.runTick();
    env.codex.finish(late, 'ok');
    env.clock.advance(MINUTE);
    await env.runTick();
    const g = await env.row(late);
    assert.equal(g.state, 'failed');
    assert.match(g.stateReason ?? '', /no longer reachable/);
    assert.equal(env.github.postCalls, before);
  });
});

test('publishEnabled=false: shadow mode posts nothing', async () => {
  await withEnv({ publishEnabled: false }, async (env) => {
    const id = await env.accept('claude', 29);
    const gone = await env.accept('codex', 30);
    env.github.items.delete((await env.row(gone)).sourceId!);
    await env.runTick();
    env.claude.finish(id, 'shadow answer');
    for (let i = 0; i < 3; i++) {
      env.clock.advance(MINUTE);
      await env.runTick();
    }
    assert.equal((await env.row(id)).state, 'result_ready');
    assert.equal((await env.row(id)).resultText, 'shadow answer');
    assert.equal((await env.row(gone)).state, 'canceled');
    assert.equal(env.github.postCalls, 0);
    assert.equal(env.github.comments.length, 0);
  });
});

test('two concurrent ticks never double-dispatch', async () => {
  await withEnv({ maxConcurrent: 10 }, async (env) => {
    const ids: string[] = [];
    for (let i = 0; i < 4; i++) ids.push(await env.accept(i % 2 ? 'claude' : 'codex', 40 + i));
    env.claude.createModes = Array(10).fill('slow');
    env.codex.createModes = Array(10).fill('slow');
    for (let round = 0; round < 3; round++) {
      await Promise.all([env.runTick(`a${round}`), env.runTick(`b${round}`), env.runTick(`c${round}`)]);
      env.clock.advance(MINUTE);
    }
    for (const id of ids) {
      const p = (await env.row(id)).provider === 'claude' ? env.claude : env.codex;
      assert.equal(p.createCalls.filter((c) => c.requestId === id).length, 1, `one create for ${id}`);
      assert.equal((await env.row(id)).state, 'running');
    }
    for (const id of ids) ((await env.row(id)).provider === 'claude' ? env.claude : env.codex).finish(id, `answer ${id}`);
    await Promise.all([env.runTick('x'), env.runTick('y')]);
    for (const id of ids) assert.equal((await env.row(id)).state, 'delivered');
    assert.equal(env.github.comments.length, 4, 'one reply per request');
  });
});

test('replies never contain command tokens even when the agent writes them', async () => {
  await withEnv({}, async (env) => {
    const id = await env.accept('claude', 50, 'check @smolpaws claude twice');
    await env.runTick();
    env.claude.finish(id, 'You could ask @smolpaws codex or @SmolPaws claude, or ping @codex / @claude.');
    env.clock.advance(MINUTE);
    await env.runTick();
    const body = env.github.thread(50)[0].body;
    assert.doesNotMatch(body, /@(smolpaws|codex|claude)\b/i);
    assert.match(body, /@​smolpaws codex/);
  });
});

test('published findings preserve clickable destinations but silence adjacent router handles', async () => {
  await withEnv({}, async (env) => {
    const id = await env.accept('claude', 50);
    await env.runTick();
    const link = '[log](https://example.org/runs?owner=@codex)';
    env.claude.finish(id, `See ${link}; ask @claude about it.`);
    env.clock.advance(MINUTE);
    await env.runTick();
    const body = env.github.thread(50)[0].body;
    assert.ok(body.includes(link));
    assert.ok(body.includes('ask @\u200bclaude'));
  });
});

test('secrets in the answer are scrubbed from the public reply', async () => {
  await withEnv({}, async (env) => {
    const id = await env.accept('codex', 51);
    await env.runTick();
    const token = 'ghp_' + 'A1b2C3d4E5f6G7h8I9j0K1l2M3n4O5p6Q7r8';
    env.codex.finish(id, `The env printed ${token}`);
    env.clock.advance(MINUTE);
    await env.runTick();
    assert.ok(!env.github.thread(51)[0].body.includes(token));
    const log = JSON.stringify(await env.logs.read(id));
    assert.ok(!log.includes(token), 'run log scrubbed too');
  });
});

test('tick budget: stops starting new work once the budget elapses', async () => {
  await withEnv({ maxConcurrent: 10, tickBudgetMs: 25_000 }, async (env) => {
    const ids: string[] = [];
    for (let i = 0; i < 6; i++) ids.push(await env.accept('codex', 60 + i));
    env.codex.onCreate = () => env.clock.advance(10_000); // each dispatch "takes" 10 s
    const s = await env.runTick();
    assert.equal(s.claimed, 6);
    assert.equal(s.processed, 3);
    assert.equal(s.skippedForBudget, 3);
    assert.ok(s.budgetExhausted);
    const states = await Promise.all(ids.map(async (id) => (await env.row(id)).state));
    assert.equal(states.filter((x) => x === 'running').length, 3);
    assert.equal(states.filter((x) => x === 'accepted').length, 3);
    assert.equal(env.codex.createCalls.length, 3);
    // Skipped rows were released, so the very next tick picks them up.
    const s2 = await env.runTick();
    assert.ok(s2.claimed >= 3);
  });
});

test('GitHub rate limit: row backs off until resetAt', async () => {
  await withEnv({}, async (env) => {
    const id = await env.accept('claude', 70);
    const resetAt = T0 + 30 * 60_000;
    env.github.getItemError = new GithubRateLimitError('rate limited', 403, 'https://api.github.com/x', resetAt);
    const s = await env.runTick();
    assert.equal(s.rateLimitedUntil, resetAt);
    const r = await env.row(id);
    assert.equal(r.state, 'accepted');
    assert.equal(r.nextAttemptAt, resetAt);
    assert.equal(env.claude.createCalls.length, 0);
    env.github.getItemError = undefined;
    env.clock.advance(MINUTE);
    assert.equal((await env.runTick()).claimed, 0);
    env.clock.t = resetAt;
    await env.runTick();
    assert.equal((await env.row(id)).state, 'running');
  });
});

test('rate limit on publish is not ambiguous: retried later without a marker lookup verdict', async () => {
  await withEnv({}, async (env) => {
    const id = await env.accept('codex', 71);
    await env.runTick();
    env.codex.finish(id, 'done');
    env.github.postModes = ['rate_limited'];
    env.clock.advance(MINUTE);
    await env.runTick();
    assert.equal((await env.row(id)).state, 'publishing');
    env.clock.t = T0 + 3_600_000;
    await env.runTick();
    assert.equal((await env.row(id)).state, 'delivered');
    assert.equal(env.github.comments.length, 1);
  });
});

test('a stale lease cannot overwrite newer progress', async () => {
  await withEnv({}, async (env) => {
    const id = await env.accept('codex', 72);
    const [claimed] = await env.ledger.claimDue('old', env.clock.now(), 60_000, 1, env.deps.policy);
    env.clock.advance(MINUTE);
    await env.runTick();
    assert.equal((await env.row(id)).state, 'running');
    const res = await env.ledger.advance(claimed.lease, { state: 'failed' }, env.clock.now());
    assert.equal(res.ok, false);
    assert.equal((await env.row(id)).state, 'running');
  });
});

test('a failing operator channel never holds the row: final state now, notice delivered later, once', async () => {
  await withEnv({ maxConcurrent: 1 }, async (env) => {
    const id = await env.accept('codex', 26);
    await env.runTick();
    noticeFailures = 3;
    for (let i = 0; i < 21; i++) {
      env.clock.advance(MINUTE);
      await env.runTick();
    }
    let r = await env.row(id);
    assert.equal(r.state, 'failed', 'reaches its final state although the notice failed');
    assert.equal(env.notices.length, 0);
    // The slot is free: a new request on another thread dispatches.
    const next = await env.accept('codex', 27);
    for (let i = 0; i < 4; i++) {
      env.clock.advance(MINUTE);
      await env.runTick();
    }
    assert.notEqual((await env.row(next)).state, 'accepted');
    r = await env.row(id);
    assert.equal(env.notices.filter((n) => n.requestId === id).length, 1, 'notice sent once the channel recovers');
    assert.equal(r.operatorNotified, 'failed');
    noticeFailures = 0;
  });
});
