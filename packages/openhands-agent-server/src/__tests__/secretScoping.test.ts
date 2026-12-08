import { mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';

import { InMemorySecretStore, LaunchStoreError } from '@smolpaws/openhands-agent';
import { afterEach, describe, expect, it, vi } from 'vitest';

import { createAgentServerApp } from '../app.js';

const cleanupPaths: string[] = [];

afterEach(async () => {
  await Promise.all(cleanupPaths.splice(0).map(async (target) => rm(target, { recursive: true, force: true })));
});

describe('GET /api/settings/secrets agent_profile_id scoping', () => {
  it('maps an unloadable scoping profile to 400 and a busy profile store to 503', async () => {
    const root = await mkdtemp(path.join(os.tmpdir(), 'scoped-profile-errors-'));
    cleanupPaths.push(root);
    const config = { statePath: root, conversationsPath: path.join(root, 'conversations'), workspaceRoot: root };
    const first = await createAgentServerApp({ config, secretStore: new InMemorySecretStore() });
    let id: string;
    try {
      const created = await first.app.inject({ method: 'POST', url: '/api/agent-profiles', payload: { name: 'scope', llm_profile_ref: 'test' } });
      expect(created.statusCode).toBe(201);
      id = created.json<{ id: string }>().id;
    } finally { await first.app.close(); }
    const file = path.join(root, 'state.json');
    const stored = JSON.parse(await readFile(file, 'utf8'));
    stored.agentProfiles.scope.agent_kind = 'unrecognized';
    await writeFile(file, JSON.stringify(stored));
    const { app, serverStateService } = await createAgentServerApp({ config, secretStore: new InMemorySecretStore() });
    try {
      const url = `/api/settings/secrets?agent_profile_id=${id}`;
      expect((await app.inject(url)).statusCode).toBe(400);
      const launch = await app.inject({ method: 'POST', url: '/api/conversations', payload: { agent_profile_id: id } });
      expect(launch.statusCode).toBe(404);
      expect(launch.json().detail).toMatchObject({ code: 'agent_profile_not_found' });

      const spec = (await app.inject('/openapi.json')).json();
      const responses = spec.paths['/api/settings/secrets'].get.responses;
      expect(responses).toHaveProperty('400');
      expect(responses).toHaveProperty('503');

      vi.spyOn(serverStateService, 'listSecrets').mockRejectedValueOnce(Object.assign(new Error('private backend detail'), { code: 'EBUSY' }));
      const busy = await app.inject(url);
      expect(busy.statusCode).toBe(503);
      expect(busy.json()).toEqual({ detail: 'Profile store is busy. Please retry.' });

      vi.spyOn(serverStateService, 'getAgentProfileById').mockRejectedValueOnce(new LaunchStoreError('busy', true));
      expect((await app.inject(url)).statusCode).toBe(503);
    } finally { await app.close(); }
  });

  it('scopes the secret list to a profile, keeps unscoped profiles unbound, and 404s on a missing profile', async () => {
    const root = await mkdtemp(path.join(os.tmpdir(), 'openhands-server-secret-scope-'));
    cleanupPaths.push(root);
    const { app } = await createAgentServerApp({
      secretStore: new InMemorySecretStore(),
      config: {
        conversationsPath: path.join(root, 'conversations'),
        workspaceRoot: path.join(root, 'workspace'),
        statePath: path.join(root, 'state'),
        bashEventsPath: path.join(root, 'bash-events'),
        sessionApiKey: null,
      },
    });
    try {
      await app.inject({ method: 'PUT', url: '/api/settings/secrets', payload: { name: 'FIRST', value: 'first-value' } });
      await app.inject({ method: 'PUT', url: '/api/settings/secrets', payload: { name: 'SECOND', value: 'second-value' } });

      const all = (await app.inject({ method: 'GET', url: '/api/settings/secrets' })).json<{ secrets: Array<{ name: string }> }>();
      expect(all.secrets.map((secret) => secret.name)).toEqual(['FIRST', 'SECOND']);

      const profile = await app.inject({
        method: 'POST',
        url: '/api/agent-profiles',
        payload: { name: 'scoped', llm_profile_ref: 'unused', secret_refs: ['FIRST'] },
      });
      expect(profile.statusCode).toBe(201);
      const profileId = profile.json<{ id: string }>().id;

      const scoped = (await app.inject({ method: 'GET', url: `/api/settings/secrets?agent_profile_id=${profileId}` })).json<{ secrets: Array<{ name: string }> }>();
      expect(scoped.secrets.map((secret) => secret.name)).toEqual(['FIRST']);

      const unbound = await app.inject({
        method: 'POST',
        url: '/api/agent-profiles',
        payload: { name: 'unbound', llm_profile_ref: 'unused' },
      });
      const unboundId = unbound.json<{ id: string }>().id;
      const unboundList = (await app.inject({ method: 'GET', url: `/api/settings/secrets?agent_profile_id=${unboundId}` })).json<{ secrets: Array<{ name: string }> }>();
      expect(unboundList.secrets.map((secret) => secret.name)).toEqual(['FIRST', 'SECOND']);

      for (const secretRefs of [[], ['NOT_SAVED']]) {
        const restricted = await app.inject({
          method: 'POST', url: '/api/agent-profiles',
          payload: { name: `restricted-${secretRefs.length}`, llm_profile_ref: 'unused', secret_refs: secretRefs },
        });
        expect(restricted.statusCode).toBe(201);
        const restrictedId = restricted.json<{ id: string }>().id;
        const response = await app.inject({ method: 'GET', url: `/api/settings/secrets?agent_profile_id=${restrictedId}` });
        expect(response.statusCode).toBe(200);
        expect(response.json<{ secrets: unknown[] }>().secrets).toEqual([]);
      }

      const missing = await app.inject({ method: 'GET', url: '/api/settings/secrets?agent_profile_id=does-not-exist' });
      expect(missing.statusCode).toBe(404);
      expect(missing.json<{ detail: string }>().detail).toBe('Agent profile not found');
    } finally {
      await app.close();
    }
  });
});
