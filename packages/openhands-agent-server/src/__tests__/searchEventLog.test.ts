import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { EVENTS_DIR, EventLog, LocalFileStore, messageEventSchema } from '@smolpaws/openhands-agent';
import { expect, test, vi } from 'vitest';

import { createLocalSearchEventLog } from '../searchEventLog.js';

function message(text: string) {
  return messageEventSchema.parse({ source: 'user', llm_message: { role: 'user', content: [{ type: 'text', text }] } });
}

test('a scan during a timestamp tick cannot establish a reusable index', async () => {
  const root = await mkdtemp(path.join(tmpdir(), 'search-log-'));
  try {
    const { log, refreshSearchIndex: refreshIndex } = createLocalSearchEventLog(root, EVENTS_DIR);
    log.append(message('first'));
    const refresh = vi.spyOn(log, 'refresh');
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

test('a failed index scan is retried at the same directory stamp', async () => {
  const root = await mkdtemp(path.join(tmpdir(), 'search-log-'));
  try {
    const { log, refreshSearchIndex } = createLocalSearchEventLog(root, EVENTS_DIR);
    const writer = new EventLog(new LocalFileStore(root));
    const outside = message('arrived before the failed scan');
    writer.append(outside);
    const now = vi.spyOn(Date, 'now').mockReturnValue(Date.now() + 10_000);
    const listing = vi.spyOn(LocalFileStore.prototype, 'list').mockImplementation(() => { throw new Error('EIO'); });
    try {
      expect(refreshSearchIndex).toThrow('Failed to refresh conversation event index');
      listing.mockRestore();
      refreshSearchIndex();
      expect(log.get(0)).toEqual(outside);
    } finally { listing.mockRestore(); now.mockRestore(); }
  } finally { await rm(root, { recursive: true, force: true }); }
});
