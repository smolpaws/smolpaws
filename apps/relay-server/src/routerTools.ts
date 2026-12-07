/**
 * ask_codex / ask_claude / router_request_status: SmolPaws asks the hosted
 * mention router (apps/github Worker, POST /router/requests) directly, without
 * a GitHub comment round trip. The Worker authenticates the dedicated service
 * token and derives the principal from it; this module never sends identity in
 * the payload and never puts the token into tool results or errors.
 */
import { createHash } from 'node:crypto';
import { createRequire } from 'node:module';
import { z } from 'zod';
import { keychainGet } from '../../../src/shared/keychain.js';
import type * as Sdk from '../../../packages/openhands-agent-server/vendor/openhands-agent/dist/index.js';

const sdk = createRequire(import.meta.url)('../../../packages/openhands-agent-server/vendor/openhands-agent/dist/index.cjs') as typeof Sdk;

export const ROUTER_URL_ENV = 'SMOLPAWS_ROUTER_URL';
export const ROUTER_TOKEN_ENV = 'SMOLPAWS_ROUTER_TOKEN';
const CLIENT_REQUEST_ID = /^[A-Za-z0-9._:-]{1,128}$/;
const MAX_REQUEST_BYTES = 16 * 1024;

type Provider = 'codex' | 'claude';
type Fetch = (input: string, init?: RequestInit) => Promise<Response>;
type ToolResult = { text: string; is_error: boolean };

export interface RouterToolOptions {
  /** Worker base URL, e.g. https://github.smolpaws.example. Default: $SMOLPAWS_ROUTER_URL. */
  url?: string;
  /** Resolves the bearer token at call time. Default: $SMOLPAWS_ROUTER_TOKEN, then Keychain. */
  token?: () => Promise<string | null>;
  fetch?: Fetch;
  timeoutMs?: number;
  /** Used only to resolve a repository id / thread kind the caller did not supply. */
  githubApiUrl?: string;
}

/** Stable per tool call: a replayed action reuses its id, so the Worker returns the same row. */
export function deriveClientRequestId(conversationId: string, actionEventId: string): string {
  const digest = createHash('sha256').update(`${conversationId}\0${actionEventId}`).digest('hex');
  return `smolpaws.${digest.slice(0, 48)}`;
}

async function defaultToken(): Promise<string | null> {
  const fromEnv = process.env[ROUTER_TOKEN_ENV]?.trim();
  if (fromEnv) return fromEnv;
  return keychainGet(ROUTER_TOKEN_ENV);
}

const repository = z.string().trim().regex(/^[A-Za-z0-9-]{1,39}\/[A-Za-z0-9._-]{1,100}$/, 'Use owner/name')
  .refine(value => !/\/\.{1,2}$/.test(value), 'Use owner/name');
const askSchema = z.object({
  repository: repository.describe('Target repository as owner/name, e.g. OpenHands/software-agent-sdk. Must be on the router allowlist.'),
  thread_number: z.number().int().positive().describe('Issue or pull request number the reply is posted to.'),
  request: z.string().trim().min(1).refine(value => Buffer.byteLength(value, 'utf8') <= MAX_REQUEST_BYTES, 'Request must be at most 16 KiB')
    .describe('What the agent should do. Self-contained: it cannot see this conversation.'),
  thread_kind: z.enum(['issue', 'pull']).optional().describe('Optional; looked up on GitHub when omitted.'),
  repository_id: z.number().int().positive().optional().describe('Optional numeric GitHub repository id; looked up when omitted.'),
  client_request_id: z.string().regex(CLIENT_REQUEST_ID).optional()
    .describe('Optional. Reuse a previous id only to retry that exact request; omit for a new request.'),
}).strict();
const statusSchema = z.object({
  request_id: z.string().regex(CLIENT_REQUEST_ID).optional(),
  client_request_id: z.string().regex(CLIENT_REQUEST_ID).optional(),
  provider: z.enum(['codex', 'claude']).optional(),
}).strict().refine(v => v.request_id !== undefined || (v.client_request_id !== undefined && v.provider !== undefined),
  'Give request_id, or client_request_id with provider');

class RouterToolError extends Error {}

/** Tools are offered only when the router URL is configured. */
export function routerTools(conversationId: string, options: RouterToolOptions = {}): readonly Sdk.ToolDefinition[] {
  const base = (options.url ?? process.env[ROUTER_URL_ENV] ?? '').trim().replace(/\/+$/, '');
  if (!base) return [];
  const doFetch: Fetch = options.fetch ?? ((input, init) => fetch(input, init));
  const getToken = options.token ?? defaultToken;
  const timeoutMs = options.timeoutMs ?? 20_000;
  const githubApi = (options.githubApiUrl ?? 'https://api.github.com').replace(/\/+$/, '');

  async function routerCall(method: 'GET' | 'POST', path: string, body?: unknown): Promise<{ status: number; json: Record<string, unknown> }> {
    const token = await getToken().catch(() => null);
    if (!token) throw new RouterToolError(`The mention router credential is not configured (${ROUTER_TOKEN_ENV}).`);
    let response: Response;
    try {
      response = await doFetch(`${base}${path}`, {
        method,
        headers: { authorization: `Bearer ${token}`, accept: 'application/json', ...(body === undefined ? {} : { 'content-type': 'application/json' }) },
        ...(body === undefined ? {} : { body: JSON.stringify(body) }),
        signal: AbortSignal.timeout(timeoutMs),
      });
    } catch {
      // Do not echo the underlying error: it may carry request details.
      throw new RouterToolError('The mention router could not be reached; the request may or may not have been accepted.');
    }
    let json: Record<string, unknown> = {};
    try { json = await response.json() as Record<string, unknown>; } catch { /* non-JSON error page */ }
    return { status: response.status, json };
  }

  async function resolveTarget(action: z.infer<typeof askSchema>): Promise<{ repositoryId: number; threadKind: 'issue' | 'pull' }> {
    let repositoryId = action.repository_id;
    let threadKind = action.thread_kind;
    const get = async (path: string): Promise<Record<string, unknown>> => {
      let response: Response;
      try {
        response = await doFetch(`${githubApi}${path}`, { headers: { accept: 'application/vnd.github+json' }, signal: AbortSignal.timeout(timeoutMs) });
      } catch { throw new RouterToolError(`Could not look up ${action.repository} on GitHub; pass repository_id and thread_kind explicitly.`); }
      if (response.status === 404) throw new RouterToolError(`GitHub has no ${path.includes('/issues/') ? `issue or pull request #${action.thread_number} in` : 'public repository'} ${action.repository}.`);
      if (!response.ok) throw new RouterToolError(`GitHub lookup failed (${response.status}); pass repository_id and thread_kind explicitly.`);
      return await response.json() as Record<string, unknown>;
    };
    if (repositoryId === undefined) {
      const repo = await get(`/repos/${action.repository}`);
      if (typeof repo.id !== 'number') throw new RouterToolError('GitHub returned no repository id; pass repository_id explicitly.');
      repositoryId = repo.id;
    }
    if (threadKind === undefined) {
      const issue = await get(`/repos/${action.repository}/issues/${action.thread_number}`);
      threadKind = issue.pull_request ? 'pull' : 'issue';
    }
    return { repositoryId, threadKind };
  }

  function ask(provider: Provider) {
    return async (action: z.infer<typeof askSchema>, context?: unknown): Promise<ToolResult> => {
      try {
        const actionId = (context as { actionEventId?: string } | undefined)?.actionEventId;
        const clientRequestId = action.client_request_id
          ?? (actionId ? deriveClientRequestId(conversationId, actionId) : undefined);
        if (!clientRequestId) return { text: 'Missing durable action identity', is_error: true };
        const target = await resolveTarget(action);
        const { status, json } = await routerCall('POST', '/router/requests', {
          provider,
          repository: action.repository,
          repository_id: target.repositoryId,
          thread_number: action.thread_number,
          thread_kind: target.threadKind,
          client_request_id: clientRequestId,
          request: action.request,
        });
        if (status === 200 || status === 201) {
          return ok({ request_id: json.request_id, client_request_id: clientRequestId, provider, status: json.status,
            state: json.state, run_url: json.run_url,
            note: 'Accepted means queued. The reply is posted on the thread as smolpaws; check progress with router_request_status.' });
        }
        return failure(status, json, clientRequestId);
      } catch (error) {
        const message = error instanceof RouterToolError ? error.message : 'The mention router request failed unexpectedly.';
        // Always hand back the idempotency key: a fresh tool call gets a fresh action id,
        // so only an explicit client_request_id makes a retry land on the same request.
        return { text: JSON.stringify({ error: message, client_request_id: clientRequestIdFor(action, context),
          retry: 'To retry without starting a second run, call again with client_request_id set to the value in this result.' }), is_error: true };
      }
    };
  }

  function clientRequestIdFor(action: z.infer<typeof askSchema>, context?: unknown): string | undefined {
    const actionId = (context as { actionEventId?: string } | undefined)?.actionEventId;
    return action.client_request_id ?? (actionId ? deriveClientRequestId(conversationId, actionId) : undefined);
  }

  const askDescription = (who: string, backend: string) =>
    `Ask ${who} (${backend}) for read-only code review or analysis of a GitHub issue or pull request. ` +
    'The hosted router runs it and posts the findings on that thread as smolpaws; this tool returns at once with a request id, state and private run log URL. ' +
    'Only allowlisted repositories are accepted. The request must be self-contained. Retrying the same tool call returns the same request.';

  const meta = { smolpaws_execution_context: true };
  return [
    new sdk.ToolDefinition({ name: 'ask_codex', description: askDescription('Codex', 'OpenAI Agents API'), inputSchema: askSchema, meta, executor: ask('codex') }),
    new sdk.ToolDefinition({ name: 'ask_claude', description: askDescription('Claude', 'Claude Managed Agents'), inputSchema: askSchema, meta, executor: ask('claude') }),
    new sdk.ToolDefinition({
      name: 'router_request_status',
      description: 'Check a request made with ask_codex or ask_claude: state (accepted, dispatching, running, result_ready, publishing, delivered, awaiting_action, budget_paused, failed, canceled, dispatch_unknown, delivery_unknown), reason, reply URL and run log URL. Give request_id, or client_request_id with provider.',
      inputSchema: statusSchema,
      meta,
      executor: async (action: z.infer<typeof statusSchema>): Promise<ToolResult> => {
        try {
          const path = action.request_id !== undefined
            ? `/router/requests/${encodeURIComponent(action.request_id)}`
            : `/router/requests?${new URLSearchParams({ client_request_id: action.client_request_id!, provider: action.provider! })}`;
          const { status, json } = await routerCall('GET', path);
          if (status === 200) return ok(json);
          return failure(status, json);
        } catch (error) {
          return { text: error instanceof RouterToolError ? error.message : 'The mention router status check failed unexpectedly.', is_error: true };
        }
      },
    }),
  ];
}

function ok(value: Record<string, unknown>): ToolResult {
  return { text: JSON.stringify(value), is_error: false };
}

/** Maps Worker responses to agent-facing errors. Only whitelisted fields are echoed. */
function failure(status: number, json: Record<string, unknown>, clientRequestId?: string): ToolResult {
  const str = (v: unknown) => (typeof v === 'string' ? v : undefined);
  let message: string;
  switch (true) {
    case status === 401:
      message = `The mention router rejected the SmolPaws service credential (${ROUTER_TOKEN_ENV}).`; break;
    case status === 404:
      message = 'No such request for this SmolPaws principal.'; break;
    case status === 409:
      message = `client_request_id ${clientRequestId ?? ''} was already used for different content (request ${str(json.request_id) ?? 'unknown'}). Omit client_request_id to make a new request.`; break;
    case status === 403 || status === 429 || (status === 422 && json.error === 'rejected'):
      message = `The router rejected the request: ${str(json.reason) ?? 'unknown reason'}.`; break;
    case status === 422 || status === 400:
      message = `The router refused the request as invalid${str(json.field) ? ` (${str(json.field)}: ${str(json.message) ?? 'invalid'})` : ''}.`; break;
    case status >= 500:
      message = `The mention router is temporarily unavailable (${status}). To retry without starting a second run, call again with client_request_id set to the value in this result.`; break;
    default:
      message = `The mention router returned an unexpected status ${status}.`;
  }
  return { text: JSON.stringify({ error: message, http_status: status, ...(str(json.reason) ? { reason: str(json.reason) } : {}),
    ...(str(json.request_id) ? { request_id: str(json.request_id) } : {}),
    ...(clientRequestId ? { client_request_id: clientRequestId } : {}) }), is_error: true };
}
