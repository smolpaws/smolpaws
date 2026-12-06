import { mkdtemp, rm, utimes } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';

import { EventLog, InMemoryFileStore, InMemorySecretStore, LocalFileStore, messageEventSchema } from '@smolpaws/openhands-agent';
import { expect, test, vi } from 'vitest';

import { createAgentServerApp } from '../app.js';
import { EventService } from '../eventService.js';
import { startConversationRequestSchema } from '../models.js';

function message(source: 'user' | 'agent', text: string) {
  return messageEventSchema.parse({
    source,
    llm_message: { role: source === 'agent' ? 'assistant' : 'user', content: [{ type: 'text', text }] },
  });
}

function fixture() {
  const store = new InMemoryFileStore();
  const writer = new EventLog(store);
  const history = Array.from({ length: 10 }, (_, i) => message(i % 2 === 0 ? 'user' : 'agent', String(i)));
  writer.appendMultiple(history);
  const request = startConversationRequestSchema.parse({});
  const service = new EventService({
    eventLog: new EventLog(store),
    stored: {
      id: 'cursor-test', request, workspace: request.workspace, title: null, tags: {}, secret_names: [],
      created_at: history[0]!.timestamp, updated_at: history[0]!.timestamp,
    },
  });
  return { store, writer, history, service };
}

test('a saved forward cursor reads only the new page of events from a second writer', async () => {
  const { store, writer, history, service } = fixture();
  const cursor = String(history.length);
  const read = vi.spyOn(store, 'read');
  const eventReads = () => read.mock.calls.filter(([file]) => /\/event-[^/]+\.json$/u.test(file)).length;

  expect(await service.searchEvents(cursor, 1)).toEqual({ items: [], next_page_id: null });
  expect(eventReads()).toBe(0);

  const first = message('user', 'new question');
  const second = message('agent', 'new answer');
  writer.appendMultiple([first, second]);
  read.mockClear();
  const page = await service.searchEvents(cursor, 1);
  expect(page).toEqual({ items: [first], next_page_id: String(history.length + 1) });
  expect(eventReads()).toBeLessThanOrEqual(1);
  expect(await service.searchEvents(page.next_page_id, 1)).toEqual({ items: [second], next_page_id: null });
});

test('reverse and filtered pages apply their cursor in result order', async () => {
  const { history, service } = fixture();
  expect(await service.searchEvents('1', 2, null, null, null, 'TIMESTAMP_DESC'))
    .toEqual({ items: [history[8], history[7]], next_page_id: '3' });
  expect(await service.searchEvents('2', 2, null, 'agent'))
    .toEqual({ items: [history[5], history[7]], next_page_id: '4' });
});

test('HTTP tail searches reuse the settled conversation directory until an SDK writer appends', async () => {
  const root = await mkdtemp(path.join(tmpdir(), 'indexed-http-events-'));
  const persistenceDir = path.join(root, 'custom-persistence');
  const { app } = await createAgentServerApp({
    config: { conversationsPath: path.join(root, 'default'), statePath: path.join(root, 'state'), workspaceRoot: root },
    agentFactory: () => { throw new Error('This test sends no run requests'); },
    secretStore: new InMemorySecretStore(),
  });
  try {
    const start = await app.inject({ method: 'POST', url: '/api/conversations', payload: {
      persistence_dir: persistenceDir, initial_message: { role: 'user', content: 'seed', run: false },
    } });
    expect(start.statusCode).toBe(201);
    const { id } = start.json<{ id: string }>();
    const store = new LocalFileStore(persistenceDir);
    const directory = `${id}/events`;
    const writer = new EventLog(store, directory);
    expect(writer.length).toBe(1);
    const url = `/api/conversations/${id}/events/search?page_id=${writer.length}&limit=1`;
    const getPage = async () => {
      const response = await app.inject(url);
      expect(response.statusCode).toBe(200);
      return response.json();
    };

    // Keep the first directory stamp settled and distinct even on coarse filesystems.
    await utimes(store.getFullPath(directory), new Date(0), new Date(0));
    const now = vi.spyOn(Date, 'now').mockReturnValue(Date.now() + 10_000);
    const refresh = vi.spyOn(EventLog.prototype, 'refresh');
    try {
      const empty = { items: [], next_page_id: null };
      expect(await getPage()).toEqual(empty);
      expect(await getPage()).toEqual(empty);
      expect(refresh).toHaveBeenCalledTimes(1);

      const appended = message('agent', 'visible to the waiting relay');
      writer.append(appended);
      expect(await getPage()).toMatchObject({ items: [{ id: appended.id }], next_page_id: null });
      expect(refresh).toHaveBeenCalledTimes(2);
    } finally { refresh.mockRestore(); now.mockRestore(); }
  } finally { await app.close(); await rm(root, { force: true, recursive: true }); }
});
