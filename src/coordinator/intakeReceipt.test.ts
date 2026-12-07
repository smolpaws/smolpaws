import assert from 'node:assert/strict';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';
import Database from 'better-sqlite3';
import pino from 'pino';
import { deterministicEventId } from './ids.js';
import { RelayRuntime, type RelayRuntimeOptions } from './relayRuntime.js';
import { hasProcessedIntake } from './intakeReceipt.js';
import { MessageWorkStore } from './store.js';
import type { AgentEvent, WorkRow } from './types.js';

const lane = { laneKey: 'main', platform: 'test', chatId: 'main' };
const conversation = 'conversation-main';

function accept(store: MessageWorkStore, id: string, time: number): WorkRow {
  return store.acceptIntake(lane.laneKey, {
    sourceKey: id, agentEventId: deterministicEventId(lane.platform, id), payload: id,
  }, time);
}

function userEvent(work: WorkRow): AgentEvent {
  return { kind: 'MessageEvent', id: work.agentEventId!, source: 'user', llm_message: { role: 'user' } };
}

const reply = (id: string): AgentEvent => ({ id, kind: 'MessageEvent', source: 'agent', llm_message: { role: 'assistant' } });
const boundary = (input: string, response: string): AgentEvent => ({
  id: `marker-${response}`, kind: 'ConversationStateUpdateEvent', source: 'environment', key: 'llm_request_boundary',
  value: { version: 1, input_event_id: input, response_event_ids: [response] },
});

test('a lost append response is reconciled only after a completed model step includes that intake', async t => {
  const root = mkdtempSync(join(tmpdir(), 'relay-intake-receipt-'));
  const dbPath = join(root, 'relay.db');
  const options: RelayRuntimeOptions = {
    platform: lane.platform, serverUrl: 'http://relay.test', logger: pino({ level: 'silent' }), dbPath,
    schedulerDbPath: join(root, 'scheduler.db'), target: { validate() {}, async deliver() { return {}; } },
  };
  const db = new Database(dbPath);
  let runtime = new RelayRuntime(options);
  t.after(async () => { await runtime.stop(); db.close(); rmSync(root, { recursive: true, force: true }); });
  const store = new MessageWorkStore(db);
  let time = Date.now() - 3_600_000;
  store.resolveLane(lane, conversation, time);
  store.markLaneConversationReady(lane.laneKey, time);
  const b = accept(store, 'B', time);
  const c = accept(store, 'C', time);
  for (let attempt = 0; attempt < 7; attempt++) {
    const claim = store.claimReady('worker', time, 'intake')!;
    assert.equal(store.settle(claim, { kind: 'retry', error: 'timed out' }, time), 'retry_wait');
    time += 300_000;
    store.reconcile(time);
  }
  const history: AgentEvent[] = [{ id: 'A', kind: 'MessageEvent', source: 'user', llm_message: { role: 'user' } }];
  const appends: string[] = [];
  t.mock.method(globalThis, 'fetch', async (input: string, init?: RequestInit) => {
    const url = new URL(input);
    if (url.pathname.endsWith('/events/search')) {
      const start = Number(url.searchParams.get('page_id'));
      return Response.json({ items: history.slice(start, start + Number(url.searchParams.get('limit'))), next_page_id: null });
    }
    assert.ok(url.pathname.endsWith('/events'));
    const { event_id: id } = JSON.parse(String(init?.body)) as { event_id: string };
    appends.push(id);
    if (id === b.agentEventId) {
      // A's request began before B was appended. Its reply arrives after B.
      history.push(userEvent(b), boundary('A', 'answer-A'), reply('answer-A'));
      throw new Error('Agent-server request timed out');
    }
    return Response.json({ event_id: id, created: true });
  });
  await runtime.runOnce();
  assert.equal(store.getWork(b.id)?.state, 'failed');
  assert.equal(store.getWork(c.id)?.attempts, 0);

  // B's later request included an observation after B. A marker alone can be a partial batch.
  history.push({ id: 'later-observation', kind: 'ObservationEvent', source: 'environment' }, boundary('later-observation', 'answer-B'));
  await runtime.runOnce();
  assert.equal(store.getWork(b.id)?.state, 'failed');
  await runtime.stop();
  history.push(reply('answer-B'));
  runtime = new RelayRuntime(options);
  await runtime.runOnce(); // Project B’s response.
  await runtime.runOnce(); // Verify the newly projected step before the next claim.
  assert.equal(store.getWork(b.id)?.state, 'done');
  assert.equal(store.getWork(c.id)?.state, 'done');
  assert.deepEqual(appends, [b.agentEventId, c.agentEventId]);
});

for (const cursor of [null, 0, 110, 113]) {
  test(`a restarted relay checks the actual log tail before retrying with cursor ${cursor ?? 'absent'}`, async t => {
    const root = mkdtempSync(join(tmpdir(), 'relay-due-receipt-'));
    const dbPath = join(root, 'relay.db');
    const db = new Database(dbPath);
    let runtime: RelayRuntime | undefined;
    t.after(async () => { await runtime?.stop(); db.close(); rmSync(root, { recursive: true, force: true }); });
    const store = new MessageWorkStore(db);
    const time = Date.now() - 3_600_000;
    store.resolveLane(lane, conversation, time);
    store.markLaneConversationReady(lane.laneKey, time);
    const work = accept(store, 'lost-ack', time);
    const claim = store.claimReady('previous-process', time, 'intake')!;
    assert.equal(store.settle(claim, { kind: 'retry', error: 'timed out' }, time), 'retry_wait');
    const preceding = Array.from({ length: 110 }, (_, index) => ({ id: String(index), kind: 'PauseEvent' }));
    const history = [...preceding, userEvent(work), boundary(work.agentEventId!, 'answer'), reply('answer')];
    if (cursor !== null) store.setProjectionCursor(conversation, String(cursor), time);
    let tailReads = 0;

    let posts = 0;
    t.mock.method(globalThis, 'fetch', async (input: string, init?: RequestInit) => {
      if (init?.method === 'POST') { posts++; return Response.json({ event_id: work.agentEventId, created: false }); }
      const url = new URL(input);
      assert.ok(url.pathname.endsWith('/events/search'));
      const start = Number(url.searchParams.get('page_id'));
      const limit = Number(url.searchParams.get('limit'));
      if (url.searchParams.get('sort_order') === 'TIMESTAMP_DESC') {
        tailReads++;
        assert.equal(start, 0);
        assert.equal(limit, 100);
        assert.equal(url.searchParams.has('kind'), false);
        return Response.json({ items: history.slice(-limit).reverse(), next_page_id: String(limit) });
      }
      return Response.json({ items: history.slice(start, start + limit), next_page_id: null });
    });
    runtime = new RelayRuntime({
      platform: lane.platform, serverUrl: 'http://relay.test', logger: pino({ level: 'silent' }),
      dbPath, schedulerDbPath: join(root, 'scheduler.db'), target: { validate() {}, async deliver() { return {}; } },
    });
    await runtime.runOnce();
    assert.equal(posts, 0);
    assert.equal(tailReads, 1);
    assert.equal(store.getWork(work.id)?.state, 'done');
    assert.equal(store.getWork(work.id)?.attempts, 1);
  });
}

test('a run completing just after the retry tail snapshot is acknowledged without a second run request', async t => {
  const root = mkdtempSync(join(tmpdir(), 'relay-receipt-race-'));
  const dbPath = join(root, 'relay.db');
  const db = new Database(dbPath);
  const store = new MessageWorkStore(db);
  const runtime = new RelayRuntime({
    platform: lane.platform, serverUrl: 'http://relay.test', logger: pino({ level: 'silent' }),
    dbPath, schedulerDbPath: join(root, 'scheduler.db'), target: { validate() {}, async deliver() { return {}; } },
  });
  t.after(async () => { await runtime.stop(); db.close(); rmSync(root, { recursive: true, force: true }); });
  const time = Date.now() - 3_600_000;
  store.resolveLane(lane, conversation, time);
  store.markLaneConversationReady(lane.laneKey, time);
  const work = accept(store, 'lost', time);
  store.settle(store.claimReady('previous', time, 'intake')!, { kind: 'retry', error: 'timed out' }, time);
  const history = [userEvent(work)];
  let posts = 0;
  let stateBeforeProjection: string | undefined;
  t.mock.method(globalThis, 'fetch', async (input: string, init?: RequestInit) => {
    const url = new URL(input);
    if (init?.method === 'POST') { posts++; return Response.json({ event_id: work.agentEventId, created: false }); }
    assert.ok(url.pathname.endsWith('/events/search'));
    if (url.searchParams.get('sort_order') === 'TIMESTAMP_DESC') {
      const snapshot = history.slice().reverse();
      history.push(boundary(work.agentEventId!, 'later-answer'), reply('later-answer'));
      return Response.json({ items: snapshot, next_page_id: null });
    }
    stateBeforeProjection ??= store.getWork(work.id)?.state;
    const start = Number(url.searchParams.get('page_id'));
    return Response.json({ items: history.slice(start, start + Number(url.searchParams.get('limit'))), next_page_id: null });
  });
  await runtime.runOnce();
  assert.equal(posts, 0);
  assert.equal(stateBeforeProjection, 'failed');
  assert.equal(store.getWork(work.id)?.state, 'done');
  assert.equal(store.getWork(work.id)?.attempts, 1);
});

test('a processed intake receipt fences only the attempted ordinary intake in its own lane', t => {
  const db = new Database(':memory:');
  t.after(() => db.close());
  const store = new MessageWorkStore(db);
  const now = Date.now();
  store.resolveLane(lane, conversation, now);
  const work = accept(store, 'user', now);
  const receipt = userEvent(work);
  store.acknowledgeProcessedIntake(conversation, receipt.id, now);
  assert.equal(store.getWork(work.id)?.state, 'ready');
  const claim = store.claimReady('worker', now, 'intake')!;

  const other = { ...lane, laneKey: 'other', chatId: 'other' };
  store.resolveLane(other, 'other-conversation', now);
  store.acknowledgeProcessedIntake('other-conversation', receipt.id, now);
  store.acknowledgeProcessedIntake(conversation, 'foreign', now);
  assert.equal(store.getWork(work.id)?.state, 'claimed');

  const command = store.acceptIntake(other.laneKey, {
    sourceKey: 'cmd', agentEventId: receipt.id, payload: '/condense', command: { kind: 'condense' },
  }, now);
  const commandClaim = store.claimReady('command-worker', now, 'intake')!;
  assert.equal(store.startCommand(commandClaim, now, 20_000), true);
  const delivery = store.insertDelivery({ sourceKey: 'send', laneKey: lane.laneKey, agentEventId: receipt.id, payload: {} }, now);
  store.acknowledgeProcessedIntake('other-conversation', receipt.id, now);
  store.acknowledgeProcessedIntake(conversation, receipt.id, now);
  assert.equal(store.getCommand(command.id)?.status, 'attempted');
  assert.equal(store.getWork(command.id)?.state, 'claimed');
  assert.equal(store.getWork(delivery.id)?.state, 'ready');
  assert.equal(store.settle(claim, { kind: 'fail', error: 'late worker' }, now), null);
  const settled = store.getWork(work.id)!;
  assert.equal(settled.state, 'done');
  assert.equal(settled.claimOwner, null);
  assert.equal(settled.claimUntil, null);
  assert.ok(settled.generation > claim.generation);
  store.acknowledgeProcessedIntake(conversation, receipt.id, now + 1);
  assert.deepEqual(store.getWork(work.id), settled);
});

test('receipt verification reads one bounded window per cursor and leaves unproven intake blocked', async t => {
  const root = mkdtempSync(join(tmpdir(), 'relay-intake-window-'));
  const dbPath = join(root, 'relay.db');
  const db = new Database(dbPath);
  let runtime: RelayRuntime | undefined;
  t.after(async () => { await runtime?.stop(); db.close(); rmSync(root, { recursive: true, force: true }); });
  const store = new MessageWorkStore(db);
  const now = Date.now();
  store.resolveLane(lane, conversation, now);
  store.markLaneConversationReady(lane.laneKey, now);
  const work = accept(store, 'failed-head', now);
  const claim = store.claimReady('worker', now, 'intake')!;
  store.settle(claim, { kind: 'fail', error: 'append rejected' }, now);
  const history = Array.from({ length: 201 }, (_, index) => ({ id: String(index), kind: 'PauseEvent' }));
  store.setProjectionCursor(conversation, String(history.length), now);

  const pages: number[] = [];
  t.mock.method(globalThis, 'fetch', async (input: string) => {
    const url = new URL(input);
    assert.ok(url.pathname.endsWith('/events/search'));
    const start = Number(url.searchParams.get('page_id'));
    pages.push(start);
    return Response.json({ items: history.slice(start, start + Number(url.searchParams.get('limit'))), next_page_id: null });
  });
  runtime = new RelayRuntime({
    platform: lane.platform, serverUrl: 'http://relay.test', logger: pino({ level: 'silent' }),
    dbPath, schedulerDbPath: join(root, 'scheduler.db'), target: { validate() {}, async deliver() { return {}; } },
  });
  await runtime.runOnce();
  await runtime.runOnce();
  assert.deepEqual(pages, [201, 101, 201]);
  assert.equal(store.getWork(work.id)?.state, 'failed');
});


test('failed and short receipt lookups allow healthy intake first and back off independently', async t => {
  const root = mkdtempSync(join(tmpdir(), 'relay-receipt-backoff-'));
  const dbPath = join(root, 'relay.db');
  const db = new Database(dbPath);
  const runtime = new RelayRuntime({
    platform: lane.platform, serverUrl: 'http://relay.test', logger: pino({ level: 'silent' }),
    dbPath, schedulerDbPath: join(root, 'scheduler.db'), target: { validate() {}, async deliver() { return {}; } },
  });
  t.after(async () => { await runtime.stop(); db.close(); rmSync(root, { recursive: true, force: true }); });
  const store = new MessageWorkStore(db);
  let now = Date.now();
  t.mock.method(Date, 'now', () => now);
  for (const id of ['unavailable', 'short', 'healthy']) {
    store.resolveLane({ ...lane, laneKey: id }, id, now);
    store.markLaneConversationReady(id, now);
    store.acceptIntake(id, { sourceKey: id, agentEventId: id, payload: id }, now);
    if (id !== 'healthy') {
      store.settle(store.claimReady('worker', now, 'intake')!, { kind: 'fail', error: 'append failed' }, now);
      store.setProjectionCursor(id, '150', now);
    }
  }
  const requests: string[] = [];
  t.mock.method(globalThis, 'fetch', async (input: string, init?: RequestInit) => {
    const url = new URL(input);
    if (init?.method === 'POST') {
      requests.push('healthy intake');
      return Response.json({ event_id: 'healthy', created: true });
    }
    const id = url.pathname.split('/')[3]!;
    if (url.searchParams.get('page_id') === '50') {
      requests.push(id);
      if (id === 'unavailable') return new Response(null, { status: 503 });
    }
    return Response.json({ items: [], next_page_id: null });
  });
  await runtime.runOnce();
  assert.equal(requests[0], 'healthy intake');
  assert.equal(requests.length, 2);
  await runtime.runOnce();
  assert.deepEqual(requests.slice(1).sort(), ['short', 'unavailable']);
  await runtime.runOnce();
  assert.equal(requests.length, 3);
  now += 60_000;
  await runtime.runOnce();
  await runtime.runOnce();
  assert.deepEqual(requests.slice(3).sort(), ['short', 'unavailable']);
});

test('incomplete, malformed or misordered provider evidence cannot settle an intake', () => {
  const user = { id: 'B', kind: 'MessageEvent', source: 'user', llm_message: { role: 'user' } };
  const result = reply('answer');
  const marker = boundary('B', result.id);
  assert.equal(hasProcessedIntake([user, marker, result], user.id), true);
  const companion = { id: 'feedback', kind: 'MessageEvent', source: 'environment', llm_message: { role: 'user' } };
  const batch = (ids: string[]): AgentEvent => ({ ...marker, value: { version: 1, input_event_id: user.id, response_event_ids: ids } });
  assert.equal(hasProcessedIntake([user, batch(['answer', 'feedback']), result, companion], user.id), true);
  for (const events of [
    [user, result], [user, result, marker], [marker, user, result], [user, marker],
    [user, boundary('unknown', 'answer'), result], [user, batch(['answer', 'answer']), result],
    [user, batch(['answer', 'missing']), result], [user, batch(['feedback']), companion],
    [user, batch(['answer', 'feedback']), result, { ...companion, kind: 'PauseEvent' }],
    [user, { ...marker, value: { version: 2, input_event_id: 'B', response_event_ids: ['answer'] } }, result],
    [{ ...user, source: 'agent' }, marker, result], [{ ...user, llm_message: { role: 'assistant' } }, marker, result],
  ]) assert.equal(hasProcessedIntake(events, user.id), false);
});
