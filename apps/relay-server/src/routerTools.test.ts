import assert from 'node:assert/strict';
import test from 'node:test';
import { deriveClientRequestId, routerTools, type RouterToolOptions } from './routerTools.js';

const TOKEN = 'secret-router-token-abc123';
const BASE = 'https://router.example';

interface Call { url: string; init: RequestInit | undefined }

function fakeFetch(respond: (call: Call) => Response | Promise<Response>) {
  const calls: Call[] = [];
  const fetch = async (url: string, init?: RequestInit) => {
    const call = { url, init };
    calls.push(call);
    return respond(call);
  };
  return { calls, fetch };
}

const json = (status: number, body: unknown) => new Response(JSON.stringify(body), { status, headers: { 'content-type': 'application/json' } });

function tools(options: RouterToolOptions, conversationId = 'conv-1') {
  const list = routerTools(conversationId, { url: BASE, token: async () => TOKEN, ...options });
  const byName = (name: string) => {
    const tool = list.find(t => t.name === name);
    assert.ok(tool, name);
    return tool;
  };
  return { list, ask_codex: byName('ask_codex'), ask_claude: byName('ask_claude'), status: byName('router_request_status') };
}

const ask = { repository: 'OpenHands/software-agent-sdk', repository_id: 1043426082, thread_number: 42, thread_kind: 'pull', request: 'review for cancellation bugs' };
const ctx = (actionEventId: string) => ({ actionEventId, toolCallId: 'call' });

function assertNoToken(text: string) {
  assert.ok(!text.includes(TOKEN), 'tool result must not contain the token');
}

test('not offered without a router URL', () => {
  const previous = process.env.SMOLPAWS_ROUTER_URL;
  delete process.env.SMOLPAWS_ROUTER_URL;
  try { assert.equal(routerTools('conv').length, 0); } finally { if (previous !== undefined) process.env.SMOLPAWS_ROUTER_URL = previous; }
  assert.deepEqual(routerTools('conv', { url: BASE }).map(t => t.name), ['ask_codex', 'ask_claude', 'router_request_status']);
  for (const tool of routerTools('conv', { url: BASE })) assert.equal(tool.meta?.smolpaws_execution_context, true);
});

test('ask_codex posts the expected request with bearer auth and returns id, state, run URL', async () => {
  const { calls, fetch } = fakeFetch(() => json(201, { request_id: 'req-1', status: 'created', state: 'accepted', run_url: 'https://router.example/runs/req-1' }));
  const { ask_codex } = tools({ fetch, url: `${BASE}/` });
  const result = await ask_codex.execute(ask, ctx('action-1')) as { text: string; is_error: boolean };
  assert.equal(result.is_error, false);
  const out = JSON.parse(result.text);
  assert.equal(out.request_id, 'req-1');
  assert.equal(out.state, 'accepted');
  assert.equal(out.run_url, 'https://router.example/runs/req-1');
  assert.equal(out.client_request_id, deriveClientRequestId('conv-1', 'action-1'));
  assertNoToken(result.text);

  assert.equal(calls.length, 1);
  assert.equal(calls[0].url, `${BASE}/router/requests`);
  assert.equal(calls[0].init?.method, 'POST');
  const headers = calls[0].init?.headers as Record<string, string>;
  assert.equal(headers.authorization, `Bearer ${TOKEN}`);
  assert.equal(headers['content-type'], 'application/json');
  const body = JSON.parse(String(calls[0].init?.body));
  assert.deepEqual(body, {
    provider: 'codex', repository: 'OpenHands/software-agent-sdk', repository_id: 1043426082, thread_number: 42,
    thread_kind: 'pull', client_request_id: deriveClientRequestId('conv-1', 'action-1'), request: 'review for cancellation bugs',
  });
  assert.ok(!('principal' in body) && !('requester' in body), 'identity comes only from the token');
  assert.match(body.client_request_id, /^[A-Za-z0-9._:-]{1,128}$/);
});

test('ask_claude sends provider claude', async () => {
  const { calls, fetch } = fakeFetch(() => json(201, { request_id: 'r', status: 'created', state: 'accepted', run_url: 'u' }));
  await tools({ fetch }).ask_claude.execute(ask, ctx('a'));
  assert.equal(JSON.parse(String(calls[0].init?.body)).provider, 'claude');
});

test('a retried tool call reuses the client request id; a new call or conversation does not', async () => {
  const { calls, fetch } = fakeFetch(() => json(200, { request_id: 'req-1', status: 'existing', state: 'running', run_url: 'u' }));
  const { ask_codex } = tools({ fetch });
  await ask_codex.execute(ask, ctx('action-1'));
  await ask_codex.execute(ask, ctx('action-1'));
  await ask_codex.execute(ask, ctx('action-2'));
  await tools({ fetch }, 'conv-2').ask_codex.execute(ask, ctx('action-1'));
  const ids = calls.map(c => JSON.parse(String(c.init?.body)).client_request_id);
  assert.equal(ids[0], ids[1]);
  assert.notEqual(ids[0], ids[2]);
  assert.notEqual(ids[0], ids[3]);
  // An explicit id wins, for a deliberate retry from a later turn.
  await ask_codex.execute({ ...ask, client_request_id: 'manual.retry-1' }, ctx('action-9'));
  assert.equal(JSON.parse(String(calls[4].init?.body)).client_request_id, 'manual.retry-1');
});

test('without an action identity and no explicit id the call is refused before any request', async () => {
  const { calls, fetch } = fakeFetch(() => json(201, {}));
  const result = await tools({ fetch }).ask_codex.execute(ask) as { is_error: boolean };
  assert.equal(result.is_error, true);
  assert.equal(calls.length, 0);
});

test('requires repository, thread number and a non-empty request', async () => {
  const { fetch } = fakeFetch(() => json(201, {}));
  const { ask_codex } = tools({ fetch });
  await assert.rejects(ask_codex.execute({ thread_number: 1, request: 'x' }, ctx('a')));
  await assert.rejects(ask_codex.execute({ repository: 'a/b', request: 'x' }, ctx('a')));
  await assert.rejects(ask_codex.execute({ repository: 'a/b', thread_number: 1, request: '  ' }, ctx('a')));
  await assert.rejects(ask_codex.execute({ repository: 'nope', thread_number: 1, request: 'x' }, ctx('a')));
  await assert.rejects(ask_codex.execute({ repository: 'a/..', thread_number: 1, request: 'x' }, ctx('a')));
  await assert.rejects(ask_codex.execute({ ...ask, principal: 'someone' }, ctx('a')));
});

test('looks up repository id and thread kind on GitHub when omitted', async () => {
  const { calls, fetch } = fakeFetch(({ url }) => {
    if (url === 'https://api.github.test/repos/OpenHands/software-agent-sdk') return json(200, { id: 1043426082 });
    if (url === 'https://api.github.test/repos/OpenHands/software-agent-sdk/issues/42') return json(200, { number: 42, pull_request: { url: 'x' } });
    return json(201, { request_id: 'r', status: 'created', state: 'accepted', run_url: 'u' });
  });
  const { repository, thread_number, request } = ask;
  const result = await tools({ fetch, githubApiUrl: 'https://api.github.test' }).ask_codex.execute({ repository, thread_number, request }, ctx('a')) as { is_error: boolean };
  assert.equal(result.is_error, false);
  const routerCall = calls.find(c => c.url.startsWith(BASE));
  const body = JSON.parse(String(routerCall?.init?.body));
  assert.equal(body.repository_id, 1043426082);
  assert.equal(body.thread_kind, 'pull');
  for (const call of calls.filter(c => !c.url.startsWith(BASE))) {
    assert.equal((call.init?.headers as Record<string, string>).authorization, undefined, 'the router token never goes to GitHub');
  }
});

test('maps router errors without leaking the token', async () => {
  const cases: Array<[Response | Error, RegExp]> = [
    [json(401, { error: 'unauthenticated' }), /rejected the SmolPaws service credential/],
    [json(409, { error: 'conflict', request_id: 'req-old', reason: 'client_request_id reused with different content' }), /already used for different content \(request req-old\)/],
    [json(403, { error: 'rejected', reason: 'repo_not_allowed' }), /rejected the request: repo_not_allowed/],
    [json(422, { error: 'rejected', reason: 'request_too_large' }), /rejected the request: request_too_large/],
    [json(429, { error: 'rejected', reason: 'daily_budget_exhausted' }), /daily_budget_exhausted/],
    [json(422, { error: 'invalid_request', field: 'thread_number', message: 'expected a positive integer' }), /invalid \(thread_number: expected a positive integer\)/],
    [json(503, {}), /temporarily unavailable \(503\).*client_request_id.*"client_request_id":"smolpaws\./],
    [new Response('<html>oops</html>', { status: 502 }), /temporarily unavailable \(502\)/],
    [new TypeError(`fetch failed for Bearer ${TOKEN}`), /could not be reached.*"client_request_id":"smolpaws\./],
  ];
  for (const [response, pattern] of cases) {
    const { fetch } = fakeFetch(() => { if (response instanceof Error) throw response; return response; });
    const result = await tools({ fetch }).ask_codex.execute(ask, ctx('a')) as { text: string; is_error: boolean };
    assert.equal(result.is_error, true, String(pattern));
    assert.match(result.text, pattern);
    assertNoToken(result.text);
  }
});

test('missing credential is a clear error and makes no request', async () => {
  const { calls, fetch } = fakeFetch(() => json(201, {}));
  const result = await routerTools('c', { url: BASE, fetch, token: async () => null }).find(t => t.name === 'ask_codex')!
    .execute(ask, ctx('a')) as { text: string; is_error: boolean };
  assert.equal(result.is_error, true);
  assert.match(result.text, /SMOLPAWS_ROUTER_TOKEN/);
  assert.equal(calls.length, 0);
});

test('router_request_status reads by request id or by client id + provider', async () => {
  const status = { request_id: 'req-1', state: 'delivered', state_reason: null, provider: 'codex', reply_url: 'https://github.com/x', run_url: 'u', result_kind: 'answer' };
  const { calls, fetch } = fakeFetch(({ url }) => url.endsWith('/missing') ? json(404, { error: 'not_found' }) : json(200, status));
  const tool = tools({ fetch }).status;
  const byId = await tool.execute({ request_id: 'req-1' }) as { text: string; is_error: boolean };
  assert.deepEqual(JSON.parse(byId.text), status);
  assert.equal(calls[0].url, `${BASE}/router/requests/req-1`);
  assert.equal(calls[0].init?.method, 'GET');
  assert.equal((calls[0].init?.headers as Record<string, string>).authorization, `Bearer ${TOKEN}`);
  await tool.execute({ client_request_id: 'smolpaws.abc', provider: 'claude' });
  assert.equal(calls[1].url, `${BASE}/router/requests?client_request_id=smolpaws.abc&provider=claude`);
  const missing = await tool.execute({ request_id: 'missing' }) as { text: string; is_error: boolean };
  assert.equal(missing.is_error, true);
  assert.match(missing.text, /No such request/);
  await assert.rejects(tool.execute({ client_request_id: 'x' }));
  await assert.rejects(tool.execute({}));
});
