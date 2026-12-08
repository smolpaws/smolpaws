import { mkdir, mkdtemp, readdir, readFile, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, beforeEach, expect, it } from 'vitest';
import { createAgentServerApp } from '../app.js';

let root: string;
let server: Awaited<ReturnType<typeof createAgentServerApp>>;

beforeEach(async () => {
  root = await mkdtemp(join(tmpdir(), 'file-route-'));
  server = await createAgentServerApp({
    config: { workspaceRoot: root, statePath: join(root, 'state'), conversationsPath: join(root, 'conversations') },
  });
});

afterEach(async () => {
  await server.app.close();
  await rm(root, { recursive: true, force: true });
});

it('reports bytes written by an upload, including a zero-byte replacement', async () => {
  const target = join(root, 'uploaded.txt');
  for (const payload of ['猫', '']) {
    const response = await server.app.inject({
      method: 'POST', url: '/api/file/upload?path=' + encodeURIComponent(target),
      headers: { 'content-type': 'multipart/form-data; boundary=fixture' },
      payload: [
        '--fixture', 'Content-Disposition: form-data; name="file"; filename="upload.txt"',
        'Content-Type: text/plain', '', payload, '--fixture--', '',
      ].join('\r\n'),
    });
    expect(response.statusCode).toBe(200);
    expect(response.json()).toEqual({ success: true, file_size: Buffer.byteLength(payload) });
    expect(await readFile(target, 'utf8')).toBe(payload);
  }
});

it('uses exact directory names as cursors and accepts legacy lowercase bookmarks', async () => {
  const directory = join(root, 'browse');
  await mkdir(directory);
  for (const name of ['bar', 'Foo', 'foo', 'Zed']) await mkdir(join(directory, name), { recursive: true });
  const expected = (await readdir(directory)).includes('foo') ? ['bar', 'Foo', 'foo', 'Zed'] : ['bar', 'Foo', 'Zed'];
  async function page(cursor?: string) {
    const query = new URLSearchParams({ path: directory, limit: '1' });
    if (cursor !== undefined) query.set('page_id', cursor);
    const response = await server.app.inject('/api/file/search_subdirs?' + query.toString());
    expect(response.statusCode).toBe(200);
    return response.json();
  }
  for (const [index, name] of expected.entries()) {
    const result = await page(index === 0 ? undefined : name);
    expect(result.items).toEqual([{ name, path: join(directory, name) }]);
    expect(result.next_page_id).toBe(expected[index + 1] ?? null);
  }
  expect((await page('zed')).items[0].name).toBe('Zed');
});
