import { mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';

import { AGENT_SETTINGS_SCHEMA_VERSION, Agent, InMemorySecretStore, TestLLM, ToolDefinition, llmProfileSchema, messageSchema, type LLMClient, type Message } from '@smolpaws/openhands-agent';
import { afterEach, expect, test, vi } from 'vitest';

import { createAgentServerApp, type AgentServerApp, type AgentServerAppOptions } from '../app.js';
import { ConversationMetadataStore } from '../conversationMetadata.js';
import { ConversationLease } from '../conversationLease.js';

const roots: string[] = [];
const servers: AgentServerApp[] = [];
afterEach(async () => {
  for (const server of servers.splice(0)) await server.app.close();
  for (const root of roots.splice(0)) await rm(root, { recursive: true, force: true });
  vi.restoreAllMocks();
});

function deferred() {
  let resolve!: () => void;
  const promise = new Promise<void>((done) => { resolve = done; });
  return { promise, resolve };
}

const reply = (text: string) => messageSchema.parse({ role: 'assistant', content: text });
function calls(...names: Array<[string, Record<string, unknown>]>) {
  return messageSchema.parse({ role: 'assistant', content: [], tool_calls: names.map(([name, args], index) => ({
    id: `call-${name}-${index}`, name, arguments: JSON.stringify(args), origin: 'completion',
  })) });
}

async function fixture(extra: Partial<AgentServerAppOptions> = {}, complete?: (profile: string, messages: readonly Message[]) => Promise<Message>) {
  const root = await mkdtemp(path.join(os.tmpdir(), 'profile-switch-'));
  roots.push(root);
  const observed: Array<{ profile: string; messages: readonly Message[] }> = [];
  const built: string[] = [];
  const options: AgentServerAppOptions = {
    config: { conversationsPath: path.join(root, 'conversations'), statePath: path.join(root, 'state'), workspaceRoot: root },
    secretStore: new InMemorySecretStore(),
    llmClientFactory: async (profile): Promise<LLMClient> => {
      built.push(`${profile.profileId}:${profile.model}`);
      return { profile, complete: async (messages) => {
        observed.push({ profile: profile.profileId, messages });
        return { message: complete === undefined ? reply(`done ${profile.profileId}`) : await complete(profile.profileId, messages),
          model: profile.model, usage: { promptTokens: 10, completionTokens: 2, totalTokens: 12 } };
      } };
    },
    ...extra,
  };
  const server = await createAgentServerApp(options); servers.push(server);
  for (const name of ['a', 'b', 'c']) await server.serverStateService.saveProfile(llmProfileSchema.parse({ profileId: name, providerId: 'openai', model: `model-${name}` }));
  const start = await server.app.inject({ method: 'POST', url: '/api/conversations', payload: {
    agent: { condenser: { enabled: false }, llm_profile_ref: 'a', tools: ['finish', 'think', 'switch_llm'], tool_concurrency_limit: 2 },
  } });
  expect(start.statusCode).toBe(201);
  return { server, id: start.json<{ id: string }>().id, observed, built, root, options };
}

async function metadata(fixture: { root: string; id: string }) {
  return JSON.parse(await readFile(path.join(fixture.root, 'conversations', fixture.id, 'meta.json'), 'utf8'));
}

async function send(server: AgentServerApp, id: string, content = 'Continue') {
  const response = await server.app.inject({ method: 'POST', url: `/api/conversations/${id}/events`, payload: { role: 'user', content, run: true } });
  expect(response.statusCode).toBe(200);
}
async function settled(server: AgentServerApp, id: string, status = 'finished') {
  await expect.poll(async () => (await server.app.inject(`/api/conversations/${id}`)).json().execution_status).toBe(status);
  // close the publication/save window too, so the next explicit message is a distinct run.
  await (await server.conversationService.getEventService(id))!.whenIdle();
}

// Python v1.56 moved retired settings to disk-only migrations. Older server releases
// persisted native settings in agent or agent_settings, with and without a launch snapshot.
test.each([
  { name: 'unversioned agent', field: 'agent', settings: { enable_sub_agents: false }, expectedTools: null },
  { name: 'null-version agent_settings', field: 'agent_settings', settings: { schema_version: null, enable_sub_agents: false }, expectedTools: null },
  { name: 'version 8 empty tools', field: 'agent', settings: { schema_version: 8, enable_sub_agents: true }, expectedTools: [] },
  { name: 'current empty tools', field: 'agent', settings: { schema_version: AGENT_SETTINGS_SCHEMA_VERSION }, expectedTools: [] },
])('restores $name and resumes the same history with the saved profile', async ({ field, settings, expectedTools }) => {
  const f = await fixture();
  await send(f.server, f.id, 'before restart');
  await settled(f.server, f.id);
  await f.server.app.close();
  const saved = await metadata(f);
  delete saved.request.agent;
  if (field === 'agent_settings') {
    delete saved.request.resolved_launch;
    delete saved.request.llm_profile_snapshot;
  }
  saved.request[field] = { llm_profile_ref: 'a', tools: [], condenser: { enabled: false }, ...settings };
  await writeFile(path.join(f.root, 'conversations', f.id, 'meta.json'), JSON.stringify(saved));

  const server = await createAgentServerApp(f.options);
  servers.push(server);
  const loaded = await server.app.inject(`/api/conversations/${f.id}`);
  expect(loaded.statusCode).toBe(200);
  await send(server, f.id, 'after restart');
  await (await server.conversationService.getEventService(f.id))!.whenIdle();
  expect(f.observed.map(call => call.profile)).toEqual(['a', 'a']);
  expect((await server.app.inject(`/api/conversations/${f.id}`)).json().execution_status).toBe('finished');
  expect(loaded.json().agent).toMatchObject({ llm_profile_ref: 'a', schema_version: AGENT_SETTINGS_SCHEMA_VERSION, tools: expectedTools });
  expect(loaded.json().agent).not.toHaveProperty('enable_sub_agents');
  expect(JSON.stringify(f.observed[1]!.messages)).toContain('before restart');
  expect(JSON.stringify(f.observed[1]!.messages)).toContain('after restart');
  const live = await server.app.inject({ method: 'POST', url: '/api/conversations',
    payload: { [field]: { llm_profile_ref: 'a', enable_sub_agents: false } } });
  expect(live.statusCode).toBe(422);
});

test('an invalid saved agent_settings fails its own run and leaves other conversations usable', async () => {
  const f = await fixture({ errorLogger: { error: vi.fn() } });
  await f.server.app.close();
  const saved = await metadata(f);
  delete saved.request.agent;
  delete saved.request.resolved_launch;
  saved.request.agent_settings = { agent_kind: 'invalid' };
  await writeFile(path.join(f.root, 'conversations', f.id, 'meta.json'), JSON.stringify(saved));
  const server = await createAgentServerApp(f.options);
  servers.push(server);
  await send(server, f.id);
  await settled(server, f.id, 'error');
  expect(f.observed).toEqual([]);
  const other = await server.app.inject({ method: 'POST', url: '/api/conversations',
    payload: { agent: { llm_profile_ref: 'a', tools: [], condenser: { enabled: false } } } });
  expect(other.statusCode).toBe(201);
  await send(server, other.json().id);
  await settled(server, other.json().id);
  expect(f.observed.map(call => call.profile)).toEqual(['a']);
});

test('restoring an injected agent factory preserves its exact saved payload', async () => {
  const factory = vi.fn(async () => new Agent({ llm: TestLLM.fromMessages([reply('custom reply')]), tools: [] }));
  const f = await fixture({ agentFactory: factory });
  await f.server.app.close();
  const saved = await metadata(f);
  const opaque = { llm_profile_ref: 'a', tools: [], enable_sub_agents: false, host_field: 'preserve' };
  saved.request.agent = opaque;
  await writeFile(path.join(f.root, 'conversations', f.id, 'meta.json'), JSON.stringify(saved));
  const server = await createAgentServerApp(f.options);
  servers.push(server);
  expect((await server.app.inject(`/api/conversations/${f.id}`)).json().agent).toEqual(opaque);
  await send(server, f.id);
  await settled(server, f.id);
  expect(factory).toHaveBeenCalledWith(opaque, expect.anything());
});

test('a changed config reference rebinds the existing conversation and preserves history and usage', async () => {
  let selected: string | undefined = 'a';
  const f = await fixture({ resolveProfileSelection: () => selected });
  await send(f.server, f.id, 'first request'); await settled(f.server, f.id);
  selected = 'b';
  await send(f.server, f.id, 'second request'); await settled(f.server, f.id);
  expect(f.observed.map((call) => call.profile)).toEqual(['a', 'b']);
  expect(JSON.stringify(f.observed[1]!.messages)).toContain('first request');
  const info = (await f.server.app.inject(`/api/conversations/${f.id}`)).json();
  expect(info.agent.llm_profile_ref).toBe('b');
  expect(info.launched_agent_profile).toBeNull();
  expect((await metadata(f)).request.llm_profile_snapshot.profileId).toBe('b');
  expect(Object.keys(info.stats.usage_to_metrics)).toEqual(['profile:a', 'profile:b']);
  expect(info.metrics.known_token_usage.total_tokens).toBe(24);
});

test.each([false, true])('configured selection does not require the previous profile credentials (restored=%s)', async (restore) => {
  let selected = restore ? 'a' : 'b'; let rejectOld = !restore;
  const built: string[] = [];
  const f = await fixture({ resolveProfileSelection: () => selected, llmClientFactory: async (profile) => {
    built.push(profile.profileId);
    if (profile.profileId === 'a' && rejectOld) throw new Error('old credentials unavailable');
    return { profile, complete: async () => ({ message: reply(`done ${profile.profileId}`), usage: null }) };
  } });
  let server = f.server;
  if (restore) {
    await send(server, f.id); await settled(server, f.id);
    await server.app.close(); selected = 'b'; rejectOld = true;
    server = await createAgentServerApp(f.options); servers.push(server);
  }
  await send(server, f.id); await settled(server, f.id);
  expect(built).toEqual(restore ? ['a', 'b'] : ['b']);
  expect((await server.app.inject(`/api/conversations/${f.id}`)).json().agent.llm_profile_ref).toBe('b');
});

test('switch_llm changes the next step and unchanged config does not undo it after restart', async () => {
  let first = true;
  const f = await fixture({ resolveProfileSelection: () => 'a' }, async () => {
    if (first) { first = false; return calls(['switch_llm', { profile_name: 'b', reason: 'Use the other profile.' }]); }
    return reply('done');
  });
  await send(f.server, f.id); await settled(f.server, f.id);
  expect(f.observed.map((call) => call.profile)).toEqual(['a', 'b']);
  await f.server.app.close();
  const restarted = await createAgentServerApp(f.options); servers.push(restarted);
  await send(restarted, f.id); await settled(restarted, f.id);
  expect(f.observed.map((call) => call.profile)).toEqual(['a', 'b', 'b']);
});

// Pinned Python #3485: a switch tool must not await the run that is executing it.
test('switch_llm alongside finish commits the replacement without deadlocking and survives restart', async () => {
  let first = true;
  const f = await fixture({}, async () => {
    if (first) { first = false; return calls(['switch_llm', { profile_name: 'b', reason: 'Next turn.' }], ['finish', { message: 'done' }]); }
    return reply('continued');
  });
  await send(f.server, f.id); await settled(f.server, f.id);
  expect(f.observed.map((call) => call.profile)).toEqual(['a']);
  expect((await f.server.app.inject(`/api/conversations/${f.id}`)).json().agent.llm_profile_ref).toBe('b');
  await f.server.app.close();
  const restarted = await createAgentServerApp(f.options); servers.push(restarted);
  await send(restarted, f.id); await settled(restarted, f.id);
  expect(f.observed.map((call) => call.profile)).toEqual(['a', 'b']);
});

test('a message received during a final completion is answered by the newly selected profile', async () => {
  const gate = deferred(); const entered = deferred();
  let selected = 'a'; let first = true;
  const f = await fixture({ resolveProfileSelection: () => selected }, async () => {
    if (first) { first = false; entered.resolve(); await gate.promise; }
    return reply('done');
  });
  await send(f.server, f.id, 'first'); await entered.promise;
  selected = 'b';
  await send(f.server, f.id, 'arrived during completion');
  expect(f.built).toEqual(['a:model-a']);
  gate.resolve();
  await expect.poll(() => f.observed.length).toBe(2);
  await settled(f.server, f.id);
  expect(f.observed.map((call) => call.profile)).toEqual(['a', 'b']);
  expect(f.observed[1]!.messages.filter((message) => message.role !== 'system')).toMatchObject([
    { role: 'user', content: messageSchema.parse({ role: 'user', content: 'first' }).content },
    { role: 'assistant', content: reply('done').content },
    { role: 'user', content: messageSchema.parse({ role: 'user', content: 'arrived during completion' }).content },
  ]);
});

test('invalid config selection fails the run without changing the effective snapshot or invoking another client', async () => {
  let selected = 'a';
  vi.spyOn(console, 'error').mockImplementation(() => undefined);
  const f = await fixture({ resolveProfileSelection: () => selected });
  await send(f.server, f.id); await settled(f.server, f.id);
  selected = 'missing';
  await send(f.server, f.id); await settled(f.server, f.id, 'error');
  expect(f.observed.map((call) => call.profile)).toEqual(['a']);
  const meta = JSON.parse(await readFile(path.join(f.root, 'conversations', f.id, 'meta.json'), 'utf8'));
  expect(meta.request.agent.llm_profile_ref).toBe('a');
  expect(meta.request.llm_profile_snapshot.profileId).toBe('a');
  selected = 'b';
  await send(f.server, f.id); await settled(f.server, f.id);
  expect(f.observed.map((call) => call.profile)).toEqual(['a', 'b']);
});

test('a switch waits for every tool in its batch, retaining tool instances and completing them once', async () => {
  const entered = deferred(); const gate = deferred();
  let first = true; let executions = 0;
  const configureTools = vi.fn<NonNullable<AgentServerAppOptions['configureTools']>>((tools) => tools.map((tool) => tool.name !== 'think' ? tool : new ToolDefinition({
    name: tool.name, description: tool.description, inputSchema: tool.inputSchema,
    executor: async () => { executions += 1; entered.resolve(); await gate.promise; return { text: 'completed once' }; },
  })));
  const f = await fixture({ configureTools }, async () => {
    if (first) { first = false; return calls(['switch_llm', { profile_name: 'b', reason: 'Continue after all tools.' }], ['think', { thought: 'slow task' }]); }
    return reply('done');
  });
  await send(f.server, f.id); await entered.promise;
  expect(f.observed.map((call) => call.profile)).toEqual(['a']);
  expect((await f.server.app.inject(`/api/conversations/${f.id}`)).json().agent.llm_profile_ref).toBe('a');
  gate.resolve(); await settled(f.server, f.id);
  expect(f.observed.map((call) => call.profile)).toEqual(['a', 'b']);
  expect(JSON.stringify(f.observed[1]!.messages)).toContain('completed once');
  expect(executions).toBe(1); expect(configureTools).toHaveBeenCalledOnce();
});

test('same-reference config edits keep snapshots, explicit tool reselection refreshes, removal preserves the effective profile', async () => {
  let selected: string | undefined = 'a'; let switchNext = false;
  const f = await fixture({ resolveProfileSelection: () => selected }, async () => {
    if (switchNext) { switchNext = false; return calls(['switch_llm', { profile_name: 'a', reason: 'Refresh saved profile.' }]); }
    return reply('done');
  });
  await send(f.server, f.id); await settled(f.server, f.id);
  await f.server.serverStateService.saveProfile(llmProfileSchema.parse({ profileId: 'a', providerId: 'openai', model: 'updated-model-a' }));
  await send(f.server, f.id); await settled(f.server, f.id);
  expect(f.built).toEqual(['a:model-a']);
  switchNext = true;
  await send(f.server, f.id); await settled(f.server, f.id);
  expect(f.built).toEqual(['a:model-a', 'a:updated-model-a']);
  selected = undefined;
  await send(f.server, f.id); await settled(f.server, f.id);
  expect(f.built).toEqual(['a:model-a', 'a:updated-model-a']);
  expect((await metadata(f)).request.llm_profile_snapshot.model).toBe('updated-model-a');
});

test('client construction failure preserves active metadata and emits a safe tool error', async () => {
  let first = true;
  const selected: string[] = [];
  const f = await fixture({ llmClientFactory: async (profile) => {
    if (profile.profileId === 'b') throw new Error('api_key=must-not-persist Authorization: Bearer also-secret');
    return { profile, complete: async () => {
      selected.push(profile.profileId);
      const message = first ? calls(['switch_llm', { profile_name: 'b', reason: 'Use B.' }]) : reply('done');
      first = false; return { message, usage: null };
    } };
  } });
  await send(f.server, f.id); await settled(f.server, f.id);
  expect(selected).toEqual(['a', 'a']);
  const info = (await f.server.app.inject(`/api/conversations/${f.id}`)).json();
  expect(info.agent.llm_profile_ref).toBe('a');
  const events = (await f.server.app.inject(`/api/conversations/${f.id}/events/search`)).json();
  expect(JSON.stringify(events)).not.toContain('must-not-persist');
  expect(JSON.stringify(events)).not.toContain('also-secret');
  expect(events.items.some((event: { kind: string; observation?: { is_error?: boolean } }) => event.kind === 'ObservationEvent' && event.observation?.is_error)).toBe(true);
});

test('an activation save failure keeps the original binding and restores the durably queued choice', async () => {
  let first = true;
  vi.spyOn(console, 'error').mockImplementation(() => undefined);
  const f = await fixture({}, async () => {
    if (first) { first = false; return calls(['switch_llm', { profile_name: 'b', reason: 'Continue using B.' }]); }
    return reply('done');
  });
  const originalSave = ConversationMetadataStore.prototype.saveConversation;
  const save = vi.spyOn(ConversationMetadataStore.prototype, 'saveConversation').mockImplementation(async function (stored) {
    if (stored.request.llm_profile_snapshot?.profileId === 'b') throw new Error('fixture activation save failure');
    return originalSave.call(this, stored);
  });
  await send(f.server, f.id); await settled(f.server, f.id, 'error');
  expect(f.observed.map((call) => call.profile)).toEqual(['a']);
  const before = (await f.server.app.inject(`/api/conversations/${f.id}`)).json();
  expect(before.agent.llm_profile_ref).toBe('a');
  const meta = JSON.parse(await readFile(path.join(f.root, 'conversations', f.id, 'meta.json'), 'utf8'));
  expect(meta.request.llm_profile_selection.pending_profile.profileId).toBe('b');
  save.mockRestore();
  await f.server.app.close();
  const restarted = await createAgentServerApp(f.options); servers.push(restarted);
  await send(restarted, f.id); await settled(restarted, f.id);
  expect(f.observed.map((call) => call.profile)).toEqual(['a', 'b']);
  expect((await restarted.app.inject(`/api/conversations/${f.id}`)).json().agent.llm_profile_ref).toBe('b');
});

test('a lease cleanup failure after committing the new snapshot cannot resume the old cached agent', async () => {
  let first = true;
  vi.spyOn(console, 'error').mockImplementation(() => undefined);
  const f = await fixture({ resolveProfileSelection: () => 'a' }, async () => {
    if (first) { first = false; return calls(['switch_llm', { profile_name: 'b', reason: 'Use B next.' }]); }
    return reply('done');
  });
  const service = (await f.server.conversationService.getEventService(f.id))!;
  const original = ConversationLease.prototype.guardedWrite;
  let failed = false;
  vi.spyOn(ConversationLease.prototype, 'guardedWrite').mockImplementation(async function (generation, write) {
    const result = await original.call(this, generation, write);
    if (!failed && service.stored.request.llm_profile_snapshot?.profileId === 'b'
      && service.stored.request.llm_profile_selection?.pending_profile === null) {
      failed = true;
      throw new Error('fixture post-commit lease cleanup failure');
    }
    return result;
  });
  await send(f.server, f.id); await settled(f.server, f.id, 'error');
  expect(f.observed.map((call) => call.profile)).toEqual(['a']);
  const meta = JSON.parse(await readFile(path.join(f.root, 'conversations', f.id, 'meta.json'), 'utf8'));
  expect(meta.request.llm_profile_snapshot.profileId).toBe('b');
  expect(meta.request.llm_profile_selection.pending_profile).toBeNull();
  await send(f.server, f.id); await settled(f.server, f.id);
  expect(f.observed.map((call) => call.profile)).toEqual(['a', 'b']);
  const info = (await f.server.app.inject(`/api/conversations/${f.id}`)).json();
  expect(info.metrics.known_token_usage.total_tokens).toBe(24);
});

test('a newer applicable config selecting the active profile cancels a pending tool choice', async () => {
  const entered = deferred(); const gate = deferred();
  let selected: string | undefined; let first = true;
  const f = await fixture({ resolveProfileSelection: () => selected,
    configureTools: (tools) => tools.map((tool) => tool.name !== 'think' ? tool : new ToolDefinition({
      name: tool.name, description: tool.description, inputSchema: tool.inputSchema,
      executor: async () => { entered.resolve(); await gate.promise; return { text: 'done' }; },
    })),
  }, async () => {
    if (first) { first = false; return calls(['switch_llm', { profile_name: 'b', reason: 'Select B.' }], ['think', { thought: 'hold' }]); }
    return reply('done');
  });
  await send(f.server, f.id); await entered.promise;
  const service = (await f.server.conversationService.getEventService(f.id))!;
  await expect.poll(() => service.stored.request.llm_profile_selection?.pending_profile?.profileId).toBe('b');
  selected = 'a'; await send(f.server, f.id, 'Use the configured profile.');
  gate.resolve(); await settled(f.server, f.id);
  expect(f.observed.map((call) => call.profile)).toEqual(['a', 'a']);
  expect(service.stored.request.llm_profile_selection).toEqual({ configured_ref: 'a', pending_profile: null });
});

test('public callers cannot inject a pending profile or configuration-observation marker', async () => {
  const f = await fixture();
  const b = await f.server.serverStateService.getProfile('b');
  const result = await f.server.app.inject({ method: 'POST', url: '/api/conversations', payload: {
    agent: { condenser: { enabled: false }, llm_profile_ref: 'a' }, llm_profile_snapshot: b,
    llm_profile_selection: { configured_ref: 'b', pending_profile: b },
  } });
  expect(result.statusCode).toBe(201);
  const stored = (await f.server.conversationService.getEventService(result.json().id))!.stored;
  expect(stored.request.llm_profile_snapshot?.profileId).toBe('a');
  expect(stored.request.llm_profile_selection).toBeUndefined();
});

test.each([
  { enabled: true, explicit: false },
  { enabled: false, explicit: false },
  { enabled: true, explicit: true },
  { enabled: false, explicit: true },
])('rejects removed switch input on new conversations: $enabled / $explicit', async ({ enabled, explicit }) => {
  const names: string[][] = [];
  const f = await fixture({ llmClientFactory: async (profile) => ({ profile, complete: async (_messages, tools) => {
    names.push(tools?.map((tool) => tool.name) ?? []);
    return { message: reply('done'), usage: null };
  } }) });
  const start = await f.server.app.inject({ method: 'POST', url: '/api/conversations', payload: {
    agent: { condenser: { enabled: false }, llm_profile_ref: 'a', tools: explicit ? ['switch_llm', 'finish'] : ['finish'], enable_switch_llm_tool: enabled },
  } });
  expect(start.statusCode).toBe(422);
  expect(names).toEqual([]);
});

test.each([false, true])('current tool selection controls switch_llm availability: %s', async enabled => {
  const names: string[][] = [];
  const f = await fixture({ llmClientFactory: async (profile) => ({ profile, complete: async (_messages, tools) => {
    names.push(tools?.map((tool) => tool.name) ?? []);
    return { message: reply('done'), usage: null };
  } }) });
  const start = await f.server.app.inject({ method: 'POST', url: '/api/conversations', payload: {
    agent: { condenser: { enabled: false }, llm_profile_ref: 'a', tools: enabled ? ['switch_llm', 'finish'] : ['finish'] },
  } });
  expect(start.statusCode).toBe(201);
  await send(f.server, start.json().id); await settled(f.server, start.json().id);
  expect(names[0]!.filter((name) => name === 'switch_llm')).toHaveLength(enabled ? 1 : 0);
});

test.each([
  { schemaVersion: 5, enableSwitch: false, tools: ['finish', 'think', 'switch_llm'], expectedSwitch: false },
  { schemaVersion: 6, enableSwitch: false, tools: ['finish', 'think', 'switch_llm'], expectedSwitch: false },
  { schemaVersion: 8, enableSwitch: false, tools: ['finish', 'think', 'switch_llm'], expectedSwitch: true },
  { schemaVersion: 5, enableSwitch: true, tools: ['finish', 'think'], expectedSwitch: true },
  { schemaVersion: 6, enableSwitch: true, tools: ['finish', 'think'], expectedSwitch: true },
])('restores stored tool switches at schema version $schemaVersion (enabled=$enableSwitch) without losing conversation history', async ({ schemaVersion, enableSwitch, tools, expectedSwitch }) => {
  const names: string[][] = [];
  const messages: (readonly Message[])[] = [];
  const f = await fixture({ resolveProfileSelection: () => 'a', llmClientFactory: async profile => ({ profile, complete: async (history, tools) => {
    names.push(tools?.map(tool => tool.name) ?? []);
    messages.push(history);
    return { message: reply('done'), usage: null };
  } }) });
  await send(f.server, f.id, 'before migration'); await settled(f.server, f.id);
  await f.server.app.close();
  const filename = path.join(f.root, 'conversations', f.id, 'meta.json');
  const saved = JSON.parse(await readFile(filename, 'utf8'));
  saved.request.agent.schema_version = schemaVersion;
  saved.request.agent.tools = tools;
  saved.request.agent.enable_switch_llm_tool = enableSwitch;
  saved.request.agent.enable_sub_agents = false;
  await writeFile(filename, JSON.stringify(saved));
  const restored = await createAgentServerApp(f.options); servers.push(restored);
  await send(restored, f.id, 'after migration'); await settled(restored, f.id);
  expect(names[1]!.includes('switch_llm')).toBe(expectedSwitch);
  expect(JSON.stringify(messages[1])).toContain('before migration');
});
