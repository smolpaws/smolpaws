import { mkdtemp, rm } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';

import { afterEach, describe, expect, it, vi } from 'vitest';
import {
  Agent,
  FinishTool,
  TestLLM,
  textContent,
} from '@smolpaws/openhands-agent';

import { createAgentServerApp } from '../app.js';

const cleanupPaths: string[] = [];

afterEach(async () => {
  await Promise.all(cleanupPaths.splice(0).map(async (target) => rm(target, { recursive: true, force: true })));
});

describe('pinned upstream server behavior', () => {
  it('accepts canonical GET batch bodies while retaining query aliases', async () => {
    const { app } = await createTestApp();
    try {
      const started = await app.inject({
        method: 'POST',
        url: '/api/conversations',
        payload: {
          agent: {
            agent_context: {
              skills: [{ name: 'private-skill' }],
            },
          },
          workspace: { working_dir: 'workspace/project' },
        },
      });
      expect(started.statusCode).toBe(201);
      const conversation = started.json<{ id: string; agent?: unknown }>();

      const conversationBatch = await app.inject({
        method: 'GET',
        url: '/api/conversations',
        headers: { 'content-type': 'application/json' },
        payload: JSON.stringify([conversation.id]),
      });
      expect(conversationBatch.statusCode).toBe(200);
      expect(conversationBatch.json<Array<{ id: string } | null>>()).toEqual([
        expect.objectContaining({ id: conversation.id }),
      ]);

      const sent = await app.inject({
        method: 'POST',
        url: `/api/conversations/${conversation.id}/events`,
        payload: { role: 'user', content: 'hello', run: false },
      });
      expect(sent.statusCode).toBe(200);
      const eventId = sent.json<{ event_id: string }>().event_id;

      const eventBatch = await app.inject({
        method: 'GET',
        url: `/api/conversations/${conversation.id}/events`,
        headers: { 'content-type': 'application/json' },
        payload: JSON.stringify([eventId]),
      });
      expect(eventBatch.statusCode).toBe(200);
      expect(eventBatch.json<Array<{ id: string } | null>>()).toEqual([
        expect.objectContaining({ id: eventId }),
      ]);

      const bash = await app.inject({
        method: 'POST',
        url: '/api/bash/execute_bash_command',
        payload: { command: 'printf batch-body', timeout: 5 },
      });
      expect(bash.statusCode).toBe(200);
      const bashEventId = bash.json<{ id: string }>().id;

      const bashBatch = await app.inject({
        method: 'GET',
        url: '/api/bash/bash_events',
        headers: { 'content-type': 'application/json' },
        payload: JSON.stringify([bashEventId]),
      });
      expect(bashBatch.statusCode).toBe(200);
      expect(bashBatch.json<Array<{ id: string } | null>>()).toEqual([
        expect.objectContaining({ id: bashEventId }),
      ]);
    } finally {
      await app.close();
    }
  });

  it('omits serialized agent skills by default and includes them on request', async () => {
    const { app } = await createTestApp();
    try {
      const started = await app.inject({
        method: 'POST',
        url: '/api/conversations',
        payload: {
          agent: {
            agent_context: {
              skills: [{ name: 'private-skill' }],
            },
          },
          workspace: { working_dir: 'workspace/project' },
        },
      });
      expect(started.statusCode).toBe(201);
      expect(serializedSkills(started.json())).toEqual([]);
      const id = started.json<{ id: string }>().id;

      const hidden = await app.inject({
        method: 'GET',
        url: `/api/conversations/${id}`,
      });
      expect(hidden.statusCode).toBe(200);
      expect(serializedSkills(hidden.json())).toEqual([]);

      const included = await app.inject({
        method: 'GET',
        url: `/api/conversations/${id}?include_skills=true`,
      });
      expect(included.statusCode).toBe(200);
      expect(serializedSkills(included.json())).toEqual([{ name: 'private-skill' }]);
    } finally {
      await app.close();
    }
  });

  it('filters bash events by the pinned timestamp query names', async () => {
    const { app } = await createTestApp();
    try {
      vi.stubEnv('TZ', 'America/New_York');
      expect(new Date('2024-01-15T10:00:00').getTimezoneOffset()).toBe(300);
      const before = new Date(Date.now() - 1_000).toISOString();
      const bash = await app.inject({
        method: 'POST',
        url: '/api/bash/execute_bash_command',
        payload: { command: 'printf timestamp-filter', timeout: 5 },
      });
      expect(bash.statusCode).toBe(200);
      const after = new Date(Date.now() + 1_000).toISOString();

      const inside = await app.inject({
        method: 'GET',
        url: `/api/bash/bash_events/search?timestamp__gte=${encodeURIComponent(before)}&timestamp__lt=${encodeURIComponent(after)}`,
      });
      expect(inside.statusCode).toBe(200);
      expect(inside.json<{ items: unknown[] }>().items.length).toBeGreaterThan(0);

      const plusTwo = new Date(Date.parse(before) + 2 * 60 * 60 * 1000).toISOString().replace('Z', '+02:00');
      for (const lower of [before.replace('Z', ''), plusTwo]) {
        const bounds = new URLSearchParams({ timestamp__gte: lower, timestamp__lt: after.replace('Z', '') });
        const equivalent = await app.inject(`/api/bash/bash_events/search?${bounds}`);
        expect(equivalent.json()).toEqual(inside.json());
      }


      const outside = await app.inject({
        method: 'GET',
        url: `/api/bash/bash_events/search?timestamp__gte=${encodeURIComponent(after)}`,
      });
      expect(outside.statusCode).toBe(200);
      expect(outside.json<{ items: unknown[] }>().items).toEqual([]);
    } finally {
      vi.unstubAllEnvs();
      await app.close();
    }
  });

  it('matches short and fully qualified event kinds but rejects partial module paths', async () => {
    const { app } = await createTestApp();
    try {
      const created = await app.inject({ method: 'POST', url: '/api/conversations', payload: {} });
      const events = `/api/conversations/${created.json().id}/events`;
      const sent = await app.inject({ method: 'POST', url: events, payload: { role: 'user', content: 'hello', run: false } });
      expect(sent.statusCode).toBe(200);
      for (const [kind, matches] of [
        ['MessageEvent', 1], ['openhands.sdk.event.llm_convertible.message.MessageEvent', 1],
        ['message.MessageEvent', 0], ['unknown.MessageEvent', 0],
      ] as const) {
        expect((await app.inject(`${events}/count?kind=${kind}&source=user`)).json()).toBe(matches);
        expect((await app.inject(`${events}/search?kind=${kind}&source=user`)).json().items).toHaveLength(matches);
      }
    } finally { await app.close(); }
  });

  it('rejects a whitespace-only title without changing the saved title', async () => {
    const { app } = await createTestApp();
    try {
      const created = await app.inject({ method: 'POST', url: '/api/conversations', payload: { title: 'saved' } });
      const url = `/api/conversations/${created.json<{ id: string }>().id}`;
      for (const title of ['   ', '\t\n']) {
        expect((await app.inject({ method: 'PATCH', url, payload: { title } })).statusCode).toBe(422);
      }
      expect((await app.inject(url)).json().title).toBe('saved');
    } finally { await app.close(); }
  });

  it('publishes and enforces the 99-ID limit on repeated conversation query parameters', async () => {
    const { app } = await createTestApp();
    try {
      const ids = new URLSearchParams();
      const id = '0b8d675b-6e16-4647-a474-47d40669ce95';
      for (let i = 0; i < 99; i++) ids.append('ids', id);
      const full = await app.inject(`/api/conversations?${ids}`);
      expect(full.statusCode).toBe(200);
      expect(full.json()).toEqual(Array(99).fill(null));

      ids.append('ids', id);
      const excess = await app.inject(`/api/conversations?${ids}`);
      expect(excess.statusCode).toBe(422);
      expect(excess.json().detail).toContain('at most 99 items');

      const schema = (await app.inject('/openapi.json')).json();
      const operation = schema.paths['/api/conversations'].get;
      expect(operation.parameters).toContainEqual(expect.objectContaining({
        name: 'ids', in: 'query', required: true,
        schema: { type: 'array', items: { type: 'string', format: 'uuid' }, maxItems: 99 },
      }));
      expect(operation.responses).toHaveProperty('422');
    } finally { await app.close(); }
  });

  it('returns 422 for a 100-ID batch and 404 for an unknown ask_agent conversation', async () => {
    const { app } = await createTestApp();
    try {
      const id = '0b8d675b-6e16-4647-a474-47d40669ce95';
      const batch = await app.inject({
        method: 'GET', url: '/api/conversations', headers: { 'content-type': 'application/json' },
        payload: JSON.stringify(Array.from({ length: 100 }, () => id)),
      });
      expect(batch.statusCode).toBe(422);
      const ask = await app.inject({ method: 'POST', url: `/api/conversations/${id}/ask_agent`, payload: { question: 'hello' } });
      expect(ask.statusCode).toBe(404);
    } finally { await app.close(); }
  });

  it('returns complete stdout across Bash chunks and a cursor only when a matching event follows', async () => {
    const { app } = await createTestApp();
    try {
      const size = 1024 * 1024 + 17;
      const response = await app.inject({
        method: 'POST', url: '/api/bash/execute_bash_command',
        payload: { command: `node -e 'process.stdout.write("x".repeat(${size}))'`, timeout: 10 },
      });
      expect(response.statusCode).toBe(200);
      const { stdout, exit_code, command_id } = response.json();
      expect(stdout.length).toBe(size);
      expect(exit_code).toBe(0);
      // A different command adds files after the only matching final chunk.
      await app.inject({ method: 'POST', url: '/api/bash/execute_bash_command', payload: { command: 'true', timeout: 5 } });
      const page = await app.inject(`/api/bash/bash_events/search?command_id__eq=${command_id}&kind__eq=BashOutput&order__gt=0&limit=1`);
      expect(page.json()).toMatchObject({ items: [{ order: 1 }], next_page_id: null });
    } finally { await app.close(); }
  });

  it('accepts an omitted fork request body', async () => {
    const { app } = await createTestApp();
    try {
      const started = await app.inject({
        method: 'POST',
        url: '/api/conversations',
        payload: { workspace: { working_dir: 'workspace/project' } },
      });
      const id = started.json<{ id: string }>().id;

      const forked = await app.inject({
        method: 'POST',
        url: `/api/conversations/${id}/fork`,
      });
      expect(forked.statusCode).toBe(201);
      expect(forked.json<{ id: string }>().id).not.toBe(id);
    } finally {
      await app.close();
    }
  });
});

async function createTestApp() {
  const root = await mkdtemp(path.join(os.tmpdir(), 'openhands-server-parity-'));
  cleanupPaths.push(root);
  const workspaceRoot = path.join(root, 'workspace');
  const stateDir = path.join(root, 'state');
  const bashEventsDir = path.join(root, 'bash-events');

  return createAgentServerApp({
    config: {
      conversationsPath: path.join(root, 'conversations'),
      workspaceRoot,
      statePath: stateDir,
      bashEventsPath: bashEventsDir,
    },
    agentFactory: () => new Agent({
      llm: TestLLM.fromMessages([
        { role: 'assistant', content: [textContent('done')] },
      ]),
      tools: [FinishTool.create()],
    }),
  });
}

function serializedSkills(value: unknown): unknown[] | null {
  if (!isRecord(value) || !isRecord(value.agent) || !isRecord(value.agent.agent_context)) {
    return null;
  }
  const skills = value.agent.agent_context.skills;
  return Array.isArray(skills) ? skills : null;
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}
