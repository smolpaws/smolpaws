import assert from 'node:assert/strict';
import { test } from 'node:test';
import { createWorkerdHarness } from '../helpers/workerd.js';
import { createR2RunLogStore, purgeExpiredRuns, scrubSecrets, scrubString } from '../../managedAgents/transcripts.js';

const T0 = Date.UTC(2026, 11, 5, 12, 0, 0);
const DAY = 24 * 60 * 60 * 1000;

function clockAt(t: number) {
  const c = { t, now: () => c.t };
  return c;
}

async function* pages(...ps: unknown[][]): AsyncIterable<unknown[]> {
  for (const p of ps) yield p;
}

test('append writes ordered chunks; read concatenates them in order', async () => {
  const h = await createWorkerdHarness();
  try {
    const store = createR2RunLogStore(h.logs, { retentionDays: 90, clock: clockAt(T0) });
    assert.equal(await store.read('req-1'), null);
    const all: unknown[] = [];
    for (let i = 0; i < 12; i++) {
      const page = [{ type: 'agent.message', n: i, content: [{ type: 'text', text: `step ${i}` }] }, { type: 'x', n: i, nested: { a: [1, 2, { b: null }] } }];
      all.push(...page);
      const r = await store.append('req-1', 'claude', page);
      assert.equal(r.key, 'runs/req-1/events.jsonl');
      assert.ok(r.bytes > 0);
    }
    assert.deepEqual(await store.read('req-1'), all);
    const listed = await h.logs.list({ prefix: 'runs/req-1/chunks/' });
    assert.equal(listed.objects.length, 12);
    assert.equal(listed.objects[0].key, 'runs/req-1/chunks/000000.jsonl');
    assert.equal(listed.objects[11].key, 'runs/req-1/chunks/000011.jsonl');
    assert.equal((await store.append('req-1', 'claude', [])).bytes, 0);
    assert.deepEqual(await store.read('req-2'), null, 'other runs are separate');
  } finally {
    await h.dispose();
  }
});

test('replaceWithFull writes events.jsonl and deletes chunks', async () => {
  const h = await createWorkerdHarness();
  try {
    const store = createR2RunLogStore(h.logs, { retentionDays: 90, clock: clockAt(T0) });
    await store.append('r', 'codex', [{ type: 'message', id: 1 }]);
    await store.append('r', 'codex', [{ type: 'message', id: 2 }]);
    const full = [{ type: 'message', id: 1 }, { type: 'function_call', id: 'x' }, { type: 'message', id: 2 }];
    const res = await store.replaceWithFull('r', 'codex', pages(full.slice(0, 2), full.slice(2)));
    assert.equal(res.key, 'runs/r/events.jsonl');
    const obj = await h.logs.get('runs/r/events.jsonl');
    assert.ok(obj);
    const text = await obj.text();
    assert.equal(res.bytes, new TextEncoder().encode(text).byteLength);
    assert.equal(text.trim().split('\n').length, 3);
    assert.equal(obj.customMetadata?.provider, 'codex');
    assert.equal(obj.customMetadata?.expiresAt, String(T0 + 90 * DAY));
    assert.equal((await h.logs.list({ prefix: 'runs/r/chunks/' })).objects.length, 0);
    assert.deepEqual(await store.read('r'), full);
  } finally {
    await h.dispose();
  }
});

test('a failing full read keeps the incremental log', async () => {
  const h = await createWorkerdHarness();
  try {
    const store = createR2RunLogStore(h.logs, { retentionDays: 90, clock: clockAt(T0) });
    await store.append('r', 'claude', [{ a: 1 }]);
    async function* broken(): AsyncIterable<unknown[]> {
      yield [{ a: 1 }];
      throw new Error('provider 500');
    }
    await assert.rejects(store.replaceWithFull('r', 'claude', broken()));
    assert.deepEqual(await store.read('r'), [{ a: 1 }]);
  } finally {
    await h.dispose();
  }
});

test('stored events are scrubbed; artifacts are stored under the run', async () => {
  const h = await createWorkerdHarness();
  try {
    const store = createR2RunLogStore(h.logs, { retentionDays: 90, clock: clockAt(T0) });
    const secret = 'ghp_' + 'x'.repeat(36);
    await store.append('r', 'claude', [{ type: 'agent.tool_result', content: [{ type: 'text', text: `GITHUB_TOKEN=${secret}` }] }]);
    const raw = await (await h.logs.get('runs/r/chunks/000000.jsonl'))!.text();
    assert.ok(!raw.includes(secret));
    const key = await store.putArtifact('r', 'patch.diff', `+ token: ${secret}\n`);
    assert.equal(key, 'runs/r/artifacts/patch.diff');
    assert.ok(!(await (await h.logs.get(key))!.text()).includes(secret));
    await assert.rejects(store.putArtifact('r', '../escape', 'x'));
    await assert.rejects(store.append('../x', 'claude', [{}]));
  } finally {
    await h.dispose();
  }
});

test('retention: purgeExpiredRuns deletes only expired objects', async () => {
  const h = await createWorkerdHarness();
  try {
    const clock = clockAt(T0);
    const store = createR2RunLogStore(h.logs, { retentionDays: 90, clock });
    await store.append('old', 'claude', [{ a: 1 }]);
    await store.putArtifact('old', 'out.txt', 'hello');
    clock.t = T0 + 10 * DAY;
    await store.append('new', 'codex', [{ b: 2 }]);
    assert.equal(await purgeExpiredRuns(h.logs, T0 + 89 * DAY), 0);
    assert.equal(await purgeExpiredRuns(h.logs, T0 + 90 * DAY), 2);
    assert.equal(await store.read('old'), null);
    assert.deepEqual(await store.read('new'), [{ b: 2 }]);
    assert.equal(await purgeExpiredRuns(h.logs, T0 + 101 * DAY), 1);
    assert.equal(await store.read('new'), null);
  } finally {
    await h.dispose();
  }
});

// ---------------------------------------------------------------- scrub table

const GHP = 'ghp_' + 'A1b2C3d4E5f6G7h8I9j0K1l2M3n4O5p6Q7r8';
// Built at runtime so the fixture is not a token-shaped literal in source (push protection).
const SLACK_BOT = ['xox' + 'b', '123456789012', '1234567890123', 'AbCdEfGhIjKlMnOpQrStUvWx'].join('-');
const SLACK_USER = ['xox' + 'p', '1111', '2222', '3333', 'abcdef'].join('-');
const PEM = '-----BEGIN RSA PRIVATE KEY-----\nMIIEowIBAAKCAQEAx9\nabc+/=\n-----END RSA PRIVATE KEY-----';
const JWT = 'eyJhbGciOiJSUzI1NiJ9.eyJzdWIiOiIxMjM0In0.c2lnbmF0dXJlX2hlcmU';

const SCRUB_CASES: Array<{ name: string; input: string; secret: string; keep?: string }> = [
  { name: 'github classic pat', input: `token is ${GHP} ok`, secret: GHP, keep: 'token is' },
  { name: 'github oauth', input: 'gho_' + 'B'.repeat(36), secret: 'gho_' + 'B'.repeat(36) },
  { name: 'github user-to-server', input: 'x ghu_' + 'c'.repeat(36), secret: 'ghu_' + 'c'.repeat(36) },
  { name: 'github server-to-server', input: 'ghs_' + 'D9'.repeat(18) + ' end', secret: 'ghs_' + 'D9'.repeat(18), keep: 'end' },
  { name: 'github refresh', input: '(ghr_' + 'e'.repeat(36) + ')', secret: 'ghr_' + 'e'.repeat(36) },
  { name: 'github fine-grained pat', input: 'github_pat_11ABCDEFG0123456789_abcdefghijklmnopqrstuvwxyz0123', secret: 'github_pat_11ABCDEFG0123456789_abcdefghijklmnopqrstuvwxyz0123' },
  { name: 'anthropic key', input: 'ANTHROPIC=sk-ant-api03-abcDEF123_-xyz789abcdefghij', secret: 'sk-ant-api03-abcDEF123_-xyz789abcdefghij' },
  { name: 'openai legacy key', input: 'key sk-' + 'Z'.repeat(48), secret: 'sk-' + 'Z'.repeat(48), keep: 'key' },
  { name: 'openai project key', input: 'sk-proj-abcdefghijklmnop_QRSTUVWX-1234567890', secret: 'sk-proj-abcdefghijklmnop_QRSTUVWX-1234567890' },
  { name: 'aws access key id', input: 'AKIAIOSFODNN7EXAMPLE in config', secret: 'AKIAIOSFODNN7EXAMPLE', keep: 'in config' },
  { name: 'aws temporary key id', input: 'id=ASIAY34FZKBOKMUTVV7A', secret: 'ASIAY34FZKBOKMUTVV7A' },
  { name: 'aws secret access key', input: 'aws_secret_access_key = wJalrXUtnFEMI/K7MDENG/bPxRfiCYEXAMPLEKEY', secret: 'wJalrXUtnFEMI/K7MDENG/bPxRfiCYEXAMPLEKEY', keep: 'aws_secret_access_key' },
  { name: 'aws secret uppercase json', input: '"AWS_SECRET_ACCESS_KEY": "wJalrXUtnFEMI/K7MDENG/bPxRfiCYEXAMPLEKEY"', secret: 'wJalrXUtnFEMI/K7MDENG/bPxRfiCYEXAMPLEKEY' },
  { name: 'slack bot token', input: SLACK_BOT, secret: SLACK_BOT },
  { name: 'slack user token', input: `use ${SLACK_USER}`, secret: SLACK_USER },
  { name: 'masked key echoed by a provider', input: 'Incorrect API key provided: sk-proj-' + '*'.repeat(40) + 'MV4A. See docs', secret: 'MV4A', keep: 'See docs' },
  { name: 'google api key', input: 'AIzaSyD-1234567890abcdefghijklmnopqrstu', secret: 'AIzaSyD-1234567890abcdefghijklmnopqrstu' },
  { name: 'jwt', input: `cookie ${JWT};`, secret: JWT, keep: 'cookie' },
  { name: 'pem private key', input: `before\n${PEM}\nafter`, secret: 'MIIEowIBAAKCAQEAx9', keep: 'after' },
  { name: 'openssh private key', input: '-----BEGIN OPENSSH PRIVATE KEY-----\nb3BlbnNzaC1rZXk\n-----END OPENSSH PRIVATE KEY-----', secret: 'b3BlbnNzaC1rZXk' },
  { name: 'truncated pem', input: '-----BEGIN PRIVATE KEY-----\nMIIEvQIBADANBg', secret: 'MIIEvQIBADANBg' },
  { name: 'authorization bearer header', input: 'Authorization: Bearer abc.def-123_456', secret: 'abc.def-123_456', keep: 'Authorization: Bearer' },
  { name: 'authorization token header', input: 'authorization: token 0123456789abcdef', secret: '0123456789abcdef' },
  { name: 'curl bearer', input: `curl -H "Authorization: Bearer opaque_token_value_1234" https://x`, secret: 'opaque_token_value_1234', keep: 'https://x' },
  { name: 'bare bearer', input: 'sent Bearer qwertyuiopasdfgh', secret: 'qwertyuiopasdfgh' },
  { name: 'api_key assignment', input: 'api_key=s3cr3tv4lue', secret: 's3cr3tv4lue', keep: 'api_key=' },
  { name: 'apiKey json', input: '{"apiKey": "hunter2hunter2"}', secret: 'hunter2hunter2' },
  { name: 'API-KEY yaml', input: 'API-KEY: abcdef123456', secret: 'abcdef123456' },
  { name: 'password', input: 'password: hunter22', secret: 'hunter22', keep: 'password' },
  { name: 'DB_PASSWORD env', input: 'export DB_PASSWORD="p@ssw0rd!"', secret: 'p@ssw0rd!' },
  { name: 'client_secret', input: 'client_secret=Zm9vYmFyYmF6', secret: 'Zm9vYmFyYmF6' },
  { name: 'access_token query', input: 'https://x.test/cb?access_token=abc123xyz&state=1', secret: 'abc123xyz', keep: 'state=1' },
  { name: 'NPM_TOKEN', input: 'NPM_TOKEN=npm_abcdefghijklmnop', secret: 'npm_abcdefghijklmnop' },
  { name: 'multiple in one string', input: `${GHP} and AKIAIOSFODNN7EXAMPLE`, secret: 'AKIAIOSFODNN7EXAMPLE' },
];

const KEEP_CASES: string[] = [
  'max_tokens: 4096',
  '"input_tokens": 1200, "output_tokens": 300',
  'tokenizer=bpe',
  'The secret to good tests is determinism.',
  'sk-short',
  'git checkout ghp-branch',
  'Bearer of bad news',
  'password: true',
  'AKIA is a prefix',
];

for (const c of SCRUB_CASES) {
  test(`scrub: ${c.name}`, () => {
    const out = scrubString(c.input);
    assert.ok(!out.includes(c.secret), `${c.name}: secret removed from ${JSON.stringify(out)}`);
    assert.match(out, /\[REDACTED:/);
    if (c.keep) assert.ok(out.includes(c.keep), `${c.name}: kept ${c.keep} in ${JSON.stringify(out)}`);
    assert.equal(scrubString(out), out, 'idempotent');
  });
}

test('scrub: leaves ordinary text alone', () => {
  for (const s of KEEP_CASES) assert.equal(scrubString(s), s);
});

test('scrub: deep-walks nested JSON values and secret-named keys', () => {
  const input = {
    type: 'agent.tool_result',
    content: [{ type: 'text', text: `env:\nGITHUB_TOKEN=${GHP}\nHOME=/root` }],
    nested: { deeper: [{ headers: { Authorization: 'Bearer abcdefghijklmnop' } }, 42, null, true] },
    config: { api_key: 'short', password: 'x', token: '', refresh_token: 'opaque' },
    usage: { input_tokens: 10, output_tokens: 5 },
    raw: JSON.stringify({ secret: 'deadbeefcafe', ok: 'fine' }),
  };
  const out = scrubSecrets(input);
  const s = JSON.stringify(out);
  for (const bad of [GHP, 'abcdefghijklmnop', 'deadbeefcafe', '"opaque"', '"short"']) assert.ok(!s.includes(bad), `removed ${bad}`);
  assert.equal(out.config.token, '', 'empty values unchanged');
  assert.deepEqual(out.usage, { input_tokens: 10, output_tokens: 5 });
  assert.equal(out.nested.deeper[1], 42);
  assert.ok(out.content[0].text.includes('HOME=/root'));
  assert.ok(s.includes('fine'));
  assert.notEqual(out, input, 'input not mutated');
  assert.ok(JSON.stringify(input).includes(GHP));
});
