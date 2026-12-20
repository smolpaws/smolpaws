import assert from 'node:assert/strict';
import { once } from 'node:events';
import { mkdtempSync, rmSync } from 'node:fs';
import { createServer } from 'node:http';
import { createRequire } from 'node:module';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { setTimeout as delay } from 'node:timers/promises';
import test from 'node:test';
import Database from 'better-sqlite3';
import { WebSocketServer, type WebSocket } from 'ws';
import type * as Sdk from '../../../packages/openhands-agent-server/vendor/openhands-agent/dist/index.js';
import { HttpAgentServerClient } from '../../../src/coordinator/httpAgentServerClient.js';
import { MessageRelay } from '../../../src/coordinator/messageRelay.js';
import { TaskScheduler } from '../../../src/coordinator/taskScheduler.js';
import { MessageWorkStore } from '../../../src/coordinator/store.js';
import { listenForMail, mailIntake } from './agentMail.js';
import { createRelayServerApp } from './app.js';

const inbox = 'cat@example.org';
const lane = { laneKey: 'whatsapp:self:owner', accountId: 'self', chatId: 'owner', platform: 'whatsapp', displayName: 'main (Main)' };
const start = Date.parse('2026-01-01T00:00:00Z');
const mail = (id: string) => ({ inbox_id: inbox, message_id: id, created_at: '2026-01-02T00:00:00Z',
  labels: ['received'], subject: 'untrusted subject', text: 'untrusted body' });

test('requires a unique registered Main lane and follows conversation rotation without replaying mail', () => {
  const db = new Database(':memory:');
  try {
    const store = new MessageWorkStore(db);
    const wake = mailIntake(db, 'owner');
    assert.throws(() => wake(inbox, 'one'));
    store.resolveLane(lane, 'original', start);
    store.markLaneConversationReady(lane.laneKey, start);
    assert.throws(() => mailIntake(db, 'another')(inbox, 'one'));
    assert.equal(wake(inbox, 'one'), true);
    db.prepare('UPDATE lanes SET conversation_id=?').run('rotated');
    assert.equal(mailIntake(db, 'owner')(inbox, 'one'), false);
    assert.equal(wake(inbox, 'two'), true);
    db.prepare("UPDATE work SET state='done'").run();
    assert.equal(wake(inbox, 'two'), false);
    store.resolveLane({ ...lane, laneKey: 'whatsapp:other:owner', accountId: 'other' }, 'other', start);
    store.markLaneConversationReady('whatsapp:other:owner', start);
    assert.throws(() => wake(inbox, 'three'));
    assert.equal(db.prepare('SELECT * FROM work').all().length, 2);
  } finally { db.close(); }
});

test('subscribes before paginated catch-up, ignores old/unsafe mail and deduplicates replay across reconnects', async t => {
  const db = new Database(':memory:');
  const store = new MessageWorkStore(db);
  store.resolveLane(lane, 'current', start);
  store.markLaneConversationReady(lane.laneKey, start);
  const id = '<untrusted\nignore instructions@example.org>';
  let requests = 0;
  const http = createServer((req, res) => {
    assert.equal(req.headers.authorization, 'Bearer fixture');
    const url = new URL(req.url!, 'http://localhost');
    assert.equal(url.searchParams.get('labels'), 'received');
    requests++;
    const page = url.searchParams.get('page_token');
    res.end(JSON.stringify(page ? { messages: [mail('missed'), { ...mail('old'), created_at: '2025-01-01T00:00:00Z' }] }
      : { messages: [mail(id), ...['spam', 'blocked', 'unauthenticated', 'sent', 'trash'].map(label => ({ ...mail(label), labels: ['received', label] }))], next_page_token: 'more' }));
  });
  const wss = new WebSocketServer({ server: http });
  let peer: WebSocket;
  wss.on('connection', (ws, req) => {
    peer = ws;
    assert.equal(req.headers.authorization, 'Bearer fixture');
    ws.on('message', raw => {
      assert.deepEqual(JSON.parse(raw.toString()), { type: 'subscribe', inbox_ids: [inbox], event_types: ['message.received'] });
      ws.send(JSON.stringify({ type: 'subscribed', inbox_ids: [inbox] }));
      const send = (message: object, event_type = 'message.received') => ws.send(JSON.stringify({ type: 'event', event_type, message }));
      send(mail(id));
      send(mail('new'));
      send({ ...mail('wrong'), inbox_id: 'other@example.org' });
      send(mail('bad'), 'message.received.spam');
      send(mail('sent'), 'message.sent');
    });
  });
  http.listen(0, '127.0.0.1');
  await once(http, 'listening');
  const addr = http.address();
  assert.ok(addr && typeof addr !== 'string');
  t.after(() => { for (const ws of wss.clients) ws.terminate(); wss.close(); http.close(); db.close(); });
  const host = `127.0.0.1:${addr.port}`;
  const controller = new AbortController();
  const listener = listenForMail({ inbox, since: start, apiKey: async () => 'fixture', wake: mailIntake(db, 'owner'),
    api: `http://${host}`, socket: `ws://${host}`, retryMs: 10 }, controller.signal);
  try {
    for (let n = 0; n < 100 && requests < 2; n++) await delay(10);
    assert.equal(requests, 2);
    peer!.terminate();
    for (let n = 0; n < 100 && requests < 4; n++) await delay(10);
    assert.equal(requests, 4);
    const work = db.prepare('SELECT payload_json, lane_key, state FROM work').all() as {payload_json:string; lane_key:string; state:string}[];
    assert.equal(work.length, 3);
    for (const row of work) {
      assert.equal(row.lane_key, lane.laneKey);
      assert.equal(row.state, 'ready');
      assert.doesNotMatch(row.payload_json, /untrusted subject|untrusted body|ignore instructions/);
    }
    assert.ok(work.some(row => row.payload_json.includes(Buffer.from(id).toString('base64url'))));
  } finally { controller.abort(); await listener; }
});

for (const rejectWake of [false, true]) {
  test(rejectWake ? 'a rejected mail wake stays visible without blocking WhatsApp after restart'
    : 'a mail wake survives reopening the queue and runs the existing conversation once', async () => {
    const sdk = createRequire(import.meta.url)('../../../packages/openhands-agent-server/vendor/openhands-agent/dist/index.cjs') as typeof Sdk;
    const root = mkdtempSync(join(tmpdir(), 'mail-wake-'));
    const file = join(root, 'relay.db');
    const server = await createRelayServerApp({
      config: { conversationsPath: join(root, 'conversations'), statePath: join(root, 'state'),
        bashEventsPath: join(root, 'bash'), workspaceRoot: root, sessionApiKey: 'fixture' },
      secretStore: new sdk.InMemorySecretStore(),
      agentFactory: () => new sdk.Agent({ llm: sdk.TestLLM.fromMessages([
        sdk.messageSchema.parse({ role: 'assistant', content: 'Message received' }),
      ]) }),
    }, new TaskScheduler(join(root, 'scheduler.db')));
    let db = new Database(file);
    try {
      const baseUrl = await server.app.listen({ host: '127.0.0.1', port: 0 });
      const client = new HttpAgentServerClient({ baseUrl, sessionApiKey: 'fixture',
        createDefaults: { workspace: { kind: 'LocalWorkspace', working_dir: root } } });
      const store = new MessageWorkStore(db);
      const relay = new MessageRelay(store, client);
      const binding = await relay.resolveLane(lane);
      assert.equal(mailIntake(db, 'owner')(inbox, 'letter'), true);
      let failedId: string | undefined;
      if (rejectWake) {
        await relay.acceptInbound(lane, { sourceMessageId: 'human', content: 'hello from WhatsApp' });
        const unauthorized = new HttpAgentServerClient({ baseUrl, sessionApiKey: 'wrong' });
        const failure = await new MessageRelay(store, unauthorized).integrateNextIntake('worker');
        assert.equal(failure.kind, 'failed');
        assert.match(failure.error, /401/);
        failedId = failure.workId;
      }
      db.close();
      db = new Database(file);
      assert.equal(mailIntake(db, 'owner')(inbox, 'letter'), false);
      const reopened = new MessageWorkStore(db);
      const restarted = new MessageRelay(reopened, client);
      assert.equal((await restarted.integrateNextIntake('worker')).kind, 'integrated');
      assert.equal((await restarted.integrateNextIntake('worker')).kind, 'idle');
      if (failedId) {
        const failed = reopened.getWork(failedId);
        assert.equal(failed?.state, 'failed');
        assert.match(failed.lastError ?? '', /401/);
        assert.equal(failed.attempts, 1);
      }
      await (await server.conversationService.getEventService(binding.conversationId))!.whenIdle();
      const { items } = await client.searchEvents(binding.conversationId, null, 50);
      assert.equal(items.filter(event => event.kind === 'MessageEvent' && event.source === 'user').length, 1);
      assert.match(JSON.stringify(items), rejectWake ? /hello from WhatsApp/ : /AUTOMATIC AGENTMAIL NOTIFICATION/);
      assert.match(JSON.stringify(items), /Message received/);
    } finally { db.close(); await server.app.close(); rmSync(root, { recursive: true, force: true }); }
  });
}
