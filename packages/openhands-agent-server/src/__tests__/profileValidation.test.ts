import { mkdtemp, rm } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { InMemorySecretStore, LLMBudgetExceededError, LLMRateLimitError, LLMTimeoutError, messageSchema, type CreateLlmClientOptions, type LLMProfile, type Message, type SecretStore } from '@smolpaws/openhands-agent';
import { expect, it, vi } from 'vitest';
import { createAgentServerApp } from '../app.js';

// PORT: d77ada7a system-first profile preflight. The legacy two-argument factory remains valid.
it('preflights with exactly the system instruction then user ping and does not save the profile', async () => {
  const root = await mkdtemp(path.join(os.tmpdir(), 'profile-preflight-'));
  const complete = vi.fn(async (_messages: readonly Message[]) => ({ message: messageSchema.parse({ role: 'assistant', content: 'ok' }) }));
  const store = new InMemorySecretStore();
  const factory = vi.fn(async (profile, secretStore) => { expect(secretStore).toBe(store); return { profile, complete }; });
  const server = await createAgentServerApp({ secretStore: store, llmClientFactory: factory, config: { statePath: path.join(root, 'state'), conversationsPath: path.join(root, 'conversations'), bashEventsPath: path.join(root, 'bash'), workspaceRoot: root } });
  try {
    const before = (await server.app.inject('/api/profiles')).json();
    const result = await server.app.inject({ method: 'POST', url: '/api/profiles/test/validate', payload: { llm: { profileId: 'test', providerId: 'openai', model: 'gpt-4o' } } });
    expect(result.statusCode).toBe(200);
    expect(result.json()).toEqual({ valid: true, error: null });
    expect(complete).toHaveBeenCalledTimes(1);
    expect(complete.mock.calls[0]![0]).toEqual([
      messageSchema.parse({ role: 'system', content: 'Reply with one token.' }),
      messageSchema.parse({ role: 'user', content: 'ping' }),
    ]);
    expect((await server.app.inject('/api/profiles')).json()).toEqual(before);
    expect((await server.app.inject('/api/profiles/test')).statusCode).toBe(404);
  } finally { await server.app.close(); await rm(root, { recursive: true, force: true }); }
});

// PORT: 76055f69 bounds the preflight independently of normal conversation settings.
it('caps just the validation attempt, permits transient failures, and rejects exhausted quota', async () => {
  const root = await mkdtemp(path.join(os.tmpdir(), 'profile-limits-'));
  let failure: Error = new LLMRateLimitError();
  const complete = vi.fn(async () => { throw failure; });
  const factory = vi.fn(async (profile: LLMProfile, _store: SecretStore, _options?: CreateLlmClientOptions) => ({ profile, complete }));
  const server = await createAgentServerApp({ secretStore: new InMemorySecretStore(), llmClientFactory: factory,
    config: { statePath: path.join(root, 'state'), conversationsPath: path.join(root, 'conversations'), bashEventsPath: path.join(root, 'bash'), workspaceRoot: root } });
  const validate = async (timeoutSeconds: number | null) => {
    const result = await server.app.inject({ method: 'POST', url: '/api/profiles/check/validate',
      payload: { llm: { profileId: 'check', providerId: 'openai', model: 'gpt-4o', timeoutSeconds } } });
    expect(result.statusCode).toBe(200);
    return result.json();
  };
  try {
    expect(await validate(null)).toEqual({ valid: true, error: null });
    expect(factory.mock.calls[0]?.[0].timeoutSeconds).toBe(15);
    failure = new LLMTimeoutError('hard');
    expect(await validate(3)).toEqual({ valid: true, error: null });
    expect(factory.mock.calls[1]?.[0].timeoutSeconds).toBe(3);
    for (const error of [new LLMBudgetExceededError(), new LLMRateLimitError('insufficient_quota', true)]) {
      failure = error;
      expect(await validate(300)).toMatchObject({ valid: false, error: { type: error.name } });
    }
    expect(factory.mock.calls[2]?.[0].timeoutSeconds).toBe(15);
    expect(factory.mock.calls.every(([, , options]) => options?.retry?.maxAttempts === 1)).toBe(true);
    expect(complete).toHaveBeenCalledTimes(4);
  } finally { await server.app.close(); await rm(root, { recursive: true, force: true }); }
});
