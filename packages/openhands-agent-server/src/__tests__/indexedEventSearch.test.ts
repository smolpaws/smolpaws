import { EventLog, InMemoryFileStore, messageEventSchema } from '@smolpaws/openhands-agent';
import { expect, test, vi } from 'vitest';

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
