import { mkdtemp, rm, utimes } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { EVENTS_DIR, EventLog, InMemoryFileStore, LocalFileStore, messageEventSchema } from '@smolpaws/openhands-agent';
import { expect, test, vi } from 'vitest';

import { createSearchIndexRefresh } from '../searchEventLog.js';

function message(text: string) {
  return messageEventSchema.parse({ source: 'user', llm_message: { role: 'user', content: [{ type: 'text', text }] } });
}

test('stable local index is reused and an independent writer invalidates it', async () => {
  const root = await mkdtemp(path.join(tmpdir(), 'search-log-'));
  try {
    const store = new LocalFileStore(root);
    const directory = store.getFullPath(EVENTS_DIR);
    const writer = new EventLog(store);
    writer.append(message('first'));
    // Give the directory a distinct mtime even on filesystems with coarse timestamps.
    await utimes(directory, new Date(0), new Date(0));
    const reader = new EventLog(new LocalFileStore(root));
    const refresh = vi.spyOn(reader, 'refresh');
    const refreshIndex = createSearchIndexRefresh(reader, directory);
    // Query once the directory timestamp could no longer be shared by a later write.
    const now = vi.spyOn(Date, 'now').mockReturnValue(Date.now() + 10_000);
    try {
      refreshIndex();
      refreshIndex();
      expect(refresh).toHaveBeenCalledTimes(1);
      const second = message('second');
      writer.append(second);
      refreshIndex();
      expect(refresh).toHaveBeenCalledTimes(2);
      expect(reader.get(1)).toEqual(second);
    } finally { now.mockRestore(); }
  } finally { await rm(root, { recursive: true, force: true }); }
});

test('a scan during a timestamp tick cannot establish a reusable index', async () => {
  const root = await mkdtemp(path.join(tmpdir(), 'search-log-'));
  try {
    const store = new LocalFileStore(root);
    const log = new EventLog(store);
    log.append(message('first'));
    const refresh = vi.spyOn(log, 'refresh');
    const refreshIndex = createSearchIndexRefresh(log, store.getFullPath(EVENTS_DIR));
    const time = Date.now();
    const now = vi.spyOn(Date, 'now').mockReturnValue(time);
    try {
      refreshIndex();
      refreshIndex();
      expect(refresh).toHaveBeenCalledTimes(2);
      now.mockReturnValue(time + 10_000);
      refreshIndex();
      refreshIndex();
      expect(refresh).toHaveBeenCalledTimes(3);
    } finally { now.mockRestore(); }
  } finally { await rm(root, { recursive: true, force: true }); }
});

test('refreshes injected SDK logs on every read', () => {
  const log = new EventLog(new InMemoryFileStore());
  const refresh = vi.spyOn(log, 'refresh');
  const refreshIndex = createSearchIndexRefresh(log);
  refreshIndex();
  refreshIndex();
  expect(refresh).toHaveBeenCalledTimes(2);
});
