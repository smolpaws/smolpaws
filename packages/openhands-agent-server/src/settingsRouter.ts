import type { FastifyInstance } from 'fastify';
import { z } from 'zod';

import { LaunchStoreError, conversationSettingsSchema, openHandsAgentSettingsSchema } from '@smolpaws/openhands-agent';

import {
  mcpServerPatchSchema,
  mcpServerSchema,
  secretCreateRequestSchema,
  secretNameSchema,
  settingsUpdateRequestSchema,
} from './models.js';
import { param, parseBody, queryRecord, stringQuery } from './routeUtils.js';
import { InvalidStoredAgentProfile, McpServerAlreadyExistsError, type ServerStateService } from './serverState.js';

export function registerSettingsRoutes(app: FastifyInstance, state: ServerStateService): void {
  app.get('/api/settings/agent-schema', async () => ({ schema: z.toJSONSchema(openHandsAgentSettingsSchema) }));
  app.get('/api/settings/conversation-schema', async () => ({ schema: z.toJSONSchema(conversationSettingsSchema) }));
  app.get('/api/settings', async () => state.settings());
  app.patch('/api/settings', async (request) => state.updateSettings(parseBody(settingsUpdateRequestSchema, request.body)));

  app.post('/api/settings/mcp/:settings_key', async (request, reply) => {
    const key = param(request, 'settings_key');
    const server = parseBody(mcpServerSchema, request.body);
    try {
      reply.status(201);
      return await state.createMcpServer(key, server);
    } catch (error) {
      if (error instanceof McpServerAlreadyExistsError) {
        reply.status(409).send({ detail: error.message });
        return undefined;
      }
      throw error;
    }
  });
  app.patch('/api/settings/mcp/:settings_key', async (request) => state.patchMcpServer(param(request, 'settings_key'), parseBody(mcpServerPatchSchema, request.body)));
  app.delete('/api/settings/mcp/:settings_key', async (request) => state.deleteMcpServer(param(request, 'settings_key')));

  app.get('/api/settings/secrets', async (request, reply) => {
    const profileId = stringQuery(queryRecord(request).agent_profile_id);
    try {
      const secrets = await state.listSecrets();
      if (profileId === null) return { secrets };
      const profile = await state.getAgentProfileById(profileId, { rejectUnreadable: true });
      if (profile === null) return reply.status(404).send({ detail: 'Agent profile not found' });
      if (profile.secret_refs === null) return { secrets };
      const allowed = new Set(profile.secret_refs);
      return { secrets: secrets.filter(secret => allowed.has(secret.name)) };
    } catch (error) {
      if (error instanceof InvalidStoredAgentProfile) return reply.status(400).send({ detail: error.message });
      const fileBusy = error instanceof Error && 'code' in error && (error.code === 'EBUSY' || error.code === 'EAGAIN');
      if (fileBusy || (error instanceof LaunchStoreError && error.retryable)) {
        return reply.status(503).send({ detail: 'Profile store is busy. Please retry.' });
      }
      throw error;
    }
  });
  app.put('/api/settings/secrets', async (request, reply) => {
    const body = parseBody(secretCreateRequestSchema, request.body);
    if (!body.value.trim() || body.value === '**********') return reply.status(422).send({ detail: 'Secret value must not be empty or redacted' });
    return state.setSecret(...secretArgs(body));
  });
  app.get('/api/settings/secrets/:name', async (request, reply) => {
    const item = await state.getSecretMetadata(secretNameSchema.parse(param(request, 'name')));
    if (item === null) {
      reply.status(404).send({ detail: 'Secret not found' });
      return undefined;
    }
    return { ...item, value: '**********' };
  });
  app.delete('/api/settings/secrets/:name', async (request) => {
    await state.deleteSecret(secretNameSchema.parse(param(request, 'name')));
    return { success: true };
  });
}

function secretArgs(body: { readonly name: string; readonly value: string }): [string, string] {
  return [body.name, body.value];
}
