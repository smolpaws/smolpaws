import assert from 'node:assert/strict';
import { after, before, beforeEach, describe, test } from 'node:test';
import { handleRouterApi, sha256Hex, type RouterApiDeps } from '../../managedAgents/http.js';
import { createD1Ledger } from '../../managedAgents/ledger.js';
import type { RouterPolicy } from '../../managedAgents/types.js';
import { createWorkerdHarness, type WorkerdHarness } from '../helpers/workerd.js';

const REPO_ID = 1043426082;
const AGENT_TOKEN = 'agent-token-0123456789abcdef';
const OTHER_TOKEN = 'other-token-fedcba9876543210';

function policy(overrides: Partial<RouterPolicy> = {}): RouterPolicy {
  return {
    version: 'test.1',
    allowedRepoIds: [REPO_ID],
    requesterGithubIds: ['6080905'],
    agentGithubId: '999',
    agentLogin: 'smolpaws',
    servicePrincipals: ['smolpaws-agent', 'other-agent'],
    activationTime: 0,
    intakeEnabled: true,
    publishEnabled: false,
    providerEnabled: { claude: true, codex: true },
    maxConcurrent: 2,
    dailyLimit: 20,
    watchdogMs: 20 * 60_000,
    maxRequestBytes: 16 * 1024,
    contextMaxComments: 20,
    contextMaxBytes: 32 * 1024,
    contextPerCommentBytes: 4 * 1024,
    scanOverlapMs: 120_000,
    tickBudgetMs: 25_000,
    leaseMs: 60_000,
    logRetentionDays: 90,
    runViewerBaseUrl: 'https://router.example/runs',
    ...overrides,
  };
}

const body = (overrides: Record<string, unknown> = {}) => ({
  provider: 'codex',
  repository: 'OpenHands/software-agent-sdk',
  repository_id: REPO_ID,
  thread_number: 42,
  thread_kind: 'pull',
  client_request_id: 'sp:conv-1:action-1',
  request: 'review this change for cancellation bugs',
  ...overrides,
});

function post(payload: unknown, token: string | null = AGENT_TOKEN, raw?: string): Request {
  const headers: Record<string, string> = { 'content-type': 'application/json' };
  if (token !== null) headers.authorization = `Bearer ${token}`;
  return new Request('https://worker.example/router/requests', {
    method: 'POST', headers, body: raw ?? JSON.stringify(payload),
  });
}

function get(path: string, token: string | null = AGENT_TOKEN): Request {
  const headers: Record<string, string> = {};
  if (token !== null) headers.authorization = `Bearer ${token}`;
  return new Request(`https://worker.example${path}`, { headers });
}

describe('router HTTP API (real D1 ledger)', () => {
  let harness: WorkerdHarness;
  let deps: RouterApiDeps;
  let now = Date.UTC(2026, 11, 5, 12);

  before(async () => { harness = await createWorkerdHarness(); });
  after(async () => { await harness?.dispose(); });
  beforeEach(async () => {
    await harness.db.batch([
      harness.db.prepare('DELETE FROM router_requests'),
      harness.db.prepare('DELETE FROM router_budget'),
    ]);
    now += 1000;
    deps = {
      ledger: createD1Ledger(harness.db),
      policy: policy(),
      clock: { now: () => now },
      serviceTokens: {
        'smolpaws-agent': await sha256Hex(AGENT_TOKEN),
        'other-agent': await sha256Hex(OTHER_TOKEN),
      },
      // GitHub's answer for the allowlisted repository id (a PR thread).
      resolveTarget: async (repoId, threadNumber) =>
        repoId === 1043426082 && threadNumber < 10_000 ? { repoFullName: 'OpenHands/software-agent-sdk', threadKind: 'pull' } : null,
    };
  });

  async function call(request: Request): Promise<{ status: number; json: any }> {
    const response = await handleRouterApi(request, deps);
    assert.ok(response, 'router path must be handled');
    return { status: response.status, json: await response.json() };
  }

  test('unrelated paths are not handled', async () => {
    assert.equal(await handleRouterApi(get('/notifications'), deps), null);
    assert.equal(await handleRouterApi(get('/router/requestsX'), deps), null);
  });

  test('missing, malformed or unknown bearer token is 401 and writes nothing', async () => {
    for (const request of [
      post(body(), null),
      post(body(), 'wrong-token'),
      new Request('https://worker.example/router/requests', { method: 'POST', headers: { authorization: `Basic ${AGENT_TOKEN}`, 'content-type': 'application/json' }, body: JSON.stringify(body()) }),
      get('/router/requests/anything', null),
      get('/router/requests?client_request_id=x&provider=codex', 'nope'),
    ]) {
      const { status, json } = await call(request);
      assert.equal(status, 401);
      assert.equal(json.error, 'unauthenticated');
    }
    const count = await harness.db.prepare('SELECT COUNT(*) AS n FROM router_requests').first<{ n: number }>();
    assert.equal(count?.n, 0);
  });

  test('creates a direct request attributed to the token principal', async () => {
    const { status, json } = await call(post(body()));
    assert.equal(status, 201);
    assert.equal(json.status, 'created');
    assert.equal(json.state, 'accepted');
    assert.equal(json.run_url, `https://router.example/runs/${json.request_id}`);
    const row = await deps.ledger.get(json.request_id);
    assert.equal(row?.intakeKind, 'direct');
    assert.equal(row?.surface, 'direct');
    assert.equal(row?.requesterKind, 'service');
    assert.equal(row?.requesterId, 'smolpaws-agent');
    assert.equal(row?.repoId, REPO_ID);
    assert.equal(row?.threadKind, 'pull');
    assert.equal(row?.frozenRequest, 'review this change for cancellation bugs');
  });

  test('principal or requester fields in the payload are rejected', async () => {
    for (const field of ['principal', 'requester', 'requester_id', 'requesterId', 'surface', 'intake_kind']) {
      const { status, json } = await call(post(body({ [field]: 'other-agent' })));
      assert.equal(status, 422, field);
      assert.equal(json.field, field);
    }
    const { status } = await call(post(body({ extra: 1 })));
    assert.equal(status, 422);
    const count = await harness.db.prepare('SELECT COUNT(*) AS n FROM router_requests').first<{ n: number }>();
    assert.equal(count?.n, 0);
  });

  test('a retry with the same client id returns the same request', async () => {
    const first = await call(post(body()));
    const second = await call(post(body()));
    assert.equal(first.status, 201);
    assert.equal(second.status, 200);
    assert.equal(second.json.status, 'existing');
    assert.equal(second.json.request_id, first.json.request_id);
    // The same client id under another principal is a different request.
    const other = await call(post(body(), OTHER_TOKEN));
    assert.equal(other.status, 201);
    assert.notEqual(other.json.request_id, first.json.request_id);
  });

  test('different content under the same client id is a 409 conflict', async () => {
    const first = await call(post(body()));
    const { status, json } = await call(post(body({ request: 'something else entirely' })));
    assert.equal(status, 409);
    assert.equal(json.status, 'conflict');
    assert.equal(json.request_id, first.json.request_id);
  });

  test('validation errors are 4xx and name the field', async () => {
    const cases: Array<[Record<string, unknown>, string]> = [
      [{ provider: 'gemini' }, 'provider'],
      [{ repository: 'not-a-repo' }, 'repository'],
      [{ repository_id: '1043426082' }, 'repository_id'],
      [{ thread_number: 0 }, 'thread_number'],
      [{ thread_number: 1.5 }, 'thread_number'],
      [{ thread_kind: 'discussion' }, 'thread_kind'],
      [{ client_request_id: '' }, 'client_request_id'],
      [{ client_request_id: 'has space' }, 'client_request_id'],
      [{ client_request_id: 'x'.repeat(129) }, 'client_request_id'],
      [{ request: 7 }, 'request'],
    ];
    for (const [override, field] of cases) {
      const { status, json } = await call(post(body(override)));
      assert.equal(status, 422, JSON.stringify(override));
      assert.equal(json.field, field);
    }
    assert.equal((await call(post(null, AGENT_TOKEN, '{not json'))).status, 400);
    assert.equal((await call(post([1, 2]))).status, 422);
    assert.equal((await call(post(body({ client_request_id: 'a'.repeat(128) })))).status, 201);
  });

  test('ledger reject reasons are surfaced', async () => {
    assert.deepEqual((await call(post(body({ repository_id: 1 })))).json, { error: 'rejected', reason: 'repo_not_allowed' });
    assert.equal((await call(post(body({ repository_id: 1 })))).status, 403);
    const empty = await call(post(body({ request: '   ' })));
    assert.equal(empty.status, 422);
    assert.equal(empty.json.reason, 'request_empty');
    const large = await call(post(body({ request: 'x'.repeat(16 * 1024 + 1) })));
    assert.equal(large.status, 422);
    assert.equal(large.json.reason, 'request_too_large');

    deps.policy = policy({ providerEnabled: { claude: true, codex: false } });
    assert.equal((await call(post(body()))).json.reason, 'provider_disabled');
    deps.policy = policy({ servicePrincipals: ['other-agent'] });
    const notAllowed = await call(post(body()));
    assert.equal(notAllowed.status, 403);
    assert.equal(notAllowed.json.reason, 'requester_not_allowed');
    deps.policy = policy({ dailyLimit: 1 });
    assert.equal((await call(post(body()))).status, 201);
    const budget = await call(post(body({ client_request_id: 'sp:conv-1:action-2' })));
    assert.equal(budget.status, 429);
    assert.equal(budget.json.reason, 'daily_budget_exhausted');
  });

  test('status by id and by client id, own requests only', async () => {
    const created = await call(post(body()));
    const id = created.json.request_id;
    const byId = await call(get(`/router/requests/${id}`));
    assert.equal(byId.status, 200);
    assert.equal(byId.json.request_id, id);
    assert.equal(byId.json.state, 'accepted');
    assert.equal(byId.json.provider, 'codex');
    assert.equal(byId.json.state_reason, null);
    assert.equal(byId.json.reply_url, null);
    assert.equal(byId.json.result_kind, null);
    assert.equal(byId.json.run_url, `https://router.example/runs/${id}`);
    assert.equal(byId.json.created_at, new Date(now).toISOString());
    assert.equal(byId.json.completed_at, null);

    const byClient = await call(get('/router/requests?client_request_id=sp%3Aconv-1%3Aaction-1&provider=codex'));
    assert.equal(byClient.status, 200);
    assert.equal(byClient.json.request_id, id);

    // Another principal cannot see it, by either route.
    assert.equal((await call(get(`/router/requests/${id}`, OTHER_TOKEN))).status, 404);
    assert.equal((await call(get('/router/requests?client_request_id=sp%3Aconv-1%3Aaction-1&provider=codex', OTHER_TOKEN))).status, 404);
    // Wrong provider or unknown id.
    assert.equal((await call(get('/router/requests?client_request_id=sp%3Aconv-1%3Aaction-1&provider=claude'))).status, 404);
    assert.equal((await call(get('/router/requests/does-not-exist'))).status, 404);
    // Missing query params.
    assert.equal((await call(get('/router/requests?provider=codex'))).status, 422);
    assert.equal((await call(get('/router/requests?client_request_id=x'))).status, 422);
  });

  test('GitHub-intake rows are never visible through the direct status API', async () => {
    const result = await deps.ledger.accept({
      intakeKind: 'github', provider: 'claude', repoId: REPO_ID, repoFullName: 'OpenHands/software-agent-sdk',
      threadNumber: 7, threadKind: 'issue', surface: 'issue_comment', sourceId: 123,
      requesterKind: 'github_user', requesterId: '6080905', request: 'explain',
    }, deps.policy, now);
    assert.equal(result.status, 'created');
    assert.equal((await call(get(`/router/requests/${result.status === 'created' ? result.requestId : ''}`))).status, 404);
  });

  test('the repository name and thread kind come from GitHub, not the caller', async () => {
    const spoofed = await call(post(body({ repository: "attacker/elsewhere" })));
    assert.equal(spoofed.status, 422);
    assert.match(JSON.stringify(spoofed.json), /repository/);
    assert.equal((await harness.db.prepare('SELECT count(*) AS n FROM router_requests').first<{ n: number }>())!.n, 0);
    const missing = await call(post(body({ thread_number: 99_999 })));
    assert.equal(missing.status, 422);
    const kind = await call(post(body({ thread_kind: 'issue', client_request_id: 'kind-1' })));
    assert.equal(kind.status, 201);
    const row = await harness.db.prepare('SELECT repo_full_name, thread_kind FROM router_requests WHERE id = ?').bind(kind.json.request_id).first<{ repo_full_name: string; thread_kind: string }>();
    assert.deepEqual(row, { repo_full_name: 'OpenHands/software-agent-sdk', thread_kind: 'pull' });
  });

  test('wrong methods are 405', async () => {
    const del = await handleRouterApi(new Request('https://worker.example/router/requests', { method: 'DELETE', headers: { authorization: `Bearer ${AGENT_TOKEN}` } }), deps);
    assert.equal(del?.status, 405);
    const postItem = await handleRouterApi(new Request('https://worker.example/router/requests/x', { method: 'POST', headers: { authorization: `Bearer ${AGENT_TOKEN}` } }), deps);
    assert.equal(postItem?.status, 405);
  });
});
