// Compatibility of the ordinary @smolpaws path with the mention router.
// - When the router does not own a mention (unbound, intake off, before activation,
//   repo not allowlisted), both the webhook and the notification poller relay it as before,
//   including text that looks like a router command.
// - When intake does own an in-scope command, neither ingress relays it (no double dispatch).
// - Binding the router's D1 database never moves ordinary mention dedupe off the Cache API.

import assert from 'node:assert/strict';
import { createHmac } from 'node:crypto';
import test from 'node:test';
import worker from '../index.js';
import type { SmolpawsQueueMessage } from '../../../../src/shared/github.js';

const API = 'https://api.github.com';
const SECRET = 'secret';
const REPO = 'enyst/router-repo';
const REPO_ID = 1043426082;
const OTHER_REPO_ID = 999;
const ENYST_ID = 6080905;
const ACTIVATION = '2026-12-01T00:00:00Z';
const BEFORE_ACTIVATION = '2026-11-30T12:00:00Z';
const AFTER_ACTIVATION = '2026-12-02T12:00:00Z';
const MENTION_CACHE = 'smolpaws-github-mention-dedupe';
const NOTIFICATION_CACHE = 'smolpaws-notification-dedupe';

type RouterMode = 'unbound' | 'bound_intake_off' | 'active';

function keyOf(input: RequestInfo | URL): string {
  return typeof input === 'string' ? input : input instanceof URL ? input.toString() : input.url;
}

class MemoryCache {
  readonly store = new Map<string, Response>();
  async match(request: RequestInfo | URL): Promise<Response | undefined> {
    return this.store.get(keyOf(request));
  }
  async put(request: RequestInfo | URL, response: Response): Promise<void> {
    this.store.set(keyOf(request), response);
  }
}

interface World {
  sent: SmolpawsQueueMessage[];
  fetchCalls: Array<{ url: string; method: string }>;
  sql: string[];
  caches: Map<string, MemoryCache>;
}

function createWorld(): World {
  return { sent: [], fetchCalls: [], sql: [], caches: new Map() };
}

/** D1 stand-in that records every statement and returns empty results. */
function recordingD1(sql: string[]): D1Database {
  const statement = () => {
    const s = {
      bind: () => s,
      first: async () => null,
      all: async () => ({ results: [], success: true, meta: {} }),
      raw: async () => [],
      run: async () => ({ results: [], success: true, meta: { changes: 0 } }),
    };
    return s;
  };
  return {
    prepare(query: string) {
      sql.push(query);
      return statement();
    },
    batch: async (stmts: unknown[]) => stmts.map(() => ({ results: [], success: true, meta: { changes: 0 } })),
    exec: async () => ({ count: 0, duration: 0 }),
  } as unknown as D1Database;
}

function stubR2(): R2Bucket {
  return {
    list: async () => ({ objects: [], truncated: false, delimitedPrefixes: [] }),
    get: async () => null,
    head: async () => null,
    put: async () => null,
    delete: async () => {},
  } as unknown as R2Bucket;
}

function makeEnv(world: World, mode: RouterMode): Record<string, unknown> {
  const env: Record<string, unknown> = {
    GITHUB_WEBHOOK_SECRET: SECRET,
    GITHUB_USER_TOKEN: 'user-token',
    ALLOWED_ACTORS: 'enyst',
    SMOLPAWS_QUEUE: {
      async send(message: SmolpawsQueueMessage): Promise<void> {
        world.sent.push(message);
      },
    },
  };
  if (mode !== 'unbound') {
    env.DB = recordingD1(world.sql);
    env.RUN_LOGS = stubR2();
  }
  if (mode === 'active') {
    Object.assign(env, {
      ROUTER_INTAKE_ENABLED: 'true',
      ROUTER_ACTIVATION_TIME: ACTIVATION,
      ROUTER_OPERATOR_ISSUE: `${REPO}#1`,
      ROUTER_ALLOWED_REPO_IDS: String(REPO_ID),
      ROUTER_REQUESTER_GITHUB_IDS: String(ENYST_ID),
    });
  }
  return env;
}

async function withGlobals<T>(
  world: World,
  github: { notifications?: unknown[]; responses?: Record<string, unknown> },
  fn: () => Promise<T>,
): Promise<T> {
  const originalFetch = globalThis.fetch;
  const originalCaches = globalThis.caches;
  globalThis.caches = {
    open: async (name: string) => {
      let cache = world.caches.get(name);
      if (!cache) {
        cache = new MemoryCache();
        world.caches.set(name, cache);
      }
      return cache as unknown as Cache;
    },
    delete: async () => false,
    has: async () => true,
    keys: async () => [...world.caches.keys()],
    match: async () => undefined,
  } as unknown as CacheStorage;
  globalThis.fetch = (async (input: string | URL | Request, init?: RequestInit) => {
    const url = keyOf(input);
    const method = init?.method ?? (input instanceof Request ? input.method : 'GET');
    world.fetchCalls.push({ url, method });
    const json = (body: unknown, status = 200) =>
      new Response(JSON.stringify(body), { status, headers: { 'Content-Type': 'application/json' } });
    if (url.startsWith(`${API}/notifications?`)) return json(github.notifications ?? []);
    const body = github.responses?.[url];
    if (body !== undefined) return json(body);
    return json({ message: 'Not Found' }, 404);
  }) as typeof fetch;
  try {
    return await fn();
  } finally {
    globalThis.fetch = originalFetch;
    globalThis.caches = originalCaches;
  }
}

async function deliverWebhook(env: Record<string, unknown>, payload: unknown): Promise<{ status: number; text: string }> {
  const raw = JSON.stringify(payload);
  const signature = createHmac('sha256', SECRET).update(raw).digest('hex');
  const request = new Request('https://smolpaws.liberty-labs.org/webhooks/github', {
    method: 'POST',
    headers: {
      'Content-Type': 'application/json',
      'X-GitHub-Event': 'issue_comment',
      'X-Hub-Signature-256': `sha256=${signature}`,
    },
    body: raw,
  });
  const response = await worker.fetch(request, env as never);
  assert(response);
  return { status: response.status, text: await response.text() };
}

async function runCron(env: Record<string, unknown>): Promise<void> {
  const waiters: Promise<unknown>[] = [];
  const ctx = {
    waitUntil(promise: Promise<unknown>): void {
      waiters.push(promise);
    },
    passThroughOnException(): void {},
  } as unknown as ExecutionContext;
  await worker.scheduled?.({} as ScheduledController, env as never, ctx);
  await Promise.all(waiters);
}

function webhookPayload(commentId: number, body: string, createdAt: string, repoId = REPO_ID) {
  return {
    action: 'created',
    sender: { login: 'enyst', id: ENYST_ID },
    comment: { id: commentId, body, created_at: createdAt, updated_at: createdAt },
    repository: { id: repoId, full_name: REPO, owner: { login: 'enyst' } },
    issue: { number: 5 },
    installation: { id: 1 },
  };
}

function cronFixture(threadId: string, commentId: number, body: string, createdAt: string, repoId = REPO_ID) {
  const commentUrl = `${API}/repos/${REPO}/issues/comments/${commentId}`;
  return {
    notifications: [
      {
        id: threadId,
        reason: 'mention',
        unread: true,
        updated_at: createdAt,
        subject: { url: `${API}/repos/${REPO}/issues/5`, latest_comment_url: commentUrl, type: 'Issue' },
        repository: { id: repoId, full_name: REPO, owner: { login: 'enyst' } },
      },
    ],
    responses: {
      [commentUrl]: {
        id: commentId,
        body,
        user: { login: 'enyst', id: ENYST_ID },
        issue_url: `${API}/repos/${REPO}/issues/5`,
        created_at: createdAt,
        updated_at: createdAt,
      },
      [`${API}/notifications/threads/${threadId}`]: {},
    },
  };
}

const markedRead = (world: World, threadId: string) =>
  world.fetchCalls.some((c) => c.method === 'PATCH' && c.url === `${API}/notifications/threads/${threadId}`);

/** The removed D1 cutover wrote ordinary mention receipts and a baseline into these tables. */
const legacyTouchedD1 = (world: World) => world.sql.some((q) => /mention_receipts|router_settings/i.test(q));

const sentBodies = (world: World) => world.sent.map((m) => m.payload.comment?.body);

// ---------------------------------------------------------------- router unbound

test('router unbound: webhook relays a provider-looking mention and dedupes it', async () => {
  const world = createWorld();
  const env = makeEnv(world, 'unbound');
  const body = '@smolpaws codex please look at this';
  await withGlobals(world, {}, async () => {
    const payload = webhookPayload(101, body, AFTER_ACTIVATION);
    assert.deepEqual(await deliverWebhook(env, payload), { status: 202, text: 'Queued' });
    assert.deepEqual(await deliverWebhook(env, payload), { status: 200, text: 'Ignored duplicate' });
  });
  assert.deepEqual(sentBodies(world), [body]);
  assert.equal(world.sent[0].meta?.ingress, 'github_webhook');
});

test('router unbound: notification poller relays a provider-looking mention', async () => {
  const world = createWorld();
  const env = makeEnv(world, 'unbound');
  const body = '@smolpaws claude summarize this thread';
  await withGlobals(world, cronFixture('t-unbound', 201, body, AFTER_ACTIVATION), () => runCron(env));
  assert.deepEqual(sentBodies(world), [body]);
  assert.equal(world.sent[0].meta?.ingress, 'github_notifications');
  assert.ok(markedRead(world, 't-unbound'));
});

// ---------------------------------------------------------------- DB bound, intake off

test('DB bound, intake off: webhook relays and dedupes through the Cache API, not D1', async () => {
  const world = createWorld();
  const env = makeEnv(world, 'bound_intake_off');
  const body = '@smolpaws codex what does this do?';
  await withGlobals(world, {}, async () => {
    const payload = webhookPayload(102, body, AFTER_ACTIVATION);
    assert.deepEqual(await deliverWebhook(env, payload), { status: 202, text: 'Queued' });
    assert.deepEqual(await deliverWebhook(env, payload), { status: 200, text: 'Ignored duplicate' });
  });
  assert.deepEqual(sentBodies(world), [body]);
  assert.equal(world.caches.get(MENTION_CACHE)?.store.size, 1);
  assert.equal(legacyTouchedD1(world), false, world.sql.join('\n'));
});

test('DB bound, intake off: poller relays once, dedupes through the Cache API, not D1', async () => {
  const world = createWorld();
  const env = makeEnv(world, 'bound_intake_off');
  const body = '@smolpaws claude review this please';
  const fixture = cronFixture('t-bound', 202, body, AFTER_ACTIVATION);
  await withGlobals(world, fixture, async () => {
    await runCron(env);
    await runCron(env); // same notification again: the Cache API receipt stops a second send
  });
  assert.deepEqual(sentBodies(world), [body]);
  assert.equal(world.caches.get(MENTION_CACHE)?.store.size, 1);
  assert.equal(world.caches.get(NOTIFICATION_CACHE)?.store.size, 1);
  assert.equal(legacyTouchedD1(world), false, world.sql.join('\n'));
});

test('DB bound, intake off: a webhook receipt in the Cache API also stops the poller', async () => {
  const world = createWorld();
  const env = makeEnv(world, 'bound_intake_off');
  const body = '@smolpaws plain question';
  await withGlobals(world, cronFixture('t-cross', 203, body, AFTER_ACTIVATION), async () => {
    assert.equal((await deliverWebhook(env, webhookPayload(203, body, AFTER_ACTIVATION))).status, 202);
    await runCron(env);
  });
  assert.deepEqual(sentBodies(world), [body]);
  assert.equal(legacyTouchedD1(world), false, world.sql.join('\n'));
});

// ---------------------------------------------------------------- active router, not owned

test('active router, command created before activation: webhook relays it', async () => {
  const world = createWorld();
  const env = makeEnv(world, 'active');
  const body = '@smolpaws codex older request';
  await withGlobals(world, {}, async () => {
    assert.deepEqual(await deliverWebhook(env, webhookPayload(301, body, BEFORE_ACTIVATION)), { status: 202, text: 'Queued' });
  });
  assert.deepEqual(sentBodies(world), [body]);
});

test('active router, command created before activation: poller relays it', async () => {
  const world = createWorld();
  const env = makeEnv(world, 'active');
  const body = '@smolpaws claude older request';
  await withGlobals(world, cronFixture('t-before', 302, body, BEFORE_ACTIVATION), () => runCron(env));
  assert.deepEqual(sentBodies(world), [body]);
});

test('active router, repository not allowlisted: webhook and poller relay', async () => {
  const world = createWorld();
  const env = makeEnv(world, 'active');
  const body = '@smolpaws codex in another repo';
  await withGlobals(world, cronFixture('t-other', 304, body, AFTER_ACTIVATION, OTHER_REPO_ID), async () => {
    assert.equal((await deliverWebhook(env, webhookPayload(303, body, AFTER_ACTIVATION, OTHER_REPO_ID))).status, 202);
    await runCron(env);
  });
  assert.deepEqual(sentBodies(world), [body, body]);
  assert.deepEqual(world.sent.map((m) => m.payload.comment?.id), [303, 304]);
});

// ---------------------------------------------------------------- active router, owned

test('active router, in-scope command: webhook does not relay it', async () => {
  const world = createWorld();
  const env = makeEnv(world, 'active');
  await withGlobals(world, {}, async () => {
    assert.deepEqual(
      await deliverWebhook(env, webhookPayload(401, '@smolpaws codex run the analysis', AFTER_ACTIVATION)),
      { status: 200, text: 'Ignored router command' },
    );
  });
  assert.equal(world.sent.length, 0);
});

test('active router, in-scope command: poller does not relay it and marks it read', async () => {
  const world = createWorld();
  const env = makeEnv(world, 'active');
  await withGlobals(world, cronFixture('t-owned', 402, '@smolpaws claude run the analysis', AFTER_ACTIVATION), () => runCron(env));
  assert.equal(world.sent.length, 0);
  assert.ok(markedRead(world, 't-owned'));
});

test('active router: a plain mention in an allowlisted repo still reaches the relay', async () => {
  const world = createWorld();
  const env = makeEnv(world, 'active');
  const body = '@smolpaws can you help here?';
  await withGlobals(world, cronFixture('t-plain', 404, body, AFTER_ACTIVATION), async () => {
    assert.equal((await deliverWebhook(env, webhookPayload(403, body, AFTER_ACTIVATION))).status, 202);
    await runCron(env);
  });
  assert.deepEqual(world.sent.map((m) => m.payload.comment?.id), [403, 404]);
  assert.equal(legacyTouchedD1(world), false, world.sql.join('\n'));
});
