import assert from 'node:assert/strict';
import { test } from 'node:test';
import { createWorkerdHarness } from '../helpers/workerd.js';
import { createD1Ledger } from '../../managedAgents/ledger.js';
import { createR2RunLogStore } from '../../managedAgents/transcripts.js';
import { handleRunsRoute, normalizeEvent, renderRunPage, verifyAccessJwt, type AccessConfig } from '../../managedAgents/viewer.js';
import type { RouterPolicy, RouterRequest } from '../../managedAgents/types.js';

const T0 = Date.UTC(2026, 11, 5, 12, 0, 0);
const TEAM = 'smolpaws.cloudflareaccess.com';
const AUD = 'aud-tag-123';

function row(overrides: Partial<RouterRequest> = {}): RouterRequest {
  return {
    id: 'req-1',
    intakeKind: 'github',
    intakeKey: 'github:1:issue_comment:5:claude',
    contentHash: 'h',
    provider: 'claude',
    repoId: 1,
    repoFullName: 'OpenHands/software-agent-sdk',
    threadNumber: 5,
    threadKind: 'pull',
    surface: 'issue_comment',
    sourceId: 5,
    sourceUrl: 'https://github.com/OpenHands/software-agent-sdk/pull/5#issuecomment-5',
    requesterKind: 'github_user',
    requesterId: '6080905',
    requesterLogin: 'enyst',
    frozenRequest: 'review this',
    contextSnapshot: 'BEGIN UNTRUSTED THREAD CONTEXT',
    contextTruncated: false,
    policyVersion: 'v1',
    targetSha: 'a'.repeat(40),
    state: 'delivered',
    stateReason: null,
    providerSessionId: 'sess_1',
    providerModel: 'claude-opus-4-5',
    logKey: 'runs/req-1/events.jsonl',
    logCursor: null,
    logBytes: 100,
    resultKind: 'answer',
    resultText: 'All good',
    usageJson: '{"input_tokens":1200,"output_tokens":300}',
    attempts: 1,
    nextAttemptAt: T0,
    watchdogAt: null,
    leaseOwner: null,
    leaseExpiresAt: null,
    leaseVersion: 3,
    budgetDay: '2026-12-05',
    replyMarker: '<!-- smolpaws-router:run=req-1 -->',
    replyBody: null,
    replyCommentId: 1,
    replyUrl: 'https://github.com/OpenHands/software-agent-sdk/pull/5#issuecomment-1',
    operatorNotified: null,
    createdAt: T0,
    updatedAt: T0,
    dispatchedAt: T0 + 1000,
    completedAt: T0 + 125_000,
    ...overrides,
  };
}

const XSS = [
  '<script>alert(1)</script>',
  '"><img src=x onerror=alert(1)>',
  "'><svg/onload=alert(1)>",
  '</pre></div><iframe src="javascript:alert(1)">',
  '<a href="javascript:alert(1)">x</a>',
  '<style>body{display:none}</style>',
  '{{constructor.constructor("alert(1)")()}}',
];

function assertNoRawXss(html: string): void {
  // Only our own tags may appear: no script/img/svg/iframe/style beyond the single head <style>.
  assert.doesNotMatch(html, /<script/i);
  assert.doesNotMatch(html, /<img/i);
  assert.doesNotMatch(html, /<svg/i);
  assert.doesNotMatch(html, /<iframe/i);
  assert.doesNotMatch(html, /href="javascript:/i);
  assert.equal(html.match(/<style>/g)?.length, 1);
  assert.doesNotMatch(html, /<[^>]*\sonerror=/i);
}

test('renderRunPage escapes untrusted content everywhere', () => {
  const evil = XSS.join(' ');
  const events = XSS.flatMap((x, i) => [
    { type: 'agent.message', content: [{ type: 'text', text: x }] },
    { type: 'agent.tool_use', id: `tu_${i}`, name: x, input: { command: x } },
    { type: 'agent.tool_result', tool_use_id: x, content: x },
    { type: 'function_call', name: x, call_id: x, arguments: JSON.stringify({ x }) },
    { type: x, payload: x },
    x,
  ]);
  const html = renderRunPage(
    row({
      frozenRequest: evil,
      contextSnapshot: evil,
      resultText: evil,
      stateReason: evil,
      providerModel: evil,
      providerSessionId: evil,
      requesterLogin: evil,
      usageJson: JSON.stringify({ note: evil }),
      sourceUrl: 'javascript:alert(1)',
      replyUrl: '"><script>alert(1)</script>',
      repoFullName: '<b>x</b>/y',
    }),
    events,
  );
  assertNoRawXss(html);
  assert.ok(html.includes('&lt;script&gt;alert(1)&lt;/script&gt;'));
  assert.match(html, /<meta http-equiv="Content-Security-Policy" content="default-src &#39;none&#39;;[^"]*script-src &#39;none&#39;/);
  assert.doesNotMatch(html, /<b>x<\/b>/);
});

test('renderRunPage renders Claude Managed Agents events as a timeline', () => {
  const events = [
    { type: 'user.message', id: 'e1', content: [{ type: 'text', text: 'REQUEST: review this' }], processed_at: '2026-12-05T12:00:01Z' },
    { type: 'session.status_running', id: 'e2' },
    { type: 'agent.tool_use', id: 'tu_1', name: 'bash', input: { command: 'npm test' } },
    { type: 'agent.tool_result', tool_use_id: 'tu_1', content: [{ type: 'text', text: '12 passing' }], is_error: false },
    { type: 'agent.mcp_tool_use', id: 'tu_2', name: 'read_file', input: { path: 'src/a.ts' } },
    { type: 'agent.tool_result', tool_use_id: 'tu_2', content: [{ type: 'text', text: 'ENOENT' }], is_error: true },
    { type: 'span.model_request_end', model_usage: { input_tokens: 10, output_tokens: 3 } },
    { type: 'agent.message', id: 'e5', content: [{ type: 'text', text: 'Replay is preserved.' }] },
    { type: 'session.status_idle', stop_reason: { type: 'end_turn' } },
    { type: 'brand.new_event', foo: 'bar' },
  ];
  const html = renderRunPage(row(), events);
  for (const s of ['REQUEST: review this', 'agent.tool_use: bash', 'npm test', '12 passing', 'agent.mcp_tool_use: read_file', 'ENOENT', 'Replay is preserved.', 'session.status_idle', 'end_turn', 'brand.new_event', 'call tu_1', 'ev-error', 'ev-usage']) {
    assert.ok(html.includes(s), `contains ${s}`);
  }
  assert.ok(html.includes('10 events, 2 tool calls'));
  assert.ok(html.includes('Claude (Claude Managed Agents)'));
  assert.ok(html.includes('claude-opus-4-5'));
  assert.ok(html.includes('2 min 4 s'), 'run time');
  assert.ok(html.includes('input_tokens'), 'usage');
  assert.ok(html.includes('All good'), 'final answer');
  assert.ok(html.includes('BEGIN UNTRUSTED THREAD CONTEXT'), 'context');
});

test('renderRunPage renders OpenAI Agents session items', () => {
  const items = [
    { type: 'message', role: 'user', content: [{ type: 'input_text', text: 'please review' }] },
    { type: 'reasoning', summary: [{ type: 'summary_text', text: 'thinking about cleanup' }] },
    { type: 'function_call', call_id: 'call_1', name: 'shell', arguments: '{"cmd":"pytest -q"}' },
    { type: 'function_call_output', call_id: 'call_1', output: '3 passed' },
    { type: 'shell_call', call_id: 'call_2', action: { commands: ['ls -la'] } },
    { type: 'shell_call_output', call_id: 'call_2', output: [{ type: 'text', text: 'total 0' }] },
    { type: 'message', role: 'assistant', content: [{ type: 'output_text', text: 'Found a leak.' }] },
  ];
  const html = renderRunPage(row({ provider: 'codex', providerModel: 'gpt-5-codex', resultKind: 'question', resultText: 'Which branch?' }), items);
  for (const s of ['message (user)', 'please review', 'thinking about cleanup', 'function_call: shell', 'pytest -q', '3 passed', 'shell_call', 'ls -la', 'total 0', 'Found a leak.', 'Codex (OpenAI Agents API)', 'Question from the agent', 'Which branch?', 'call call_1']) {
    assert.ok(html.includes(s), `contains ${s}`);
  }
  assert.equal(normalizeEvent(items[2]).kind, 'tool_call');
  assert.deepEqual(normalizeEvent(items[2]).data, { cmd: 'pytest -q' });
  assert.equal(normalizeEvent(items[3]).kind, 'tool_result');
  assert.equal(normalizeEvent(items[4]).kind, 'tool_call');
  assert.equal(normalizeEvent(items[5]).kind, 'tool_result');
});

test('renderRunPage without a log', () => {
  const html = renderRunPage(row({ resultText: null, usageJson: null }), null);
  assert.ok(html.includes('No run log stored'));
  assert.ok(html.includes('No result recorded'));
});

// ---------------------------------------------------------------- Access JWT

function b64url(data: Uint8Array | string): string {
  const bytes = typeof data === 'string' ? new TextEncoder().encode(data) : data;
  return Buffer.from(bytes).toString('base64').replace(/\+/g, '-').replace(/\//g, '_').replace(/=+$/, '');
}

async function keypair(kid: string) {
  const kp = (await crypto.subtle.generateKey(
    { name: 'RSASSA-PKCS1-v1_5', modulusLength: 2048, publicExponent: new Uint8Array([1, 0, 1]), hash: 'SHA-256' },
    true,
    ['sign', 'verify'],
  )) as CryptoKeyPair;
  const jwk = (await crypto.subtle.exportKey('jwk', kp.publicKey)) as JsonWebKey;
  return { privateKey: kp.privateKey, jwk: { kid, kty: 'RSA', alg: 'RS256', use: 'sig', n: jwk.n, e: jwk.e } };
}

async function sign(privateKey: CryptoKey, payload: Record<string, unknown>, header: Record<string, unknown>): Promise<string> {
  const h = b64url(JSON.stringify(header));
  const p = b64url(JSON.stringify(payload));
  const sig = new Uint8Array(await crypto.subtle.sign('RSASSA-PKCS1-v1_5', privateKey, new TextEncoder().encode(`${h}.${p}`)));
  return `${h}.${p}.${b64url(sig)}`;
}

function claims(overrides: Record<string, unknown> = {}) {
  return {
    aud: [AUD],
    email: 'enyst@example.com',
    exp: Math.floor(T0 / 1000) + 3600,
    iat: Math.floor(T0 / 1000) - 10,
    nbf: Math.floor(T0 / 1000) - 10,
    iss: `https://${TEAM}`,
    sub: 'user-1',
    type: 'app',
    ...overrides,
  };
}

test('Access JWT verification: valid, wrong aud, expired, bad signature, unknown key, unknown email', async () => {
  const good = await keypair('k1');
  const other = await keypair('k2');
  const fetched: string[] = [];
  const config: AccessConfig = {
    teamDomain: TEAM,
    aud: AUD,
    allowedEmails: ['Enyst@Example.com'],
    fetchJwks: async (url) => {
      fetched.push(url);
      return new Response(JSON.stringify({ keys: [good.jwk] }), { headers: { 'content-type': 'application/json' } });
    },
  };
  const hdr = { alg: 'RS256', kid: 'k1', typ: 'JWT' };

  const ok = await verifyAccessJwt(await sign(good.privateKey, claims(), hdr), config, T0);
  assert.deepEqual(ok, { ok: true, email: 'enyst@example.com' });
  assert.equal(fetched[0], `https://${TEAM}/cdn-cgi/access/certs`);

  const cases: Array<[string, Promise<string>, number]> = [
    ['wrong aud', sign(good.privateKey, claims({ aud: ['someone-else'] }), hdr), 403],
    ['unknown email', sign(good.privateKey, claims({ email: 'mallory@example.com' }), hdr), 403],
    ['missing email', sign(good.privateKey, claims({ email: undefined }), hdr), 403],
    ['expired', sign(good.privateKey, claims({ exp: Math.floor(T0 / 1000) - 3600 }), hdr), 401],
    ['not yet valid', sign(good.privateKey, claims({ nbf: Math.floor(T0 / 1000) + 3600 }), hdr), 401],
    ['wrong issuer', sign(good.privateKey, claims({ iss: 'https://evil.cloudflareaccess.com' }), hdr), 401],
    ['bad signature (other key, same kid)', sign(other.privateKey, claims(), hdr), 401],
    ['unknown kid', sign(other.privateKey, claims(), { ...hdr, kid: 'k2' }), 401],
    ['alg none', Promise.resolve(`${b64url(JSON.stringify({ alg: 'none', kid: 'k1' }))}.${b64url(JSON.stringify(claims()))}.`), 401],
    ['HS256', sign(good.privateKey, claims(), { ...hdr, alg: 'HS256' }), 401],
    ['garbage', Promise.resolve('not.a.jwt'), 401],
  ];
  for (const [name, tokenP, status] of cases) {
    const res = await verifyAccessJwt(await tokenP, config, T0);
    assert.equal(res.ok, false, name);
    assert.equal((res as { status: number }).status, status, name);
  }
  // Tampered payload with the original signature.
  const t = await sign(good.privateKey, claims(), hdr);
  const [h, , s] = t.split('.');
  const forged = `${h}.${b64url(JSON.stringify(claims({ email: 'enyst@example.com', aud: [AUD], sub: 'x' })))}.${s}`;
  assert.equal((await verifyAccessJwt(forged, config, T0)).ok, false);
  assert.equal((await verifyAccessJwt(null, config, T0) as { status: number }).status, 401);
  assert.equal((await verifyAccessJwt(t, { ...config, aud: '' }, T0) as { status: number }).status, 403, 'unconfigured fails closed');
});

test('handleRunsRoute requires Access and serves HTML and JSONL from real D1/R2', async () => {
  const h = await createWorkerdHarness();
  try {
    const key = await keypair('k1');
    const access: AccessConfig = {
      teamDomain: TEAM,
      aud: AUD,
      allowedEmails: ['enyst@example.com'],
      fetchJwks: async () => new Response(JSON.stringify({ keys: [key.jwk] })),
    };
    const ledger = createD1Ledger(h.db);
    const policy = { allowedRepoIds: [1], requesterGithubIds: ['6080905'], dailyLimit: 5, maxRequestBytes: 16384, intakeEnabled: true, providerEnabled: { claude: true, codex: true }, version: 'v1', servicePrincipals: [] } as unknown as RouterPolicy;
    const acc = await ledger.accept(
      {
        intakeKind: 'github', provider: 'claude', repoId: 1, repoFullName: 'o/r', threadNumber: 3, threadKind: 'issue', surface: 'issue_comment',
        sourceId: 77, requesterKind: 'github_user', requesterId: '6080905', requesterLogin: 'enyst', request: 'look <script>alert(1)</script>',
      },
      policy,
      T0,
    );
    assert.equal(acc.status, 'created');
    const id = (acc as { requestId: string }).requestId;
    const logs = createR2RunLogStore(h.logs, { retentionDays: 90, clock: { now: () => T0 } });
    const events = [{ type: 'agent.message', content: [{ type: 'text', text: 'hello <b>world</b>' }] }];
    await logs.append(id, 'claude', events);
    const deps = { ledger, logs, access, now: () => T0 };
    const token = await sign(key.privateKey, claims(), { alg: 'RS256', kid: 'k1' });
    const req = (path: string, headers: Record<string, string> = {}, method = 'GET') => new Request(`https://smolpaws.example${path}`, { method, headers });

    assert.equal(await handleRunsRoute(req('/other'), deps), null);
    assert.equal((await handleRunsRoute(req(`/runs/${id}`), deps))!.status, 401);
    // A plain email header is never trusted.
    assert.equal((await handleRunsRoute(req(`/runs/${id}`, { 'Cf-Access-Authenticated-User-Email': 'enyst@example.com' }), deps))!.status, 401);
    const wrongEmail = await sign(key.privateKey, claims({ email: 'x@example.com' }), { alg: 'RS256', kid: 'k1' });
    assert.equal((await handleRunsRoute(req(`/runs/${id}`, { 'Cf-Access-Jwt-Assertion': wrongEmail }), deps))!.status, 403);
    assert.equal((await handleRunsRoute(req(`/runs/${id}`, { 'Cf-Access-Jwt-Assertion': token }, 'POST'), deps))!.status, 405);

    const page = (await handleRunsRoute(req(`/runs/${id}`, { 'Cf-Access-Jwt-Assertion': token }), deps))!;
    assert.equal(page.status, 200);
    assert.match(page.headers.get('content-type') ?? '', /text\/html/);
    assert.match(page.headers.get('content-security-policy') ?? '', /default-src 'none'/);
    assert.equal(page.headers.get('cache-control'), 'private, no-store');
    const html = await page.text();
    assert.ok(html.includes('hello &lt;b&gt;world&lt;/b&gt;'));
    assert.ok(html.includes('look &lt;script&gt;'));
    assertNoRawXss(html);

    const jsonl = (await handleRunsRoute(req(`/runs/${id}.jsonl`, { 'Cf-Access-Jwt-Assertion': token }), deps))!;
    assert.equal(jsonl.status, 200);
    assert.match(jsonl.headers.get('content-type') ?? '', /application\/x-ndjson/);
    assert.deepEqual((await jsonl.text()).trim().split('\n').map((l) => JSON.parse(l)), events);

    assert.equal((await handleRunsRoute(req('/runs/does-not-exist', { 'Cf-Access-Jwt-Assertion': token }), deps))!.status, 404);
    assert.equal((await handleRunsRoute(req('/runs/../../etc', { 'Cf-Access-Jwt-Assertion': token }), deps))?.status ?? 404, 404);
  } finally {
    await h.dispose();
  }
});
