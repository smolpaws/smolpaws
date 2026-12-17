import { randomUUID } from 'node:crypto';
import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { InMemorySecretStore, TestLLM } from '@smolpaws/openhands-agent';
import { afterEach, expect, it, vi } from 'vitest';
import { startConversationRequestSchema } from '../models.js';
import { createAgentServerApp, type AgentServerApp } from '../app.js';

let server: AgentServerApp;
let directory: string;
const headers = { 'x-session-api-key': 'runtime-test' };
async function setup() {
  directory = await mkdtemp(join(tmpdir(), 'server-runtime-'));
  server = await createAgentServerApp({
    config: { conversationsPath: join(directory, 'conversations'), statePath: join(directory, 'state'),
      bashEventsPath: join(directory, 'bash'), workspaceRoot: directory, sessionApiKey: headers['x-session-api-key'] },
    secretStore: new InMemorySecretStore(),
    llmClientFactory: async () => TestLLM.fromMessages([]),
  });
  await server.serverStateService.updateSettings({ agent_settings: {
    llm_profile_ref: 'default', tools: [], condenser: { enabled: false },
  } });
  return server.app;
}
afterEach(async () => {
  await server.app.close();
  await rm(directory, { recursive: true, force: true });
});

it('reports a local-only runtime and rejects unsupported selections before a conversation is admitted', async () => {
  const app = await setup();
  expect((await app.inject({ url: '/server_info', headers })).json()).toMatchObject({
    conversation_runtime: 'local', available_conversation_runtimes: [],
  });
  const start = (payload: Record<string, unknown>) => app.inject({ method: 'POST', url: '/api/conversations', headers, payload });
  const id = randomUUID();
  const docker = await start({ id, conversation_runtime: 'docker' });
  expect(docker.statusCode).toBe(422);
  expect(docker.json().detail).toBe('This server only runs local conversations');
  expect((await start({ id, conversation_runtime: 'unknown' })).statusCode).toBe(422);
  expect((await start({ id, worktree: true })).statusCode).toBe(422);
  expect((await start({ id, worktree: true, worktree_options: { base: 'head' } })).statusCode).toBe(422);
  expect((await start({ id, worktree_options: { base: 'ref' } })).statusCode).toBe(422);
  expect((await start({ id, container: { cpus: 0.001 } })).statusCode).toBe(422);
  expect(await server.conversationService.countConversations()).toBe(0);
  const created = await start({ id, conversation_runtime: 'local', container: { memory: '4 GB', cpus: 0.01 } });
  expect(created.statusCode, created.body).toBe(201);
  expect((await start({ id, conversation_runtime: null })).statusCode).toBe(200);
  expect((await start({ id, conversation_runtime: 'docker' })).statusCode).toBe(422);
  expect((await start({ id, worktree: true })).statusCode).toBe(200);
});

it('validates runtime preferences through the settings endpoint without selecting a runtime for ordinary starts', async () => {
  const app = await setup();
  const initial = await app.inject({ url: '/api/settings', headers });
  expect(initial.json().conversation_settings).toMatchObject({ default_runtime: 'local', worktree_branch_prefix: 'openhands/' });
  const spec = (await app.inject({ url: '/api/settings/conversation-schema', headers })).json().schema;
  expect(spec.properties.worktree_base_ref.openhands_settings.depends_on).toEqual(['default_runtime=worktree', 'worktree_base=ref']);
  const patch = (conversation_settings: Record<string, unknown>) => app.inject({
    method: 'PATCH', url: '/api/settings', headers, payload: { conversation_settings },
  });
  expect((await patch({ worktree_base: 'ref' })).statusCode).toBe(422);
  const updated = await patch({ default_runtime: 'docker', container_browser: false, container_memory: '4g' });
  expect(updated.statusCode).toBe(200);
  expect(updated.json().conversation_settings).toMatchObject({ default_runtime: 'docker', container_browser: false });
  expect((await app.inject({ method: 'POST', url: '/api/conversations', headers, payload: {} })).statusCode).toBe(201);
});

it('validates incoming and prepared service requests before storing a conversation', async () => {
  await setup();
  const service = server.conversationService;
  const local = startConversationRequestSchema.parse({ conversation_runtime: 'local' });
  const unsupported = [
    { ...local, conversation_runtime: 'docker' },
    { ...local, conversation_runtime: 'unknown' },
    { ...local, worktree: true },
    { ...local, worktree_options: { base: 'ref' } },
    { ...local, container: { cpus: 0.001 } },
    // The historical storage schema can still load a prompt written before the limit existed.
    startConversationRequestSchema.parse({ ...local, prompt: 'x'.repeat(2001) }),
  ];
  for (const invalid of unsupported) {
    const prepare = vi.fn(() => local);
    await expect(service.startConversation(invalid, prepare)).rejects.toThrow();
    expect(prepare).not.toHaveBeenCalled();
    const invalidPreparation = vi.fn(() => invalid);
    await expect(service.startConversation(local, invalidPreparation)).rejects.toThrow();
    expect(invalidPreparation).toHaveBeenCalledOnce();
  }
  expect(await service.countConversations()).toBe(0);
});
