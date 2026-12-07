// Shared harness: the wrangler-bundled Worker in workerd (Miniflare) with real D1, R2
// and Queue; outbound HTTP answered by fakes, or by the real provider APIs in live mode.

import { execFileSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import { mkdtempSync, readFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { Miniflare } from 'miniflare';
import { createFakeGithub, type FakeGithub } from '../fakes/fakeGithub.js';
import { combineFakeFetch, createFakeClaudeApi, createFakeOpenAIApi, type FakeClaudeApi, type FakeOpenAIApi } from '../fakes/fakeProviders.js';

export const APP_DIR = fileURLToPath(new URL('../../../', import.meta.url));
export const MIGRATION = join(APP_DIR, 'migrations/0001_mention_router.sql');
export const SDK = 'OpenHands/software-agent-sdk';
export const SDK_ID = 1043426082;
export const ENYST = { login: 'enyst', id: 6080905 };
export const IMPOSTOR = { login: 'enyst', id: 66666 }; // same login, different immutable id
export const STRANGER = { login: 'someone', id: 12345 };
export const HEAD = '1111111111111111111111111111111111111111';
export const NEW_HEAD = '2222222222222222222222222222222222222222';
export const SERVICE_TOKEN = 'smolpaws-agent-test-token-000000000000';
export const ACCESS_TEAM = 'enyst.cloudflareaccess.com';
export const ACCESS_AUD = 'aud-router-viewer';
export const EVIDENCE = process.env.E2E_EVIDENCE_DIR;

export function bundleWorker(): string {
  const out = mkdtempSync(join(tmpdir(), 'router-bundle-'));
  execFileSync('npx', ['wrangler', 'deploy', '--dry-run', '--outdir', out], { cwd: APP_DIR, stdio: 'pipe' });
  return readFileSync(join(out, 'index.js'), 'utf8');
}

export function migrationStatements(): string[] {
  return readFileSync(MIGRATION, 'utf8')
    .split('\n').map((l) => l.replace(/--.*$/, '')).join('\n')
    .split(';').map((s) => s.trim()).filter(Boolean);
}

// ---------------------------------------------------------------- Access JWT

export const b64url = (data: Uint8Array | string) =>
  Buffer.from(typeof data === 'string' ? new TextEncoder().encode(data) : data)
    .toString('base64').replace(/\+/g, '-').replace(/\//g, '_').replace(/=+$/, '');

export async function accessKeys() {
  const kp = (await crypto.subtle.generateKey(
    { name: 'RSASSA-PKCS1-v1_5', modulusLength: 2048, publicExponent: new Uint8Array([1, 0, 1]), hash: 'SHA-256' },
    true, ['sign', 'verify'],
  )) as CryptoKeyPair;
  const jwk = (await crypto.subtle.exportKey('jwk', kp.publicKey)) as JsonWebKey;
  const sign = async (payload: Record<string, unknown>) => {
    const h = b64url(JSON.stringify({ alg: 'RS256', kid: 'k1', typ: 'JWT' }));
    const p = b64url(JSON.stringify(payload));
    const sig = new Uint8Array(await crypto.subtle.sign('RSASSA-PKCS1-v1_5', kp.privateKey, new TextEncoder().encode(`${h}.${p}`)));
    return `${h}.${p}.${b64url(sig)}`;
  };
  return { jwks: { keys: [{ kid: 'k1', kty: 'RSA', alg: 'RS256', use: 'sig', n: jwk.n, e: jwk.e }] }, sign };
}

// ---------------------------------------------------------------- harness

export interface World {
  mf: Miniflare;
  github: FakeGithub;
  claude: FakeClaudeApi;
  openai: FakeOpenAIApi;
  relay: Array<{ url: string; body: unknown }>;
  outbound: string[];
  db: D1Database;
  logs: R2Bucket;
  cron(): Promise<void>;
  fetch(path: string, init?: RequestInit): Promise<Response>;
  rows(): Promise<Array<Record<string, unknown>>>;
}

export interface WorldOptions {
  /** Send provider traffic to the real Anthropic and OpenAI APIs (keys and ids in `bindings`). */
  liveProviders?: boolean;
  /** Extra or overriding Worker bindings. */
  bindings?: Record<string, string>;
}

export async function startWorld(script: string, persistDir: string, shared?: Pick<World, 'github' | 'claude' | 'openai' | 'relay'>, jwks?: unknown, options: WorldOptions = {}): Promise<World> {
  const github = shared?.github ?? createFakeGithub({ agentId: 900001 });
  const claude = shared?.claude ?? createFakeClaudeApi({ autoTick: true, toolSteps: 2, answer: 'Findings: cancellation is safe; `pytest tests/test_cancel.py` passed (12 tests).' });
  const openai = shared?.openai ?? createFakeOpenAIApi({ autoTick: true, toolSteps: 2, answer: 'Findings: cleanup leaks one temp dir; ran `uv run pytest -k cleanup` (3 passed).' });
  const relay = shared?.relay ?? [];
  const outbound: string[] = [];
  const providers = combineFakeFetch({ claude, openai }, github.fetch);

  const mf = new Miniflare({
    modules: true,
    script,
    compatibilityDate: '2026-02-08',
    d1Databases: { DB: 'router-db' },
    r2Buckets: { RUN_LOGS: 'run-logs' },
    d1Persist: join(persistDir, 'd1'),
    r2Persist: join(persistDir, 'r2'),
    queueProducers: { SMOLPAWS_QUEUE: 'smolpaws-queue' },
    queueConsumers: { 'smolpaws-queue': { maxBatchSize: 1, maxBatchTimeout: 1 } },
    bindings: {
      GITHUB_WEBHOOK_SECRET: 'whsec',
      GITHUB_USER_TOKEN: github.token,
      ALLOWED_ACTORS: 'enyst',
      SMOLPAWS_RELAY_SERVER_URL: 'https://relay.smolpaws.test',
      SMOLPAWS_RELAY_SERVER_API_KEY: 'relay-key',
      ROUTER_ALLOWED_REPO_IDS: String(SDK_ID),
      ROUTER_REQUESTER_GITHUB_IDS: String(ENYST.id),
      ROUTER_AGENT_GITHUB_ID: String(github.agentId),
      ROUTER_ACTIVATION_TIME: new Date(Date.now() - 60_000).toISOString(),
      ROUTER_INTAKE_ENABLED: 'true',
      ROUTER_PUBLISH_ENABLED: 'true',
      ROUTER_CLAUDE_ENABLED: 'true',
      ROUTER_CODEX_ENABLED: 'true',
      ROUTER_OBSERVE_INTERVAL_MS: '0',
      ROUTER_OPERATOR_ISSUE: `${SDK}#7`,
      ROUTER_SERVICE_TOKENS: JSON.stringify({ 'smolpaws-agent': createHash('sha256').update(SERVICE_TOKEN).digest('hex') }),
      ACCESS_TEAM_DOMAIN: ACCESS_TEAM,
      ACCESS_AUD,
      ACCESS_ALLOWED_EMAILS: 'enyst@example.com',
      ANTHROPIC_API_KEY: 'sk-ant-fake-key-000000000000',
      CLAUDE_AGENT_ID: 'agent_test',
      CLAUDE_AGENT_VERSION: '3',
      CLAUDE_ENVIRONMENT_ID: 'env_test',
      OPENAI_API_KEY: 'sk-proj-fake-key-000000000000',
      OPENAI_AGENTS_MODEL: 'gpt-5.6-codex',
      ...options.bindings,
    },
    outboundService: async (request: Request) => {
      const req = new Request(request.url, {
        method: request.method,
        headers: request.headers,
        body: ['GET', 'HEAD'].includes(request.method) ? undefined : await request.arrayBuffer(),
      });
      const url = new URL(req.url);
      outbound.push(`${req.method} ${url.origin}${url.pathname}`);
      if (url.hostname === 'relay.smolpaws.test') {
        relay.push({ url: req.url, body: await req.json() });
        return new Response(JSON.stringify({ accepted: true }), { status: 202 });
      }
      if (url.hostname === ACCESS_TEAM) return new Response(JSON.stringify(jwks ?? { keys: [] }), { status: 200 });
      if (options.liveProviders && (url.hostname === 'api.anthropic.com' || url.hostname === 'api.openai.com')) {
        return fetch(req);
      }
      return providers(req);
    },
  });
  const db = (await mf.getD1Database('DB')) as unknown as D1Database;
  await db.batch(migrationStatements().map((s) => db.prepare(s)));
  const logs = (await mf.getR2Bucket('RUN_LOGS')) as unknown as R2Bucket;
  const worker = await mf.getWorker();
  return {
    mf, github, claude, openai, relay, outbound, db, logs,
    async cron() {
      await worker.scheduled({ scheduledTime: new Date(), cron: '* * * * *' });
    },
    fetch: (path, init) => mf.dispatchFetch(`https://smolpaws.liberty-labs.org${path}`, init as never) as unknown as Promise<Response>,
    async rows() {
      const r = await db.prepare('SELECT * FROM router_requests ORDER BY created_at, id').all();
      return r.results as Array<Record<string, unknown>>;
    },
  };
}

export async function cronUntil(world: World, done: () => Promise<boolean>, max = 40): Promise<number> {
  for (let i = 1; i <= max; i++) {
    await world.cron();
    if (await done()) return i;
  }
  throw new Error(`condition not reached after ${max} cron ticks: ${JSON.stringify((await world.rows()).map((r) => [r.provider, r.state, r.state_reason]))}`);
}

export const allIn = (world: World, states: string[], n: number) => async () => {
  const rows = await world.rows();
  return rows.length === n && rows.every((r) => states.includes(String(r.state)));
};

