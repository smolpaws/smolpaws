import { mkdtemp, mkdir, readFile, rm, writeFile } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';

import { InMemorySecretStore, type LLMProfile } from '@smolpaws/openhands-agent';
import { afterEach, describe, expect, test } from 'vitest';

import { createAgentServerApp } from '../app.js';
import { ServerStateService } from '../serverState.js';

const roots: string[] = [];

afterEach(async () => {
  await Promise.all(roots.splice(0).map((root) => rm(root, { recursive: true, force: true })));
});

async function fixture(): Promise<{ root: string; state: ServerStateService }> {
  const root = await mkdtemp(path.join(os.tmpdir(), 'server-state-'));
  roots.push(root);
  return { root, state: new ServerStateService({ stateDir: root, secretStore: new InMemorySecretStore() }) };
}

function renamed(profile: LLMProfile, profileId: string): LLMProfile {
  return { ...profile, profileId, model: `model-${profileId}` };
}

describe('ServerStateService persistence', () => {
  test('serializes concurrent distinct mutations without losing either update', async () => {
    const { root, state } = await fixture();
    const base = await state.getProfile('default');
    expect(base).not.toBeNull();
    await Promise.all([
      state.saveProfile(renamed(base!, 'alpha')),
      state.saveProfile(renamed(base!, 'beta')),
    ]);
    expect((await state.listProfiles()).profiles.map((profile) => profile.profileId)).toEqual(['alpha', 'beta', 'default']);
    const persisted = JSON.parse(await readFile(path.join(root, 'state.json'), 'utf8')) as { llmProfiles: Record<string, unknown> };
    expect(Object.keys(persisted.llmProfiles).sort()).toEqual(['alpha', 'beta', 'default']);
  });

  // PORT: 33d8aa29 migrates retired fields only at the persisted settings boundary.
  test.each([
    { legacy: { agent_kind: 'openhands', llm_profile_ref: 'default', tools: [], enable_sub_agents: false },
      expected: { agent_kind: 'openhands', tools: null } },
    { legacy: { agent_kind: 'acp', schema_version: null, acp_model: 'test', llm: { model: 'retired' } },
      expected: { agent_kind: 'acp', acp_model: 'test' } },
  ])('reopens legacy $legacy.agent_kind settings and rejects the same live input', async ({ legacy, expected }) => {
    const { root, state } = await fixture();
    await state.updateSettings({});
    const file = path.join(root, 'state.json');
    const saved = JSON.parse(await readFile(file, 'utf8'));
    saved.settings.agent_settings = legacy;
    await writeFile(file, JSON.stringify(saved));
    const { app } = await createAgentServerApp({ secretStore: new InMemorySecretStore(),
      config: { statePath: root, conversationsPath: path.join(root, 'conversations'), bashEventsPath: path.join(root, 'bash'), workspaceRoot: root } });
    try {
      const loaded = await app.inject('/api/settings');
      expect(loaded.statusCode).toBe(200);
      const settings = loaded.json().agent_settings;
      expect(settings).toMatchObject(expected);
      expect(settings).not.toHaveProperty('llm');
      expect(settings).not.toHaveProperty('enable_sub_agents');
      const live = await app.inject({ method: 'PATCH', url: '/api/settings', payload: { agent_settings: legacy } });
      expect(live.statusCode).toBe(422);
      expect((await app.inject('/api/settings')).json().agent_settings).toEqual(settings);
    } finally { await app.close(); }
  });

  test('shares one first-load result across concurrent readers', async () => {
    const { state } = await fixture();
    const [settings, profiles, secrets] = await Promise.all([state.settings(), state.listProfiles(), state.listSecrets()]);
    expect(settings.active_profile_id).toBe('default');
    expect(profiles.profiles).toHaveLength(1);
    expect(secrets).toEqual([]);
  });

  test.each(['{', JSON.stringify({ llmProfiles: {} })])('fails closed for corrupt persisted state', async (contents) => {
    const root = await mkdtemp(path.join(os.tmpdir(), 'server-state-'));
    roots.push(root);
    await writeFile(path.join(root, 'state.json'), contents, 'utf8');
    const state = new ServerStateService({ stateDir: root, secretStore: new InMemorySecretStore() });
    await expect(state.settings()).rejects.toThrow();
  });

  test('orders clear with an adjacent mutation', async () => {
    const { root, state } = await fixture();
    const base = await state.getProfile('default');
    await Promise.all([state.clear(), state.saveProfile(renamed(base!, 'after-clear'))]);
    expect(await state.getProfile('after-clear')).not.toBeNull();
    expect(JSON.parse(await readFile(path.join(root, 'state.json'), 'utf8'))).toHaveProperty('llmProfiles.after-clear');
  });

  test('does not publish an in-memory snapshot when persistence fails', async () => {
    const { root, state } = await fixture();
    const base = await state.getProfile('default');
    await mkdir(path.join(root, 'state.json'));
    await expect(state.saveProfile(renamed(base!, 'unpersisted'))).rejects.toThrow();
    expect(await state.getProfile('unpersisted')).toBeNull();
  });
});
